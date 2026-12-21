import * as defaultService from '@/services/fileTransferService';

/**
 * chunkedUpload — resumable, chunked upload of one File over a live terminal
 * session (docs/plans/2.2.0-file-transfer-contract.md §4 and §6).
 *
 * Why chunks: Cloudflare caps a request body at 100 MB, so a multi-GB file is
 * sent as many PUTs of exactly `chunkBytes` (the server's number, never ours)
 * and the server writes each one at `index × chunkBytes`. To the user it is
 * still one upload with one progress bar.
 *
 *   createUpload ─► chunk PUTs (3 in flight, any order, each retried) ─► complete
 *
 * - Each chunk carries `X-Chunk-Sha256`, its SHA-256 (WebCrypto), lowercase hex.
 * - A chunk is retried up to `maxAttempts` times with exponential backoff, but
 *   only for network errors, 5xx, 408 and 429. Any other 4xx fails the upload:
 *   retrying a refusal just repeats it.
 * - pause() aborts in-flight requests; resume() asks the server which chunks
 *   it already has (`GET uploads/:id`) and sends only the rest. Passing an
 *   existing `uploadId` resumes the same way (after a page reload).
 * - cancel() aborts and tells the server to delete the part file.
 * - After `complete`, the server's `manifestSha256` (sha256 of the
 *   concatenated lowercase hex chunk hashes in index order) is compared with
 *   ours, so the whole file is verified without ever hashing it in one go.
 *
 * Framework-free: the Files panel drives it through callbacks.
 */

export const UPLOAD_STATES = ['idle', 'starting', 'uploading', 'paused', 'completing', 'done', 'error', 'cancelled'];

export class UploadError extends Error {
  constructor(code, message, { status = null, cause = null } = {}) {
    super(message);
    this.name = 'UploadError';
    this.code = code;
    this.status = status;
    if (cause) this.cause = cause;
  }
}

// ── Hashing ─────────────────────────────────────────────────────────────────

function defaultDigest(algorithm, data) {
  const subtle = globalThis.crypto?.subtle;
  if (!subtle) {
    throw new UploadError(
      'CRYPTO_UNAVAILABLE',
      'This browser cannot hash files (WebCrypto needs HTTPS). Upload is unavailable.'
    );
  }
  return subtle.digest(algorithm, data);
}

const HEX = Array.from({ length: 256 }, (_, i) => i.toString(16).padStart(2, '0'));

export function toHex(buffer) {
  const bytes = buffer instanceof Uint8Array ? buffer : new Uint8Array(buffer);
  let out = '';
  for (let i = 0; i < bytes.length; i += 1) out += HEX[bytes[i]];
  return out;
}

/** SHA-256 of an ArrayBuffer / typed array, as lowercase hex. */
export async function sha256Hex(data, digest = defaultDigest) {
  return toHex(await digest('SHA-256', data));
}

/**
 * The contract's manifest: sha256 over the concatenated lowercase hex chunk
 * hashes in index order, as UTF-8. (Hex is ASCII, so UTF-8 = one byte per char.)
 */
export async function computeManifestSha256(chunkHashes, digest = defaultDigest) {
  const joined = chunkHashes.map((h) => String(h).toLowerCase()).join('');
  return sha256Hex(new TextEncoder().encode(joined), digest);
}

// ── Chunk layout ────────────────────────────────────────────────────────────

/**
 * Every chunk is exactly `chunkBytes` except the last, which is the remainder.
 * An empty file is zero chunks.
 */
export function chunkLayout(size, chunkBytes) {
  if (!(chunkBytes > 0)) throw new UploadError('CHUNK_SIZE_MISMATCH', 'The server sent an invalid chunk size.');
  const count = size > 0 ? Math.ceil(size / chunkBytes) : 0;
  const start = (i) => i * chunkBytes;
  const sizeOf = (i) => (i < count - 1 ? chunkBytes : size - chunkBytes * (count - 1));
  return { count, chunkBytes, start, sizeOf };
}

function readBlob(blob) {
  if (typeof blob.arrayBuffer === 'function') return blob.arrayBuffer();
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(reader.result);
    reader.onerror = () => reject(reader.error || new Error('Could not read the file.'));
    reader.readAsArrayBuffer(blob);
  });
}

// ── Retry policy ────────────────────────────────────────────────────────────

const statusOf = (err) => err?.response?.status ?? err?.status ?? null;
const codeOf = (err) => err?.response?.data?.error?.code ?? err?.code ?? null;

/** Network failure, timeout, 5xx, 408 or 429 → worth another try. Other 4xx → no. */
export function isRetryableError(err) {
  if (!err) return false;
  if (err instanceof UploadError) return false;
  if (err.code === 'ERR_CANCELED' || err.name === 'CanceledError' || err.name === 'AbortError') return false;
  const status = statusOf(err);
  if (status == null) return true; // no response at all: network blip, proxy reset, timeout
  if (status === 408 || status === 429) return true;
  return status >= 500;
}

/** Attempt 1 → ~base, 2 → ~2×base, 3 → ~4×base … capped, ±25% jitter. */
export function backoffDelay(attempt, { baseMs = 500, maxMs = 30000, random = Math.random } = {}) {
  const raw = Math.min(maxMs, baseMs * 2 ** Math.max(0, attempt - 1));
  return Math.round(raw * (0.75 + random() * 0.5));
}

function retryAfterMs(err) {
  const header = err?.response?.headers?.['retry-after'];
  const seconds = Number(header);
  return Number.isFinite(seconds) && seconds > 0 ? Math.min(seconds * 1000, 60000) : null;
}

export function toUploadError(err) {
  if (err instanceof UploadError) return err;
  const status = statusOf(err);
  const code = err?.response?.data?.error?.code || (status == null ? 'NETWORK_ERROR' : `HTTP_${status}`);
  const message = err?.response?.data?.error?.message || err?.message || 'Upload failed.';
  return new UploadError(code, message, { status, cause: err });
}

const defaultSleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

// ── The uploader ────────────────────────────────────────────────────────────

/**
 * @param {object} opts
 * @param {string} opts.sessionId   hub session id
 * @param {File|Blob} opts.file
 * @param {string} opts.path        absolute target path on the server
 * @param {boolean} [opts.overwrite]
 * @param {string} [opts.uploadId]  resume this server-side upload instead of creating one
 * @param {(p: {bytesDone, totalBytes, chunksDone, chunkCount, speed, eta}) => void} [opts.onProgress]
 *   speed in bytes/s (sliding 5 s window), eta in seconds (null while unknown)
 * @param {(state: string, info: {error, result}) => void} [opts.onStateChange]
 * @returns {{ start, pause, resume, cancel, retry, readonly state, readonly uploadId, readonly error, readonly result }}
 *   start()/retry() return a promise: resolves `{ status: 'done', entry, manifestSha256, uploadId }`
 *   or `{ status: 'cancelled' }`; rejects with an UploadError.
 */
export function createChunkedUpload({
  sessionId,
  file,
  path,
  overwrite = false,
  uploadId: existingUploadId = null,
  service = defaultService,
  concurrency = 3,
  maxAttempts = 5,
  baseDelayMs = 500,
  maxDelayMs = 30000,
  onProgress,
  onStateChange,
  digest = defaultDigest,
  now = () => Date.now(),
  sleep = defaultSleep,
  random = Math.random,
  progressIntervalMs = 200,
}) {
  const totalBytes = file.size;
  let state = 'idle';
  let uploadId = existingUploadId;
  let layout = null;
  const hashes = [];
  let done = new Set();
  let queue = [];
  const inflight = new Map(); // index → { controller, loaded }
  // Bumped by pause / cancel / failure. Every async step checks it and quietly
  // stops if it changed, so an aborted request is never mistaken for an error.
  let generation = 0;
  let settle = null;
  let promise = null;
  let error = null;
  let result = null;
  let samples = [];
  let lastProgressAt = 0;

  const setState = (next) => {
    state = next;
    onStateChange?.(next, { error, result });
  };

  const bytesDone = () => {
    if (!layout) return 0;
    let n = 0;
    for (const i of done) n += layout.sizeOf(i);
    for (const f of inflight.values()) n += f.loaded;
    return Math.min(n, totalBytes);
  };

  const emitProgress = (force = true) => {
    const t = now();
    if (!force && t - lastProgressAt < progressIntervalMs) return;
    lastProgressAt = t;
    const bytes = bytesDone();
    samples.push({ t, bytes });
    while (samples.length > 2 && t - samples[0].t > 5000) samples.shift();
    const first = samples[0];
    const dt = (t - first.t) / 1000;
    const speed = dt > 0 ? Math.max(0, (bytes - first.bytes) / dt) : 0;
    const eta = speed > 0 ? (totalBytes - bytes) / speed : null;
    onProgress?.({
      bytesDone: bytes,
      totalBytes,
      chunksDone: done.size,
      chunkCount: layout?.count ?? 0,
      speed,
      eta,
    });
  };

  const abortInflight = () => {
    for (const f of inflight.values()) f.controller.abort();
    inflight.clear();
  };

  const applyLayout = (chunkBytes, chunkCount) => {
    const l = chunkLayout(totalBytes, chunkBytes);
    // An empty file may be described as 0 chunks or as one empty chunk.
    const emptyAsOne = totalBytes === 0 && chunkCount === 1;
    if (chunkCount != null && chunkCount !== l.count && !emptyAsOne) {
      throw new UploadError('CHUNK_SIZE_MISMATCH', 'The server and the browser disagree on how to split this file.');
    }
    layout = emptyAsOne ? { ...l, count: 1, sizeOf: () => 0 } : l;
  };

  const init = async () => {
    if (uploadId) {
      const status = await service.getUpload(sessionId, uploadId);
      if (status?.size != null && status.size !== totalBytes) {
        throw new UploadError('UPLOAD_MISMATCH', 'This file does not match the upload being resumed.');
      }
      applyLayout(status.chunkBytes, status.chunkCount);
      done = new Set(status.received || []);
      return;
    }
    const created = await service.createUpload(sessionId, { path, size: totalBytes, overwrite });
    uploadId = created.uploadId;
    applyLayout(created.chunkBytes, created.chunkCount);
    // Cancelled while the create was in flight: clean the new part file up.
    if (state === 'cancelled') service.abortUpload(sessionId, uploadId).catch(() => {});
  };

  // On resume after a pause or failure, the server's list of received chunks
  // is the truth (an aborted request may or may not have landed).
  const syncReceived = async () => {
    const status = await service.getUpload(sessionId, uploadId);
    done = new Set(status?.received || []);
  };

  const sendChunk = async (index, gen) => {
    const size = layout.sizeOf(index);
    const start = layout.start(index);
    const data = await readBlob(file.slice(start, start + size));
    if (gen !== generation) return;
    if (!hashes[index]) hashes[index] = await sha256Hex(data, digest);
    const hash = hashes[index];

    for (let attempt = 1; ; attempt += 1) {
      if (gen !== generation) return;
      const controller = new AbortController();
      const slot = { controller, loaded: 0 };
      inflight.set(index, slot);
      try {
        await service.uploadChunk(sessionId, uploadId, index, data, hash, {
          signal: controller.signal,
          onUploadProgress: (e) => {
            if (inflight.get(index) !== slot) return;
            slot.loaded = Math.min(e?.loaded || 0, size);
            emitProgress(false);
          },
        });
        if (gen !== generation) return;
        inflight.delete(index);
        done.add(index);
        emitProgress();
        return;
      } catch (err) {
        if (inflight.get(index) === slot) inflight.delete(index);
        if (gen !== generation) return;
        if (!isRetryableError(err) || attempt >= maxAttempts) throw err;
        emitProgress();
        await sleep(retryAfterMs(err) ?? backoffDelay(attempt, { baseMs: baseDelayMs, maxMs: maxDelayMs, random }));
      }
    }
  };

  // Up to `concurrency` chunks in flight; resolves when the queue is drained,
  // or early (quietly) when the generation changes.
  const uploadAll = (gen) =>
    new Promise((resolve, reject) => {
      let active = 0;
      let failed = false;
      const pump = () => {
        if (failed) return;
        if (gen !== generation) {
          resolve();
          return;
        }
        if (queue.length === 0 && active === 0) {
          resolve();
          return;
        }
        while (active < concurrency && queue.length > 0) {
          const index = queue.shift();
          active += 1;
          sendChunk(index, gen).then(
            () => {
              active -= 1;
              pump();
            },
            (err) => {
              active -= 1;
              if (failed) return;
              failed = true;
              reject(err);
            }
          );
        }
      };
      pump();
    });

  const finish = async (gen) => {
    setState('completing');
    let res = null;
    for (let round = 1; ; round += 1) {
      try {
        res = await service.completeUpload(sessionId, uploadId);
        break;
      } catch (err) {
        if (gen !== generation) return;
        const apiErr = err?.response?.data?.error;
        const missing = apiErr?.details?.missing ?? apiErr?.missing;
        if (codeOf(err) === 'UPLOAD_INCOMPLETE' && Array.isArray(missing) && missing.length && round <= 2) {
          for (const i of missing) done.delete(i);
          queue = [...missing];
          setState('uploading');
          await uploadAll(gen);
          if (gen !== generation) return;
          setState('completing');
          continue;
        }
        // UPLOAD_COMPLETING: an earlier complete (e.g. one whose response was
        // lost) is still running on the server; wait for it like a 429.
        if ((isRetryableError(err) || codeOf(err) === 'UPLOAD_COMPLETING') && round < maxAttempts) {
          await sleep(retryAfterMs(err) ?? backoffDelay(round, { baseMs: baseDelayMs, maxMs: maxDelayMs, random }));
          if (gen !== generation) return;
          continue;
        }
        throw err;
      }
    }

    // Chunks received before a reload/resume were never hashed here.
    for (let i = 0; i < layout.count; i += 1) {
      if (!hashes[i]) {
        const s = layout.start(i);
        hashes[i] = await sha256Hex(await readBlob(file.slice(s, s + layout.sizeOf(i))), digest);
      }
    }
    if (gen !== generation) return;
    const manifestSha256 = await computeManifestSha256(hashes.slice(0, layout.count), digest);
    if (res?.manifestSha256 && String(res.manifestSha256).toLowerCase() !== manifestSha256) {
      throw new UploadError('MANIFEST_MISMATCH', 'Uploaded, but the integrity check did not match.');
    }
    result = { entry: res?.entry ?? null, manifestSha256, uploadId };
    setState('done');
    settle?.resolve({ status: 'done', ...result });
  };

  const fail = (err) => {
    generation += 1;
    abortInflight();
    error = toUploadError(err);
    setState('error');
    settle?.reject(error);
  };

  const run = async (gen) => {
    try {
      setState('starting');
      if (!layout) await init();
      else await syncReceived();
      if (gen !== generation) return;
      queue = [];
      for (let i = 0; i < layout.count; i += 1) if (!done.has(i)) queue.push(i);
      samples = [];
      setState('uploading');
      emitProgress();
      await uploadAll(gen);
      if (gen !== generation) return;
      await finish(gen);
    } catch (err) {
      if (gen !== generation) return;
      fail(err);
    }
  };

  const newPromise = () => {
    promise = new Promise((resolve, reject) => {
      settle = { resolve, reject };
    });
    return promise;
  };

  return {
    start() {
      if (promise) return promise;
      const p = newPromise();
      run(generation);
      return p;
    },
    pause() {
      if (state !== 'starting' && state !== 'uploading') return false;
      generation += 1;
      abortInflight();
      setState('paused');
      emitProgress();
      return true;
    },
    resume() {
      if (state !== 'paused') return false;
      run(generation);
      return true;
    },
    /** After an error: try again from where the server says we are. */
    retry() {
      if (state !== 'error') return promise;
      error = null;
      const p = newPromise();
      run(generation);
      return p;
    },
    cancel() {
      if (state === 'done' || state === 'cancelled') return false;
      generation += 1;
      abortInflight();
      setState('cancelled');
      if (uploadId) service.abortUpload(sessionId, uploadId).catch(() => {});
      if (!promise) promise = Promise.resolve({ status: 'cancelled' });
      else settle?.resolve({ status: 'cancelled' });
      return true;
    },
    get state() {
      return state;
    },
    get uploadId() {
      return uploadId;
    },
    get error() {
      return error;
    },
    get result() {
      return result;
    },
  };
}

export default createChunkedUpload;
