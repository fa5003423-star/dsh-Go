'use strict';
const express = require('express');
const fs = require('fs');
const path = require('path');
const { query, dbStatus } = require('./db');
const auth = require('./auth');
const providers = require('./providers');
const runtime = require('./runtime');
const { ROSTER, DEPT_ORDER, DEPT_SLUG } = require('./seed');

const router = express.Router();

// ---------- helpers ----------
function bad(res, status, error) {
  return res.status(status).json({ ok: false, error });
}
function intParam(v, def, min, max) {
  const n = Number(v);
  if (!Number.isFinite(n)) return def;
  return Math.max(min, Math.min(max, Math.floor(n)));
}
function wrap(fn) {
  return (req, res) => Promise.resolve(fn(req, res)).catch((err) => {
    console.error('[api]', req.method, req.path, '-', err.message);
    if (!res.headersSent) res.status(err.status || 500).json({ ok: false, error: err.status ? err.message : 'Internal error: ' + err.message });
  });
}

function encryptionConfigured() {
  return Boolean(process.env.HQ_MASTER_KEY || process.env.HQ_SESSION_SECRET || process.env.DATABASE_URL);
}

function publicEmployee(e) {
  return {
    id: e.id, seq: e.seq, name: e.name, role: e.role, department: e.department,
    department_slug: DEPT_SLUG[e.department] || 'general',
    is_manager: e.is_manager, status: e.status, slot: e.slot,
    tools: e.tools, desk_x: e.desk_x, desk_z: e.desk_z,
  };
}

function meetingWindow() {
  // Meetings that are active, or start within the next 60 seconds (gathering), or started in the last 2 minutes.
  return "m.ends_at > now() - interval '30 seconds' AND m.starts_at < now() + interval '60 seconds'";
}
const ROOMS = ['meeting_a', 'meeting_b', 'meeting_c', 'manager_office', 'founder_office'];

async function liveState() {
  const brainSlot = await runtime.brainSlot();
  const brainConn = await providers.getVerifiedConnection(brainSlot);
  const brain_connected = !brainConn.error;
  const [emps, running, meetings, projects] = await Promise.all([
    query(
      `SELECT e.id, e.name, e.role, e.department, e.is_manager, e.slot, e.status, e.seq
       FROM employees e ORDER BY e.seq`
    ),
    query(
      `SELECT DISTINCT ON (t.employee_id) t.id, t.employee_id, t.title, t.status, t.kind, t.project_id, t.created_at,
              p.employee_id AS assist_target
       FROM tasks t
       LEFT JOIN tasks pt ON pt.id = t.parent_task_id
       LEFT JOIN tasks p ON p.id = pt.id
       WHERE t.status = 'running'
       ORDER BY t.employee_id, t.id DESC`
    ),
    query(
      `SELECT m.id, m.title, m.room, m.project_id, m.starts_at, m.ends_at,
              (m.starts_at <= now()) AS in_session,
              array_agg(a.employee_id) AS attendees
       FROM meetings m JOIN meeting_attendees a ON a.meeting_id = m.id
       WHERE ${meetingWindow()}
       GROUP BY m.id ORDER BY m.starts_at`
    ),
    query("SELECT id, slot_no, name, status FROM projects WHERE status IN ('planning','planned','in_progress','ready_for_review','blocked') ORDER BY updated_at DESC LIMIT 12"),
  ]);
  const tasksByEmp = {};
  for (const t of running.rows) {
    tasksByEmp[t.employee_id] = { id: Number(t.id), title: t.title, status: t.status, kind: t.kind, project_id: t.project_id };
  }
  const meetingByEmp = {};
  for (const m of meetings.rows) {
    const info = { id: Number(m.id), title: m.title, room: m.room, starts_at: m.starts_at, ends_at: m.ends_at, in_session: m.in_session };
    for (const empId of m.attendees || []) {
      if (!meetingByEmp[empId]) meetingByEmp[empId] = info;
    }
  }
  return {
    time: new Date().toISOString(),
    brain_connected,
    brain_slot: brainSlot,
    brain_slot_model: brain_connected ? brainConn.slotRow.model : null,
    employees: emps.rows.map((e) => ({
      ...publicEmployee(e),
      task: tasksByEmp[e.id] || null,
      meeting: meetingByEmp[e.id] || null,
    })),
    meetings: meetings.rows.map((m) => ({ id: Number(m.id), title: m.title, room: m.room, starts_at: m.starts_at, ends_at: m.ends_at, in_session: m.in_session, attendees: m.attendees })),
    active_projects: projects.rows.map((p) => ({ id: Number(p.id), slot_no: p.slot_no, name: p.name, status: p.status })),
  };
}

// ---------- public (no auth) ----------
router.get('/api/auth/status', wrap(async (req, res) => {
  const session = await auth.getSession(req).catch(() => null);
  res.json({
    ok: true,
    authenticated: Boolean(session),
    owner_code_configured: auth.ownerCodeConfigured(),
    db: await dbStatus(),
    encryption_configured: encryptionConfigured(),
  });
}));

router.post('/api/auth/login', wrap(async (req, res) => {
  const code = req.body && typeof req.body.code === 'string' ? req.body.code : '';
  const db = await dbStatus();
  if (!db.connected) return res.status(503).json({ ok: false, error: 'Database is not connected. ' + (db.error || 'Set DATABASE_URL in Settings → Environment variables, or connect Supabase.') });
  const result = await auth.login(req, code);
  runtime.audit('owner', result.ok ? 'auth.login.ok' : 'auth.login.failed', 'session', null, { ip: req.ip }).catch(() => {});
  if (!result.ok) return res.status(result.status || 401).json({ ok: false, error: result.error });
  auth.setSessionCookie(req, res, result.token, result.expires);
  res.json({ ok: true });
}));

router.post('/api/auth/logout', wrap(async (req, res) => {
  await auth.destroySession(req);
  auth.clearSessionCookie(req, res);
  res.json({ ok: true });
}));

// ---------- authenticated API ----------
const api = express.Router();
api.use(auth.requireAuth);
router.use('/api', api);

api.get('/bootstrap', wrap(async (req, res) => {
  const [live, slots, projects] = await Promise.all([
    liveState(),
    providers.listSlots(),
    query(
      `SELECT p.id, p.slot_no, p.name, p.status, p.updated_at,
              count(t.id)::int AS tasks_total,
              count(t.id) FILTER (WHERE t.status='done')::int AS tasks_done,
              count(t.id) FILTER (WHERE t.status='failed')::int AS tasks_failed
       FROM projects p LEFT JOIN tasks t ON t.project_id = p.id
       GROUP BY p.id ORDER BY p.slot_no`
    ),
  ]);
  res.json({
    ok: true,
    brand: 'AI Company HQ',
    server_time: new Date().toISOString(),
    live,
    slots,
    departments: DEPT_ORDER,
    projects: projects.rows,
    brain_slot: await runtime.brainSlot(),
    worker: runtime.workerState(),
    owner_code_configured: auth.ownerCodeConfigured(),
    encryption_configured: encryptionConfigured(),
    db: await dbStatus(),
  });
}));

api.get('/hq/live', wrap(async (req, res) => {
  res.json({ ok: true, ...(await liveState()) });
}));

// ---------- employees ----------
api.get('/employees', wrap(async (req, res) => {
  const dept = typeof req.query.department === 'string' ? req.query.department : '';
  const q = typeof req.query.q === 'string' ? req.query.q.trim().toLowerCase() : '';
  const rows = (
    await query(
      `SELECT e.*, (SELECT count(*)::int FROM tasks t WHERE t.employee_id = e.id AND t.status IN ('queued','running','waiting')) AS active_tasks,
              (SELECT count(*)::int FROM tasks t WHERE t.employee_id = e.id AND t.status = 'done') AS done_tasks
       FROM employees e ORDER BY e.seq`
    )
  ).rows;
  let list = rows.map((e) => ({ ...publicEmployee(e), active_tasks: e.active_tasks, done_tasks: e.done_tasks }));
  if (dept) list = list.filter((e) => e.department === dept || e.department_slug === dept || e.is_manager);
  if (q) list = list.filter((e) => (e.name + ' ' + e.role + ' ' + e.id + ' ' + e.department).toLowerCase().includes(q));
  res.json({ ok: true, total: list.length, roster_total: rows.length, employees: list });
}));

api.get('/employees/:id', wrap(async (req, res) => {
  const id = String(req.params.id).toUpperCase();
  const emp = (await query('SELECT * FROM employees WHERE id=$1', [id])).rows[0];
  if (!emp) return bad(res, 404, 'Employee not found.');
  const [memory, tasks, artifacts, meetings, slots, managerId] = await Promise.all([
    query('SELECT id, kind, content, task_id, created_at FROM employee_memory WHERE employee_id=$1 ORDER BY id DESC LIMIT 40', [id]),
    query(
      `SELECT t.id, t.title, t.status, t.kind, t.project_id, t.created_at, t.completed_at, t.error,
              p.slot_no, p.name AS project_name
       FROM tasks t LEFT JOIN projects p ON p.id = t.project_id
       WHERE t.employee_id=$1 ORDER BY t.id DESC LIMIT 30`,
      [id]
    ),
    query('SELECT id, project_id, task_id, filename, mime, size_bytes, created_at FROM artifacts WHERE employee_id=$1 ORDER BY id DESC LIMIT 30', [id]),
    query(
      `SELECT m.id, m.title, m.room, m.starts_at, m.ends_at FROM meetings m JOIN meeting_attendees a ON a.meeting_id=m.id
       WHERE a.employee_id=$1 AND m.ends_at > now() - interval '1 day' ORDER BY m.starts_at DESC LIMIT 8`,
      [id]
    ),
    providers.listSlots(),
    query('SELECT id, name FROM employees WHERE is_manager=true LIMIT 1'),
  ]);
  const slot = slots.find((s) => s.slot === emp.slot);
  res.json({
    ok: true,
    employee: { ...publicEmployee(emp), instructions: emp.instructions, duties: emp.duties, created_at: emp.created_at },
    slot: slot ? { ...slot, assigned: true } : null,
    memory: memory.rows,
    tasks: tasks.rows,
    artifacts: artifacts.rows,
    meetings: meetings.rows,
    manager: managerId.rows[0] || null,
  });
}));

api.patch('/employees/:id', wrap(async (req, res) => {
  const id = String(req.params.id).toUpperCase();
  const emp = (await query('SELECT * FROM employees WHERE id=$1', [id])).rows[0];
  if (!emp) return bad(res, 404, 'Employee not found.');
  const updates = [];
  const params = [id];
  const b = req.body || {};
  if (b.slot !== undefined) {
    const slot = Number(b.slot);
    if (!Number.isInteger(slot) || slot < 1 || slot > 4) return bad(res, 400, 'slot must be 1-4.');
    const m = await query('SELECT model, provider FROM model_slots WHERE slot=$1', [slot]);
    if (!m.rows[0] || !m.rows[0].model) return bad(res, 400, `Slot ${slot} has no model name configured yet.`);
    params.push(slot);
    updates.push(`slot=$${params.length}`);
  }
  if (b.tools !== undefined) {
    const allowed = ['write_file', 'read_file', 'fetch_url', 'web_search', 'render_video', 'run_artifact_check', 'run_code_check', 'request_assistance', 'create_meeting'];
    if (!Array.isArray(b.tools)) return bad(res, 400, 'tools must be an array.');
    const tools = b.tools.filter((t) => allowed.includes(t));
    params.push(JSON.stringify(tools));
    updates.push(`tools=$${params.length}::jsonb`);
  }
  if (b.instructions !== undefined) {
    const ins = String(b.instructions).trim().slice(0, 8000);
    if (ins.length < 20) return bad(res, 400, 'Instructions are too short.');
    params.push(ins);
    updates.push(`instructions=$${params.length}`);
  }
  if (b.duties !== undefined) {
    params.push(String(b.duties).trim().slice(0, 400));
    updates.push(`duties=$${params.length}`);
  }
  if (!updates.length) return bad(res, 400, 'Nothing to update.');
  const updated = (await query(`UPDATE employees SET ${updates.join(', ')} WHERE id=$1 RETURNING *`, params)).rows[0];
  await runtime.audit('owner', 'employee.updated', 'employee', id, { fields: Object.keys(b).filter((k) => ['slot', 'tools', 'instructions', 'duties'].includes(k)) });
  res.json({ ok: true, employee: publicEmployee(updated) });
}));

api.post('/employees/:id/tasks', wrap(async (req, res) => {
  const id = String(req.params.id).toUpperCase();
  const emp = (await query('SELECT id FROM employees WHERE id=$1', [id])).rows[0];
  if (!emp) return bad(res, 404, 'Employee not found.');
  const title = String((req.body && req.body.title) || '').trim().slice(0, 200);
  const instructions = String((req.body && req.body.instructions) || '').trim().slice(0, 6000);
  if (!title || !instructions) return bad(res, 400, 'Title and instructions are required.');
  let projectId = null;
  if (req.body.project_id) {
    projectId = Number(req.body.project_id);
    const p = await query('SELECT id FROM projects WHERE id=$1', [projectId]);
    if (!p.rows[0]) return bad(res, 404, 'Project not found.');
  }
  const priority = req.body.priority !== undefined ? Math.max(1, Math.min(9, Number(req.body.priority) || 5)) : 5;
  const taskId = await runtime.createTask({ projectId, employeeId: id, createdBy: 'owner', kind: 'work', title, instructions, priority });
  await runtime.audit('owner', 'task.created', 'task', taskId, { employee_id: id, project_id: projectId });
  res.json({ ok: true, task_id: taskId });
}));

api.post('/employees/:id/memory', wrap(async (req, res) => {
  const id = String(req.params.id).toUpperCase();
  const emp = (await query('SELECT id FROM employees WHERE id=$1', [id])).rows[0];
  if (!emp) return bad(res, 404, 'Employee not found.');
  const content = String((req.body && req.body.content) || '').trim().slice(0, 4000);
  if (!content) return bad(res, 400, 'Memory content required.');
  const memId = await runtime.addMemory(id, 'owner', content, null);
  await runtime.audit('owner', 'employee.memory.added', 'employee', id, { memory_id: memId });
  res.json({ ok: true, memory_id: memId });
}));

api.delete('/employees/:id/memory/:mid', wrap(async (req, res) => {
  const id = String(req.params.id).toUpperCase();
  const r = await query('DELETE FROM employee_memory WHERE id=$1 AND employee_id=$2', [Number(req.params.mid), id]);
  if (!r.rowCount) return bad(res, 404, 'Memory not found.');
  await runtime.audit('owner', 'employee.memory.deleted', 'employee', id, { memory_id: Number(req.params.mid) });
  res.json({ ok: true });
}));

// ---------- tasks ----------
api.get('/tasks', wrap(async (req, res) => {
  const limit = intParam(req.query.limit, 50, 1, 200);
  const conds = [];
  const params = [];
  if (req.query.status) { params.push(String(req.query.status)); conds.push(`t.status=$${params.length}`); }
  if (req.query.employee_id) { params.push(String(req.query.employee_id).toUpperCase()); conds.push(`t.employee_id=$${params.length}`); }
  if (req.query.project_id) { params.push(Number(req.query.project_id)); conds.push(`t.project_id=$${params.length}`); }
  params.push(limit);
  const rows = (await query(
    `SELECT t.id, t.project_id, t.employee_id, e.name AS employee_name, e.department, t.created_by, t.kind, t.title,
            t.status, t.priority, t.attempts, t.error, t.error_code, t.created_at, t.started_at, t.completed_at,
            p.slot_no, p.name AS project_name,
            (SELECT count(*)::int FROM artifacts a WHERE a.task_id = t.id) AS artifact_count
     FROM tasks t LEFT JOIN employees e ON e.id = t.employee_id LEFT JOIN projects p ON p.id = t.project_id
     ${conds.length ? 'WHERE ' + conds.join(' AND ') : ''}
     ORDER BY t.id DESC LIMIT $${params.length}`, params)).rows;
  res.json({ ok: true, tasks: rows });
}));

api.post('/tasks', wrap(async (req, res) => {
  const b = req.body || {};
  const empId = String(b.employee_id || '').toUpperCase();
  const emp = (await query('SELECT id FROM employees WHERE id=$1', [empId])).rows[0];
  if (!emp) return bad(res, 400, 'Valid employee_id is required.');
  const title = String(b.title || '').trim().slice(0, 200);
  const instructions = String(b.instructions || '').trim().slice(0, 6000);
  if (!title || !instructions) return bad(res, 400, 'Title and instructions are required.');
  let projectId = null;
  if (b.project_id) {
    projectId = Number(b.project_id);
    const p = await query('SELECT id FROM projects WHERE id=$1', [projectId]);
    if (!p.rows[0]) return bad(res, 404, 'Project not found.');
  }
  const priority = b.priority !== undefined ? Math.max(1, Math.min(9, Number(b.priority) || 5)) : 5;
  const id = await runtime.createTask({ projectId, employeeId: empId, createdBy: 'owner', kind: 'work', title, instructions, priority });
  await runtime.audit('owner', 'task.created', 'task', id, { employee_id: empId, project_id: projectId });
  res.json({ ok: true, task_id: id });
}));

api.get('/tasks/:id', wrap(async (req, res) => {
  const id = Number(req.params.id);
  const task = (await query(
    `SELECT t.*, e.name AS employee_name, e.role AS employee_role, e.department, p.slot_no, p.name AS project_name
     FROM tasks t LEFT JOIN employees e ON e.id=t.employee_id LEFT JOIN projects p ON p.id=t.project_id WHERE t.id=$1`, [id])).rows[0];
  if (!task) return bad(res, 404, 'Task not found.');
  const [logs, artifacts, deps] = await Promise.all([
    query('SELECT id, employee_id, level, message, created_at FROM task_logs WHERE task_id=$1 ORDER BY id LIMIT 400', [id]),
    query('SELECT id, filename, mime, size_bytes, meta, created_at FROM artifacts WHERE task_id=$1 ORDER BY id', [id]),
    task.depends_on && task.depends_on.length
      ? query('SELECT id, title, status, employee_id, result FROM tasks WHERE id = ANY($1::bigint[]) ORDER BY id', [task.depends_on])
      : Promise.resolve({ rows: [] }),
  ]);
  res.json({ ok: true, task: { ...task, depends_on: task.depends_on || [] }, logs: logs.rows, artifacts: artifacts.rows, dependencies: deps.rows });
}));

api.post('/tasks/:id/retry', wrap(async (req, res) => {
  const id = Number(req.params.id);
  const task = (await query('SELECT * FROM tasks WHERE id=$1', [id])).rows[0];
  if (!task) return bad(res, 404, 'Task not found.');
  if (!['failed', 'cancelled'].includes(task.status)) return bad(res, 409, `Only failed or cancelled tasks can be retried (current status: ${task.status}).`);
  if (task.kind === 'qa_review') return bad(res, 409, 'QA review tasks are created automatically when the source task completes.');
  await query("UPDATE tasks SET status='queued', attempts=0, error=NULL, error_code=NULL, result=NULL, completed_at=NULL, updated_at=now() WHERE id=$1", [id]);
  if (task.parent_task_id) await query("UPDATE tasks SET status='waiting', updated_at=now() WHERE id=$1 AND status='failed'", [task.parent_task_id]);
  if (task.project_id) {
    await query("UPDATE projects SET founder_notes=NULL, updated_at=now() WHERE id=$1 AND status='blocked'", [task.project_id]);
    await runtime.advanceProject(task.project_id);
  }
  await runtime.audit('owner', 'task.retried', 'task', id, { previous_error: task.error });
  res.json({ ok: true });
}));

api.post('/tasks/:id/cancel', wrap(async (req, res) => {
  const id = Number(req.params.id);
  const task = (await query('SELECT * FROM tasks WHERE id=$1', [id])).rows[0];
  if (!task) return bad(res, 404, 'Task not found.');
  if (task.status === 'running') return bad(res, 409, 'A running task cannot be cancelled mid-step; retry the task if it fails.');
  if (!['queued', 'waiting', 'failed'].includes(task.status)) return bad(res, 409, `Cannot cancel a task in status ${task.status}.`);
  await query("UPDATE tasks SET status='cancelled', updated_at=now() WHERE id=$1", [id]);
  if (task.project_id) await runtime.advanceProject(task.project_id);
  await runtime.audit('owner', 'task.cancelled', 'task', id, {});
  res.json({ ok: true });
}));

// ---------- projects (63 slots) ----------
api.get('/projects', wrap(async (req, res) => {
  const rows = (await query(
    `SELECT p.id, p.slot_no, p.name, p.status, p.plan_summary, p.approved_at, p.created_at, p.updated_at,
            count(t.id)::int AS tasks_total,
            count(t.id) FILTER (WHERE t.status='done')::int AS tasks_done,
            count(t.id) FILTER (WHERE t.status='failed')::int AS tasks_failed,
            count(t.id) FILTER (WHERE t.status IN ('queued','running','waiting'))::int AS tasks_active,
            (SELECT count(*)::int FROM artifacts a WHERE a.project_id=p.id) AS artifacts_count
     FROM projects p LEFT JOIN tasks t ON t.project_id=p.id
     GROUP BY p.id ORDER BY p.slot_no`)).rows;
  const filled = new Map(rows.map((r) => [r.slot_no, r]));
  const slots = [];
  for (let s = 1; s <= 63; s++) slots.push(filled.get(s) || { slot_no: s, id: null, name: null, status: 'empty' });
  res.json({ ok: true, total_slots: 63, used: rows.length, free: 63 - rows.length, slots, projects: rows });
}));

api.post('/projects', wrap(async (req, res) => {
  const b = req.body || {};
  const p = await runtime.createProject({ name: b.name, brief: b.brief, slotNo: b.slot_no, createdBy: 'owner' });
  runtime.kickPlanning(p.id);
  res.status(201).json({ ok: true, project: { id: Number(p.id), slot_no: p.slot_no, name: p.name, status: 'planning' } });
}));

async function projectDetail(id) {
  const project = (await query('SELECT * FROM projects WHERE id=$1', [id])).rows[0];
  if (!project) return null;
  const [tasks, artifacts, meetings, updates] = await Promise.all([
    query(
      `SELECT t.id, t.employee_id, e.name AS employee_name, e.role AS employee_role, e.department, t.kind, t.title, t.status, t.attempts,
              t.error, t.error_code, t.depends_on, t.result, t.parent_task_id, t.created_at, t.started_at, t.completed_at,
              (SELECT count(*)::int FROM artifacts a WHERE a.task_id=t.id) AS artifact_count,
              (SELECT count(*)::int FROM task_logs l WHERE l.task_id=t.id) AS log_count
       FROM tasks t LEFT JOIN employees e ON e.id=t.employee_id WHERE t.project_id=$1 ORDER BY t.id`, [id]),
    query('SELECT a.id, a.employee_id, e.name AS employee_name, a.task_id, a.filename, a.mime, a.size_bytes, a.created_at FROM artifacts a LEFT JOIN employees e ON e.id=a.employee_id WHERE a.project_id=$1 ORDER BY a.id', [id]),
    query(
      `SELECT m.id, m.title, m.room, m.starts_at, m.ends_at, array_agg(a.employee_id) AS attendees
       FROM meetings m JOIN meeting_attendees a ON a.meeting_id=m.id WHERE m.project_id=$1 GROUP BY m.id ORDER BY m.starts_at DESC LIMIT 10`, [id]),
    query("SELECT id, actor, action, detail, created_at FROM audit_log WHERE entity='project' AND entity_id=$1 ORDER BY id DESC LIMIT 25", [String(id)]),
  ]);
  return { project, tasks: tasks.rows, artifacts: artifacts.rows, meetings: meetings.rows, updates: updates.rows };
}

api.get('/projects/:id', wrap(async (req, res) => {
  const detail = await projectDetail(Number(req.params.id));
  if (!detail) return bad(res, 404, 'Project not found.');
  res.json({ ok: true, ...detail });
}));

api.patch('/projects/:id', wrap(async (req, res) => {
  const id = Number(req.params.id);
  const p = (await query('SELECT * FROM projects WHERE id=$1', [id])).rows[0];
  if (!p) return bad(res, 404, 'Project not found.');
  const b = req.body || {};
  const updates = [];
  const params = [id];
  if (b.name !== undefined) { const n = String(b.name).trim().slice(0, 160); if (!n) return bad(res, 400, 'Name cannot be empty.'); params.push(n); updates.push(`name=$${params.length}`); }
  if (b.brief !== undefined) { const s = String(b.brief).trim().slice(0, 6000); if (!s) return bad(res, 400, 'Brief cannot be empty.'); params.push(s); updates.push(`brief=$${params.length}`); }
  if (b.founder_notes !== undefined) { params.push(String(b.founder_notes).slice(0, 4000)); updates.push(`founder_notes=$${params.length}`); }
  if (!updates.length) return bad(res, 400, 'Nothing to update.');
  await query(`UPDATE projects SET ${updates.join(', ')}, updated_at=now() WHERE id=$1`, params);
  await runtime.audit('owner', 'project.updated', 'project', id, { fields: Object.keys(b) });
  res.json({ ok: true });
}));

api.post('/projects/:id/replan', wrap(async (req, res) => {
  const id = Number(req.params.id);
  const p = (await query('SELECT * FROM projects WHERE id=$1', [id])).rows[0];
  if (!p) return bad(res, 404, 'Project not found.');
  if (['approved', 'delivered'].includes(p.status)) return bad(res, 409, 'An approved or delivered project cannot be replanned. Create a new project slot instead.');
  const active = (await query("SELECT count(*)::int AS n FROM tasks WHERE project_id=$1 AND status IN ('running','waiting')", [id])).rows[0].n;
  if (active > 0) return bad(res, 409, 'Wait for running/waiting tasks to finish before replanning.');
  await query('UPDATE projects SET founder_notes=NULL, plan_summary=NULL, status=$2, updated_at=now() WHERE id=$1', [id, req.body && req.body.brief ? 'planning' : p.status === 'blocked' ? 'planning' : p.status]);
  if (req.body && req.body.brief) await query('UPDATE projects SET brief=$2 WHERE id=$1', [id, String(req.body.brief).trim().slice(0, 6000)]);
  if (req.body && req.body.name) await query('UPDATE projects SET name=$2 WHERE id=$1', [id, String(req.body.name).trim().slice(0, 160)]);
  await runtime.audit('owner', 'project.replanned', 'project', id, {});
  const fresh = (await query('SELECT * FROM projects WHERE id=$1', [id])).rows[0];
  if (['planning', 'intake'].includes(fresh.status)) runtime.kickPlanning(id);
  res.json({ ok: true, status: fresh.status });
}));

api.post('/projects/:id/approve', wrap(async (req, res) => {
  const id = Number(req.params.id);
  const p = (await query('SELECT * FROM projects WHERE id=$1', [id])).rows[0];
  if (!p) return bad(res, 404, 'Project not found.');
  if (p.status !== 'ready_for_review') return bad(res, 409, `Only projects in ready_for_review can be approved (current: ${p.status}).`);
  const note = String((req.body && req.body.note) || '').trim().slice(0, 2000);
  // Build a real delivery manifest listing the approved deliverables.
  const arts = (await query('SELECT id, employee_id, filename, mime, size_bytes, created_at FROM artifacts WHERE project_id=$1 ORDER BY id', [id])).rows;
  const manifest = {
    product: 'AI Company HQ', project: { id, slot_no: p.slot_no, name: p.name }, approved_by: 'owner', approved_at: new Date().toISOString(),
    founder_note: note || null, deliverables: arts.map((a) => ({ artifact_id: Number(a.id), filename: a.filename, mime: a.mime, bytes: a.size_bytes, author: a.employee_id, download_path: `/api/artifacts/${a.id}/download` })),
  };
  const saved = await query(
    `INSERT INTO artifacts (project_id, task_id, employee_id, filename, mime, size_bytes, content, data, meta)
     VALUES ($1,NULL,NULL,'delivery-manifest.json','application/json',$2,$3,$4,$5::jsonb) RETURNING id`,
    [id, Buffer.byteLength(JSON.stringify(manifest, null, 2)), JSON.stringify(manifest, null, 2), Buffer.from(JSON.stringify(manifest, null, 2)), JSON.stringify({ kind: 'delivery_manifest' })]
  );
  await query("UPDATE projects SET status='approved', approved_at=now(), approved_by='owner', founder_notes=$2, updated_at=now() WHERE id=$1", [id, note || null]);
  await runtime.audit('owner', 'project.approved', 'project', id, { note: note || null, manifest_artifact_id: Number(saved.rows[0].id) });
  res.json({ ok: true, manifest_artifact_id: Number(saved.rows[0].id) });
}));

api.post('/projects/:id/deliver', wrap(async (req, res) => {
  const id = Number(req.params.id);
  const p = (await query('SELECT * FROM projects WHERE id=$1', [id])).rows[0];
  if (!p) return bad(res, 404, 'Project not found.');
  if (p.status !== 'approved') return bad(res, 409, `Founder approval is required before delivery (current: ${p.status}).`);
  const note = String((req.body && req.body.note) || '').trim().slice(0, 2000);
  await query("UPDATE projects SET status='delivered', updated_at=now() WHERE id=$1", [id]);
  await query(
    "INSERT INTO audit_log (actor, action, entity, entity_id, detail) VALUES ('owner','project.delivered','project',$1,$2::jsonb)",
    [String(id), JSON.stringify({ note: note || null, external_delivery_platform: 'manual by founder — AI Company HQ does not auto-publish' })]
  );
  res.json({ ok: true, status: 'delivered' });
}));

api.delete('/projects/:id', wrap(async (req, res) => {
  const id = Number(req.params.id);
  const p = (await query('SELECT * FROM projects WHERE id=$1', [id])).rows[0];
  if (!p) return bad(res, 404, 'Project not found.');
  const active = (await query("SELECT count(*)::int AS n FROM tasks WHERE project_id=$1 AND status IN ('running','waiting')", [id])).rows[0].n;
  if (active > 0) return bad(res, 409, 'Wait for running/waiting tasks to finish before deleting the project.');
  await query('DELETE FROM artifacts WHERE project_id=$1', [id]);
  await query('DELETE FROM projects WHERE id=$1', [id]); // tasks cascade
  await runtime.audit('owner', 'project.deleted', 'project', id, { name: p.name, slot_no: p.slot_no });
  res.json({ ok: true });
}));

// ---------- artifacts ----------
api.get('/artifacts', wrap(async (req, res) => {
  const limit = intParam(req.query.limit, 100, 1, 300);
  const conds = [];
  const params = [];
  if (req.query.project_id) { params.push(Number(req.query.project_id)); conds.push(`a.project_id=$${params.length}`); }
  if (req.query.employee_id) { params.push(String(req.query.employee_id).toUpperCase()); conds.push(`a.employee_id=$${params.length}`); }
  if (req.query.q) { params.push('%' + String(req.query.q).replace(/[%_]/g, '') + '%'); conds.push(`a.filename ILIKE $${params.length}`); }
  params.push(limit);
  const rows = (await query(
    `SELECT a.id, a.project_id, a.task_id, a.employee_id, e.name AS employee_name, a.filename, a.mime, a.size_bytes, a.meta, a.created_at,
            p.slot_no, p.name AS project_name
     FROM artifacts a LEFT JOIN employees e ON e.id=a.employee_id LEFT JOIN projects p ON p.id=a.project_id
     ${conds.length ? 'WHERE ' + conds.join(' AND ') : ''} ORDER BY a.id DESC LIMIT $${params.length}`, params)).rows;
  res.json({ ok: true, artifacts: rows });
}));

api.get('/artifacts/:id', wrap(async (req, res) => {
  const id = Number(req.params.id);
  const a = (await query(
    `SELECT a.id, a.project_id, a.task_id, a.employee_id, e.name AS employee_name, a.filename, a.mime, a.size_bytes, a.meta, a.created_at,
            CASE WHEN a.size_bytes <= 300000 THEN a.content ELSE left(a.content, 300000) END AS content,
            (a.size_bytes > 300000) AS truncated
     FROM artifacts a LEFT JOIN employees e ON e.id=a.employee_id WHERE a.id=$1`, [id])).rows[0];
  if (!a) return bad(res, 404, 'Artifact not found.');
  res.json({ ok: true, artifact: a });
}));

api.get('/artifacts/:id/download', wrap(async (req, res) => {
  const id = Number(req.params.id);
  const a = (await query('SELECT filename, mime, data FROM artifacts WHERE id=$1', [id])).rows[0];
  if (!a) return bad(res, 404, 'Artifact not found.');
  const safeName = String(a.filename).replace(/[^\w.\- ]+/g, '_').slice(0, 120) || 'artifact.bin';
  res.setHeader('Content-Type', a.mime || 'application/octet-stream');
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('Content-Disposition', `attachment; filename="${safeName}"; filename*=UTF-8''${encodeURIComponent(safeName)}`);
  res.setHeader('Cache-Control', 'private, no-store');
  res.send(Buffer.isBuffer(a.data) ? a.data : Buffer.from(a.data));
}));

// ---------- model slots ----------
api.get('/slots', wrap(async (req, res) => {
  res.json({ ok: true, slots: await providers.listSlots(), providers: providers.PROVIDERS, brain_slot: await runtime.brainSlot(), encryption_configured: encryptionConfigured() });
}));

api.put('/slots/:slot', wrap(async (req, res) => {
  const slot = Number(req.params.slot);
  if (!Number.isInteger(slot) || slot < 1 || slot > 4) return bad(res, 400, 'Slot must be 1-4.');
  const b = req.body || {};
  const patch = {};
  for (const k of ['provider', 'base_url', 'model', 'enabled']) if (b[k] !== undefined) patch[k] = k === 'enabled' ? Boolean(b[k]) : String(b[k]);
  if (patch.model !== undefined && patch.model.length > 120) return bad(res, 400, 'Model name too long.');
  const r = await providers.updateSlot(slot, patch);
  if (!r.ok) return bad(res, 400, r.error);
  await runtime.audit('owner', 'slot.updated', 'model_slot', slot, { fields: Object.keys(patch) });
  res.json({ ok: true, slot: (await providers.listSlots()).find((s) => s.slot === slot) });
}));

api.post('/slots/:slot/key', wrap(async (req, res) => {
  const slot = Number(req.params.slot);
  if (!Number.isInteger(slot) || slot < 1 || slot > 4) return bad(res, 400, 'Slot must be 1-4.');
  const key = req.body && req.body.api_key;
  const r = await providers.setSlotKey(slot, key === '' ? null : key);
  if (!r.ok) return bad(res, 400, r.error);
  await runtime.audit('owner', r.cleared ? 'slot.key.cleared' : 'slot.key.stored_encrypted', 'model_slot', slot, {});
  res.json({ ok: true, slot: (await providers.listSlots()).find((s) => s.slot === slot) });
}));

api.post('/slots/:slot/test', wrap(async (req, res) => {
  const slot = Number(req.params.slot);
  if (!Number.isInteger(slot) || slot < 1 || slot > 4) return bad(res, 400, 'Slot must be 1-4.');
  const r = await providers.testSlot(slot);
  await runtime.audit('owner', r.ok ? 'slot.test.passed' : 'slot.test.failed', 'model_slot', slot, { latency_ms: r.latency_ms || null, error: r.ok ? null : r.error });
  res.json({ ...r, ok: r.ok, slot: (await providers.listSlots()).find((s) => s.slot === slot) });
}));

api.put('/brain/slot', wrap(async (req, res) => {
  const slot = Number(req.body && req.body.slot);
  if (!Number.isInteger(slot) || slot < 1 || slot > 4) return bad(res, 400, 'slot must be 1-4.');
  await query(
    "INSERT INTO settings (key, value, updated_at) VALUES ('brain', $1::jsonb, now()) ON CONFLICT (key) DO UPDATE SET value=$1::jsonb, updated_at=now()",
    [JSON.stringify({ slot })]
  );
  await runtime.audit('owner', 'brain.slot_changed', 'settings', 'brain', { slot });
  res.json({ ok: true, brain_slot: slot });
}));

// ---------- Brain chat & company knowledge ----------
api.get('/brain', wrap(async (req, res) => {
  const slot = await runtime.brainSlot();
  const conn = await providers.getVerifiedConnection(slot);
  const [messages, knowledge, snap] = await Promise.all([
    query('SELECT id, role, content, meta, created_at FROM brain_messages ORDER BY id DESC LIMIT 80'),
    query('SELECT id, title, content, source, created_by, created_at FROM company_knowledge ORDER BY id DESC LIMIT 50'),
    runtime.companySnapshot(),
  ]);
  res.json({
    ok: true, brain_slot: slot, brain_connected: !conn.error, brain_error: conn.error || null,
    brain_model: !conn.error ? conn.slotRow.model : null, brain_provider: !conn.error ? conn.slotRow.provider : null,
    messages: messages.rows.reverse(), knowledge: knowledge.rows, snapshot: snap,
  });
}));

api.post('/brain/messages', wrap(async (req, res) => {
  const content = String((req.body && req.body.content) || '').trim();
  if (!content) return bad(res, 400, 'Message is empty.');
  const result = await runtime.handleBrainMessage(content);
  res.json(result);
}));

api.post('/knowledge', wrap(async (req, res) => {
  const title = String((req.body && req.body.title) || '').trim().slice(0, 200);
  const content = String((req.body && req.body.content) || '').trim().slice(0, 8000);
  if (!title || !content) return bad(res, 400, 'Title and content are required.');
  const r = await query('INSERT INTO company_knowledge (title, content, source, created_by) VALUES ($1,$2,$3,$4) RETURNING id, title, content, source, created_by, created_at', [title, content, 'owner', 'owner']);
  await runtime.audit('owner', 'knowledge.added', 'knowledge', r.rows[0].id, { title });
  res.json({ ok: true, entry: r.rows[0] });
}));

api.delete('/knowledge/:id', wrap(async (req, res) => {
  const r = await query('DELETE FROM company_knowledge WHERE id=$1 RETURNING id, title', [Number(req.params.id)]);
  if (!r.rowCount) return bad(res, 404, 'Knowledge entry not found.');
  await runtime.audit('owner', 'knowledge.deleted', 'knowledge', r.rows[0].id, { title: r.rows[0].title });
  res.json({ ok: true });
}));

// ---------- meetings ----------
api.get('/meetings', wrap(async (req, res) => {
  const rows = (await query(
    `SELECT m.id, m.title, m.room, m.project_id, m.starts_at, m.ends_at, m.created_by, (m.starts_at <= now() AND m.ends_at > now()) AS active,
            COALESCE(array_agg(a.employee_id) FILTER (WHERE a.employee_id IS NOT NULL), '{}') AS attendees
     FROM meetings m LEFT JOIN meeting_attendees a ON a.meeting_id=m.id
     WHERE m.ends_at > now() - interval '6 hours' GROUP BY m.id ORDER BY m.starts_at`)).rows;
  res.json({ ok: true, meetings: rows });
}));

api.post('/meetings', wrap(async (req, res) => {
  const b = req.body || {};
  const title = String(b.title || '').trim().slice(0, 200);
  if (!title) return bad(res, 400, 'Meeting title is required.');
  const ids = Array.isArray(b.employee_ids) ? [...new Set(b.employee_ids.map((x) => String(x).toUpperCase()))] : [];
  if (!ids.length || ids.length > 40) return bad(res, 400, 'Choose between 1 and 40 employees.');
  const found = await query('SELECT id FROM employees WHERE id = ANY($1::text[])', [ids]);
  if (found.rows.length !== ids.length) return bad(res, 400, 'One or more employee IDs are unknown.');
  const startMin = Math.max(0, Math.min(1440, Number(b.starts_in_minutes !== undefined ? b.starts_in_minutes : 0) || 0));
  const dur = Math.max(5, Math.min(480, Number(b.duration_minutes) || 30));
  const room = ROOMS.includes(b.room) ? b.room : 'meeting_a';
  let projectId = null;
  if (b.project_id) {
    projectId = Number(b.project_id);
    if (!(await query('SELECT 1 FROM projects WHERE id=$1', [projectId])).rows[0]) return bad(res, 404, 'Project not found.');
  }
  const ins = await query(
    `INSERT INTO meetings (title, project_id, room, starts_at, ends_at, created_by)
     VALUES ($1,$2,$3, now() + ($4 || ' minutes')::interval, now() + ($5 || ' minutes')::interval, 'owner') RETURNING id, title, room, starts_at, ends_at`,
    [title, projectId, room, String(startMin), String(startMin + dur)]
  );
  for (const id of ids) await query('INSERT INTO meeting_attendees (meeting_id, employee_id) VALUES ($1,$2) ON CONFLICT DO NOTHING', [ins.rows[0].id, id]);
  await runtime.audit('owner', 'meeting.created', 'meeting', ins.rows[0].id, { room, attendees: ids, starts_in_minutes: startMin });
  res.status(201).json({ ok: true, meeting: { ...ins.rows[0], attendees: ids } });
}));

api.delete('/meetings/:id', wrap(async (req, res) => {
  const id = Number(req.params.id);
  const m = (await query('SELECT * FROM meetings WHERE id=$1', [id])).rows[0];
  if (!m) return bad(res, 404, 'Meeting not found.');
  if (m.ends_at <= new Date()) return bad(res, 409, 'A past meeting cannot be cancelled.');
  await query('DELETE FROM meetings WHERE id=$1', [id]);
  await runtime.audit('owner', 'meeting.cancelled', 'meeting', id, { title: m.title });
  res.json({ ok: true });
}));

// ---------- audit / activity ----------
api.get('/audit', wrap(async (req, res) => {
  const limit = intParam(req.query.limit, 200, 1, 500);
  const conds = [];
  const params = [];
  if (req.query.actor) { params.push(String(req.query.actor)); conds.push(`actor=$${params.length}`); }
  if (req.query.action) { params.push(String(req.query.action) + '%'); conds.push(`action LIKE $${params.length}`); }
  params.push(limit);
  const rows = (await query(`SELECT id, actor, action, entity, entity_id, detail, created_at FROM audit_log ${conds.length ? 'WHERE ' + conds.join(' AND ') : ''} ORDER BY id DESC LIMIT $${params.length}`, params)).rows;
  res.json({ ok: true, entries: rows });
}));

api.get('/activity', wrap(async (req, res) => {
  const limit = intParam(req.query.limit, 120, 1, 300);
  const rows = (await query(
    `SELECT l.id, l.task_id, l.employee_id, e.name AS employee_name, l.level, l.message, l.created_at,
            t.title AS task_title, t.project_id, p.slot_no, p.name AS project_name
     FROM task_logs l LEFT JOIN employees e ON e.id=l.employee_id LEFT JOIN tasks t ON t.id=l.task_id LEFT JOIN projects p ON p.id=t.project_id
     ORDER BY l.id DESC LIMIT $1`, [limit])).rows;
  res.json({ ok: true, entries: rows });
}));

// ---------- admin ----------
api.get('/admin', wrap(async (req, res) => {
  const [counts, settingsRows] = await Promise.all([
    query(`SELECT (SELECT count(*)::int FROM employees) AS employees, (SELECT count(*)::int FROM tasks) AS tasks,
                  (SELECT count(*)::int FROM projects) AS projects, (SELECT count(*)::int FROM artifacts) AS artifacts,
                  (SELECT count(*)::int FROM employee_memory) AS employee_memory, (SELECT count(*)::int FROM company_knowledge) AS company_knowledge,
                  (SELECT count(*)::int FROM audit_log) AS audit_entries, (SELECT count(*)::int FROM sessions WHERE expires_at > now()) AS active_sessions,
                  (SELECT count(*)::int FROM brain_messages) AS brain_messages, (SELECT COALESCE(sum(size_bytes),0)::bigint FROM artifacts) AS artifact_bytes`),
    query("SELECT key, value, updated_at FROM settings"),
  ]);
  res.json({
    ok: true,
    counts: counts.rows[0],
    settings: settingsRows.rows,
    owner_code_configured: auth.ownerCodeConfigured(),
    encryption_configured: encryptionConfigured(),
    db: await dbStatus(),
    worker: runtime.workerState(),
    node: process.version,
    uptime_seconds: Math.round(process.uptime()),
    slots: (await providers.listSlots()).map((s) => ({ slot: s.slot, provider: s.provider, model: s.model, enabled: s.enabled, verified: s.verified, key_configured: s.key_configured, key_source: s.key_source })),
  });
}));

api.post('/admin/sessions/revoke', wrap(async (req, res) => {
  const r = await query('DELETE FROM sessions');
  await runtime.audit('owner', 'sessions.revoked', 'session', null, { count: r.rowCount });
  auth.clearSessionCookie(req, res);
  res.json({ ok: true, revoked: r.rowCount });
}));

module.exports = router;
