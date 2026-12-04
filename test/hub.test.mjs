import assert from 'node:assert/strict';
import { createHmac, randomBytes } from 'node:crypto';
import { mkdtemp, rm, readFile, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { once } from 'node:events';
import test from 'node:test';
import { request } from 'node:http';
import WebSocket from 'ws';
import { createHub } from '../hub.mjs';
import { readHubState } from '../lib/local-service.mjs';
import { bridgeVersion } from '../lib/version.mjs';
import { PROTOCOL } from '../lib/protocol.mjs';

const mac = (key, payload) => createHmac('sha256', key).update(payload).digest('hex');
const scope = { documentId: 'doc', pageId: 'page', kind: 'page', rootId: 'page', readOnly: false, allowScreenshot: true };
async function setup(t, options = {}) {
  const dir = await mkdtemp(join(process.env.PI_SCRATCH_DIR || tmpdir(), 'canvas-hub-'));
  const stateFile = join(dir, 'state.json'), hub = createHub({ stateFile, port: 0, ...options });
  await hub.listen(); const base = `http://127.0.0.1:${hub.state.port}`, connections = [];
  t.after(async () => { for (const ws of connections) ws.terminate(); await hub.close(); await rm(dir, { recursive: true, force: true }); });
  const api = async (path, body, headers = {}) => {
    const response = await fetch(base + path, { method: body === undefined ? 'GET' : 'POST', headers: { 'content-type': 'application/json', 'x-hub-secret': hub.state.secret, ...headers }, body: body === undefined ? undefined : JSON.stringify(body), signal: AbortSignal.timeout(3000) });
    return { response, body: await response.json() };
  };
  const boot = await api('/admin/bootstrap', {}), token = new URLSearchParams(new URL(boot.body.url).hash.slice(1)).get('bootstrap');
  assert.equal(new URL(boot.body.url).port, String(hub.state.port));
  const exchanged = await api('/admin/exchange', { token });
  const admin = { cookie: exchanged.response.headers.get('set-cookie').split(';')[0], 'x-csrf-token': exchanged.body.csrf };
  async function connect(installationId) {
    const ws = new WebSocket(base.replace('http:', 'ws:') + '/canvas'); connections.push(ws);
    const queue = [], waiters = [];
    ws.on('error', () => {});
    ws.on('message', raw => { const message = JSON.parse(String(raw)); const waiter = waiters.shift(); if (waiter) waiter(message); else queue.push(message); });
    const next = () => queue.length ? Promise.resolve(queue.shift()) : new Promise((resolve, reject) => {
      const callback = message => { clearTimeout(timer); resolve(message); };
      const timer = setTimeout(() => { const i = waiters.indexOf(callback); if (i >= 0) waiters.splice(i, 1); reject(Error('WS receipt timeout')); }, 2500);
      waiters.push(callback);
    });
    await once(ws, 'open');
    const clientNonce = randomBytes(16).toString('hex');
    const send = message => ws.send(JSON.stringify(message));
    send({ kind: 'hello', protocol: PROTOCOL, installationId, clientNonce, label: '<img onerror=alert(1)>' });
    return { ws, send, next, clientNonce, installationId };
  }
  async function approve(client) {
    const request = await client.next(); assert.equal(request.kind, 'approval_required');
    assert.equal((await api('/admin/approve', { requestId: request.requestId }, admin)).response.status, 200);
    const trusted = await client.next(); assert.equal(trusted.kind, 'trusted'); return trusted.credential;
  }
  async function activate(client, extra = {}, capabilities = { nodeTree: true, screenshot: true }) {
    client.send({ kind: 'activate', scope: { ...scope, ...extra }, capabilities });
    const active = await client.next(); assert.equal(active.kind, 'activated');
    const agentId = (await api('/agent/register', {})).body.agentId;
    const binding = (await api('/bind', { agentId, canvasId: active.canvasId })).body;
    // The HTTP binding is a public projection: a pooled activation also holds the live plugin socket.
    assert.deepEqual(Object.keys(binding).sort(), ['activationId', 'canvasId', 'canvasSessionId', 'capabilities', 'scope']);
    return { agentId, canvasId: active.canvasId, canvasSessionId: binding.canvasSessionId };
  }
  return { hub, api, admin, token, stateFile, connect, approve, activate };
}

test('old plugins receive a clear unsupported search result without dispatch or tree fallback', { timeout: 8000 }, async t => {
  const h = await setup(t), installationId = 'a'.repeat(32);
  const first = await h.connect(installationId), credential = await h.approve(first); first.ws.terminate();
  const client = await h.connect(installationId), challenge = await client.next();
  client.send({ kind: 'authenticate', proof: mac(credential, `client|${h.hub.state.serverId}|${installationId}|${client.clientNonce}|${challenge.serverNonce}`) });
  assert.equal((await client.next()).kind, 'authenticated');
  const binding = await h.activate(client);
  const result = await h.api('/command', { ...binding, tool: 'search_nodes', args: { query: 'Confirm' } });
  assert.equal(result.response.status, 501);
  assert.equal(result.body.code, 'UNSUPPORTED_CAPABILITY');
  assert.match(result.body.error, /未执行整棵树读取/);
  assert.equal(client.ws.readyState, WebSocket.OPEN);
});

test('Hub dispatches search only when the connected plugin advertises nodeSearch', { timeout: 8000 }, async t => {
  const h = await setup(t), installationId = 'b'.repeat(32);
  const first = await h.connect(installationId), credential = await h.approve(first); first.ws.terminate();
  const client = await h.connect(installationId), challenge = await client.next();
  client.send({ kind: 'authenticate', proof: mac(credential, `client|${h.hub.state.serverId}|${installationId}|${client.clientNonce}|${challenge.serverNonce}`) });
  assert.equal((await client.next()).kind, 'authenticated');
  const binding = await h.activate(client, {}, { nodeTree: true, nodeSearch: true, screenshot: true });
  const response = h.api('/command', { ...binding, tool: 'search_nodes', args: { query: 'Confirm', match: 'exact', maxScan: 100, maxResults: 10 } });
  const command = await client.next();
  assert.equal(command.tool, 'search_nodes');
  client.send({ kind: 'result', id: command.id, ok: true, value: { pageId: 'page', rootId: 'page', scanned: 1, results: [], scanTruncated: false, resultsTruncated: false, truncated: false } });
  assert.equal((await response).body.value.scanned, 1);
});

test('management requires local bootstrap/session/CSRF, rejects cross-origin and reveals no credentials', { timeout: 8000 }, async t => {
  const h = await setup(t);
  assert.equal((await h.api('/admin/requests')).response.status, 403);
  assert.equal((await h.api('/admin/exchange', { token: h.token })).body.code, 'BOOTSTRAP_INVALID');
  assert.equal((await h.api('/admin/session', undefined, { cookie: h.admin.cookie })).body.csrf, h.admin['x-csrf-token']);
  assert.equal((await h.api('/admin/approve', { requestId: 'unknown' }, { cookie: h.admin.cookie })).response.status, 403);
  assert.equal((await h.api('/state', undefined, { origin: 'https://evil.example' })).body.code, 'ORIGIN_REJECTED');
  const badHost = await new Promise((resolve, reject) => {
    const req = request(`http://127.0.0.1:${h.hub.state.port}/state`, { headers: { host: 'evil.example' } }, res => {
      const chunks = []; res.on('data', chunk => chunks.push(chunk)); res.on('end', () => resolve(JSON.parse(Buffer.concat(chunks).toString())));
    }); req.on('error', reject); req.end();
  });
  assert.equal(badHost.code, 'INVALID_HOST');
  assert.equal((await h.api('/agent/register', {}, { 'x-hub-secret': '' })).body.code, 'AUTH_REQUIRED');
  const client = await h.connect('installation-one'); await h.approve(client);
  const trusts = (await h.api('/admin/trusts', undefined, h.admin)).body;
  assert.deepEqual(trusts, { trusts: ['installation-one'] });
  const info = (await h.api('/state')).body;
  assert.equal(info.protocol, PROTOCOL);
  assert.equal(info.version, bridgeVersion);
  assert.equal('secret' in info, false); assert.equal('trusts' in info, false);
  assert.ok(info.instanceId);
  assert.equal(typeof info.commandTimeoutMs, 'number');
  assert.equal((await h.api('/state', undefined, { 'x-hub-secret': '' })).body.code, 'AUTH_REQUIRED');
  assert.equal('commandTimeoutMs' in (await h.api('/info')).body, false);
});

test('Hub enforces permissions and exact Agent binding before dispatch', { timeout: 8000 }, async t => {
  const h = await setup(t), client = await h.connect('installation-readonly'); await h.approve(client);
  const binding = await h.activate(client, { readOnly: true, allowScreenshot: false });
  for (const [tool, code] of [['create_design', 'READ_ONLY'], ['update_node', 'READ_ONLY'], ['update_nodes', 'READ_ONLY'], ['ensure_color_variable', 'READ_ONLY'], ['get_screenshot', 'SCREENSHOT_DISABLED'], ['arbitrary', 'INVALID_ARGUMENT']]) {
    const result = await h.api('/command', { ...binding, tool, args: {} });
    assert.equal(result.body.code, code); assert.equal(result.body.dispatched, false);
  }
  assert.equal((await h.api('/command', { ...binding, canvasSessionId: 'old', tool: 'canvas_context', args: {} })).body.code, 'SCOPE_CHANGED');
  const pageOut = await h.api('/command', { ...binding, tool: 'canvas_context', args: { pageId: 'other-page' } });
  assert.equal(pageOut.body.code, 'PAGE_OUT_OF_SCOPE'); assert.equal(pageOut.body.dispatched, false); assert.equal(pageOut.body.safeToRetry, true);
  assert.match(pageOut.body.error, /pageId/);
  const okResponse = h.api('/command', { ...binding, tool: 'canvas_context', args: {} });
  const okCommand = await client.next();
  client.send({ kind: 'result', id: okCommand.id, ok: true, value: { pageId: 'page' } });
  assert.equal((await okResponse).body.ok, true);
  assert.equal((await h.api('/canvases', { agentId: 'missing' })).body.code, 'AGENT_NOT_FOUND');
});

test('old plugins report unsupported screenshot capability separately from permission denial', { timeout: 8000 }, async t => {
  const h = await setup(t), client = await h.connect('installation-old-screenshot'); await h.approve(client);
  const binding = await h.activate(client, { allowScreenshot: true }, { nodeTree: true, screenshot: false });
  const result = await h.api('/command', { ...binding, tool: 'get_screenshot', args: {} });
  assert.equal(result.body.code, 'UNSUPPORTED_CAPABILITY');
  assert.match(result.body.error, /插件或宿主不支持截图/);
  assert.equal(result.body.dispatched, false);
});

test('command receipts are correlated to the active socket; another enabled canvas cannot take over', { timeout: 8000 }, async t => {
  const h = await setup(t), first = await h.connect('installation-first'); await h.approve(first);
  const binding = await h.activate(first);
  const second = await h.connect('installation-second'); await h.approve(second);
  second.send({ kind: 'activate', scope, capabilities: { nodeTree: true, screenshot: true } });
  const secondActive = await second.next(); assert.equal(secondActive.kind, 'activated');
  assert.notEqual(secondActive.canvasId, binding.canvasId);
  const response = h.api('/command', { ...binding, tool: 'canvas_context', args: {} });
  const command = await first.next();
  second.send({ kind: 'result', id: command.id, ok: true, value: { forged: true } });
  const secondSocket = [...h.hub.wss.clients].find(ws => ws.installationId === second.installationId);
  const secondClosed = once(secondSocket, 'close'); second.ws.terminate(); await secondClosed;
  first.send({ kind: 'result', id: 'unrelated', ok: true, value: {} });
  first.send({ kind: 'result', id: command.id, ok: true, value: { pageId: 'page' } });
  assert.deepEqual((await response).body.value, { pageId: 'page' });
  const listed = (await h.api('/canvases', { agentId: binding.agentId })).body.canvases;
  assert.ok(listed.some(canvas => canvas.canvasId === binding.canvasId));
  assert.equal(listed.some(canvas => canvas.canvasId === secondActive.canvasId), false);
});

test('two enabled canvases are listed and bindable side by side, and one leaving keeps the other usable', { timeout: 8000 }, async t => {
  const h = await setup(t), first = await h.connect('installation-canvas-a'), second = await h.connect('installation-canvas-b');
  await h.approve(first); await h.approve(second);
  const a = await h.activate(first), b = await h.activate(second);
  assert.notEqual(a.canvasId, b.canvasId);
  const listed = (await h.api('/canvases', { agentId: a.agentId })).body.canvases;
  assert.deepEqual(listed.map(canvas => canvas.canvasId).sort(), [a.canvasId, b.canvasId].sort());
  for (const canvas of listed) assert.deepEqual(canvas.scope, { ...scope, allowResources: false });
  assert.equal((await h.api('/state')).body.active, true);
  assert.equal((await h.api('/bind', { agentId: a.agentId, canvasId: 'missing-canvas' })).body.code, 'NO_ACTIVE_CANVAS');

  const readA = h.api('/command', { ...a, tool: 'canvas_context', args: {} });
  const commandA = await first.next();
  first.send({ kind: 'result', id: commandA.id, ok: true, value: { pageId: 'page', canvas: 'a' } });
  assert.deepEqual((await readA).body.value, { pageId: 'page', canvas: 'a' });
  const readB = h.api('/command', { ...b, tool: 'canvas_context', args: {} });
  const commandB = await second.next();
  second.send({ kind: 'result', id: commandB.id, ok: true, value: { pageId: 'page', canvas: 'b' } });
  assert.deepEqual((await readB).body.value, { pageId: 'page', canvas: 'b' });

  const secondSocket = [...h.hub.wss.clients].find(ws => ws.installationId === second.installationId);
  const secondClosed = once(secondSocket, 'close'); second.ws.terminate(); await secondClosed;
  const remaining = (await h.api('/canvases', { agentId: a.agentId })).body.canvases;
  assert.deepEqual(remaining.map(canvas => canvas.canvasId), [a.canvasId]);
  assert.equal((await h.api('/bind', { agentId: a.agentId, canvasId: b.canvasId })).body.code, 'NO_ACTIVE_CANVAS');
  const stillActive = h.api('/command', { ...a, tool: 'canvas_context', args: {} });
  const commandAfter = await first.next();
  first.send({ kind: 'result', id: commandAfter.id, ok: true, value: { pageId: 'page', canvas: 'a' } });
  assert.deepEqual((await stillActive).body.value, { pageId: 'page', canvas: 'a' });
  assert.equal((await h.api('/command', { ...b, tool: 'canvas_context', args: {} })).body.code, 'SCOPE_CHANGED');
});

test('unconfirmed receipts preserve safe diagnostics, omit raw errors and cap partial effects', { timeout: 8000 }, async t => {
  const h = await setup(t), client = await h.connect('installation-receipts'); await h.approve(client);
  const binding = await h.activate(client);
  const response = h.api('/command', { ...binding, tool: 'update_node', args: {} });
  const command = await client.next();
  client.send({ kind: 'result', id: command.id, ok: false, code: 'RESULT_UNCONFIRMED', error: 'SECRET raw draft and private stack',
    causeCode: 'CONFLICT', resultConfirmed: false, safeToRetry: true, fieldPath: 'nodes[0].layout.flexmode', suggestion: 'flexMode',
    hint: 'attacker text', partialSideEffects: [{ operation: 'createVariable', returnedId: 'variable-1', name: 'SECRET raw draft', stack: 'private stack' }, ...Array.from({ length: 12 }, () => ({ operation: 'setVariableValue' }))] });
  const result = (await response).body;
  assert.equal(result.code, 'RESULT_UNCONFIRMED'); assert.equal(result.resultConfirmed, false); assert.equal(result.safeToRetry, false);
  assert.equal(result.causeCode, 'CONFLICT'); assert.equal(result.fieldPath, 'nodes[0].layout.flexmode'); assert.equal(result.suggestion, 'flexMode');
  assert.equal(result.hint, 'Field names are case-sensitive; use the documented property.');
  assert.doesNotMatch(result.error, /SECRET|stack/); assert.equal(result.partialSideEffects.length, 10);
  assert.equal('name' in result.partialSideEffects[0], false); assert.equal('stack' in result.partialSideEffects[0], false);
  const tree = h.api('/command', { ...binding, tool: 'get_node_tree', args: {} });
  const read = await client.next(); client.send({ kind: 'result', id: read.id, ok: false, code: 'RESULT_UNCONFIRMED', error: 'raw host details' });
  const readError = (await tree).body.error; assert.match(readError, /读取结果未确认/); assert.doesNotMatch(readError, /写入|重放|raw host/);
});

test('ordinary plugin refusals without restrictive flags stay confirmed and retryable', { timeout: 8000 }, async t => {
  const h = await setup(t), client = await h.connect('installation-refusal'); await h.approve(client);
  const binding = await h.activate(client);
  const response = h.api('/command', { ...binding, tool: 'edit_structure', args: {} });
  const command = await client.next();
  client.send({ kind: 'result', id: command.id, ok: false, code: 'INVALID_ARGUMENT', error: 'Deletion supports ordinary nodes only', hint: 'verifyReadback: host rejected the write' });
  const result = (await response).body;
  assert.equal(result.code, 'INVALID_ARGUMENT'); assert.equal(result.dispatched, true);
  assert.equal(result.resultConfirmed, true); assert.equal(result.safeToRetry, true);
  assert.equal(result.hint, 'verifyReadback: host rejected the write');
  const second = h.api('/command', { ...binding, tool: 'edit_structure', args: {} });
  const next = await client.next();
  client.send({ kind: 'result', id: next.id, ok: false, code: 'INVALID_ARGUMENT', error: 'refused', hint: 'line\nbreak' });
  assert.equal((await second).body.hint, 'line break');
});

test('legacy rollback failures and explicit negative flags cannot become safe to replay', { timeout: 8000 }, async t => {
  const h = await setup(t), client = await h.connect('installation-rollback'); await h.approve(client);
  const binding = await h.activate(client);
  for (const [plugin, code, resultConfirmed, safeToRetry] of [
    [{ code: 'ROLLBACK_FAILED' }, 'RESULT_UNCONFIRMED', false, false],
    [{ code: 'ROLLBACK_FAILED', causeCode: 'CONFLICT', resultConfirmed: true, safeToRetry: true }, 'RESULT_UNCONFIRMED', false, false],
    [{ code: 'WRITE_FAILED', causeCode: 'ROLLBACK_FAILED' }, 'RESULT_UNCONFIRMED', false, false],
    [{ code: 'WRITE_FAILED', resultConfirmed: false, safeToRetry: true }, 'WRITE_FAILED', false, false],
    [{ code: 'CONFLICT', resultConfirmed: true, safeToRetry: false }, 'CONFLICT', true, false],
  ]) {
    const response = h.api('/command', { ...binding, tool: 'update_node', args: {} });
    const command = await client.next();
    client.send({ kind: 'result', id: command.id, ok: false, error: 'raw failure', ...plugin });
    const { body, response: http } = await response;
    assert.equal(http.status, 422); assert.equal(body.dispatched, true);
    assert.equal(body.code, code); assert.equal(body.resultConfirmed, resultConfirmed); assert.equal(body.safeToRetry, safeToRetry);
    if (!resultConfirmed) assert.doesNotMatch(body.error, /raw failure/);
    if (code === 'RESULT_UNCONFIRMED') assert.equal(body.causeCode, 'ROLLBACK_FAILED');
  }
});

test('HMAC proofs use fresh challenges, reject replay and wrong proofs, and persist trust across restart', { timeout: 8000 }, async t => {
  const h = await setup(t), original = await h.connect('installation-hmac'), key = await h.approve(original);
  original.ws.terminate(); await once(original.ws, 'close');
  const resumed = await h.connect('installation-hmac'), challenge = await resumed.next();
  assert.equal(challenge.proof, mac(key, `server|${h.hub.state.serverId}|installation-hmac|${resumed.clientNonce}|${challenge.serverNonce}`));
  const signed = mac(key, `client|${h.hub.state.serverId}|installation-hmac|${resumed.clientNonce}|${challenge.serverNonce}`);
  resumed.send({ kind: 'authenticate', proof: signed }); assert.equal((await resumed.next()).kind, 'authenticated');
  const replay = await h.connect('installation-hmac'); await replay.next(); replay.send({ kind: 'authenticate', proof: signed });
  assert.equal((await replay.next()).code, 'AUTH_REJECTED');
  const invalid = await h.connect('installation-hmac'); await invalid.next(); invalid.send({ kind: 'authenticate', proof: 'f'.repeat(64) });
  assert.equal((await invalid.next()).code, 'AUTH_REJECTED');
  await h.hub.close();
  const restarted = createHub({ stateFile: h.stateFile, port: 0 }); await restarted.listen(); t.after(() => restarted.close());
  assert.equal(restarted.state.serverId, h.hub.state.serverId); assert.notEqual(restarted.state.instanceId, h.hub.state.instanceId);
  assert.equal(restarted.state.trusts['installation-hmac'], key);
  assert.equal(JSON.parse(await readFile(h.stateFile, 'utf8')).serverId, h.hub.state.serverId);
});

test('deactivation drains a pending receipt and invalidates the old binding', { timeout: 8000 }, async t => {
  const h = await setup(t), client = await h.connect('installation-drain'); await h.approve(client);
  const binding = await h.activate(client), response = h.api('/command', { ...binding, tool: 'canvas_context', args: {} });
  const command = await client.next(); client.send({ kind: 'deactivate' });
  assert.equal((await h.api('/command', { ...binding, tool: 'canvas_context', args: {} })).body.code, 'SCOPE_CHANGED');
  client.send({ kind: 'result', id: command.id, ok: true, value: { done: true } });
  assert.equal((await client.next()).kind, 'deactivated'); assert.equal((await response).body.value.done, true);
  assert.equal((await h.api('/canvases', { agentId: binding.agentId })).body.canvases.length, 0);
});

test('timeout and revocation return unconfirmed receipts without replaying writes', { timeout: 8000 }, async t => {
  const h = await setup(t, { commandTimeout: 120 }), client = await h.connect('installation-timeout'); await h.approve(client);
  assert.equal((await h.api('/state')).body.commandTimeoutMs, 120);
  const binding = await h.activate(client);
  const response = h.api('/command', { ...binding, tool: 'create_design', args: { pageId: 'page', nodes: [] } });
  await client.next();
  const result = (await response).body;
  assert.equal(result.code, 'RESULT_UNCONFIRMED'); assert.equal(result.resultConfirmed, false); assert.equal(result.safeToRetry, false); assert.equal(result.dispatched, true);
  assert.match(result.error, /写入结果未确认.*不要重放/);
  const revoked = await h.connect('installation-revoke'); await h.approve(revoked);
  const nextBinding = await h.activate(revoked), pending = h.api('/command', { ...nextBinding, tool: 'canvas_context', args: {} });
  await revoked.next(); await h.api('/admin/revoke', { installationId: 'installation-revoke' }, h.admin);
  const read = (await pending).body; assert.equal(read.code, 'RESULT_UNCONFIRMED'); assert.match(read.error, /读取结果未确认/);
  assert.equal((await h.api('/canvases', { agentId: nextBinding.agentId })).body.canvases.length, 0);
});

test('revocation rejects queued reactivation before the socket close completes', { timeout: 8000 }, async t => {
  const h = await setup(t), client = await h.connect('installation-revoke-race'); await h.approve(client);
  const binding = await h.activate(client);
  const serverSocket = [...h.hub.wss.clients].find(ws => ws.installationId === client.installationId);
  const close = serverSocket.close.bind(serverSocket); serverSocket.close = () => {};
  await h.api('/admin/revoke', { installationId: client.installationId }, h.admin);
  const received = once(serverSocket, 'message');
  client.send({ kind: 'activate', scope, capabilities: { nodeTree: true, screenshot: true } }); await received;
  assert.equal((await h.api('/canvases', { agentId: binding.agentId })).body.canvases.length, 0);
  close(1008);
});

test('Agent approval requires local secret and exact live request; reveals no credential and does not auto-approve', { timeout: 8000 }, async t => {
  const h = await setup(t), first = await h.connect('installation-agent-one'), second = await h.connect('installation-agent-two');
  const a = await first.next(), b = await second.next();
  const agentId = (await h.api('/agent/register', {})).body.agentId;
  const before = (await h.api('/canvases', { agentId })).body;
  assert.equal(before.canvases.length, 0); assert.equal(before.pendingConnections.length, 2);
  assert.deepEqual(h.hub.state.trusts, {});
  const args = { agentId, requestId: a.requestId, installationId: first.installationId };
  assert.equal((await h.api('/agent/approve', args, { 'x-hub-secret': '' })).body.code, 'AUTH_REQUIRED');
  assert.equal((await h.api('/agent/approve', args, { origin: 'https://evil.example' })).body.code, 'ORIGIN_REJECTED');
  assert.equal((await h.api('/agent/approve', { ...args, agentId: 'unknown' })).body.code, 'AGENT_NOT_FOUND');
  assert.equal((await h.api('/agent/approve', { ...args, installationId: second.installationId })).body.code, 'REQUEST_MISMATCH');
  assert.equal((await h.api('/agent/approve', { agentId, requestId: a.requestId })).body.code, 'INVALID_ARGUMENT');
  const approved = (await h.api('/agent/approve', args)).body;
  assert.deepEqual(approved, { approved: true, requestId: a.requestId, installationId: first.installationId });
  const trusted = await first.next(); assert.equal(trusted.kind, 'trusted'); assert.match(trusted.credential, /^[a-f0-9]{64}$/);
  assert.equal((await h.api('/agent/approve', args)).body.code, 'REQUEST_EXPIRED');
  const remaining = (await h.api('/state')).body.pendingConnections;
  assert.equal(remaining.length, 1); assert.equal(remaining[0].requestId, b.requestId);
  assert.equal(Object.hasOwn(h.hub.state.trusts, second.installationId), false);
  second.ws.terminate(); await once(second.ws, 'close');
  assert.equal((await h.api('/agent/approve', { agentId, requestId: b.requestId, installationId: second.installationId })).body.code, 'REQUEST_EXPIRED');
  assert.equal('credential' in approved, false); assert.equal(JSON.stringify(before).includes(trusted.credential), false);
});

test('color variable creation requires independent write and resource grants and forwards the exact scope', { timeout: 8000 }, async t => {
  const h = await setup(t), client = await h.connect('installation-variable-grants'); await h.approve(client);
  for (const [permissions, code] of [
    [{}, 'RESOURCES_DISABLED'],
    [{ allowResources: true }, 'VARIABLE_CREATION_DISABLED'],
    [{ allowResources: true, allowVariableCreation: false }, 'VARIABLE_CREATION_DISABLED'],
    [{ allowResources: false, allowVariableCreation: true }, 'RESOURCES_DISABLED'],
    [{ allowResources: true, allowVariableCreation: true, readOnly: true }, 'READ_ONLY'],
  ]) {
    const binding = await h.activate(client, permissions);
    const result = await h.api('/command', { ...binding, tool: 'ensure_color_variable', args: {} });
    assert.equal(result.response.status, 403);
    assert.equal(result.body.code, code); assert.equal(result.body.dispatched, false);
    assert.equal(result.body.safeToRetry, true);
    const [canvas] = (await h.api('/canvases', { agentId: binding.agentId })).body.canvases;
    assert.deepEqual(canvas.scope, { ...scope, allowResources: false, ...permissions });
  }
  assert.equal((await h.api('/command', { ...(await h.activate(client, { allowResources: true })), tool: 'ensure_number_variable', args: {} })).body.code, 'VARIABLE_CREATION_DISABLED');
  assert.equal((await h.api('/command', { ...(await h.activate(client, { allowResources: true, readOnly: true })), tool: 'set_variable_mode', args: {} })).body.code, 'READ_ONLY');
  assert.equal((await h.api('/command', { ...(await h.activate(client, {})), tool: 'set_variable_mode', args: {} })).body.code, 'RESOURCES_DISABLED');
  const permissions = { allowResources: true, allowVariableCreation: true };
  const binding = await h.activate(client, permissions);
  const args = { pageId: 'page', name: 'Brand', color: { r: 1, g: 0, b: 0, a: 1 } };
  const response = h.api('/command', { ...binding, tool: 'ensure_color_variable', args });
  const command = await client.next();
  assert.equal(command.tool, 'ensure_color_variable'); assert.deepEqual(command.args, args);
  assert.deepEqual(command.scope, { ...scope, ...permissions });
  client.send({ kind: 'result', id: command.id, ok: true, value: { variableId: 'color-1' } });
  const receipt = (await response).body;
  assert.match(receipt.commandId, /^[0-9a-f-]{36}$/);
  assert.deepEqual({ ok: receipt.ok, value: receipt.value }, { ok: true, value: { variableId: 'color-1' } });

  const legacy = await h.activate(client, { allowResources: true });
  const context = (await h.api('/context', { agentId: legacy.agentId })).body;
  assert.deepEqual(context.scope, { ...scope, allowResources: true });
  assert.equal((await h.api('/command', { ...legacy, tool: 'ensure_color_variable', args: {} })).body.code, 'SCOPE_CHANGED');
  assert.equal((await h.api('/command', { agentId: legacy.agentId, canvasSessionId: context.canvasSessionId, tool: 'ensure_color_variable', args: {} })).body.code, 'VARIABLE_CREATION_DISABLED');
});

test('page-wide variable operations keep the effective scope across discovery, bind and dispatch', { timeout: 8000 }, async t => {
  const h = await setup(t), client = await h.connect('installation-page-variables'); await h.approve(client);
  const args = { pageId: 'page' }, resources = { allowResources: true, allowVariableCreation: true };
  for (const [permissions, tools, code] of [
    [{ ...resources, kind: 'frame', rootId: 'frame', allowVariableDeletion: true }, ['set_variable_mode', 'delete_variable'], 'PAGE_SCOPE_REQUIRED'],
    [{ ...resources, allowVariableDeletion: true, readOnly: true }, ['set_variable_mode', 'delete_variable'], 'READ_ONLY'],
    [{ allowResources: false, allowVariableDeletion: true }, ['set_variable_mode', 'delete_variable'], 'RESOURCES_DISABLED'],
    [resources, ['delete_variable'], 'VARIABLE_DELETION_DISABLED'],
    [{ ...resources, allowVariableDeletion: false }, ['delete_variable'], 'VARIABLE_DELETION_DISABLED'],
  ]) {
    const { agentId } = await h.activate(client, permissions);
    const [canvas] = (await h.api('/canvases', { agentId })).body.canvases;
    const rebound = (await h.api('/bind', { agentId, canvasId: canvas.canvasId })).body;
    assert.deepEqual(rebound.scope, canvas.scope);
    assert.equal(canvas.scope.allowVariableDeletion, 'allowVariableDeletion' in permissions ? false : undefined);
    for (const tool of tools) {
      const denied = await h.api('/command', { agentId, canvasSessionId: rebound.canvasSessionId, tool, args: { ...args, allowVariableDeletion: true } });
      assert.equal(denied.response.status, 403); assert.equal(denied.body.code, code); assert.equal(denied.body.dispatched, false);
    }
  }
  for (const [tool, extra] of [['delete_variable', { allowVariableDeletion: true }], ['set_variable_mode', {}]]) {
    const permissions = { allowResources: true, ...extra };
    const first = await h.activate(client, permissions);
    const rebound = (await h.api('/context', { agentId: first.agentId })).body;
    assert.deepEqual(rebound.scope, { ...scope, ...permissions });
    assert.equal((await h.api('/command', { ...first, tool, args })).body.code, 'SCOPE_CHANGED');
    const call = h.api('/command', { agentId: first.agentId, canvasSessionId: rebound.canvasSessionId, tool, args });
    const command = await client.next(); assert.equal(command.tool, tool); assert.deepEqual(command.scope, rebound.scope);
    client.send({ kind: 'result', id: command.id, ok: true, value: { done: true } });
    assert.deepEqual((await call).body.value, { done: true });
    if (tool === 'set_variable_mode') assert.equal((await h.api('/command', { agentId: first.agentId, canvasSessionId: rebound.canvasSessionId, tool: 'delete_variable', args })).body.code, 'VARIABLE_DELETION_DISABLED');
  }
});

test('activation strictly rejects nonboolean variable creation and deletion grants', { timeout: 8000 }, async t => {
  const h = await setup(t);
  for (const key of ['allowVariableCreation', 'allowVariableDeletion']) for (const [index, value] of [null, 'true', 1, 0, [], {}].entries()) {
    const client = await h.connect(`installation-invalid-${key}-${index}`); await h.approve(client);
    client.send({ kind: 'activate', scope: { ...scope, allowResources: true, [key]: value }, capabilities: { nodeTree: true, screenshot: true } });
    const result = await client.next();
    assert.equal(result.kind, 'error'); assert.equal(result.code, 'INVALID_ARGUMENT');
    if (client.ws.readyState !== WebSocket.CLOSED) await once(client.ws, 'close');
    assert.equal((await h.api('/state')).body.active, false);
  }
});
test('viewport locating capability defaults false for legacy plugins and is allowed in read-only scope', { timeout: 8000 }, async t => {
  const h = await setup(t), client = await h.connect('installation-viewport-locate'); await h.approve(client);
  const legacy = await h.activate(client);
  const unsupported = await h.api('/command', { ...legacy, tool: 'locate_node', args: { pageId: 'page', nodeId: 'node-1' } });
  assert.equal(unsupported.response.status, 501); assert.equal(unsupported.body.code, 'UNSUPPORTED_CAPABILITY');
  assert.equal(unsupported.body.dispatched, false);
  const binding = await h.activate(client, { readOnly: true }, { nodeTree: true, screenshot: true, viewportLocate: true });
  const listed = (await h.api('/canvases', { agentId: binding.agentId })).body.canvases[0];
  assert.equal(listed.capabilities.viewportLocate, true);
  const args = { pageId: 'page', nodeId: 'node-1' };
  const response = h.api('/command', { ...binding, tool: 'locate_node', args });
  const command = await client.next();
  assert.equal(command.tool, 'locate_node'); assert.deepEqual(command.args, args);
  client.send({ kind: 'result', id: command.id, ok: true, value: { pageId: 'page', id: 'node-1', located: true } });
  assert.deepEqual((await response).body.value, { pageId: 'page', id: 'node-1', located: true });
});

test('invalid command timeouts fail before opening a Hub instead of becoming 1 ms timers', async t => {
  const dir = await mkdtemp(join(process.env.PI_SCRATCH_DIR || tmpdir(), 'canvas-timeout-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const previous = process.env.MASTERGO_HUB_COMMAND_TIMEOUT;
  try {
    for (const invalid of ['', '0', '-1', 'NaN', 'Infinity', '1.5', '2147483647']) {
      process.env.MASTERGO_HUB_COMMAND_TIMEOUT = invalid;
      assert.throws(() => createHub({ stateFile: join(dir, 'state.json'), port: 0 }), /MASTERGO_HUB_COMMAND_TIMEOUT/);
    }
    process.env.MASTERGO_HUB_COMMAND_TIMEOUT = '93001';
    const h = await setup(t);
    assert.equal((await h.api('/state')).body.commandTimeoutMs, 93001);
  } finally {
    if (previous === undefined) delete process.env.MASTERGO_HUB_COMMAND_TIMEOUT;
    else process.env.MASTERGO_HUB_COMMAND_TIMEOUT = previous;
  }
});

test('a stale plugin protocol is refused with VERSION_MISMATCH and leaves no activation', { timeout: 8000 }, async t => {
  const h = await setup(t);
  const ws = new WebSocket(`ws://127.0.0.1:${h.hub.state.port}/canvas`);
  t.after(() => ws.terminate());
  const received = [];
  ws.on('error', () => {});
  ws.on('message', raw => received.push(JSON.parse(String(raw))));
  await once(ws, 'open');
  const closed = once(ws, 'close');
  ws.send(JSON.stringify({ kind: 'hello', protocol: 1, installationId: 'installation-old', clientNonce: randomBytes(16).toString('hex') }));
  const [code, reason] = await closed;
  assert.equal(code, 1008);
  assert.equal(String(reason), 'VERSION_MISMATCH');
  assert.equal(received[0].code, 'VERSION_MISMATCH');
  assert.match(received[0].error, /协议/);
  const state = (await h.api('/state')).body;
  assert.equal(state.protocol, PROTOCOL);
  assert.equal(state.active, false);
  assert.deepEqual(state.capabilities, { agentApproval: true, commandReceipts: true, byteBudgetReads: true, chunkedImages: true });
});

test('a state file written by an older wire protocol still starts, and keeps its identity and trusts', { timeout: 10000 }, async t => {
  const dir = await mkdtemp(join(process.env.PI_SCRATCH_DIR || tmpdir(), 'canvas-hub-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const stateFile = join(dir, 'state.json');
  const serverId = 'server-upgrade', secret = 'b'.repeat(64), trust = { ['c'.repeat(32)]: 'd'.repeat(64) };
  // Whatever the previous wire protocol was, an upgrade only rewrites the marker. Refusing to start on a legacy
  // marker is what leaves the plugin panel reconnecting forever against a Hub that never listened.
  for (const protocol of [1, 2]) {
    await writeFile(stateFile, JSON.stringify({ protocol, port: 45917, serverId, instanceId: 'old', secret, trusts: trust, pid: 1 }));
    // The adapter reads the same file before it can start anything; this is the call that refused to connect.
    assert.equal(readHubState(stateFile).serverId, serverId);
    const hub = createHub({ stateFile, port: 0 });
    await hub.listen();
    try {
      const migrated = JSON.parse(await readFile(stateFile, 'utf8'));
      assert.equal(migrated.protocol, PROTOCOL);
      assert.equal(migrated.serverId, serverId);
      assert.equal(migrated.secret, secret);
      assert.deepEqual(migrated.trusts, trust);
      assert.equal(hub.state.serverId, serverId);
    } finally { await hub.close(); }
  }
  // A file from a newer protocol is a downgrade, not a migration: refuse it instead of guessing at its semantics.
  await writeFile(stateFile, JSON.stringify({ protocol: PROTOCOL + 1, serverId, instanceId: 'future', secret, trusts: trust }));
  assert.throws(() => createHub({ stateFile, port: 0 }), /状态无法读取或版本不兼容/);
});
