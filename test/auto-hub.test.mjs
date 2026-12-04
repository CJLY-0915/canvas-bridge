import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm, readFile, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { once } from 'node:events';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { createAutoHub } from '../lib/auto-hub.mjs';
import { createHub } from '../hub.mjs';
import { statusService, stopService } from '../lib/local-service.mjs';
import { pluginHarness, until } from './helpers/plugin-host.mjs';

async function workspace(t) {
  const dir = await mkdtemp(join(process.env.PI_SCRATCH_DIR || tmpdir(), 'canvas-auto-'));
  const file = join(dir, 'hub.json');
  t.after(async () => { try { await stopService(file); } catch {} await rm(dir, { recursive: true, force: true }); });
  return file;
}
async function portForTest() {
  const server = createServer(); server.listen(0, '127.0.0.1'); await once(server, 'listening');
  const port = server.address().port; await new Promise(resolve => server.close(resolve)); return port;
}
async function adapter(t, file, port) {
  const client = new Client({ name: 'auto-hub-test', version: '1' });
  const transport = new StdioClientTransport({ command: process.execPath, args: [fileURLToPath(new URL('../server.mjs', import.meta.url))], env: { ...process.env, MASTERGO_HUB_STATE: file, MASTERGO_HUB_PORT: String(port), MASTERGO_HUB_AUTOSTART: '1' } });
  t.after(() => client.close()); await client.connect(transport);
  return client;
}
async function stateEventually(file, predicate, timeout = 6000) {
  const end = Date.now() + timeout;
  while (Date.now() < end) {
    try { const state = await statusService(file); if (predicate(state)) return state; } catch {}
    await new Promise(resolve => setTimeout(resolve, 40));
  }
  throw Error('Hub state did not converge');
}

test('Agent initialization starts Hub without a tool call; two adapters reuse it and recover owner exit', { timeout: 18000 }, async t => {
  const file = await workspace(t), port = await portForTest();
  const first = await adapter(t, file, port);
  const initial = await statusService(file);
  assert.equal(initial.running, true); assert.equal(initial.active, false);
  const second = await adapter(t, file, port);
  assert.equal((await statusService(file)).instanceId, initial.instanceId);
  await first.close();
  const recovered = await stateEventually(file, state => state.instanceId !== initial.instanceId, 8000);
  assert.equal(recovered.serverId, initial.serverId);
  const result = await second.callTool({ name: 'service_status', arguments: {} });
  assert.equal(JSON.parse(result.content[0].text).running, true);
  await second.close();
  await assert.rejects(statusService(file), /无法连接/);
});

test('automatic adapter connects plugin through first approval without any manual bridge command', { timeout: 12000 }, async t => {
  const file = await workspace(t), port = await portForTest(), client = await adapter(t, file, port);
  const plugin = pluginHarness(port, new Map(), { selfMessages: true }); t.after(() => plugin.close());
  await until(() => plugin.element('file').textContent === '集成测试文件', 'self-source inspection');
  await plugin.element('toggle').onclick();
  await until(() => plugin.element('state').textContent === '待接入', 'approval required');
  const state = JSON.parse(await readFile(file, 'utf8')), base = `http://127.0.0.1:${state.port}`;
  const api = async (path, body, extra = {}) => {
    const response = await fetch(base + path, { method: body === undefined ? 'GET' : 'POST', headers: { 'content-type': 'application/json', 'x-hub-secret': state.secret, ...extra }, body: body === undefined ? undefined : JSON.stringify(body) });
    assert.equal(response.ok, true); return { response, body: await response.json() };
  };
  const bootstrap = await api('/admin/bootstrap', {});
  const token = new URLSearchParams(new URL(bootstrap.body.url).hash.slice(1)).get('bootstrap');
  const exchanged = await api('/admin/exchange', { token });
  const admin = { cookie: exchanged.response.headers.get('set-cookie').split(';')[0], 'x-csrf-token': exchanged.body.csrf };
  const requests = await api('/admin/requests', undefined, admin);
  await api('/admin/approve', { requestId: requests.body.requests[0].requestId }, admin);
  await until(() => plugin.element('state').textContent === '已开启', 'activated');
  const context = JSON.parse((await client.callTool({ name: 'canvas_context', arguments: {} })).content[0].text);
  assert.equal(context.scope.rootId, plugin.page.id);
  const ownerBefore = (await statusService(file)).instanceId;
  await stopService(file);
  await stateEventually(file, current => current.instanceId !== ownerBefore);
  await until(() => plugin.element('state').textContent === '已开启' && plugin.sockets.length > 1, 'automatic restart and plugin reconnect', 7000);
  assert.equal(plugin.frame.children.length, 0);
});

test('automatic adapter reuses a manually started Hub and never shuts it down', { timeout: 10000 }, async t => {
  const file = await workspace(t), port = await portForTest(), hub = createHub({ stateFile: file, port }); await hub.listen();
  t.after(() => hub.close());
  const client = await adapter(t, file, port); await client.close();
  assert.equal((await statusService(file)).instanceId, hub.state.instanceId);
});

test('concurrent automatic controllers elect one listener; a foreign occupied port is preserved', { timeout: 10000 }, async t => {
  const file = await workspace(t), port = await portForTest();
  const first = createAutoHub({ stateFile: file, port }), second = createAutoHub({ stateFile: file, port });
  t.after(async () => { await first.close(); await second.close(); });
  const [a, b] = await Promise.all([first.ensure(), second.ensure()]);
  assert.equal(a.instanceId, b.instanceId);
  await first.close(); await second.close();
  const foreign = createServer((req, res) => { res.writeHead(403, { 'content-type': 'application/json' }); res.end('{}'); });
  foreign.listen(0, '127.0.0.1'); await once(foreign, 'listening');
  t.after(() => new Promise(resolve => { foreign.closeAllConnections(); foreign.close(resolve); }));
  const before = JSON.parse(await readFile(file, 'utf8')); before.port = foreign.address().port;
  await writeFile(file, JSON.stringify(before));
  const invalid = createAutoHub({ stateFile: file }); t.after(() => invalid.close());
  await assert.rejects(invalid.ensure(), /身份验证/);
  assert.equal(foreign.listening, true);
  assert.deepEqual(JSON.parse(await readFile(file, 'utf8')), before);
});

test('next-turn discovery waits for the saved plugin after adapter exit and edits the original node once', { timeout: 25000 }, async t => {
  const file = await workspace(t), port = await portForTest();
  let client = await adapter(t, file, port);
  const plugin = pluginHarness(port, new Map(), { forwardedMessages: true }); t.after(() => plugin.close());
  const call = async (name, args = {}) => {
    const result = await client.callTool({ name, arguments: args });
    assert.equal(result.isError, undefined, JSON.stringify(result));
    return JSON.parse(result.content[0].text);
  };
  await until(() => plugin.element('file').textContent === '集成测试文件', 'inspect');
  plugin.element('mode').value = 'edit';
  await plugin.element('toggle').onclick();
  await until(() => plugin.element('state').textContent === '待接入', 'first registration');
  const pending = (await call('list_canvases')).pendingConnections[0];
  await call('approve_connection', { requestId: pending.requestId, installationId: pending.installationId });
  await until(() => plugin.element('state').textContent === '已开启', 'enabled');
  let context = await call('canvas_context');
  const originalBinding = context.scope;
  const created = await call('create_design', { pageId: plugin.page.id, nodes: [{ type: 'rect', name: 'Original', width: 160, height: 48 }] });
  const id = created.rootIds[0], trust = structuredClone(plugin.saved.get('canvas-bridge-trust'));
  plugin.page.selection = []; plugin.events.get('selectionchange')();
  for (const discoveryTool of ['list_canvases', 'canvas_context']) {
    const previous = await statusService(file), socketsBefore = plugin.sockets.length;
    await client.close();
    await until(() => plugin.element('state').textContent === '恢复中', 'owner exited');
    if (discoveryTool === 'canvas_context') {
      await until(() => plugin.sockets.length >= socketsBefore + 3, 'bounded offline retries', 6500);
    }
    client = await adapter(t, file, port);
    assert.notEqual((await statusService(file)).instanceId, previous.instanceId);
    const discovered = await call(discoveryTool);
    if (discoveryTool === 'list_canvases') {
      assert.equal(discovered.canvases.length, 1, 'discovery must wait rather than report a transient empty list');
      assert.equal(discovered.pendingConnections.length, 0, 'saved trust requires no new approval');
      await call('use_canvas', { canvasId: discovered.canvases[0].canvasId });
      context = await call('canvas_context');
    } else context = discovered;
    assert.deepEqual(context.scope, originalBinding);
    await call('get_node_tree', { nodeId: id });
    await call('update_node', { pageId: plugin.page.id, id, patch: { fill: '#00AA66', width: 200 } });
    assert.equal((await call('get_node_tree', { nodeId: id })).root.width, 200);
    assert.equal(plugin.page.children.filter(node => node.name === 'Original').length, 1, 'reconnect must never replay creation');
    assert.deepEqual(plugin.saved.get('canvas-bridge-trust'), trust);
  }
  assert.equal(plugin.hostMessages.filter(m => m.kind === 'command' && m.tool === 'create_design').length, 1);
  assert.equal(plugin.hostMessages.filter(m => m.kind === 'command' && m.tool === 'update_node').length, 2);
});

test('discovery with no plugin is bounded and does not imply trust was revoked', { timeout: 10000 }, async t => {
  const file = await workspace(t), port = await portForTest(), client = await adapter(t, file, port);
  const start = performance.now();
  const result = await client.callTool({ name: 'list_canvases', arguments: {} });
  assert.equal(result.isError, undefined);
  const list = JSON.parse(result.content[0].text);
  assert.deepEqual(list.canvases, []); assert.deepEqual(list.pendingConnections, []);
  assert.ok(performance.now() - start >= 4500);
  assert.ok(performance.now() - start < 8000);
  assert.equal(list.connectionState, 'not_connected');
  assert.match(list.nextAction, /已保存.*信任.*无需.*批准/);
});
