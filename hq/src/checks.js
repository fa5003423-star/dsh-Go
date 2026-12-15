'use strict';
// Real, measurable checks used by QA and Development employees. No simulated results.
const fs = require('fs/promises');
const os = require('os');
const path = require('path');
const { execFile } = require('child_process');

function run(cmd, args, timeoutMs = 8000) {
  return new Promise((resolve) => {
    execFile(cmd, args, { timeout: timeoutMs, maxBuffer: 2 * 1024 * 1024 }, (err, stdout, stderr) => {
      resolve({ ok: !err, code: err && typeof err.code === 'number' ? err.code : 0, stdout: String(stdout || ''), stderr: String(stderr || '') });
    });
  });
}

async function checkJavaScriptSyntax(code, filename) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'hq-check-'));
  const isModule = /\.mjs$/.test(filename || '') || /^\s*(import|export)\s/m.test(code);
  const file = path.join(dir, isModule ? 'check.mjs' : 'check.cjs');
  try {
    await fs.writeFile(file, code, 'utf8');
    const res = await run(process.execPath, ['--check', file]);
    return {
      name: 'javascript_syntax',
      passed: res.ok,
      detail: res.ok ? 'node --check passed' : (res.stderr || res.stdout || 'node --check failed').split('\n').slice(0, 6).join(' ').slice(0, 400),
    };
  } finally {
    await fs.rm(dir, { recursive: true, force: true }).catch(() => {});
  }
}

async function checkPythonSyntax(code) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'hq-pycheck-'));
  const file = path.join(dir, 'check.py');
  try {
    await fs.writeFile(file, code, 'utf8');
    const res = await run('python3', ['-m', 'py_compile', file]);
    if (res.code === 127) return { name: 'python_syntax', passed: null, detail: 'python3 not available in this environment' };
    return { name: 'python_syntax', passed: res.ok, detail: res.ok ? 'py_compile passed' : (res.stderr || '').slice(0, 400) };
  } finally {
    await fs.rm(dir, { recursive: true, force: true }).catch(() => {});
  }
}

function count(re, text) {
  const m = String(text).match(re);
  return m ? m.length : 0;
}

async function checkHtml(html) {
  const checks = [];
  const lower = html.toLowerCase();
  checks.push({ name: 'doctype', passed: /^\s*<!doctype html/i.test(html), detail: 'HTML5 doctype at file start' });
  checks.push({ name: 'html_lang', passed: /<html[^>]+lang\s*=/i.test(html), detail: 'html element declares a language' });
  const titleMatch = html.match(/<title[^>]*>([\s\S]*?)<\/title>/i);
  checks.push({ name: 'title', passed: Boolean(titleMatch && titleMatch[1].trim()), detail: titleMatch ? 'title: ' + titleMatch[1].trim().slice(0, 120) : 'missing <title>' });
  checks.push({ name: 'viewport', passed: /<meta[^>]+name=["']viewport["']/i.test(html), detail: 'responsive viewport meta tag' });
  checks.push({ name: 'has_body', passed: /<body[\s>]/i.test(lower), detail: 'body element present' });
  const scriptOpen = count(/<script[\s>]/gi, html);
  const scriptClose = count(/<\/script>/gi, html);
  checks.push({ name: 'script_tags_balanced', passed: scriptOpen === scriptClose, detail: `${scriptOpen} <script> vs ${scriptClose} </script>` });
  const styleOpen = count(/<style[\s>]/gi, html);
  const styleClose = count(/<\/style>/gi, html);
  checks.push({ name: 'style_tags_balanced', passed: styleOpen === styleClose, detail: `${styleOpen} <style> vs ${styleClose} </style>` });
  const imgTags = html.match(/<img\b[^>]*>/gi) || [];
  const imgNoAlt = imgTags.filter((t) => !/\balt\s*=/.test(t)).length;
  checks.push({ name: 'image_alt_text', passed: imgNoAlt === 0, detail: `${imgTags.length} images, ${imgNoAlt} missing alt` });
  const inlineScripts = [...html.matchAll(/<script\b[^>]*>([\s\S]*?)<\/script>/gi)].map((m) => m[1]).filter((s) => s.trim().length > 0);
  for (let i = 0; i < inlineScripts.length && i < 3; i++) {
    const r = await checkJavaScriptSyntax(inlineScripts[i], 'inline.js');
    checks.push({ name: 'inline_script_syntax_' + (i + 1), passed: r.passed, detail: r.detail });
  }
  checks.push({ name: 'content_length', passed: html.length > 200, detail: `${html.length} bytes` });
  return checks;
}

function checkSvg(svg) {
  const stack = [];
  const voidTags = new Set(['?xml', '!doctype']);
  const tags = svg.match(/<\/?([a-zA-Z0-9:_-]+)([^>]*)>/g) || [];
  let balanced = true;
  let firstBad = '';
  for (const t of tags) {
    const name = t.match(/^<\/?([a-zA-Z0-9:_-]+)/)[1].toLowerCase();
    if (voidTags.has(name)) continue;
    const selfClosing = /\/>\s*$/.test(t) || /\/\s*>$/.test(t);
    if (t.startsWith('</')) {
      const last = stack.pop();
      if (last !== name) { balanced = false; firstBad = `unexpected </${name}> (open: ${last || 'none'})`; break; }
    } else if (!selfClosing) {
      stack.push(name);
    }
  }
  if (stack.length) balanced = false;
  return [
    { name: 'svg_root', passed: /<svg\b/i.test(svg) && /<\/svg>/i.test(svg), detail: 'root <svg> element' },
    { name: 'svg_namespace', passed: /xmlns=["']http:\/\/www\.w3\.org\/2000\/svg["']/i.test(svg), detail: 'SVG namespace declared' },
    { name: 'svg_viewbox', passed: /viewBox\s*=\s*["'][^"']+["']/i.test(svg), detail: 'viewBox present for scaling' },
    { name: 'svg_tags_balanced', passed: balanced, detail: balanced ? 'tag stack balanced' : firstBad },
    { name: 'svg_content', passed: svg.length > 120, detail: `${svg.length} bytes` },
  ];
}

function checkCss(css) {
  const open = count(/\{/g, css);
  const close = count(/\}/g, css);
  return [
    { name: 'css_braces_balanced', passed: open === close, detail: `${open} { vs ${close} }` },
    { name: 'css_rules', passed: open > 0, detail: `${open} rule blocks` },
    { name: 'css_content', passed: css.length > 40, detail: `${css.length} bytes` },
  ];
}

function checkText(text) {
  const words = text.trim().split(/\s+/).filter(Boolean).length;
  const headings = count(/^#{1,6}\s+/gm, text);
  return [
    { name: 'non_empty', passed: words > 0, detail: `${words} words` },
    { name: 'content_length', passed: words >= 20, detail: `${words} words (>=20 expected for a deliverable)` },
    { name: 'headings', passed: headings > 0 || words < 120, detail: `${headings} markdown headings` },
  ];
}

async function checkArtifact({ filename, content }) {
  const name = (filename || '').toLowerCase();
  const text = content || '';
  let checks = [];
  let type = 'text';
  if (name.endsWith('.html') || name.endsWith('.htm')) { type = 'html'; checks = await checkHtml(text); }
  else if (name.endsWith('.svg')) { type = 'svg'; checks = checkSvg(text); }
  else if (name.endsWith('.css')) { type = 'css'; checks = checkCss(text); }
  else if (name.endsWith('.json')) {
    type = 'json';
    let parsed = null;
    let err = null;
    try { parsed = JSON.parse(text); } catch (e) { err = e.message; }
    checks = [
      { name: 'json_parse', passed: Boolean(parsed), detail: parsed ? 'JSON.parse succeeded' : err },
      { name: 'json_content', passed: text.length > 2, detail: `${text.length} bytes` },
    ];
  } else if (/\.(js|cjs|mjs)$/.test(name)) { type = 'javascript'; checks = [await checkJavaScriptSyntax(text, filename)]; }
  else if (/\.(py)$/.test(name)) { type = 'python'; checks = [await checkPythonSyntax(text)]; }
  else if (name.endsWith('.md') || name.endsWith('.txt') || name.endsWith('.csv')) { type = 'text'; checks = checkText(text); }
  else { type = 'other'; checks = [{ name: 'non_empty', passed: text.length > 0, detail: `${text.length} bytes` }]; }
  const evaluated = checks.filter((c) => c.passed !== null);
  const passed = evaluated.length > 0 && evaluated.every((c) => c.passed === true);
  return {
    type,
    passed,
    checks,
    summary: `${evaluated.filter((c) => c.passed).length}/${evaluated.length} checks passed (${type})`,
  };
}

module.exports = { checkArtifact, checkJavaScriptSyntax, checkPythonSyntax, checkHtml, checkSvg, checkCss };
