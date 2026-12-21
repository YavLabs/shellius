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
// Transfer slots one user may hold across all of their sessions (each Files
// or terminal session has its own 3, so without this the session count
// multiplies them).
export const MAX_CONCURRENT_TRANSFERS_PER_USER = 6;
// A download or zip whose client has read nothing for this long is cut off,
// so a stalled transfer can't hold a slot and keep its session "busy" (no
// idle timeout) forever.
export const TRANSFER_STALL_MS = 5 * 60 * 1000;
let transferStallMs = TRANSFER_STALL_MS;
// Chunk PUTs that may be receiving a body at once: per upload (the browser
// sends three), and per user across all of their sessions. Refused with 429
// before a single body byte is read, so parallel PUTs can't pile up memory.
export const MAX_CHUNKS_IN_FLIGHT_PER_UPLOAD = 4;
export const MAX_CHUNKS_IN_FLIGHT_PER_USER = 8;
// Unfinished uploads per session (each holds an open SFTP handle).
export const MAX_OPEN_UPLOADS_PER_SESSION = 64;
// A part file with no upload state is only swept once it is this old.
export const STALE_PART_MIN_AGE_MS = 24 * 60 * 60 * 1000;
// Zip pre-walk bounds beyond zipMaxFiles: everything visited (folders,
// links, skipped entries) and how deep it may go.
export const ZIP_MAX_DEPTH = 64;
const ZIP_EXTRA_ENTRIES = 10000;
const ZIP_WALK_CACHE_PER_SESSION = 4;
export const UPLOAD_TTL_SECONDS = 24 * 60 * 60;
export const TICKET_TTL_SECONDS = 10 * 60;
// purpose "drag" (security review #2, finding 4): a link that may end up in
// another page or app when a drag is dropped there, so it is short-lived
// and redeemable once.
export const DRAG_TICKET_TTL_SECONDS = 60;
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
 *   uploads: Map<uploadId, UploadLive>, tickets: Map<ticket, expiresAtMs>,
 *   zipWalks: Map<ticket, walk> — the pre-walk done when a zip ticket was minted
 * }
 *
 * UploadLive = { createdAt, inflight:Set<index>, completing, handle, handleSftp }
 */
const states = new Map();

/** userId -> chunk PUTs currently receiving a body (all sessions). */
const userChunksInFlight = new Map();

/** userId -> transfer slots held across all of the user's sessions. */
const userSlots = new Map();

function stateFor(sessionId) {
  let st = states.get(sessionId);
  if (!st) {
    st = { sftpPromise: null, home: null, active: new Map(), uploads: new Map(), tickets: new Map(), zipWalks: new Map() };
    states.set(sessionId, st);
  }
  return st;
}

function uploadLive(st, uploadId) {
  let u = st.uploads.get(uploadId);
  if (!u) {
    u = { createdAt: Date.now(), inflight: new Set(), completing: false, handle: null, handleSftp: null };
    st.uploads.set(uploadId, u);
  }
  return u;
}

/** Forget in-memory uploads/tickets whose Redis state has certainly expired. */
function pruneState(st) {
  const now = Date.now();
  for (const [ticket, expiresAt] of st.tickets) {
    if (expiresAt <= now) {
      st.tickets.delete(ticket);
      st.zipWalks.delete(ticket);
    }
  }
  for (const [uploadId, u] of st.uploads) {
    if (now - u.createdAt > UPLOAD_TTL_SECONDS * 1000 && u.inflight.size === 0) st.uploads.delete(uploadId);
  }
}

function sessionGone() {
  return new ApiError(404, 'Session not found', { code: 'SESSION_NOT_FOUND' });
}

/** After any await: the hub session may have ended meanwhile. */
function assertLive(rec) {
  if (rec.ended) throw sessionGone();
}

/**
 * Take one of the session's transfer slots. An upload holds one slot however
 * many of its chunks are in flight (the browser sends three at a time), so
 * `key` is shared by all chunks of an upload and refcounted.
 * @returns {() => void} release (idempotent)
 */
function acquireSlot(rec, key) {
  const st = stateFor(rec.id);
  const held = st.active.get(key) || 0;
  const userId = rec.userId;
  if (held === 0) {
    if (st.active.size >= MAX_CONCURRENT_TRANSFERS) {
      throw new ApiError(429, `At most ${MAX_CONCURRENT_TRANSFERS} transfers can run at once on one session`, {
        code: 'TOO_MANY_TRANSFERS',
      });
    }
    if ((userSlots.get(userId) || 0) >= MAX_CONCURRENT_TRANSFERS_PER_USER) {
      throw new ApiError(429, `At most ${MAX_CONCURRENT_TRANSFERS_PER_USER} transfers can run at once across all of your sessions`, {
        code: 'TOO_MANY_TRANSFERS',
        details: { max: MAX_CONCURRENT_TRANSFERS_PER_USER, scope: 'user' },
      });
    }
    userSlots.set(userId, (userSlots.get(userId) || 0) + 1);
  }
  st.active.set(key, held + 1);
  let released = false;
  return () => {
    if (released) return;
    released = true;
    const n = (st.active.get(key) || 1) - 1;
    if (n <= 0) {
      st.active.delete(key);
      const u = (userSlots.get(userId) || 1) - 1;
      if (u <= 0) userSlots.delete(userId);
      else userSlots.set(userId, u);
    } else st.active.set(key, n);
  };
}

/**
 * Cut a download/zip off when its client has taken no bytes for
 * `transferStallMs`. `bump()` on every chunk sent; `stop()` when done.
 */
function stallWatchdog(onStall) {
  let last = Date.now();
  const every = Math.max(10, Math.min(30_000, Math.floor(transferStallMs / 4)));
  const timer = setInterval(() => {
    if (Date.now() - last >= transferStallMs) {
      clearInterval(timer);
      onStall();
    }
  }, every);
  timer.unref?.();
  return {
    bump: () => {
      last = Date.now();
    },
    stop: () => clearInterval(timer),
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

/**
 * Open (and cache) a session's SFTP channel now rather than on the first file
 * call — Files sessions (2.2.0) do this at open, so a target that refuses
 * SFTP fails the open instead of the first listing.
 * @returns {Promise<string>} the SFTP home directory
 */
export async function openChannel(sessionId) {
  const rec = hub.get(sessionId);
  if (!rec || rec.ended) throw sessionGone();
  const sftp = await getSftp(rec);
  return homeOf(rec, sftp);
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

/**
 * RFC 9110 13.1.5 If-Range: an entity tag must match by STRONG comparison —
 * so a weak tag (ours is weak: size + mtime in seconds can't promise
 * byte-identical content) never matches — and an HTTP-date must equal
 * Last-Modified exactly. Anything else means "send the whole thing".
 * @returns {boolean} true when a Range may be honoured
 */
export function ifRangeMatches(header, { etag, lastModified }) {
  if (header === undefined || header === null || header === '') return true;
  const value = String(header).trim();
  if (value.startsWith('"') || value.startsWith('W/')) {
    if (value.startsWith('W/') || !etag || etag.startsWith('W/')) return false;
    return value === etag;
  }
  return !!lastModified && value === lastModified;
}

// ---------------------------------------------------------------------------
// Context: ownership, mode, kill switch — on every call
// ---------------------------------------------------------------------------

function ownedRecord(sessionId, owner) {
  let rec;
  try {
    rec = hub.requireOwned(sessionId, owner.userId, owner.orgId);
  } catch (err) {
    if (err instanceof hub.HubError) throw new ApiError(err.httpStatus, err.message, { code: err.code });
    throw err;
  }
  // Any file API call is activity: resets a Files session's idle timer.
  hub.touch(rec.id);
  return rec;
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
 * Refusals that come from the target itself (its permissions, a name that is
 * already taken, a folder that isn't empty, a type clash) rather than from
 * Shellius's own mode checks — audited as `<action>.denied` just the same.
 */
const TARGET_DENIAL_CODES = new Set([
  'SFTP_PERMISSION_DENIED',
  'ALREADY_EXISTS',
  'NOT_EMPTY',
  'IS_A_DIRECTORY',
  'NOT_A_DIRECTORY',
  'UNSAFE_TREE',
  'TREE_CHANGED',
]);

async function withDenialAudit(rec, owner, action, meta, fn) {
  try {
    return await fn();
  } catch (err) {
    if (err instanceof ApiError && TARGET_DENIAL_CODES.has(err.code)) {
      await audit(rec, owner, `${action}.denied`, { ...meta, reason: err.code }).catch(() => {});
    }
    throw err;
  }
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
      parts.push({ path: full, uploadId: partMatch[1], attrs: item.attrs });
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

  if (mode === 'FULL' && parts.length) sweepStaleParts(rec, owner, sftp, parts);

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
 * deleted the next time someone with upload rights lists that folder — but
 * only regular files untouched for STALE_PART_MIN_AGE_MS (an upload's state
 * lives at most that long, and a user's own file that merely looks like a
 * part file is left alone unless it is that old), and each deletion is
 * audited. Fire and forget: the listing never waits on it.
 */
function sweepStaleParts(rec, owner, sftp, parts) {
  (async () => {
    const cutoff = Date.now() - STALE_PART_MIN_AGE_MS;
    for (const { path, uploadId, attrs } of parts) {
      if (typeOf(attrs?.mode) !== 'file') continue;
      if (!attrs.mtime || attrs.mtime * 1000 > cutoff) continue;
      if (await redis.exists(UPLOAD_KEY(uploadId))) continue;
      try {
        await call(sftp, 'unlink', path);
      } catch {
        continue;
      }
      logger.info('sftpService: removed stale part file', { sessionId: rec.id, uploadId });
      await audit(rec, owner, ACTIONS.delete, {
        path,
        type: 'file',
        size: Number(attrs.size) || 0,
        uploadId,
        reason: 'STALE_PART_FILE',
        automatic: true,
      }).catch(() => {});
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

export const MAX_MKDIR_PATHS = 500;
// Folders one batch mkdir may have to create, ancestors included.
const MAX_MKDIR_CREATES = 5000;
export const MAX_BATCH_ITEMS = 1000;

/**
 * mkdir -p for one or more paths (2.2.0 folder uploads): every missing
 * ancestor is created, shallowest first; an existing folder (or a link to
 * one) is fine; anything else in the way is NOT_A_DIRECTORY. Each folder
 * actually created is audited. Stops at the first failure.
 * @returns {Promise<string[]>} the folders created
 */
async function mkdirParents(rec, owner, sftp, targets) {
  const wanted = new Set();
  for (const t of targets) {
    let cur = t;
    while (cur !== '/' && !wanted.has(cur)) {
      wanted.add(cur);
      if (wanted.size > MAX_MKDIR_CREATES) {
        throw new ApiError(400, `Too many folders in one request (max ${MAX_MKDIR_CREATES})`, { code: 'TOO_MANY_ITEMS' });
      }
      cur = posix.dirname(cur);
    }
  }
  const ordered = [...wanted].sort((a, b) => a.split('/').length - b.split('/').length || (a < b ? -1 : a > b ? 1 : 0));
  const created = [];
  for (const dir of ordered) {
    assertLive(rec);
    await withDenialAudit(rec, owner, ACTIONS.mkdir, { path: dir, parents: true }, async () => {
      let attrs = await lstatOrNull(sftp, dir);
      if (attrs && typeOf(attrs.mode) === 'symlink') {
        // mkdir -p follows a link to a folder, like the shell does.
        attrs = await call(sftp, 'stat', dir).catch(() => attrs);
      }
      if (attrs) {
        if (typeOf(attrs.mode) !== 'dir') throw new ApiError(400, `Not a folder: ${dir}`, { code: 'NOT_A_DIRECTORY' });
        return;
      }
      try {
        await call(sftp, 'mkdir', dir);
      } catch (err) {
        // Lost a race with someone creating it: fine if it is a folder now.
        const now = err?.code === SFTP.FAILURE ? await lstatOrNull(sftp, dir).catch(() => null) : null;
        if (now && typeOf(now.mode) === 'dir') return;
        throw sftpError(err, dir, { failure: new ApiError(409, `Could not create ${dir}`, { code: 'ALREADY_EXISTS' }) });
      }
      created.push(dir);
      await audit(rec, owner, ACTIONS.mkdir, { path: dir, parents: true });
    });
  }
  return created;
}

/**
 * POST /sessions/:id/files/mkdir — `{ path, parents? }` → `{ entry }`, or the
 * batch form `{ paths: [...], parents? }` → `{ entries }` (max 500).
 */
export async function mkdir(sessionId, owner, { path, paths, parents = false }) {
  const batch = Array.isArray(paths);
  const { rec, sftp, home } = await context(sessionId, owner, {
    need: 'FULL',
    action: ACTIONS.mkdir,
    auditMeta: batch ? { paths: paths.slice(0, 50), count: paths.length } : { path },
  });
  if (batch) {
    if (paths.length === 0 || paths.length > MAX_MKDIR_PATHS) {
      throw new ApiError(400, `paths must list 1 to ${MAX_MKDIR_PATHS} folders`, { code: 'TOO_MANY_ITEMS' });
    }
    const targets = [...new Set(paths.map((p) => resolvePath(p, home)))];
    if (parents) {
      await mkdirParents(rec, owner, sftp, targets);
    } else {
      for (const t of targets) {
        assertLive(rec);
        await mkdirOne(rec, owner, sftp, t);
      }
    }
    const entries = [];
    for (const t of targets) entries.push(await entryFor(sftp, t));
    return { entries };
  }
  const target = resolvePath(path, home);
  if (parents) {
    await mkdirParents(rec, owner, sftp, [target]);
    return { entry: await entryFor(sftp, target) };
  }
  await mkdirOne(rec, owner, sftp, target);
  return { entry: await entryFor(sftp, target) };
}

async function mkdirOne(rec, owner, sftp, target) {
  await withDenialAudit(rec, owner, ACTIONS.mkdir, { path: target }, async () => {
    if (await lstatOrNull(sftp, target)) {
      throw new ApiError(409, `Already exists: ${target}`, { code: 'ALREADY_EXISTS' });
    }
    try {
      await call(sftp, 'mkdir', target);
    } catch (err) {
      throw sftpError(err, target, { failure: new ApiError(409, `Could not create ${target}`, { code: 'ALREADY_EXISTS' }) });
    }
  });
  await audit(rec, owner, ACTIONS.mkdir, { path: target });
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
  const existing = await withDenialAudit(rec, owner, ACTIONS.rename, { from: src, to: dst }, async () => {
    if (!(await lstatOrNull(sftp, src))) throw new ApiError(404, `No such file or folder: ${src}`, { code: 'PATH_NOT_FOUND' });
    const found = src === dst ? null : await lstatOrNull(sftp, dst);
    if (found && !overwrite) throw new ApiError(409, `Already exists: ${dst}`, { code: 'ALREADY_EXISTS' });
    if (found && typeOf(found.mode) === 'dir') {
      throw new ApiError(400, `Cannot replace a folder: ${dst}`, { code: 'IS_A_DIRECTORY' });
    }
    if (src !== dst) {
      try {
        await moveInto(sftp, src, dst, { overwrite, targetExists: !!found });
      } catch (err) {
        throw sftpError(err, dst, { failure: new ApiError(409, `Could not move to ${dst}`, { code: 'ALREADY_EXISTS' }) });
      }
    }
    return found;
  });
  await audit(rec, owner, ACTIONS.rename, { from: src, to: dst, overwrite: !!existing });
  return { entry: await entryFor(sftp, dst) };
}

function itemFailure(path, err) {
  if (err instanceof ApiError) return { path, code: err.code || 'SFTP_FAILURE', message: err.message };
  const mapped = sftpError(err, path);
  return { path, code: mapped.code || 'SFTP_FAILURE', message: mapped.message };
}

/**
 * Real path of a folder on the target (symlinks resolved by the SFTP
 * server), for the "into itself" check of a move.
 */
async function realpathOf(sftp, path) {
  try {
    return await call(sftp, 'realpath', path);
  } catch {
    return path;
  }
}

/**
 * POST /sessions/:id/files/move — move several items into a folder (the
 * Files page's drag and drop). FULL only; each item is moved, refused and
 * audited (`session.file.rename`) on its own, like a rename. A folder can't
 * be moved into itself or one of its own subfolders (INVALID_MOVE).
 *
 * @returns {Promise<{ moved: object[], failed: {path,code,message}[] }>}
 */
export async function move(sessionId, owner, { paths, to, overwrite = false }) {
  const { rec, sftp, home } = await context(sessionId, owner, {
    need: 'FULL',
    action: ACTIONS.rename,
    auditMeta: { to, count: Array.isArray(paths) ? paths.length : 0 },
  });
  if (!Array.isArray(paths) || paths.length === 0 || paths.length > MAX_BATCH_ITEMS) {
    throw new ApiError(400, `paths must list 1 to ${MAX_BATCH_ITEMS} items`, { code: 'TOO_MANY_ITEMS' });
  }
  const dest = resolvePath(to, home);
  let destAttrs;
  try {
    destAttrs = await call(sftp, 'stat', dest); // a link to a folder is a fine destination
  } catch (err) {
    throw sftpError(err, dest);
  }
  if (typeOf(destAttrs.mode) !== 'dir') throw new ApiError(400, `Not a folder: ${dest}`, { code: 'NOT_A_DIRECTORY' });
  const realDest = await realpathOf(sftp, dest);

  const moved = [];
  const failed = [];
  const seen = new Set();
  for (const raw of paths) {
    assertLive(rec);
    let src;
    try {
      src = resolvePath(raw, home);
    } catch (err) {
      failed.push(itemFailure(String(raw), err));
      continue;
    }
    if (seen.has(src)) continue;
    seen.add(src);
    const dst = dest === '/' ? `/${posix.basename(src)}` : `${dest}/${posix.basename(src)}`;
    try {
      const existing = await withDenialAudit(rec, owner, ACTIONS.rename, { from: src, to: dst, via: 'move' }, async () => {
        if (src === '/') throw new ApiError(400, 'The root folder cannot be moved', { code: 'INVALID_MOVE' });
        const srcAttrs = await lstatOrNull(sftp, src);
        if (!srcAttrs) throw new ApiError(404, `No such file or folder: ${src}`, { code: 'PATH_NOT_FOUND' });
        if (posix.dirname(src) === dest || src === dst) {
          throw new ApiError(400, `Already in ${dest}: ${src}`, { code: 'INVALID_MOVE' });
        }
        if (typeOf(srcAttrs.mode) === 'dir') {
          // Lexically and after resolving links: never into itself or below.
          const realSrc = await realpathOf(sftp, src);
          const inside = (d, s) => d === s || d.startsWith(s === '/' ? '/' : `${s}/`);
          if (inside(dest, src) || inside(realDest, realSrc)) {
            throw new ApiError(400, `A folder cannot be moved into itself or one of its subfolders: ${src}`, { code: 'INVALID_MOVE' });
          }
        }
        const found = await lstatOrNull(sftp, dst);
        if (found && !overwrite) throw new ApiError(409, `Already exists: ${dst}`, { code: 'ALREADY_EXISTS' });
        if (found && typeOf(found.mode) === 'dir') throw new ApiError(400, `Cannot replace a folder: ${dst}`, { code: 'IS_A_DIRECTORY' });
        try {
          await moveInto(sftp, src, dst, { overwrite, targetExists: !!found });
        } catch (err) {
          throw sftpError(err, dst, { failure: new ApiError(409, `Could not move to ${dst}`, { code: 'ALREADY_EXISTS' }) });
        }
        return found;
      });
      await audit(rec, owner, ACTIONS.rename, { from: src, to: dst, overwrite: !!existing, via: 'move' });
      moved.push(await entryFor(sftp, dst));
    } catch (err) {
      if (rec.ended) throw sessionGone();
      failed.push(itemFailure(src, err));
    }
  }
  return { moved, failed };
}

function deleteLimit(maxFiles, extra = {}) {
  return new ApiError(413, `Folder is too large to delete in one go (limit ${maxFiles} files)`, {
    code: 'DELETE_LIMIT_EXCEEDED',
    details: { maxFiles, ...extra },
  });
}

function treeChanged(abs) {
  return new ApiError(409, `Folder changed while it was being deleted: ${abs} no longer leads where it did. Stopped; nothing outside the folder was touched.`, {
    code: 'TREE_CHANGED',
  });
}

/**
 * uid of the login user, as far as SFTP can tell: the owner of its home
 * folder. Null when unknown (then any folder others can write to is unsafe).
 */
async function loginUidOf(rec, sftp) {
  const st = stateFor(rec.id);
  if (st.loginUid === undefined) {
    const home = await homeOf(rec, sftp);
    const attrs = home && home !== '/' ? await lstatOrNull(sftp, home).catch(() => null) : null;
    st.loginUid = attrs && Number.isInteger(attrs.uid) ? attrs.uid : null;
  }
  return st.loginUid;
}

/**
 * Refuse a recursive delete of a tree that holds a folder other users can
 * write to (group/other-writable) and that the login user doesn't own:
 * whoever can write there can swap a folder for a link while the delete
 * runs (UNSAFE_TREE).
 */
function assertSafeTree(root, rootAttrs, walk, loginUid) {
  const absOf = (rel) => (rel ? `${root === '/' ? '' : root}/${rel}` : root);
  const check = (rel, attrs) => {
    if (!attrs || typeof attrs.mode !== 'number') return;
    if ((attrs.mode & 0o022) === 0) return;
    if (loginUid !== null && attrs.uid === loginUid) return;
    throw new ApiError(
      409,
      `Not deleting ${root} with everything in it: ${absOf(rel)} can be changed by other users (it is group- or world-writable and owned by someone else), so its contents could be swapped while the delete runs. Delete what is inside it yourself, or fix its permissions first.`,
      { code: 'UNSAFE_TREE', details: { path: absOf(rel) } }
    );
  };
  check('', rootAttrs);
  for (const [rel, attrs] of walk.dirAttrs || []) check(rel, attrs);
}

/**
 * Walk a folder for a recursive delete, with the zip walk's bounds
 * (zipMaxFiles files, +10,000 other entries, 64 levels), so nothing is
 * deleted when it is too big. `budget` ({ files, entries }) is shared by the
 * items of one batch and decremented. Holds a transfer slot while it walks.
 */
async function walkForDelete(rec, sftp, root, settings, budget = null) {
  const release = acquireSlot(rec, Symbol('delete-walk'));
  try {
    const maxFiles = budget ? Math.max(0, budget.files) : settings.zipMaxFiles;
    const maxEntries = budget ? Math.max(0, budget.entries) : settings.zipMaxFiles + ZIP_EXTRA_ENTRIES;
    let walk;
    try {
      walk = await walkFrom(sftp, root, [{ rel: '', depth: 0 }], {
        maxFiles,
        maxBytes: Number.MAX_SAFE_INTEGER,
        maxEntries,
        keepAll: true,
      });
    } catch (err) {
      if (err?.code === 'ZIP_LIMIT_EXCEEDED') throw deleteLimit(settings.zipMaxFiles, { ...err.details, ...(budget ? { batch: true } : {}) });
      throw err;
    }
    if (budget) {
      budget.files -= walk.files.length;
      budget.entries -= walk.visited;
    }
    return walk;
  } finally {
    release();
  }
}

/**
 * Remove a folder and everything in it. Links are removed, never followed
 * (each folder is lstat-ed before it is read, and again before its contents
 * are removed). SFTP has no unlinkat, so every unlink/rmdir goes by path;
 * before each one the real path of the folder it acts in must still be the
 * one the walk started from (TREE_CHANGED otherwise), so a folder swapped
 * for a link mid-delete can't redirect it outside the tree. A tree someone
 * else could change is refused up front (UNSAFE_TREE). Holds a transfer
 * slot while it runs.
 * @returns {Promise<{ fileCount: number, dirCount: number }>} what was removed
 */
async function removeTree(rec, sftp, root, settings, counts, { walk: prewalk = null, rootAttrs = null } = {}) {
  const walk = prewalk || (await walkForDelete(rec, sftp, root, settings));
  assertSafeTree(root, rootAttrs || (await lstatOrNull(sftp, root)), walk, await loginUidOf(rec, sftp));
  const release = acquireSlot(rec, Symbol('delete'));
  try {
    let realRoot;
    try {
      realRoot = await call(sftp, 'realpath', root);
    } catch {
      throw treeChanged(root);
    }
    const absOf = (rel) => (rel ? `${root === '/' ? '' : root}/${rel}` : root);
    const realOf = (rel) => (rel ? `${realRoot === '/' ? '' : realRoot}/${rel}` : realRoot);
    const parentRel = (rel) => (rel.includes('/') ? rel.slice(0, rel.lastIndexOf('/')) : '');
    // The folder `abs` must still really be `expected`.
    const assertWhere = async (abs, expected) => {
      let real;
      try {
        real = await call(sftp, 'realpath', abs);
      } catch {
        throw treeChanged(abs);
      }
      if (real !== expected) {
        logger.warn('sftpService: recursive delete stopped, tree changed', { sessionId: rec.id });
        throw treeChanged(abs);
      }
    };

    const byParent = new Map();
    for (const f of [...walk.files.map((x) => x.rel), ...walk.others.map((x) => x.rel)]) {
      const parent = parentRel(f);
      if (!byParent.has(parent)) byParent.set(parent, []);
      byParent.get(parent).push(f);
    }
    const order = ['', ...walk.dirs];
    const gone = [];
    const isUnder = (rel, base) => rel === base || rel.startsWith(`${base}/`);
    for (const dirRel of order) {
      assertLive(rec);
      if (gone.some((g) => isUnder(dirRel, g))) continue;
      const attrs = await lstatOrNull(sftp, absOf(dirRel));
      if (!attrs || typeOf(attrs.mode) !== 'dir') {
        // Replaced (by a link, say) since the walk: leave it alone.
        gone.push(dirRel);
        continue;
      }
      for (const rel of byParent.get(dirRel) || []) {
        await assertWhere(absOf(dirRel), realOf(dirRel));
        try {
          await call(sftp, 'unlink', absOf(rel));
          counts.fileCount += 1;
        } catch (err) {
          throw sftpError(err, absOf(rel));
        }
      }
    }
    for (const dirRel of [...order].reverse()) {
      assertLive(rec);
      if (gone.some((g) => isUnder(dirRel, g))) {
        throw new ApiError(409, `Folder changed while it was being deleted: ${absOf(dirRel)}`, { code: 'NOT_EMPTY' });
      }
      if (dirRel) await assertWhere(absOf(parentRel(dirRel)), realOf(parentRel(dirRel)));
      else await assertWhere(posix.dirname(root), posix.dirname(realRoot));
      try {
        await call(sftp, 'rmdir', absOf(dirRel));
        counts.dirCount += 1;
      } catch (err) {
        throw sftpError(err, absOf(dirRel), {
          failure: new ApiError(409, `Folder is not empty: ${absOf(dirRel)}`, { code: 'NOT_EMPTY' }),
        });
      }
    }
    return counts;
  } finally {
    release();
  }
}

/** Delete one item (file, link, empty folder, or with `recursive` a whole folder). Audited. */
async function removeOne(rec, owner, sftp, settings, target, { recursive, walk = null }) {
  const counts = { fileCount: 0, dirCount: 0 };
  let attrs;
  try {
    attrs = await withDenialAudit(rec, owner, ACTIONS.delete, { path: target, ...(recursive ? { recursive: true } : {}) }, async () => {
      if (target === '/') throw new ApiError(400, 'The root folder cannot be deleted', { code: 'INVALID_PATH' });
      const found = await lstatOrNull(sftp, target);
      if (!found) throw new ApiError(404, `No such file or folder: ${target}`, { code: 'PATH_NOT_FOUND' });
      const kind = typeOf(found.mode);
      if (kind === 'dir' && recursive) {
        await removeTree(rec, sftp, target, settings, counts, { walk, rootAttrs: found });
        return found;
      }
      try {
        if (kind === 'dir') await call(sftp, 'rmdir', target);
        else await call(sftp, 'unlink', target);
      } catch (err) {
        // OpenSSH answers a non-empty rmdir with a bare FAILURE.
        throw sftpError(err, target, {
          failure:
            kind === 'dir'
              ? new ApiError(409, `Folder is not empty: ${target}`, { code: 'NOT_EMPTY' })
              : new ApiError(409, `Could not delete ${target}`, { code: 'SFTP_FAILURE' }),
        });
      }
      return found;
    });
  } catch (err) {
    // A recursive delete that failed half way still removed something:
    // that is recorded too, so the audit trail matches the target.
    if (counts.fileCount || counts.dirCount) {
      await audit(rec, owner, ACTIONS.delete, { path: target, type: 'dir', recursive: true, partial: true, ...counts }).catch(() => {});
    }
    throw err;
  }
  const type = typeOf(attrs.mode);
  await audit(rec, owner, ACTIONS.delete, {
    path: target,
    type,
    size: Number(attrs.size) || 0,
    ...(recursive && type === 'dir' ? { recursive: true, ...counts } : {}),
  });
  return { path: target, type, ...(recursive && type === 'dir' ? counts : {}) };
}

/**
 * DELETE /sessions/:id/files with a body `{ paths: [...], recursive? }`:
 * each item deleted (and audited) on its own. FULL only.
 * @returns {Promise<{ deleted: string[], failed: {path,code,message}[] }>}
 */
export async function removeMany(sessionId, owner, { paths, recursive = false }) {
  const { rec, settings, sftp, home } = await context(sessionId, owner, {
    need: 'FULL',
    action: ACTIONS.delete,
    auditMeta: { count: Array.isArray(paths) ? paths.length : 0, ...(recursive ? { recursive: true } : {}) },
  });
  if (!Array.isArray(paths) || paths.length === 0 || paths.length > MAX_BATCH_ITEMS) {
    throw new ApiError(400, `paths must list 1 to ${MAX_BATCH_ITEMS} items`, { code: 'TOO_MANY_ITEMS' });
  }
  const deleted = [];
  const failed = [];
  const seen = new Set();
  const targets = [];
  for (const raw of paths) {
    let target;
    try {
      target = resolvePath(raw, home);
    } catch (err) {
      failed.push(itemFailure(String(raw), err));
      continue;
    }
    if (seen.has(target)) continue;
    seen.add(target);
    targets.push(target);
  }

  // Recursive: every folder of the batch is walked first against ONE
  // zipMaxFiles budget, so a batch of many big folders can't multiply the
  // limit — and nothing is deleted when the whole lot is too much.
  const walks = new Map();
  if (recursive) {
    const budget = { files: settings.zipMaxFiles, entries: settings.zipMaxFiles + ZIP_EXTRA_ENTRIES };
    for (const target of targets) {
      assertLive(rec);
      if (target === '/') continue;
      const found = await lstatOrNull(sftp, target).catch(() => null);
      if (!found || typeOf(found.mode) !== 'dir') continue;
      try {
        walks.set(target, await walkForDelete(rec, sftp, target, settings, budget));
      } catch (err) {
        if (err?.code !== 'DELETE_LIMIT_EXCEEDED') continue; // reported per item below
        await audit(rec, owner, `${ACTIONS.delete}.denied`, {
          path: target,
          recursive: true,
          count: targets.length,
          reason: 'DELETE_LIMIT_EXCEEDED',
        });
        throw new ApiError(413, `Too much to delete in one go (limit ${settings.zipMaxFiles} files across the selection). Nothing was deleted.`, {
          code: 'DELETE_LIMIT_EXCEEDED',
          details: { maxFiles: settings.zipMaxFiles, batch: true },
        });
      }
    }
  }

  for (const target of targets) {
    assertLive(rec);
    try {
      await removeOne(rec, owner, sftp, settings, target, { recursive, walk: walks.get(target) || null });
      deleted.push(target);
    } catch (err) {
      if (rec.ended) throw sessionGone();
      failed.push(itemFailure(target, err));
    }
  }
  return { deleted, failed };
}

/** DELETE /sessions/:id/files — a file, a symlink (not its target) or an empty folder. */
export async function remove(sessionId, owner, { path, recursive = false }) {
  const { rec, settings, sftp, home } = await context(sessionId, owner, { need: 'FULL', action: ACTIONS.delete, auditMeta: { path } });
  const target = resolvePath(path, home);
  const result = await removeOne(rec, owner, sftp, settings, target, { recursive });
  return recursive && result.type === 'dir' ? { path: target, fileCount: result.fileCount, dirCount: result.dirCount } : { path: target };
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
    completing: raw.completing === '1',
  };
}

async function closeUploadHandle(u) {
  if (!u?.handle) return;
  const { handle, handleSftp } = u;
  u.handle = null;
  u.handleSftp = null;
  await closeHandle(handleSftp, handle);
}

async function dropUploadState(sessionId, uploadId) {
  await redis.del(UPLOAD_KEY(uploadId), CHUNKS_KEY(uploadId)).catch(() => {});
  const st = states.get(sessionId);
  const u = st?.uploads.get(uploadId);
  st?.uploads.delete(uploadId);
  await closeUploadHandle(u);
}

/**
 * The part file's write handle. Normally the one opened with O_EXCL when the
 * upload was created, kept for the upload's life, so nobody who can write to
 * that folder can swap the part file for a symlink between chunks and have
 * our writes land in another file. Only if the SFTP channel was reopened is
 * it opened again — and then only after lstat says it is still a regular
 * file (never a link).
 */
async function partHandle(sftp, u, meta) {
  if (u.handle && u.handleSftp === sftp) return u.handle;
  if (u.handle) {
    u.handle = null; // belonged to a closed channel
    u.handleSftp = null;
  }
  const attrs = await lstatOrNull(sftp, meta.partPath);
  if (!attrs) throw new ApiError(404, 'The partial upload is gone from the server; start the upload again', { code: 'UPLOAD_NOT_FOUND' });
  if (typeOf(attrs.mode) !== 'file') {
    throw new ApiError(409, 'The partial upload was replaced by something that is not a regular file', { code: 'UPLOAD_NOT_FOUND' });
  }
  const handle = await openHandle(sftp, meta.partPath, 'r+');
  if (u.handle) {
    // Lost a race with a parallel chunk: keep theirs.
    await closeHandle(sftp, handle);
    return u.handle;
  }
  u.handle = handle;
  u.handleSftp = sftp;
  return handle;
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
  const st = stateFor(rec.id);
  pruneState(st);
  if (st.uploads.size >= MAX_OPEN_UPLOADS_PER_SESSION) {
    throw new ApiError(429, `At most ${MAX_OPEN_UPLOADS_PER_SESSION} unfinished uploads per session; finish or cancel one first`, {
      code: 'TOO_MANY_TRANSFERS',
      details: { retryAfterSeconds: 5 },
    });
  }

  return withDenialAudit(rec, owner, ACTIONS.upload, { path: target, size }, async () => {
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

    // Create the part file now, exclusively (O_CREAT|O_EXCL: never through
    // an existing file or symlink), and keep the handle for every chunk.
    // Permission problems surface here, before the browser sends a chunk.
    const handle = await openHandle(sftp, partPath, 'wx');
    if (rec.ended) {
      await closeHandle(sftp, handle);
      await call(sftp, 'unlink', partPath).catch(() => {});
      throw sessionGone();
    }
    const u = uploadLive(st, uploadId);
    u.handle = handle;
    u.handleSftp = sftp;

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
    if (rec.ended) {
      // The session's cleanup may already have run without seeing this one.
      await dropUploadState(rec.id, uploadId);
      await call(sftp, 'unlink', partPath).catch(() => {});
      states.delete(rec.id);
      throw sessionGone();
    }

    return { uploadId, chunkBytes, chunkCount, partPath };
  });
}

/**
 * Positional writer for one chunk: bytes are written to the part file as
 * they arrive (pieces of the channel's max write size, IO_DEPTH in flight),
 * so a chunk never sits in memory whole. settle() waits for every write
 * that was issued, even after a failure, so the caller can release the
 * chunk's index lock knowing nothing more will touch the file.
 */
class ChunkWriter {
  constructor(sftp, handle, position, { check } = {}) {
    this.sftp = sftp;
    this.handle = handle;
    this.position = position;
    this.piece = pieceSize(sftp._maxWriteLen);
    this.parts = [];
    this.buffered = 0;
    this.inflight = [];
    this.error = null;
    this.check = check;
  }

  dispatch(buf) {
    this.check?.();
    const at = this.position;
    this.position += buf.length;
    const p = call(this.sftp, 'write', this.handle, buf, 0, buf.length, at);
    p.catch((err) => {
      if (!this.error) this.error = err;
    });
    this.inflight.push(p);
  }

  async push(buf) {
    if (this.error) throw this.error;
    this.parts.push(buf);
    this.buffered += buf.length;
    if (this.buffered < this.piece) return;
    let all = Buffer.concat(this.parts, this.buffered);
    while (all.length >= this.piece) {
      this.dispatch(all.subarray(0, this.piece));
      all = all.subarray(this.piece);
    }
    this.parts = all.length ? [Buffer.from(all)] : [];
    this.buffered = all.length;
    while (this.inflight.length >= IO_DEPTH) await this.inflight.shift().catch(() => {});
    if (this.error) throw this.error;
  }

  async flush() {
    if (this.buffered) this.dispatch(Buffer.concat(this.parts, this.buffered));
    this.parts = [];
    this.buffered = 0;
    await this.settle();
    if (this.error) throw this.error;
  }

  async settle() {
    const pending = this.inflight;
    this.inflight = [];
    await Promise.allSettled(pending);
  }
}

function asIterable(source) {
  if (source == null) return [];
  if (Buffer.isBuffer(source)) return [source];
  return source;
}

/**
 * First half of PUT .../chunks/:index — everything that can be refused
 * before the body is read (ownership, mode, upload, completing, index, the
 * index already in flight or already received with other content, the
 * per-upload / per-user / per-session in-flight caps), so a refused chunk
 * costs no buffering at all. Returns the exact body length expected, an
 * idempotent `release`, and `write(source)` that streams the body (a
 * Readable or a Buffer) into the part file while hashing it.
 */
export async function beginChunk(sessionId, owner, { uploadId, index, sha256 }) {
  const { rec, sftp } = await context(sessionId, owner, { need: 'FULL', action: ACTIONS.upload, auditMeta: { uploadId } });
  const meta = await loadUpload(rec, uploadId);
  const i = Number(index);
  if (!Number.isInteger(i) || i < 0 || i >= meta.chunkCount) {
    throw new ApiError(400, `Chunk index must be between 0 and ${meta.chunkCount - 1}`, { code: 'CHUNK_INDEX_INVALID' });
  }
  assertLive(rec);
  const st = stateFor(rec.id);
  const u = uploadLive(st, uploadId);
  const expectedLength = chunkLength(meta, i);

  const refuse = async (status, code, message, extra = {}, details) => {
    await audit(rec, owner, `${ACTIONS.upload}.denied`, { path: meta.path, uploadId, index: i, reason: code, ...extra });
    return new ApiError(status, message, { code, ...(details ? { details } : {}) });
  };

  if (meta.completing || u.completing) {
    throw new ApiError(409, 'This upload is being completed; no more chunks are accepted', { code: 'UPLOAD_COMPLETING' });
  }
  const claimed = String(sha256 || '').trim().toLowerCase();
  if (!SHA256_RE.test(claimed)) {
    throw await refuse(422, 'CHUNK_HASH_MISMATCH', `Chunk ${i} needs an X-Chunk-Sha256 header (64 lowercase hex characters)`);
  }
  // First hash wins: once a chunk has been received its bytes are fixed, so
  // what complete() hashes into the manifest is what is on disk.
  const previous = await redis.hget(CHUNKS_KEY(uploadId), String(i));
  if (previous && previous !== claimed) {
    throw await refuse(409, 'CHUNK_CONFLICT', `Chunk ${i} was already received with different content`);
  }
  const duplicate = previous === claimed;

  // In-flight caps — synchronous from here to the end of acquisition.
  if (u.inflight.has(i)) {
    throw new ApiError(429, `Chunk ${i} is already being received`, { code: 'CHUNK_IN_PROGRESS', details: { retryAfterSeconds: 1 } });
  }
  if (u.inflight.size >= MAX_CHUNKS_IN_FLIGHT_PER_UPLOAD) {
    throw new ApiError(429, `At most ${MAX_CHUNKS_IN_FLIGHT_PER_UPLOAD} chunks of one upload can be sent at once`, {
      code: 'TOO_MANY_TRANSFERS',
      details: { retryAfterSeconds: 1 },
    });
  }
  const userCount = userChunksInFlight.get(rec.userId) || 0;
  if (userCount >= MAX_CHUNKS_IN_FLIGHT_PER_USER) {
    throw new ApiError(429, `At most ${MAX_CHUNKS_IN_FLIGHT_PER_USER} chunks can be sent at once`, {
      code: 'TOO_MANY_TRANSFERS',
      details: { retryAfterSeconds: 1 },
    });
  }
  const releaseSlot = acquireSlot(rec, `up:${uploadId}`);
  u.inflight.add(i);
  userChunksInFlight.set(rec.userId, userCount + 1);

  let released = false;
  const release = () => {
    if (released) return;
    released = true;
    releaseSlot();
    u.inflight.delete(i);
    const n = (userChunksInFlight.get(rec.userId) || 1) - 1;
    if (n <= 0) userChunksInFlight.delete(rec.userId);
    else userChunksInFlight.set(rec.userId, n);
  };

  async function write(source) {
    try {
      const hash = crypto.createHash('sha256');
      let received = 0;
      let writer = null;
      if (!duplicate) {
        const handle = await partHandle(sftp, u, meta);
        assertLive(rec);
        writer = new ChunkWriter(sftp, handle, i * meta.chunkBytes, { check: () => assertLive(rec) });
      }
      try {
        for await (const piece of asIterable(source)) {
          const buf = Buffer.isBuffer(piece) ? piece : Buffer.from(piece);
          received += buf.length;
          if (received > expectedLength) break;
          hash.update(buf);
          if (writer) await writer.push(buf);
        }
        if (writer && received <= expectedLength) await writer.flush();
        else if (writer) await writer.settle(); // oversize: nothing more is written, wait for what was
      } catch (err) {
        if (writer) await writer.settle();
        if (err instanceof ApiError) throw err;
        if (err?.code === 'ECONNRESET' || err?.code === 'ERR_STREAM_PREMATURE_CLOSE' || err?.message === 'aborted') {
          throw new ApiError(400, 'Chunk upload was interrupted', { code: 'CHUNK_SIZE_MISMATCH' });
        }
        throw sftpError(err, meta.path);
      }
      assertLive(rec);
      if (received !== expectedLength) {
        throw await refuse(400, 'CHUNK_SIZE_MISMATCH', `Chunk ${i} must be exactly ${expectedLength} bytes${received > expectedLength ? ' (got more)' : ` (got ${received})`}`, {
          expected: expectedLength,
          received,
        });
      }
      const actual = hash.digest('hex');
      if (claimed !== actual) {
        // Whatever was written for this index is not recorded, so the chunk
        // must be sent again; the part file is only renamed into place once
        // every chunk is recorded.
        throw await refuse(422, 'CHUNK_HASH_MISMATCH', `Chunk ${i} does not match its X-Chunk-Sha256`);
      }
      if (!duplicate) {
        const [[, set]] = await redis
          .multi()
          .hsetnx(CHUNKS_KEY(uploadId), String(i), actual)
          .expire(CHUNKS_KEY(uploadId), UPLOAD_TTL_SECONDS)
          .exec();
        if (set !== 1 && (await redis.hget(CHUNKS_KEY(uploadId), String(i))) !== actual) {
          throw await refuse(409, 'CHUNK_CONFLICT', `Chunk ${i} was already received with different content`);
        }
      }
      const count = await redis.hlen(CHUNKS_KEY(uploadId));
      return { index: i, received: count };
    } finally {
      release();
    }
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
  const u = uploadLive(stateFor(rec.id), uploadId);

  // One completion at a time; while it runs, beginChunk refuses new chunks.
  if (u.completing || (await redis.hsetnx(UPLOAD_KEY(uploadId), 'completing', '1')) !== 1) {
    throw new ApiError(409, 'This upload is already being completed', { code: 'UPLOAD_COMPLETING' });
  }
  u.completing = true;
  let finished = false;
  try {
    const result = await withDenialAudit(rec, owner, ACTIONS.upload, { path: meta.path, uploadId }, () => finishUpload(rec, owner, sftp, meta, u));
    finished = true;
    return result;
  } finally {
    if (!finished) {
      u.completing = false;
      await redis.hdel(UPLOAD_KEY(uploadId), 'completing').catch(() => {});
    }
  }
}

async function finishUpload(rec, owner, sftp, meta, u) {
  const { uploadId } = meta;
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
  // Every index is recorded, so nothing can be writing any more (a chunk is
  // only ever written while its index is missing, one request at a time).
  await closeUploadHandle(u);
  assertLive(rec);

  const partAttrs = await lstatOrNull(sftp, meta.partPath);
  if (!partAttrs || typeOf(partAttrs.mode) !== 'file') {
    // Deleted (or swapped for something else) under us; can't be recovered.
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
  assertLive(rec);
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
    await closeUploadHandle(states.get(rec.id)?.uploads.get(uploadId));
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

function zipLimit(maxFiles, maxBytes, extra = {}) {
  return new ApiError(413, `Folder is too large to zip (limit ${maxFiles} files / ${humanSize(maxBytes)})`, {
    code: 'ZIP_LIMIT_EXCEEDED',
    details: { maxFiles, maxBytes, ...extra },
  });
}

/**
 * Walk a folder for a zip. Throws ZIP_LIMIT_EXCEEDED as soon as a limit is
 * passed, so a huge tree is not walked to the end. Bounded on every axis:
 * files and bytes (the org limits), and everything visited — folders, links,
 * skipped entries — plus depth, so a tree of empty folders or links can't
 * make it walk forever. Symlinks are never followed: a folder is only
 * descended into after an lstat of its own path says it is a real folder
 * (not just because the listing that contained it said so).
 */
async function walkTree(sftp, root, limits) {
  return walkFrom(sftp, root, [{ rel: '', depth: 0 }], limits);
}

/**
 * Walk a selection of items that share the parent folder `root` (multi-path
 * zip, 2.2.0): files are taken as they are, folders walked exactly like
 * walkTree, links and anything else listed as skipped. One budget covers the
 * whole selection. Entry paths are relative to `root`.
 */
async function walkSelection(sftp, root, names, limits) {
  const { maxFiles, maxBytes, maxEntries = maxFiles + ZIP_EXTRA_ENTRIES } = limits;
  const seed = { files: [], skipped: [], totalBytes: 0, visited: 0 };
  const queue = [];
  for (const name of names) {
    const abs = `${root === '/' ? '' : root}/${name}`;
    seed.visited += 1;
    if (seed.visited > maxEntries) throw zipLimit(maxFiles, maxBytes, { maxEntries });
    let attrs;
    try {
      attrs = await call(sftp, 'lstat', abs);
    } catch (err) {
      throw sftpError(err, abs);
    }
    const type = typeOf(attrs.mode);
    if (type === 'dir') queue.push({ rel: name, depth: 1 });
    else if (type === 'file') {
      const size = Number(attrs.size) || 0;
      seed.files.push({ rel: name, abs, size, mtime: attrs.mtime, mode: attrs.mode });
      seed.totalBytes += size;
      if (seed.files.length > maxFiles || seed.totalBytes > maxBytes) throw zipLimit(maxFiles, maxBytes);
    } else if (type === 'symlink') seed.skipped.push({ path: name, reason: 'symbolic link (not followed)' });
    else seed.skipped.push({ path: name, reason: 'not a regular file' });
  }
  return walkFrom(sftp, root, queue, limits, seed);
}

async function walkFrom(
  sftp,
  root,
  queue,
  { maxFiles, maxBytes, maxEntries = maxFiles + ZIP_EXTRA_ENTRIES, maxDepth = ZIP_MAX_DEPTH, keepAll = false },
  seed = {}
) {
  const files = seed.files || [];
  const dirs = [];
  const skipped = seed.skipped || [];
  // keepAll (recursive delete): every non-folder entry, links and "other"
  // included, by the folder that holds it — they are removed, not followed.
  const others = [];
  // keepAll: the lstat of every folder walked (rel -> attrs), for the
  // recursive delete's "can someone else change this tree?" check.
  const dirAttrs = new Map();
  let totalBytes = seed.totalBytes || 0;
  let visited = seed.visited || 0;
  const tooBig = (extra) => zipLimit(maxFiles, maxBytes, extra);
  while (queue.length) {
    const { rel, depth } = queue.shift();
    const abs = rel ? `${root === '/' ? '' : root}/${rel}` : root;
    if (rel) {
      let attrs;
      try {
        attrs = await call(sftp, 'lstat', abs);
      } catch {
        skipped.push({ path: rel, reason: 'folder not readable' });
        continue;
      }
      if (typeOf(attrs.mode) !== 'dir') {
        skipped.push({ path: rel, reason: typeOf(attrs.mode) === 'symlink' ? 'symbolic link (not followed)' : 'not a regular file' });
        continue;
      }
      if (keepAll) dirAttrs.set(rel, attrs);
    }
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
      if (name === '.' || name === '..' || name.includes('/')) continue;
      // Shellius's own part files: never zipped; removed with their folder.
      if (PART_RE.test(name) && !keepAll) continue;
      visited += 1;
      if (visited > maxEntries) throw tooBig({ maxEntries });
      const childRel = rel ? `${rel}/${name}` : name;
      const type = typeOf(item.attrs.mode);
      if (type === 'dir') {
        if (depth + 1 > maxDepth) throw tooBig({ maxDepth });
        queue.push({ rel: childRel, depth: depth + 1 });
      } else if (type === 'file') {
        const size = Number(item.attrs.size) || 0;
        files.push({ rel: childRel, abs: `${abs === '/' ? '' : abs}/${name}`, size, mtime: item.attrs.mtime, mode: item.attrs.mode });
        totalBytes += size;
        if (files.length > maxFiles || totalBytes > maxBytes) throw tooBig();
      } else if (type === 'symlink') {
        skipped.push({ path: childRel, reason: 'symbolic link (not followed)' });
        if (keepAll) others.push({ rel: childRel, type });
      } else {
        skipped.push({ path: childRel, reason: 'not a regular file' });
        if (keepAll) others.push({ rel: childRel, type });
      }
    }
  }
  return keepAll ? { files, dirs, skipped, totalBytes, others, dirAttrs, visited } : { files, dirs, skipped, totalBytes };
}

/** The zip limits still hold for a walk done earlier (settings may have tightened). */
function checkWalkLimits(walk, { maxFiles, maxBytes }) {
  if (walk.files.length > maxFiles || walk.totalBytes > maxBytes) throw zipLimit(maxFiles, maxBytes);
}

/** Walk for a zip while holding one of the session's transfer slots. */
async function walkHoldingSlot(rec, sftp, root, settings, names = null) {
  const release = acquireSlot(rec, Symbol('zip-walk'));
  try {
    const limits = { maxFiles: settings.zipMaxFiles, maxBytes: settings.maxBytes };
    return names ? await walkSelection(sftp, root, names, limits) : await walkTree(sftp, root, limits);
  } finally {
    release();
  }
}

export const MAX_ZIP_ITEMS = 1000;

/**
 * A multi-path zip selection: every path in the same parent folder, no
 * duplicates, not the parent itself, at most MAX_ZIP_ITEMS.
 * @returns {{ parent: string, names: string[] }}
 */
function zipSelection(paths, home) {
  if (!Array.isArray(paths) || paths.length === 0) throw new ApiError(400, 'paths must be a non-empty list', { code: 'INVALID_PATH' });
  if (paths.length > MAX_ZIP_ITEMS) {
    throw new ApiError(400, `At most ${MAX_ZIP_ITEMS} items can be downloaded as one zip`, { code: 'TOO_MANY_ITEMS' });
  }
  const resolved = paths.map((p) => resolvePath(p, home));
  const parent = posix.dirname(resolved[0]);
  const names = [];
  const seen = new Set();
  for (const r of resolved) {
    if (r === '/' || posix.dirname(r) !== parent) {
      throw new ApiError(400, 'All items of a zip must be in the same folder', { code: 'NOT_SAME_FOLDER' });
    }
    const name = posix.basename(r);
    if (seen.has(name)) continue;
    seen.add(name);
    names.push(name);
  }
  return { parent, names };
}

function selectionZipName(parent, count) {
  const base = parent === '/' ? 'root' : posix.basename(parent);
  return `${base}-${count}-items`;
}

function rememberWalk(st, ticket, walk) {
  st.zipWalks.set(ticket, walk);
  while (st.zipWalks.size > ZIP_WALK_CACHE_PER_SESSION) st.zipWalks.delete(st.zipWalks.keys().next().value);
}

/** POST /sessions/:id/files/download-ticket */
export async function createDownloadTicket(sessionId, owner, { path, paths, kind = 'file', purpose = 'download' }) {
  const multi = Array.isArray(paths);
  if (multi && kind !== 'zip') throw new ApiError(400, 'Several items can only be downloaded as a zip', { code: 'INVALID_PATH' });
  const drag = purpose === 'drag';
  if (drag && (multi || kind !== 'file')) {
    throw new ApiError(400, 'A drag ticket is for one file', { code: 'INVALID_PATH' });
  }
  const ttlSeconds = drag ? DRAG_TICKET_TTL_SECONDS : TICKET_TTL_SECONDS;
  const action = kind === 'zip' ? ACTIONS.download_zip : ACTIONS.download;
  const { rec, settings, sftp, home } = await context(sessionId, owner, {
    need: 'DOWNLOAD',
    action,
    auditMeta: multi ? { path: paths[0] ? posix.dirname(String(paths[0])) : null, itemCount: paths.length } : { path },
  });
  const selection = multi ? zipSelection(paths, home) : null;
  const target = multi ? selection.parent : resolvePath(path, home);
  const extra = {};
  let walk = null;

  if (multi) {
    // Same pre-walk, limits, slot and denial audit as a folder zip, over the
    // whole selection at once.
    try {
      walk = await walkHoldingSlot(rec, sftp, target, settings, selection.names);
      extra.size = walk.totalBytes;
      extra.fileCount = walk.files.length;
    } catch (err) {
      if (err.code === 'ZIP_LIMIT_EXCEEDED' || err.code === 'SFTP_PERMISSION_DENIED') {
        await audit(rec, owner, `${ACTIONS.download_zip}.denied`, { path: target, itemCount: selection.names.length, reason: err.code });
      }
      throw err;
    }
  } else if (kind === 'zip') {
    const attrs = await lstatOrNull(sftp, target);
    if (!attrs) throw new ApiError(404, `No such folder: ${target}`, { code: 'PATH_NOT_FOUND' });
    if (typeOf(attrs.mode) !== 'dir') throw new ApiError(400, `Not a folder: ${target}`, { code: 'NOT_A_DIRECTORY' });
    // Same pre-walk as the download itself, so the panel can say "too large"
    // instead of sending the browser to an error page. Holds a transfer slot
    // (a walk is real work on the target) and is kept for the download.
    try {
      walk = await walkHoldingSlot(rec, sftp, target, settings);
      extra.size = walk.totalBytes;
      extra.fileCount = walk.files.length;
    } catch (err) {
      if (err.code === 'ZIP_LIMIT_EXCEEDED' || err.code === 'SFTP_PERMISSION_DENIED') {
        await audit(rec, owner, `${ACTIONS.download_zip}.denied`, { path: target, reason: err.code });
      }
      throw err;
    }
  } else {
    let attrs;
    try {
      attrs = await call(sftp, 'stat', target); // follows symlinks: a link to a file downloads the file
    } catch (err) {
      const mapped = sftpError(err, target);
      if (mapped.code === 'SFTP_PERMISSION_DENIED') {
        await audit(rec, owner, `${ACTIONS.download}.denied`, { path: target, reason: mapped.code });
      }
      throw mapped;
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
  assertLive(rec);

  const ticket = crypto.randomBytes(32).toString('base64url');
  const expiresAt = new Date(Date.now() + ttlSeconds * 1000);
  await redis
    .multi()
    .hset(TICKET_KEY(ticket), {
      orgId: rec.orgId,
      userId: rec.userId,
      sessionId: rec.id,
      path: target,
      kind,
      ...(multi ? { names: JSON.stringify(selection.names) } : {}),
      ...(drag ? { singleUse: '1' } : {}),
      ip: owner.ip || '',
      userAgent: owner.userAgent || '',
    })
    .expire(TICKET_KEY(ticket), ttlSeconds)
    .exec();
  if (rec.ended) {
    await redis.del(TICKET_KEY(ticket)).catch(() => {});
    throw sessionGone();
  }
  const st = stateFor(rec.id);
  pruneState(st);
  st.tickets.set(ticket, expiresAt.getTime());
  if (walk) rememberWalk(st, ticket, walk);

  return {
    ticket,
    url: `/api/file-download?t=${encodeURIComponent(ticket)}`,
    expiresAt: expiresAt.toISOString(),
    ...(drag ? { purpose: 'drag', singleUse: true } : {}),
    ...(extra.size !== undefined ? { size: extra.size } : {}),
    ...(extra.fileCount !== undefined ? { fileCount: extra.fileCount } : {}),
    ...(multi ? { filename: `${selectionZipName(target, selection.names.length)}.zip`, itemCount: selection.names.length } : {}),
  };
}

function ticketInvalid() {
  return new ApiError(401, 'This download link is invalid or has expired', { code: 'TICKET_INVALID' });
}

/**
 * Resolve a ticket into a live, still-permitted download. Reusable for its
 * 10 minutes (Range resume opens many requests; a drag ticket: once, within
 * 60 s) but only while its hub
 * session lives and the mode still allows downloads, and only from the
 * client address that first redeemed it: a link that leaks (copied into a
 * chat, a proxy log) is useless from anywhere else.
 */
async function redeemTicket(ticket, clientIp) {
  if (typeof ticket !== 'string' || !/^[A-Za-z0-9_-]{43}$/.test(ticket)) throw ticketInvalid();
  const meta = await redis.hgetall(TICKET_KEY(ticket));
  if (!meta || !meta.sessionId) throw ticketInvalid();
  const rec = hub.get(meta.sessionId);
  if (!rec || rec.ended || rec.userId !== meta.userId || rec.orgId !== meta.orgId) {
    await redis.del(TICKET_KEY(ticket)).catch(() => {});
    throw ticketInvalid();
  }
  const ip = String(clientIp || '');
  if (!meta.boundIp) {
    await redis.hsetnx(TICKET_KEY(ticket), 'boundIp', ip);
    meta.boundIp = await redis.hget(TICKET_KEY(ticket), 'boundIp');
  }
  if (meta.boundIp !== ip) {
    logger.warn('sftpService: download ticket used from a second address', { sessionId: meta.sessionId });
    throw ticketInvalid();
  }
  // Drag tickets: one redemption, then gone (no Range resume).
  if (meta.singleUse === '1') {
    const first = await redis.hsetnx(TICKET_KEY(ticket), 'redeemed', '1');
    if (first !== 1) throw ticketInvalid();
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
  const { meta, owner } = await redeemTicket(ticket, req.ip);
  owner.ip = req.ip || owner.ip;
  owner.userAgent = req.headers['user-agent'] || owner.userAgent;
  const action = meta.kind === 'zip' ? ACTIONS.download_zip : ACTIONS.download;
  const ctx = await context(meta.sessionId, owner, { need: 'DOWNLOAD', action, auditMeta: { path: meta.path } });
  const isHead = req.method === 'HEAD';
  // Every whole-file GET is audited (and every zip, which is always whole);
  // of the ranged GETs of a resume, the first one is. HEAD never is. The
  // session history (metadata.fileTransfers) still gets one entry per ticket.
  const shouldAudit = async (ranged) => {
    if (isHead) return false;
    if (!ranged) return true;
    return (await redis.hsetnx(TICKET_KEY(ticket), 'auditedRange', '1')) === 1;
  };
  const firstRecord = async () => (await redis.hsetnx(TICKET_KEY(ticket), 'recorded', '1')) === 1;
  const hooks = { shouldAudit, firstRecord, cachedWalk: states.get(meta.sessionId)?.zipWalks.get(ticket) || null };

  if (meta.kind === 'zip') return serveZip(ctx, owner, meta, res, hooks);
  return serveFile(ctx, owner, meta, req, res, hooks, isHead);
}

async function serveFile({ rec, settings, sftp }, owner, meta, req, res, { shouldAudit, firstRecord }, isHead) {
  let attrs;
  try {
    attrs = await call(sftp, 'stat', meta.path);
  } catch (err) {
    throw sftpError(err, meta.path);
  }
  if (typeOf(attrs.mode) !== 'file') throw new ApiError(400, `Not a regular file: ${meta.path}`, { code: 'NOT_A_FILE' });
  const size = Number(attrs.size) || 0;
  // The size cap holds at download time too: a file that grew past it (or a
  // limit that tightened) since the ticket was minted is refused here.
  if (size > settings.maxBytes) {
    await audit(rec, owner, `${ACTIONS.download}.denied`, { path: meta.path, size, reason: 'FILE_TOO_LARGE' });
    throw new ApiError(413, `File is larger than the ${humanSize(settings.maxBytes)} limit`, {
      code: 'FILE_TOO_LARGE',
      details: { maxBytes: settings.maxBytes },
    });
  }
  const mtime = attrs.mtime ? new Date(attrs.mtime * 1000) : null;
  const etag = `W/"${size.toString(16)}-${(attrs.mtime || 0).toString(16)}"`;

  // If-Range: resume only if the file is still the one the client started
  // on; otherwise send it whole rather than splice two versions together.
  let range = parseRange(req.headers.range, size);
  if (range && !ifRangeMatches(req.headers['if-range'], { etag, lastModified: mtime ? mtime.toUTCString() : null })) range = null;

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
    if (await shouldAudit(!!range)) {
      await audit(rec, owner, ACTIONS.download, { path: meta.path, size, bytesSent: 0, durationMs: 0 });
      if (await firstRecord()) await recordTransfer(rec, { action: 'download', path: meta.path, size });
    }
    return;
  }

  const release = acquireSlot(rec, Symbol('download'));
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
  let stalled = false;
  const watchdog = stallWatchdog(() => {
    stalled = true;
    logger.warn('sftpService: download stalled, closing it', { sessionId: rec.id });
    res.destroy();
  });
  reader.on('data', (b) => {
    bytesSent += b.length;
    watchdog.bump();
  });

  const done = async () => {
    watchdog.stop();
    release();
    await closeHandle(sftp, handle);
    if (await shouldAudit(!!range)) {
      await audit(rec, owner, ACTIONS.download, {
        path: meta.path,
        size,
        bytesSent,
        durationMs: Date.now() - startedAt,
        ...(range ? { range: `${start}-${end}` } : {}),
        ...(stalled ? { stalled: true } : {}),
      });
      if (await firstRecord()) await recordTransfer(rec, { action: 'download', path: meta.path, size });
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

function ticketNames(meta) {
  if (!meta.names) return null;
  try {
    const names = JSON.parse(meta.names);
    if (Array.isArray(names) && names.length && names.every((n) => typeof n === 'string' && n && !n.includes('/'))) return names;
  } catch {
    /* fall through */
  }
  throw ticketInvalid();
}

async function serveZip({ rec, settings, sftp }, owner, meta, res, { shouldAudit, firstRecord, cachedWalk }) {
  const root = meta.path;
  const names = ticketNames(meta);
  const attrs = await lstatOrNull(sftp, root);
  if (!attrs) throw new ApiError(404, `No such folder: ${root}`, { code: 'PATH_NOT_FOUND' });
  if (typeOf(attrs.mode) !== 'dir') throw new ApiError(400, `Not a folder: ${root}`, { code: 'NOT_A_DIRECTORY' });

  // The slot is taken before the walk: walking is real work on the target.
  const release = acquireSlot(rec, Symbol('zip'));
  // Before the first byte: once headers are out, a limit can only cut the
  // download short, which looks like a network error. The walk done when the
  // ticket was minted is reused (re-checked against the current limits).
  let walk;
  try {
    const limits = { maxFiles: settings.zipMaxFiles, maxBytes: settings.maxBytes };
    if (cachedWalk) {
      checkWalkLimits(cachedWalk, limits);
      walk = cachedWalk;
    } else {
      walk = names ? await walkSelection(sftp, root, names, limits) : await walkTree(sftp, root, limits);
    }
    assertLive(rec);
  } catch (err) {
    release();
    if (err.code === 'ZIP_LIMIT_EXCEEDED') {
      await audit(rec, owner, `${ACTIONS.download_zip}.denied`, { path: root, reason: 'ZIP_LIMIT_EXCEEDED' });
    }
    throw err;
  }

  // A selection is named after its folder and size: "<parent>-<n>-items".
  const folder = names ? selectionZipName(root, names.length) : root === '/' ? 'root' : posix.basename(root);
  const audited = await shouldAudit(false);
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
  let stalled = false;
  const watchdog = stallWatchdog(() => {
    stalled = true;
    logger.warn('sftpService: zip download stalled, closing it', { sessionId: rec.id });
    res.destroy();
  });
  zip.outputStream.on('data', (b) => {
    bytesSent += b.length;
    watchdog.bump();
  });
  zip.outputStream.pipe(res);
  res.on('close', () => {
    watchdog.stop();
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
      if (rec.ended) {
        aborted = true;
        res.destroy();
        break;
      }
      // The byte cap holds while streaming too: each entry is read for at
      // most the size the walk saw, and never past the org limit in total.
      if (totalBytes + f.size > settings.maxBytes) {
        skipped.push({ path: f.rel, reason: 'over the download size limit' });
        continue;
      }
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
    watchdog.stop();
    release();
    if (audited) {
      await audit(rec, owner, ACTIONS.download_zip, {
        path: root,
        ...(names ? { itemCount: names.length, items: names.slice(0, 50) } : {}),
        fileCount,
        totalBytes,
        skippedCount: skipped.length,
        bytesSent,
        durationMs: Date.now() - startedAt,
        ...(aborted ? { aborted: true } : {}),
        ...(stalled ? { stalled: true } : {}),
      });
      if (await firstRecord()) await recordTransfer(rec, { action: 'download_zip', path: root, size: totalBytes });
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

  const uploads = [...st.uploads.keys()];
  const tickets = [...st.tickets.keys()];
  st.zipWalks.clear();
  let sftp = null;
  if (uploads.length && st.sftpPromise) sftp = await st.sftpPromise.catch(() => null);

  for (const uploadId of uploads) {
    await closeUploadHandle(st.uploads.get(uploadId));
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
// A transfer holding a slot (download, zip, upload chunks, a walk) keeps a
// Files session from ending for idleness while it streams.
hub.onBusyCheck((rec) => (states.get(rec.id)?.active.size || 0) > 0);

export default {
  openChannel,
  list,
  stat,
  mkdir,
  rename,
  move,
  remove,
  removeMany,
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
  ifRangeMatches,
  contentDisposition,
};

// Exported for tests only.
export const __testing = {
  userSlots,
  setTransferStallMs: (ms) => {
    transferStallMs = ms == null ? TRANSFER_STALL_MS : ms;
  },
  states,
  userChunksInFlight, cleanupSession, walkTree, walkSelection, resolvePath, SftpRangeReader, ChunkWriter };
