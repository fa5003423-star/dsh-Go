'use strict';
// AI Company HQ runtime: durable task execution, manager planning, QA/review handovers and the central Brain.
const { query, tx } = require('./db');
const providers = require('./providers');
const tools = require('./tools');

const MAX_STEPS = Math.max(4, Number(process.env.HQ_MAX_STEPS || 10));
const CONCURRENCY = Math.max(1, Number(process.env.HQ_CONCURRENCY || 2));
const TICK_MS = Math.max(500, Number(process.env.HQ_TICK_MS || 1500));

let workerTimer = null;
let workerOn = false;
let ticking = false;
let inFlight = 0;
const activeTasks = new Set();
const planningNow = new Set();

// ---------- small helpers ----------
function truncate(s, n) {
  const str = typeof s === 'string' ? s : JSON.stringify(s === undefined ? null : s);
  if (str == null) return '';
  return str.length > n ? str.slice(0, n) + '…' : str;
}

async function audit(actor, action, entity, entityId, detail) {
  try {
    await query('INSERT INTO audit_log (actor, action, entity, entity_id, detail) VALUES ($1,$2,$3,$4,$5::jsonb)', [
      String(actor || 'system'), action, entity || null, entityId != null ? String(entityId) : null, JSON.stringify(detail || {}),
    ]);
  } catch (err) {
    console.error('[audit] failed:', err.message);
  }
}

async function logTask(taskId, employeeId, level, message) {
  try {
    await query('INSERT INTO task_logs (task_id, employee_id, level, message) VALUES ($1,$2,$3,$4)', [taskId, employeeId || null, level || 'info', truncate(message, 4000)]);
  } catch (err) {
    console.error('[logTask] failed:', err.message);
  }
}

async function addMemory(employeeId, kind, content, taskId) {
  try {
    await query('INSERT INTO employee_memory (employee_id, kind, content, task_id) VALUES ($1,$2,$3,$4)', [employeeId, kind, truncate(content, 4000), taskId || null]);
  } catch (err) {
    console.error('[memory] failed:', err.message);
  }
}

async function pickEmployee(department, excludeId) {
  const res = await query(
    `SELECT e.id, e.name, e.role, e.department,
       (SELECT count(*)::int FROM tasks t WHERE t.employee_id=e.id AND t.status IN ('queued','running','waiting')) AS load
     FROM employees e
     WHERE e.department=$1 AND e.is_manager=false AND e.id <> COALESCE($2,'')
     ORDER BY load ASC, e.seq ASC LIMIT 1`,
    [department, excludeId || null]
  );
  return res.rows[0] || null;
}

async function createTask({ projectId, employeeId, createdBy, kind, title, instructions, priority, dependsOn }) {
  const res = await query(
    `INSERT INTO tasks (project_id, employee_id, created_by, kind, title, instructions, priority, depends_on)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8::bigint[]) RETURNING id`,
    [projectId || null, employeeId, createdBy || 'owner', kind || 'work', truncate(title, 200), truncate(instructions, 8000), Number.isInteger(priority) ? priority : 5, Array.isArray(dependsOn) ? dependsOn : []]
  );
  return Number(res.rows[0].id);
}

async function setEmployeeStatus(employeeId) {
  const r = await query("SELECT count(*)::int AS c FROM tasks WHERE employee_id=$1 AND status='running'", [employeeId]);
  await query('UPDATE employees SET status=$2 WHERE id=$1', [employeeId, r.rows[0].c > 0 ? 'working' : 'idle']);
}

// ---------- dependency propagation & project progression ----------
async function propagateTaskState(task) {
  const waiters = await query('SELECT id, employee_id, depends_on FROM tasks WHERE $1 = ANY(depends_on) AND status=$2', [task.id, 'waiting']);
  for (const w of waiters.rows) {
    const deps = await query("SELECT count(*) FILTER (WHERE status='done')::int AS done, count(*) FILTER (WHERE status IN ('failed','cancelled'))::int AS failed, count(*)::int AS total FROM tasks WHERE id = ANY($1::bigint[])", [w.depends_on || []]);
    const d = deps.rows[0];
    if (d.failed > 0) {
      await query("UPDATE tasks SET status='failed', error=$2, error_code='DEPENDENCY_FAILED', completed_at=now(), updated_at=now() WHERE id=$1", [w.id, 'A dependency task failed, so this task could not run.']);
      await logTask(w.id, w.employee_id, 'error', 'Dependency failed; task cancelled.');
    } else if (d.total > 0 && d.done === d.total) {
      await query("UPDATE tasks SET status='queued', updated_at=now() WHERE id=$1 AND status='waiting'", [w.id]);
      await logTask(w.id, w.employee_id, 'info', 'Dependencies completed; task queued.');
    }
  }
}

async function advanceProject(projectId) {
  if (!projectId) return;
  const pRes = await query('SELECT * FROM projects WHERE id=$1', [projectId]);
  const p = pRes.rows[0];
  if (!p || !['intake', 'planning', 'planned', 'in_progress'].includes(p.status)) return;
  const tasks = (await query('SELECT id, employee_id, kind, status, title FROM tasks WHERE project_id=$1 ORDER BY id', [projectId])).rows;
  const work = tasks.filter((t) => t.kind === 'work');
  if (!work.length) return;
  const anyActive = tasks.some((t) => ['queued', 'running', 'waiting'].includes(t.status));
  if (anyActive) {
    if (p.status !== 'in_progress') await query("UPDATE projects SET status='in_progress', updated_at=now() WHERE id=$1", [projectId]);
    return;
  }
  const badWork = work.filter((t) => t.status !== 'done');
  if (badWork.length) {
    if (p.status !== 'blocked') {
      await query("UPDATE projects SET status='blocked', updated_at=now() WHERE id=$1", [projectId]);
      await audit('system', 'project.blocked', 'project', projectId, { failed_tasks: badWork.map((t) => t.id) });
    }
    return;
  }
  const qa = tasks.find((t) => t.kind === 'qa');
  if (!qa) {
    const qaEmp = await pickEmployee('Quality Assurance');
    if (qaEmp) {
      const arts = await tools.listProjectArtifacts(projectId);
      const list = arts.filter((a) => !/\.(mp4|png|jpg|webm|zip)$/i.test(a.filename)).slice(0, 20).map((a) => `- artifact #${a.id}: ${a.filename} (${a.size_bytes} bytes)`).join('\n');
      const qaId = await createTask({
        projectId, employeeId: qaEmp.id, createdBy: 'system', kind: 'qa', priority: 3,
        title: `QA verification for: ${p.name}`,
        instructions: `Run Quality Assurance for project slot ${p.slot_no}: ${p.name}.
All work tasks finished. Deliverables registered in this project:
${list || '(no artifacts found)'}

Steps:
1. Call run_artifact_check on every text artifact listed above (artifact_id). Record measured results verbatim.
2. Check the project brief requirements against the deliverables and list any gaps.
3. Write a complete QA report with write_file at path "qa-report.md" containing: per-artifact measured check results, overall PASS/FAIL verdict for this QA pass, and concrete defects or improvements for the team.
4. Return a short summary stating the verdict and the report artifact path.`,
      });
      await logTask(qaId, qaEmp.id, 'info', `QA task created automatically after all work tasks completed.`);
      await audit('system', 'task.qa_created', 'task', qaId, { project_id: Number(projectId), employee_id: qaEmp.id });
    }
    return;
  }
  if (qa.status !== 'done') {
    if (!['queued', 'running', 'waiting'].includes(qa.status)) {
      await query("UPDATE projects SET status='blocked', updated_at=now() WHERE id=$1 AND status='in_progress'", [projectId]);
    }
    return;
  }
  const review = tasks.find((t) => t.kind === 'review');
  if (!review) {
    const manager = (await query("SELECT id FROM employees WHERE is_manager=true LIMIT 1")).rows[0];
    if (!manager) return;
    const rid = await createTask({
      projectId, employeeId: manager.id, createdBy: 'system', kind: 'review', priority: 2,
      title: `Founder review package: ${p.name}`,
      instructions: `Collect the completed work and QA evidence for project slot ${p.slot_no}: ${p.name} and prepare the founder review package.
1. Read the project artifacts (use read_file with project_artifact) and the QA report.
2. Write "founder-review.md" with write_file: project summary, list of deliverables (artifact ids + filenames + producers), QA verdict with measured evidence, known limitations, risks, and an explicit note that external delivery requires founder approval.
3. Return a concise summary for the founder.
Do not claim external delivery has happened.`,
    });
    await logTask(rid, manager.id, 'info', 'Manager review task created after QA completed.');
    await audit('system', 'task.review_created', 'task', rid, { project_id: Number(projectId) });
    return;
  }
  if (review.status === 'done') {
    await query("UPDATE projects SET status='ready_for_review', updated_at=now() WHERE id=$1 AND status='in_progress'", [projectId]);
    await audit('system', 'project.ready_for_review', 'project', projectId, {});
  } else if (!['queued', 'running', 'waiting'].includes(review.status)) {
    await query("UPDATE projects SET status='blocked', updated_at=now() WHERE id=$1 AND status='in_progress'", [projectId]);
  }
}

// ---------- task execution ----------
async function buildMessages(task, employee, project) {
  const known = (await query('SELECT title, content FROM company_knowledge ORDER BY id DESC LIMIT 8')).rows;
  const mem = (await query('SELECT content FROM employee_memory WHERE employee_id=$1 ORDER BY id DESC LIMIT 8', [employee.id])).rows;
  let deps = [];
  if (Array.isArray(task.depends_on) && task.depends_on.length) {
    deps = (await query('SELECT t.id, t.title, t.employee_id, t.status, t.result FROM tasks t WHERE t.id = ANY($1::bigint[]) AND t.status NOT IN ($2) ORDER BY t.id', [task.depends_on, task.id])).rows;
  }
  let projectFiles = [];
  if (project) projectFiles = (await query('SELECT id, filename, employee_id, size_bytes FROM artifacts WHERE project_id=$1 ORDER BY id DESC LIMIT 15', [project.id])).rows;

  const system = `${employee.instructions}

---
Operating rules (AI Company HQ):
- You are an independent AI employee with your own workspace, memory, task queue and assigned model. You own this task end to end — the Central Brain does not write your deliverables.
- Produce real, complete, verifiable work products. NEVER claim something is done unless you actually created it with a tool.
- Every deliverable must be a complete file written with write_file (or render_video for MP4). No placeholders such as TODO, TBD, "lorem ipsum", or "your text here".
- File paths are relative to your workspace prefix "${employee.id}/" (e.g. "${employee.id}/index.html"). Files you write are stored, versioned and downloadable by the founder.
- If a required tool fails (for example ffmpeg or web search unavailable), report the failure honestly and deliver the best alternative file you can create with the working tools. Never pretend it succeeded.
- If you need another specialist, use request_assistance ONCE with a concrete question; your task waits and resumes automatically with their result.
- When research is required, use web_search and fetch_url and cite ONLY URLs that fetch_url actually returned; list titles and URLs in your deliverable.
- Keep your work self-contained and consistent with the project brief and completed dependency results shown below.
- Finish with a concise summary (max 180 words): files produced with paths, key decisions, sources (if any), and open issues.

Shared company knowledge (latest):
${known.length ? known.map((k) => `- ${k.title}: ${truncate(k.content, 400)}`).join('\n') : '(nothing recorded yet)'}

Your recent memory:
${mem.length ? mem.map((m) => `- ${truncate(m.content, 300)}`).join('\n') : '(no prior memory yet)'}`;

  let user = `TASK #${task.id} — ${task.title}\nEmployee: ${employee.name} (${employee.id}), ${employee.role}, ${employee.department}\n`;
  if (project) user += `Project slot ${project.slot_no} — "${project.name}" (status: ${project.status})\nProject brief:\n${truncate(project.brief, 2200)}\n`;
  user += `\nAssignment (from ${task.created_by}):\n${truncate(task.instructions, 3000)}\n`;
  if (deps.length) {
    user += `\nCompleted dependency results to build on:\n` + deps.map((d) => `- Task #${d.id} "${d.title}" by ${d.employee_id} [${d.status}]: ${truncate(d.result || '(no summary)', 700)}`).join('\n') + '\n';
  }
  if (projectFiles.length) {
    user += `\nFiles already produced in this project (read with read_file + project_artifact):\n` + projectFiles.map((f) => `- artifact #${f.id}: ${f.filename} (${f.size_bytes} bytes, by ${f.employee_id})`).join('\n') + '\n';
  }
  user += `\nWork on this task now using your tools, then give your final summary.`;
  return [{ role: 'system', content: system }, { role: 'user', content: user }];
}

async function failTask(task, employee, code, message, retryable) {
  const msg = truncate(message || 'Unknown failure', 2000);
  const canRetry = Boolean(retryable) && task.attempts < task.max_attempts && code !== 'NO_MODEL';
  if (canRetry) {
    await query("UPDATE tasks SET status='queued', error=$2, error_code=$3, updated_at=now() WHERE id=$1", [task.id, msg, code]);
    await logTask(task.id, employee.id, 'warn', `Attempt ${task.attempts}/${task.max_attempts} failed (${code}): ${msg}. Requeued for retry.`);
    await audit('system', 'task.retry', 'task', task.id, { code, attempt: task.attempts });
  } else {
    await query("UPDATE tasks SET status='failed', error=$2, error_code=$3, completed_at=now(), updated_at=now() WHERE id=$1", [task.id, msg, code]);
    await logTask(task.id, employee.id, 'error', `Task failed (${code}): ${msg}`);
    await audit('system', 'task.failed', 'task', task.id, { code, attempts: task.attempts, employee_id: employee.id, project_id: task.project_id || null });
    await addMemory(employee.id, 'failure', `Task #${task.id} "${task.title}" failed: ${truncate(msg, 300)}`, task.id);
    const t2 = { ...task, status: 'failed' };
    await propagateTaskState(t2);
    await advanceProject(task.project_id);
  }
  await setEmployeeStatus(employee.id);
}

async function runTask(taskId) {
  // activeTasks membership is owned by tick(), which registers the id before scheduling runTask.
  try {
    const claim = await query(
      `UPDATE tasks SET status='running', attempts=attempts+1, started_at=COALESCE(started_at, now()), updated_at=now()
       WHERE id=$1 AND status='queued' RETURNING *`,
      [taskId]
    );
    const task = claim.rows[0];
    if (!task) return;
    const empRes = await query('SELECT * FROM employees WHERE id=$1', [task.employee_id]);
    const employee = empRes.rows[0];
    if (!employee) {
      await query("UPDATE tasks SET status='failed', error='Assignee employee record not found', error_code='NO_EMPLOYEE', completed_at=now(), updated_at=now() WHERE id=$1", [taskId]);
      return;
    }
    await setEmployeeStatus(employee.id);
    let project = null;
    if (task.project_id) project = (await query('SELECT * FROM projects WHERE id=$1', [task.project_id])).rows[0] || null;

    await logTask(taskId, employee.id, 'info', `Claimed by ${employee.name} (${employee.id}) on model slot ${employee.slot} (attempt ${task.attempts}/${task.max_attempts}).`);
    await audit(employee.id, 'task.started', 'task', taskId, { employee_id: employee.id, slot: employee.slot, project_id: task.project_id || null });

    const conn = await providers.getVerifiedConnection(employee.slot);
    if (conn.error) {
      await failTask(task, employee, 'NO_MODEL', `Assigned model unavailable: ${conn.error}`, false);
      return;
    }

    const messages = await buildMessages(task, employee, project);
    const defs = tools.toolDefsFor(employee);
    const ctx = {
      employee, task, project, sources: [],
      log: (msg, level) => { logTask(taskId, employee.id, level || 'info', msg).catch(() => {}); },
    };
    const written = [];
    let finalText = '';
    let lastText = '';
    let suspended = null;
    let step = 0;

    while (step < MAX_STEPS) {
      step++;
      let res;
      try {
        res = await providers.callProvider({ slotRow: conn.slotRow, key: conn.key, messages, tools: defs, maxTokens: 2600 });
      } catch (err) {
        const c = providers.classifyError(err);
        await failTask(task, employee, c.code, err.message || String(err), c.retryable);
        return;
      }
      const toolCalls = (res.toolCalls || []).slice(0, 8);
      messages.push({ role: 'assistant', content: res.text || '', toolCalls });
      if (res.text) lastText = res.text;
      if (!toolCalls.length) { finalText = res.text || lastText; break; }
      for (const tc of toolCalls) {
        let out;
        if (!tools.DEFINITIONS[tc.name] || !(employee.tools || []).includes(tc.name)) {
          out = { ok: false, error: `Tool "${tc.name}" is not enabled for this employee.` };
          await logTask(taskId, employee.id, 'warn', `Model requested unavailable tool ${tc.name}.`);
        } else {
          out = await tools.executeTool(tc.name, tc.args || {}, ctx);
          if (tc.name === 'write_file' && out.ok) written.push(out);
          if (tc.name === 'request_assistance' && out.ok) suspended = out;
        }
        messages.push({ role: 'tool', toolCallId: tc.id, name: tc.name, content: truncate(JSON.stringify(out), 8000) });
      }
      if (suspended) break;
    }

    if (suspended) {
      await logTask(taskId, employee.id, 'info', `Paused waiting for assistance task #${suspended.assist_task_id} (${suspended.assigned_name}).`);
      await addMemory(employee.id, 'handover', `Requested assistance from ${suspended.assigned_name} (${suspended.assigned_to}) for task #${taskId}: ${suspended.assist_task_id}`, taskId);
      await setEmployeeStatus(employee.id);
      return;
    }

    if (!finalText) finalText = lastText || (written.length ? `Produced ${written.length} file(s): ${written.map((w) => w.path).join(', ')}.` : 'Task finished without a text summary.');

    // Ensure every task has at least one real, downloadable output artifact.
    let resultArtifact;
    if (!written.length) {
      resultArtifact = await tools.createArtifact({
        projectId: task.project_id || null, taskId, employeeId: employee.id,
        filename: `${employee.id}/output.md`, content: `# Task #${taskId}: ${task.title}\n\nEmployee: ${employee.name} (${employee.id}) — ${employee.role}\n\n${finalText}\n`,
        meta: { kind: 'final_output' },
      });
    } else {
      const sourcesBlock = ctx.sources.length ? `\n\n## Sources fetched\n` + ctx.sources.map((s) => `- ${s.title} — ${s.url}`).join('\n') : '';
      resultArtifact = await tools.createArtifact({
        projectId: task.project_id || null, taskId, employeeId: employee.id,
        filename: `${employee.id}/result.md`,
        content: `# Task #${taskId}: ${task.title}\n\nEmployee: ${employee.name} (${employee.id})\n\n## Summary\n\n${finalText}\n\n## Files produced\n` + written.map((w) => `- ${w.path} (artifact #${w.artifact_id}, ${w.bytes} bytes)`).join('\n') + sourcesBlock + `\n`,
        meta: { kind: 'task_summary', files: written.map((w) => w.path) },
      });
    }

    await query("UPDATE tasks SET status='done', result=$2, error=NULL, error_code=NULL, completed_at=now(), updated_at=now() WHERE id=$1", [taskId, truncate(finalText, 4000)]);
    await logTask(taskId, employee.id, 'info', `Completed in ${step} model step(s); artifacts: ${written.length ? written.map((w) => w.path).join(', ') : resultArtifact.filename}.`);
    await addMemory(employee.id, 'task', `Task #${taskId} "${task.title}" done: ${truncate(finalText, 500)}`, taskId);
    await audit(employee.id, 'task.completed', 'task', taskId, { artifacts: written.length, project_id: task.project_id || null, model: conn.slotRow.model, slot: employee.slot });
    await setEmployeeStatus(employee.id);
    await propagateTaskState({ ...task, status: 'done' });
    await advanceProject(task.project_id);
  } catch (err) {
    console.error('[runTask] unexpected error:', err);
    try {
      const t = (await query('SELECT * FROM tasks WHERE id=$1', [taskId])).rows[0];
      if (t && t.status === 'running') {
        const emp = (await query('SELECT * FROM employees WHERE id=$1', [t.employee_id])).rows[0];
        if (emp) await failTask(t, emp, 'RUNTIME_ERROR', err.message || String(err), true);
      }
    } catch (e2) { console.error('[runTask] recovery failed:', e2.message); }
  } finally {
    activeTasks.delete(taskId);
  }
}

// ---------- manager planning ----------
function rosterText(rows) {
  return rows.map((e) => `${e.id} | ${e.department} | ${e.role}`).join('\n');
}

function parsePlan(text) {
  if (!text) return null;
  let raw = String(text).trim();
  const fence = raw.match(/```(?:json)?\s*([\s\S]*?)```/i);
  if (fence) raw = fence[1].trim();
  const start = raw.indexOf('{');
  const end = raw.lastIndexOf('}');
  if (start === -1 || end === -1 || end <= start) return null;
  let obj;
  try { obj = JSON.parse(raw.slice(start, end + 1)); } catch (_) { return null; }
  const tasks = Array.isArray(obj.tasks) ? obj.tasks : null;
  if (!tasks || !tasks.length) return null;
  return { summary: typeof obj.summary === 'string' ? obj.summary.slice(0, 1200) : '', tasks: tasks.slice(0, 12) };
}

async function fallbackPlan(project) {
  const briefLower = String(project.brief || '').toLowerCase();
  const has = (words) => words.some((w) => briefLower.includes(w));
  const seq = [
    { department: 'Research', title: 'Research and requirements analysis', task: `Analyse the requirements for "${project.name}". Capture audience needs, comparable products, constraints and measurable acceptance criteria. Where external facts are needed, use web_search + fetch_url and cite real URLs you fetched. Deliver requirements.md.` },
    { department: 'Design', title: 'UX architecture and visual design system', task: `Design the UX flows and visual identity for "${project.name}" based on requirements.md. Deliver a self-contained, responsive design specification and a production-quality SVG asset (design-system.svg) plus design-spec.md.` },
    { department: 'Development', title: 'Implementation of core application', task: `Build the application for "${project.name}" from requirements.md and design-spec.md. Deliver complete, runnable source files (HTML/CSS/JS) with responsive layout, accessible markup and no placeholders. Run run_code_check on what you write.` },
  ];
  if (has(['market', 'brand', 'campaign', 'launch', 'promotion', 'advertis'])) seq.push({ department: 'Marketing', title: 'Marketing launch kit', task: `Create the marketing launch kit for "${project.name}": positioning, messaging pillars, launch channels, and concrete ad/social copy assets plus an SVG ad banner. Deliver marketing-plan.md and ad-banner.svg.` });
  else if (has(['video', 'presentation', 'slides', 'deck', 'pitch'])) seq.push({ department: 'Video and Presentations', title: 'Presentation deck deliverable', task: `Create a presentation deliverable for "${project.name}" (storyboard, slide content, speaker notes) plus a real rendered MP4 or a complete HTML/SVG slide deck if video rendering is unavailable. Report honestly which format was produced.` });
  else if (has(['sale', 'support', 'customer', 'onboarding', 'helpdesk'])) seq.push({ department: 'Sales and Support', title: 'Customer enablement pack', task: `Create the customer enablement pack for "${project.name}": sales narrative, objection handling, onboarding steps and support FAQ with real product details from the deliverables. Deliver customer-pack.md.` });
  else seq.push({ department: 'Operations and Automation', title: 'Operations runbook and release checklist', task: `Create the operations runbook for "${project.name}": setup steps, configuration, monitoring, backup and release checklist with acceptance criteria. Deliver runbook.md.` });

  const out = [];
  const ids = {};
  for (let i = 0; i < seq.length; i++) {
    const emp = await pickEmployee(seq[i].department);
    if (!emp) continue;
    ids[i] = emp.id;
    const depends = i === 0 ? [] : [i - 1];
    out.push({ title: seq[i].title, instructions: seq[i].task, employee_id: emp.id, depends_on: depends });
  }
  return { summary: `Manager coordinator failed to return parseable JSON; a deterministic department pipeline was applied: ${seq.map((s) => s.department).join(' → ')}.`, tasks: out, fallback: true };
}

async function planProject(projectId) {
  if (planningNow.has(projectId)) return;
  planningNow.add(projectId);
  try {
    const pRes = await query('SELECT * FROM projects WHERE id=$1', [projectId]);
    const project = pRes.rows[0];
    if (!project || project.status !== 'planning') return;
    const manager = (await query('SELECT * FROM employees WHERE is_manager=true LIMIT 1')).rows[0];
    const roster = (await query("SELECT id, department, role FROM employees WHERE is_manager=false ORDER BY seq")).rows;
    const conn = await providers.getVerifiedConnection(manager.slot);
    if (conn.error) {
      await query("UPDATE projects SET status='intake', founder_notes=$2, updated_at=now() WHERE id=$1", [projectId, 'Planning paused: ' + conn.error]);
      await audit('EMP-001', 'project.plan_paused', 'project', projectId, { reason: conn.error });
      return;
    }
    const prompt = `FOUNDER PROJECT INSTRUCTION — portfolio slot ${project.slot_no}/63
Project name: ${project.name}
Founder brief:
${truncate(project.brief, 3500)}

Specialist roster (id | department | role). Assign tasks ONLY to these specialist ids (never EMP-001):
${rosterText(roster)}

Break this project into a dependency-ordered task plan for the smallest set of specialist employees that delivers real, complete deliverables. Requirements:
- 3 to 8 tasks. The first task has no dependencies. Use depends_on as zero-based indexes of EARLIER tasks only.
- Each task must produce concrete files (state expected filenames and format in instructions) and be self-contained for the assignee.
- Use the department best suited to each task (e.g. Research for research, Design for UX/assets, Development for code, Video and Presentations for decks/videos, Marketing for campaigns, Quality Assurance only if specialised test authoring is needed — routine QA is scheduled automatically afterwards).
- Include real acceptance criteria and relevant details from the founder brief. Never invent facts about the product; the founder brief is the source of truth.
Return ONLY valid JSON, no prose, no markdown:
{"summary":"one-paragraph plan summary","tasks":[{"title":"...","department":"...","assignee_id":"EMP-0xx","instructions":"detailed instructions including expected output filenames and acceptance criteria","depends_on":[]}]}`;

    let plan = null;
    let usageNote = '';
    try {
      const res = await providers.callProvider({
        slotRow: conn.slotRow, key: conn.key, maxTokens: 3200,
        tools: [],
        messages: [{ role: 'system', content: manager.instructions }, { role: 'user', content: prompt }],
      });
      plan = parsePlan(res.text);
      usageNote = `Manager model ${res.model || conn.slotRow.model} (slot ${manager.slot})`;
    } catch (err) {
      const c = providers.classifyError(err);
      await query("UPDATE projects SET status='intake', founder_notes=$2, updated_at=now() WHERE id=$1", [projectId, `Planning paused (${c.code}): ${truncate(err.message, 500)}`]);
      await audit('EMP-001', 'project.plan_paused', 'project', projectId, { code: c.code });
      return;
    }
    const notes = [];
    if (!plan) {
      plan = await fallbackPlan(project);
      usageNote += ' — response was not valid JSON, deterministic department pipeline used';
      notes.push('The manager model response was not parseable as JSON; a deterministic department pipeline plan was applied. Review the plan tasks.');
    }

    const validIds = new Set(roster.map((r) => r.id));
    const tasks = [];
    for (let i = 0; i < plan.tasks.length; i++) {
      const t = plan.tasks[i];
      let assignee = t.assignee_id && validIds.has(t.assignee_id) ? t.assignee_id : null;
      if (!assignee) {
        const dept = roster.find((r) => r.department === t.department);
        if (dept) {
          const emp = await pickEmployee(t.department);
          assignee = emp ? emp.id : null;
        }
      }
      if (!assignee) continue;
      const depends = Array.isArray(t.depends_on) ? t.depends_on.filter((d) => Number.isInteger(d) && d >= 0 && d < i).map((d) => tasks[d] && tasks[d].tmp).filter(Boolean) : [];
      tasks.push({ tmp: tasks.length + 1, title: String(t.title || `Task ${i + 1}`).slice(0, 200), instructions: String(t.instructions || 'Deliver the required output files.').slice(0, 6000), assignee, depends });
    }
    if (!tasks.length) {
      const fb = await fallbackPlan(project);
      for (let i = 0; i < fb.tasks.length; i++) {
        const t = fb.tasks[i];
        tasks.push({ tmp: i + 1, title: t.title, instructions: t.instructions, assignee: t.employee_id, depends: i === 0 ? [] : [i] });
      }
      notes.push('Model plan contained no valid assignees; deterministic department pipeline plan applied.');
    }

    const created = await tx(async (client) => {
      const ids = {};
      const rows = [];
      for (const t of tasks) {
        const depIds = t.depends.map((d) => ids[d]).filter(Boolean);
        const r = await client.query(
          `INSERT INTO tasks (project_id, employee_id, created_by, kind, title, instructions, priority, depends_on)
           VALUES ($1,$2,'EMP-001','work',$3,$4,5,$5::bigint[]) RETURNING id`,
          [projectId, t.assignee, t.title, t.instructions + `\n\nProject brief for reference:\n${truncate(project.brief, 1500)}`, depIds]
        );
        ids[t.tmp] = Number(r.rows[0].id);
        rows.push({ id: Number(r.rows[0].id), employee_id: t.assignee, title: t.title });
      }
      const summary = `${plan.summary || ''}${plan.summary ? '\n' : ''}Planned by ${usageNote}.`.trim();
      await client.query("UPDATE projects SET status='planned', plan_summary=$2, founder_notes=$3, updated_at=now() WHERE id=$1", [
        projectId, truncate(summary, 2000), notes.length ? notes.join(' ') : null,
      ]);
      return rows;
    });

    // Manager schedules a real kickoff meeting for the assignees — this drives the 3D office on real data.
    try {
      const attendees = [...new Set(created.map((r) => r.employee_id))];
      const room = ['meeting_a', 'meeting_b', 'meeting_c'][Number(projectId) % 3];
      const m = await query(
        `INSERT INTO meetings (title, project_id, room, starts_at, ends_at, created_by)
         VALUES ($1,$2,$3, now() + interval '2 minutes', now() + interval '17 minutes', 'EMP-001') RETURNING id`,
        [`Kickoff: ${truncate(project.name, 120)}`, projectId, room]
      );
      for (const id of attendees) {
        await query('INSERT INTO meeting_attendees (meeting_id, employee_id) VALUES ($1,$2) ON CONFLICT DO NOTHING', [m.rows[0].id, id]);
      }
      await audit('EMP-001', 'meeting.created', 'meeting', m.rows[0].id, { project_id: Number(projectId), room, attendees });
    } catch (meetErr) {
      console.error('[plan] kickoff meeting failed:', meetErr.message);
    }

    await audit('EMP-001', 'project.planned', 'project', projectId, { tasks: created.map((c) => c.id), model: conn.slotRow.model, fallback: Boolean(plan.fallback) });
    await advanceProject(projectId);
  } catch (err) {
    console.error('[planProject] error:', err);
    await query("UPDATE projects SET status='intake', founder_notes=$2, updated_at=now() WHERE id=$1 AND status='planning'", [projectId, 'Planning error: ' + truncate(err.message, 400)]).catch(() => {});
  } finally {
    planningNow.delete(projectId);
  }
}

function kickPlanning(projectId) {
  const id = Number(projectId);
  if (planningNow.has(id)) return;
  planningNow.add(id);
  planningNow.delete(id);
  setImmediate(() => { planProject(id).catch((e) => console.error('[plan] unhandled:', e)); });
}

async function createProject({ name, brief, slotNo, createdBy }) {
  const cleanName = String(name || '').trim().slice(0, 160);
  const cleanBrief = String(brief || '').trim().slice(0, 6000);
  if (!cleanName) throw Object.assign(new Error('Project name is required.'), { status: 400 });
  if (!cleanBrief) throw Object.assign(new Error('Project brief is required.'), { status: 400 });
  let slot = Number(slotNo);
  if (!Number.isInteger(slot) || slot < 1 || slot > 63) {
    const next = await query('SELECT s AS slot FROM generate_series(1,63) s WHERE NOT EXISTS (SELECT 1 FROM projects p WHERE p.slot_no = s) ORDER BY s LIMIT 1');
    slot = next.rows[0] ? Number(next.rows[0].slot) : null;
  }
  if (!slot) throw Object.assign(new Error('All 63 project slots are in use. Delete or free a slot first.'), { status: 409 });
  const exists = await query('SELECT id FROM projects WHERE slot_no=$1', [slot]);
  if (exists.rows[0]) throw Object.assign(new Error(`Project slot ${slot} is already occupied.`), { status: 409 });
  const ins = await query(
    "INSERT INTO projects (slot_no, name, brief, status) VALUES ($1,$2,$3,'planning') RETURNING id, slot_no, name",
    [slot, cleanName, cleanBrief]
  );
  await audit(createdBy || 'owner', 'project.created', 'project', ins.rows[0].id, { slot_no: slot, name: cleanName });
  return ins.rows[0];
}

// ---------- Central Brain ----------
const BRAIN_TOOLS = [
  {
    name: 'create_project',
    description: 'Create a new application project in the 63-slot portfolio. The AI Manager (EMP-001) automatically receives the brief and plans tasks for specialist employees.',
    parameters: {
      type: 'object',
      properties: {
        name: { type: 'string' },
        brief: { type: 'string', description: 'Complete founder specification of what to build' },
        slot_no: { type: 'number', description: 'Optional specific slot 1-63; next free slot is used if omitted' },
      },
      required: ['name', 'brief'],
    },
  },
  {
    name: 'create_task',
    description: 'Hand one concrete task directly to a specific employee or department. Use listing from the roster/snapshot.',
    parameters: {
      type: 'object',
      properties: {
        employee_id: { type: 'string', description: 'Exact employee id like EMP-007' },
        title: { type: 'string' },
        instructions: { type: 'string' },
        project_id: { type: 'number' },
        priority: { type: 'number', description: '1 (highest) to 9 (lowest), default 4' },
      },
      required: ['employee_id', 'title', 'instructions'],
    },
  },
  {
    name: 'add_company_knowledge',
    description: 'Save a shared fact, decision or instruction into shared company knowledge that every employee receives.',
    parameters: { type: 'object', properties: { title: { type: 'string' }, content: { type: 'string' } }, required: ['title', 'content'] },
  },
  {
    name: 'schedule_meeting',
    description: 'Schedule a real meeting; attendees walk to the meeting room in the 3D headquarters while the meeting is active.',
    parameters: {
      type: 'object',
      properties: {
        title: { type: 'string' },
        employee_ids: { type: 'array', items: { type: 'string' } },
        starts_in_minutes: { type: 'number' },
        duration_minutes: { type: 'number' },
        room: { type: 'string', enum: ['meeting_a', 'meeting_b', 'meeting_c', 'manager_office'] },
      },
      required: ['title', 'employee_ids'],
    },
  },
];

async function brainSlot() {
  const r = await query("SELECT value FROM settings WHERE key='brain'");
  const s = r.rows[0] ? Number(r.rows[0].value.slot) : 1;
  return Number.isInteger(s) && s >= 1 && s <= 4 ? s : 1;
}

async function companySnapshot() {
  const [emp, dept, tasks, projects, arts, slots, meetings] = await Promise.all([
    query('SELECT count(*)::int AS total, count(*) FILTER (WHERE is_manager)::int AS managers FROM employees'),
    query('SELECT department, count(*)::int AS c FROM employees GROUP BY department ORDER BY department'),
    query("SELECT count(*) FILTER (WHERE status='queued')::int AS queued, count(*) FILTER (WHERE status='running')::int AS running, count(*) FILTER (WHERE status='waiting')::int AS waiting, count(*) FILTER (WHERE status='done')::int AS done, count(*) FILTER (WHERE status='failed')::int AS failed FROM tasks"),
    query("SELECT count(*)::int AS total, count(*) FILTER (WHERE status='ready_for_review')::int AS ready, count(*) FILTER (WHERE status='approved')::int AS approved, count(*) FILTER (WHERE status='delivered')::int AS delivered, count(*) FILTER (WHERE status IN ('planning','planned','in_progress','blocked'))::int AS active FROM projects"),
    query('SELECT count(*)::int AS c, COALESCE(sum(size_bytes),0)::bigint AS bytes FROM artifacts'),
    providers.listSlots(),
    query("SELECT count(*)::int AS upcoming FROM meetings WHERE ends_at > now()"),
  ]);
  return {
    employees: emp.rows[0],
    departments: Object.fromEntries(dept.rows.map((r) => [r.department, r.c])),
    tasks: tasks.rows[0],
    projects: projects.rows[0],
    artifacts: arts.rows[0],
    upcoming_meetings: meetings.rows[0].upcoming,
    slots: slots.map((s) => ({ slot: s.slot, provider: s.provider, model: s.model, enabled: s.enabled, verified: s.verified, has_key: s.has_key, key_source: s.key_source })),
  };
}

async function executeBrainTool(name, args) {
  if (name === 'create_project') {
    const p = await createProject({ name: args.name, brief: args.brief, slotNo: args.slot_no, createdBy: 'brain' });
    kickPlanning(p.id);
    return { ok: true, project_id: Number(p.id), slot_no: p.slot_no, status: 'planning', note: 'The AI Manager will plan tasks shortly.' };
  }
  if (name === 'create_task') {
    const emp = (await query('SELECT id, name, role, department FROM employees WHERE id=$1', [String(args.employee_id || '')])).rows[0];
    if (!emp) return { ok: false, error: 'Unknown employee_id.' };
    let projectId = args.project_id ? Number(args.project_id) : null;
    if (projectId) {
      const p = (await query('SELECT id FROM projects WHERE id=$1', [projectId])).rows[0];
      if (!p) return { ok: false, error: 'Unknown project_id.' };
    }
    const id = await createTask({
      projectId, employeeId: emp.id, createdBy: 'brain', kind: 'work',
      title: String(args.title || '').slice(0, 200), instructions: String(args.instructions || '').slice(0, 6000),
      priority: Number.isInteger(args.priority) ? Math.max(1, Math.min(9, args.priority)) : 4,
    });
    await audit('brain', 'task.created', 'task', id, { employee_id: emp.id, project_id: projectId });
    return { ok: true, task_id: id, assigned_to: `${emp.name} (${emp.id})`, status: 'queued' };
  }
  if (name === 'add_company_knowledge') {
    const r = await query('INSERT INTO company_knowledge (title, content, source, created_by) VALUES ($1,$2,$3,$4) RETURNING id', [
      String(args.title || 'Untitled').slice(0, 200), String(args.content || '').slice(0, 8000), 'brain', 'brain',
    ]);
    await audit('brain', 'knowledge.added', 'knowledge', r.rows[0].id, { title: args.title });
    return { ok: true, knowledge_id: Number(r.rows[0].id) };
  }
  if (name === 'schedule_meeting') {
    const ids = Array.isArray(args.employee_ids) ? args.employee_ids.filter((x) => /^EMP-\d{3}$/.test(String(x))).slice(0, 20) : [];
    if (!ids.length) return { ok: false, error: 'employee_ids required.' };
    const startMin = Math.max(0, Math.min(1440, Number(args.starts_in_minutes) || 2));
    const dur = Math.max(5, Math.min(240, Number(args.duration_minutes) || 30));
    const room = ['meeting_a', 'meeting_b', 'meeting_c', 'manager_office'].includes(args.room) ? args.room : 'meeting_a';
    const ins = await query(
      `INSERT INTO meetings (title, room, starts_at, ends_at, created_by) VALUES ($1,$2, now() + ($3 || ' minutes')::interval, now() + ($4 || ' minutes')::interval, 'brain') RETURNING id`,
      [String(args.title).slice(0, 200), room, String(startMin), String(startMin + dur)]
    );
    for (const id of ids) await query('INSERT INTO meeting_attendees (meeting_id, employee_id) VALUES ($1,$2) ON CONFLICT DO NOTHING', [ins.rows[0].id, id]);
    await audit('brain', 'meeting.created', 'meeting', ins.rows[0].id, { room, attendees: ids });
    return { ok: true, meeting_id: Number(ins.rows[0].id), room };
  }
  return { ok: false, error: 'Unknown Brain tool.' };
}

async function handleBrainMessage(content) {
  const text = String(content || '').trim().slice(0, 6000);
  if (!text) throw Object.assign(new Error('Message is empty.'), { status: 400 });
  const userIns = await query("INSERT INTO brain_messages (role, content) VALUES ('user',$1) RETURNING id, role, content, meta, created_at", [text]);
  const slot = await brainSlot();
  const conn = await providers.getVerifiedConnection(slot);
  if (conn.error) {
    const msg = `I can't respond to that right now: ${conn.error} Connect and verify a model slot in AI Settings, then send the message again. (Your message is saved.)`;
    const saved = await query("INSERT INTO brain_messages (role, content, meta) VALUES ('assistant',$1,$2::jsonb) RETURNING id, role, content, meta, created_at", [msg, JSON.stringify({ error: conn.error, slot })]);
    await audit('brain', 'chat.rejected', 'model_slot', slot, { reason: conn.error });
    return { ok: false, error: conn.error, reply: { ...saved.rows[0], created_at: saved.rows[0].created_at }, user_message: userIns.rows[0] };
  }
  const history = (await query("SELECT role, content FROM brain_messages WHERE role IN ('user','assistant') ORDER BY id DESC LIMIT 13")).rows.reverse();
  const snap = await companySnapshot();
  const manager = (await query("SELECT id, name FROM employees WHERE is_manager=true LIMIT 1")).rows[0];
  const system = `You are the Central Brain of AI Company HQ — the private AI company of its founder.
Your job: chat with the founder, keep shared company knowledge, receive instructions, hand work to employees and to the AI Manager (${manager ? manager.id + ' ' + manager.name : 'EMP-001'}), and summarise real results. You do NOT perform specialist work yourself and you do not write deliverables — specialists do that with their own models, tools and workspaces.

Current company snapshot (live from PostgreSQL):
${truncate(JSON.stringify(snap), 1800)}

Roster (id | department | role):
${rosterText((await query('SELECT id, department, role FROM employees ORDER BY seq')).rows)}

Rules:
- When the founder asks for an app/website/product to be built, call create_project with their full brief (the Manager plans and assigns the work automatically).
- When the founder asks for a specific one-off task, choose the best specialist id from the roster and call create_task.
- When the founder states a durable fact/policy/preference, call add_company_knowledge.
- Only report statuses that appear in the snapshot; never invent task ids, completions or results.
- Be concise, structured and direct. Mention that export of a project to the outside world requires the founder's approval.`;

  const messages = [{ role: 'system', content: system }, ...history.map((h) => ({ role: h.role, content: truncate(h.content, 4000) }))];
  const actions = [];
  let reply = '';
  for (let step = 1; step <= 6; step++) {
    let res;
    try {
      res = await providers.callProvider({ slotRow: conn.slotRow, key: conn.key, messages, tools: BRAIN_TOOLS, maxTokens: 2200 });
    } catch (err) {
      const c = providers.classifyError(err);
      const msg = `The connected model (slot ${slot}) failed while answering: ${truncate(err.message, 300)}`;
      const saved = await query("INSERT INTO brain_messages (role, content, meta) VALUES ('assistant',$1,$2::jsonb) RETURNING id, role, content, meta, created_at", [msg, JSON.stringify({ error: c.code, slot })]);
      await audit('brain', 'chat.error', 'model_slot', slot, { code: c.code });
      return { ok: false, error: c.code, reply: saved.rows[0], user_message: userIns.rows[0] };
    }
    const toolCalls = (res.toolCalls || []).slice(0, 6);
    messages.push({ role: 'assistant', content: res.text || '', toolCalls });
    if (res.text) reply = res.text;
    if (!toolCalls.length) { reply = res.text || reply; break; }
    for (const tc of toolCalls) {
      const out = await executeBrainTool(tc.name, tc.args || {});
      actions.push({ tool: tc.name, args: tc.args || {}, result: out });
      messages.push({ role: 'tool', toolCallId: tc.id, name: tc.name, content: truncate(JSON.stringify(out), 4000) });
    }
    if (step === 6) reply = reply || 'Actions performed; ask again for a status update.';
  }
  const saved = await query(
    "INSERT INTO brain_messages (role, content, meta) VALUES ('assistant',$1,$2::jsonb) RETURNING id, role, content, meta, created_at",
    [reply || 'Done.', JSON.stringify({ actions, model: conn.slotRow.model, slot })]
  );
  await audit('brain', 'chat.reply', 'brain_message', saved.rows[0].id, { actions: actions.map((a) => a.tool), slot });
  return { ok: true, reply: saved.rows[0], user_message: userIns.rows[0], actions };
}

// ---------- durable worker ----------
async function tick() {
  if (ticking) return;
  ticking = true;
  try {
    while (inFlight < CONCURRENCY) {
      const next = await query(
        `SELECT t.id FROM tasks t JOIN employees e ON e.id=t.employee_id
         WHERE t.status='queued'
           AND NOT EXISTS (SELECT 1 FROM unnest(t.depends_on) d JOIN tasks dt ON dt.id=d WHERE dt.status <> 'done')
         ORDER BY t.priority ASC, t.id ASC LIMIT 1`
      );
      const row = next.rows[0];
      if (!row || activeTasks.has(Number(row.id))) break;
      const id = Number(row.id);
      activeTasks.add(id);
      inFlight++;
      setImmediate(async () => {
        try { await runTask(id); }
        catch (e) { console.error('[worker] task error:', e.message); }
        finally { activeTasks.delete(id); inFlight--; }
      });
    }
    // Recovery: re-kick projects stuck in intake/planning without an active planner.
    const stalled = await query(
      `SELECT id FROM projects
       WHERE (status='intake' AND founder_notes IS NULL AND updated_at < now() - interval '2 minutes')
          OR (status='planning' AND updated_at < now() - interval '4 minutes')
       ORDER BY id LIMIT 1`
    );
    if (stalled.rows[0] && !planningNow.has(Number(stalled.rows[0].id))) {
      const id = Number(stalled.rows[0].id);
      await query("UPDATE projects SET status='planning', updated_at=now() WHERE id=$1 AND status='planning'", [id]);
      kickPlanning(id);
    }
  } catch (err) {
    console.error('[worker] tick error:', err.message);
  } finally {
    ticking = false;
  }
}

function startWorker() {
  if (workerTimer) return;
  workerOn = true;
  workerTimer = setInterval(() => { tick().catch(() => {}); }, TICK_MS);
  if (workerTimer.unref) workerTimer.unref();
}

function stopWorker() {
  if (workerTimer) clearInterval(workerTimer);
  workerTimer = null;
  workerOn = false;
}

function workerState() {
  return { running: workerOn, in_flight: inFlight, concurrency: CONCURRENCY, tick_ms: TICK_MS, planning: planningNow.size };
}

module.exports = {
  audit, logTask, addMemory, createTask, runTask, tick, startWorker, stopWorker, workerState,
  createProject, kickPlanning, planProject, handleBrainMessage, companySnapshot, advanceProject, pickEmployee, brainSlot, truncate,
};
