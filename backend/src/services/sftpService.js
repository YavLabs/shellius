/**
 * sftpService.js
 *
 * File transfer for the web terminal (docs/plans/2.2.0-file-transfer.md,
 * interface in 2.2.0-file-transfer-contract.md sections 4-5).
 *
 * Every operation runs over an SFTP channel opened on the live hub session's
 * own ssh2 connection (`client.sftp()`):
 *   - no new certificate, approval or login — approval, expiry and
 *     revocation already govern that connection, and transfers die with it;
 *   - it works for certificate, Keystore-credential and Quick Connect
 *     sessions alike;
 *   - it runs as the terminal's Unix user, so the target's own file
 *     permissions are the access boundary. Paths are NOT confined to the
 *     home directory: anything that user can read over SFTP, they could
 *     already `cat` in the terminal.
 *
 * What Shellius adds on top is the Files-panel mode (NONE / DOWNLOAD / FULL,
 * fixed on the hub record when the session opened — see fileTransferRules)
 * and the org kill switch, both checked on EVERY call, plus audit.
 *
 * Uploads are chunked (each chunk ≤ chunkBytes, far below Cloudflare's 100 MB
 * request cap) and written with positional SFTP writes into a part file next
 * to the target, so chunks can arrive out of order, in parallel and retried
 * one by one; the part file is renamed into place only once every chunk has
 * arrived with a matching SHA-256. State lives in Redis (`ft:up:*`) so a page
 * reload can resume while the session is alive.
 *
 * Downloads are authorised by a short-lived ticket (`ft:dl:*`) so the browser
 * can do a native download (resumable with Range) without the JWT in a URL.
 *
 * Never logged or audited: file contents, tickets.
 */

import crypto from 'crypto';
import { posix } from 'path';
import { PassThrough, Readable, finished } from 'stream';
import { promisify } from 'util';
import yazl from 'yazl';

import prisma from '../config/db.js';
import redis from '../config/redis.js';
import ApiError from '../utils/ApiError.js';
import logger from '../utils/logger.js';
import * as hub from './terminalHub.js';
import { getFileTransferSettings } from './orgService.js';
import { log as auditLog } from './auditService.js';

const finishedAsync = promisify(finished);

export const MAX_CONCURRENT_TRANSFERS = 3;
export const UPLOAD_TTL_SECONDS = 24 * 60 * 60;
export const TICKET_TTL_SECONDS = 10 * 60;
const FILE_TRANSFERS_CAP = 500; // Session.metadata.fileTransfers
const MAX_PATH_LENGTH = 4096;
const SYMLINK_LOOKUPS_MAX = 500; // readlink calls per listing

// Pipelining: one SFTP request per piece, several in flight, so throughput is
// not bounded by one round trip per 32-256 KB to a far-away target.
const IO_PIECE_MAX = 256 * 1024;
const IO_DEPTH = 16;

const UPLOAD_KEY = (id) => `ft:up:${id}`;
const CHUNKS_KEY = (id) => `ft:up:${id}:c`;
const TICKET_KEY = (t) => `ft:dl:${t}`;

const PART_INFIX = '.shellius-part-';
const PART_RE = /^\..+\.shellius-part-([A-Za-z0-9_-]{16,64})$/;
const SHA256_RE = /^[0-9a-f]{64}$/;

// SFTP status codes (draft-ietf-secsh-filexfer-02, what OpenSSH speaks).
const SFTP = { EOF: 1, NO_SUCH_FILE: 2, PERMISSION_DENIED: 3, FAILURE: 4 };

export const ACTIONS = {
  download: 'session.file.download',
  download_zip: 'session.file.download_zip',
  upload: 'session.file.upload',
  mkdir: 'session.file.mkdir',
  rename: 'session.file.rename',
  delete: 'session.file.delete',
};

// ---------------------------------------------------------------------------
// Per-hub-session state (in memory, like the hub itself)
// ---------------------------------------------------------------------------

/**
 * sessionId -> {
 *   sftpPromise, home,
 *   active: Map<key, refcount>  — transfers holding one of the 3 slots,
 *   uploads: Set<uploadId>, tickets: Set<ticket>
 * }
 */
const states = new Map();

function stateFor(sessionId) {
  let st = states.get(sessionId);
  if (!st) {
    st = { sftpPromise: null, home: null, active: new Map(), uploads: new Set(), tickets: new Set() };
    states.set(sessionId, st);
  }
  return st;
}

/**
 * Take one of the session's transfer slots. An upload holds one slot however
 * many of its chunks are in flight (the browser sends three at a time), so
 * `key` is shared by all chunks of an upload and refcounted.
 * @returns {() => void} release (idempotent)
 */
function acquireSlot(sessionId, key) {
  const st = stateFor(sessionId);
  const held = st.active.get(key) || 0;
  if (held === 0 && st.active.size >= MAX_CONCURRENT_TRANSFERS) {
    throw new ApiError(429, `At most ${MAX_CONCURRENT_TRANSFERS} transfers can run at once on one session`, {
      code: 'TOO_MANY_TRANSFERS',
    });
  }
  st.active.set(key, held + 1);
  let released = false;
  return () => {
    if (released) return;
    released = true;
    const n = (st.active.get(key) || 1) - 1;
    if (n <= 0) st.active.delete(key);
    else st.active.set(key, n);
  };
}

// ---------------------------------------------------------------------------
// SFTP plumbing
// ---------------------------------------------------------------------------

function call(sftp, method, ...args) {
  return new Promise((resolve, reject) => {
    try {
      sftp[method](...args, (err, ...rest) => (err ? reject(err) : resolve(rest.length > 1 ? rest : rest[0])));
    } catch (err) {
      reject(err);
    }
  });
}

/** One cached SFTP channel per hub session, reopened if the server closes it. */
async function getSftp(rec) {
  const st = stateFor(rec.id);
  if (!st.sftpPromise) {
    st.sftpPromise = new Promise((resolve, reject) => {
      try {
        rec.client.sftp((err, sftp) => {
          if (err) return reject(err);
          const reset = () => {
            if (states.get(rec.id) === st) st.sftpPromise = null;
          };
          sftp.on?.('close', reset);
          sftp.on?.('end', reset);
          sftp.on?.('error', reset);
          resolve(sftp);
        });
      } catch (err) {
        reject(err);
      }
    }).catch((err) => {
      st.sftpPromise = null;
      logger.warn('sftpService: could not open SFTP channel', { sessionId: rec.id, error: err.message });
      throw new ApiError(502, 'The server did not allow an SFTP channel on this session', { code: 'SFTP_UNAVAILABLE' });
    });
  }
  return st.sftpPromise;
}

async function homeOf(rec, sftp) {
  const st = stateFor(rec.id);
  if (!st.home) {
    try {
      st.home = await call(sftp, 'realpath', '.');
    } catch {
      st.home = '/';
    }
  }
  return st.home;
}

/** Map an SFTP status error to the contract's error codes. */
function sftpError(err, path, { failure } = {}) {
  if (err instanceof ApiError) return err;
  switch (err?.code) {
    case SFTP.NO_SUCH_FILE:
      return new ApiError(404, `No such file or folder: ${path}`, { code: 'PATH_NOT_FOUND' });
    case SFTP.PERMISSION_DENIED:
      return new ApiError(403, `Permission denied: ${path}`, { code: 'SFTP_PERMISSION_DENIED' });
    case SFTP.FAILURE:
      if (failure) return failure;
      return new ApiError(409, `The server refused the operation on ${path}`, { code: 'SFTP_FAILURE' });
    default:
      logger.warn('sftpService: unexpected SFTP error', { error: err?.message, code: err?.code });
      return new ApiError(502, 'File operation failed on the server', { code: 'SFTP_FAILURE' });
  }
}

async function lstatOrNull(sftp, path) {
  try {
    return await call(sftp, 'lstat', path);
  } catch (err) {
    if (err?.code === SFTP.NO_SUCH_FILE) return null;
    throw sftpError(err, path);
  }
}

async function openHandle(sftp, path, flags) {
  try {
    return await call(sftp, 'open', path, flags);
  } catch (err) {
    throw sftpError(err, path);
  }
}

async function closeHandle(sftp, handle) {
  try {
    await call(sftp, 'close', handle);
  } catch {
    /* best effort */
  }
}

function pieceSize(limit) {
  return Math.max(16 * 1024, Math.min(IO_PIECE_MAX, limit || 32 * 1024));
}

/** Positional write of `buf` at `position`, IO_DEPTH pieces in flight. */
async function writeAt(sftp, handle, buf, position) {
  const piece = pieceSize(sftp._maxWriteLen);
  let next = 0;
  const worker = async () => {
    while (next < buf.length) {
      const off = next;
      const len = Math.min(piece, buf.length - off);
      next += len;
      await call(sftp, 'write', handle, buf, off, len, position + off);
    }
  };
  await Promise.all(Array.from({ length: Math.min(IO_DEPTH, Math.ceil(buf.length / piece) || 1) }, worker));
}

/** Read exactly `len` bytes at `position` unless EOF comes first. */
async function readAt(sftp, handle, position, len) {
  const buf = Buffer.allocUnsafe(len);
  let got = 0;
  while (got < len) {
    const [n] = await call(sftp, 'read', handle, buf, got, len - got, position + got);
    if (!n) break; // EOF
    got += n;
  }
  return got === len ? buf : buf.subarray(0, got);
}

/**
 * Readable over [start, endExclusive) of an open SFTP handle, with IO_DEPTH
 * reads in flight and output kept in order. A file that is shorter than
 * expected ends the stream early (`truncated` is set) rather than erroring,
 * which is what a zip of a log folder that is being written to wants.
 */
class SftpRangeReader extends Readable {
  constructor(sftp, handle, start, endExclusive) {
    super({ highWaterMark: 1024 * 1024 });
    this.sftp = sftp;
    this.handle = handle;
    this.pos = start;
    this.end = endExclusive;
    this.piece = pieceSize(sftp._maxReadLen);
    this.inflight = [];
    this.waiting = false;
    this.truncated = false;
    this.bytesRead = 0;
  }

  _read() {
    this.pump();
  }

  pump() {
    while (this.inflight.length < IO_DEPTH && this.pos < this.end) {
      const len = Math.min(this.piece, this.end - this.pos);
      const p = readAt(this.sftp, this.handle, this.pos, len).then((buf) => ({ buf, len }));
      p.catch(() => {}); // surfaced in order below
      this.inflight.push(p);
      this.pos += len;
    }
    if (this.waiting || this.destroyed) return;
    if (this.inflight.length === 0) {
      this.push(null);
      return;
    }
    this.waiting = true;
    this.inflight.shift().then(
      ({ buf, len }) => {
        this.waiting = false;
        if (this.destroyed) return;
        this.bytesRead += buf.length;
        if (buf.length < len) {
          // Shorter than the size we saw: stop here, drop later pieces.
          this.truncated = true;
          this.inflight = [];
          this.pos = this.end;
          if (buf.length) this.push(buf);
          this.push(null);
          return;
        }
        if (this.push(buf)) this.pump();
      },
      (err) => {
        this.waiting = false;
        this.destroy(err);
      }
    );
  }
}

// ---------------------------------------------------------------------------
// Paths and entries
// ---------------------------------------------------------------------------

function resolvePath(input, home) {
  if (input === undefined || input === null || input === '') return home;
  if (typeof input !== 'string' || input.length > MAX_PATH_LENGTH || input.includes('\0')) {
    throw new ApiError(400, 'Invalid path', { code: 'INVALID_PATH' });
  }
  const abs = input.startsWith('/') ? input : posix.join(home, input);
  const norm = posix.normalize(abs);
  return norm.length > 1 && norm.endsWith('/') ? norm.slice(0, -1) : norm;
}

function typeOf(mode) {
  switch (mode & 0o170000) {
    case 0o040000:
      return 'dir';
    case 0o100000:
      return 'file';
    case 0o120000:
      return 'symlink';
    default:
      return 'other';
  }
}

function toEntry(path, attrs, linkTarget = null) {
  const type = typeOf(attrs.mode);
  return {
    name: path === '/' ? '/' : posix.basename(path),
    path,
    type,
    size: Number(attrs.size) || 0,
    mtime: attrs.mtime ? new Date(attrs.mtime * 1000).toISOString() : null,
    mode: ((attrs.mode ?? 0) & 0o7777).toString(8).padStart(4, '0'),
    linkTarget: type === 'symlink' ? linkTarget : null,
  };
}

async function entryFor(sftp, path) {
  let attrs;
  try {
    attrs = await call(sftp, 'lstat', path);
  } catch (err) {
    throw sftpError(err, path);
  }
  let link = null;
  if (typeOf(attrs.mode) === 'symlink') {
    link = await call(sftp, 'readlink', path).catch(() => null);
  }
  return toEntry(path, attrs, link);
}

function compareEntries(a, b) {
  const ad = a.type === 'dir' ? 0 : 1;
  const bd = b.type === 'dir' ? 0 : 1;
  if (ad !== bd) return ad - bd;
  const an = a.name.toLowerCase();
  const bn = b.name.toLowerCase();
  if (an !== bn) return an < bn ? -1 : 1;
  return a.name < b.name ? -1 : a.name > b.name ? 1 : 0;
}

export function humanSize(bytes) {
  const units = ['B', 'KB', 'MB', 'GB', 'TB'];
  let n = Number(bytes) || 0;
  let i = 0;
  while (n >= 1024 && i < units.length - 1) {
    n /= 1024;
    i += 1;
  }
  return i === 0 ? `${n} B` : `${n.toFixed(1)} ${units[i]}`;
}

/**
 * RFC 6266 / 5987 attachment header: an ASCII fallback for old clients plus
 * the exact UTF-8 name. Quotes, backslashes and control characters (CR/LF —
 * header injection) never reach the quoted form.
 */
export function contentDisposition(filename) {
  const name = String(filename || 'download');
  const ascii = name.replace(/[^\x20-\x7e]/g, '_').replace(/["\\]/g, '_') || 'download';
  const pct = encodeURIComponent(name).replace(/['()*]/g, (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`);
  return `attachment; filename="${ascii}"; filename*=UTF-8''${pct}`;
}

/**
 * Parse a single-range `Range` header (RFC 9110 14.1).
 * @returns {null | 'unsatisfiable' | {start:number, end:number}} null = serve the whole file
 */
export function parseRange(header, size) {
  if (!header || typeof header !== 'string') return null;
  const m = /^bytes=(\d*)-(\d*)$/.exec(header.trim());
  if (!m) return null; // multi-range or another unit: allowed to ignore
  const [, a, b] = m;
  if (a === '' && b === '') return null;
  if (a === '') {
    const n = Number(b);
    if (n === 0 || size === 0) return 'unsatisfiable';
    return { start: Math.max(0, size - n), end: size - 1 };
  }
  const start = Number(a);
  if (b !== '' && Number(b) < start) return null; // invalid range spec: ignore
  if (start >= size) return 'unsatisfiable';
  const end = b === '' ? size - 1 : Math.min(Number(b), size - 1);
  return { start, end };
}

// ---------------------------------------------------------------------------
// Context: ownership, mode, kill switch — on every call
// ---------------------------------------------------------------------------

function ownedRecord(sessionId, owner) {
  try {
    return hub.requireOwned(sessionId, owner.userId, owner.orgId);
  } catch (err) {
    if (err instanceof hub.HubError) throw new ApiError(err.httpStatus, err.message, { code: err.code });
    throw err;
  }
}

function effectiveSessionMode(rec, settings) {
  if (!settings.enabled) return 'NONE';
  return rec.fileTransfer?.mode || 'NONE';
}

function audit(rec, owner, action, metadata = {}) {
  return auditLog({
    orgId: rec.orgId,
    actorId: rec.userId,
    action,
    resourceType: 'Session',
    resourceId: rec.id,
    metadata: { serverId: rec.meta?.serverId ?? null, ...metadata },
    ipAddress: owner?.ip ?? null,
    userAgent: owner?.userAgent ?? undefined,
  });
}

/**
 * @param {string} sessionId
 * @param {{userId:string, orgId:string, ip?:string, userAgent?:string}} owner
 * @param {object} opts
 * @param {'DOWNLOAD'|'FULL'} opts.need
 * @param {string} [opts.action]     - audit action whose `.denied` variant a refusal writes
 * @param {object} [opts.auditMeta]  - extra metadata on the denial
 */
async function context(sessionId, owner, { need, action, auditMeta } = {}) {
  const rec = ownedRecord(sessionId, owner);
  const settings = await getFileTransferSettings(rec.orgId);
  const mode = effectiveSessionMode(rec, settings);
  let refusal = null;
  if (mode === 'NONE') {
    refusal = new ApiError(403, settings.enabled ? 'File transfer is not allowed on this session' : 'File transfer is turned off for this organization', {
      code: 'FILE_TRANSFER_DISABLED',
    });
  } else if (need === 'FULL' && mode !== 'FULL') {
    refusal = new ApiError(403, 'Upload and changes are not allowed on this session (download only)', { code: 'UPLOAD_NOT_ALLOWED' });
  }
  if (refusal) {
    if (action) await audit(rec, owner, `${action}.denied`, { ...auditMeta, reason: refusal.code, mode });
    throw refusal;
  }
  const sftp = await getSftp(rec);
  const home = await homeOf(rec, sftp);
  return { rec, settings, mode, sftp, home };
}

function publicLimits(mode, settings) {
  return { mode, maxBytes: settings.maxBytes, chunkBytes: settings.chunkBytes };
}

/**
 * Overlay the org's live settings on hub public shapes (GET
 * /api/terminal/sessions): the kill switch and current limits apply to
 * sessions that were opened before they changed.
 */
export async function decorateSessions(orgId, sessions) {
  if (!sessions.length) return sessions;
  let settings;
  try {
    settings = await getFileTransferSettings(orgId);
  } catch {
    return sessions;
  }
  return sessions.map((s) => ({
    ...s,
    fileTransfer: publicLimits(settings.enabled ? s.fileTransfer?.mode || 'NONE' : 'NONE', settings),
  }));
}

// ---------------------------------------------------------------------------
// Session history: Session.metadata.fileTransfers + recording marker
// ---------------------------------------------------------------------------

async function recordTransfer(rec, { action, path, size }) {
  const item = { at: new Date().toISOString(), action, path, size };
  try {
    // One atomic statement so parallel transfers can't lose each other's
    // entries (a read-modify-write through Prisma could). Keeps the newest
    // FILE_TRANSFERS_CAP entries.
    await prisma.$executeRaw`
      UPDATE "sessions"
      SET "metadata" = jsonb_set(
        COALESCE("metadata", '{}'::jsonb),
        '{fileTransfers}',
        (
          SELECT COALESCE(jsonb_agg(e ORDER BY ord), '[]'::jsonb)
          FROM (
            SELECT e, ord
            FROM jsonb_array_elements(
              CASE WHEN jsonb_typeof("metadata"->'fileTransfers') = 'array' THEN "metadata"->'fileTransfers' ELSE '[]'::jsonb END
              || ${JSON.stringify([item])}::jsonb
            ) WITH ORDINALITY AS t(e, ord)
            ORDER BY ord DESC
            LIMIT ${FILE_TRANSFERS_CAP}
          ) newest
        )
      )
      WHERE "id" = ${rec.id}`;
  } catch (err) {
    logger.warn('sftpService: could not record transfer on session', { sessionId: rec.id, error: err.message });
  }
  hub.recordMarker(rec.id, `${action} ${path} (${humanSize(size)})`);
}

// ---------------------------------------------------------------------------
// Browse
// ---------------------------------------------------------------------------

/** GET /sessions/:id/files */
export async function list(sessionId, owner, { path } = {}) {
  const { rec, settings, mode, sftp, home } = await context(sessionId, owner, { need: 'DOWNLOAD' });
  const dir = resolvePath(path, home);

  const attrs = await lstatOrNull(sftp, dir);
  if (!attrs) throw new ApiError(404, `No such folder: ${dir}`, { code: 'PATH_NOT_FOUND' });
  // A symlink to a folder is browsable (readdir follows it); anything else isn't.
  if (typeOf(attrs.mode) === 'file' || typeOf(attrs.mode) === 'other') {
    throw new ApiError(400, `Not a folder: ${dir}`, { code: 'NOT_A_DIRECTORY' });
  }

  let raw;
  try {
    raw = await call(sftp, 'readdir', dir);
  } catch (err) {
    throw sftpError(err, dir, { failure: new ApiError(400, `Not a folder: ${dir}`, { code: 'NOT_A_DIRECTORY' }) });
  }

  const entries = [];
  const parts = [];
  let symlinkLookups = 0;
  for (const item of raw) {
    const name = item.filename;
    if (name === '.' || name === '..') continue;
    const full = dir === '/' ? `/${name}` : `${dir}/${name}`;
    const partMatch = PART_RE.exec(name);
    if (partMatch) {
      // Shellius's own in-progress uploads: never shown.
      parts.push({ path: full, uploadId: partMatch[1] });
      continue;
    }
    const entry = toEntry(full, item.attrs);
    if (entry.type === 'symlink' && symlinkLookups < SYMLINK_LOOKUPS_MAX) {
      symlinkLookups += 1;
      entry.linkTarget = await call(sftp, 'readlink', full).catch(() => null);
    }
    entries.push(entry);
  }
  entries.sort(compareEntries);

  if (mode === 'FULL' && parts.length) sweepStaleParts(rec, sftp, parts);

  return {
    path: dir,
    home,
    parent: dir === '/' ? null : posix.dirname(dir),
    entries,
    fileTransfer: publicLimits(mode, settings),
  };
}

/**
 * Part files whose upload no longer exists in Redis (abandoned before a
 * restart, or by a session that ended without reaching the cleanup) are
 * deleted the next time someone with upload rights lists that folder.
 * Fire and forget: the listing never waits on it.
 */
function sweepStaleParts(rec, sftp, parts) {
  (async () => {
    for (const { path, uploadId } of parts) {
      if (await redis.exists(UPLOAD_KEY(uploadId))) continue;
      await call(sftp, 'unlink', path).then(
        () => logger.info('sftpService: removed stale part file', { sessionId: rec.id, uploadId }),
        () => {}
      );
    }
  })().catch(() => {});
}

/** GET /sessions/:id/files/stat */
export async function stat(sessionId, owner, { path } = {}) {
  const { sftp, home } = await context(sessionId, owner, { need: 'DOWNLOAD' });
  const target = resolvePath(path, home);
  return { entry: await entryFor(sftp, target) };
}

// ---------------------------------------------------------------------------
// Changes (FULL only)
// ---------------------------------------------------------------------------

/** POST /sessions/:id/files/mkdir */
export async function mkdir(sessionId, owner, { path }) {
  const { rec, sftp, home } = await context(sessionId, owner, { need: 'FULL', action: ACTIONS.mkdir, auditMeta: { path } });
  const target = resolvePath(path, home);
  if (await lstatOrNull(sftp, target)) {
    throw new ApiError(409, `Already exists: ${target}`, { code: 'ALREADY_EXISTS' });
  }
  try {
    await call(sftp, 'mkdir', target);
  } catch (err) {
    throw sftpError(err, target, { failure: new ApiError(409, `Could not create ${target}`, { code: 'ALREADY_EXISTS' }) });
  }
  await audit(rec, owner, ACTIONS.mkdir, { path: target });
  return { entry: await entryFor(sftp, target) };
}

const supportsPosixRename = (sftp) => sftp?._extensions?.['posix-rename@openssh.com'] === '1';

/**
 * Move `from` onto `to`. Plain SFTP rename refuses an existing target (that
 * is what makes "no overwrite" race-free); overwriting uses the OpenSSH
 * posix-rename extension, which replaces atomically.
 */
async function moveInto(sftp, from, to, { overwrite, targetExists }) {
  if (overwrite && targetExists) {
    if (supportsPosixRename(sftp)) {
      await call(sftp, 'ext_openssh_rename', from, to);
      return;
    }
    await call(sftp, 'unlink', to);
  }
  await call(sftp, 'rename', from, to);
}

/** POST /sessions/:id/files/rename */
export async function rename(sessionId, owner, { from, to, overwrite = false }) {
  const { rec, sftp, home } = await context(sessionId, owner, {
    need: 'FULL',
    action: ACTIONS.rename,
    auditMeta: { from, to },
  });
  const src = resolvePath(from, home);
  const dst = resolvePath(to, home);
  if (!(await lstatOrNull(sftp, src))) throw new ApiError(404, `No such file or folder: ${src}`, { code: 'PATH_NOT_FOUND' });
  const existing = src === dst ? null : await lstatOrNull(sftp, dst);
  if (existing && !overwrite) throw new ApiError(409, `Already exists: ${dst}`, { code: 'ALREADY_EXISTS' });
  if (existing && typeOf(existing.mode) === 'dir') {
    throw new ApiError(400, `Cannot replace a folder: ${dst}`, { code: 'IS_A_DIRECTORY' });
  }
  if (src !== dst) {
    try {
      await moveInto(sftp, src, dst, { overwrite, targetExists: !!existing });
    } catch (err) {
      throw sftpError(err, dst, { failure: new ApiError(409, `Could not move to ${dst}`, { code: 'ALREADY_EXISTS' }) });
    }
  }
  await audit(rec, owner, ACTIONS.rename, { from: src, to: dst, overwrite: !!existing });
  return { entry: await entryFor(sftp, dst) };
}

/** DELETE /sessions/:id/files — a file, a symlink (not its target) or an empty folder. */
export async function remove(sessionId, owner, { path }) {
  const { rec, sftp, home } = await context(sessionId, owner, { need: 'FULL', action: ACTIONS.delete, auditMeta: { path } });
  const target = resolvePath(path, home);
  const attrs = await lstatOrNull(sftp, target);
  if (!attrs) throw new ApiError(404, `No such file or folder: ${target}`, { code: 'PATH_NOT_FOUND' });
  const type = typeOf(attrs.mode);
  try {
    if (type === 'dir') await call(sftp, 'rmdir', target);
    else await call(sftp, 'unlink', target);
  } catch (err) {
    // OpenSSH answers a non-empty rmdir with a bare FAILURE.
    throw sftpError(err, target, {
      failure:
        type === 'dir'
          ? new ApiError(409, `Folder is not empty: ${target}`, { code: 'NOT_EMPTY' })
          : new ApiError(409, `Could not delete ${target}`, { code: 'SFTP_FAILURE' }),
    });
  }
  await audit(rec, owner, ACTIONS.delete, { path: target, type, size: Number(attrs.size) || 0 });
  return { path: target };
}

// ---------------------------------------------------------------------------
// Chunked uploads
// ---------------------------------------------------------------------------

function chunkLength(meta, index) {
  if (index < meta.chunkCount - 1) return meta.chunkBytes;
  return meta.size - meta.chunkBytes * (meta.chunkCount - 1);
}

async function loadUpload(rec, uploadId) {
  if (typeof uploadId !== 'string' || !/^[A-Za-z0-9_-]{16,64}$/.test(uploadId)) {
    throw new ApiError(404, 'Upload not found', { code: 'UPLOAD_NOT_FOUND' });
  }
  const raw = await redis.hgetall(UPLOAD_KEY(uploadId));
  // Bound to the hub session (and so to its owner): another session — even
  // the same user's — can't touch it.
  if (!raw || !raw.sessionId || raw.sessionId !== rec.id || raw.userId !== rec.userId || raw.orgId !== rec.orgId) {
    throw new ApiError(404, 'Upload not found', { code: 'UPLOAD_NOT_FOUND' });
  }
  return {
    uploadId,
    path: raw.path,
    partPath: raw.partPath,
    size: Number(raw.size),
    chunkBytes: Number(raw.chunkBytes),
    chunkCount: Number(raw.chunkCount),
    overwrite: raw.overwrite === '1',
    createdAt: Number(raw.createdAt),
  };
}

async function dropUploadState(sessionId, uploadId) {
  await redis.del(UPLOAD_KEY(uploadId), CHUNKS_KEY(uploadId)).catch(() => {});
  states.get(sessionId)?.uploads.delete(uploadId);
}

/** POST /sessions/:id/files/uploads */
export async function createUpload(sessionId, owner, { path, size, overwrite = false }) {
  const { rec, settings, sftp, home } = await context(sessionId, owner, {
    need: 'FULL',
    action: ACTIONS.upload,
    auditMeta: { path, size },
  });
  const target = resolvePath(path, home);
  if (target === '/') throw new ApiError(400, 'Invalid upload path', { code: 'INVALID_PATH' });
  if (!Number.isSafeInteger(size) || size < 0) throw new ApiError(400, 'size must be a non-negative integer');
  if (size > settings.maxBytes) {
    await audit(rec, owner, `${ACTIONS.upload}.denied`, { path: target, size, reason: 'FILE_TOO_LARGE', maxBytes: settings.maxBytes });
    throw new ApiError(413, `File is larger than the ${humanSize(settings.maxBytes)} limit`, {
      code: 'FILE_TOO_LARGE',
      details: { maxBytes: settings.maxBytes },
    });
  }

  const dir = posix.dirname(target);
  const dirAttrs = await lstatOrNull(sftp, dir);
  if (!dirAttrs) throw new ApiError(404, `No such folder: ${dir}`, { code: 'PATH_NOT_FOUND' });
  if (typeOf(dirAttrs.mode) === 'file' || typeOf(dirAttrs.mode) === 'other') {
    throw new ApiError(400, `Not a folder: ${dir}`, { code: 'NOT_A_DIRECTORY' });
  }
  const existing = await lstatOrNull(sftp, target);
  if (existing && typeOf(existing.mode) === 'dir') throw new ApiError(400, `A folder has that name: ${target}`, { code: 'IS_A_DIRECTORY' });
  if (existing && !overwrite) throw new ApiError(409, `Already exists: ${target}`, { code: 'ALREADY_EXISTS' });

  const uploadId = crypto.randomBytes(16).toString('base64url');
  const partPath = posix.join(dir, `.${posix.basename(target)}${PART_INFIX}${uploadId}`);
  const chunkBytes = settings.chunkBytes; // fixed for the life of this upload
  const chunkCount = size === 0 ? 0 : Math.ceil(size / chunkBytes);

  // Create (and truncate) the part file now: permission problems surface
  // here, before the browser has sent a single chunk.
  const handle = await openHandle(sftp, partPath, 'w');
  await closeHandle(sftp, handle);

  await redis
    .multi()
    .hset(UPLOAD_KEY(uploadId), {
      orgId: rec.orgId,
      userId: rec.userId,
      sessionId: rec.id,
      path: target,
      partPath,
      size: String(size),
      chunkBytes: String(chunkBytes),
      chunkCount: String(chunkCount),
      overwrite: overwrite ? '1' : '0',
      createdAt: String(Date.now()),
    })
    .expire(UPLOAD_KEY(uploadId), UPLOAD_TTL_SECONDS)
    .exec();
  stateFor(rec.id).uploads.add(uploadId);

  return { uploadId, chunkBytes, chunkCount, partPath };
}

/**
 * First half of PUT .../chunks/:index — everything that can be refused
 * before the body is read (ownership, mode, upload, index, slot), so a
 * refused chunk costs no 16 MB of buffering. Returns the exact body length
 * the route's parser must accept and a `write(body, sha256Hex)`.
 */
export async function beginChunk(sessionId, owner, { uploadId, index }) {
  const { rec, sftp } = await context(sessionId, owner, { need: 'FULL', action: ACTIONS.upload, auditMeta: { uploadId } });
  const meta = await loadUpload(rec, uploadId);
  const i = Number(index);
  if (!Number.isInteger(i) || i < 0 || i >= meta.chunkCount) {
    throw new ApiError(400, `Chunk index must be between 0 and ${meta.chunkCount - 1}`, { code: 'CHUNK_INDEX_INVALID' });
  }
  const expectedLength = chunkLength(meta, i);
  const release = acquireSlot(rec.id, `up:${uploadId}`);

  const refuse = async (status, code, message, extra = {}) => {
    await audit(rec, owner, `${ACTIONS.upload}.denied`, { path: meta.path, uploadId, index: i, reason: code, ...extra });
    return new ApiError(status, message, { code });
  };

  async function write(body, sha256Header) {
    const data = Buffer.isBuffer(body) ? body : Buffer.alloc(0);
    if (data.length !== expectedLength) {
      throw await refuse(400, 'CHUNK_SIZE_MISMATCH', `Chunk ${i} must be exactly ${expectedLength} bytes (got ${data.length})`, {
        expected: expectedLength,
        received: data.length,
      });
    }
    const claimed = String(sha256Header || '').trim().toLowerCase();
    const actual = crypto.createHash('sha256').update(data).digest('hex');
    if (!SHA256_RE.test(claimed) || claimed !== actual) {
      throw await refuse(422, 'CHUNK_HASH_MISMATCH', `Chunk ${i} does not match its X-Chunk-Sha256`);
    }

    // Already have this exact chunk (a retry whose first response was lost):
    // nothing to write.
    const previous = await redis.hget(CHUNKS_KEY(uploadId), String(i));
    if (previous !== actual) {
      const handle = await openHandle(sftp, meta.partPath, 'r+');
      try {
        await writeAt(sftp, handle, data, i * meta.chunkBytes);
      } catch (err) {
        throw sftpError(err, meta.path);
      } finally {
        await closeHandle(sftp, handle);
      }
      await redis
        .multi()
        .hset(CHUNKS_KEY(uploadId), String(i), actual)
        .expire(CHUNKS_KEY(uploadId), UPLOAD_TTL_SECONDS)
        .exec();
    }
    const received = await redis.hlen(CHUNKS_KEY(uploadId));
    return { index: i, received };
  }

  return { expectedLength, release, write };
}

/** GET /sessions/:id/files/uploads/:uploadId — resume support. */
export async function getUpload(sessionId, owner, { uploadId }) {
  const rec = ownedRecord(sessionId, owner);
  const meta = await loadUpload(rec, uploadId);
  const hashes = await redis.hkeys(CHUNKS_KEY(uploadId));
  const received = hashes.map(Number).filter((n) => Number.isInteger(n)).sort((a, b) => a - b);
  return {
    uploadId,
    path: meta.path,
    size: meta.size,
    chunkBytes: meta.chunkBytes,
    chunkCount: meta.chunkCount,
    received,
  };
}

/** sha256 over the lowercase hex chunk hashes in index order (UTF-8). */
export function manifestHash(hashesInOrder) {
  return crypto.createHash('sha256').update(hashesInOrder.join(''), 'utf8').digest('hex');
}

/** POST /sessions/:id/files/uploads/:uploadId/complete */
export async function completeUpload(sessionId, owner, { uploadId }) {
  const { rec, sftp } = await context(sessionId, owner, { need: 'FULL', action: ACTIONS.upload, auditMeta: { uploadId } });
  const meta = await loadUpload(rec, uploadId);
  const hashes = await redis.hgetall(CHUNKS_KEY(uploadId));

  const missing = [];
  const ordered = [];
  for (let i = 0; i < meta.chunkCount; i += 1) {
    const h = hashes[String(i)];
    if (!h) missing.push(i);
    else ordered.push(h);
  }
  if (missing.length) {
    throw new ApiError(409, `${missing.length} of ${meta.chunkCount} chunks have not arrived yet`, {
      code: 'UPLOAD_INCOMPLETE',
      details: { missing },
    });
  }

  const partAttrs = await lstatOrNull(sftp, meta.partPath);
  if (!partAttrs) {
    // Someone deleted the part file under us; the upload can't be recovered.
    await dropUploadState(rec.id, uploadId);
    throw new ApiError(404, 'The partial upload is gone from the server; start the upload again', { code: 'UPLOAD_NOT_FOUND' });
  }
  if (Number(partAttrs.size) !== meta.size) {
    throw new ApiError(409, `The partial upload is ${partAttrs.size} bytes, expected ${meta.size}`, {
      code: 'UPLOAD_INCOMPLETE',
      details: { missing: [] },
    });
  }

  const manifestSha256 = manifestHash(ordered);
  const existing = await lstatOrNull(sftp, meta.path);
  if (existing && typeOf(existing.mode) === 'dir') throw new ApiError(400, `A folder has that name: ${meta.path}`, { code: 'IS_A_DIRECTORY' });
  if (existing && !meta.overwrite) {
    throw new ApiError(409, `Already exists: ${meta.path}`, { code: 'ALREADY_EXISTS' });
  }
  try {
    await moveInto(sftp, meta.partPath, meta.path, { overwrite: meta.overwrite, targetExists: !!existing });
  } catch (err) {
    throw sftpError(err, meta.path, { failure: new ApiError(409, `Already exists: ${meta.path}`, { code: 'ALREADY_EXISTS' }) });
  }
  await dropUploadState(rec.id, uploadId);

  const durationMs = meta.createdAt ? Date.now() - meta.createdAt : null;
  await audit(rec, owner, ACTIONS.upload, {
    path: meta.path,
    size: meta.size,
    manifestSha256,
    chunkCount: meta.chunkCount,
    overwrite: !!existing,
    durationMs,
  });
  await recordTransfer(rec, { action: 'upload', path: meta.path, size: meta.size });

  return { entry: await entryFor(sftp, meta.path), manifestSha256 };
}

/**
 * DELETE /sessions/:id/files/uploads/:uploadId. Ownership only — no mode
 * check, so an upload can still be cleaned up after the kill switch flips.
 */
export async function abortUpload(sessionId, owner, { uploadId }) {
  const rec = ownedRecord(sessionId, owner);
  const meta = await loadUpload(rec, uploadId);
  try {
    const sftp = await getSftp(rec);
    await call(sftp, 'unlink', meta.partPath).catch(() => {});
  } finally {
    await dropUploadState(rec.id, uploadId);
  }
  return { uploadId };
}

// ---------------------------------------------------------------------------
// Download tickets
// ---------------------------------------------------------------------------

/**
 * Walk a folder for a zip (no symlink following). Throws ZIP_LIMIT_EXCEEDED
 * as soon as a limit is passed, so a huge tree is not walked to the end.
 */
async function walkTree(sftp, root, { maxFiles, maxBytes }) {
  const files = [];
  const dirs = [];
  const skipped = [];
  let totalBytes = 0;
  const queue = [''];
  while (queue.length) {
    const rel = queue.shift();
    const abs = rel ? `${root === '/' ? '' : root}/${rel}` : root;
    let items;
    try {
      items = await call(sftp, 'readdir', abs);
    } catch (err) {
      if (!rel) throw sftpError(err, abs);
      skipped.push({ path: rel, reason: err?.code === SFTP.PERMISSION_DENIED ? 'folder not readable (permission denied)' : 'folder not readable' });
      continue;
    }
    if (rel) dirs.push(rel);
    for (const item of items) {
      const name = item.filename;
      if (name === '.' || name === '..' || PART_RE.test(name)) continue;
      const childRel = rel ? `${rel}/${name}` : name;
      const type = typeOf(item.attrs.mode);
      if (type === 'dir') queue.push(childRel);
      else if (type === 'file') {
        const size = Number(item.attrs.size) || 0;
        files.push({ rel: childRel, abs: `${abs === '/' ? '' : abs}/${name}`, size, mtime: item.attrs.mtime, mode: item.attrs.mode });
        totalBytes += size;
        if (files.length > maxFiles || totalBytes > maxBytes) {
          throw new ApiError(413, `Folder is too large to zip (limit ${maxFiles} files / ${humanSize(maxBytes)})`, {
            code: 'ZIP_LIMIT_EXCEEDED',
            details: { maxFiles, maxBytes },
          });
        }
      } else if (type === 'symlink') skipped.push({ path: childRel, reason: 'symbolic link (not followed)' });
      else skipped.push({ path: childRel, reason: 'not a regular file' });
    }
  }
  return { files, dirs, skipped, totalBytes };
}

/** POST /sessions/:id/files/download-ticket */
export async function createDownloadTicket(sessionId, owner, { path, kind = 'file' }) {
  const action = kind === 'zip' ? ACTIONS.download_zip : ACTIONS.download;
  const { rec, settings, sftp, home } = await context(sessionId, owner, { need: 'DOWNLOAD', action, auditMeta: { path } });
  const target = resolvePath(path, home);
  const extra = {};

  if (kind === 'zip') {
    const attrs = await lstatOrNull(sftp, target);
    if (!attrs) throw new ApiError(404, `No such folder: ${target}`, { code: 'PATH_NOT_FOUND' });
    if (typeOf(attrs.mode) !== 'dir') throw new ApiError(400, `Not a folder: ${target}`, { code: 'NOT_A_DIRECTORY' });
    // Same pre-walk as the download itself, so the panel can say "too large"
    // instead of sending the browser to an error page.
    try {
      const walk = await walkTree(sftp, target, { maxFiles: settings.zipMaxFiles, maxBytes: settings.maxBytes });
      extra.size = walk.totalBytes;
      extra.fileCount = walk.files.length;
    } catch (err) {
      if (err.code === 'ZIP_LIMIT_EXCEEDED') {
        await audit(rec, owner, `${ACTIONS.download_zip}.denied`, { path: target, reason: 'ZIP_LIMIT_EXCEEDED' });
      }
      throw err;
    }
  } else {
    let attrs;
    try {
      attrs = await call(sftp, 'stat', target); // follows symlinks: a link to a file downloads the file
    } catch (err) {
      throw sftpError(err, target);
    }
    const type = typeOf(attrs.mode);
    if (type === 'dir') throw new ApiError(400, `Is a folder: ${target}`, { code: 'IS_A_DIRECTORY' });
    if (type !== 'file') throw new ApiError(400, `Not a regular file: ${target}`, { code: 'NOT_A_FILE' });
    if (Number(attrs.size) > settings.maxBytes) {
      await audit(rec, owner, `${ACTIONS.download}.denied`, { path: target, size: Number(attrs.size), reason: 'FILE_TOO_LARGE' });
      throw new ApiError(413, `File is larger than the ${humanSize(settings.maxBytes)} limit`, {
        code: 'FILE_TOO_LARGE',
        details: { maxBytes: settings.maxBytes },
      });
    }
    extra.size = Number(attrs.size);
  }

  const ticket = crypto.randomBytes(32).toString('base64url');
  const expiresAt = new Date(Date.now() + TICKET_TTL_SECONDS * 1000);
  await redis
    .multi()
    .hset(TICKET_KEY(ticket), {
      orgId: rec.orgId,
      userId: rec.userId,
      sessionId: rec.id,
      path: target,
      kind,
      ip: owner.ip || '',
      userAgent: owner.userAgent || '',
    })
    .expire(TICKET_KEY(ticket), TICKET_TTL_SECONDS)
    .exec();
  stateFor(rec.id).tickets.add(ticket);

  return {
    ticket,
    url: `/api/file-download?t=${encodeURIComponent(ticket)}`,
    expiresAt: expiresAt.toISOString(),
    ...(extra.size !== undefined ? { size: extra.size } : {}),
    ...(extra.fileCount !== undefined ? { fileCount: extra.fileCount } : {}),
  };
}

function ticketInvalid() {
  return new ApiError(401, 'This download link is invalid or has expired', { code: 'TICKET_INVALID' });
}

/**
 * Resolve a ticket into a live, still-permitted download. Reusable for its
 * 10 minutes (Range resume opens many requests) but only while its hub
 * session lives and the mode still allows downloads.
 */
async function redeemTicket(ticket) {
  if (typeof ticket !== 'string' || !/^[A-Za-z0-9_-]{43}$/.test(ticket)) throw ticketInvalid();
  const meta = await redis.hgetall(TICKET_KEY(ticket));
  if (!meta || !meta.sessionId) throw ticketInvalid();
  const rec = hub.get(meta.sessionId);
  if (!rec || rec.ended || rec.userId !== meta.userId || rec.orgId !== meta.orgId) {
    await redis.del(TICKET_KEY(ticket)).catch(() => {});
    throw ticketInvalid();
  }
  const owner = { userId: meta.userId, orgId: meta.orgId, ip: meta.ip || null, userAgent: meta.userAgent || undefined };
  return { meta, owner };
}

/**
 * GET /api/file-download?t= — streams a file (Range/206) or a folder as a
 * ZIP64 stream. Writes the response itself; errors before the first byte
 * are thrown as ApiError for the route's error handler.
 *
 * @param {import('express').Request} req
 * @param {import('express').Response} res
 */
export async function serveDownload(req, res) {
  const ticket = req.query?.t;
  const { meta, owner } = await redeemTicket(ticket);
  owner.ip = req.ip || owner.ip;
  owner.userAgent = req.headers['user-agent'] || owner.userAgent;
  const action = meta.kind === 'zip' ? ACTIONS.download_zip : ACTIONS.download;
  const ctx = await context(meta.sessionId, owner, { need: 'DOWNLOAD', action, auditMeta: { path: meta.path } });
  const isHead = req.method === 'HEAD';
  // Audited once per ticket, on its first real (GET) response.
  const firstResponse = async () => !isHead && (await redis.hsetnx(TICKET_KEY(ticket), 'audited', '1')) === 1;

  if (meta.kind === 'zip') return serveZip(ctx, owner, meta, res, firstResponse);
  return serveFile(ctx, owner, meta, req, res, firstResponse, isHead);
}

async function serveFile({ rec, sftp }, owner, meta, req, res, firstResponse, isHead) {
  let attrs;
  try {
    attrs = await call(sftp, 'stat', meta.path);
  } catch (err) {
    throw sftpError(err, meta.path);
  }
  if (typeOf(attrs.mode) !== 'file') throw new ApiError(400, `Not a regular file: ${meta.path}`, { code: 'NOT_A_FILE' });
  const size = Number(attrs.size) || 0;
  const mtime = attrs.mtime ? new Date(attrs.mtime * 1000) : null;
  const etag = `W/"${size.toString(16)}-${(attrs.mtime || 0).toString(16)}"`;

  // If-Range: resume only if the file is still the one the client started
  // on; otherwise send it whole rather than splice two versions together.
  let range = parseRange(req.headers.range, size);
  const ifRange = req.headers['if-range'];
  if (range && ifRange && ifRange !== etag && !(mtime && ifRange === mtime.toUTCString())) range = null;

  res.setHeader('Accept-Ranges', 'bytes');
  res.setHeader('Cache-Control', 'no-store');
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('ETag', etag);
  if (mtime) res.setHeader('Last-Modified', mtime.toUTCString());

  if (range === 'unsatisfiable') {
    res.setHeader('Content-Range', `bytes */${size}`);
    throw new ApiError(416, 'Requested range not satisfiable', { code: 'RANGE_NOT_SATISFIABLE' });
  }

  const start = range ? range.start : 0;
  const end = range ? range.end : size - 1;
  const length = size === 0 ? 0 : end - start + 1;

  res.status(range ? 206 : 200);
  res.setHeader('Content-Type', 'application/octet-stream');
  res.setHeader('Content-Disposition', contentDisposition(posix.basename(meta.path)));
  res.setHeader('Content-Length', String(length));
  if (range) res.setHeader('Content-Range', `bytes ${start}-${end}/${size}`);

  if (isHead || length === 0) {
    res.end();
    if (!isHead && (await firstResponse())) {
      await audit(rec, owner, ACTIONS.download, { path: meta.path, size, bytesSent: 0, durationMs: 0 });
      await recordTransfer(rec, { action: 'download', path: meta.path, size });
    }
    return;
  }

  const release = acquireSlot(rec.id, Symbol('download'));
  const startedAt = Date.now();
  let handle;
  try {
    handle = await openHandle(sftp, meta.path, 'r');
  } catch (err) {
    release();
    throw err;
  }
  const reader = new SftpRangeReader(sftp, handle, start, end + 1);
  let bytesSent = 0;
  reader.on('data', (b) => {
    bytesSent += b.length;
  });

  const done = async () => {
    release();
    await closeHandle(sftp, handle);
    if (await firstResponse()) {
      await audit(rec, owner, ACTIONS.download, {
        path: meta.path,
        size,
        bytesSent,
        durationMs: Date.now() - startedAt,
        ...(range ? { range: `${start}-${end}` } : {}),
      });
      await recordTransfer(rec, { action: 'download', path: meta.path, size });
    }
  };

  reader.on('error', (err) => {
    logger.warn('sftpService: download read failed', { sessionId: rec.id, error: err.message });
    res.destroy(err);
  });
  res.on('close', () => {
    if (!reader.destroyed) reader.destroy();
    done().catch((err) => logger.warn('sftpService: download finalize failed', { sessionId: rec.id, error: err.message }));
  });
  reader.pipe(res);
}

/**
 * Entry name inside the zip. A POSIX file name may contain a backslash,
 * which zip tools (and yazl) treat as a separator — `..\\x` would become a
 * path escaping the extraction folder, and yazl refuses it outright,
 * killing the whole archive mid-stream. Backslashes become `_`.
 */
function zipSegment(name) {
  return name.replace(/\\/g, '_');
}

function zipName(rel) {
  return rel.split('/').map(zipSegment).join('/');
}

async function serveZip({ rec, settings, sftp }, owner, meta, res, firstResponse) {
  const root = meta.path;
  const attrs = await lstatOrNull(sftp, root);
  if (!attrs) throw new ApiError(404, `No such folder: ${root}`, { code: 'PATH_NOT_FOUND' });
  if (typeOf(attrs.mode) !== 'dir') throw new ApiError(400, `Not a folder: ${root}`, { code: 'NOT_A_DIRECTORY' });

  // Before the first byte: once headers are out, a limit can only cut the
  // download short, which looks like a network error.
  let walk;
  try {
    walk = await walkTree(sftp, root, { maxFiles: settings.zipMaxFiles, maxBytes: settings.maxBytes });
  } catch (err) {
    if (err.code === 'ZIP_LIMIT_EXCEEDED') {
      await audit(rec, owner, `${ACTIONS.download_zip}.denied`, { path: root, reason: 'ZIP_LIMIT_EXCEEDED' });
    }
    throw err;
  }

  const release = acquireSlot(rec.id, Symbol('zip'));
  const folder = root === '/' ? 'root' : posix.basename(root);
  const audited = await firstResponse();
  const startedAt = Date.now();

  res.status(200);
  res.setHeader('Content-Type', 'application/zip');
  res.setHeader('Content-Disposition', contentDisposition(`${folder}.zip`));
  res.setHeader('Cache-Control', 'no-store');
  res.setHeader('X-Content-Type-Options', 'nosniff');

  const zip = new yazl.ZipFile();
  let aborted = false;
  let onAbort;
  const abortedPromise = new Promise((resolve) => {
    onAbort = resolve;
  });
  let current = null;
  let bytesSent = 0;
  zip.outputStream.on('data', (b) => {
    bytesSent += b.length;
  });
  zip.outputStream.pipe(res);
  res.on('close', () => {
    if (res.writableFinished) return;
    aborted = true;
    onAbort();
    current?.destroy();
  });
  zip.on('error', (err) => {
    logger.warn('sftpService: zip stream failed', { sessionId: rec.id, error: err.message });
    aborted = true;
    onAbort();
    res.destroy(err);
  });

  const skipped = [...walk.skipped];
  let fileCount = 0;
  let totalBytes = 0;
  try {
    // A leading "C:" would read as a drive letter to yazl and to Windows.
    const prefix = `${zipSegment(folder).replace(/:/g, '_')}/`;
    for (const d of walk.dirs) zip.addEmptyDirectory(prefix + zipName(d));

    // One file open at a time: the next is added only after the previous
    // stream ended, which yazl consumes in order.
    for (const f of walk.files) {
      if (aborted) break;
      let handle;
      try {
        handle = await call(sftp, 'open', f.abs, 'r');
      } catch (err) {
        skipped.push({ path: f.rel, reason: err?.code === SFTP.PERMISSION_DENIED ? 'not readable (permission denied)' : 'could not be opened' });
        continue;
      }
      const reader = new SftpRangeReader(sftp, handle, 0, f.size);
      current = reader;
      // yazl must see a clean end even if the read fails, or the whole
      // archive errors; the entry is then flagged in the skipped list.
      const safe = new PassThrough();
      let readFailed = false;
      reader.on('error', () => {
        readFailed = true;
        reader.unpipe(safe);
        safe.end();
      });
      reader.on('close', () => {
        if (!safe.writableEnded) safe.end();
      });
      reader.pipe(safe);
      zip.addReadStreamLazy(prefix + zipName(f.rel), {
        mtime: f.mtime ? new Date(f.mtime * 1000) : new Date(),
        mode: 0o100000 | (f.mode & 0o777),
        compress: true,
        compressionLevel: 1,
      }, (cb) => cb(null, safe));
      // After an abort nothing consumes `safe` any more, so don't wait on it.
      await Promise.race([finishedAsync(safe).catch(() => {}), abortedPromise]);
      await closeHandle(sftp, handle);
      current = null;
      if (readFailed || reader.truncated) {
        skipped.push({ path: f.rel, reason: readFailed ? `read failed after ${reader.bytesRead} bytes (entry is incomplete)` : 'file shrank while zipping (entry is incomplete)' });
      }
      fileCount += 1;
      totalBytes += reader.bytesRead;
    }

    if (!aborted && skipped.length) {
      const lines = [
        'Shellius could not include these items in the zip.',
        'Symbolic links are never followed.',
        '',
        ...skipped.map((s) => `${s.path}\t${s.reason}`),
        '',
      ];
      zip.addBuffer(Buffer.from(lines.join('\n'), 'utf8'), `${prefix}_shellius_skipped.txt`, { compress: true });
    }
    if (!aborted) {
      zip.end();
      await Promise.race([finishedAsync(res).catch(() => {}), abortedPromise]);
    }
  } finally {
    release();
    if (audited) {
      await audit(rec, owner, ACTIONS.download_zip, {
        path: root,
        fileCount,
        totalBytes,
        skippedCount: skipped.length,
        bytesSent,
        durationMs: Date.now() - startedAt,
        ...(aborted ? { aborted: true } : {}),
      });
      await recordTransfer(rec, { action: 'download_zip', path: root, size: totalBytes });
    }
  }
}

// ---------------------------------------------------------------------------
// Session end: close the channel, remove part files, forget uploads/tickets
// ---------------------------------------------------------------------------

async function cleanupSession(rec) {
  const st = states.get(rec.id);
  if (!st) return;
  states.delete(rec.id);

  const uploads = [...st.uploads];
  const tickets = [...st.tickets];
  let sftp = null;
  if (uploads.length && st.sftpPromise) sftp = await st.sftpPromise.catch(() => null);

  for (const uploadId of uploads) {
    const partPath = await redis.hget(UPLOAD_KEY(uploadId), 'partPath').catch(() => null);
    if (sftp && partPath) await call(sftp, 'unlink', partPath).catch(() => {});
    await redis.del(UPLOAD_KEY(uploadId), CHUNKS_KEY(uploadId)).catch(() => {});
  }
  if (tickets.length) await redis.del(...tickets.map(TICKET_KEY)).catch(() => {});

  if (!sftp && st.sftpPromise) sftp = await st.sftpPromise.catch(() => null);
  try {
    sftp?.end?.();
  } catch {
    /* ignore */
  }
}

hub.onEnd((rec) => cleanupSession(rec));

export default {
  list,
  stat,
  mkdir,
  rename,
  remove,
  createUpload,
  beginChunk,
  getUpload,
  completeUpload,
  abortUpload,
  createDownloadTicket,
  serveDownload,
  decorateSessions,
  manifestHash,
  parseRange,
  contentDisposition,
};

// Exported for tests only.
export const __testing = { states, cleanupSession, walkTree, resolvePath, SftpRangeReader };
