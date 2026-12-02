'use strict';
const express = require('express');
const multer = require('multer');
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const { processVideo, UserError } = require('./pipeline');

const PORT = process.env.PORT || 3000;
const DATA = process.env.DATA_DIR || path.join(__dirname, 'data');
const UPLOADS = path.join(DATA, 'uploads');
const JOBS = path.join(DATA, 'jobs');
const MAX_MB = Number(process.env.MAX_UPLOAD_MB || 2048);
const TTL_MS = Number(process.env.JOB_TTL_MIN || 60) * 60000;
const ACCESS_KEY = process.env.ACCESS_KEY || '';
const ALLOWED = ['.mp4', '.mov', '.mkv'];

for (const d of [UPLOADS, JOBS]) { fs.rmSync(d, { recursive: true, force: true }); fs.mkdirSync(d, { recursive: true }); }

const app = express();
const jobs = new Map();
let active = null; // null | 'pending' | jobId  (single-user: one job at a time)

app.disable('x-powered-by');
app.get('/api/config', (req, res) => res.json({ maxUploadMB: MAX_MB, authRequired: !!ACCESS_KEY }));

app.use('/api', (req, res, next) => {
  if (!ACCESS_KEY) return next();
  const k = req.get('x-access-key') || req.query.key || '';
  if (k.length === ACCESS_KEY.length && crypto.timingSafeEqual(Buffer.from(k), Buffer.from(ACCESS_KEY))) return next();
  res.status(401).json({ error: 'Access key required or incorrect.' });
});

const upload = multer({
  storage: multer.diskStorage({
    destination: UPLOADS,
    filename: (req, file, cb) => cb(null, crypto.randomUUID() + path.extname(file.originalname).toLowerCase()),
  }),
  limits: { fileSize: MAX_MB * 1024 * 1024, files: 1 },
  fileFilter: (req, file, cb) => {
    if (ALLOWED.includes(path.extname(file.originalname).toLowerCase())) return cb(null, true);
    cb(new UserError('Unsupported file type. Please upload an MP4, MOV or MKV file.'));
  },
});

function reserve(req, res, next) {
  if (active) return res.status(409).json({ error: 'Another video is still being processed. Please wait for it to finish.' });
  active = 'pending';
  res.on('close', () => { if (active === 'pending') active = null; });
  next();
}

function friendlyError(e) {
  if (e instanceof UserError) return e.message;
  const lines = String(e.message || e).split('\n').map((s) => s.trim()).filter(Boolean);
  return 'Processing failed: ' + (lines[lines.length - 1] || 'unknown error').slice(0, 300);
}

function startJob(file) {
  const id = crypto.randomUUID();
  const dir = path.join(JOBS, id);
  fs.mkdirSync(dir, { recursive: true });
  const base = path.basename(file.originalname, path.extname(file.originalname)).replace(/[^\w\-. ]+/g, '_').slice(0, 80) || 'video';
  const job = {
    id, status: 'analyzing', message: 'Starting…', progress: 0, error: null, stats: null,
    createdAt: Date.now(), finishedAt: null, outputPath: path.join(dir, 'output.mp4'), outputName: `${base}_edited.mp4`,
  };
  jobs.set(id, job);
  active = id;
  (async () => {
    try {
      job.stats = await processVideo(file.path, job.outputPath, dir, {
        stage: (s, m) => { job.status = s; job.message = m; job.progress = 0; },
        progress: (p) => { job.progress = Math.round(p * 10) / 10; },
      });
      job.status = 'done'; job.progress = 100; job.message = 'Finished';
    } catch (e) {
      console.error('[job ' + id + ']', e);
      job.status = 'error'; job.error = friendlyError(e);
      fs.rmSync(job.outputPath, { force: true });
    } finally {
      fs.rm(file.path, { force: true }, () => {});
      job.finishedAt = Date.now();
      active = null;
    }
  })();
  return job;
}

app.post('/api/upload', reserve, upload.single('video'), (req, res) => {
  if (!req.file) return res.status(400).json({ error: 'No video file received (form field must be "video").' });
  res.status(202).json({ id: startJob(req.file).id });
});

const pub = (j) => ({ id: j.id, status: j.status, message: j.message, progress: j.progress, error: j.error, stats: j.stats, fileName: j.outputName });
const getJob = (req, res) => { const j = jobs.get(req.params.id); if (!j) res.status(404).json({ error: 'Job not found or expired.' }); return j; };

app.get('/api/jobs/:id', (req, res) => { const j = getJob(req, res); if (j) res.json(pub(j)); });
app.get('/api/jobs/:id/preview', (req, res) => {
  const j = getJob(req, res); if (!j) return;
  if (j.status !== 'done') return res.status(409).json({ error: 'Not finished yet.' });
  res.type('video/mp4').sendFile(j.outputPath); // supports Range requests for seeking
});
app.get('/api/jobs/:id/download', (req, res) => {
  const j = getJob(req, res); if (!j) return;
  if (j.status !== 'done') return res.status(409).json({ error: 'Not finished yet.' });
  res.download(j.outputPath, j.outputName);
});

app.get('/', (req, res) => res.sendFile(path.join(__dirname, 'index.html')));

// eslint-disable-next-line no-unused-vars
app.use((err, req, res, next) => {
  if (req.file) fs.rm(req.file.path, { force: true }, () => {});
  if (err instanceof UserError) return res.status(400).json({ error: err.message });
  if (err && err.code === 'LIMIT_FILE_SIZE') return res.status(413).json({ error: `File is larger than the ${MAX_MB} MB limit.` });
  console.error(err);
  res.status(500).json({ error: 'Unexpected server error.' });
});

// Delete finished jobs and stray uploads after the TTL
setInterval(() => {
  const now = Date.now();
  for (const [id, j] of jobs) {
    if (id !== active && now - (j.finishedAt || j.createdAt) > TTL_MS) {
      fs.rmSync(path.join(JOBS, id), { recursive: true, force: true });
      jobs.delete(id);
    }
  }
  for (const f of fs.readdirSync(UPLOADS)) {
    const p = path.join(UPLOADS, f);
    try { if (!active && now - fs.statSync(p).mtimeMs > TTL_MS) fs.rmSync(p, { force: true }); } catch {}
  }
}, 5 * 60000).unref();

const server = app.listen(PORT, '0.0.0.0', () => console.log(`Video re-editor running on http://localhost:${PORT}`));
server.requestTimeout = 0;   // allow long uploads on slow mobile connections
server.headersTimeout = 65000;
