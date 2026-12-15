// AI Company HQ — owner console SPA (white, mobile-first).
// No frameworks, no inline scripts (CSP-safe), talks only to the authenticated /api backend.

const app = document.getElementById('app');
const modalRoot = document.getElementById('modal-root');
const toastRoot = document.getElementById('toast-root');

const state = { status: null, boot: null, route: null, timers: [], hq: null, loginShown: false };

// ---------- utilities ----------
const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const $ = (sel, root) => (root || document).querySelector(sel);
const $$ = (sel, root) => Array.from((root || document).querySelectorAll(sel));

class ApiError extends Error {
  constructor(message, status, data) { super(message); this.status = status; this.data = data; }
}

async function api(path, { method = 'GET', body } = {}) {
  const headers = { 'x-hq-client': '1' };
  if (body !== undefined) headers['content-type'] = 'application/json';
  const res = await fetch(path, {
    method, headers, credentials: 'same-origin',
    body: body !== undefined ? JSON.stringify(body) : undefined,
  });
  let data = {};
  try { data = await res.json(); } catch (_) { data = {}; }
  if (res.status === 401) {
    if (state.status) state.status.authenticated = false;
    showLogin();
    throw new ApiError(data.error || 'Authentication required.', 401, data);
  }
  if (!res.ok || data.ok === false) throw new ApiError(data.error || `Request failed (${res.status})`, res.status, data);
  return data;
}

function toast(msg, bad) {
  const el = document.createElement('div');
  el.className = 'toast' + (bad ? ' bad' : '');
  el.textContent = msg;
  toastRoot.appendChild(el);
  setTimeout(() => { el.classList.add('out'); setTimeout(() => el.remove(), 350); }, bad ? 5200 : 3200);
}

function fmtDate(iso) {
  if (!iso) return '';
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return String(iso);
  return d.toLocaleString([], { month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit' });
}
function fmtTime(iso) {
  if (!iso) return '';
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return String(iso);
  return d.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
}
function timeAgo(iso) {
  if (!iso) return '';
  const t = new Date(iso).getTime();
  if (Number.isNaN(t)) return '';
  const s = Math.max(0, Math.round((Date.now() - t) / 1000));
  if (s < 60) return s + 's ago';
  if (s < 3600) return Math.round(s / 60) + 'm ago';
  if (s < 86400) return Math.round(s / 3600) + 'h ago';
  return Math.round(s / 86400) + 'd ago';
}
function bytes(n) {
  n = Number(n) || 0;
  if (n < 1024) return n + ' B';
  if (n < 1048576) return (n / 1024).toFixed(1) + ' KB';
  return (n / 1048576).toFixed(2) + ' MB';
}
function initials(name) {
  const p = String(name || '?').trim().split(/\s+/);
  return ((p[0] || '?')[0] + (p.length > 1 ? p[p.length - 1][0] : '')).toUpperCase();
}

const TONE = {
  queued: '', running: 'info', waiting: 'warn', done: 'ok', failed: 'bad', cancelled: 'bad',
  intake: 'info', planning: 'info', planned: '', in_progress: 'info', ready_for_review: 'warn',
  approved: 'ok', delivered: 'ok', blocked: 'bad', idle: '', working: 'info', meeting: 'warn',
  assisting: 'warn', draft: '',
};
function badge(text, tone) {
  return `<span class="badge ${tone === undefined ? (TONE[text] || '') : tone}">${esc(String(text).replace(/_/g, ' '))}</span>`;
}
function pill(text, tone) {
  return `<span class="pill ${tone || ''}"><span class="dot"></span>${esc(text)}</span>`;
}
const ROOM_LABELS = { meeting_a: 'Meeting Room A', meeting_b: 'Meeting Room B', meeting_c: 'Meeting Room C', manager_office: "Manager's Office", founder_office: "Founder's Office" };
const roomLabel = (r) => ROOM_LABELS[r] || r;

const ALL_TOOLS = ['write_file', 'read_file', 'fetch_url', 'web_search', 'render_video', 'run_artifact_check', 'run_code_check', 'request_assistance', 'create_meeting'];

function clearTimers() { for (const t of state.timers) clearInterval(t); state.timers = []; }
function every(ms, fn) { state.timers.push(setInterval(() => { fn().catch(() => {}); }, ms)); }

// ---------- modal ----------
function openModal(title, bodyHtml, wide) {
  modalRoot.innerHTML = `
    <div class="modal-backdrop" id="mBack">
      <div class="modal" role="dialog" aria-modal="true" ${wide ? 'style="max-width:860px"' : ''}>
        <div class="modal-head"><h3>${esc(title)}</h3><button class="btn sm" id="mClose" aria-label="Close">✕</button></div>
        <div class="modal-body" id="mBody">${bodyHtml}</div>
      </div>
    </div>`;
  const close = () => { modalRoot.innerHTML = ''; };
  $('#mClose').onclick = close;
  $('#mBack').addEventListener('click', (ev) => { if (ev.target.id === 'mBack') close(); });
  return close;
}
function closeModal() { modalRoot.innerHTML = ''; }

// ---------- login ----------
function showLogin() {
  clearTimers();
  if (state.hq) { try { state.hq.scene.dispose(); } catch (_) {} state.hq = null; }
  if (state.loginShown && $('#loginCode')) return;
  state.loginShown = true;
  const st = state.status || {};
  const dbProblem = st.db && st.db.connected === false;
  app.innerHTML = `
    <div class="login-wrap">
      <div class="login-card">
        <div class="login-brand"><span class="brand-mark">HQ</span><strong>AI Company HQ</strong></div>
        <p class="sub">Private owner console. Enter your owner access code to continue.</p>
        ${dbProblem ? `<div class="notice bad">Database is not connected. ${esc(st.db.error || '')}<br>Set <code>DATABASE_URL</code> in Settings → Environment variables, or connect Supabase in Settings, then reload.</div>` : ''}
        ${st.owner_code_configured === false ? `<div class="notice warn">Owner access code is not configured. Set <code>HQ_OWNER_CODE</code> in Settings → Environment variables, then reload.</div>` : ''}
        <form id="loginForm" autocomplete="off">
          <label class="lbl" for="loginCode">Owner access code</label>
          <input type="password" id="loginCode" name="code" autocomplete="current-password" placeholder="Enter access code" required>
          <button class="btn primary block" id="loginBtn" type="submit" style="margin-top:14px">Sign in</button>
        </form>
        <p class="tiny">Access codes and API keys are verified and stored on the secure backend only.</p>
      </div>
    </div>`;
  $('#loginForm').addEventListener('submit', async (ev) => {
    ev.preventDefault();
    const btn = $('#loginBtn'); const code = $('#loginCode').value;
    if (!code) return;
    btn.disabled = true; btn.textContent = 'Verifying…';
    try {
      const r = await fetch('/api/auth/login', {
        method: 'POST', credentials: 'same-origin',
        headers: { 'content-type': 'application/json', 'x-hq-client': '1' },
        body: JSON.stringify({ code }),
      });
      const d = await r.json().catch(() => ({}));
      if (!r.ok || d.ok === false) throw new Error(d.error || 'Sign in failed.');
      state.loginShown = false;
      await boot();
    } catch (e) {
      toast(e.message, true);
      btn.disabled = false; btn.textContent = 'Sign in';
    }
  });
}

async function signOut() {
  try { await fetch('/api/auth/logout', { method: 'POST', credentials: 'same-origin', headers: { 'x-hq-client': '1' } }); } catch (_) {}
  state.boot = null; state.loginShown = false;
  showLogin();
}

// ---------- shell & navigation ----------
const NAV = [
  { group: 'Work', items: [['dashboard', 'Dashboard'], ['hq', '3D Headquarters'], ['directory', 'Employees'], ['manager', "Manager's Office"], ['brain', 'Founder Chat (Brain)']] },
  { group: 'Production', items: [['projects', 'Projects (63)'], ['deliverables', 'Deliverables']] },
  { group: 'System', items: [['settings', 'AI Settings'], ['activity', 'Activity & Audit'], ['admin', 'Administration']] },
];
const ACTIVE_MAP = { employees: 'directory' };
const NAV_ICON = { dashboard: '▦', hq: '◈', directory: '◉', manager: '★', brain: '✦', projects: '▤', deliverables: '▣', settings: '◎', activity: '≡', admin: '⚙' };

function parseHash() {
  const h = location.hash.replace(/^#\/?/, '');
  const parts = h.split('/').filter(Boolean);
  const name = parts[0] || 'dashboard';
  let param = parts[1] ? decodeURIComponent(parts[1]) : null;
  if (name === 'employee') { return { name: 'employees', param }; }
  return { name, param };
}

function renderShell() {
  app.innerHTML = `
    <header class="topbar">
      <button class="btn sm menu-btn" id="menuBtn" aria-label="Open navigation">☰</button>
      <a class="brand" href="#/dashboard"><span class="brand-mark">HQ</span><span>AI Company HQ</span></a>
      <div class="topbar-right" id="topRight"></div>
    </header>
    <div class="layout">
      <aside class="sidebar" id="sidebar"></aside>
      <main class="main"><div class="page" id="view"></div></main>
    </div>
    <nav class="mobile-bar" id="mobileBar" aria-label="Primary"></nav>
    <div id="drawerRoot"></div>`;

  const navHtml = NAV.map((g) => `
    <div class="nav-group">${esc(g.group)}</div>
    ${g.items.map(([k, label]) => `<a class="nav-link" data-nav="${k}" href="#/${k}"><span class="nav-ico">${NAV_ICON[k] || '•'}</span><span>${esc(label)}</span></a>`).join('')}
  `).join('') + `<div class="divider"></div><button class="btn block" id="signOutBtn">Sign out</button>`;

  $('#sidebar').innerHTML = `<div class="side-stack">${navHtml}</div>`;
  $('#signOutBtn').onclick = signOut;

  const tabs = [['dashboard', '▦', 'Home'], ['hq', '◈', '3D HQ'], ['brain', '✦', 'Brain'], ['directory', '◉', 'Team']];
  $('#mobileBar').innerHTML = tabs.map(([k, ico, label]) =>
    `<a class="mb-tab" data-nav="${k}" href="#/${k}"><span class="nav-ico">${ico}</span><span>${label}</span></a>`
  ).join('') + `<button class="mb-tab" id="moreBtn"><span class="nav-ico">☰</span><span>More</span></button>`;

  $('#menuBtn').onclick = openDrawer;
  $('#moreBtn').onclick = openDrawer;

  updateTopRight();
  window.onhashchange = renderRoute;
}

function openDrawer() {
  const root = $('#drawerRoot');
  root.innerHTML = `
    <div class="drawer-backdrop" id="drawerBack"></div>
    <div class="drawer" role="dialog" aria-label="Navigation">
      <div class="drawer-head"><span class="brand"><span class="brand-mark">HQ</span></span><button class="btn sm" id="drawerClose">✕</button></div>
      ${NAV.map((g) => `<div class="nav-group">${esc(g.group)}</div>` + g.items.map(([k, label]) => `<a class="nav-link" data-nav="${k}" href="#/${k}"><span class="nav-ico">${NAV_ICON[k] || '•'}</span><span>${esc(label)}</span></a>`).join('')).join('')}
      <div class="divider"></div><button class="btn block" id="drawerSignOut">Sign out</button>
    </div>`;
  const close = () => { root.innerHTML = ''; };
  $('#drawerBack').onclick = close;
  $('#drawerClose').onclick = close;
  $('#drawerSignOut').onclick = () => { close(); signOut(); };
  $$('.drawer .nav-link', root).forEach((a) => a.addEventListener('click', close));
}

function updateTopRight() {
  const live = state.boot && state.boot.live;
  if (!live) return;
  const el = $('#topRight');
  if (!el) return;
  const on = Boolean(live.brain_connected);
  el.innerHTML = `<a href="#/brain" class="pill ${on ? 'ok' : 'warn'}" title="Central Brain model connection"><span class="dot"></span>Brain ${on ? 'connected' : 'disconnected'}</a>`;
}

function setNavActive(name) {
  const key = ACTIVE_MAP[name] || name;
  $$('.nav-link').forEach((a) => a.classList.toggle('active', a.dataset.nav === key));
  $$('.mb-tab').forEach((a) => a.classList.toggle('active', a.dataset.nav === key));
}

function cleanupPage() {
  clearTimers();
  if (state.hq) {
    try { state.hq.scene.dispose(); } catch (_) {}
    state.hq = null;
  }
  closeModal();
}

// Serialize route transitions: a slow render for an old hash must finish before the
// next one starts, otherwise stale async continuations overwrite the new view's DOM.
let routeQueue = Promise.resolve();
function renderRoute() {
  const next = routeQueue.then(renderRouteNow);
  routeQueue = next.catch(() => {});
  return next;
}

async function renderRouteNow() {
  if (!state.boot) return;
  cleanupPage();
  const r = parseHash();
  state.route = r;
  setNavActive(r.name);
  const view = $('#view');
  if (!view) return;
  view.scrollTop = 0;
  try {
    switch (r.name) {
      case 'dashboard': await renderDashboard(view); break;
      case 'hq': await renderHQ(view); break;
      case 'directory': await renderDirectory(view); break;
      case 'employees': await renderEmployeeWorkspace(view, r.param, {}); break;
      case 'manager': await renderManager(view); break;
      case 'brain': await renderBrain(view); break;
      case 'projects': if (r.param) await renderProjectDetail(view, r.param); else await renderProjects(view); break;
      case 'deliverables': await renderDeliverables(view); break;
      case 'settings': await renderSettings(view); break;
      case 'activity': await renderActivity(view); break;
      case 'admin': await renderAdmin(view); break;
      default: view.innerHTML = `<div class="card"><h3>Page not found</h3><p class="small muted">Use the menu to navigate.</p><a class="btn" href="#/dashboard">Back to dashboard</a></div>`;
    }
  } catch (e) {
    if (e && e.status === 401) return;
    console.error(`[route:${r.name}]`, e && e.stack ? e.stack : e);
    view.innerHTML = `<div class="notice bad">${esc(e && e.message ? e.message : 'Something went wrong.')}</div><a class="btn" href="#/dashboard">Back to dashboard</a>`;
  }
}

function pageHead(title, sub, actionsHtml) {
  return `<div class="page-head"><div><h1>${esc(title)}</h1>${sub ? `<div class="sub">${sub}</div>` : ''}</div>${actionsHtml ? `<div class="head-actions">${actionsHtml}</div>` : ''}</div>`;
}

// ---------- dashboard ----------
async function renderDashboard(view) {
  view.innerHTML = pageHead('Owner dashboard', 'Private AI company — live status from the durable backend.',
    `<a class="btn primary" href="#/brain">Chat with the Brain</a><a class="btn" href="#/hq">Open 3D HQ</a>`) + `<div id="dashBody"><div class="card"><span class="muted">Loading dashboard…</span></div></div>`;
  const [proj, act, slotsRes] = await Promise.all([api('/api/projects'), api('/api/activity?limit=14'), api('/api/slots')]);
  const live = state.boot.live;
  const emps = live.employees || [];
  const managerCount = emps.filter((e) => e.is_manager).length;
  const running = emps.filter((e) => e.task && e.task.status === 'running').length;
  const inMeeting = emps.filter((e) => e.meeting).length;
  const verifiedSlots = (slotsRes.slots || []).filter((s) => s.verified).length;
  const active = live.active_projects || [];

  const stats = `
  <div class="grid cols-4">
    <div class="card stat"><div class="stat-label">Workforce</div><div class="stat-value">${emps.length}</div><div class="stat-sub">${managerCount} AI Manager · ${emps.length - managerCount} specialists</div></div>
    <div class="card stat"><div class="stat-label">Projects</div><div class="stat-value">${proj.used}<span class="muted" style="font-size:14px"> / ${proj.total_slots}</span></div><div class="stat-sub">${proj.free} slots still free</div></div>
    <div class="card stat"><div class="stat-label">Working now</div><div class="stat-value">${running}</div><div class="stat-sub">${inMeeting} in meetings</div></div>
    <div class="card stat"><div class="stat-label">Model slots verified</div><div class="stat-value">${verifiedSlots}<span class="muted" style="font-size:14px"> / 4</span></div><div class="stat-sub">Brain slot ${live.brain_slot || '—'} · ${live.brain_connected ? esc(live.brain_slot_model || 'connected') : 'disconnected'}</div></div>
  </div>`;

  const activeList = active.length ? `<div class="list">${active.map((p) => `
    <a class="list-item" href="#/projects/${p.id}">
      <div class="li-main"><div class="li-title">${esc(p.name)}</div><div class="li-sub">Slot ${p.slot_no}</div></div>
      <div class="li-side">${badge(p.status)}</div>
    </a>`).join('')}</div>` : `<div class="empty">No active projects yet. Create up to 63 projects from the portfolio, or ask the Brain to create one.</div>`;

  const actList = (act.entries || []).length ? `<div class="list">${act.entries.slice(0, 12).map((a) => `
    <div class="list-item">
      <div class="li-main"><div class="li-title">${esc(a.message)}</div>
      <div class="li-sub">${esc(a.employee_name || 'system')}${a.task_title ? ' · ' + esc(a.task_title) : ''}${a.project_name ? ' · ' + esc(a.project_name) : ''}</div></div>
      <div class="li-side small muted">${esc(timeAgo(a.created_at))}</div>
    </div>`).join('')}</div>` : `<div class="empty">No activity yet. Assign a task or talk to the Brain to get started.</div>`;

  const slotsList = (slotsRes.slots || []).map((s) => `
    <div class="list-item">
      <div class="li-main"><div class="li-title">Slot ${s.slot} · ${esc(s.provider_label || s.provider)}</div>
      <div class="li-sub">${esc(s.model || 'no model set')}${s.key_configured ? '' : ' · no key'}</div></div>
      <div class="li-side">${s.verified ? badge('verified', 'ok') : (s.last_test_ok === false ? badge('test failed', 'bad') : badge('not verified', 'warn'))}</div>
    </div>`).join('');

  $('#dashBody').innerHTML = stats + `
  <div class="grid cols-2" style="margin-top:16px">
    <div class="card"><div class="row between"><h3>Projects in motion</h3><a class="small" href="#/projects">All 63 slots →</a></div>${activeList}</div>
    <div class="card"><div class="row between"><h3>Recent activity</h3><a class="small" href="#/activity">Full log →</a></div>${actList}</div>
  </div>
  <div class="grid cols-2" style="margin-top:16px">
    <div class="card"><div class="row between"><h3>Model connections</h3><a class="small" href="#/settings">Settings →</a></div><div class="list">${slotsList}</div></div>
    <div class="card"><h3>Quick actions</h3>
      <div class="row" style="flex-wrap:wrap;gap:8px">
        <a class="btn" href="#/hq">Open 3D headquarters</a>
        <a class="btn" href="#/brain">Chat with the Brain</a>
        <a class="btn" href="#/directory">Browse 68 employees</a>
        <a class="btn" href="#/manager">Manager's office</a>
        <a class="btn" href="#/deliverables">Deliverables</a>
        <a class="btn" href="#/admin">Administration</a>
      </div>
      <p class="small muted" style="margin:12px 0 0">Every employee works independently on their own model slot and tools. Nothing here is simulated: statuses reflect real tasks, logs and artifacts in PostgreSQL.</p>
    </div>
  </div>`;
}

// ---------- 3D headquarters ----------
async function renderHQ(view) {
  view.innerHTML = pageHead('3D Headquarters', 'A live office: employees walk only for real meetings and the Brain glows green only when its model connection is verified.',
    `<button class="btn sm" id="hqRecenter">Recenter</button>`) + `
  <div class="hq-shell">
    <div class="hq-canvas" id="hqCanvas"></div>
    <div class="hq-hud" id="hqHud"></div>
    <div class="hq-views">
      <button class="btn sm" data-view="overview">Overview</button>
      <button class="btn sm" data-view="brain">Brain</button>
      <button class="btn sm" data-view="manager">Manager's office</button>
      <button class="btn sm" data-view="founder">Founder's office</button>
      <button class="btn sm" data-view="meetings">Meeting rooms</button>
    </div>
    <div class="hq-sel" id="hqSel"></div>
  </div>
  <p class="small muted" style="margin-top:8px">Drag to orbit · scroll / pinch to zoom · click an employee avatar to inspect them. Avatar movement is event-driven: an employee goes to a meeting room only when a real meeting is scheduled, otherwise they are at their desk.</p>`;

  const host = $('#hqCanvas');
  let mod = null;
  try { mod = await import('/scene3d.js'); } catch (e) { mod = null; }
  if (!mod || typeof mod.createHQScene !== 'function') {
    host.innerHTML = `<div class="empty" style="height:100%;display:grid;place-items:center">The 3D view could not load in this browser (WebGL / module unavailable).</div>`;
    return;
  }
  let scene;
  try {
    scene = mod.createHQScene(host, { onSelect: (id) => showHqSelection(id) });
  } catch (e) {
    host.innerHTML = `<div class="empty" style="height:100%;display:grid;place-items:center">3D rendering is not supported on this device: ${esc(e.message || 'WebGL error')}</div>`;
    return;
  }
  if (!scene) {
    host.innerHTML = `<div class="empty" style="height:100%;display:grid;place-items:center">3D rendering is not supported on this device (WebGL unavailable).</div>`;
    return;
  }
  state.hq = { scene, live: null };

  function showHqSelection(id) {
    const live = state.hq && state.hq.live;
    if (!live) return;
    const e = (live.employees || []).find((x) => x.id === id);
    if (!e) return;
    const el = $('#hqSel');
    if (!el) return;
    el.innerHTML = `
      <button class="x" id="hqSelClose" aria-label="Close">✕</button>
      <div class="t">${esc(e.name)}</div>
      <div class="s">${esc(e.id)} · ${esc(e.role)}</div>
      <div class="s">${esc(e.department)}${e.is_manager ? ' · AI Manager' : ''}</div>
      <div class="row" style="margin-top:8px">${badge(e.status || 'idle')}<span class="badge">Slot ${e.slot}</span></div>
      ${e.task ? `<div class="s" style="margin-top:8px">Task #${e.task.id}: ${esc(e.task.title)} ${badge(e.task.status)}</div>` : ''}
      ${e.meeting ? `<div class="s" style="margin-top:4px">Meeting: ${esc(e.meeting.title)} · ${esc(roomLabel(e.meeting.room))} · ${esc(fmtTime(e.meeting.starts_at))}</div>` : ''}
      <div class="actions"><a class="btn sm primary" href="#/employees/${esc(e.id)}">Open workspace</a></div>`;
    el.classList.add('open');
    $('#hqSelClose').onclick = () => el.classList.remove('open');
  }

  function applyLive(live) {
    if (!state.hq) return;
    state.hq.live = live;
    state.hq.scene.applyLive(live);
    const emps = live.employees || [];
    const running = emps.filter((e) => e.task && e.task.status === 'running').length;
    const inMeeting = emps.filter((e) => e.meeting).length;
    const hud = $('#hqHud');
    if (hud) {
      const on = Boolean(live.brain_connected);
      hud.innerHTML =
        `<span class="pill ${on ? 'ok' : ''}" id="hqBrainPill"><span class="dot"></span>Brain ${on ? 'connected · ' + esc(live.brain_slot_model || 'verified') : 'disconnected'}</span>` +
        `<span class="pill" id="hqWorkPill">Working: ${running}</span>` +
        `<span class="pill" id="hqMeetPill">In meetings: ${inMeeting}</span>`;
    }
  }

  applyLive(state.boot.live);
  $('#hqRecenter').onclick = () => { if (state.hq) state.hq.scene.setView('overview'); };
  $$('.hq-views button').forEach((b) => { b.onclick = () => { if (state.hq) state.hq.scene.setView(b.dataset.view); }; });

  every(5000, async () => {
    if (!state.hq) return;
    const live = await api('/api/hq/live');
    applyLive(live);
  });
}

// ---------- employee directory ----------
async function renderDirectory(view) {
  view.innerHTML = pageHead('Employees', 'One AI Manager and 67 independent specialist employees across 8 departments.',
    `<a class="btn sm" href="#/manager">Manager's office</a>`) + `
  <div class="row" style="margin-bottom:12px;flex-wrap:wrap;gap:10px">
    <input type="search" id="dirSearch" placeholder="Search by name, role, ID…" style="max-width:320px;flex:1 1 200px">
  </div>
  <div class="chips" id="dirChips" style="margin-bottom:14px"></div>
  <div id="dirList"><div class="card"><span class="muted">Loading roster…</span></div></div>`;

  const d = await api('/api/employees');
  const emps = d.employees || [];
  let dept = '';
  let q = '';

  const depts = ['', ...Object.keys(emps.reduce((acc, e) => { acc[e.department] = (acc[e.department] || 0) + 1; return acc; }, {}))];
  function renderChips() {
    $('#dirChips').innerHTML = depts.map((dp) => {
      const count = dp ? emps.filter((e) => e.department === dp).length : emps.length;
      const label = dp || 'All';
      return `<button class="chip ${dp === dept ? 'active' : ''}" data-dept="${esc(dp)}">${esc(label)} ${count}</button>`;
    }).join('');
    $$('#dirChips .chip').forEach((c) => { c.onclick = () => { dept = c.dataset.dept; renderChips(); renderList(); }; });
  }
  function renderList() {
    const list = emps.filter((e) => {
      if (dept && e.department !== dept) return false;
      if (!q) return true;
      const hay = (e.name + ' ' + e.id + ' ' + e.role + ' ' + e.department).toLowerCase();
      return hay.includes(q);
    });
    $('#dirList').innerHTML = list.length ? `<div class="grid cols-3">${list.map((e) => `
      <div class="card" data-id="${esc(e.id)}" style="cursor:pointer">
        <div class="row between"><div class="row" style="gap:8px"><div class="avatar">${esc(initials(e.name))}</div><div><strong>${esc(e.name)}</strong><div class="small muted">${esc(e.role)}</div></div></div></div>
        <div class="row" style="margin-top:10px;flex-wrap:wrap;gap:6px">
          <span class="badge">${esc(e.id)}</span>
          <span class="badge info">${esc(e.department)}</span>
          ${e.is_manager ? '<span class="badge dark">AI Manager</span>' : ''}
          <span class="badge">Slot ${e.slot}</span>
        </div>
        <div class="small muted" style="margin-top:8px">${e.active_tasks || 0} active · ${e.done_tasks || 0} done</div>
      </div>`).join('')}</div>` : `<div class="card"><div class="empty">No employees match this filter.</div></div>`;
    $$('#dirList .card[data-id]').forEach((c) => { c.onclick = () => { location.hash = `#/employees/${c.dataset.id}`; }; });
  }
  $('#dirSearch').addEventListener('input', (ev) => { q = ev.target.value.trim().toLowerCase(); renderList(); });
  renderChips(); renderList();
}

// ---------- task detail modal ----------
async function openTaskModal(id) {
  const close = openModal(`Task #${esc(id)}`, `<div class="muted">Loading task…</div>`, true);
  try {
    const d = await api(`/api/tasks/${encodeURIComponent(id)}`);
    const t = d.task;
    const logs = d.logs || [];
    const arts = d.artifacts || [];
    const deps = d.dependencies || [];
    $('#mBody').innerHTML = `
      <div class="row between" style="align-items:flex-start;gap:10px;flex-wrap:wrap">
        <div><strong>${esc(t.title)}</strong><div class="small muted">${esc(t.employee_id || '')} · ${esc(t.kind)} · priority ${t.priority ?? '—'} · attempts ${t.attempts ?? 0}</div></div>
        <div class="row" style="gap:6px">${badge(t.status)}${t.project_id ? `<a class="btn sm" href="#/projects/${t.project_id}" id="taskGoProj">Project</a>` : ''}</div>
      </div>
      ${t.error ? `<div class="notice bad" style="margin-top:10px">${esc(t.error)}</div>` : ''}
      <h4 style="margin:14px 0 6px">Instructions</h4>
      <div class="pre">${esc(t.instructions || '')}</div>
      ${t.result ? `<h4 style="margin:14px 0 6px">Result</h4><div class="pre">${esc(t.result)}</div>` : ''}
      ${deps.length ? `<h4 style="margin:14px 0 6px">Dependencies</h4><div class="small muted">${deps.map((x) => `#${x.id} ${esc(x.title)} (${esc(x.status)})`).join(' · ')}</div>` : ''}
      ${arts.length ? `<h4 style="margin:14px 0 6px">Outputs</h4><div class="list">${arts.map((a) => `<div class="list-item"><div class="li-main"><div class="li-title">${esc(a.filename)}</div><div class="li-sub">${esc(a.mime)} · ${bytes(a.size_bytes)}</div></div><div class="li-side"><a class="btn sm" href="/api/artifacts/${a.id}/download">Download</a></div></div>`).join('')}</div>` : ''}
      <h4 style="margin:14px 0 6px">Work log (${logs.length})</h4>
      <div class="log">${logs.length ? logs.map((l) => `<div class="log-line"><span class="log-t">${esc(fmtTime(l.created_at))}</span><span class="log-l ${esc(l.level || 'info')}">${esc(String(l.level || 'info').toUpperCase())}</span><span class="log-m">${esc(l.message)}</span></div>`).join('') : '<div class="small muted">No log entries yet.</div>'}</div>
      <div class="actions" style="margin-top:14px">
        ${['queued', 'waiting', 'failed', 'cancelled'].includes(t.status) ? `<button class="btn sm" id="taskRetry">Retry</button>` : ''}
        ${['queued', 'waiting'].includes(t.status) ? `<button class="btn sm danger" id="taskCancel">Cancel</button>` : ''}
      </div>`;
    const go = $('#taskGoProj'); if (go) go.addEventListener('click', closeModal);
    const r = $('#taskRetry'); if (r) r.onclick = async () => { try { await api(`/api/tasks/${t.id}/retry`, { method: 'POST', body: {} }); toast(`Task #${t.id} requeued`); closeModal(); renderRoute(); } catch (e) { toast(e.message, true); } };
    const c = $('#taskCancel'); if (c) c.onclick = async () => { try { await api(`/api/tasks/${t.id}/cancel`, { method: 'POST', body: {} }); toast(`Task #${t.id} cancelled`); closeModal(); renderRoute(); } catch (e) { toast(e.message, true); } };
  } catch (e) {
    if (e.status !== 401) $('#mBody').innerHTML = `<div class="notice bad">${esc(e.message)}</div>`;
  }
  return close;
}

// ---------- artifact preview modal ----------
async function openArtifactModal(id) {
  const close = openModal(`Deliverable #${esc(id)}`, `<div class="muted">Loading file…</div>`, true);
  try {
    const d = await api(`/api/artifacts/${encodeURIComponent(id)}`);
    const a = d.artifact;
    $('#mBody').innerHTML = `
      <div class="row between" style="flex-wrap:wrap;gap:8px">
        <div><strong>${esc(a.filename)}</strong><div class="small muted">${esc(a.mime || '')} · ${bytes(a.size_bytes)} · ${esc(a.employee_name || a.employee_id || '')}${a.project_name ? ' · ' + esc(a.project_name) : ''} · ${esc(fmtDate(a.created_at))}</div></div>
        <a class="btn sm primary" href="/api/artifacts/${a.id}/download">Download</a>
      </div>
      ${a.truncated ? `<div class="notice warn" style="margin-top:10px">Preview is truncated — download the file for the full content.</div>` : ''}
      <div class="pre" style="margin-top:12px;max-height:60vh">${esc(a.content || '')}</div>`;
  } catch (e) {
    if (e.status !== 401) $('#mBody').innerHTML = `<div class="notice bad">${esc(e.message)}</div>`;
  }
  return close;
}

// ---------- employee workspace ----------
async function renderEmployeeWorkspace(view, id, { managerMode = false } = {}) {
  if (!id) { view.innerHTML = `<div class="notice bad">Missing employee ID.</div>`; return; }
  const [d, projList] = await Promise.all([api(`/api/employees/${encodeURIComponent(id)}`), api('/api/projects')]);
  const e = d.employee;
  const slots = state.boot.slots || [];
  const projects = projList.projects || [];

  const slotOptions = slots.map((s) =>
    `<option value="${s.slot}" ${s.slot === e.slot ? 'selected' : ''}>Slot ${s.slot} — ${esc(s.provider_label || s.provider)}${s.model ? ' · ' + esc(s.model) : ' · no model'}${s.verified ? ' ✓ verified' : ''}</option>`).join('');

  const toolsList = ALL_TOOLS.slice();
  (e.tools || []).forEach((t) => { if (!toolsList.includes(t)) toolsList.push(t); });

  view.innerHTML = `
    <div class="row" style="margin-bottom:12px"><a class="small" href="${managerMode ? '#/manager' : '#/directory'}">← ${managerMode ? "Manager's office" : 'All employees'}</a></div>
    <div class="page-head">
      <div>
        <div class="row" style="gap:10px"><div class="avatar lg">${esc(initials(e.name))}</div><div><h1 style="margin:0">${esc(e.name)}</h1><div class="sub">${esc(e.id)} · ${esc(e.role)}</div></div></div>
        <div class="row" style="margin-top:10px;flex-wrap:wrap;gap:6px">${badge(e.department, 'info')}${e.is_manager ? badge('AI Manager', 'dark') : ''}${badge(e.status || 'idle')}<span class="badge">Model slot ${e.slot}</span></div>
      </div>
      <div class="head-actions">
        <a class="btn sm" href="#/projects">Projects</a>
        <a class="btn sm" href="#/brain">Brain</a>
      </div>
    </div>

    <div class="grid cols-2">
      <div class="card">
        <h3>Model &amp; instructions</h3>
        <form id="assignForm">
          <label class="lbl" for="afSlot">Assigned model slot</label>
          <select id="afSlot">${slotOptions}</select>
          <label class="lbl" for="afDuties">Duties</label>
          <input id="afDuties" value="${esc(e.duties || '')}" maxlength="300">
          <label class="lbl" for="afInstr">Specialist instructions (execution context)</label>
          <textarea id="afInstr" rows="7" maxlength="8000">${esc(e.instructions || '')}</textarea>
          <label class="lbl">Tools</label>
          <div class="chips" id="afTools">${toolsList.map((t) => `<label class="chip ${((e.tools || []).includes(t)) ? 'active' : ''}" style="cursor:pointer"><input type="checkbox" value="${esc(t)}" ${((e.tools || []).includes(t)) ? 'checked' : ''} style="margin-right:6px">${esc(t)}</label>`).join('')}</div>
          <div class="actions" style="margin-top:12px"><button class="btn primary" type="submit" id="afSave">Save assignment</button></div>
        </form>
      </div>

      <div class="card">
        <h3>Assign a task</h3>
        <form id="taskForm">
          <label class="lbl" for="tfTitle">Title</label>
          <input id="tfTitle" required maxlength="200" placeholder="e.g. Draft landing page copy">
          <label class="lbl" for="tfInstr">Instructions</label>
          <textarea id="tfInstr" rows="5" required placeholder="What exactly should ${esc(e.name)} deliver?"></textarea>
          <div class="row" style="gap:10px">
            <div style="flex:2 1 160px"><label class="lbl" for="tfProj">Link to project (optional)</label>
              <select id="tfProj"><option value="">— none (standalone task) —</option>${projects.map((p) => `<option value="${p.id}">Slot ${p.slot_no} · ${esc(p.name)}</option>`).join('')}</select></div>
            <div style="flex:1 1 90px"><label class="lbl" for="tfPrio">Priority</label><input id="tfPrio" type="number" min="1" max="10" value="5"></div>
          </div>
          <div class="actions" style="margin-top:12px"><button class="btn primary" type="submit" id="tfSubmit">Assign task</button></div>
        </form>
        <p class="small muted" style="margin:10px 0 0">The employee runs this task independently on its assigned model slot and tools. ${esc(e.name)} can call <code>request_assistance</code> while working if blocked.</p>
      </div>
    </div>

    <div class="grid cols-2" style="margin-top:16px">
      <div class="card">
        <div class="row between"><h3>Task queue &amp; work history</h3><span class="small muted">${(d.tasks || []).length} tasks</span></div>
        ${(d.tasks || []).length ? `<div class="list">${d.tasks.map((t) => `
          <div class="list-item" data-task="${t.id}" style="cursor:pointer">
            <div class="li-main"><div class="li-title">#${t.id} ${esc(t.title)}</div>
            <div class="li-sub">${esc(fmtDate(t.created_at))} · attempts ${t.attempts || 0}${t.project_id ? ' · project #' + t.project_id : ''}${t.error ? ' · ' + esc(String(t.error).slice(0, 80)) : ''}</div></div>
            <div class="li-side">${badge(t.status)}</div>
          </div>`).join('')}</div>` : `<div class="empty">No tasks yet. Assign one to start real work.</div>`}
      </div>

      <div class="card">
        <h3>Outputs &amp; deliverables</h3>
        ${(d.artifacts || []).length ? `<div class="list">${d.artifacts.map((a) => `
          <div class="list-item">
            <div class="li-main"><div class="li-title">${esc(a.filename)}</div><div class="li-sub">${esc(a.mime)} · ${bytes(a.size_bytes)} · ${esc(fmtDate(a.created_at))}${a.project_id ? ' · project #' + a.project_id : ''}</div></div>
            <div class="li-side row" style="gap:6px"><button class="btn sm" data-prev="${a.id}">Preview</button><a class="btn sm" href="/api/artifacts/${a.id}/download">Download</a></div>
          </div>`).join('')}</div>` : `<div class="empty">No outputs yet. Files created by this employee appear here for preview and download.</div>`}
      </div>
    </div>

    <div class="grid cols-2" style="margin-top:16px">
      <div class="card">
        <h3>Individual memory</h3>
        ${(d.memory || []).length ? `<div class="list">${d.memory.map((m) => `
          <div class="list-item">
            <div class="li-main"><div class="li-title" style="font-weight:500">${esc(m.content)}</div><div class="li-sub">${esc(m.kind)} · ${esc(fmtDate(m.created_at))}</div></div>
            <div class="li-side"><button class="btn sm danger" data-mem="${m.id}">✕</button></div>
          </div>`).join('')}</div>` : `<div class="empty">No memory entries yet. Notes the employee saves and owner notes appear here.</div>`}
        <form id="memForm" style="margin-top:12px">
          <label class="lbl" for="memInput">Add a memory note</label>
          <div class="row"><input id="memInput" placeholder="e.g. Prefer concise executive summaries" maxlength="4000" style="flex:1"><button class="btn" type="submit">Add</button></div>
        </form>
      </div>

      <div class="card">
        <h3>Meetings</h3>
        ${(d.meetings || []).length ? `<div class="list">${d.meetings.map((m) => `
          <div class="list-item">
            <div class="li-main"><div class="li-title">${esc(m.title)}</div><div class="li-sub">${esc(roomLabel(m.room))} · ${esc(fmtDate(m.starts_at))}${m.project_id ? ' · project #' + m.project_id : ''}</div></div>
            <div class="li-side">${m.in_session ? badge('in session', 'ok') : badge('scheduled')}</div>
          </div>`).join('')}</div>` : `<div class="empty">No meetings scheduled for ${esc(e.name)}.</div>`}
        ${managerMode ? '' : `<p class="small muted" style="margin:10px 0 0">Meetings are scheduled by the AI Manager, the Brain, or from the Manager's office.</p>`}
      </div>
    </div>

    <div id="mgrExtras"></div>`;

  // assignment form
  const form = $('#assignForm');
  $$('#afTools input[type=checkbox]').forEach((cb) => {
    cb.addEventListener('change', () => cb.parentElement.classList.toggle('active', cb.checked));
  });
  form.addEventListener('submit', async (ev) => {
    ev.preventDefault();
    const btn = $('#afSave'); btn.disabled = true; btn.textContent = 'Saving…';
    const patch = { instructions: $('#afInstr').value.trim(), duties: $('#afDuties').value.trim() };
    const newSlot = Number($('#afSlot').value);
    if (newSlot !== e.slot) patch.slot = newSlot;
    const tools = $$('#afTools input:checked').map((c) => c.value);
    patch.tools = tools;
    try {
      await api(`/api/employees/${encodeURIComponent(e.id)}`, { method: 'PATCH', body: patch });
      toast('Assignment saved');
      renderRoute();
    } catch (err2) {
      toast(err2.message, true);
      btn.disabled = false; btn.textContent = 'Save assignment';
    }
  });

  // task form
  $('#taskForm').addEventListener('submit', async (ev) => {
    ev.preventDefault();
    const btn = $('#tfSubmit'); btn.disabled = true; btn.textContent = 'Assigning…';
    const body = { title: $('#tfTitle').value.trim(), instructions: $('#tfInstr').value.trim(), priority: Number($('#tfPrio').value) || 5 };
    if ($('#tfProj').value) body.project_id = Number($('#tfProj').value);
    try {
      const r = await api(`/api/employees/${encodeURIComponent(e.id)}/tasks`, { method: 'POST', body });
      toast(`Task #${r.task_id || ''} queued for ${e.name}`);
      renderRoute();
    } catch (err2) {
      toast(err2.message, true);
      btn.disabled = false; btn.textContent = 'Assign task';
    }
  });

  // memory
  $('#memForm').addEventListener('submit', async (ev) => {
    ev.preventDefault();
    const input = $('#memInput'); const content = input.value.trim();
    if (!content) return;
    try {
      await api(`/api/employees/${encodeURIComponent(e.id)}/memory`, { method: 'POST', body: { content } });
      toast('Memory added'); renderRoute();
    } catch (err2) { toast(err2.message, true); }
  });
  $$('[data-mem]').forEach((b) => { b.onclick = async () => {
    try { await api(`/api/employees/${encodeURIComponent(e.id)}/memory/${b.dataset.mem}`, { method: 'DELETE' }); toast('Memory removed'); renderRoute(); } catch (err2) { toast(err2.message, true); }
  }; });
  $$('[data-task]').forEach((row) => { row.onclick = () => openTaskModal(Number(row.dataset.task)); });
  $$('[data-prev]').forEach((b) => { b.onclick = () => openArtifactModal(Number(b.dataset.prev)); });

  if (managerMode) await renderManagerExtras(e);
}

async function renderManagerExtras(mgr) {
  const host = $('#mgrExtras');
  if (!host) return;
  const [meetRes, empsRes, projRes] = await Promise.all([api('/api/meetings'), api('/api/employees'), api('/api/projects')]);
  const meetings = meetRes.meetings || [];
  const emps = empsRes.employees || [];
  const projects = projRes.projects || [];
  const byDept = {};
  emps.forEach((x) => { if (x.id !== mgr.id) (byDept[x.department] = byDept[x.department] || []).push(x); });

  host.innerHTML = `
    <div class="grid cols-2" style="margin-top:16px">
      <div class="card">
        <h3>Schedule a meeting (real)</h3>
        <form id="mtgForm">
          <label class="lbl" for="mtgTitle">Title</label>
          <input id="mtgTitle" required maxlength="160" placeholder="e.g. Sprint review — landing page">
          <div class="row" style="gap:10px">
            <div style="flex:2 1 150px"><label class="lbl" for="mtgRoom">Room</label>
              <select id="mtgRoom">${Object.keys(ROOM_LABELS).map((r) => `<option value="${r}">${esc(ROOM_LABELS[r])}</option>`).join('')}</select></div>
            <div style="flex:1 1 80px"><label class="lbl" for="mtgStart">Starts in (min)</label><input id="mtgStart" type="number" min="-5" max="600" value="1"></div>
            <div style="flex:1 1 80px"><label class="lbl" for="mtgDur">Duration (min)</label><input id="mtgDur" type="number" min="5" max="240" value="30"></div>
          </div>
          <label class="lbl" for="mtgAtt">Attendees (Ctrl/Cmd or long-press to select several)</label>
          <select id="mtgAtt" multiple size="9">${Object.keys(byDept).map((dp) => `<optgroup label="${esc(dp)}">${byDept[dp].map((x) => `<option value="${x.id}">${esc(x.name)} — ${esc(x.role)}</option>`).join('')}</optgroup>`).join('')}</select>
          <div class="actions" style="margin-top:12px"><button class="btn primary" type="submit" id="mtgSave">Schedule meeting</button></div>
        </form>
        <p class="small muted" style="margin:10px 0 0">When a meeting becomes active, the invited avatars walk to that room in the 3D headquarters.</p>
      </div>
      <div class="card">
        <div class="row between"><h3>Upcoming meetings</h3><button class="btn sm" id="mtgRefresh">Refresh</button></div>
        <div id="mtgList">${meetings.length ? `<div class="list">${meetings.map((m) => `
          <div class="list-item">
            <div class="li-main"><div class="li-title">${esc(m.title)}</div>
            <div class="li-sub">${esc(roomLabel(m.room))} · ${esc(fmtDate(m.starts_at))}–${esc(fmtTime(m.ends_at))}${m.project_id ? ' · project #' + m.project_id : ''} · ${(m.attendees || []).length} attendees</div></div>
            <div class="li-side row" style="gap:6px">${m.active ? badge('active', 'ok') : badge('scheduled')}<button class="btn sm danger" data-mtg="${m.id}">✕</button></div>
          </div>`).join('')}</div>` : `<div class="empty">No upcoming meetings.</div>`}</div>
        <div class="divider"></div>
        <div class="row between"><h3>Portfolio overview</h3><a class="small" href="#/projects">All 63 slots →</a></div>
        ${projects.length ? `<div class="list">${projects.map((p) => `
          <a class="list-item" href="#/projects/${p.id}">
            <div class="li-main"><div class="li-title">${esc(p.name)}</div><div class="li-sub">Slot ${p.slot_no} · ${p.tasks_done || 0}/${p.tasks_total || 0} tasks done${p.tasks_failed ? ' · ' + p.tasks_failed + ' failed' : ''}</div></div>
            <div class="li-side">${badge(p.status)}</div>
          </a>`).join('')}</div>` : `<div class="empty">No projects yet. Create one from the portfolio.</div>`}
      </div>
    </div>`;

  $('#mtgForm').addEventListener('submit', async (ev) => {
    ev.preventDefault();
    const btn = $('#mtgSave'); btn.disabled = true; btn.textContent = 'Scheduling…';
    const employee_ids = Array.from($('#mtgAtt').selectedOptions).map((o) => o.value);
    if (!employee_ids.length) {
      employee_ids.push(mgr.id);
    }
    try {
      const r = await api('/api/meetings', { method: 'POST', body: {
        title: $('#mtgTitle').value.trim(), room: $('#mtgRoom').value,
        starts_in_minutes: Number($('#mtgStart').value) || 0, duration_minutes: Number($('#mtgDur').value) || 30,
        employee_ids,
      } });
      toast(`Meeting #${r.meeting ? r.meeting.id : ''} scheduled`);
      await renderManagerExtras(mgr);
    } catch (err2) {
      toast(err2.message, true);
      btn.disabled = false; btn.textContent = 'Schedule meeting';
    }
  });
  $('#mtgRefresh').onclick = () => renderManagerExtras(mgr);
  $$('[data-mtg]').forEach((b) => { b.onclick = async () => {
    try { await api(`/api/meetings/${b.dataset.mtg}`, { method: 'DELETE' }); toast('Meeting removed'); await renderManagerExtras(mgr); } catch (err2) { toast(err2.message, true); }
  }; });
}

async function renderManager(view) {
  const list = await api('/api/employees');
  const mgr = (list.employees || []).find((e) => e.is_manager);
  await renderEmployeeWorkspace(view, mgr ? mgr.id : 'EMP-001', { managerMode: true });
}

// ---------- Brain chat ----------
async function renderBrain(view) {
  view.innerHTML = pageHead('Founder chat · Central Brain', 'Chat with the Brain, teach shared company knowledge, and hand work to the Manager or any employee. The Brain does not run employee tasks.') + `<div id="brainBody"><div class="card"><span class="muted">Loading Brain…</span></div></div>`;
  await refreshBrain(view);
}

function brainPills(b) {
  const on = Boolean(b.brain_connected);
  return (on ? pill(`Connected · slot ${b.brain_slot}${b.brain_model ? ' · ' + b.brain_model : ''}`, 'ok') : pill('Disconnected — no verified model on the Brain slot', 'warn')) +
    (b.brain_error ? ` <span class="small muted">${esc(b.brain_error)}</span>` : '');
}

async function refreshBrain(view) {
  const b = await api('/api/brain');
  const body = $('#brainBody');
  if (!body) return;
  const slots = state.boot.slots || [];
  const msgs = b.messages || [];
  const kn = b.knowledge || [];
  const snap = b.snapshot || {};

  body.innerHTML = `
    <div class="card">
      <div class="row between" style="flex-wrap:wrap;gap:10px">
        <div class="row" style="flex-wrap:wrap;gap:8px">${brainPills(b)}</div>
        <div class="row" style="gap:8px;flex-wrap:wrap">
          <label class="lbl" for="brainSlotSel" style="margin:0;align-self:center">Brain model slot</label>
          <select id="brainSlotSel" style="width:auto">${slots.map((s) => `<option value="${s.slot}" ${s.slot === b.brain_slot ? 'selected' : ''}>Slot ${s.slot} — ${esc(s.provider_label || s.provider)}${s.model ? ' · ' + esc(s.model) : ''}${s.verified ? ' ✓' : ''}</option>`).join('')}</select>
        </div>
      </div>
      ${!b.brain_connected ? `<div class="notice warn" style="margin-top:10px">The Brain is not connected. Configure a model slot and press <em>Test connection</em> in <a href="#/settings">AI Settings</a> — nothing is sent to a model until a real connection is verified. You can still teach knowledge below.</div>` : ''}
    </div>

    <div class="grid cols-2" style="margin-top:16px;grid-template-columns:minmax(0, 1.5fr) minmax(0, 1fr)">
      <div class="card flush" style="padding:0;overflow:hidden">
        <div class="chat">
          <div class="chat-scroll" id="chatScroll">${msgs.length ? msgs.map((m) => `
            <div class="msg ${esc(m.role)}">${esc(m.content)}<div class="meta">${esc(fmtDate(m.created_at))}${m.meta && m.meta.error ? ' · not sent to model' : ''}</div></div>`).join('') : `<div class="empty">Start the conversation. Ask for status, tell the Brain to create a project, hand a task to an employee, schedule a meeting, or add company knowledge.</div>`}</div>
          <form class="chat-input" id="chatForm">
            <textarea id="chatText" rows="1" placeholder="Message the Central Brain…" maxlength="8000"></textarea>
            <button class="btn primary" id="chatSend" type="submit">Send</button>
          </form>
        </div>
      </div>

      <div>
        <div class="card">
          <h3>Company snapshot</h3>
          <div class="small">
            <div class="row between"><span class="muted">Workforce</span><span>${esc(snap.employees ? snap.employees.total : '—')} (${esc(snap.employees ? snap.employees.manager : '—')} manager)</span></div>
            <div class="row between" style="margin-top:6px"><span class="muted">Tasks</span><span>${esc((snap.tasks && Object.entries(snap.tasks).map(([k, v]) => k + ' ' + v).join(' · ')) || '—')}</span></div>
            <div class="row between" style="margin-top:6px"><span class="muted">Projects</span><span>${esc((snap.projects && Object.entries(snap.projects).map(([k, v]) => k + ' ' + v).join(' · ')) || '—')}</span></div>
            <div class="row between" style="margin-top:6px"><span class="muted">Artifacts</span><span>${esc(snap.artifacts ? snap.artifacts.count + ' · ' + bytes(snap.artifacts.bytes) : '—')}</span></div>
            <div class="row between" style="margin-top:6px"><span class="muted">Meetings</span><span>${esc((snap.meetings && Object.entries(snap.meetings).map(([k, v]) => k + ' ' + v).join(' · ')) || '—')}</span></div>
          </div>
        </div>
        <div class="card" style="margin-top:16px">
          <h3>Shared company knowledge</h3>
          ${kn.length ? `<div class="list">${kn.map((k) => `
            <div class="list-item">
              <div class="li-main"><div class="li-title">${esc(k.title || 'Untitled')}</div><div class="li-sub" style="white-space:pre-wrap">${esc(String(k.content || '').slice(0, 240))}</div><div class="li-sub">${esc(k.source || '')} · ${esc(fmtDate(k.created_at))}</div></div>
              <div class="li-side"><button class="btn sm danger" data-kn="${k.id}">✕</button></div>
            </div>`).join('')}</div>` : `<div class="empty">No shared knowledge yet.</div>`}
          <form id="knForm" style="margin-top:12px">
            <label class="lbl" for="knTitle">Title</label>
            <input id="knTitle" maxlength="200" placeholder="e.g. Brand voice rules">
            <label class="lbl" for="knContent">Knowledge</label>
            <textarea id="knContent" rows="4" maxlength="8000" placeholder="What every employee should know"></textarea>
            <div class="actions" style="margin-top:10px"><button class="btn" type="submit">Add knowledge</button></div>
          </form>
        </div>
      </div>
    </div>`;

  const scroll = $('#chatScroll');
  if (scroll) scroll.scrollTop = scroll.scrollHeight;

  const slotSel = $('#brainSlotSel');
  if (slotSel) slotSel.onchange = async () => {
    try { await api('/api/brain/slot', { method: 'PUT', body: { slot: Number(slotSel.value) } }); toast(`Brain now uses slot ${slotSel.value}`); state.boot = await api('/api/bootstrap'); updateTopRight(); await refreshBrain(view); }
    catch (err2) { toast(err2.message, true); await refreshBrain(view); }
  };

  const chatForm = $('#chatForm');
  if (chatForm) chatForm.addEventListener('submit', async (ev) => {
    ev.preventDefault();
    const ta = $('#chatText'); const text = ta.value.trim();
    if (!text) return;
    const btn = $('#chatSend'); btn.disabled = true; btn.textContent = 'Thinking…'; ta.disabled = true;
    try {
      const r = await api('/api/brain/messages', { method: 'POST', body: { content: text } });
      if (r.reply) toast('Brain replied');
    } catch (err2) {
      if (err2.status !== 401) toast(err2.message, true);
    }
    await refreshBrain(view);
  });
  const ta = $('#chatText');
  if (ta) ta.addEventListener('keydown', (ev) => { if (ev.key === 'Enter' && !ev.shiftKey && !ev.isComposing) { ev.preventDefault(); $('#chatSend').click(); } });

  $('#knForm').addEventListener('submit', async (ev) => {
    ev.preventDefault();
    const title = $('#knTitle').value.trim(); const content = $('#knContent').value.trim();
    if (!title || !content) { toast('Title and content required', true); return; }
    try { await api('/api/knowledge', { method: 'POST', body: { title, content } }); toast('Knowledge added'); await refreshBrain(view); }
    catch (err2) { toast(err2.message, true); }
  });
  $$('[data-kn]', body).forEach((b) => { b.onclick = async () => {
    try { await api(`/api/knowledge/${b.dataset.kn}`, { method: 'DELETE' }); toast('Knowledge removed'); await refreshBrain(view); } catch (err2) { toast(err2.message, true); }
  }; });
}

// ---------- projects (63 slots) ----------
function createProjectModal(presetSlot) {
  const slotNums = Array.from({ length: 63 }, (_, i) => i + 1);
  const used = new Set((state.boot.projects || []).map((p) => p.slot_no));
  const free = slotNums.filter((n) => !used.has(n));
  if (!free.length) { toast('All 63 project slots are used', true); return; }
  const sel = presetSlot && free.includes(presetSlot) ? presetSlot : free[0];
  const close = openModal('Create application project', `
    <form id="npForm">
      <label class="lbl" for="npSlot">Portfolio slot</label>
      <select id="npSlot">${free.map((n) => `<option value="${n}" ${n === sel ? 'selected' : ''}>Slot ${n}</option>`).join('')}</select>
      <label class="lbl" for="npName">Application name (you define it)</label>
      <input id="npName" required maxlength="160" placeholder="Name your 63 applications yourself">
      <label class="lbl" for="npBrief">Brief / specification</label>
      <textarea id="npBrief" rows="6" maxlength="6000" placeholder="What should be built? The Manager and the Brain use this brief to plan tasks for independent employees."></textarea>
      <div class="actions" style="margin-top:14px"><button class="btn primary" type="submit" id="npSave">Create &amp; start planning</button></div>
    </form>`, true);
  $('#npForm').addEventListener('submit', async (ev) => {
    ev.preventDefault();
    const btn = $('#npSave'); btn.disabled = true; btn.textContent = 'Creating…';
    try {
      const r = await api('/api/projects', { method: 'POST', body: { name: $('#npName').value.trim(), brief: $('#npBrief').value.trim(), slot_no: Number($('#npSlot').value) } });
      close();
      state.boot = await api('/api/bootstrap');
      toast(`Project created in slot ${r.project.slot_no}`);
      location.hash = `#/projects/${r.project.id}`;
    } catch (err2) {
      toast(err2.message, true);
      btn.disabled = false; btn.textContent = 'Create & start planning';
    }
  });
}

async function renderProjects(view) {
  const d = await api('/api/projects');
  const projectBySlot = new Map((d.projects || []).map((p) => [p.slot_no, p]));
  const total = d.total_slots || 63;
  const slotNums = Array.from({ length: total }, (_, i) => i + 1);

  view.innerHTML = pageHead('Project portfolio', `${d.used} of ${total} integration slots used · ${d.free} free. Every slot is an independent application project you name and brief yourself.`,
    `<button class="btn primary" id="newProj">New project</button>`) + `
    <div class="slots" id="slotGrid">${slotNums.map((n) => {
      const p = projectBySlot.get(n);
      if (!p) return `<div class="slot empty" data-empty="${n}"><div class="n">SLOT ${n}</div><div class="name">Empty slot</div><div class="meta">Tap to create a project here</div></div>`;
      const pct = p.tasks_total ? Math.round((p.tasks_done / p.tasks_total) * 100) : 0;
      return `<a class="slot" href="#/projects/${p.id}">
        <div class="n">SLOT ${p.slot_no}</div>
        <div class="name">${esc(p.name)}</div>
        <div class="row" style="margin-top:8px">${badge(p.status)}</div>
        <div class="progress" style="margin-top:10px"><i style="width:${pct}%"></i></div>
        <div class="meta" style="margin-top:8px">${p.tasks_done || 0}/${p.tasks_total || 0} tasks done${p.tasks_failed ? ' · ' + p.tasks_failed + ' failed' : ''}</div>
      </a>`;
    }).join('')}</div>`;

  $('#newProj').onclick = () => createProjectModal(null);
  $$('[data-empty]').forEach((el) => { el.onclick = () => createProjectModal(Number(el.dataset.empty)); });
}

async function renderProjectDetail(view, id) {
  const d = await api(`/api/projects/${encodeURIComponent(id)}`);
  const p = d.project;
  const tasks = d.tasks || [];
  const arts = d.artifacts || [];
  const meetings = d.meetings || [];
  const updates = d.updates || [];
  const done = tasks.filter((t) => t.status === 'done').length;
  const pct = tasks.length ? Math.round((done / tasks.length) * 100) : 0;
  const canReplan = !['approved', 'delivered'].includes(p.status);

  const actions = [];
  if (canReplan) actions.push(`<button class="btn" id="pReplan">Re-plan</button>`);
  actions.push(`<button class="btn" id="pEdit">Edit</button>`);
  if (p.status === 'ready_for_review') actions.push(`<button class="btn primary" id="pApprove">Approve</button>`);
  if (p.status === 'approved') actions.push(`<button class="btn primary" id="pDeliver">Deliver to founder</button>`);
  actions.push(`<button class="btn danger" id="pDelete">Delete</button>`);

  view.innerHTML = `
    <div class="row" style="margin-bottom:12px"><a class="small" href="#/projects">← All 63 slots</a></div>
    ${pageHead(p.name, `Slot ${p.slot_no} · ${badge(p.status)}`, actions.join(''))}
    <div class="grid cols-2">
      <div class="card">
        <h3>Brief</h3>
        <div class="pre">${esc(p.brief || '(no brief yet)')}</div>
        ${p.founder_notes ? `<h3 style="margin-top:14px">Founder notes</h3><div class="pre">${esc(p.founder_notes)}</div>` : ''}
        ${p.plan_summary ? `<h3 style="margin-top:14px">Manager plan</h3><div class="pre">${esc(typeof p.plan_summary === 'string' ? p.plan_summary : JSON.stringify(p.plan_summary, null, 2))}</div>` : ''}
      </div>
      <div class="card">
        <h3>Status</h3>
        <div class="row between small"><span class="muted">Plan progress</span><span>${done}/${tasks.length} tasks done</span></div>
        <div class="progress" style="margin-top:8px"><i style="width:${pct}%"></i></div>
        <div class="small muted" style="margin-top:12px">
          <div>Created ${esc(fmtDate(p.created_at))}</div>
          <div>Updated ${esc(fmtDate(p.updated_at))}</div>
          ${p.approved_at ? `<div>Approved ${esc(fmtDate(p.approved_at))} by ${esc(p.approved_by || '')}</div>` : ''}
          ${p.delivered_at ? `<div>Delivered ${esc(fmtDate(p.delivered_at))}</div>` : ''}
        </div>
        <p class="small muted" style="margin:12px 0 0">The founder approves completed work before anything is delivered. Approval writes a signed manifest artifact with every deliverable.</p>
      </div>
    </div>

    <div class="card" style="margin-top:16px">
      <div class="row between"><h3>Tasks</h3><span class="small muted">${tasks.length} planned / run</span></div>
      ${tasks.length ? `<div class="table-wrap"><table class="tbl">
        <thead><tr><th>#</th><th>Task</th><th>Employee</th><th>Kind</th><th>Status</th><th>Outputs</th></tr></thead>
        <tbody>${tasks.map((t) => `
          <tr data-task="${t.id}" style="cursor:pointer">
            <td>${t.id}</td>
            <td><strong>${esc(t.title)}</strong>${t.error ? `<div class="small" style="color:var(--bad)">${esc(String(t.error).slice(0, 120))}</div>` : ''}</td>
            <td>${t.employee_id && t.employee_name ? `<a href="#/employees/${esc(t.employee_id)}">${esc(t.employee_name)}</a>` : esc(t.employee_id || '')}</td>
            <td><span class="small muted">${esc(t.kind)}</span></td>
            <td>${badge(t.status)}</td>
            <td>${t.artifact_count != null ? t.artifact_count : '—'}</td>
          </tr>`).join('')}</tbody></table></div>` : `<div class="empty">No tasks yet. ${p.status === 'intake' ? 'The Manager is picking up this brief.' : 'Use Re-plan to ask the Manager to design the task breakdown.'}</div>`}
    </div>

    <div class="grid cols-2" style="margin-top:16px">
      <div class="card">
        <h3>Deliverables</h3>
        ${arts.length ? `<div class="list">${arts.map((a) => `
          <div class="list-item">
            <div class="li-main"><div class="li-title">${esc(a.filename)}</div><div class="li-sub">${esc(a.mime)} · ${bytes(a.size_bytes)} · ${esc(a.employee_id || '')} · ${esc(fmtDate(a.created_at))}</div></div>
            <div class="li-side row" style="gap:6px"><button class="btn sm" data-prev="${a.id}">Preview</button><a class="btn sm" href="/api/artifacts/${a.id}/download">Download</a></div>
          </div>`).join('')}</div>` : `<div class="empty">No deliverables yet. Employees create real files as tasks complete.</div>`}
      </div>
      <div class="card">
        <h3>Meetings</h3>
        ${meetings.length ? `<div class="list">${meetings.map((m) => `
          <div class="list-item">
            <div class="li-main"><div class="li-title">${esc(m.title)}</div><div class="li-sub">${esc(roomLabel(m.room))} · ${esc(fmtDate(m.starts_at))}</div></div>
            <div class="li-side">${m.active ? badge('active', 'ok') : badge('scheduled')}</div>
          </div>`).join('')}</div>` : `<div class="empty">No meetings for this project.</div>`}
        <div class="divider"></div>
        <h3>Updates</h3>
        ${updates.length ? `<div class="list">${updates.map((u) => `
          <div class="list-item">
            <div class="li-main"><div class="li-title" style="font-weight:500">${esc(u.action || u.kind || 'update')}</div><div class="li-sub">${esc(u.created_at ? fmtDate(u.created_at) : '')}${u.actor ? ' · ' + esc(u.actor) : ''}</div></div>
          </div>`).join('')}</div>` : `<div class="empty">No updates recorded yet.</div>`}
      </div>
    </div>`;

  $$('[data-task]').forEach((r2) => { r2.onclick = (ev) => { if (ev.target.tagName === 'A') return; openTaskModal(Number(r2.dataset.task)); }; });
  $$('[data-prev]').forEach((b) => { b.onclick = () => openArtifactModal(Number(b.dataset.prev)); });

  const replanBtn = $('#pReplan');
  if (replanBtn) replanBtn.onclick = () => {
    const close = openModal('Re-plan project', `
      <form id="rpForm">
        <label class="lbl" for="rpName">Project name</label>
        <input id="rpName" value="${esc(p.name)}" maxlength="160" required>
        <label class="lbl" for="rpBrief">Updated founder notes &amp; brief</label>
        <textarea id="rpBrief" rows="6" maxlength="6000">${esc(p.brief || '')}</textarea>
        <div class="actions" style="margin-top:14px"><button class="btn primary" type="submit" id="rpSave">Send back to Manager</button></div>
      </form>`, true);
    $('#rpForm').addEventListener('submit', async (ev) => {
      ev.preventDefault();
      const btn = $('#rpSave'); btn.disabled = true; btn.textContent = 'Re-planning…';
      try {
        await api(`/api/projects/${p.id}/replan`, { method: 'POST', body: { name: $('#rpName').value.trim(), brief: $('#rpBrief').value.trim() } });
        close(); toast('Project reopened for planning'); renderRoute();
      } catch (e2) { toast(e2.message, true); btn.disabled = false; btn.textContent = 'Send back to Manager'; }
    });
  };

  $('#pEdit').onclick = () => {
    const close = openModal('Edit project', `
      <form id="edForm">
        <label class="lbl" for="edName">Name</label>
        <input id="edName" value="${esc(p.name)}" maxlength="160" required>
        <label class="lbl" for="edBrief">Brief</label>
        <textarea id="edBrief" rows="6" maxlength="6000">${esc(p.brief || '')}</textarea>
        <div class="actions" style="margin-top:14px"><button class="btn primary" type="submit" id="edSave">Save</button></div>
      </form>`, true);
    $('#edForm').addEventListener('submit', async (ev) => {
      ev.preventDefault();
      try { await api(`/api/projects/${p.id}`, { method: 'PATCH', body: { name: $('#edName').value.trim(), brief: $('#edBrief').value.trim() } }); close(); toast('Project updated'); renderRoute(); }
      catch (e2) { toast(e2.message, true); }
    });
  };

  const appBtn = $('#pApprove');
  if (appBtn) appBtn.onclick = () => {
    const close = openModal('Approve project work', `
      <p class="small muted">Approval confirms the founder reviewed the deliverables. A signed manifest listing every deliverable is written as an artifact.</p>
      <label class="lbl" for="apNote">Approval note (optional)</label>
      <textarea id="apNote" rows="4" maxlength="2000" placeholder="e.g. Approved for delivery"></textarea>
      ${arts.length ? `<div class="small muted" style="margin-top:8px">${arts.length} deliverables will be listed in the manifest.</div>` : ''}
      <div class="actions" style="margin-top:14px"><button class="btn primary" id="apSave">Approve</button></div>`);
    $('#apSave').onclick = async () => {
      const btn = $('#apSave'); btn.disabled = true; btn.textContent = 'Approving…';
      try { const r = await api(`/api/projects/${p.id}/approve`, { method: 'POST', body: { note: $('#apNote').value.trim() } }); close(); toast('Approved. Manifest artifact created.'); renderRoute(); }
      catch (e2) { toast(e2.message, true); btn.disabled = false; btn.textContent = 'Approve'; }
    };
  };

  const delBtn = $('#pDeliver');
  if (delBtn) delBtn.onclick = () => {
    const close = openModal('Deliver to founder', `<p class="small muted">This records the approved work as delivered. Nothing leaves the company automatically.</p><div class="actions" style="margin-top:14px"><button class="btn primary" id="dlSave">Mark delivered</button></div>`);
    $('#dlSave').onclick = async () => {
      const btn = $('#dlSave'); btn.disabled = true; btn.textContent = 'Delivering…';
      try { await api(`/api/projects/${p.id}/deliver`, { method: 'POST', body: {} }); close(); toast('Project delivered'); renderRoute(); }
      catch (e2) { toast(e2.message, true); btn.disabled = false; btn.textContent = 'Mark delivered'; }
    };
  };

  $('#pDelete').onclick = () => {
    const close = openModal('Delete project', `<p class="small muted">Delete “${esc(p.name)}”? This removes its tasks, deliverables and meetings from slot ${p.slot_no}.</p><div class="actions" style="margin-top:14px"><button class="btn danger" id="delSave">Delete permanently</button></div>`);
    $('#delSave').onclick = async () => {
      const btn = $('#delSave'); btn.disabled = true; btn.textContent = 'Deleting…';
      try { await api(`/api/projects/${p.id}`, { method: 'DELETE' }); close(); toast('Project deleted'); location.hash = '#/projects'; }
      catch (e2) { toast(e2.message, true); btn.disabled = false; btn.textContent = 'Delete permanently'; }
    };
  };
}

// ---------- deliverables ----------
async function renderDeliverables(view) {
  view.innerHTML = pageHead('Deliverables &amp; file manager', 'Real outputs created by employees: preview, download and audit by project.') + `
    <div class="row" style="margin-bottom:12px"><input type="search" id="delSearch" placeholder="Filter by filename, project, employee…" style="max-width:340px;flex:1 1 200px"></div>
    <div class="card flush" id="delBody"><div class="empty">Loading deliverables…</div></div>`;
  const d = await api('/api/artifacts?limit=300');
  const arts = d.artifacts || [];
  let q = '';
  function paint() {
    const list = arts.filter((a) => {
      if (!q) return true;
      const hay = [a.filename, a.project_name, a.employee_name, a.employee_id, a.mime, a.kind].join(' ').toLowerCase();
      return hay.includes(q);
    });
    const el = $('#delBody');
    if (!el) return;
    el.classList.add('flush');
    el.innerHTML = list.length ? `<div class="table-wrap"><table class="tbl">
      <thead><tr><th>File</th><th>Project</th><th>Employee</th><th>Type</th><th>Size</th><th>Created</th><th></th></tr></thead>
      <tbody>${list.map((a) => `
        <tr>
          <td><strong>${esc(a.filename)}</strong></td>
          <td>${a.project_id ? `<a href="#/projects/${a.project_id}">${esc(a.project_name || '#' + a.project_id)}</a>${a.slot_no ? ` <span class="small muted">SLOT ${a.slot_no}</span>` : ''}` : '<span class="muted">—</span>'}</td>
          <td>${a.employee_id ? `<a href="#/employees/${esc(a.employee_id)}">${esc(a.employee_name || a.employee_id)}</a>` : '—'}</td>
          <td><span class="small muted">${esc(a.mime || '')}</span></td>
          <td class="small">${bytes(a.size_bytes)}</td>
          <td class="small muted">${esc(fmtDate(a.created_at))}</td>
          <td><div class="row" style="gap:6px;justify-content:flex-end"><button class="btn sm" data-prev="${a.id}">Preview</button><a class="btn sm" href="/api/artifacts/${a.id}/download">Download</a></div></td>
        </tr>`).join('')}</tbody></table></div>` : `<div class="empty">${arts.length ? 'No deliverables match this filter.' : 'No deliverables yet. Files created by employees (source code, design assets, documents, QA reports, manifests) appear here.'}</div>`;
    $$('[data-prev]', el).forEach((b) => { b.onclick = () => openArtifactModal(Number(b.dataset.prev)); });
  }
  $('#delSearch').addEventListener('input', (ev) => { q = ev.target.value.trim().toLowerCase(); paint(); });
  paint();
}

// ---------- AI settings (four slots) ----------
async function renderSettings(view) {
  const d = await api('/api/slots');
  const slots = d.slots || [];
  const providers = Object.entries(d.providers || {});

  function statusFor(s) {
    if (s.verified) return pill(`Verified${d.brain_slot === s.slot ? ' · Brain' : ''}`, 'ok');
    if (s.last_test_ok === false) return pill('Last test failed', 'bad');
    return pill('Not verified — run a test', 'warn');
  }

  view.innerHTML = pageHead('AI model connections', 'Four independent API connection slots. Keys stay on the backend (encrypted at rest or injected from environment secrets) — never in the browser, logs or prompts. A slot is only marked verified after a real connection test succeeds.') + `
    ${!d.encryption_configured ? `<div class="notice warn">Server encryption secret is not configured, so stored keys cannot be safely encrypted. Set <code>DATABASE_URL</code>, <code>HQ_MASTER_KEY</code> or <code>HQ_SESSION_SECRET</code> in Settings → Environment variables, or use per-slot environment variables.</div>` : ''}
    <div class="grid cols-2" id="slotCards">
      ${slots.map((s) => `
      <div class="card" data-slot="${s.slot}">
        <div class="row between" style="align-items:flex-start;flex-wrap:wrap;gap:8px">
          <div><h3 style="margin:0">Slot ${s.slot} · ${esc(s.label || '')}</h3><div class="small muted">${esc(s.provider_label || s.provider)}</div></div>
          <div class="row" style="gap:6px;flex-wrap:wrap">${statusFor(s)}</div>
        </div>
        ${s.last_test_at ? `<div class="small muted" style="margin-top:6px">Last test ${esc(fmtDate(s.last_test_at))}: ${esc(s.last_test_message || '')}</div>` : ''}
        <form class="slot-form" data-slot="${s.slot}" style="margin-top:10px">
          <label class="lbl" for="sp-provider-${s.slot}">Provider</label>
          <select id="sp-provider-${s.slot}" name="provider">${providers.map(([k, v]) => `<option value="${esc(k)}" ${k === s.provider ? 'selected' : ''}>${esc((v && v.label) || k)}</option>`).join('')}</select>
          <label class="lbl" for="sp-url-${s.slot}">API base URL</label>
          <input id="sp-url-${s.slot}" name="base_url" value="${esc(s.base_url || '')}" placeholder="https://api.example.com/v1" maxlength="300">
          <label class="lbl" for="sp-model-${s.slot}">Model name</label>
          <input id="sp-model-${s.slot}" name="model" value="${esc(s.model || '')}" placeholder="e.g. your-model-id" maxlength="160">
          <label class="lbl" for="sp-key-${s.slot}">Secret API key ${s.key_configured ? `<span class="small muted">— configured (${esc(s.key_source || '')}${s.key_env ? ', env ' + esc(s.key_env) : ''})</span>` : '<span class="small muted">— not configured</span>'}</label>
          <input id="sp-key-${s.slot}" name="api_key" type="password" autocomplete="off" placeholder="${s.key_configured ? '•••••••• (leave blank to keep)' : 'Paste API key — stored encrypted on the backend'}">
          <div class="row" style="margin-top:10px;gap:8px;flex-wrap:wrap">
            <label class="row small" style="gap:6px;margin:0"><input type="checkbox" name="enabled" ${s.enabled ? 'checked' : ''}> Enabled</label>
          </div>
          <div class="actions" style="margin-top:12px;flex-wrap:wrap">
            <button class="btn" type="submit" data-act="save">Save settings</button>
            <button class="btn" type="button" data-act="key">Save key</button>
            ${s.key_source === 'stored' ? `<button class="btn danger" type="button" data-act="clearkey">Clear stored key</button>` : ''}
            <button class="btn primary" type="button" data-act="test">Test connection</button>
            ${d.brain_slot !== s.slot ? `<button class="btn" type="button" data-act="brain">Use for Brain</button>` : `<span class="badge dark">Brain slot</span>`}
          </div>
          <div data-res="${s.slot}" style="margin-top:10px"></div>
        </form>
      </div>`).join('')}
    </div>
    <div class="card" style="margin-top:16px">
      <h3>How slots work</h3>
      <ul class="small muted" style="margin:8px 0 0;padding-left:18px;line-height:1.7">
        <li>Each employee is assigned one of these four slots; different employees and departments can run different models at the same time.</li>
        <li>Slots support OpenAI-compatible APIs plus provider-specific adapters (Anthropic, Google Gemini).</li>
        <li>Environment secrets <code>AI_SLOT_1_API_KEY</code> … <code>AI_SLOT_4_API_KEY</code> take precedence over keys stored in the database.</li>
        <li>“Verified” means the backend made a real successful model call through this slot. If the key, model or URL changes, verification resets until you test again.</li>
      </ul>
    </div>`;

  $$('.slot-form', view).forEach((formEl) => {
    const slot = Number(formEl.dataset.slot);
    const res = $(`[data-res="${slot}"]`, formEl);
    const showNotice = (text, tone) => { res.innerHTML = `<div class="notice ${tone}">${esc(text)}</div>`; };

    formEl.addEventListener('submit', async (ev) => {
      ev.preventDefault();
      const fd = new FormData(formEl);
      try {
        await api(`/api/slots/${slot}`, { method: 'PUT', body: {
          provider: fd.get('provider'), base_url: String(fd.get('base_url') || '').trim(),
          model: String(fd.get('model') || '').trim(), enabled: Boolean(fd.get('enabled')),
        } });
        toast(`Slot ${slot} saved — test the connection to verify it`);
        state.boot = await api('/api/bootstrap'); updateTopRight();
        renderRoute();
      } catch (e2) { showNotice(e2.message, 'bad'); }
    });

    $(`[data-act="key"]`, formEl).addEventListener('click', async () => {
      const keyInput = $(`#sp-key-${slot}`, formEl);
      const key = keyInput.value.trim();
      if (!key) { showNotice('Paste an API key first.', 'warn'); return; }
      try { await api(`/api/slots/${slot}/key`, { method: 'POST', body: { api_key: key } }); toast(`Key stored for slot ${slot}`); renderRoute(); }
      catch (e2) { showNotice(e2.message, 'bad'); }
    });

    const clearBtn = $(`[data-act="clearkey"]`, formEl);
    if (clearBtn) clearBtn.addEventListener('click', async () => {
      try { await api(`/api/slots/${slot}/key`, { method: 'POST', body: { api_key: '' } }); toast(`Stored key cleared for slot ${slot}`); renderRoute(); }
      catch (e2) { showNotice(e2.message, 'bad'); }
    });

    $(`[data-act="test"]`, formEl).addEventListener('click', async (ev) => {
      const btn = ev.currentTarget; btn.disabled = true; btn.textContent = 'Testing…';
      res.innerHTML = `<div class="notice">Making a real test request to the provider…</div>`;
      try {
        const r = await api(`/api/slots/${slot}/test`, { method: 'POST', body: {} });
        const msg = `Connection verified in ${r.latency_ms != null ? r.latency_ms + ' ms' : 'a real call'}${r.model ? ' · model ' + r.model : ''}.`;
        showNotice(msg, 'ok');
        toast(msg);
        state.boot = await api('/api/bootstrap'); updateTopRight();
        // refresh badges without wiping the notice
        const fresh = await api('/api/slots');
        const fs = (fresh.slots || []).find((x) => x.slot === slot);
        if (fs) {
          const card = formEl.closest('.card');
          const pillBox = $('.row', $('.row.between', card));
          if (pillBox) pillBox.innerHTML = statusFor(fs);
        }
      } catch (e2) {
        showNotice(e2.message, 'bad');
      } finally { btn.disabled = false; btn.textContent = 'Test connection'; }
    });

    const brainBtn = $(`[data-act="brain"]`, formEl);
    if (brainBtn) brainBtn.addEventListener('click', async () => {
      try { await api('/api/brain/slot', { method: 'PUT', body: { slot } }); toast(`Brain now uses slot ${slot}`); state.boot = await api('/api/bootstrap'); updateTopRight(); renderRoute(); }
      catch (e2) { showNotice(e2.message, 'bad'); }
    });
  });
}

// ---------- activity & audit ----------
async function renderActivity(view) {
  let tab = 'activity';
  let entriesA = []; let entriesU = [];
  view.innerHTML = pageHead('Activity &amp; audit log', 'Every task log line and every owner/manager action recorded by the backend.',
    `<button class="btn sm" id="actRefresh">Refresh</button>`) + `
    <div class="chips" id="actTabs" style="margin-bottom:12px"><button class="chip active" data-tab="activity">Task activity</button><button class="chip" data-tab="audit">Audit log</button></div>
    <div class="card flush" id="actBody"><div class="empty">Loading…</div></div>`;

  function paint() {
    const el = $('#actBody');
    if (!el) return;
    if (tab === 'activity') {
      el.innerHTML = entriesA.length ? `<div class="log" style="padding:14px">${entriesA.map((a) => `
        <div class="log-line"><span class="log-t">${esc(fmtDate(a.created_at))}</span><span class="log-l ${esc(a.level || 'info')}">${esc(String(a.level || 'info').toUpperCase())}</span><span class="log-m"><strong>${esc(a.employee_name || a.employee_id || '')}</strong> · ${esc(a.message)}${a.project_id ? ` <a href="#/projects/${a.project_id}">slot ${a.slot_no || ''} ${esc(a.project_name || 'project')}</a>` : ''}${a.task_id ? ` <span class="muted">task #${a.task_id}</span>` : ''}</span></div>`).join('')}</div>` : `<div class="empty">No activity recorded yet.</div>`;
    } else {
      el.innerHTML = entriesU.length ? `<div class="table-wrap"><table class="tbl">
        <thead><tr><th>When</th><th>Actor</th><th>Action</th><th>Entity</th><th>Detail</th></tr></thead>
        <tbody>${entriesU.map((u) => `<tr>
          <td class="small muted">${esc(fmtDate(u.created_at))}</td>
          <td>${esc(u.actor || '')}</td>
          <td><code>${esc(u.action || '')}</code></td>
          <td class="small">${esc(u.entity || '')}${u.entity_id ? ' #' + esc(u.entity_id) : ''}</td>
          <td class="small muted"><code style="white-space:pre-wrap">${esc(u.detail ? JSON.stringify(u.detail).slice(0, 220) : '')}</code></td>
        </tr>`).join('')}</tbody></table></div>` : `<div class="empty">No audit entries yet.</div>`;
    }
  }
  async function load() {
    const [a, u] = await Promise.all([api('/api/activity?limit=200'), api('/api/audit?limit=200')]);
    entriesA = a.entries || []; entriesU = u.entries || [];
    paint();
  }
  $$('#actTabs .chip').forEach((c) => { c.onclick = () => { tab = c.dataset.tab; $$('#actTabs .chip').forEach((x) => x.classList.toggle('active', x === c)); paint(); }; });
  $('#actRefresh').onclick = () => load().then(() => toast('Refreshed')).catch((e) => toast(e.message, true));
  await load();
  every(8000, load);
}

// ---------- administration ----------
async function renderAdmin(view) {
  const d = await api('/api/admin');
  const c = d.counts || {};
  const counts = Object.entries(c);
  view.innerHTML = pageHead('Company administration', 'Backend health, configuration status, database counts and owner controls.',
    `<button class="btn sm" id="admRefresh">Refresh</button>`) + `
    <div class="grid cols-2">
      <div class="card">
        <h3>Configuration status</h3>
        <div class="list">
          <div class="list-item"><div class="li-main"><div class="li-title">Owner access code</div><div class="li-sub">HQ_OWNER_CODE</div></div><div class="li-side">${d.owner_code_configured ? badge('configured', 'ok') : badge('missing', 'bad')}</div></div>
          <div class="list-item"><div class="li-main"><div class="li-title">Database</div><div class="li-sub">PostgreSQL via DATABASE_URL</div></div><div class="li-side">${d.db && d.db.connected ? badge('connected', 'ok') : badge('disconnected', 'bad')}</div></div>
          <div class="list-item"><div class="li-main"><div class="li-title">Key encryption</div><div class="li-sub">HQ_MASTER_KEY / HQ_SESSION_SECRET / DATABASE_URL</div></div><div class="li-side">${d.encryption_configured ? badge('enabled', 'ok') : badge('disabled', 'warn')}</div></div>
          <div class="list-item"><div class="li-main"><div class="li-title">Background worker</div><div class="li-sub">${esc(JSON.stringify(d.worker || {}))}</div></div><div class="li-side">${badge('running', 'ok')}</div></div>
          <div class="list-item"><div class="li-main"><div class="li-title">Runtime</div><div class="li-sub">Node ${esc(d.node || '')} · uptime ${esc(Math.round(d.uptime_seconds || 0))}s</div></div><div class="li-side"></div></div>
        </div>
        ${!d.owner_code_configured ? `<div class="notice bad" style="margin-top:10px">Owner access code is not set. Configure <code>HQ_OWNER_CODE</code> in Settings → Environment variables.</div>` : ''}
        ${d.db && !d.db.connected ? `<div class="notice bad" style="margin-top:10px">${esc(d.db.error || 'Database not connected')}</div>` : ''}
      </div>
      <div class="card">
        <h3>Database counts (persisted)</h3>
        <div class="grid cols-3">
          ${counts.map(([k, v]) => `<div class="stat" style="box-shadow:none;border:1px solid var(--line)"><div class="stat-label">${esc(k.replace(/_/g, ' '))}</div><div class="stat-value" style="font-size:22px">${esc(typeof v === 'number' ? v : JSON.stringify(v))}</div></div>`).join('')}
        </div>
      </div>
    </div>

    <div class="grid cols-2" style="margin-top:16px">
      <div class="card">
        <h3>Model slots</h3>
        <div class="table-wrap"><table class="tbl">
          <thead><tr><th>Slot</th><th>Provider</th><th>Model</th><th>Key</th><th>Status</th></tr></thead>
          <tbody>${(d.slots || []).map((s) => `<tr>
            <td>${s.slot}</td><td>${esc(s.provider)}</td><td>${esc(s.model || '—')}</td>
            <td class="small">${s.key_configured ? esc(s.key_source || 'configured') : '—'}</td>
            <td>${s.verified ? badge('verified', 'ok') : badge('unverified', 'warn')}</td>
          </tr>`).join('')}</tbody></table></div>
        <div class="actions" style="margin-top:12px"><a class="btn sm" href="#/settings">Open AI settings</a></div>
      </div>
      <div class="card">
        <h3>Settings store</h3>
        <div class="list">${(d.settings || []).map((s) => `<div class="list-item"><div class="li-main"><div class="li-title">${esc(s.key)}</div><div class="li-sub">${esc(fmtDate(s.updated_at))}</div></div><div class="li-side small muted"><code>${esc(JSON.stringify(s.value).slice(0, 80))}</code></div></div>`).join('') || '<div class="empty">No settings stored.</div>'}</div>
        <div class="divider"></div>
        <h3>Owner controls</h3>
        <div class="actions">
          <button class="btn danger" id="revokeBtn">Revoke all owner sessions</button>
          <button class="btn" id="admSignOut">Sign out</button>
        </div>
        <p class="small muted" style="margin:10px 0 0">Revoking sessions signs out every browser, including this one. You will need your owner access code again.</p>
      </div>
    </div>`;

  $('#admRefresh').onclick = () => renderRoute();
  $('#admSignOut').onclick = signOut;
  $('#revokeBtn').onclick = async () => {
    try { const r = await api('/api/admin/sessions/revoke', { method: 'POST', body: {} }); toast(`Revoked ${r.revoked != null ? r.revoked : ''} session(s)`); state.loginShown = false; state.status = { ...(state.status || {}), authenticated: false }; showLogin(); }
    catch (e) { toast(e.message, true); }
  };
}

// ---------- boot ----------
async function boot() {
  try {
    let st;
    try {
      const r = await fetch('/api/auth/status', { credentials: 'same-origin' });
      st = await r.json();
    } catch (_) {
      app.innerHTML = `<div class="login-wrap"><div class="login-card"><div class="notice bad">Could not reach the server. Check that it is running and reload.</div></div></div>`;
      return;
    }
    state.status = st;
    if (!st.authenticated) { showLogin(); return; }
    state.loginShown = false;
    try {
      state.boot = await api('/api/bootstrap');
    } catch (e) {
      if (e.status === 401) return;
      app.innerHTML = `<div class="login-wrap"><div class="login-card"><div class="notice bad">${esc(e.message)}</div><button class="btn primary block" id="retryBoot">Retry</button></div></div>`;
      const b = $('#retryBoot'); if (b) b.onclick = () => boot();
      return;
    }
    renderShell();
    // replaceState (not location.hash) avoids firing an extra onhashchange render
    // while boot() also calls renderRoute() directly.
    if (!location.hash) history.replaceState(null, '', '#/dashboard');
    await renderRoute();
  } catch (e) {
    app.innerHTML = `<div class="login-wrap"><div class="login-card"><div class="notice bad">${esc(e.message || 'Failed to start')}</div></div></div>`;
  }
}

boot();
