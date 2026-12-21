/**
 * routes/terminalFiles.js
 *
 * Files panel API — /api/terminal/sessions/:id/files… (contract:
 * docs/plans/2.2.0-file-transfer-contract.md section 4). Mounted by
 * routes/terminal.js behind its `authenticate, tenant` chain.
 *
 * Thin by design: ownership (the caller's own live hub session), the
 * session's file-transfer mode, the org kill switch and audit are all
 * enforced in services/sftpService.js on every call. Audit is written there
 * rather than by the audit middleware because the entries need the resolved
 * path, size and manifest hash, and refusals (`.denied`) must be logged too.
 */

import express from 'express';
import Joi from 'joi';

import asyncHandler from '../utils/asyncHandler.js';
import ApiError from '../utils/ApiError.js';
import * as sftpService from '../services/sftpService.js';
import { userRateLimiter } from '../middleware/rateLimiter.js';
import { denyApiTokens } from '../middleware/apiTokenAuth.js';

const router = express.Router();

// Interactive sessions belong to people (and the parent router already
// refuses tokens): never let an API token list, change or mint download
// tickets for a live session's files, whatever path spelling got it here.
router.use(denyApiTokens);

// Listing and stat are not audited (too chatty to be useful) — rate limited
// instead, so the API can't be used to crawl a filesystem at full speed.
const browseLimiter = userRateLimiter({ keyPrefix: 'rl:ft-browse', windowSeconds: 60, max: 240 });

const pathString = Joi.string().max(4096);

function validate(schema, source = 'body') {
  return (req, res, next) => {
    const { error, value } = schema.validate(req[source], { abortEarly: false, stripUnknown: true });
    if (error) return next(new ApiError(400, error.details.map((d) => d.message).join(', ')));
    req[source === 'body' ? 'body' : 'validQuery'] = value;
    next();
  };
}

function owner(req) {
  return { userId: req.user.userId, orgId: req.orgId, ip: req.ip, userAgent: req.headers['user-agent'] };
}

const ok = (res, data, status = 200) => res.status(status).json({ success: true, data });

// ── Browse ─────────────────────────────────────────────────────────────────

const pathQuery = Joi.object({ path: pathString.allow('') });

router.get(
  '/sessions/:id/files',
  browseLimiter,
  validate(pathQuery, 'query'),
  asyncHandler(async (req, res) => {
    ok(res, await sftpService.list(req.params.id, owner(req), { path: req.validQuery.path }));
  })
);

router.get(
  '/sessions/:id/files/stat',
  browseLimiter,
  validate(Joi.object({ path: pathString.required() }), 'query'),
  asyncHandler(async (req, res) => {
    ok(res, await sftpService.stat(req.params.id, owner(req), { path: req.validQuery.path }));
  })
);

// ── Changes (FULL only — enforced in the service) ─────────────────────────

router.post(
  '/sessions/:id/files/mkdir',
  validate(Joi.object({ path: pathString.required() })),
  asyncHandler(async (req, res) => {
    ok(res, await sftpService.mkdir(req.params.id, owner(req), req.body));
  })
);

router.post(
  '/sessions/:id/files/rename',
  validate(Joi.object({ from: pathString.required(), to: pathString.required(), overwrite: Joi.boolean().default(false) })),
  asyncHandler(async (req, res) => {
    ok(res, await sftpService.rename(req.params.id, owner(req), req.body));
  })
);

router.delete(
  '/sessions/:id/files',
  validate(Joi.object({ path: pathString.required() }), 'query'),
  asyncHandler(async (req, res) => {
    ok(res, await sftpService.remove(req.params.id, owner(req), { path: req.validQuery.path }));
  })
);

// ── Chunked uploads ───────────────────────────────────────────────────────

router.post(
  '/sessions/:id/files/uploads',
  validate(
    Joi.object({
      path: pathString.required(),
      size: Joi.number().integer().min(0).max(Number.MAX_SAFE_INTEGER).required(),
      overwrite: Joi.boolean().default(false),
    })
  ),
  asyncHandler(async (req, res) => {
    ok(res, await sftpService.createUpload(req.params.id, owner(req), req.body));
  })
);

/**
 * Raw body parser sized to exactly this chunk. Local to the chunk route: the
 * app keeps express's 100kb default everywhere else (see app.js). A body
 * that is larger than the chunk should be, or whose Content-Length lies, is
 * a CHUNK_SIZE_MISMATCH rather than a generic 413/400.
 */
function readChunkBody(req, res, expectedLength) {
  const declared = req.headers['content-length'];
  if (declared !== undefined && Number(declared) !== expectedLength) {
    return Promise.reject(
      new ApiError(400, `Chunk must be exactly ${expectedLength} bytes (Content-Length ${declared})`, { code: 'CHUNK_SIZE_MISMATCH' })
    );
  }
  const parser = express.raw({ type: () => true, limit: Math.max(expectedLength, 1) });
  return new Promise((resolve, reject) => {
    parser(req, res, (err) => {
      if (!err) return resolve();
      if (err.type === 'entity.too.large' || err.type === 'request.size.invalid') {
        return reject(new ApiError(400, `Chunk must be exactly ${expectedLength} bytes`, { code: 'CHUNK_SIZE_MISMATCH' }));
      }
      if (err.type === 'request.aborted') return reject(new ApiError(400, 'Chunk upload was interrupted', { code: 'CHUNK_SIZE_MISMATCH' }));
      return reject(err);
    });
  });
}

router.put(
  '/sessions/:id/files/uploads/:uploadId/chunks/:index',
  asyncHandler(async (req, res) => {
    // Refusals (mode, unknown upload, bad index, too many transfers) happen
    // before the body is read.
    const chunk = await sftpService.beginChunk(req.params.id, owner(req), {
      uploadId: req.params.uploadId,
      index: req.params.index,
    });
    res.on('close', chunk.release);
    try {
      await readChunkBody(req, res, chunk.expectedLength);
      ok(res, await chunk.write(req.body, req.get('x-chunk-sha256')));
    } catch (err) {
      chunk.release();
      throw err;
    }
  })
);

router.get(
  '/sessions/:id/files/uploads/:uploadId',
  asyncHandler(async (req, res) => {
    ok(res, await sftpService.getUpload(req.params.id, owner(req), { uploadId: req.params.uploadId }));
  })
);

router.post(
  '/sessions/:id/files/uploads/:uploadId/complete',
  asyncHandler(async (req, res) => {
    ok(res, await sftpService.completeUpload(req.params.id, owner(req), { uploadId: req.params.uploadId }));
  })
);

router.delete(
  '/sessions/:id/files/uploads/:uploadId',
  asyncHandler(async (req, res) => {
    ok(res, await sftpService.abortUpload(req.params.id, owner(req), { uploadId: req.params.uploadId }));
  })
);

// ── Downloads ─────────────────────────────────────────────────────────────

router.post(
  '/sessions/:id/files/download-ticket',
  validate(Joi.object({ path: pathString.required(), kind: Joi.string().valid('file', 'zip').default('file') })),
  asyncHandler(async (req, res) => {
    ok(res, await sftpService.createDownloadTicket(req.params.id, owner(req), req.body));
  })
);

export default router;
