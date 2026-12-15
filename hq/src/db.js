'use strict';
const { Pool } = require('pg');

let pool = null;
let lastError = null;

function buildSslConfig(connectionString) {
  let ssl = undefined;
  try {
    const u = new URL(connectionString);
    const host = u.hostname;
    const sslmode = u.searchParams.get('sslmode');
    const isLocal = host === 'localhost' || host === '127.0.0.1' || host === '::1' || host.endsWith('.local');
    if (sslmode === 'disable' || isLocal) {
      ssl = undefined;
    } else {
      const ca = process.env.SUPABASE_DB_CA_CERT;
      ssl = ca ? { ca: ca.replace(/\\n/g, '\n'), rejectUnauthorized: true } : { rejectUnauthorized: true };
      // node-postgres ignores sslmode when ssl object is supplied; strip it so it can't conflict.
      u.searchParams.delete('sslmode');
      return { ssl, connectionString: u.toString() };
    }
  } catch (_) {
    ssl = undefined;
  }
  return { ssl, connectionString };
}

function getPool() {
  if (pool) return pool;
  const raw = process.env.DATABASE_URL;
  if (!raw) return null;
  const { ssl, connectionString } = buildSslConfig(raw);
  const cfg = {
    connectionString,
    max: Number(process.env.PG_POOL_MAX || 8),
    idleTimeoutMillis: 20000,
    connectionTimeoutMillis: 10000,
  };
  if (ssl) cfg.ssl = ssl;
  pool = new Pool(cfg);
  pool.on('error', (err) => {
    lastError = err.message;
    console.error('[db] idle client error:', err.message);
  });
  return pool;
}

async function query(text, params) {
  const p = getPool();
  if (!p) throw Object.assign(new Error('DATABASE_URL is not configured'), { code: 'NO_DB' });
  try {
    const res = await p.query(text, params);
    lastError = null;
    return res;
  } catch (err) {
    if (!err.code) err.code = 'DB_ERROR';
    lastError = err.message;
    throw err;
  }
}

async function tx(fn) {
  const p = getPool();
  if (!p) throw Object.assign(new Error('DATABASE_URL is not configured'), { code: 'NO_DB' });
  const client = await p.connect();
  try {
    await client.query('BEGIN');
    const out = await fn(client);
    await client.query('COMMIT');
    return out;
  } catch (err) {
    try { await client.query('ROLLBACK'); } catch (_) {}
    throw err;
  } finally {
    client.release();
  }
}

const SCHEMA = `
CREATE TABLE IF NOT EXISTS settings (
  key text PRIMARY KEY,
  value jsonb NOT NULL DEFAULT '{}'::jsonb,
  updated_at timestamptz NOT NULL DEFAULT now()
);
CREATE TABLE IF NOT EXISTS model_slots (
  slot int PRIMARY KEY CHECK (slot BETWEEN 1 AND 4),
  provider text NOT NULL DEFAULT 'openai_compatible',
  label text,
  base_url text NOT NULL DEFAULT '',
  model text,
  enabled boolean NOT NULL DEFAULT true,
  key_encrypted text,
  verified boolean NOT NULL DEFAULT false,
  verified_at timestamptz,
  verified_model text,
  last_test_at timestamptz,
  last_test_ok boolean,
  last_test_message text,
  updated_at timestamptz NOT NULL DEFAULT now()
);
CREATE TABLE IF NOT EXISTS employees (
  id text PRIMARY KEY,
  seq int UNIQUE NOT NULL,
  name text NOT NULL,
  role text NOT NULL,
  department text NOT NULL,
  is_manager boolean NOT NULL DEFAULT false,
  instructions text NOT NULL,
  duties text NOT NULL DEFAULT '',
  tools jsonb NOT NULL DEFAULT '[]'::jsonb,
  slot int NOT NULL DEFAULT 1 CHECK (slot BETWEEN 1 AND 4),
  status text NOT NULL DEFAULT 'idle',
  desk_x real NOT NULL DEFAULT 0,
  desk_z real NOT NULL DEFAULT 0,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE TABLE IF NOT EXISTS employee_memory (
  id bigserial PRIMARY KEY,
  employee_id text NOT NULL REFERENCES employees(id) ON DELETE CASCADE,
  kind text NOT NULL DEFAULT 'note',
  content text NOT NULL,
  task_id bigint,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS employee_memory_emp_idx ON employee_memory(employee_id, id DESC);
CREATE TABLE IF NOT EXISTS company_knowledge (
  id bigserial PRIMARY KEY,
  title text NOT NULL,
  content text NOT NULL,
  source text,
  created_by text NOT NULL DEFAULT 'owner',
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE TABLE IF NOT EXISTS projects (
  id bigserial PRIMARY KEY,
  slot_no int UNIQUE NOT NULL CHECK (slot_no BETWEEN 1 AND 63),
  name text NOT NULL,
  brief text NOT NULL,
  status text NOT NULL DEFAULT 'intake',
  plan_summary text,
  founder_notes text,
  approved_at timestamptz,
  approved_by text,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);
CREATE TABLE IF NOT EXISTS tasks (
  id bigserial PRIMARY KEY,
  project_id bigint REFERENCES projects(id) ON DELETE CASCADE,
  employee_id text REFERENCES employees(id),
  created_by text NOT NULL DEFAULT 'system',
  kind text NOT NULL DEFAULT 'work',
  title text NOT NULL,
  instructions text NOT NULL,
  status text NOT NULL DEFAULT 'queued',
  priority int NOT NULL DEFAULT 5,
  depends_on bigint[] NOT NULL DEFAULT '{}',
  attempts int NOT NULL DEFAULT 0,
  max_attempts int NOT NULL DEFAULT 3,
  result text,
  error text,
  error_code text,
  parent_task_id bigint,
  requestor_task_id bigint,
  started_at timestamptz,
  completed_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS tasks_status_idx ON tasks(status, priority, id);
CREATE INDEX IF NOT EXISTS tasks_project_idx ON tasks(project_id, id);
CREATE INDEX IF NOT EXISTS tasks_employee_idx ON tasks(employee_id, id DESC);
CREATE TABLE IF NOT EXISTS task_logs (
  id bigserial PRIMARY KEY,
  task_id bigint REFERENCES tasks(id) ON DELETE CASCADE,
  employee_id text,
  level text NOT NULL DEFAULT 'info',
  message text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS task_logs_task_idx ON task_logs(task_id, id);
CREATE TABLE IF NOT EXISTS artifacts (
  id bigserial PRIMARY KEY,
  project_id bigint,
  task_id bigint,
  employee_id text,
  filename text NOT NULL,
  mime text NOT NULL DEFAULT 'text/plain',
  size_bytes int NOT NULL DEFAULT 0,
  content text,
  data bytea NOT NULL,
  meta jsonb NOT NULL DEFAULT '{}'::jsonb,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS artifacts_project_idx ON artifacts(project_id, id DESC);
CREATE INDEX IF NOT EXISTS artifacts_employee_idx ON artifacts(employee_id, id DESC);
CREATE TABLE IF NOT EXISTS meetings (
  id bigserial PRIMARY KEY,
  title text NOT NULL,
  project_id bigint,
  room text NOT NULL DEFAULT 'meeting_a',
  starts_at timestamptz NOT NULL,
  ends_at timestamptz NOT NULL,
  created_by text NOT NULL DEFAULT 'owner',
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE TABLE IF NOT EXISTS meeting_attendees (
  meeting_id bigint NOT NULL REFERENCES meetings(id) ON DELETE CASCADE,
  employee_id text NOT NULL REFERENCES employees(id) ON DELETE CASCADE,
  PRIMARY KEY (meeting_id, employee_id)
);
CREATE TABLE IF NOT EXISTS brain_messages (
  id bigserial PRIMARY KEY,
  role text NOT NULL,
  content text NOT NULL,
  meta jsonb NOT NULL DEFAULT '{}'::jsonb,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE TABLE IF NOT EXISTS audit_log (
  id bigserial PRIMARY KEY,
  actor text NOT NULL,
  action text NOT NULL,
  entity text,
  entity_id text,
  detail jsonb NOT NULL DEFAULT '{}'::jsonb,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS audit_log_idx ON audit_log(id DESC);
CREATE TABLE IF NOT EXISTS sessions (
  token_hash text PRIMARY KEY,
  created_at timestamptz NOT NULL DEFAULT now(),
  expires_at timestamptz NOT NULL,
  ip text
);
CREATE TABLE IF NOT EXISTS login_attempts (
  id bigserial PRIMARY KEY,
  ip text,
  ok boolean NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now()
);
`;

async function initSchema() {
  const p = getPool();
  if (!p) return false;
  await p.query(SCHEMA);
  for (let s = 1; s <= 4; s++) {
    const defaults = {
      1: ['openai_compatible', 'https://api.openai.com/v1'],
      2: ['anthropic', 'https://api.anthropic.com/v1'],
      3: ['gemini', 'https://generativelanguage.googleapis.com/v1beta'],
      4: ['openai_compatible', 'https://openrouter.ai/api/v1'],
    }[s];
    await p.query(
      'INSERT INTO model_slots (slot, provider, label, base_url) VALUES ($1,$2,$3,$4) ON CONFLICT (slot) DO NOTHING',
      [s, defaults[0], 'Slot ' + s, defaults[1]]
    );
  }
  return true;
}

async function dbStatus() {
  if (!process.env.DATABASE_URL) return { configured: false, connected: false, error: 'DATABASE_URL is not configured' };
  try {
    const res = await query('SELECT now() AS now');
    return { configured: true, connected: true, now: res.rows[0].now, error: null };
  } catch (err) {
    return { configured: true, connected: false, error: lastError || err.message };
  }
}

module.exports = { getPool, query, tx, initSchema, dbStatus };
