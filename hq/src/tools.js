'use strict';
// Real employee tools: workspace files, web sources, handovers, meetings, QA checks, video rendering.
const dns = require('dns').promises;
const net = require('net');
const os = require('os');
const path = require('path');
const fs = require('fs/promises');
const { execFile } = require('child_process');
const { query } = require('./db');
const { checkArtifact, checkJavaScriptSyntax } = require('./checks');

const MAX_FILE_BYTES = 2 * 1024 * 1024;

const MIME = {
  '.html': 'text/html', '.htm': 'text/html', '.css': 'text/css', '.js': 'text/javascript', '.mjs': 'text/javascript',
  '.json': 'application/json', '.md': 'text/markdown', '.txt': 'text/plain', '.csv': 'text/csv', '.svg': 'image/svg+xml',
  '.xml': 'application/xml', '.py': 'text/x-python', '.sh': 'text/x-shellscript', '.yml': 'text/yaml', '.yaml': 'text/yaml',
  '.mp4': 'video/mp4', '.webm': 'video/webm', '.png': 'image/png', '.jpg': 'image/jpeg', '.zip': 'application/zip',
};

function mimeFor(name) {
  return MIME[path.extname(String(name)).toLowerCase()] || 'application/octet-stream';
}

function safePath(input, employeeId) {
  let p = String(input || '').trim().replace(/\\/g, '/').replace(/^\/+/, '');
  p = p.split('/').filter((seg) => seg && seg !== '.' && seg !== '..').join('/');
  if (!p) p = 'untitled.txt';
  if (!p.startsWith(employeeId + '/')) p = employeeId + '/' + p;
  return p.slice(0, 180);
}

async function createArtifact({ projectId, taskId, employeeId, filename, content, mime, meta, data }) {
  const buf = data || Buffer.from(String(content || ''), 'utf8');
  const name = safePath(filename, employeeId || 'EMP-000');
  const mimeType = mime || mimeFor(name);
  const textContent = data ? null : String(content || '');
  const res = await query(
    `INSERT INTO artifacts (project_id, task_id, employee_id, filename, mime, size_bytes, content, data, meta)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9::jsonb) RETURNING id, filename, size_bytes, created_at`,
    [projectId || null, taskId || null, employeeId || null, name, mimeType, buf.length, textContent, buf, JSON.stringify(meta || {})]
  );
  return { id: Number(res.rows[0].id), filename: res.rows[0].filename, size: buf.length, mime: mimeType };
}

async function readArtifact(id) {
  const res = await query('SELECT id, filename, mime, size_bytes, content, employee_id, project_id, task_id, meta, created_at FROM artifacts WHERE id=$1', [id]);
  return res.rows[0] || null;
}

async function listProjectArtifacts(projectId) {
  const res = await query('SELECT id, filename, mime, size_bytes, employee_id, task_id, created_at FROM artifacts WHERE project_id=$1 ORDER BY id DESC LIMIT 60', [projectId]);
  return res.rows;
}

function isPrivateAddress(ip) {
  if (!ip) return true;
  if (net.isIPv4(ip)) {
    const [a, b] = ip.split('.').map(Number);
    return a === 0 || a === 10 || a === 127 || (a === 169 && b === 254) || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168) || a >= 224;
  }
  if (net.isIPv6(ip)) {
    const v = ip.toLowerCase();
    return v === '::1' || v === '::' || v.startsWith('fc') || v.startsWith('fd') || v.startsWith('fe80') || v.startsWith('::ffff:127') || v.startsWith('::ffff:10') || v.startsWith('::ffff:192.168');
  }
  return true;
}

async function assertPublicUrl(raw) {
  let u;
  try { u = new URL(raw); } catch (_) { throw new Error('Invalid URL.'); }
  if (!/^https?:$/.test(u.protocol)) throw new Error('Only http(s) URLs are allowed.');
  const host = u.hostname.toLowerCase();
  if (host === 'localhost' || host.endsWith('.local') || host.endsWith('.internal') || host.endsWith('.localhost')) throw new Error('Private hosts are not allowed.');
  if (net.isIP(host) && isPrivateAddress(host)) throw new Error('Private addresses are not allowed.');
  if (!net.isIP(host)) {
    const addrs = await dns.lookup(host, { all: true }).catch(() => []);
    if (!addrs.length) throw new Error('Could not resolve host.');
    if (addrs.some((a) => isPrivateAddress(a.address))) throw new Error('Host resolves to a private address.');
  }
  return u;
}

function htmlToText(html) {
  const titleMatch = html.match(/<title[^>]*>([\s\S]*?)<\/title>/i);
  const body = html
    .replace(/<script[\s\S]*?<\/script>/gi, ' ')
    .replace(/<style[\s\S]*?<\/style>/gi, ' ')
    .replace(/<noscript[\s\S]*?<\/noscript>/gi, ' ')
    .replace(/<\/(p|div|h[1-6]|li|tr|section|article|br)>/gi, '\n')
    .replace(/<[^>]+>/g, ' ')
    .replace(/&nbsp;/g, ' ')
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/[ \t]+/g, ' ')
    .replace(/\n\s*\n\s*\n+/g, '\n\n')
    .trim();
  return { title: titleMatch ? titleMatch[1].trim().slice(0, 200) : '', text: body.slice(0, 20000) };
}

async function fetchUrl(raw) {
  let url = raw;
  for (let hop = 0; hop < 4; hop++) {
    const u = await assertPublicUrl(url);
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), 15000);
    let res;
    try {
      res = await fetch(u.toString(), {
        redirect: 'manual',
        signal: ctrl.signal,
        headers: { 'user-agent': 'AI-Company-HQ/1.0 (+research agent)', accept: 'text/html,application/xhtml+xml,text/plain,application/json;q=0.8,*/*;q=0.5' },
      });
    } finally { clearTimeout(timer); }
    if ([301, 302, 303, 307, 308].includes(res.status)) {
      const loc = res.headers.get('location');
      if (!loc) throw new Error('Redirect without Location header.');
      url = new URL(loc, u).toString();
      continue;
    }
    const contentType = res.headers.get('content-type') || '';
    const rawText = (await res.text()).slice(0, 400000);
    if (!res.ok) return { ok: false, url: u.toString(), status: res.status, error: `HTTP ${res.status}` };
    if (contentType.includes('json')) {
      return { ok: true, url: u.toString(), status: res.status, contentType, text: rawText.slice(0, 16000), title: '' };
    }
    const parsed = contentType.includes('html') || /<html/i.test(rawText) ? htmlToText(rawText) : { title: '', text: rawText.slice(0, 20000) };
    return { ok: true, url: u.toString(), status: res.status, contentType, title: parsed.title, text: parsed.text.slice(0, 16000) };
  }
  throw new Error('Too many redirects.');
}

function decodeEntities(s) {
  return s.replace(/&amp;/g, '&').replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&#x27;|&#39;/g, "'").replace(/&nbsp;/g, ' ');
}

async function webSearch(rawQuery, ctx) {
  const q = String(rawQuery || '').slice(0, 300);
  if (!q.trim()) return { ok: false, error: 'Empty search query.' };
  const urls = [
    'https://html.duckduckgo.com/html/?q=' + encodeURIComponent(q),
    'https://lite.duckduckgo.com/lite/?q=' + encodeURIComponent(q),
  ];
  let lastErr = null;
  for (const url of urls) {
    try {
      const u = await assertPublicUrl(url);
      const ctrl = new AbortController();
      const timer = setTimeout(() => ctrl.abort(), 15000);
      const res = await fetch(u.toString(), { signal: ctrl.signal, headers: { 'user-agent': 'Mozilla/5.0 (compatible; AI-Company-HQ/1.0)', accept: 'text/html' } });
      clearTimeout(timer);
      if (!res.ok) { lastErr = 'Search endpoint returned HTTP ' + res.status; continue; }
      const html = await res.text();
      const results = [];
      const anchorRe = /<a[^>]+class="[^"]*result__a[^"]*"[^>]+href="([^"]+)"[^>]*>([\s\S]*?)<\/a>/g;
      let m;
      while ((m = anchorRe.exec(html)) && results.length < 8) {
        let href = decodeEntities(m[1]);
        const title = decodeEntities(m[2].replace(/<[^>]+>/g, '')).trim();
        try {
          const parsed = new URL(href, 'https://duckduckgo.com');
          const uddg = parsed.searchParams.get('uddg');
          if (uddg) href = decodeURIComponent(uddg);
          else if (parsed.hostname.endsWith('duckduckgo.com')) continue;
        } catch (_) { continue; }
        results.push({ title, url: href });
      }
      if (results.length) {
        if (ctx && Array.isArray(ctx.sources)) results.forEach((r) => ctx.sources.push(r));
        return { ok: true, query: q, results, note: 'Search results are real links from DuckDuckGo HTML; open them with fetch_url and cite only what you actually read.' };
      }
      lastErr = 'No parseable results (search endpoint may be blocking automated access).';
    } catch (err) {
      lastErr = err.message;
    }
  }
  return { ok: false, query: q, error: lastErr || 'Web search unavailable.' };
}

function toolError(message) {
  return { ok: false, error: message };
}

async function pickAssistant(employeeId, department) {
  const res = await query(
    `SELECT e.id, e.name, e.role, e.department,
       (SELECT count(*)::int FROM tasks t WHERE t.employee_id=e.id AND t.status IN ('queued','running','waiting')) AS load
     FROM employees e
     WHERE e.department=$2 AND e.id<>$1 AND e.is_manager=false
     ORDER BY load ASC, e.seq ASC LIMIT 1`,
    [employeeId, department]
  );
  return res.rows[0] || null;
}

// ---------- Tool schemas (sent to the model) ----------
const DEFINITIONS = {
  write_file: {
    name: 'write_file',
    description: 'Create or overwrite a real file in your isolated workspace. Returns the stored artifact id. Use this for every deliverable.',
    parameters: {
      type: 'object',
      properties: {
        path: { type: 'string', description: 'Relative path, e.g. index.html or brand/tokens.css' },
        content: { type: 'string', description: 'Full file content' },
      },
      required: ['path', 'content'],
    },
  },
  read_file: {
    name: 'read_file',
    description: 'Read a file from your workspace (by path) or any project artifact (by artifact_id).',
    parameters: {
      type: 'object',
      properties: {
        path: { type: 'string' },
        artifact_id: { type: 'number' },
        project_artifact: { type: 'boolean', description: 'Set true to read an artifact produced by another employee in this project' },
      },
    },
  },
  fetch_url: {
    name: 'fetch_url',
    description: 'Fetch a real public web page and return its readable text. Use only URLs you actually fetched in citations.',
    parameters: {
      type: 'object',
      properties: { url: { type: 'string' } },
      required: ['url'],
    },
  },
  web_search: {
    name: 'web_search',
    description: 'Search the public web and return real result links. Open promising links with fetch_url before citing them.',
    parameters: {
      type: 'object',
      properties: { query: { type: 'string' } },
      required: ['query'],
    },
  },
  request_assistance: {
    name: 'request_assistance',
    description: 'Hand a focused sub-question to another specialist employee. The request becomes a real queued task for them; you resume when they finish.',
    parameters: {
      type: 'object',
      properties: {
        department: { type: 'string', description: 'Target department (when you do not know an employee id)' },
        employee_id: { type: 'string', description: 'Target employee id, e.g. EMP-035' },
        title: { type: 'string' },
        question: { type: 'string' },
      },
      required: ['title', 'question'],
    },
  },
  create_meeting: {
    name: 'create_meeting',
    description: 'Schedule a real meeting. Attendees walk to the meeting room in the 3D headquarters while it is active.',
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
  run_code_check: {
    name: 'run_code_check',
    description: 'Run a real syntax/validation check on a file you produced (JavaScript via node --check, Python via py_compile, JSON parse, HTML/SVG structure).',
    parameters: {
      type: 'object',
      properties: { artifact_id: { type: 'number' }, path: { type: 'string' } },
    },
  },
  run_artifact_check: {
    name: 'run_artifact_check',
    description: 'QA tool: run real automated checks on a project artifact (HTML structure, inline script syntax, image alt text, SVG balance, JSON/CSS validation) and get measured evidence.',
    parameters: {
      type: 'object',
      properties: { artifact_id: { type: 'number' } },
      required: ['artifact_id'],
    },
  },
  render_video: {
    name: 'render_video',
    description: 'Render a real MP4 slideshow with ffmpeg from titled scenes. Returns a downloadable video artifact. Fails clearly if ffmpeg is unavailable.',
    parameters: {
      type: 'object',
      properties: {
        title: { type: 'string' },
        scenes: {
          type: 'array',
          items: {
            type: 'object',
            properties: { heading: { type: 'string' }, text: { type: 'string' }, seconds: { type: 'number' } },
            required: ['text'],
          },
        },
      },
      required: ['title', 'scenes'],
    },
  },
};

function toolDefsFor(employee) {
  return (employee.tools || []).filter((n) => DEFINITIONS[n]).map((n) => DEFINITIONS[n]);
}

// ---------- Tool execution ----------
async function executeTool(name, args, ctx) {
  const { employee, task, project, sources } = ctx;
  const log = ctx.log || (() => {});
  try {
    switch (name) {
      case 'write_file': {
        const rel = safePath(args.path, employee.id);
        const content = typeof args.content === 'string' ? args.content : JSON.stringify(args.content || '', null, 2);
        const bytes = Buffer.byteLength(content, 'utf8');
        if (bytes > MAX_FILE_BYTES) return toolError('File too large (max 2 MB).');
        if (!content.trim()) return toolError('Refusing to write an empty file.');
        const art = await createArtifact({ projectId: project && project.id, taskId: task.id, employeeId: employee.id, filename: rel, content, meta: { written_by: employee.id } });
        log(`write_file → ${rel} (${bytes} bytes, artifact #${art.id})`);
        return { ok: true, artifact_id: art.id, path: rel, bytes };
      }
      case 'read_file': {
        let row = null;
        if (args.artifact_id) {
          row = await readArtifact(Number(args.artifact_id));
          if (!row) return toolError('Artifact not found.');
          if (row.employee_id !== employee.id && !(project && row.project_id === project.id)) return toolError('Artifact is outside your workspace.');
        } else {
          const rel = safePath(args.path, employee.id);
          const res = await query('SELECT * FROM artifacts WHERE filename=$1 ORDER BY id DESC LIMIT 1', [rel]);
          row = res.rows[0] || null;
          if (!row) return toolError('No file at ' + rel + ' yet.');
        }
        return { ok: true, artifact_id: Number(row.id), path: row.filename, content: (row.content || '').slice(0, 30000), bytes: row.size_bytes, truncated: (row.content || '').length > 30000 };
      }
      case 'fetch_url': {
        const r = await fetchUrl(args.url);
        if (r.ok) sources.push({ url: r.url, title: r.title || r.url, fetched_at: new Date().toISOString() });
        log(`fetch_url ${args.url} → ${r.ok ? 'ok' : 'failed'} (${r.url})`);
        return r;
      }
      case 'web_search': {
        const r = await webSearch(args.query, ctx);
        log(`web_search "${String(args.query).slice(0, 80)}" → ${r.ok ? r.results.length + ' results' : 'failed'}`);
        return r;
      }
      case 'request_assistance': {
        let targetId = args.employee_id;
        let target = null;
        if (targetId) {
          const r = await query('SELECT id, name, role, department FROM employees WHERE id=$1 AND id<>$2', [targetId, employee.id]);
          target = r.rows[0] || null;
        } else if (args.department) {
          target = await pickAssistant(employee.id, args.department);
        }
        if (!target) return toolError('No available specialist found for that request.');
        const assist = await query(
          `INSERT INTO tasks (project_id, employee_id, created_by, kind, title, instructions, priority, parent_task_id, requestor_task_id)
           VALUES ($1,$2,$3,'assist',$4,$5,2,$6,$6) RETURNING id`,
          [task.project_id || null, target.id, employee.id, String(args.title).slice(0, 200),
            `Assistance requested by ${employee.name} (${employee.id}) on task #${task.id}:\n${String(args.question).slice(0, 2500)}`, task.id]
        );
        const assistId = Number(assist.rows[0].id);
        await query('UPDATE tasks SET status=$2, depends_on=array_append(depends_on,$3), updated_at=now() WHERE id=$1', [task.id, 'waiting', assistId]);
        log(`request_assistance → ${target.name} (${target.id}) task #${assistId}`);
        return { ok: true, assist_task_id: assistId, assigned_to: target.id, assigned_name: target.name, note: 'Your task is paused until the assistance task finishes, then you will be resumed automatically.' };
      }
      case 'create_meeting': {
        const ids = Array.isArray(args.employee_ids) ? args.employee_ids.filter((x) => /^EMP-\d{3}$/.test(String(x))).slice(0, 20) : [];
        if (!ids.length) return toolError('At least one valid employee_id is required.');
        const startMin = Math.max(0, Math.min(1440, Number(args.starts_in_minutes) || 2));
        const dur = Math.max(5, Math.min(240, Number(args.duration_minutes) || 30));
        const room = ['meeting_a', 'meeting_b', 'meeting_c', 'manager_office'].includes(args.room) ? args.room : 'meeting_a';
        const ins = await query(
          `INSERT INTO meetings (title, project_id, room, starts_at, ends_at, created_by)
           VALUES ($1,$2,$3, now() + ($4 || ' minutes')::interval, now() + ($5 || ' minutes')::interval, $6) RETURNING id, starts_at, ends_at`,
          [String(args.title).slice(0, 200), task.project_id || null, room, String(startMin), String(startMin + dur), employee.id]
        );
        for (const id of ids) {
          await query('INSERT INTO meeting_attendees (meeting_id, employee_id) VALUES ($1,$2) ON CONFLICT DO NOTHING', [ins.rows[0].id, id]).catch(() => {});
        }
        log(`create_meeting "${String(args.title).slice(0, 80)}" → ${room} with ${ids.length} attendees`);
        return { ok: true, meeting_id: Number(ins.rows[0].id), room, starts_at: ins.rows[0].starts_at };
      }
      case 'run_code_check': {
        let row = null;
        if (args.artifact_id) row = await readArtifact(Number(args.artifact_id));
        else if (args.path) {
          const rel = safePath(args.path, employee.id);
          const res = await query('SELECT * FROM artifacts WHERE filename=$1 ORDER BY id DESC LIMIT 1', [rel]);
          row = res.rows[0] || null;
        }
        if (!row) return toolError('Artifact not found.');
        if (row.employee_id !== employee.id && !(project && row.project_id === project.id)) return toolError('Artifact is outside your workspace.');
        const result = await checkArtifact({ filename: row.filename, content: row.content || '' });
        log(`run_code_check ${row.filename} → ${result.summary}`);
        return { ok: result.passed, artifact_id: Number(row.id), filename: row.filename, ...result };
      }
      case 'run_artifact_check': {
        const row = await readArtifact(Number(args.artifact_id));
        if (!row) return toolError('Artifact not found.');
        if (project && row.project_id && row.project_id !== project.id) return toolError('Artifact belongs to a different project.');
        if (!row.content) return toolError('Artifact has no text content to check (binary file).');
        const result = await checkArtifact({ filename: row.filename, content: row.content });
        log(`run_artifact_check #${row.id} ${row.filename} → ${result.summary}`);
        return { ok: result.passed, artifact_id: Number(row.id), filename: row.filename, ...result };
      }
      case 'render_video':
        return await renderVideo(args, ctx);
      default:
        return toolError('Unknown tool: ' + name);
    }
  } catch (err) {
    log('tool error ' + name + ': ' + err.message, 'error');
    return toolError(err.message || String(err));
  }
}

async function findFont() {
  const candidates = [
    '/usr/share/fonts/truetype/dejavu/DejaVuSans.ttf',
    '/usr/share/fonts/dejavu/DejaVuSans.ttf',
    '/usr/share/fonts/TTF/DejaVuSans.ttf',
    '/usr/share/fonts/truetype/liberation/LiberationSans-Regular.ttf',
  ];
  for (const c of candidates) {
    try { await fs.access(c); return c; } catch (_) {}
  }
  return null;
}

async function ffmpegAvailable() {
  return new Promise((resolve) => {
    execFile('ffmpeg', ['-version'], { timeout: 5000 }, (err, stdout) => resolve(!err && /ffmpeg version/i.test(String(stdout || ''))));
  });
}

async function renderVideo(args, ctx) {
  const { employee, task, project } = ctx;
  const scenes = (Array.isArray(args.scenes) ? args.scenes : []).slice(0, 8)
    .map((s) => ({ heading: String(s.heading || '').slice(0, 80), text: String(s.text || '').slice(0, 400), seconds: Math.max(2, Math.min(20, Number(s.seconds) || 4)) }));
  if (!scenes.length) return toolError('render_video needs at least one scene.');
  if (!(await ffmpegAvailable())) return toolError('ffmpeg is not available in this runtime, so no video file was produced. Presentation slides and storyboards can still be delivered as HTML/SVG.');
  const font = await findFont();
  if (!font) return toolError('No font available for ffmpeg drawtext rendering.');
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'hq-video-'));
  const total = scenes.reduce((a, s) => a + s.seconds, 0);
  try {
    const filters = [];
    let t = 0;
    for (let i = 0; i < scenes.length; i++) {
      const s = scenes[i];
      const file = path.join(dir, `s${i}.txt`);
      await fs.writeFile(file, (s.heading ? s.heading + '\n' : '') + s.text, 'utf8');
      const esc = file.replace(/\\/g, '/').replace(/:/g, '\\:');
      const enable = `between(t,${t.toFixed(2)},${(t + s.seconds).toFixed(2)})`;
      filters.push(`drawtext=fontfile=${font}:textfile='${esc}':fontcolor=white:fontsize=42:line_spacing=14:x=(w-text_w)/2:y=(h-text_h)/2:enable='${enable}'`);
      t += s.seconds;
    }
    const out = path.join(dir, 'out.mp4');
    const argsFfmpeg = [
      '-y', '-f', 'lavfi', '-i', `color=c=0x0f172a:s=1280x720:d=${total}`,
      '-vf', filters.join(','), '-c:v', 'libx264', '-preset', 'veryfast', '-pix_fmt', 'yuv420p', '-r', '24', '-movflags', '+faststart', out,
    ];
    const encode = await new Promise((resolve) => execFile('ffmpeg', argsFfmpeg, { timeout: 60000, maxBuffer: 4 * 1024 * 1024 }, (err, stdout, stderr) => resolve({ ok: !err, err: err && err.message, stderr: String(stderr || '') })));
    if (!encode.ok) {
      ctx.log('render_video ffmpeg failed: ' + String(encode.stderr).split('\n').slice(-3).join(' '), 'error');
      return toolError('ffmpeg render failed: ' + String(encode.stderr).split('\n').slice(-2).join(' ').slice(0, 300));
    }
    const buf = await fs.readFile(out);
    if (!buf.length) return toolError('ffmpeg produced an empty file.');
    const safeTitle = String(args.title || 'video').replace(/[^a-zA-Z0-9_-]+/g, '-').slice(0, 60) || 'video';
    const art = await createArtifact({
      projectId: project && project.id, taskId: task.id, employeeId: employee.id,
      filename: `${safeTitle}.mp4`, mime: 'video/mp4', data: buf, meta: { scenes: scenes.length, duration_seconds: total, rendered_by: 'ffmpeg' },
    });
    ctx.log(`render_video → ${art.filename} (${buf.length} bytes, ${total}s)`);
    return { ok: true, artifact_id: art.id, filename: art.filename, bytes: buf.length, duration_seconds: total };
  } finally {
    await fs.rm(dir, { recursive: true, force: true }).catch(() => {});
  }
}

module.exports = { DEFINITIONS, toolDefsFor, executeTool, createArtifact, readArtifact, listProjectArtifacts, safePath, mimeFor, fetchUrl, webSearch, checkJavaScriptSyntax, MAX_FILE_BYTES };
