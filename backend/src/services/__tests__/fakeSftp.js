/**
 * fakeSftp.js — test helper (not a suite): an ssh2-shaped SFTP client backed
 * by a temp directory on the local filesystem, plus a fake ssh2 `Client`
 * whose `sftp()` hands it out. Lets sftpService run its real code paths
 * (positional writes, renames, readdir walks, ranged reads) with no SSH.
 *
 * Remote absolute paths map onto `<root><path>`. Errors carry ssh2's numeric
 * SFTP status in `code` (2 no such file, 3 permission denied, 4 failure),
 * the same way ssh2 reports them.
 *
 * Fault injection: `sftp.failWrites = n` fails the next n write() calls.
 * `sftp.hooks[opName] = async (path) => {}` runs before that operation
 * (realpath, lstat, unlink, rmdir) — e.g. to swap a folder for a link mid-
 * walk; `sftp.afterHooks[opName]` right after it succeeded. `sftp.attrsFor = (path, attrs) => attrs` rewrites what lstat / stat /
 * readdir report (another owner, other mode bits).
 */

import { EventEmitter } from 'events';
import fs from 'fs';
import fsp from 'fs/promises';
import os from 'os';
import path from 'path';

function sftpErr(err) {
  const e = new Error(err.message);
  if (err.code === 'ENOENT' || err.code === 'ENOTDIR') e.code = 2;
  else if (err.code === 'EACCES' || err.code === 'EPERM') e.code = 3;
  else e.code = 4;
  return e;
}

function toAttrs(st) {
  return {
    mode: st.mode,
    size: st.size,
    uid: st.uid,
    gid: st.gid,
    mtime: Math.floor(st.mtimeMs / 1000),
    atime: Math.floor(st.atimeMs / 1000),
  };
}

// Several callback arguments (read's bytesRead, buffer, position).
class Multi {
  constructor(...args) {
    this.args = args;
  }
}

export class FakeSftp extends EventEmitter {
  constructor(root, { home = '/home/tester', posixRename = true } = {}) {
    super();
    this.root = root;
    this.home = home;
    this._extensions = posixRename ? { 'posix-rename@openssh.com': '1' } : {};
    this._maxReadLen = 32 * 1024;
    this._maxWriteLen = 32 * 1024;
    this.handles = new Map();
    this.nextHandle = 1;
    this.failWrites = 0;
    this.hooks = {};
    this.afterHooks = {};
    this.attrsFor = null;
    this.ended = false;
    this.calls = [];
  }

  local(p) {
    return path.join(this.root, p);
  }

  _do(name, cb, fn, p) {
    this.calls.push(name);
    if (this.ended) {
      process.nextTick(cb, Object.assign(new Error('No SFTP channel'), { code: 4 }));
      return;
    }
    const pre = this.hooks[name];
    const post = this.afterHooks[name];
    let run = pre ? () => Promise.resolve(pre(p)).then(fn) : fn;
    if (post) {
      const inner = run;
      run = async () => {
        const v = await inner();
        await post(p);
        return v;
      };
    }
    run().then(
      (v) => cb(undefined, ...(v instanceof Multi ? v.args : [v])),
      (err) => cb(err.code && typeof err.code === 'number' ? err : sftpErr(err))
    );
  }

  realpath(p, cb) {
    // Like OpenSSH: links resolved (inside the fake root).
    this._do('realpath', cb, async () => {
      if (p === '.') return this.home;
      const real = await fsp.realpath(this.local(p)).catch(() => null);
      const root = await fsp.realpath(this.root);
      if (real && (real === root || real.startsWith(`${root}/`))) return real.slice(root.length) || '/';
      return path.posix.normalize(p);
    }, p);
  }

  _attrs(p, st) {
    const a = toAttrs(st);
    return this.attrsFor ? this.attrsFor(path.posix.normalize(p), a) : a;
  }

  lstat(p, cb) {
    this._do('lstat', cb, async () => this._attrs(p, await fsp.lstat(this.local(p))), p);
  }

  stat(p, cb) {
    this._do('stat', cb, async () => this._attrs(p, await fsp.stat(this.local(p))), p);
  }

  readlink(p, cb) {
    this._do('readlink', cb, async () => fsp.readlink(this.local(p)));
  }

  readdir(p, cb) {
    this._do('readdir', cb, async () => {
      const names = await fsp.readdir(this.local(p));
      const out = [];
      for (const filename of names) {
        const st = await fsp.lstat(path.join(this.local(p), filename));
        out.push({ filename, longname: filename, attrs: this._attrs(path.posix.join(p, filename), st) });
      }
      return out;
    });
  }

  open(p, flags, cb) {
    this._do('open', cb, async () => {
      const fh = await fsp.open(this.local(p), flags);
      const id = Buffer.from(String(this.nextHandle++));
      this.handles.set(id.toString(), fh);
      return id;
    });
  }

  close(handle, cb) {
    this._do('close', cb, async () => {
      const fh = this.handles.get(handle.toString());
      this.handles.delete(handle.toString());
      await fh?.close();
    });
  }

  read(handle, buf, off, len, position, cb) {
    this._do('read', cb, async () => {
      const fh = this.handles.get(handle.toString());
      const n = Math.min(len, this._maxReadLen);
      const { bytesRead } = await fh.read(buf, off, n, position);
      return new Multi(bytesRead, buf.subarray(off, off + bytesRead), position);
    });
  }

  write(handle, buf, off, len, position, cb) {
    this._do('write', cb, async () => {
      if (this.failWrites > 0) {
        this.failWrites -= 1;
        throw Object.assign(new Error('injected write failure'), { code: 4 });
      }
      const fh = this.handles.get(handle.toString());
      await fh.write(buf, off, len, position);
    });
  }

  rename(from, to, cb) {
    this._do('rename', cb, async () => {
      // Plain SFTP rename (OpenSSH): refuses an existing target.
      if (fs.existsSync(this.local(to))) throw Object.assign(new Error('exists'), { code: 4 });
      await fsp.rename(this.local(from), this.local(to));
    });
  }

  ext_openssh_rename(from, to, cb) {
    this._do('posix-rename', cb, async () => fsp.rename(this.local(from), this.local(to)));
  }

  unlink(p, cb) {
    this._do('unlink', cb, async () => fsp.unlink(this.local(p)), p);
  }

  rmdir(p, cb) {
    this._do('rmdir', cb, async () => {
      try {
        await fsp.rmdir(this.local(p));
      } catch (err) {
        if (err.code === 'ENOTEMPTY') throw Object.assign(new Error('not empty'), { code: 4 });
        throw err;
      }
    }, p);
  }

  mkdir(p, cb) {
    this._do('mkdir', cb, async () => {
      try {
        await fsp.mkdir(this.local(p));
      } catch (err) {
        if (err.code === 'EEXIST') throw Object.assign(new Error('exists'), { code: 4 });
        throw err;
      }
    });
  }

  end() {
    this.ended = true;
    this.emit('close');
  }
}

export class FakeClient extends EventEmitter {
  constructor(sftp) {
    super();
    this.fakeSftp = sftp;
    this.sftpOpens = 0;
  }

  sftp(cb) {
    this.sftpOpens += 1;
    process.nextTick(cb, undefined, this.fakeSftp);
  }

  end() {
    this.ended = true;
  }
}

export class FakeStream extends EventEmitter {
  constructor() {
    super();
    this.stderr = new EventEmitter();
  }

  write() {
    return true;
  }

  setWindow() {}

  close() {}
}

/** A temp "server filesystem" with the fake home directory created. */
export async function makeRemoteRoot(home = '/home/tester') {
  const root = await fsp.mkdtemp(path.join(os.tmpdir(), 'shellius-sftp-test-'));
  await fsp.mkdir(path.join(root, home), { recursive: true });
  return root;
}

export default { FakeSftp, FakeClient, FakeStream, makeRemoteRoot };
