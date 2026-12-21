/**
 * fakeSshServer.js — test helper (not a suite): a real ssh2 SSH server on
 * 127.0.0.1 with password auth, a minimal SFTP subsystem (REALPATH, STAT,
 * LSTAT — enough for a session to open its channel and stat a path) and a
 * shell that prints a banner. Records every channel request it sees, so a
 * test can prove a Files session never asked for a shell, pty or exec.
 *
 * Callers must set SSH_TARGET_ALLOW_LOOPBACK=true (sshConnect refuses
 * loopback targets otherwise).
 */

import { createRequire } from 'module';

const require = createRequire(import.meta.url);
const ssh2 = require('ssh2');

const { STATUS_CODE } = ssh2.utils.sftp;

export async function startFakeSshServer({ username = 'tester', password = 'pw-test-123', home = '/home/tester', sftp = true } = {}) {
  const hostKey = ssh2.utils.generateKeyPairSync('ed25519').private;
  const events = [];
  const clients = new Set();

  const server = new ssh2.Server({ hostKeys: [hostKey] }, (client) => {
    clients.add(client);
    client.on('close', () => clients.delete(client));
    client.on('error', () => {});
    client.on('authentication', (ctx) => {
      if (ctx.method === 'password' && ctx.username === username && ctx.password === password) ctx.accept();
      else ctx.reject(['password']);
    });
    client.on('ready', () => {
      events.push('ready');
      client.on('session', (accept) => {
        const session = accept();
        session.on('pty', (ok) => {
          events.push('pty');
          ok?.();
        });
        session.on('shell', (ok) => {
          events.push('shell');
          const stream = ok();
          stream.write('fake shell ready\r\n');
          stream.on('data', () => {});
        });
        session.on('exec', (ok, _reject, info) => {
          events.push(`exec:${info.command}`);
          const stream = ok();
          stream.exit(0);
          stream.end();
        });
        session.on('sftp', (ok, reject) => {
          events.push('sftp');
          if (!sftp) {
            reject();
            return;
          }
          const s = ok();
          s.on('REALPATH', (reqid, p) => {
            const name = p === '.' || p === '' ? home : p;
            s.name(reqid, [{ filename: name, longname: name, attrs: {} }]);
          });
          const dirAttrs = { mode: 0o40755, size: 4096, uid: 1000, gid: 1000, atime: 0, mtime: 1700000000 };
          s.on('STAT', (reqid) => s.attrs(reqid, dirAttrs));
          s.on('LSTAT', (reqid) => s.attrs(reqid, dirAttrs));
          for (const op of ['OPEN', 'OPENDIR', 'READ', 'READDIR', 'WRITE', 'MKDIR', 'RMDIR', 'REMOVE', 'RENAME', 'READLINK', 'SETSTAT']) {
            s.on(op, (reqid) => s.status(reqid, STATUS_CODE.OP_UNSUPPORTED));
          }
        });
      });
    });
  });

  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();

  return {
    port,
    username,
    password,
    events,
    reset() {
      events.length = 0;
    },
    async close() {
      for (const c of clients) {
        try {
          c.end();
        } catch {
          /* ignore */
        }
      }
      await new Promise((resolve) => server.close(() => resolve()));
    },
  };
}

export default { startFakeSshServer };
