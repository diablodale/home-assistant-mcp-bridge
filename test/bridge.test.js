// Copyright 2026 Dale Phurrough
// SPDX-License-Identifier: Apache-2.0
'use strict';
// End-to-end tests: spawn the bridge as a subprocess, point it at a mock
// Home Assistant /api/mcp endpoint, and talk JSON-RPC over its stdio.

const { test, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const path = require('node:path');
const { spawn } = require('node:child_process');
const readline = require('node:readline');

const BRIDGE = path.join(__dirname, '..', 'server', 'index.js');
const TOKEN = 'test-token';

// Every bridge and mock server a test starts is shut down after the test, even
// when an assertion fails before the test's own cleanup runs. Without this, a
// failing test would leave them open and the run would never exit.
const cleanups = [];
afterEach(async () => {
  while (cleanups.length) await cleanups.pop()();
});

// Mock server. `handler(req, body, res)` decides the response per test.
async function mockHA(handler) {
  const requests = [];
  const server = http.createServer((req, res) => {
    let body = '';
    req.on('data', (c) => { body += c; });
    req.on('end', () => {
      const parsed = body ? JSON.parse(body) : null;
      requests.push({ method: req.method, url: req.url, headers: req.headers, body: parsed });
      handler(req, parsed, res);
    });
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const url = `http://127.0.0.1:${server.address().port}/api/mcp`;
  const close = () => new Promise((r) => {
    if (!server.listening) return r();
    server.close(() => r());
    server.closeAllConnections();
  });
  cleanups.push(close);
  return { url, requests, close };
}

function json(res, status, obj, extraHeaders = {}) {
  res.writeHead(status, { 'Content-Type': 'application/json', ...extraHeaders });
  res.end(obj === undefined ? '' : JSON.stringify(obj));
}

// Behaves like Home Assistant's stateless Streamable HTTP view.
function haLike(req, msg, res) {
  if (req.headers.authorization !== `Bearer ${TOKEN}`) return json(res, 401, { message: 'unauthorized' });
  if (!msg.id && msg.id !== 0) return json(res, 202);
  if (msg.method === 'initialize') {
    return json(res, 200, {
      jsonrpc: '2.0', id: msg.id,
      result: { protocolVersion: '2025-03-26', capabilities: { tools: {} }, serverInfo: { name: 'home-assistant', version: '1' } },
    });
  }
  if (msg.method === 'tools/list') {
    return json(res, 200, { jsonrpc: '2.0', id: msg.id, result: { tools: [{ name: 'HassTurnOn' }] } });
  }
  return json(res, 200, { jsonrpc: '2.0', id: msg.id, error: { code: -32601, message: 'Method not found' } });
}

function startBridge(env) {
  const child = spawn(process.execPath, [BRIDGE], {
    env: { ...process.env, HA_MCP_URL: '', HA_TOKEN: '', HA_ALLOW_INSECURE_TLS: 'false', ...env },
    stdio: ['pipe', 'pipe', 'pipe'],
  });
  const queue = [];
  const waiters = [];
  readline.createInterface({ input: child.stdout }).on('line', (line) => {
    const msg = JSON.parse(line);
    const w = waiters.shift();
    if (w) w(msg); else queue.push(msg);
  });
  let stderr = '';
  child.stderr.on('data', (d) => { stderr += d; });
  const exited = new Promise((r) => child.on('exit', r));
  cleanups.push(() => {
    if (child.exitCode === null && child.signalCode === null) child.kill();
    return exited;
  });
  return {
    send: (msg) => child.stdin.write(JSON.stringify(msg) + '\n'),
    next: (ms = 5000) => queue.length ? Promise.resolve(queue.shift()) : new Promise((resolve, reject) => {
      const t = setTimeout(() => reject(new Error(`no output within ${ms}ms; stderr:\n${stderr}`)), ms);
      waiters.push((m) => { clearTimeout(t); resolve(m); });
    }),
    stderr: () => stderr,
    end: () => { child.stdin.end(); return exited; },
  };
}

const init = { jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-03-26', capabilities: {}, clientInfo: { name: 'test', version: '0' } } };

test('forwards initialize, notification and tools/list like Claude Desktop does', async () => {
  const ha = await mockHA(haLike);
  const b = startBridge({ HA_MCP_URL: ha.url + '/', HA_TOKEN: `Bearer ${TOKEN}` });
  b.send(init);
  b.send({ jsonrpc: '2.0', method: 'notifications/initialized' });
  b.send({ jsonrpc: '2.0', id: 2, method: 'tools/list' });

  const r1 = await b.next();
  assert.equal(r1.id, 1);
  assert.equal(r1.result.serverInfo.name, 'home-assistant');
  const r2 = await b.next();
  assert.equal(r2.id, 2);
  assert.deepEqual(r2.result.tools, [{ name: 'HassTurnOn' }]);
  await b.end();
  await ha.close();

  assert.equal(ha.requests.length, 3);
  for (const r of ha.requests) {
    assert.equal(r.method, 'POST');
    assert.equal(r.url, '/api/mcp', 'trailing slash is stripped');
    assert.equal(r.headers.authorization, `Bearer ${TOKEN}`, '"Bearer " prefix in the setting is not doubled');
    assert.match(r.headers.accept, /application\/json/);
    assert.match(r.headers.accept, /text\/event-stream/);
    assert.equal(r.headers['content-type'], 'application/json');
  }
  assert.equal(ha.requests[0].headers['mcp-protocol-version'], undefined);
  assert.equal(ha.requests[2].headers['mcp-protocol-version'], '2025-03-26');
});

test('parses text/event-stream responses', async () => {
  const ha = await mockHA((req, msg, res) => {
    res.writeHead(200, { 'Content-Type': 'text/event-stream' });
    res.write('event: message\r\n');
    res.write(`data: ${JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { ok: true } })}\r\n\r\n`);
    res.end();
  });
  const b = startBridge({ HA_MCP_URL: ha.url, HA_TOKEN: TOKEN });
  b.send(init);
  assert.deepEqual(await b.next(), { jsonrpc: '2.0', id: 1, result: { ok: true } });
  await b.end();
  await ha.close();
});

test('echoes Mcp-Session-Id and sends DELETE on shutdown when a server issues one', async () => {
  const ha = await mockHA((req, msg, res) => {
    if (req.method === 'DELETE') return json(res, 200);
    json(res, 200, { jsonrpc: '2.0', id: msg.id, result: {} }, { 'Mcp-Session-Id': 'abc' });
  });
  const b = startBridge({ HA_MCP_URL: ha.url, HA_TOKEN: TOKEN });
  b.send(init);
  await b.next();
  b.send({ jsonrpc: '2.0', id: 2, method: 'ping' });
  await b.next();
  await b.end();
  await ha.close();
  assert.equal(ha.requests[1].headers['mcp-session-id'], 'abc');
  assert.equal(ha.requests[2].method, 'DELETE');
  assert.equal(ha.requests[2].headers['mcp-session-id'], 'abc');
});

for (const [status, pattern] of [[401, /token rejected/], [403, /administrator.*\/api\/mcp\/assist/], [404, /integration is added/]]) {
  test(`maps HTTP ${status} to a JSON-RPC error with a hint`, async () => {
    const ha = await mockHA((req, msg, res) => json(res, status, { message: 'nope' }));
    const b = startBridge({ HA_MCP_URL: ha.url, HA_TOKEN: TOKEN });
    b.send(init);
    const r = await b.next();
    assert.equal(r.id, 1);
    assert.match(r.error.message, new RegExp(`HTTP ${status}`));
    assert.match(r.error.message, pattern);
    assert.match(r.error.message, /^[\x20-\x7E]*$/, 'error message is printable ASCII');
    await b.end();
    await ha.close();
  });
}

test('reports a non-JSON body without claiming HA is unreachable', async () => {
  const ha = await mockHA((req, msg, res) => { res.writeHead(200, { 'Content-Type': 'text/html' }); res.end('<html>login</html>'); });
  const b = startBridge({ HA_MCP_URL: ha.url, HA_TOKEN: TOKEN });
  b.send(init);
  const r = await b.next();
  assert.match(r.error.message, /not JSON/);
  await b.end();
  await ha.close();
});

test('reports an unreachable server', async () => {
  const ha = await mockHA(haLike);
  const url = ha.url;
  await ha.close();
  const b = startBridge({ HA_MCP_URL: url, HA_TOKEN: TOKEN });
  b.send(init);
  const r = await b.next();
  assert.match(r.error.message, /Could not reach Home Assistant/);
  await b.end();
});

test('answers with a configuration error when URL or token is missing', async () => {
  const b = startBridge({ HA_MCP_URL: '', HA_TOKEN: '' });
  b.send(init);
  b.send({ jsonrpc: '2.0', method: 'notifications/initialized' });
  b.send({ jsonrpc: '2.0', id: 2, method: 'tools/list' });
  assert.match((await b.next()).error.message, /not configured/);
  const r2 = await b.next();
  assert.equal(r2.id, 2, 'notifications produce no output');
  await b.end();
});

test('rejects a URL that is not http(s)', async () => {
  const b = startBridge({ HA_MCP_URL: 'ftp://ha.local/api/mcp', HA_TOKEN: TOKEN });
  b.send(init);
  assert.match((await b.next()).error.message, /http:\/\/ or https:\/\//);
  await b.end();
});

test('never writes the token to stderr', async () => {
  const ha = await mockHA((req, msg, res) => json(res, 401, {}));
  const b = startBridge({ HA_MCP_URL: ha.url, HA_TOKEN: TOKEN });
  b.send(init);
  await b.next();
  await b.end();
  await ha.close();
  assert.ok(!b.stderr().includes(TOKEN));
});

test('gives Home Assistant\'s "Merged LLM API" prompt a readable title and tooltip', async () => {
  const prompts = [
    // Exactly what Home Assistant sends today: relabeled, name kept.
    { name: 'Merged LLM API', description: 'Default prompt for Home Assistant Merged LLM API API' },
    // Same name, but Home Assistant supplies its own title and description: kept.
    { name: 'Merged LLM API', title: 'HA title', description: 'HA description' },
    // Same name, no description at all: both filled in.
    { name: 'Merged LLM API' },
    // Any other prompt: passed through unchanged.
    { name: 'Assist', description: 'Default prompt for Home Assistant Assist API' },
  ];
  const ha = await mockHA((req, msg, res) => {
    if (msg.method === 'prompts/list') return json(res, 200, { jsonrpc: '2.0', id: msg.id, result: { prompts } });
    haLike(req, msg, res);
  });
  const b = startBridge({ HA_MCP_URL: ha.url, HA_TOKEN: TOKEN });
  b.send(init);
  await b.next();
  b.send({ jsonrpc: '2.0', id: 2, method: 'prompts/list' });
  const got = (await b.next()).result.prompts;
  await b.end();
  await ha.close();

  const description = "Adds Home Assistant's own instructions for using its tools to this chat.";
  assert.deepEqual(got[0], { name: 'Merged LLM API', title: 'Home Assistant instructions', description });
  assert.deepEqual(got[1], prompts[1]);
  assert.deepEqual(got[2], { name: 'Merged LLM API', title: 'Home Assistant instructions', description });
  assert.deepEqual(got[3], prompts[3]);
});
