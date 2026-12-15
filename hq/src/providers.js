'use strict';
// Model slot management: 4 slots, encrypted/environment key storage, provider adapters and real connection tests.
const crypto = require('crypto');
const { query } = require('./db');

const PROVIDERS = {
  openai_compatible: { label: 'OpenAI-compatible API', defaultBase: 'https://api.openai.com/v1', envKey: 'AI_SLOT_n_API_KEY' },
  anthropic: { label: 'Anthropic Messages API', defaultBase: 'https://api.anthropic.com/v1', envKey: 'AI_SLOT_n_API_KEY' },
  gemini: { label: 'Google Gemini API', defaultBase: 'https://generativelanguage.googleapis.com/v1beta', envKey: 'AI_SLOT_n_API_KEY' },
};

function envKeyName(slot) {
  return `AI_SLOT_${slot}_API_KEY`;
}

function deriveEncKey() {
  const material = process.env.HQ_MASTER_KEY || process.env.HQ_SESSION_SECRET || process.env.DATABASE_URL || 'hq-local';
  return crypto.scryptSync(String(material), 'ai-company-hq-slot-key-v1', 32);
}

function encryptKey(plain) {
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv('aes-256-gcm', deriveEncKey(), iv);
  const enc = Buffer.concat([cipher.update(String(plain), 'utf8'), cipher.final()]);
  const tag = cipher.getAuthTag();
  return 'v1:' + Buffer.concat([iv, tag, enc]).toString('base64');
}

function decryptKey(stored) {
  if (!stored || !stored.startsWith('v1:')) return null;
  try {
    const buf = Buffer.from(stored.slice(3), 'base64');
    const iv = buf.subarray(0, 12);
    const tag = buf.subarray(12, 28);
    const data = buf.subarray(28);
    const d = crypto.createDecipheriv('aes-256-gcm', deriveEncKey(), iv);
    d.setAuthTag(tag);
    return Buffer.concat([d.update(data), d.final()]).toString('utf8');
  } catch (_) {
    return null;
  }
}

async function resolveKey(slotRow) {
  const env = (process.env[envKeyName(slotRow.slot)] || '').trim();
  if (env) return { key: env, source: 'env' };
  if (slotRow.key_encrypted) {
    const k = decryptKey(slotRow.key_encrypted);
    if (k) return { key: k, source: 'stored' };
  }
  return null;
}

function sanitize(text, key) {
  let out = String(text || '');
  if (key && key.length > 6) out = out.split(key).join('***');
  return out.replace(/(sk-[A-Za-z0-9_-]{8,})/g, 'sk-***').slice(0, 500);
}

function publicSlot(row, hasKeySource) {
  return {
    slot: row.slot,
    provider: row.provider,
    provider_label: (PROVIDERS[row.provider] || { label: row.provider }).label,
    label: row.label || 'Slot ' + row.slot,
    base_url: row.base_url,
    model: row.model || '',
    enabled: row.enabled,
    key_configured: Boolean(hasKeySource),
    key_source: hasKeySource ? hasKeySource : null,
    key_env: envKeyName(row.slot),
    verified: row.verified,
    verified_at: row.verified_at,
    verified_model: row.verified_model,
    last_test_at: row.last_test_at,
    last_test_ok: row.last_test_ok,
    last_test_message: row.last_test_message,
    updated_at: row.updated_at,
  };
}

async function listSlots() {
  const res = await query('SELECT * FROM model_slots ORDER BY slot');
  const out = [];
  for (const row of res.rows) {
    const k = await resolveKey(row);
    out.push(publicSlot(row, k ? k.source : null));
  }
  return out;
}

async function getSlotRow(slot) {
  const res = await query('SELECT * FROM model_slots WHERE slot=$1', [slot]);
  return res.rows[0] || null;
}

function normalizeBase(url) {
  return String(url || '').trim().replace(/\/+$/, '');
}

async function updateSlot(slot, patch) {
  const row = await getSlotRow(slot);
  if (!row) return { ok: false, error: 'Slot not found' };
  const provider = patch.provider !== undefined ? String(patch.provider) : row.provider;
  if (patch.provider !== undefined && !PROVIDERS[provider]) return { ok: false, error: 'Unsupported provider: ' + provider };
  const baseUrl = patch.base_url !== undefined ? normalizeBase(patch.base_url) : row.base_url;
  if (patch.base_url !== undefined) {
    try {
      const u = new URL(baseUrl);
      if (u.protocol !== 'https:' && u.protocol !== 'http:') throw new Error('bad protocol');
    } catch (_) {
      return { ok: false, error: 'Base URL must be a valid http(s) URL.' };
    }
  }
  if (baseUrl.length > 300) return { ok: false, error: 'Base URL too long.' };
  const model = patch.model !== undefined ? String(patch.model).trim().slice(0, 120) : row.model;
  const enabled = patch.enabled !== undefined ? Boolean(patch.enabled) : row.enabled;
  const providerChanged = provider !== row.provider || baseUrl !== row.base_url || (model || '') !== (row.model || '');
  // Any change to provider/base/model invalidates the previous verification until a new test succeeds.
  const verified = providerChanged ? false : row.verified;
  await query(
    `UPDATE model_slots SET provider=$2, base_url=$3, model=$4, enabled=$5, verified=$6,
       verified_at = CASE WHEN $6 THEN verified_at ELSE NULL END, updated_at=now() WHERE slot=$1`,
    [slot, provider, baseUrl, model || '', enabled, verified]
  );
  return { ok: true };
}

async function setSlotKey(slot, key) {
  const row = await getSlotRow(slot);
  if (!row) return { ok: false, error: 'Slot not found' };
  if (key === null || key === '') {
    await query('UPDATE model_slots SET key_encrypted=NULL, verified=false, verified_at=NULL, updated_at=now() WHERE slot=$1', [slot]);
    return { ok: true, cleared: true };
  }
  if (typeof key !== 'string' || key.length < 8 || key.length > 500) return { ok: false, error: 'API key must be between 8 and 500 characters.' };
  await query('UPDATE model_slots SET key_encrypted=$2, verified=false, verified_at=NULL, updated_at=now() WHERE slot=$1', [slot, encryptKey(key.trim())]);
  return { ok: true };
}

// ---------- Provider adapters ----------

function toolSchemaOpenAI(tools) {
  return tools.map((t) => ({
    type: 'function',
    function: { name: t.name, description: t.description, parameters: t.parameters },
  }));
}

function toOpenAIMessages(messages) {
  const out = [];
  for (const m of messages) {
    if (m.role === 'system') out.push({ role: 'system', content: m.content });
    else if (m.role === 'user') out.push({ role: 'user', content: m.content });
    else if (m.role === 'assistant') {
      const msg = { role: 'assistant', content: m.content || '' };
      if (m.toolCalls && m.toolCalls.length) {
        msg.tool_calls = m.toolCalls.map((tc) => ({ id: tc.id, type: 'function', function: { name: tc.name, arguments: JSON.stringify(tc.args || {}) } }));
        if (!msg.content) msg.content = null;
      }
      out.push(msg);
    } else if (m.role === 'tool') {
      out.push({ role: 'tool', tool_call_id: m.toolCallId, content: typeof m.content === 'string' ? m.content : JSON.stringify(m.content) });
    }
  }
  return out;
}

async function httpJson(url, options, timeoutMs) {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), timeoutMs);
  try {
    const res = await fetch(url, { ...options, signal: ctrl.signal });
    const text = await res.text();
    let json = null;
    try { json = JSON.parse(text); } catch (_) {}
    return { status: res.status, ok: res.ok, json, text };
  } finally {
    clearTimeout(timer);
  }
}

function extractError(status, body, key) {
  let msg = '';
  if (body && body.error) msg = typeof body.error === 'string' ? body.error : body.error.message || JSON.stringify(body.error);
  if (!msg) msg = (body && body.text) || '';
  return `Provider returned HTTP ${status}: ${sanitize(msg, key)}`;
}

const adapters = {
  async openai_compatible({ baseUrl, model, key, messages, tools, maxTokens }) {
    let url = baseUrl;
    if (!/\/chat\/completions$/.test(url)) url += '/chat/completions';
    const body = {
      model,
      messages: toOpenAIMessages(messages),
      max_tokens: maxTokens || 2048,
    };
    if (tools && tools.length) {
      body.tools = toolSchemaOpenAI(tools);
      body.tool_choice = 'auto';
    }
    const res = await httpJson(url, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: 'Bearer ' + key },
      body: JSON.stringify(body),
    }, 90000);
    if (!res.ok) throw Object.assign(new Error(extractError(res.status, res.json || { text: res.text }, key)), { status: res.status });
    const choice = res.json && res.json.choices && res.json.choices[0];
    if (!choice) throw new Error('Provider response contained no choices.');
    const msg = choice.message || {};
    const toolCalls = (msg.tool_calls || []).map((tc) => {
      let args = {};
      try { args = typeof tc.function.arguments === 'string' ? JSON.parse(tc.function.arguments || '{}') : (tc.function.arguments || {}); } catch (_) {}
      return { id: tc.id || 'call_' + crypto.randomBytes(4).toString('hex'), name: tc.function.name, args };
    });
    return { text: msg.content || '', toolCalls, model: res.json.model || model, usage: res.json.usage || null };
  },

  async anthropic({ baseUrl, model, key, messages, tools, maxTokens }) {
    const url = baseUrl + '/messages';
    const systemParts = [];
    const conv = [];
    for (const m of messages) {
      if (m.role === 'system') { systemParts.push(m.content); continue; }
      if (m.role === 'user') { conv.push({ role: 'user', content: [{ type: 'text', text: m.content }] }); continue; }
      if (m.role === 'assistant') {
        const blocks = [];
        if (m.content) blocks.push({ type: 'text', text: m.content });
        for (const tc of m.toolCalls || []) blocks.push({ type: 'tool_use', id: tc.id, name: tc.name, input: tc.args || {} });
        if (!blocks.length) blocks.push({ type: 'text', text: ' ' });
        conv.push({ role: 'assistant', content: blocks });
        continue;
      }
      if (m.role === 'tool') {
        const block = { type: 'tool_result', tool_use_id: m.toolCallId, content: typeof m.content === 'string' ? m.content : JSON.stringify(m.content) };
        const last = conv[conv.length - 1];
        if (last && last.role === 'user' && Array.isArray(last.content) && last.content.every((b) => b.type === 'tool_result')) last.content.push(block);
        else conv.push({ role: 'user', content: [block] });
      }
    }
    const body = {
      model,
      max_tokens: maxTokens || 2048,
      system: systemParts.join('\n\n'),
      messages: conv,
    };
    if (tools && tools.length) {
      body.tools = tools.map((t) => ({ name: t.name, description: t.description, input_schema: t.parameters }));
    }
    const res = await httpJson(url, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-api-key': key, 'anthropic-version': '2023-06-01' },
      body: JSON.stringify(body),
    }, 90000);
    if (!res.ok) throw Object.assign(new Error(extractError(res.status, res.json || { text: res.text }, key)), { status: res.status });
    const content = (res.json && res.json.content) || [];
    const text = content.filter((b) => b.type === 'text').map((b) => b.text).join('\n');
    const toolCalls = content.filter((b) => b.type === 'tool_use').map((b) => ({ id: b.id, name: b.name, args: b.input || {} }));
    return { text, toolCalls, model: res.json.model || model, usage: res.json.usage || null };
  },

  async gemini({ baseUrl, model, key, messages, tools, maxTokens }) {
    const url = `${baseUrl}/models/${encodeURIComponent(model)}:generateContent?key=${encodeURIComponent(key)}`;
    const systemParts = [];
    const contents = [];
    for (const m of messages) {
      if (m.role === 'system') { systemParts.push(m.content); continue; }
      if (m.role === 'user') { contents.push({ role: 'user', parts: [{ text: m.content }] }); continue; }
      if (m.role === 'assistant') {
        const parts = [];
        if (m.content) parts.push({ text: m.content });
        for (const tc of m.toolCalls || []) parts.push({ functionCall: { name: tc.name, args: tc.args || {} } });
        if (!parts.length) parts.push({ text: ' ' });
        contents.push({ role: 'model', parts });
        continue;
      }
      if (m.role === 'tool') {
        let parsed;
        try { parsed = JSON.parse(m.content); } catch (_) { parsed = { result: m.content }; }
        const part = { functionResponse: { name: m.name || 'tool', response: parsed && typeof parsed === 'object' ? parsed : { result: parsed } } };
        const last = contents[contents.length - 1];
        if (last && last.role === 'user' && last.parts.every((p) => p.functionResponse)) last.parts.push(part);
        else contents.push({ role: 'user', parts: [part] });
      }
    }
    const body = { contents, generationConfig: { maxOutputTokens: maxTokens || 2048 } };
    if (systemParts.length) body.systemInstruction = { parts: [{ text: systemParts.join('\n\n') }] };
    if (tools && tools.length) {
      body.tools = [{ functionDeclarations: tools.map((t) => ({ name: t.name, description: t.description, parameters: t.parameters })) }];
    }
    const res = await httpJson(url, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(body),
    }, 90000);
    if (!res.ok) throw Object.assign(new Error(extractError(res.status, res.json || { text: res.text }, key)), { status: res.status });
    const cand = res.json && res.json.candidates && res.json.candidates[0];
    const parts = (cand && cand.content && cand.content.parts) || [];
    const text = parts.filter((p) => typeof p.text === 'string').map((p) => p.text).join('\n');
    const toolCalls = parts.filter((p) => p.functionCall).map((p) => ({ id: 'call_' + crypto.randomBytes(5).toString('hex'), name: p.functionCall.name, args: p.functionCall.args || {} }));
    return { text, toolCalls, model: res.json.modelVersion || model, usage: res.json.usageMetadata || null };
  },
};

async function callProvider({ slotRow, key, messages, tools, maxTokens }) {
  const adapter = adapters[slotRow.provider];
  if (!adapter) throw new Error('No adapter for provider ' + slotRow.provider);
  if (!slotRow.base_url) throw new Error('Slot base URL is empty.');
  if (!slotRow.model) throw new Error('Slot model is empty.');
  return adapter({ baseUrl: normalizeBase(slotRow.base_url), model: slotRow.model, key, messages, tools, maxTokens });
}

function classifyError(err) {
  const status = err.status || 0;
  const msg = err.message || String(err);
  if (status === 401 || status === 403) return { code: 'AUTH_ERROR', retryable: false };
  if (status === 402) return { code: 'BILLING_ERROR', retryable: false };
  if (status === 429) return { code: 'RATE_LIMIT', retryable: true };
  if (status >= 500) return { code: 'PROVIDER_ERROR', retryable: true };
  if (status === 400 || status === 404) return { code: 'BAD_REQUEST', retryable: false };
  if (err.name === 'AbortError' || /fetch failed|ECONNREFUSED|ENOTFOUND|ETIMEDOUT|network/i.test(msg)) return { code: 'NETWORK_ERROR', retryable: true };
  return { code: 'PROVIDER_ERROR', retryable: true };
}

async function testSlot(slot) {
  const row = await getSlotRow(slot);
  if (!row) return { ok: false, error: 'Slot not found' };
  const res = await resolveKey(row);
  const fail = async (message) => {
    await query('UPDATE model_slots SET verified=false, verified_at=NULL, verified_model=NULL, last_test_at=now(), last_test_ok=false, last_test_message=$2, updated_at=now() WHERE slot=$1', [slot, sanitize(message, res && res.key)]);
    return { ok: false, error: sanitize(message, res && res.key) };
  };
  if (!res) return fail('No API key configured. Set ' + envKeyName(slot) + ' in Settings → Environment variables or save a key in this slot.');
  if (!row.model) return fail('Model name is empty.');
  if (!row.base_url) return fail('API base URL is empty.');
  try {
    const started = Date.now();
    const result = await callProvider({
      slotRow: row,
      key: res.key,
      messages: [{ role: 'user', content: 'Reply with the single word: OK' }],
      tools: [],
      maxTokens: 16,
    });
    const ms = Date.now() - started;
    if (!result.text && !(result.toolCalls && result.toolCalls.length)) return fail('Provider responded but returned no content.');
    await query(
      `UPDATE model_slots SET verified=true, verified_at=now(), verified_model=$2, last_test_at=now(), last_test_ok=true,
        last_test_message=$3, updated_at=now() WHERE slot=$1`,
      [slot, result.model || row.model, 'Connection verified in ' + ms + ' ms.']
    );
    return { ok: true, latency_ms: ms, verified_model: result.model || row.model };
  } catch (err) {
    return fail(err.message || String(err));
  }
}

// Resolve a usable, verified connection for a slot number; returns null when unavailable.
async function getVerifiedConnection(slot) {
  const row = await getSlotRow(slot);
  if (!row) return { error: 'Slot ' + slot + ' does not exist.' };
  if (!row.enabled) return { error: 'Slot ' + slot + ' is disabled.' };
  const res = await resolveKey(row);
  if (!res) return { error: 'Slot ' + slot + ' has no API key configured.' };
  if (!row.verified) return { error: 'Slot ' + slot + ' has not passed a connection test. Run "Test connection" in AI settings first.' };
  return { slotRow: row, key: res.key };
}

module.exports = {
  PROVIDERS, envKeyName, listSlots, getSlotRow, updateSlot, setSlotKey, resolveKey, testSlot,
  getVerifiedConnection, callProvider, classifyError, sanitize, encryptKey, decryptKey,
};
