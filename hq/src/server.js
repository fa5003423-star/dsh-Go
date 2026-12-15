'use strict';
const express = require('express');
const path = require('path');
const fs = require('fs');
const { initSchema, dbStatus } = require('./db');
const { seedEmployees } = require('./seed');
const auth = require('./auth');
const runtime = require('./runtime');
const routes = require('./routes');

const app = express();
app.disable('x-powered-by');
app.set('trust proxy', 1);

app.use((req, res, next) => {
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('X-Frame-Options', 'DENY');
  res.setHeader('Referrer-Policy', 'no-referrer');
  res.setHeader('Permissions-Policy', 'camera=(), microphone=(), geolocation=()');
  res.setHeader(
    'Content-Security-Policy',
    "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data: blob:; media-src 'self' blob:; connect-src 'self'; worker-src 'self' blob:; object-src 'none'; base-uri 'self'; form-action 'self'; frame-ancestors 'none'"
  );
  next();
});

app.use(express.json({ limit: '2mb' }));
app.use(express.urlencoded({ extended: false, limit: '64kb' }));

app.get('/healthz', async (req, res) => {
  const db = await dbStatus();
  res.status(200).json({ ok: true, app: 'AI Company HQ', db_connected: db.connected, db_configured: db.configured });
});

app.use(routes);

const PUBLIC_DIR = path.join(__dirname, '..', 'public');
app.use(
  express.static(PUBLIC_DIR, {
    index: false,
    setHeaders(res, filePath) {
      if (filePath.endsWith('.js') || filePath.endsWith('.css') || filePath.endsWith('.html')) res.setHeader('Cache-Control', 'no-cache');
    },
  })
);

// SPA fallback for any non-API GET
app.use((req, res, next) => {
  if (req.method !== 'GET' && req.method !== 'HEAD') return next();
  if (req.path.startsWith('/api/') || req.path.startsWith('/healthz')) return res.status(404).json({ ok: false, error: 'Not found.' });
  if (!fs.existsSync(path.join(PUBLIC_DIR, 'index.html'))) return res.status(503).type('text/plain').send('AI Company HQ frontend is not built.');
  res.setHeader('Cache-Control', 'no-cache');
  res.sendFile(path.join(PUBLIC_DIR, 'index.html'));
});

// eslint-disable-next-line no-unused-vars
app.use((err, req, res, next) => {
  if (err && err.type === 'entity.too.large') return res.status(413).json({ ok: false, error: 'Request body too large.' });
  if (err && err instanceof SyntaxError) return res.status(400).json({ ok: false, error: 'Invalid JSON body.' });
  console.error('[error]', err && err.stack ? err.stack : err);
  if (!res.headersSent) res.status(500).json({ ok: false, error: 'Internal server error.' });
});

let server = null;

async function boot() {
  const db = await dbStatus();
  if (db.connected) {
    await initSchema();
    const seeded = await seedEmployees();
    console.log(`[boot] database ready; roster ${seeded.total} employees (${seeded.inserted} inserted now)`);
    await runtime.audit('system', 'server.started', 'system', null, { node: process.version, roster: seeded.total }).catch(() => {});
    runtime.startWorker();
    await auth.cleanupExpiredSessions().catch(() => {});
    setInterval(() => auth.cleanupExpiredSessions().catch(() => {}), 3600 * 1000).unref();
  } else {
    console.warn('[boot] DATABASE_URL not configured or unreachable — starting in setup-only mode:', db.error);
  }
  const port = Number(process.env.PORT || 3000);
  server = app.listen(port, '0.0.0.0', () => console.log(`[boot] AI Company HQ listening on 0.0.0.0:${port}`));
}

function shutdown(signal) {
  console.log(`[shutdown] ${signal}`);
  runtime.stopWorker();
  if (server) server.close(() => process.exit(0));
  setTimeout(() => process.exit(0), 4000).unref();
}
process.on('SIGTERM', () => shutdown('SIGTERM'));
process.on('SIGINT', () => shutdown('SIGINT'));

boot().catch((err) => {
  console.error('[boot] fatal:', err);
  process.exit(1);
});
