import { describe, it, expect, vi } from 'vitest';
import { createHash, webcrypto } from 'node:crypto';
import {
  createChunkedUpload,
  computeManifestSha256,
  sha256Hex,
  chunkLayout,
  isRetryableError,
  backoffDelay,
  UploadError,
} from '@/lib/chunkedUpload';

/**
 * The uploader is driven against an in-memory fake of the contract's upload
 * API (§4). The fake enforces what the real backend enforces — exact chunk
 * sizes and the per-chunk hash — and computes the manifest the way the
 * contract defines it, with node's own crypto, so a browser-side mistake in
 * either shows up as a failure here rather than at integration time.
 */

const digest = (alg, data) => webcrypto.subtle.digest(alg, data);
const nodeSha = (buf) => createHash('sha256').update(Buffer.from(buf)).digest('hex');

function bytes(n, seed = 1) {
  const a = new Uint8Array(n);
  for (let i = 0; i < n; i += 1) a[i] = (i * 31 + seed) & 0xff;
  return a;
}

function deferred() {
  let resolve;
  let reject;
  const promise = new Promise((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

const httpError = (status, code, extra = {}) =>
  Object.assign(new Error(`HTTP ${status}`), {
    response: { status, data: { success: false, error: { code, message: code, ...extra } }, headers: {} },
  });

const networkError = () => Object.assign(new Error('Network Error'), { code: 'ERR_NETWORK' });

const flush = async (n = 20) => {
  for (let i = 0; i < n; i += 1) await new Promise((r) => setTimeout(r, 0));
};

/** In-memory server for one upload. `hooks.beforeChunk(index, attempt)` may throw or return a promise. */
function fakeServer({ chunkBytes, size, hooks = {} }) {
  const chunks = new Map(); // index → { hash, length }
  const attempts = new Map();
  const count = size > 0 ? Math.ceil(size / chunkBytes) : 0;
  const server = {
    chunks,
    attempts,
    order: [],
    aborted: [],
    calls: { create: 0, get: 0, complete: 0 },
    createUpload: vi.fn(async (_sid, body) => {
      server.calls.create += 1;
      if (hooks.create) return hooks.create(body);
      return { uploadId: 'up-1', chunkBytes, chunkCount: count, partPath: '/tmp/.x.shellius-part-up-1' };
    }),
    getUpload: vi.fn(async (_sid, uploadId) => {
      server.calls.get += 1;
      return { uploadId, path: '/tmp/x', size, chunkBytes, chunkCount: count, received: [...chunks.keys()].sort((a, b) => a - b) };
    }),
    uploadChunk: vi.fn(async (_sid, _uid, index, data, hash, { signal } = {}) => {
      const n = (attempts.get(index) || 0) + 1;
      attempts.set(index, n);
      if (hooks.beforeChunk) await hooks.beforeChunk(index, n, signal);
      if (signal?.aborted) throw Object.assign(new Error('canceled'), { code: 'ERR_CANCELED', name: 'CanceledError' });
      const expected = index < count - 1 ? chunkBytes : size - chunkBytes * (count - 1);
      if (data.byteLength !== expected) throw httpError(400, 'CHUNK_SIZE_MISMATCH');
      if (nodeSha(data) !== hash) throw httpError(422, 'CHUNK_HASH_MISMATCH');
      chunks.set(index, { hash, length: data.byteLength });
      server.order.push(index);
      return { index, received: chunks.size };
    }),
    completeUpload: vi.fn(async () => {
      server.calls.complete += 1;
      if (hooks.complete) {
        const r = await hooks.complete(server.calls.complete);
        if (r) return r;
      }
      const missing = [];
      for (let i = 0; i < count; i += 1) if (!chunks.has(i)) missing.push(i);
      if (missing.length) throw httpError(409, 'UPLOAD_INCOMPLETE', { details: { missing } });
      const joined = Array.from({ length: count }, (_, i) => chunks.get(i).hash).join('');
      return { entry: { name: 'x', path: '/tmp/x', type: 'file', size }, manifestSha256: nodeSha(Buffer.from(joined, 'utf8')) };
    }),
    abortUpload: vi.fn(async (_sid, uploadId) => {
      server.aborted.push(uploadId);
      return { uploadId };
    }),
  };
  return server;
}

function setup({ size = 10, chunkBytes = 4, hooks, ...opts } = {}) {
  const data = bytes(size);
  const file = new Blob([data]);
  const server = fakeServer({ chunkBytes, size, hooks });
  const sleeps = [];
  const progress = [];
  const states = [];
  const upload = createChunkedUpload({
    sessionId: 's-1',
    file,
    path: '/tmp/x',
    service: server,
    digest,
    sleep: async (ms) => {
      sleeps.push(ms);
    },
    random: () => 0.5,
    onProgress: (p) => progress.push(p),
    onStateChange: (s) => states.push(s),
    ...opts,
  });
  return { upload, server, data, sleeps, progress, states };
}

// ─────────────────────────────────────────────────────────────────────────────

describe('hashing', () => {
  it('sha256Hex matches node crypto, lowercase hex', async () => {
    const data = bytes(1000);
    expect(await sha256Hex(data, digest)).toBe(nodeSha(data));
  });

  it('manifest = sha256 of the concatenated lowercase hex chunk hashes in index order', async () => {
    const h = [nodeSha(bytes(4, 1)), nodeSha(bytes(4, 2)), nodeSha(bytes(2, 3))];
    const expected = nodeSha(Buffer.from(h.join(''), 'utf8'));
    expect(await computeManifestSha256(h, digest)).toBe(expected);
    // Upper-case input is normalised, order matters.
    expect(await computeManifestSha256(h.map((x) => x.toUpperCase()), digest)).toBe(expected);
    expect(await computeManifestSha256([h[1], h[0], h[2]], digest)).not.toBe(expected);
  });

  it('manifest of zero chunks is the hash of the empty string', async () => {
    expect(await computeManifestSha256([], digest)).toBe(nodeSha(Buffer.alloc(0)));
  });

  it('uses globalThis.crypto.subtle by default', async () => {
    if (!globalThis.crypto?.subtle) return;
    expect(await sha256Hex(bytes(10))).toBe(nodeSha(bytes(10)));
  });
});

describe('chunkLayout', () => {
  it('every chunk is chunkBytes except the last, which is the remainder', () => {
    const l = chunkLayout(10, 4);
    expect(l.count).toBe(3);
    expect([0, 1, 2].map(l.sizeOf)).toEqual([4, 4, 2]);
    expect([0, 1, 2].map(l.start)).toEqual([0, 4, 8]);
  });
  it('exact multiple: last chunk is full', () => {
    const l = chunkLayout(8, 4);
    expect(l.count).toBe(2);
    expect(l.sizeOf(1)).toBe(4);
  });
  it('empty file is zero chunks', () => {
    expect(chunkLayout(0, 4).count).toBe(0);
  });
});

describe('retry policy', () => {
  it('retries network errors, 5xx, 408 and 429 but not other 4xx', () => {
    expect(isRetryableError(networkError())).toBe(true);
    expect(isRetryableError(httpError(500, 'X'))).toBe(true);
    expect(isRetryableError(httpError(503, 'X'))).toBe(true);
    expect(isRetryableError(httpError(429, 'TOO_MANY_TRANSFERS'))).toBe(true);
    expect(isRetryableError(httpError(408, 'X'))).toBe(true);
    expect(isRetryableError(httpError(400, 'CHUNK_SIZE_MISMATCH'))).toBe(false);
    expect(isRetryableError(httpError(403, 'UPLOAD_NOT_ALLOWED'))).toBe(false);
    expect(isRetryableError(httpError(404, 'UPLOAD_NOT_FOUND'))).toBe(false);
    expect(isRetryableError(httpError(422, 'CHUNK_HASH_MISMATCH'))).toBe(false);
    expect(isRetryableError(Object.assign(new Error('x'), { code: 'ERR_CANCELED' }))).toBe(false);
  });

  it('backoff is exponential and capped', () => {
    const r = { baseMs: 100, maxMs: 1000, random: () => 0.5 };
    expect([1, 2, 3, 4, 5, 6].map((a) => backoffDelay(a, r))).toEqual([100, 200, 400, 800, 1000, 1000]);
  });
});

describe('createChunkedUpload', () => {
  it('uploads every chunk with the exact server chunk size and verifies the manifest', async () => {
    const { upload, server, states, progress } = setup({ size: 10, chunkBytes: 4 });
    const res = await upload.start();
    expect(res.status).toBe('done');
    expect(server.createUpload).toHaveBeenCalledWith('s-1', { path: '/tmp/x', size: 10, overwrite: false });
    expect([...server.chunks.entries()].map(([i, c]) => [i, c.length]).sort()).toEqual([
      [0, 4],
      [1, 4],
      [2, 2],
    ]);
    expect(res.manifestSha256).toMatch(/^[0-9a-f]{64}$/);
    expect(states).toEqual(['starting', 'uploading', 'completing', 'done']);
    expect(progress.at(-1)).toMatchObject({ bytesDone: 10, totalBytes: 10, chunksDone: 3, chunkCount: 3 });
  });

  it('passes overwrite through to createUpload', async () => {
    const { upload, server } = setup({ overwrite: true });
    await upload.start();
    expect(server.createUpload.mock.calls[0][1].overwrite).toBe(true);
  });

  it('keeps at most 3 chunks in flight', async () => {
    let inFlight = 0;
    let peak = 0;
    const { upload } = setup({
      size: 40,
      chunkBytes: 4,
      hooks: {
        beforeChunk: async () => {
          inFlight += 1;
          peak = Math.max(peak, inFlight);
          await new Promise((r) => setTimeout(r, 1));
          inFlight -= 1;
        },
      },
    });
    await upload.start();
    expect(peak).toBe(3);
  });

  it('handles chunks completing out of order; manifest still uses index order', async () => {
    const gates = [deferred(), deferred(), deferred()];
    const { upload, server } = setup({
      size: 10,
      chunkBytes: 4,
      hooks: { beforeChunk: (i) => gates[i].promise },
    });
    const p = upload.start();
    await flush();
    gates[2].resolve();
    await flush();
    gates[0].resolve();
    await flush();
    gates[1].resolve();
    const res = await p;
    expect(server.order).toEqual([2, 0, 1]);
    const expected = nodeSha(Buffer.from([0, 1, 2].map((i) => server.chunks.get(i).hash).join(''), 'utf8'));
    expect(res.manifestSha256).toBe(expected);
  });

  it('retries a failing chunk with backoff and then succeeds', async () => {
    const { upload, server, sleeps } = setup({
      size: 10,
      chunkBytes: 4,
      baseDelayMs: 100,
      hooks: {
        beforeChunk: (i, attempt) => {
          if (i === 1 && attempt <= 2) throw httpError(503, 'X');
        },
      },
    });
    const res = await upload.start();
    expect(res.status).toBe('done');
    expect(server.attempts.get(1)).toBe(3);
    expect(sleeps).toEqual([100, 200]);
  });

  it('retries 429 (honouring Retry-After) and network errors', async () => {
    const { upload, sleeps } = setup({
      hooks: {
        beforeChunk: (i, attempt) => {
          if (i === 0 && attempt === 1) {
            const e = httpError(429, 'TOO_MANY_TRANSFERS');
            e.response.headers['retry-after'] = '2';
            throw e;
          }
          if (i === 0 && attempt === 2) throw networkError();
        },
      },
    });
    await upload.start();
    expect(sleeps[0]).toBe(2000);
    expect(sleeps).toHaveLength(2);
  });

  it('retries a CHUNK_IN_PROGRESS 429 for the same chunk, honouring Retry-After', async () => {
    const { upload, server, sleeps } = setup({
      hooks: {
        beforeChunk: (i, attempt) => {
          if (i === 1 && attempt === 1) {
            const e = httpError(429, 'CHUNK_IN_PROGRESS');
            e.response.headers['retry-after'] = '1';
            throw e;
          }
        },
      },
    });
    const res = await upload.start();
    expect(res.status).toBe('done');
    expect(server.attempts.get(1)).toBe(2);
    expect(sleeps).toEqual([1000]);
  });

  it('waits out UPLOAD_COMPLETING on complete instead of failing', async () => {
    const { upload, server, sleeps } = setup({
      hooks: {
        complete: (n) => {
          if (n === 1) {
            const e = httpError(409, 'UPLOAD_COMPLETING');
            e.response.headers['retry-after'] = '1';
            throw e;
          }
          return null;
        },
      },
    });
    const res = await upload.start();
    expect(res.status).toBe('done');
    expect(server.calls.complete).toBe(2);
    expect(sleeps).toEqual([1000]);
  });

  it('gives up after 5 attempts', async () => {
    const { upload, server } = setup({
      hooks: { beforeChunk: (i) => {
        if (i === 0) throw httpError(502, 'BAD_GATEWAY');
      } },
    });
    await expect(upload.start()).rejects.toMatchObject({ name: 'UploadError', code: 'BAD_GATEWAY', status: 502 });
    expect(server.attempts.get(0)).toBe(5);
    expect(upload.state).toBe('error');
  });

  it('does not retry a 4xx refusal', async () => {
    const { upload, server, sleeps } = setup({
      hooks: { beforeChunk: (i) => {
        if (i === 0) throw httpError(403, 'UPLOAD_NOT_ALLOWED');
      } },
    });
    await expect(upload.start()).rejects.toMatchObject({ code: 'UPLOAD_NOT_ALLOWED' });
    expect(server.attempts.get(0)).toBe(1);
    expect(sleeps).toEqual([]);
  });

  it('reports ALREADY_EXISTS from createUpload so the caller can ask to overwrite', async () => {
    const { upload } = setup({
      hooks: { create: () => {
        throw httpError(409, 'ALREADY_EXISTS');
      } },
    });
    await expect(upload.start()).rejects.toMatchObject({ code: 'ALREADY_EXISTS', status: 409 });
  });

  it('refuses a server chunk count that does not match the file', async () => {
    const { upload } = setup({
      size: 10,
      chunkBytes: 4,
      hooks: { create: () => ({ uploadId: 'u', chunkBytes: 4, chunkCount: 2 }) },
    });
    await expect(upload.start()).rejects.toMatchObject({ code: 'CHUNK_SIZE_MISMATCH' });
  });

  it('fails loudly when the server manifest does not match', async () => {
    const { upload } = setup({
      hooks: { complete: () => ({ entry: {}, manifestSha256: 'f'.repeat(64) }) },
    });
    await expect(upload.start()).rejects.toMatchObject({ code: 'MANIFEST_MISMATCH' });
  });

  it('re-sends chunks the server reports missing on complete', async () => {
    let dropped = false;
    const { upload, server } = setup({
      hooks: {
        complete: (n) => {
          if (n === 1 && !dropped) {
            dropped = true;
            server.chunks.delete(1);
          }
        },
      },
    });
    const res = await upload.start();
    expect(res.status).toBe('done');
    expect(server.calls.complete).toBe(2);
    expect(server.attempts.get(1)).toBe(2);
  });

  it('resumes an existing upload: asks the server, sends only the missing chunks', async () => {
    const size = 12;
    const data = bytes(size);
    const server = fakeServer({ chunkBytes: 4, size });
    // The server already has chunk 0 and 2 (e.g. before a page reload).
    server.chunks.set(0, { hash: nodeSha(data.slice(0, 4)), length: 4 });
    server.chunks.set(2, { hash: nodeSha(data.slice(8, 12)), length: 4 });
    const upload = createChunkedUpload({
      sessionId: 's-1',
      file: new Blob([data]),
      path: '/tmp/x',
      uploadId: 'up-1',
      service: server,
      digest,
      sleep: async () => {},
    });
    const res = await upload.start();
    expect(server.createUpload).not.toHaveBeenCalled();
    expect(server.getUpload).toHaveBeenCalledWith('s-1', 'up-1');
    expect(server.order).toEqual([1]);
    expect(res.status).toBe('done');
    // Hashes for chunks sent before the reload are computed locally for the manifest.
    const expected = nodeSha(Buffer.from([0, 1, 2].map((i) => server.chunks.get(i).hash).join(''), 'utf8'));
    expect(res.manifestSha256).toBe(expected);
  });

  it('refuses to resume with a file of a different size', async () => {
    const server = fakeServer({ chunkBytes: 4, size: 12 });
    const upload = createChunkedUpload({
      sessionId: 's',
      file: new Blob([bytes(11)]),
      path: '/x',
      uploadId: 'up-1',
      service: server,
      digest,
    });
    await expect(upload.start()).rejects.toMatchObject({ code: 'UPLOAD_MISMATCH' });
  });

  it('pause aborts in-flight chunks; resume syncs with the server and finishes', async () => {
    const gate = deferred();
    let paused = false;
    const signals = [];
    const { upload, server, states } = setup({
      size: 20,
      chunkBytes: 4,
      hooks: {
        beforeChunk: async (i, attempt, signal) => {
          signals.push(signal);
          if (!paused && i >= 1) {
            await new Promise((resolve) => {
              signal.addEventListener('abort', resolve);
              gate.promise.then(resolve);
            });
          }
        },
      },
    });
    const p = upload.start();
    await flush();
    expect(upload.pause()).toBe(true);
    paused = true;
    expect(upload.state).toBe('paused');
    expect(signals.filter((s) => s.aborted).length).toBeGreaterThan(0);
    const getsBefore = server.calls.get;
    expect(upload.resume()).toBe(true);
    const res = await p;
    expect(res.status).toBe('done');
    expect(server.calls.get).toBe(getsBefore + 1);
    expect(server.chunks.size).toBe(5);
    expect(states).toContain('paused');
    gate.resolve();
  });

  it('cancel aborts in-flight requests and tells the server to delete the part file', async () => {
    const signals = [];
    const { upload, server } = setup({
      size: 20,
      chunkBytes: 4,
      hooks: {
        beforeChunk: (i, attempt, signal) => {
          signals.push(signal);
          return new Promise((resolve) => signal.addEventListener('abort', resolve));
        },
      },
    });
    const p = upload.start();
    await flush();
    expect(upload.cancel()).toBe(true);
    await expect(p).resolves.toEqual({ status: 'cancelled' });
    expect(upload.state).toBe('cancelled');
    expect(signals.every((s) => s.aborted)).toBe(true);
    expect(server.aborted).toEqual(['up-1']);
    expect(server.completeUpload).not.toHaveBeenCalled();
  });

  it('retry() after an error continues from what the server already has', async () => {
    let failing = true;
    const { upload, server } = setup({
      size: 12,
      chunkBytes: 4,
      concurrency: 1,
      hooks: { beforeChunk: (i) => {
        if (failing && i === 1) throw httpError(400, 'CHUNK_SIZE_MISMATCH');
      } },
    });
    await expect(upload.start()).rejects.toBeInstanceOf(UploadError);
    failing = false;
    const res = await upload.retry();
    expect(res.status).toBe('done');
    expect(server.attempts.get(0)).toBe(1);
    expect(server.calls.create).toBe(1);
  });

  it('reports speed and ETA from a sliding window', async () => {
    let t = 0;
    const { upload, progress } = setup({
      size: 16,
      chunkBytes: 4,
      concurrency: 1,
      now: () => t,
      hooks: { beforeChunk: () => {
        t += 1000;
      } },
    });
    await upload.start();
    const mid = progress.find((p) => p.chunksDone === 2);
    expect(mid.speed).toBeCloseTo(4, 5); // 4 bytes per simulated second
    expect(mid.eta).toBeCloseTo(2, 5); // 8 bytes left
  });

  it('uploads an empty file as zero chunks', async () => {
    const { upload, server } = setup({ size: 0, chunkBytes: 4 });
    const res = await upload.start();
    expect(res.status).toBe('done');
    expect(server.uploadChunk).not.toHaveBeenCalled();
  });
});
