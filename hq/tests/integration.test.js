'use strict';
// Integration test for AI Company HQ against a real PostgreSQL database.
// The model provider is a local OpenAI-compatible fixture HTTP server (NOT a real provider):
// it verifies the real HTTP/DB/runtime/tool-loop/artifact code paths, not model quality.
// Requires a reachable PostgreSQL superuser connection to create a fresh test database:
//   HQ_PG_ADMIN_URL (default postgres://postgres@127.0.0.1:55432/postgres)
const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const path = require('node:path');
const { spawn } = require('node:child_process');
const { Client } = require('pg');

const ROOT = path.join(__dirname, '..');
const ADMIN_URL = process.env.HQ_PG_ADMIN_URL || 'postgres://postgres@127.0.0.1:55432/postgres';
const DB_NAME = 'hq_it_' + process.pid;
const OWNER_CODE = 'test-owner-code-' + process.pid;

function parseAdminUrl() {
  const u = new URL(ADMIN_URL);
  return { host: u.hostname, port: Number(u.port || 5432), user: decodeURIComponent(u.username || 'postgres'), password: decodeURIComponent(u.password || '') };
}

function dbUrlFor(name) {
  const c = parseAdminUrl();
  const auth = c.password ? `${encodeURIComponent(c.user)}:${encodeURIComponent(c.password)}` : encodeURIComponent(c.user);
  return `postgres://${auth}@${c.host}:${c.port}/${name}`;
}

async function adminExec(sql) {
  const c = parseAdminUrl();
  const client = new Client({ host: c.host, port: c.port, user: c.user, password: c.password || undefined, database: 'postgres' });
  await client.connect();
  try {
    await client.query(sql);
  } finally {
    await client.end();
  }
}

function readBody(req) {
  return new Promise((resolve) => {
    let s = '';
    req.on('data', (d) => { s += d; });
    req.on('end', () => resolve(s));
  });
}

// ---------- fixture OpenAI-compatible provider ----------
const fixtureState = { plan: null, requests: [] };

function startFixture() {
  return new Promise((resolve) => {
    const server = http.createServer(async (req, res) => {
      const raw = await readBody(req);
      if (req.method !== 'POST' || !/\/chat\/completions$/.test(req.url)) {
        res.writeHead(404, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ error: { message: 'not found' } }));
        return;
      }
      let body = {};
      try { body = JSON.parse(raw); } catch (_) {}
      fixtureState.requests.push(body);
      const tools = Array.isArray(body.tools) ? body.tools : [];
      const toolNames = tools.map((t) => t.function && t.function.name);
      const messages = Array.isArray(body.messages) ? body.messages : [];
      const lastUser = [...messages].reverse().find((m) => m.role === 'user');
      const userText = lastUser ? String(lastUser.content || '') : '';
      let message = { role: 'assistant', content: 'OK' };
      if (!tools.length && /single word: OK/i.test(userText)) {
        message = { role: 'assistant', content: 'OK' };
      } else if (!tools.length && /dependency-ordered task plan/i.test(userText)) {
        message = { role: 'assistant', content: JSON.stringify(fixtureState.plan) };
      } else if (toolNames.includes('create_project')) {
        message = { role: 'assistant', content: 'Acknowledged by the Central Brain from the live company snapshot. No action required.' };
      } else if (toolNames.includes('write_file')) {
        const hasToolResult = messages.some((m) => m.role === 'tool');
        if (!hasToolResult) {
          message = {
            role: 'assistant',
            content: null,
            tool_calls: [{ id: 'call_fx_' + fixtureState.requests.length, type: 'function', function: { name: 'write_file', arguments: JSON.stringify({ path: 'deliverable.md', content: '# Fixture deliverable\nCreated through the real runtime tool loop.\n' }) } }],
          };
        } else {
          message = { role: 'assistant', content: 'Deliverable written to deliverable.md. Task complete.' };
        }
      } else {
        message = { role: 'assistant', content: 'OK' };
      }
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ id: 'fx-' + fixtureState.requests.length, model: body.model || 'fixture-model', choices: [{ index: 0, message, finish_reason: message.tool_calls ? 'tool_calls' : 'stop' }], usage: { prompt_tokens: 10, completion_tokens: 10, total_tokens: 20 } }));
    });
    server.listen(0, '127.0.0.1', () => resolve({ server, port: server.address().port }));
  });
}

let serverProc = null;
let fixture = null;
let baseUrl = null;
let cookie = '';

async function waitFor(url, timeoutMs) {
  const started = Date.now();
  while (Date.now() - started < timeoutMs) {
    try {
      const r = await fetch(url);
      if (r.status < 500) return;
    } catch (_) {}
    await new Promise((r) => setTimeout(r, 250));
  }
  throw new Error('Timed out waiting for ' + url);
}

async function api(method, pathname, body) {
  const r = await fetch(baseUrl + pathname, {
    method,
    headers: { 'content-type': 'application/json', 'x-hq-client': '1', cookie },
    body: body ? JSON.stringify(body) : undefined,
  });
  const setCookie = r.headers.get('set-cookie');
  if (setCookie && /hq_session=/.test(setCookie)) cookie = setCookie.split(';')[0];
  const data = await r.json().catch(() => ({}));
  return { status: r.status, data };
}

test('AI Company HQ integration (real PostgreSQL + fixture provider)', async (t) => {
  // fresh database
  await adminExec(`DROP DATABASE IF EXISTS ${DB_NAME} WITH (FORCE)`);
  await adminExec(`CREATE DATABASE ${DB_NAME}`);
  fixture = await startFixture();
  const dbUrl = dbUrlFor(DB_NAME);

  serverProc = spawn(process.execPath, ['src/server.js'], {
    cwd: ROOT,
    env: {
      ...process.env,
      DATABASE_URL: dbUrl,
      HQ_OWNER_CODE: OWNER_CODE,
      HQ_MASTER_KEY: 'test-master-key-0123456789abcdef',
      HQ_SESSION_SECRET: 'test-session-secret-0123456789',
      HQ_TICK_MS: '250',
      HQ_CONCURRENCY: '2',
      PORT: '3299',
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let serverLog = '';
  serverProc.stdout.on('data', (d) => { serverLog += d; });
  serverProc.stderr.on('data', (d) => { serverLog += d; });
  baseUrl = 'http://127.0.0.1:3299';

  t.after(async () => {
    if (serverProc && !serverProc.killed) serverProc.kill('SIGTERM');
    if (fixture) fixture.server.close();
    await new Promise((r) => setTimeout(r, 400));
    try { await adminExec(`DROP DATABASE IF EXISTS ${DB_NAME} WITH (FORCE)`); } catch (_) {}
  });

  await waitFor(baseUrl + '/healthz', 30000);

  // ---- auth ----
  let r = await api('GET', '/api/auth/status');
  assert.equal(r.data.owner_code_configured, true);
  assert.equal(r.data.db.connected, true);
  r = await api('POST', '/api/auth/login', { code: 'wrong-code' });
  assert.ok(r.status === 401 || r.data.ok === false, 'wrong code must fail');
  r = await api('POST', '/api/auth/login', { code: OWNER_CODE });
  assert.equal(r.data.ok, true);
  assert.ok(cookie.startsWith('hq_session='), 'session cookie set');

  // ---- roster: exactly 68 employees with department allocation ----
  r = await api('GET', '/api/employees');
  const emps = r.data.employees || [];
  assert.equal(emps.length, 68);
  const by = {};
  for (const e of emps) by[e.department] = (by[e.department] || 0) + 1;
  const expected = { Development: 15, Design: 10, 'Video and Presentations': 8, Research: 8, Marketing: 8, 'Sales and Support': 7, 'Quality Assurance': 6, 'Operations and Automation': 5 };
  for (const [dept, count] of Object.entries(expected)) assert.equal(by[dept], count, dept + ' headcount');
  const managers = emps.filter((e) => e.is_manager);
  assert.equal(managers.length, 1);
  assert.equal(new Set(emps.map((e) => e.id)).size, 68);
  assert.equal(new Set(emps.map((e) => e.name)).size, 68);
  const dev = emps.find((e) => e.department === 'Development' && !e.is_manager);
  const mgr = managers[0];

  // ---- four model slots; configure slot 1 with fixture provider ----
  r = await api('GET', '/api/slots');
  assert.equal((r.data.slots || []).length, 4);
  r = await api('PUT', '/api/slots/1', { provider: 'openai_compatible', base_url: `http://127.0.0.1:${fixture.port}/v1`, model: 'fixture-model', enabled: true });
  assert.equal(r.data.ok, true);
  r = await api('POST', '/api/slots/1/key', { api_key: 'fixture-key-12345678' });
  assert.equal(r.data.ok, true);
  assert.ok(!JSON.stringify(r.data).includes('fixture-key-12345678'), 'key never returned to client');
  // untested slot must not be usable
  r = await api('GET', '/api/hq/live');
  assert.equal(r.data.brain_connected, false, 'brain stays disconnected until a real test passes');
  // real connection test (against the fixture)
  r = await api('POST', '/api/slots/1/test', {});
  assert.equal(r.data.ok, true, 'slot 1 connection test passes: ' + JSON.stringify(r.data));
  r = await api('GET', '/api/slots');
  const s1 = r.data.slots.find((s) => s.slot === 1);
  assert.equal(s1.verified, true);
  assert.ok(!JSON.stringify(r.data).includes('fixture-key-12345678'));
  r = await api('GET', '/api/hq/live');
  assert.equal(r.data.brain_connected, true);
  assert.equal((r.data.employees || []).length, 68);
  assert.ok((r.data.employees || []).every((e) => e.slot >= 1 && e.slot <= 4), 'every employee has an assigned slot 1-4');
  // employees are spread across different slots: configure slots 2-4 with distinct models so each employee uses its own slot connection.
  for (const s of [2, 3, 4]) {
    r = await api('PUT', `/api/slots/${s}`, { provider: 'openai_compatible', base_url: `http://127.0.0.1:${fixture.port}/v1`, model: `fixture-model-${s}`, enabled: true });
    assert.equal(r.data.ok, true, `slot ${s} update`);
    r = await api('POST', `/api/slots/${s}/key`, { api_key: `fixture-key-${s}-12345678` });
    assert.equal(r.data.ok, true, `slot ${s} key`);
    r = await api('POST', `/api/slots/${s}/test`, {});
    assert.equal(r.data.ok, true, `slot ${s} connection test passes`);
  }
  r = await api('GET', '/api/slots');
  assert.ok((r.data.slots || []).every((s) => s.verified && s.key_configured), 'all four slots verified with saved keys');
  assert.ok(new Set((r.data.slots || []).map((s) => s.model)).size >= 2, 'slots can hold different models');

  // ---- independent employee task execution + artifact download ----
  r = await api('POST', `/api/employees/${dev.id}/tasks`, { title: 'Write fixture deliverable', instructions: 'Create deliverable.md with the fixture project summary and report completion.', priority: 5 });
  assert.equal(r.data.ok, true);
  const taskId = r.data.task_id;
  assert.ok(taskId, 'task id returned');
  let task = null;
  for (let i = 0; i < 120; i++) {
    r = await api('GET', `/api/tasks/${taskId}`);
    task = r.data.task;
    if (task && ['done', 'failed', 'cancelled'].includes(task.status)) break;
    await new Promise((res2) => setTimeout(res2, 250));
  }
  assert.equal(task && task.status, 'done', `task did not finish: status=${task && task.status} error=${task && task.error} code=${task && task.error_code} attempts=${task && task.attempts} logs=${JSON.stringify((r.data.logs || []).slice(-4))} fixture_requests=${fixtureState.requests.length}`);
  assert.equal((r.data.logs || []).length > 0, true, 'task work log persisted');
  const arts = r.data.artifacts || [];
  assert.ok(arts.length >= 1, 'artifact produced');
  const dl = await fetch(`${baseUrl}/api/artifacts/${arts[0].id}/download`, { headers: { cookie } });
  assert.equal(dl.status, 200);
  const text = await dl.text();
  assert.ok(text.includes('Fixture deliverable'), 'artifact content downloadable');

  // ---- central Brain chat works without being a shared chatbot: real tool loop path ----
  r = await api('POST', '/api/brain/messages', { content: 'Hello Brain, what is the current status?' });
  assert.equal(r.data.ok, true, 'brain replied: ' + JSON.stringify(r.data).slice(0, 300));
  assert.ok(r.data.reply && r.data.reply.role === 'assistant');

  // ---- manager planning + project portfolio ----
  fixtureState.plan = {
    summary: 'Fixture plan with one development deliverable.',
    tasks: [{ title: 'Fixture project deliverable', department: 'Development', assignee_id: dev.id, instructions: 'Create deliverable.md for the project and report completion.', depends_on: [] }],
  };
  r = await api('POST', '/api/projects', { name: 'Fixture Project One', brief: 'Build a fixture project used to verify the manager planning pipeline.', slot_no: 1 });
  assert.equal(r.data.ok, true, 'project created: ' + JSON.stringify(r.data));
  const projId = r.data.project.id;
  let proj = null;
  let planned = false;
  for (let i = 0; i < 120; i++) {
    r = await api('GET', `/api/projects/${projId}`);
    proj = r.data.project;
    if (proj && !['planning'].includes(proj.status)) break;
    await new Promise((res2) => setTimeout(res2, 250));
  }
  assert.ok(proj && proj.status !== 'planning', 'manager model planned the project');
  r = await api('GET', `/api/projects/${projId}`);
  planned = (r.data.tasks || []).length >= 1;
  assert.ok(planned, 'project has tasks');
  assert.equal(fixtureState.requests.some((b) => JSON.stringify(b.messages || []).includes('dependency-ordered task plan')), true, 'manager planning used the configured model');

  // portfolio exposes 63 slots
  r = await api('GET', '/api/projects');
  assert.equal(r.data.total_slots, 63);
  r = await api('POST', '/api/projects', { name: 'Strategy note', brief: 'A short strategy note about the fixture launch.' });
  assert.equal(r.data.ok, true, 'project creation without explicit slot');

  // ---- owner code / secrets never leak into API responses ----
  r = await api('GET', '/api/admin');
  const adminText = JSON.stringify(r.data);
  assert.ok(!adminText.includes(OWNER_CODE), 'owner code not in admin payload');
  assert.ok(!adminText.includes('fixture-key-12345678'), 'provider key not in admin payload');
  r = await api('GET', '/api/audit?limit=50');
  assert.ok(!JSON.stringify(r.data).includes('fixture-key-12345678'), 'provider key not in audit log');
});
