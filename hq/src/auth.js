'use strict';
const crypto = require('crypto');
const { query, tx } = require('./db');

const COOKIE = 'hq_session';
const SESSION_DAYS = 30;

function sha256(s) {
  return crypto.createHash('sha256').update(String(s)).digest();
}

function timingSafeEq(a, b) {
  return crypto.timingSafeEqual(sha256(a), sha256(b));
}

function ownerCodeConfigured() {
  return Boolean(process.env.HQ_OWNER_CODE && process.env.HQ_OWNER_CODE.length >= 4);
}

function parseCookies(req) {
  const out = {};
  const header = req.headers.cookie || '';
  header.split(';').forEach((part) => {
    const idx = part.indexOf('=');
    if (idx < 0) return;
    out[part.slice(0, idx).trim()] = decodeURIComponent(part.slice(idx + 1).trim());
  });
  return out;
}

async function createSession(ip) {
  const token = crypto.randomBytes(32).toString('base64url');
  const hash = crypto.createHash('sha256').update(token).digest('hex');
  const expires = new Date(Date.now() + SESSION_DAYS * 864e5);
  await query('INSERT INTO sessions (token_hash, expires_at, ip) VALUES ($1,$2,$3)', [hash, expires, ip || null]);
  return { token, expires };
}

async function login(req, code) {
  const ip = req.ip || 'unknown';
  if (!ownerCodeConfigured()) {
    return { ok: false, status: 503, error: 'Owner access code is not configured. Set HQ_OWNER_CODE in Settings → Environment variables.' };
  }
  // basic rate limit: max 10 failed attempts from one IP in the last 10 minutes
  const rl = await query("SELECT count(*)::int AS n FROM login_attempts WHERE ip=$1 AND ok=false AND created_at > now() - interval '10 minutes'", [ip]);
  if (rl.rows[0].n >= 10) {
    return { ok: false, status: 429, error: 'Too many failed login attempts. Try again in a few minutes.' };
  }
  const ok = typeof code === 'string' && code.length > 0 && timingSafeEq(code, process.env.HQ_OWNER_CODE);
  await query('INSERT INTO login_attempts (ip, ok) VALUES ($1,$2)', [ip, ok]);
  if (!ok) return { ok: false, status: 401, error: 'Invalid access code.' };
  const { token, expires } = await createSession(ip);
  return { ok: true, token, expires };
}

async function getSession(req) {
  const token = parseCookies(req)[COOKIE];
  if (!token) return null;
  const hash = crypto.createHash('sha256').update(token).digest('hex');
  const res = await query('SELECT token_hash, expires_at FROM sessions WHERE token_hash=$1 AND expires_at > now()', [hash]);
  return res.rows.length ? { tokenHash: hash } : null;
}

async function destroySession(req) {
  const token = parseCookies(req)[COOKIE];
  if (!token) return;
  const hash = crypto.createHash('sha256').update(token).digest('hex');
  await query('DELETE FROM sessions WHERE token_hash=$1', [hash]).catch(() => {});
}

function setSessionCookie(req, res, token, expires) {
  const secure = req.secure || req.headers['x-forwarded-proto'] === 'https';
  res.setHeader('Set-Cookie', `${COOKIE}=${encodeURIComponent(token)}; HttpOnly; Path=/; SameSite=Lax; Expires=${expires.toUTCString()}${secure ? '; Secure' : ''}`);
}

function clearSessionCookie(req, res) {
  const secure = req.secure || req.headers['x-forwarded-proto'] === 'https';
  res.setHeader('Set-Cookie', `${COOKIE}=; HttpOnly; Path=/; SameSite=Lax; Max-Age=0${secure ? '; Secure' : ''}`);
}

async function requireAuth(req, res, next) {
  try {
    const session = await getSession(req);
    if (!session) return res.status(401).json({ error: 'Authentication required.' });
    if (req.method !== 'GET' && req.method !== 'HEAD') {
      // lightweight CSRF guard: custom header required on mutating requests
      if (req.headers['x-hq-client'] !== '1') return res.status(403).json({ error: 'Missing client header.' });
    }
    req.session = session;
    next();
  } catch (err) {
    next(err);
  }
}

async function cleanupExpiredSessions() {
  await query("DELETE FROM sessions WHERE expires_at < now()").catch(() => {});
  await query("DELETE FROM login_attempts WHERE created_at < now() - interval '1 day'").catch(() => {});
}

module.exports = { login, getSession, destroySession, setSessionCookie, clearSessionCookie, requireAuth, ownerCodeConfigured, cleanupExpiredSessions, tx };
