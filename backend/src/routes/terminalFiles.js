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
// Changes, upload bookkeeping and download tickets (a zip ticket walks the
// folder on the target).
const mutateLimiter = userRateLimiter({ keyPrefix: 'rl:ft-mutate', windowSeconds: 60, max: 120 });
const ticketLimiter = userRateLimiter({ keyPrefix: 'rl:ft-ticket', windowSeconds: 60, max: 60 });
// Drag tickets (purpose "drag": one file, 60 s, one redemption) have their own
// bucket, so drags can never use up the budget of real downloads.
const dragTicketLimiter = userRateLimiter({ keyPrefix: 'rl:ft-drag-ticket', windowSeconds: 60, max: 30 });
const pickTicketLimiter = (req, res, next) => (req.body?.purpose === 'drag' ? dragTicketLimiter : ticketLimiter)(req, res, next);
// Chunk PUTs: generous (1 MiB chunks on a fast link are many per second);
// memory is bounded by the in-flight caps in the service, not by this.
const chunkLimiter = userRateLimiter({ keyPrefix: 'rl:ft-chunk', windowSeconds: 60, max: 3000 });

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

// `{ path, parents? }` or, for folder uploads, `{ paths: [...], parents? }`
// (max 500). parents = mkdir -p: existing folders are not an error.
router.post(
  '/sessions/:id/files/mkdir',
  mutateLimiter,
  validate(
    Joi.object({
      path: pathString,
      paths: Joi.array().items(pathString.required()).min(1).max(sftpService.MAX_MKDIR_PATHS),
      parents: Joi.boolean().default(false),
    }).xor('path', 'paths')
  ),
  asyncHandler(async (req, res) => {
    ok(res, await sftpService.mkdir(req.params.id, owner(req), req.body));
  })
);

router.post(
  '/sessions/:id/files/rename',
  mutateLimiter,
  validate(Joi.object({ from: pathString.required(), to: pathString.required(), overwrite: Joi.boolean().default(false) })),
  asyncHandler(async (req, res) => {
    ok(res, await sftpService.rename(req.params.id, owner(req), req.body));
  })
);

// Move several items into a folder (drag and drop on the Files page).
router.post(
  '/sessions/:id/files/move',
  mutateLimiter,
  validate(
    Joi.object({
      paths: Joi.array().items(pathString.required()).min(1).max(sftpService.MAX_BATCH_ITEMS).required(),
      to: pathString.required(),
      overwrite: Joi.boolean().default(false),
    })
  ),
  asyncHandler(async (req, res) => {
    ok(res, await sftpService.move(req.params.id, owner(req), req.body));
  })
);

// `?path=` (one item, `{ path }`) or a JSON body `{ paths: [...], recursive? }`
// (`{ deleted, failed }`). recursive removes non-empty folders.
const deleteQuery = Joi.object({ path: pathString, recursive: Joi.boolean().default(false) });
const deleteBody = Joi.object({
  paths: Joi.array().items(pathString.required()).min(1).max(sftpService.MAX_BATCH_ITEMS).required(),
  recursive: Joi.boolean().default(false),
});

router.delete(
  '/sessions/:id/files',
  mutateLimiter,
  validate(deleteQuery, 'query'),
  asyncHandler(async (req, res) => {
    if (req.validQuery.path !== undefined) {
      ok(res, await sftpService.remove(req.params.id, owner(req), { path: req.validQuery.path, recursive: req.validQuery.recursive }));
      return;
    }
    const { error, value } = deleteBody.validate(req.body || {}, { abortEarly: false, stripUnknown: true });
    if (error) throw new ApiError(400, error.details.map((d) => d.message).join(', '));
    ok(res, await sftpService.removeMany(req.params.id, owner(req), value));
  })
);

// ── Chunked uploads ───────────────────────────────────────────────────────

router.post(
  '/sessions/:id/files/uploads',
  mutateLimiter,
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
 * The chunk body is streamed straight into the part file by the service
 * (hashing as it goes), never buffered whole: the app keeps express's 100kb
 * JSON default everywhere else (see app.js). A declared Content-Length that
 * isn't the chunk's exact size is refused before a byte is read.
 */
router.put(
  '/sessions/:id/files/uploads/:uploadId/chunks/:index',
  chunkLimiter,
  asyncHandler(async (req, res) => {
    // Refusals (mode, unknown upload, bad index, completing, in-flight caps,
    // a conflicting earlier chunk) happen before the body is read.
    const chunk = await sftpService.beginChunk(req.params.id, owner(req), {
      uploadId: req.params.uploadId,
      index: req.params.index,
      sha256: req.get('x-chunk-sha256'),
    });
    try {
      const declared = req.headers['content-length'];
      if (declared !== undefined && Number(declared) !== chunk.expectedLength) {
        throw new ApiError(400, `Chunk must be exactly ${chunk.expectedLength} bytes (Content-Length ${declared})`, {
          code: 'CHUNK_SIZE_MISMATCH',
        });
      }
      ok(res, await chunk.write(req));
    } finally {
      chunk.release();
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
  mutateLimiter,
  asyncHandler(async (req, res) => {
    ok(res, await sftpService.completeUpload(req.params.id, owner(req), { uploadId: req.params.uploadId }));
  })
);

router.delete(
  '/sessions/:id/files/uploads/:uploadId',
  mutateLimiter,
  asyncHandler(async (req, res) => {
    ok(res, await sftpService.abortUpload(req.params.id, owner(req), { uploadId: req.params.uploadId }));
  })
);

// ── Downloads ─────────────────────────────────────────────────────────────

router.post(
  '/sessions/:id/files/download-ticket',
  pickTicketLimiter,
  validate(
    Joi.object({
      path: pathString,
      // Several selected items of one folder as one zip (2.2.0).
      paths: Joi.array().items(pathString.required()).min(1).max(sftpService.MAX_ZIP_ITEMS),
      kind: Joi.string().valid('file', 'zip').default('file'),
      // "drag": a drag-out-of-the-browser link — one file, 60 s, one use.
      purpose: Joi.string().valid('download', 'drag').default('download'),
    }).xor('path', 'paths') // `paths` needs kind "zip" (checked by the service)
  ),
  asyncHandler(async (req, res) => {
    ok(res, await sftpService.createDownloadTicket(req.params.id, owner(req), req.body));
  })
);

// A 429 from the service says when to come back (chunkedUpload.js honours it).
router.use((err, req, res, next) => {
  if (err?.statusCode === 429 && !res.headersSent) {
    res.set('Retry-After', String(err.details?.retryAfterSeconds ?? 1));
  }
  next(err);
});

export default router;
