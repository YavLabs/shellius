/**
 * routes/fileDownload.js
 *
 * GET /api/file-download?t=<ticket> — the browser's native download of a
 * file (resumable with Range) or of a folder as a zip, for the Files panel.
 *
 * Mounted in app.js OUTSIDE every auth chain: a plain navigation can't carry
 * the bearer token, and putting the JWT in a URL would leak it into proxy
 * logs. The ticket is the authentication — 32 random bytes, bound to
 * user + hub session + path + kind, valid 10 minutes and only while that
 * session lives (services/sftpService.js redeemTicket).
 */

import express from 'express';
import rateLimit from 'express-rate-limit';

import asyncHandler from '../utils/asyncHandler.js';
import * as sftpService from '../services/sftpService.js';

const router = express.Router();

// Tickets are unguessable; this only stops a client hammering the endpoint.
// Generous because a download manager resumes with many Range requests.
const limiter = rateLimit({ windowMs: 60 * 1000, max: 300, standardHeaders: true, legacyHeaders: false });

router.get(
  '/',
  limiter,
  asyncHandler(async (req, res) => {
    await sftpService.serveDownload(req, res);
  })
);

export default router;
