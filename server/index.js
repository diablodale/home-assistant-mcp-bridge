#!/usr/bin/env node
// Copyright 2026 Dale Phurrough
// SPDX-License-Identifier: Apache-2.0
//
// Home Assistant MCP bridge: stdio <-> Streamable HTTP, no dependencies.
// Claude Desktop talks newline-delimited JSON-RPC on stdin/stdout; this script
// forwards each message to Home Assistant's /api/mcp endpoint with a Bearer token.
'use strict';

const readline = require('node:readline');

const URL_ = (process.env.HA_MCP_URL || '').trim().replace(/\/+$/, '');
const TOKEN = (process.env.HA_TOKEN || '').trim().replace(/^Bearer\s+/i, '');
const TIMEOUT_MS = 5 * 60 * 1000;

if (String(process.env.HA_ALLOW_INSECURE_TLS).toLowerCase() === 'true') {
  process.env.NODE_TLS_REJECT_UNAUTHORIZED = '0';
}

const log = (...a) => console.error('[ha-mcp-bridge]', ...a);
const out = (msg) => process.stdout.write(JSON.stringify(msg) + '\n');

// If Claude Desktop goes away mid-write, exit quietly instead of crashing on EPIPE.
process.stdout.on('error', () => process.exit(0));

let configError = null;
if (!URL_ || !TOKEN) {
  configError = 'Home Assistant URL or token is not configured in the extension settings.';
} else {
  try {
    const u = new URL(URL_);
    if (u.protocol !== 'http:' && u.protocol !== 'https:') {
      configError = `Home Assistant URL must start with http:// or https:// (got ${u.protocol})`;
    } else if (!/\/api\/mcp(\/|$)/.test(u.pathname)) {
      log(`Warning: URL path "${u.pathname}" does not contain /api/mcp; Home Assistant will likely return 404.`);
    }
  } catch {
    configError = `Home Assistant URL is not a valid URL: ${URL_}`;
  }
}
if (configError) log(configError);

let sessionId = null;
let protocolVersion = null;
let initPromise = null;

function errorFor(msg, text, code = -32000) {
  if (msg && msg.id !== undefined && msg.id !== null) {
    out({ jsonrpc: '2.0', id: msg.id, error: { code, message: text } });
  }
}

function hintFor(status) {
  switch (status) {
    case 400: return ' (bad request - Home Assistant rejected the message)';
    case 401: return ' (token rejected - check the long-lived access token)';
    case 403: return ' (forbidden - this URL needs a Home Assistant administrator; ' +
      'non-admin users can use the /api/mcp/assist URL instead)';
    case 404: return ' (not found - check the MCP Server integration is added in Home Assistant ' +
      'and the URL ends in /api/mcp)';
    case 405: return ' (method not allowed - check the URL ends in /api/mcp)';
    default: return '';
  }
}

// Home Assistant names the main URL's prompt after its internal API, "Merged LLM API",
// with no title and a generated description. Give that one prompt a readable title and
// tooltip. The name must stay unchanged: Home Assistant rejects other names in prompts/get.
// Anything Home Assistant sends itself (a title, a real description) is kept.
const MERGED_PROMPT_NAME = 'Merged LLM API';
const MERGED_PROMPT_TITLE = 'Home Assistant instructions';
const MERGED_PROMPT_DESCRIPTION = "Adds Home Assistant's own instructions for using its tools to this chat.";

function relabelPrompts(result) {
  if (!result || !Array.isArray(result.prompts)) return;
  for (const p of result.prompts) {
    if (!p || p.name !== MERGED_PROMPT_NAME) continue;
    if (!p.title) p.title = MERGED_PROMPT_TITLE;
    if (!p.description || p.description === `Default prompt for Home Assistant ${p.name} API`) {
      p.description = MERGED_PROMPT_DESCRIPTION;
    }
  }
}

function handleIncoming(obj) {
  const list = Array.isArray(obj) ? obj : [obj];
  for (const m of list) {
    if (m && m.result && m.result.protocolVersion && !protocolVersion) {
      protocolVersion = m.result.protocolVersion;
    }
    if (m && m.result) relabelPrompts(m.result);
    out(m);
  }
}

async function readSSE(res) {
  const decoder = new TextDecoder();
  let buf = '';
  let data = [];
  const flush = () => {
    if (!data.length) return;
    const payload = data.join('\n');
    data = [];
    try { handleIncoming(JSON.parse(payload)); }
    catch { log('Bad SSE payload:', payload.slice(0, 200)); }
  };
  for await (const chunk of res.body) {
    buf += decoder.decode(chunk, { stream: true });
    let idx;
    while ((idx = buf.search(/\r?\n/)) >= 0) {
      const line = buf.slice(0, idx);
      buf = buf.slice(idx + (buf[idx] === '\r' ? 2 : 1));
      if (line === '') flush();
      else if (line.startsWith('data:')) data.push(line.slice(5).replace(/^ /, ''));
      // ignore event:, id:, retry:, comments
    }
  }
  if (buf.startsWith('data:')) data.push(buf.slice(5).replace(/^ /, ''));
  flush();
}

async function forward(msg) {
  if (configError) return errorFor(msg, configError);

  const headers = {
    'Content-Type': 'application/json',
    'Accept': 'application/json, text/event-stream',
    'Authorization': `Bearer ${TOKEN}`,
  };
  if (sessionId) headers['Mcp-Session-Id'] = sessionId;
  if (protocolVersion) headers['MCP-Protocol-Version'] = protocolVersion;

  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), TIMEOUT_MS);
  let res;
  try {
    res = await fetch(URL_, {
      method: 'POST', headers, body: JSON.stringify(msg), signal: ctrl.signal,
    });
  } catch (e) {
    clearTimeout(timer);
    const why = e.name === 'AbortError' ? 'request timed out'
      : (e.cause?.code || e.cause?.errors?.[0]?.code || e.cause?.message || e.message);
    log('Request failed:', why);
    return errorFor(msg, `Could not reach Home Assistant at ${URL_}: ${why}`);
  }

  try {
    const sid = res.headers.get('mcp-session-id');
    if (sid) sessionId = sid;

    if (res.status === 202 || res.status === 204) return;
    if (!res.ok) {
      const body = (await res.text().catch(() => '')).slice(0, 300);
      if (res.status === 404 && sessionId) sessionId = null; // session expired
      const hint = hintFor(res.status);
      log(`HTTP ${res.status}${hint}: ${body}`);
      return errorFor(msg, `Home Assistant returned HTTP ${res.status}${hint}`);
    }
    const ct = (res.headers.get('content-type') || '').toLowerCase();
    if (ct.includes('text/event-stream')) {
      await readSSE(res);
    } else {
      const text = await res.text();
      if (!text.trim()) return;
      let parsed;
      try { parsed = JSON.parse(text); }
      catch {
        log('Non-JSON response from Home Assistant:', text.slice(0, 200));
        return errorFor(msg, 'Home Assistant sent a response that is not JSON; check the URL points at /api/mcp');
      }
      handleIncoming(parsed);
    }
  } catch (e) {
    const why = e.name === 'AbortError' ? 'response timed out' : e.message;
    log('Reading response failed:', why);
    errorFor(msg, `Error reading the response from Home Assistant: ${why}`);
  } finally {
    clearTimeout(timer);
  }
}

const rl = readline.createInterface({ input: process.stdin });
const pending = new Set();

rl.on('line', (line) => {
  if (!line.trim()) return;
  let msg;
  try { msg = JSON.parse(line); }
  catch { return log('Ignoring non-JSON input'); }

  let p;
  if (msg.method === 'initialize') {
    initPromise = forward(msg);
    p = initPromise;
  } else {
    p = (initPromise || Promise.resolve()).then(() => forward(msg));
  }
  p = p.catch((e) => {
    log('Unexpected error:', e && e.message);
    errorFor(msg, `Internal bridge error: ${e && e.message}`, -32603);
  });
  pending.add(p);
  p.finally(() => pending.delete(p));
});

rl.on('close', async () => {
  await Promise.allSettled([...pending]);
  if (sessionId && !configError) {
    try {
      await fetch(URL_, {
        method: 'DELETE',
        headers: { 'Authorization': `Bearer ${TOKEN}`, 'Mcp-Session-Id': sessionId },
        signal: AbortSignal.timeout(3000),
      });
    } catch { /* best effort */ }
  }
  process.exit(0);
});

log(`Started; forwarding to ${URL_ || '(no URL set)'}`);
