import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { fileURLToPath } from 'node:url';
import { webcrypto } from 'node:crypto';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { createHub } from '../hub.mjs';
import { pluginHarness, until, png } from './helpers/plugin-host.mjs';

const value = result => JSON.parse(result.content[0].text);
// The panel no longer offers scope, mode or permission controls: every canvas is opened on the whole current page
// with full authority. This is the contract the tests must hold the product to.
function assertFullPageGrant(scope, page) {
  assert.equal(scope.kind, 'page');
  assert.equal(scope.pageId, page.id);
  assert.equal(scope.rootId, page.id);
  assert.equal(scope.readOnly, false);
  for (const key of ['allowScreenshot', 'allowResources', 'allowVariableCreation', 'allowVariableDeletion']) {
    assert.equal(scope[key], true, key);
  }
}
async function setup(t, pluginOptions = {}, commandTimeout) {

  const directory = await mkdtemp(join(process.env.PI_SCRATCH_DIR || tmpdir(), 'canvas-integration-'));
  const stateFile = join(directory, 'hub.json');
  let hub = createHub({ stateFile, port: 0, commandTimeout }); await hub.listen();
  const port = hub.state.port;
  const plugin = pluginHarness(port, new Map(), pluginOptions);
  const client = new Client({ name: 'integration', version: '1' });
  await client.connect(new StdioClientTransport({ command: process.execPath, args: [fileURLToPath(new URL('../server.mjs', import.meta.url))], env: { ...process.env, MASTERGO_HUB_STATE: stateFile, MASTERGO_HUB_AUTOSTART: '0' } }));
  t.after(async () => { await plugin.close(); await client.close(); await hub.close(); await rm(directory, { recursive: true, force: true }); });
  const api = async (path, body, headers = {}) => {
    const response = await fetch(`http://127.0.0.1:${port}${path}`, { method: body === undefined ? 'GET' : 'POST', headers: { 'x-hub-secret': hub.state.secret, 'content-type': 'application/json', ...headers }, body: body === undefined ? undefined : JSON.stringify(body) });
    return { response, body: await response.json() };
  };
  async function approve() {
    const bootstrap = await api('/admin/bootstrap', {});
    assert.equal(bootstrap.response.status, 200);
    const token = new URLSearchParams(new URL(bootstrap.body.url).hash.slice(1)).get('bootstrap');
    const exchange = await api('/admin/exchange', { token });
    assert.equal(exchange.response.status, 200);
    const headers = { cookie: exchange.response.headers.get('set-cookie').split(';')[0], 'x-csrf-token': exchange.body.csrf };
    const requests = await api('/admin/requests', undefined, headers);
    assert.equal(requests.body.requests.length, 1);
    const approved = await api('/admin/approve', { requestId: requests.body.requests[0].requestId }, headers);
    assert.equal(approved.response.status, 200);
    return headers;
  }
  await until(() => plugin.element('file').textContent === '集成测试文件', 'host inspection');
  return { plugin, client, stateFile, api, approve,
    call: (name, args = {}) => client.callTool({ name, arguments: args }),
    get hub() { return hub; },
    async stopHub() { await hub.close(); },
    async restart() { await hub.close(); hub = createHub({ stateFile, port }); await hub.listen(); },
  };
}

test('production UI + plugin + real Hub + stdio: trust, scoped edits, tree, PNG, reopen and restart', { timeout: 25000 }, async t => {
  const h = await setup(t), p = h.plugin;
  await p.element('toggle').onclick();
  await until(() => p.element('state').textContent === '待接入', 'approval request');
  await h.approve();
  await until(() => p.element('state').textContent === '已开启', 'activation: ' + p.element('status').textContent);
  const trust = p.saved.get('canvas-bridge-trust');
  assert.ok(trust?.credential); assert.equal(trust.installationId.length, 32);
  const list = value(await h.call('list_canvases'));
  assert.equal(list.canvases.length, 1);
  assertFullPageGrant(list.canvases[0].scope, p.page);
  assert.equal((await h.call('use_canvas', { canvasId: list.canvases[0].canvasId })).isError, undefined);
  assert.equal(value(await h.call('canvas_context')).pageId, p.page.id);
  const create = await h.call('create_design', { pageId: p.page.id, nodes: [{ type: 'rect', name: '按钮', fill: '#3355FF', width: 150 }] });
  assert.equal(create.isError, undefined, JSON.stringify(create));
  const id = value(create).rootIds[0];
  assert.equal(p.nodes.get(id).parent, p.page);
  assert.equal(p.frame.children.length, 0, 'the authorized page receives new layers, not a single frame');
  const tree = value(await h.call('get_node_tree'));
  const detail = tree.root.children.find(node => node.id === id);
  assert.equal(detail.name, '按钮');
  assert.equal((await h.call('update_node', { pageId: p.page.id, id, patch: { fill: '#00AA66' } })).isError, undefined);
  const screenshot = await h.call('get_screenshot');
  assert.equal(screenshot.content[1].type, 'image');
  assert.deepEqual(Buffer.from(screenshot.content[1].data, 'base64'), png);
  const secondClient = new Client({ name: 'second-agent', version: '1' });
  t.after(() => secondClient.close());
  await secondClient.connect(new StdioClientTransport({ command: process.execPath, args: [fileURLToPath(new URL('../server.mjs', import.meta.url))], env: { ...process.env, MASTERGO_HUB_STATE: h.stateFile, MASTERGO_HUB_AUTOSTART: '0' } }));
  assert.equal(value(await secondClient.callTool({ name: 'canvas_context', arguments: {} })).pageId, p.page.id);
  await secondClient.close();
  const firstTree = value(await h.call('get_node_tree')).root;
  assert.equal(firstTree.id, p.page.id);
  assert.deepEqual(firstTree.children.map(node => node.id), [p.frame.id, id]);
  await p.element('toggle').onclick();
  await until(() => p.element('state').textContent === '未开启', 'close');
  assert.equal(value(await h.call('list_canvases')).canvases.length, 0);
  await p.element('toggle').onclick();
  await until(() => p.element('state').textContent === '已开启', 'saved trust reconnect');
  assert.deepEqual(p.saved.get('canvas-bridge-trust'), trust);
  p.page.selection = []; p.events.get('selectionchange')();
  const previousConnections = p.sockets.length;
  await h.restart();
  await until(() => p.sockets.length > previousConnections && p.element('state').textContent === '已开启', 'Hub restart reconnect', 8000);
  const afterRestart = value(await h.call('list_canvases'));
  assertFullPageGrant(afterRestart.canvases[0].scope, p.page);
  assert.equal(p.page.children.filter(node => node.name === '按钮').length, 1, 'writes were not replayed');
  assert.equal((await h.call('use_canvas', { canvasId: afterRestart.canvases[0].canvasId })).isError, undefined);
  assert.equal(value(await h.call('get_node_tree')).root.id, p.page.id);
  assert.equal(p.element('resetTrust').disabled, true);
  await p.element('toggle').onclick();
  await until(() => p.element('state').textContent === '未开启', 'stop before reset');
  await p.element('resetTrust').onclick();
  assert.equal(p.saved.get('canvas-bridge-trust'), null);
  p.page.selection = [p.frame]; p.events.get('selectionchange')();
  await p.element('toggle').onclick();
  await until(() => p.element('state').textContent === '待接入', 'explicit trust reset');
  await h.approve(); await until(() => p.element('state').textContent === '已开启', 'new trust');
  assert.notEqual(p.saved.get('canvas-bridge-trust').installationId, trust.installationId);
});

test('stopped update_nodes preserves per-item JSON in an MCP error and reports the counts in the panel', async t => {
  const h = await setup(t), p = h.plugin, pageId = p.page.id;
  await p.element('toggle').onclick();
  await until(() => p.element('state').textContent === '待接入', 'approval'); await h.approve();
  await until(() => p.element('state').textContent === '已开启', 'enabled'); await h.call('canvas_context');
  const { rootIds } = value(await h.call('create_design', { pageId, nodes: ['A', 'B', 'C'].map(name => ({ type: 'rect', name, width: 100 })) }));
  const [first, second, third] = rootIds.map(id => p.nodes.get(id));
  const run = async width => {
    const tree = value(await h.call('get_node_tree')).root;
    // New top-level layers land on the authorized page, next to the pre-existing frame.
    const nodes = tree.children.filter(({ id }) => rootIds.includes(id)).map(({ id }) => ({ id }));
    const receipt = await h.call('update_nodes', { pageId, nodes, patch: { width } });
    assert.equal(receipt.isError, true); const batch = value(receipt);
    assert.equal(batch.status, 'stopped'); assert.deepEqual(batch.results.map(item => item.id), rootIds);
    assert.doesNotMatch(p.element('task').textContent, /最近任务已完成/);
    return batch;
  };
  const credential = p.saved.get('canvas-bridge-trust').credential;
  second.resize = function (w) { this.width = w; throw Error(`native resize interrupted; credential=${credential}`); };
  const partial = await run(140);
  assert.deepEqual(partial.results.map(item => item.status), ['applied', 'result_unconfirmed', 'not_executed']);
  assert.equal(partial.resultConfirmed, false); assert.equal(partial.safeToRetry, false);
  assert.match(p.element('task').textContent, /部分已应用.*已应用 1，未执行 1，未确认 1.*只读核对.*勿重放/);
  assert.match(partial.results[1].error, /native resize interrupted/);
  assert.ok(!JSON.stringify(partial).includes(credential)); assert.ok(!p.element('task').textContent.includes(credential));
  assert.deepEqual([first.width, second.width, third.width], [140, 140, 100]);
  first.resize = () => { throw Error('native resize refused'); };
  const refused = await run(160);
  assert.deepEqual(refused.results.map(item => item.status), ['not_executed', 'not_executed', 'not_executed']);
  assert.equal(refused.resultConfirmed, true);
  assert.match(p.element('task').textContent, /已应用 0，未执行 3，未确认 0/);
  assert.deepEqual([first.width, second.width, third.width], [140, 140, 100]);
});

test('lost host receipt reconnects without replay or a late result reaching the new session', { timeout: 12000 }, async t => {
  const h = await setup(t), p = h.plugin;
  await p.element('toggle').onclick();
  await until(() => p.element('state').textContent === '待接入', 'approval'); await h.approve();
  await until(() => p.element('state').textContent === '已开启', 'first activation');
  const before = value(await h.call('list_canvases')).canvases[0];
  await h.call('use_canvas', { canvasId: before.canvasId });
  const deliver = p.mg.ui.postMessage; let lost;
  p.mg.ui.postMessage = m => {
    if (m.kind === 'result' && !lost) { lost = m; p.sockets[0].terminate(); }
    else deliver(m);
  };
  const result = value(await h.call('create_design', { pageId: p.page.id, nodes: [{ type: 'rect', name: 'once' }] }));
  assert.equal(result.code, 'RESULT_UNCONFIRMED'); assert.equal(result.safeToRetry, false);
  assert.ok(lost.ok);
  await until(() => /可能已写入.*get_command_receipt.*勿重放/.test(p.element('task').textContent), 'disconnected write guidance');
  await until(() => p.sockets.length > 1 && p.element('state').textContent === '已开启', 'automatic recovery with lost receipt');
  const after = value(await h.call('list_canvases')).canvases[0];
  assert.notEqual(after.canvasId, before.canvasId); assert.deepEqual(after.scope, before.scope);
  assert.equal((await h.call('use_canvas', { canvasId: after.canvasId })).isError, undefined);
  const tree = value(await h.call('get_node_tree'));
  assert.equal(tree.root.id, p.page.id);
  assert.deepEqual(tree.root.children.filter(n => n.name === 'once').map(n => n.id), [...lost.value.rootIds]);
  const ws = p.sockets.at(-1), send = ws.send.bind(ws), sent = [];
  ws.send = (data, ...args) => { sent.push(data); return send(data, ...args); };
  p.deliver(lost);
  assert.deepEqual(sent, []);
  assert.equal(p.hostMessages.filter(m => m.tool === 'create_design').length, 1);
});

test('timed out host write stays isolated across reconnect until it settles', { timeout: 12000 }, async t => {
  const h = await setup(t, {}, 500), p = h.plugin;
  await p.element('toggle').onclick();
  await until(() => p.element('state').textContent === '待接入', 'approval'); await h.approve();
  await until(() => p.element('state').textContent === '已开启', 'first activation');
  await h.call('canvas_context');
  let release;
  p.mg.loadFontAsync = () => new Promise(resolve => { release = resolve; });
  const pending = value(await h.call('create_design', { pageId: p.page.id, nodes: [{ type: 'text', name: 'slow', text: 'test' }] }));
  assert.equal(typeof release, 'function'); assert.equal(pending.code, 'RESULT_UNCONFIRMED');
  await until(() => p.sockets.length > 1 && p.element('state').textContent === '已开启', 'reconnect during host write');
  const canvas = value(await h.call('list_canvases')).canvases[0];
  assert.equal((await h.call('use_canvas', { canvasId: canvas.canvasId })).isError, undefined);
  const busy = value(await h.call('create_design', { pageId: p.page.id, nodes: [{ type: 'rect', name: 'blocked' }] }));
  assert.equal(busy.code, 'BUSY'); assert.match(busy.error, /本次请求未执行/);
  release();
  const oldId = p.hostMessages.find(m => m.tool === 'create_design').id;
  await until(() => p.receipts.some(m => m.kind === 'result' && m.id === oldId), 'old write settled');
  const tree = value(await h.call('get_node_tree'));
  assert.equal(tree.root.id, p.page.id); assert.ok(![...p.nodes.values()].some(n => n.name === 'blocked'));
  // Killed by the reconnect, the old write still settles exactly once, and it never lands twice on the page.
  assert.equal(p.receipts.filter(m => m.kind === 'result' && m.id === oldId).length, 1, 'the timed out write settled once, on its own command');
  assert.equal(p.sockets.length, 2);
});

test('panel warning keeps a slow write in flight until the native receipt, including during manual close', { timeout: 10000 }, async t => {
  const h = await setup(t, { uiDelays: { 120000: 50 } }, 4000), p = h.plugin;
  await p.element('toggle').onclick();
  await until(() => p.element('state').textContent === '待接入', 'approval'); await h.approve();
  await until(() => p.element('state').textContent === '已开启', 'enabled'); await h.call('canvas_context');
  const post = p.mg.ui.postMessage; let held;
  p.mg.ui.postMessage = message => { if (message.kind === 'result' && !held) held = message; else post(message); };
  const pending = h.call('create_design', { pageId: p.page.id, nodes: [{ type: 'rect', name: 'slow receipt' }] });
  await until(() => held && p.element('task').textContent.includes('仍在等待宿主回执'), 'advisory deadline');
  await p.element('toggle').onclick(); assert.equal(p.element('state').textContent, '关闭中');
  post(held); const result = await pending;
  const settled = value(result);
  assert.equal(settled.rootIds.length, 1);
  assert.equal(p.nodes.get(settled.rootIds[0]).name, 'slow receipt');
  assert.equal(p.nodes.get(settled.rootIds[0]).parent, p.page);
  await until(() => p.element('state').textContent === '未开启', 'drained');
  assert.equal(p.sockets.length, 1); assert.equal(p.hostMessages.filter(message => message.tool === 'create_design').length, 1);
});

test('production UI grants the whole current page with every permission, so writes and screenshots succeed until the page changes', { timeout: 15000 }, async t => {
  const h = await setup(t), p = h.plugin;
  // The read-only default, the screenshot refusal and the write refusal are gone with the old authorization policy:
  // the panel always requests full authority on the current page, and that grant has to be usable until a page switch.
  await p.element('toggle').onclick();
  await until(() => p.element('state').textContent === '待接入', 'approval'); await h.approve();
  await until(() => p.element('state').textContent === '已开启', 'enabled');
  const context = value(await h.call('canvas_context'));
  assert.equal(context.pageId, p.page.id);
  assertFullPageGrant(context.scope, p.page);
  const created = await h.call('create_design', { pageId: p.page.id, nodes: [{ type: 'rect', name: '允许写入', width: 120 }] });
  assert.equal(created.isError, undefined, JSON.stringify(created));
  const id = value(created).rootIds[0];
  assert.equal(p.nodes.get(id).parent, p.page);
  assert.equal((await h.call('update_node', { pageId: p.page.id, id, patch: { width: 240 } })).isError, undefined);
  assert.equal(value(await h.call('get_node_tree', { pageId: p.page.id, nodeId: id, depth: 0 })).root.width, 240);
  const screenshot = await h.call('get_screenshot');
  assert.equal(screenshot.isError, undefined, JSON.stringify(screenshot));
  assert.equal(screenshot.content[1].type, 'image');
  assert.deepEqual(Buffer.from(screenshot.content[1].data, 'base64'), png);
  p.mg.document.currentPage = { type: 'PAGE', id: 'page-2', name: '另一页', selection: [], children: [] };
  p.events.get('currentpagechange')();
  await until(() => p.element('state').textContent === '未开启', 'pause');
  assert.match(p.element('status').textContent, /页面已切换.*重新开启 MCP/);
  assert.equal(value(await h.call('get_node_tree')).code, 'SCOPE_CHANGED');
  assert.equal(value(await h.call('list_canvases')).canvases.length, 0);
  assert.equal(p.page.children.filter(node => node.name === '允许写入').length, 1);
});

test('a busy host thread keeps the socket and retries the handshake step instead of dropping the link', { timeout: 20000 }, async t => {
  const h = await setup(t, { uiDelays: { 1000: 150, 2000: 300, 5000: 200 } }), p = h.plugin;
  let peakSockets = 0;
  h.hub.wss.on('connection', () => { peakSockets = Math.max(peakSockets, h.hub.wss.clients.size); });
  await p.element('toggle').onclick();
  await until(() => p.element('state').textContent === '待接入', 'initial approval'); await h.approve();
  await until(() => p.element('state').textContent === '已开启', 'enabled');
  const trust = structuredClone(p.saved.get('canvas-bridge-trust')), initial = value(await h.call('list_canvases')).canvases[0], original = initial.scope;
  assertFullPageGrant(original, p.page); await h.call('use_canvas', { canvasId: initial.canvasId });
  const { rootIds: [id] } = value(await h.call('create_design', { pageId: p.page.id, nodes: [{ type: 'rect', name: 'only once' }] }));
  // No control can narrow the grant any more, so the frozen request is verified from what the retries actually sent.
  p.page.selection = []; p.events.get('selectionchange')();
  const sentScopes = () => p.hostMessages.filter(m => m.kind === 'control' && m.action === 'setScope').map(m => m.args);
  for (const action of ['setScope', 'bindActivation']) {
    const count = p.sockets.length, lost = p.holdNextControlReceipt(action, 2); p.sockets.at(-1).terminate();
    assert.ok((await lost).ok, 'the real host processed the control; only its acknowledgement was lost');
    await until(() => p.element('status').textContent.includes(`宿主主线程忙：${action}`), 'a busy host thread is reported as busy');
    // A missed deadline never tears the link down: the retry has to reach the very thread that was busy.
    assert.equal(p.sockets.length, count + 1);
    await until(() => p.element('hostRecovery').textContent.includes('插件窗口'), 'persistent host recovery instructions');
    assert.match(p.element('hostRecovery').textContent, /关闭整个「画布桥」插件窗口.*MasterGo.*插件菜单.*重新打开.*原范围和权限.*开启 MCP.*无需重置信任/);
    assert.equal(p.element('toggle').textContent, '关闭 MCP'); assert.equal(p.element('port').disabled, true, 'the panel stays locked while it recovers');
    await until(() => p.element('state').textContent === '已开启', 'automatic recovery');
    assert.equal(p.sockets.length, count + 1, 'recovery reuses the socket instead of re-handshaking');
    assert.equal(p.element('hostRecovery').textContent, '');
    const listing = value(await h.call('list_canvases'));
    assert.equal(listing.canvases.length, 1); assert.deepEqual(listing.pendingConnections, []);
    const canvas = listing.canvases[0]; assert.deepEqual(canvas.scope, original);
    await h.call('use_canvas', { canvasId: canvas.canvasId });
    assert.equal(value(await h.call('get_node_tree', { nodeId: id })).root.id, id);
  }
  assert.equal(peakSockets, 1); assert.equal(p.hostMessages.filter(m => m.tool === 'create_design').length, 1);
  assert.equal(p.hostMessages.filter(m => m.action === 'saveTrust').length, 1); assert.deepEqual(p.saved.get('canvas-bridge-trust'), trust);
  // The control args come from the plugin sandbox realm, so copy them before comparing the frozen page grant.
  assert.deepEqual({ ...sentScopes().at(-1) }, { ...original }, 'the retried handshake step reuses the frozen page grant');
});

test('a host thread that never answers stops the panel with a reload instruction instead of spinning', { timeout: 20000 }, async t => {
  const h = await setup(t, { uiDelays: { 1000: 100, 2000: 200, 5000: 150 } }), p = h.plugin;
  await p.element('toggle').onclick(); await until(() => p.element('state').textContent === '待接入', 'approval'); await h.approve();
  await until(() => p.element('state').textContent === '已开启', 'enabled');
  const count = p.sockets.length, lost = p.holdNextControlReceipt('setScope', 12); p.sockets.at(-1).terminate();
  assert.ok((await lost).ok, 'the host kept accepting controls; only the acknowledgements were lost');
  await until(() => p.element('state').textContent === '未开启', 'the panel stops instead of spinning');
  assert.match(p.element('status').textContent, /宿主主线程 60 秒无回执.*重新打开.*不要重放/);
  assert.equal(p.element('toggle').textContent, '开启 MCP');
  await until(() => h.hub.wss.clients.size === 0, 'the stale link is released for the next open');
  await new Promise(resolve => setTimeout(resolve, 300));
  assert.equal(p.sockets.length, count + 1, 'no retry storm after the verdict');
});

test('variable deletion and page-mode switching are covered by the page-wide grant and still reach the native API once', { timeout: 12000 }, async t => {
  const h = await setup(t), p = h.plugin, pageId = p.page.id;
  let variable = { id: 'test-color', name: 'Accent', collectionId: 'test-palette', type: 'COLOR', isExternal: false }, deletions = 0, switches = [];
  const collection = { id: 'test-palette', name: 'Test', isExternal: false,
    modes: [{ id: 'day', name: 'Day', collectionId: 'test-palette' }, { id: 'dark', name: 'Dark', collectionId: 'test-palette' }] };
  p.mg.variables = { getVariableById: id => variable?.id === id ? variable : null, getCollections: () => [collection],
    setPageVariableMode(collectionId, modeId, targetPageId) { switches.push({ collectionId, modeId, pageId: targetPageId }); },
    deleteVariable(id) { assert.equal(id, variable.id); deletions++; variable = null; } };
  // The old "deletion needs its own grant, creation permission is not enough" matrix is superseded: the panel always
  // sends allowVariableDeletion=true, so what still has to hold is the grant itself and its per-call enforcement.
  await p.element('toggle').onclick();
  await until(() => p.element('state').textContent === '待接入', 'approval'); await h.approve();
  await until(() => p.element('state').textContent === '已开启', 'enabled');
  const canvas = value(await h.call('list_canvases')).canvases[0];
  assertFullPageGrant(canvas.scope, p.page);
  assert.equal(canvas.scope.allowVariableDeletion, true);
  await h.call('use_canvas', { canvasId: canvas.canvasId });
  // Page scope is what unlocks page-level variable operations, and it is now always granted.
  const switched = await h.call('set_variable_mode', { pageId, collectionName: 'Test', modeName: 'Dark' });
  assert.equal(switched.isError, undefined, switched.content[0].text);
  assert.equal(value(switched).verifiedBy, 'native-sync-call');
  assert.deepEqual(switches, [{ collectionId: 'test-palette', modeId: 'dark', pageId }]);
  // A name that does not match the native variable is still refused before anything is deleted.
  const mismatch = await h.call('delete_variable', { pageId, variableId: 'test-color', name: 'Other' });
  assert.equal(mismatch.isError, true); assert.equal(value(mismatch).code, 'CONFLICT'); assert.equal(deletions, 0);
  const deleted = await h.call('delete_variable', { pageId, variableId: 'test-color', name: 'Accent' });
  assert.equal(deleted.isError, undefined, deleted.content[0].text);
  assert.equal(value(deleted).deleted, true); assert.equal(value(deleted).name, 'Accent');
  assert.equal(deletions, 1);
});

test('a late control failure cannot stop a new socket, but a real permanent scope refusal stops reconnection', { timeout: 12000 }, async t => {
  const h = await setup(t, { uiDelays: { 1000: 80, 2000: 150 } }), p = h.plugin;
  await p.element('toggle').onclick(); await until(() => p.element('state').textContent === '待接入', 'approval'); await h.approve();
  await until(() => p.element('state').textContent === '已开启', 'enabled');
  const trust = structuredClone(p.saved.get('canvas-bridge-trust'));
  const held = p.holdNextControlReceipt('setScope'); p.sockets[0].terminate(); const old = await held;
  p.sockets.at(-1).terminate();
  await until(() => p.sockets.length === 3 && p.element('state').textContent === '已开启', 'next socket enabled');
  p.deliver({ ...old, ok: false, error: 'late scope refusal', code: 'SCOPE_CHANGED' });
  assertFullPageGrant(value(await h.call('canvas_context')).scope, p.page);
  assert.equal(p.element('state').textContent, '已开启');
  // The grant now names the page itself, so the permanent refusal comes from the page it points at disappearing.
  const otherPage = p.createPage('page-2'); otherPage.name = '另一页';
  p.mg.document.currentPage = otherPage; p.sockets.at(-1).terminate();
  await until(() => p.element('state').textContent === '未开启', 'permanent host rejection');
  assert.match(p.element('status').textContent, /宿主拒绝 setScope.*SCOPE_CHANGED/);
  assert.equal(p.element('toggle').textContent, '开启 MCP');
  await new Promise(resolve => setTimeout(resolve, 350)); assert.equal(p.sockets.length, 4);
  assert.deepEqual(p.saved.get('canvas-bridge-trust'), trust); assert.equal((await h.api('/state')).body.active, false);
});

test('explicit trust revocation stops the panel and cannot silently re-enroll on the next open', { timeout: 10000 }, async t => {
  const h = await setup(t, { uiDelays: { 1000: 80 } }), p = h.plugin;
  await p.element('toggle').onclick(); await until(() => p.element('state').textContent === '待接入', 'approval');
  const admin = await h.approve(); await until(() => p.element('state').textContent === '已开启', 'enabled');
  const trust = structuredClone(p.saved.get('canvas-bridge-trust'));
  const revoked = await h.api('/admin/revoke', { installationId: trust.installationId }, admin);
  assert.equal(revoked.response.status, 200); await until(() => p.element('state').textContent === '未开启', 'revoked');
  assert.match(p.element('status').textContent, /信任已撤销/);
  await new Promise(resolve => setTimeout(resolve, 200)); assert.equal(p.sockets.length, 1);
  await p.element('toggle').onclick(); await until(() => p.element('state').textContent === '未开启', 'unrecognized saved trust');
  assert.match(p.element('status').textContent, /不再认可已保存的信任/); assert.deepEqual(p.saved.get('canvas-bridge-trust'), trust);
  await until(() => h.hub.wss.clients.size === 0, 'refused socket released');
  const state = (await h.api('/state')).body; assert.equal(state.active, false); assert.deepEqual(state.pendingConnections, []);
});

test('production UI retries transient BUSY without changing the authorized target', { timeout: 12000 }, async t => {
  const h = await setup(t), p = h.plugin;
  let blocked = false;
  h.hub.wss.on('connection', ws => {
    const send = ws.send.bind(ws);
    ws.send = (data, ...args) => {
      if (!blocked && JSON.parse(data).kind === 'activated') {
        blocked = true;
        return send(JSON.stringify({ kind: 'error', code: 'BUSY', error: 'Previous socket is still releasing' }), ...args);
      }
      return send(data, ...args);
    };
  });
  await p.element('toggle').onclick();
  await until(() => p.element('state').textContent === '待接入', 'approval'); await h.approve();
  await until(() => blocked && p.sockets.length >= 2 && p.element('state').textContent === '已开启', 'BUSY recovery', 7000);
  const canvases = value(await h.call('list_canvases')).canvases;
  assert.equal(canvases.length, 1); assertFullPageGrant(canvases[0].scope, p.page);
});

test('production UI recovers when initially offline and cancels a rapid enable/disable', { timeout: 12000 }, async t => {
  const h = await setup(t), p = h.plugin;
  const opening = p.element('toggle').onclick();
  await p.element('toggle').onclick(); await opening;
  await until(() => p.element('state').textContent === '未开启', 'cancel opening');
  assert.equal(p.sockets.length, 0);
  await h.stopHub(); await p.element('toggle').onclick();
  await until(() => p.element('state').textContent === '恢复中', 'initially offline');
  assert.match(p.element('status').textContent, /请保持 Agent 中的 canvas-bridge 运行/);
  assert.match(p.element('diag').textContent, /连接断开（代码 \d+）/);
  await h.restart();
  await until(() => p.element('state').textContent === '待接入', 'service comes online', 7000);
  await h.approve(); await until(() => p.element('state').textContent === '已开启', 'activation');
});

test('plugin without subtle authenticates saved trust, reconnects and rejects a bad server proof', { timeout: 15000 }, async t => {
  const h = await setup(t, { crypto: { getRandomValues: bytes => webcrypto.getRandomValues(bytes) }, forwardedMessages: true }), p = h.plugin;
  await p.element('toggle').onclick();
  assert.doesNotMatch(p.element('status').textContent, /不支持安全 HMAC/);
  await until(() => p.element('state').textContent === '待接入', 'approval without subtle');
  await h.approve(); await until(() => p.element('state').textContent === '已开启', 'first enable without subtle');
  const trust = structuredClone(p.saved.get('canvas-bridge-trust'));
  await p.element('toggle').onclick(); await until(() => p.element('state').textContent === '未开启', 'disable');
  await p.element('toggle').onclick(); await until(() => p.element('state').textContent === '已开启', 'HMAC authentication without subtle');
  assert.deepEqual(p.saved.get('canvas-bridge-trust'), trust);
  assert.equal(value(await h.call('canvas_context')).pageId, p.page.id);
  await h.restart(); await until(() => p.element('state').textContent === '已开启' && p.sockets.length >= 3, 'reconnect without subtle', 7000);
  await p.element('toggle').onclick(); await until(() => p.element('state').textContent === '未开启', 'disable before bad proof');
  h.hub.wss.on('connection', ws => {
    const send = ws.send.bind(ws);
    ws.send = (data, ...args) => { const message = JSON.parse(data); if (message.kind === 'challenge') message.proof = '0'.repeat(64); return send(JSON.stringify(message), ...args); };
  });
  await p.element('toggle').onclick();
  await until(() => p.element('status').textContent.includes('本机服务身份验证失败'), 'bad server proof rejected');
  assert.equal(p.element('state').textContent, '未开启');
  assert.equal(value(await h.call('list_canvases')).canvases.length, 0);
  assert.deepEqual(p.saved.get('canvas-bridge-trust'), trust);
});

test('production plugin is approved through MCP without terminal or browser and reuses saved trust', { timeout: 15000 }, async t => {
  const h = await setup(t, { crypto: { getRandomValues: bytes => webcrypto.getRandomValues(bytes) }, forwardedMessages: true }), p = h.plugin;
  await p.element('toggle').onclick(); await until(() => p.element('state').textContent === '待接入', 'waiting for Agent');
  assert.match(p.element('status').textContent, /直接在 Agent 中提出设计需求/);
  assert.doesNotMatch(p.element('status').textContent, /npm run manage/);
  const list = value(await h.call('list_canvases'));
  assert.equal(list.canvases.length, 0); assert.equal(list.pendingConnections.length, 1);
  const pending = list.pendingConnections[0];
  assert.equal(value(await h.call('canvas_context')).code, 'NO_ACTIVE_CANVAS');
  const approved = await h.call('approve_connection', { requestId: pending.requestId, installationId: pending.installationId });
  assert.equal(approved.isError, undefined); assert.equal(value(approved).approved, true);
  assert.equal('credential' in value(approved), false);
  await until(() => p.element('state').textContent === '已开启', 'Agent approved');
  assert.equal(value(await h.call('list_canvases')).pendingConnections.length, 0);
  const enabled = value(await h.call('list_canvases')).canvases[0];
  await h.call('use_canvas', { canvasId: enabled.canvasId });
  assert.equal(value(await h.call('canvas_context')).pageId, p.page.id);
  const trust = structuredClone(p.saved.get('canvas-bridge-trust'));
  await p.element('toggle').onclick(); await until(() => p.element('state').textContent === '未开启', 'disable');
  await p.element('toggle').onclick(); await until(() => p.element('state').textContent === '已开启', 'reconnect without new approval');
  assert.deepEqual(p.saved.get('canvas-bridge-trust'), trust);
  assert.equal(value(await h.call('list_canvases')).pendingConnections.length, 0);
});

test('an empty page keeps node PNG available after creation, while document reads and page PNG are refused independently', { timeout: 15000 }, async t => {
  const h = await setup(t), p = h.plugin;
  delete p.page.exportAsync;
  p.frame.remove(); p.page.selection = [];
  const document = { type: 'DOCUMENT', id: 'document-root', name: 'Document', parent: null };
  p.nodes.set(document.id, document); p.page.parent = document;
  // Page scope with screenshot permission is the fixed default now; nothing has to be selected in the panel first.
  await p.element('toggle').onclick();
  await until(() => p.element('state').textContent === '待接入', 'page approval');
  const pending = value(await h.call('list_canvases')).pendingConnections[0];
  await h.call('approve_connection', { requestId: pending.requestId, installationId: pending.installationId });
  await until(() => p.element('state').textContent === '已开启', 'empty page enabled');
  const canvas = value(await h.call('list_canvases')).canvases[0];
  assert.equal(canvas.scope.allowScreenshot, true); assert.equal(canvas.capabilities.screenshot, true);
  await h.call('use_canvas', { canvasId: canvas.canvasId });
  assert.equal(value(await h.call('canvas_context')).pageId, p.page.id);
  const empty = value(await h.call('get_node_tree'));
  assert.equal(empty.root.childrenCount, 0); assert.equal(empty.root.canExportPng, false);
  const connections = p.sockets.length;
  assert.equal(value(await h.call('get_node_tree', { nodeId: document.id })).code, 'OUTSIDE_SCOPE');
  assert.equal(p.element('task').textContent, '请求已拒绝：目标不在授权范围内');
  assert.equal(p.element('state').textContent, '已开启');
  assert.equal(p.sockets.length, connections);
  assert.equal(value(await h.call('get_screenshot')).code, 'UNSUPPORTED_CAPABILITY');
  assert.match(p.element('task').textContent, /不支持此操作.*支持的目标/);
  const created = await h.call('create_design', { pageId: p.page.id, nodes: [{ type: 'frame', name: 'PNG test', width: 200, height: 100 }] });
  assert.equal(created.isError, undefined, JSON.stringify(created));
  const id = value(created).rootIds[0];
  const tree = value(await h.call('get_node_tree'));
  assert.equal(tree.root.children[0].id, id); assert.equal(tree.root.children[0].canExportPng, true);
  const screenshot = await h.call('get_screenshot', { nodeId: id });
  assert.equal(screenshot.isError, undefined, JSON.stringify(screenshot));
  assert.deepEqual(Buffer.from(screenshot.content[1].data, 'base64'), png);
  assert.equal(p.element('task').textContent, '最近任务已完成');
  assert.equal(p.element('state').textContent, '已开启');
  assert.equal(p.sockets.length, connections);
});

test('A07: continuously edit one native layout page over stdio and preserve unrelated IDs', async t => {
  const h = await setup(t), p = h.plugin, pageId = p.page.id;
  // The panel always requests full authority on the current page, so a plain open is enough.
  await p.element('toggle').onclick();
  await until(() => p.element('state').textContent === '待接入', 'approval'); await h.approve();
  await until(() => p.element('state').textContent === '已开启', 'enabled');
  const call = async (tool, args = {}) => { const r = await h.call(tool, args); assert.ok(!r.isError, r.content[0].text); return value(r); };
  await call('canvas_context');
  const layout = { flexMode: 'VERTICAL', itemSpacing: 12, mainAxisSizingMode: 'AUTO' };
  const row = name => ({ type: 'frame', name, layout, children: [{ type: 'text', name: 'Label', text: name, width: 240, textAutoResize: 'HEIGHT' }] });
  const { rootIds: [page] } = await call('create_design', { pageId, nodes: [{ type: 'frame', name: 'Release checklist', width: 320, layout, children: [
    { type: 'text', name: 'Title', text: 'Release', width: 288, textAutoResize: 'HEIGHT' },
    { type: 'frame', name: 'Checks', layout, children: [row('Design'), row('Review')] },
    { type: 'text', name: 'Footer', text: 'Design operations' },
  ] }] });
  const read = async nodeId => (await call('get_node_tree', { pageId, nodeId, depth: 6 })).root;
  const image = async () => { const r = await h.call('get_screenshot', { nodeId: page }); assert.equal(r.content[1]?.type, 'image'); };
  const start = await read(page), [title, list, footer] = start.children, [a, b] = list.children;
  await image();
  const text = 'Release readiness: review the design, verify accessibility, and confirm the handoff with the team';
  await call('update_node', { pageId, id: title.id, patch: { text } });
  assert.equal(title.expectedSnapshot, undefined, 'a node read carries no conflict token');
  const { rootIds: [newRow] } = await call('create_design', { pageId, parentId: list.id, nodes: [row('Publish')] });
  const edit = async (operation, id, index) => call('edit_structure', { pageId, operation, id,
    ...(operation === 'delete' ? {} : { parentId: list.id, index }) });
  await edit('move', newRow, 1);
  const { id: copy } = await edit('duplicate', a.id, 2);
  assert.notEqual(copy, a.id);
  await edit('delete', b.id);
  const final = await read(page);
  assert.deepEqual(final.children.map(n => n.id), [title.id, list.id, footer.id]);
  assert.equal(final.children[0].text, text); assert.equal(final.children[0].textAutoResize, 'HEIGHT');
  assert.deepEqual(final.children[1].children.map(n => n.id), [a.id, newRow, copy]);
  assert.equal(final.children[1].children[0].children[0].id, a.children[0].id);
  assert.notEqual(final.children[1].children[2].children[0].id, a.children[0].id);
  assert.equal(final.layout.flexMode, 'VERTICAL'); assert.equal(final.children[1].layout.itemSpacing, 12);
  // Page scope means the new top-level layer lands on the page, next to the frame that already existed.
  assert.equal(p.nodes.get(page).parent, p.page);
  assert.equal((await read(p.frame.id)).childrenCount, 0);
  await image();
});

test('S4: catalog access from the page grant, native instance placement and exact fill reference over stdio', async t => {
  const h = await setup(t), p = h.plugin, pageId = p.page.id;
  const variable = { type: 'COLOR', id: 'v:accent', name: 'Accent', collectionId: 'brand', isExternal: false };
  let catalogReads = 0, binds = 0, ignoreBinding = false;
  p.mg.getTeamLibraryAsync = async () => { catalogReads++; return [{ id: 'lib1', name: 'Brand', componentList: [
    { type: 'COMPONENT', name: 'Badge', ukey: 'badge', componentSetUkey: 'badge-set' },
    { type: 'COMPONENT_SET', ukey: 'badge-set', properties: [{ type: 'VARIANT', name: 'Size', variantOptions: ['Small', 'Large'] }] },
  ] }]; };
  p.mg.importComponentByKeyAsync = async key => { assert.equal(key, 'badge'); return { type: 'COMPONENT', createInstance() {
    const n = p.mg.createRectangle(); n.type = 'INSTANCE';
    n.componentProperties = [{ id: 'button-label', name: 'Label', type: 'TEXT', value: 'Button' }];
    n.variantProperties = [{ property: 'Size', value: 'Small' }];
    n.setProperties = values => { n.componentProperties[0].value = values['button-label']; };
    n.setVariantPropertyValues = values => { n.variantProperties[0].value = values.Size; };
    return n;
  } }; };
  p.mg.variables = { getVariables: () => [variable], getVariableById: id => variable.id === id ? variable : null,
    async setVariableReferenceInLayer({ layerId, id, index, baseProperty }) { binds++; assert.equal(baseProperty, 'fillColor'); if (!ignoreBinding) p.nodes.get(layerId).fills[index].colorStyleId = id; } };
  const call = async (name, args = {}) => { const r = await h.call(name, args); assert.ok(!r.isError, r.content[0].text); return value(r); };
  const tree = async nodeId => (await call('get_node_tree', { nodeId })).root;
  const toggle = () => p.element('toggle').onclick();
  const enabled = () => until(() => p.element('state').textContent === '已开启', 'enabled');
  await toggle(); await until(() => p.element('state').textContent === '待接入', 'approval'); await h.approve(); await enabled();
  // The RESOURCES_DISABLED and READ_ONLY branches this test used to stage are superseded: resources and writes come
  // with the page grant, so the catalog is readable and instances placeable on the very first activation.
  assertFullPageGrant((await call('canvas_context')).scope, p.page);
  assert.equal((await call('list_canvases')).canvases[0].capabilities.screenshot, true);
  const [{ componentUkey }] = (await call('list_resources', { kind: 'component' })).resources;
  assert.ok(catalogReads >= 1);
  const details = await call('list_resources', { kind: 'component', componentUkey });
  assert.deepEqual(details.variants, [{ property: 'Size', options: ['Small', 'Large'], sourceUkey: 'badge-set' }]);
  const args = { pageId, componentUkey, parentId: p.frame.id };
  const instance = await call('create_component_instance', args); assert.equal(instance.node.type, 'INSTANCE'); assert.equal(instance.parentId, p.frame.id);
  const before = await tree(instance.id), props = before.instanceProperties;
  await call('update_node', { pageId, id: before.id,
    patch: { instanceProperties: { text: [{ id: props.componentProperties[0].id, value: '新建任务' }], variants: [{ property: props.variantProperties[0].property, value: 'Large' }] } } });
  const after = await tree(instance.id);
  assert.equal(after.type, 'INSTANCE'); assert.equal(after.parentId, instance.parentId);
  assert.equal(after.instanceProperties.componentProperties[0].value, '新建任务');
  assert.equal(after.instanceProperties.variantProperties[0].value, 'Large');
  const [{ variableId }] = (await call('list_resources', { kind: 'color' })).resources;
  const { rootIds: [id, other] } = await call('create_design', { pageId, nodes: ['Badge BG', 'Other'].map(name => ({ type: 'rect', name, fill: '#334455' })) });
  const bind = async nodeId => h.call('bind_color_variable', { pageId, id: nodeId, variableId, index: 0 });
  assert.equal(value(await bind(id)).colorStyleId, variableId); assert.equal((await tree(id)).fills[0].colorStyleId, variableId);
  ignoreBinding = true;
  const uncertain = value(await bind(other)); assert.equal(uncertain.code, 'RESULT_UNCONFIRMED'); assert.equal(uncertain.resultConfirmed, false); assert.equal(uncertain.safeToRetry, false); assert.equal(binds, 2);
  assert.equal(uncertain.causeCode, 'UNSUPPORTED_CAPABILITY'); assert.match(uncertain.hint, /color variable reference/);
  assert.match(p.element('task').textContent, /变量绑定结果未确认.*可能已写入.*先只读核对.*勿重放/);
  assert.ok(p.element('task').textContent.includes(uncertain.hint));
  assert.equal((await tree(other)).id, other, 'an explicit uncertain receipt preserves the original binding');
});

test('native argument and variable creation diagnostics reach stdio and the panel without leaking credentials', { timeout: 12000 }, async t => {
  const h = await setup(t), p = h.plugin, pageId = p.page.id;
  await p.element('toggle').onclick();
  await until(() => p.element('state').textContent === '待接入', 'approval'); await h.approve();
  await until(() => p.element('state').textContent === '已开启', 'enabled'); await h.call('canvas_context');
  const wire = [], ws = p.sockets[0], send = ws.send.bind(ws);
  ws.send = (data, ...args) => { const frame = JSON.parse(data); if (frame.kind === 'result' && !frame.ok) wire.push(frame); return send(data, ...args); };
  const malformed = () => h.call('create_design', { pageId, nodes: [{ type: 'frame', name: 'invalid', layout: { flexmode: 'VERTICAL' } }] });
  const invalid = value(await malformed());
  assert.equal(invalid.code, 'INVALID_ARGUMENT'); assert.equal(invalid.dispatched, true);
  const native = p.receipts.find(m => m.kind === 'result' && m.id === wire[0].id);
  assert.equal(native.fieldPath, 'nodes[0].layout.flexmode'); assert.equal(native.suggestion, 'flexMode');
  for (const key of ['fieldPath', 'suggestion', 'hint']) assert.equal(invalid[key], native[key]);
  assert.match(p.element('task').textContent, /字段：nodes\[0\]\.layout\.flexmode；建议使用 flexMode/);
  assert.equal(p.frame.children.length, 0);

  const credential = p.saved.get('canvas-bridge-trust').credential, collections = [];
  let nativeCreates = 0;
  p.mg.variables = { getCollections: () => collections, getVariables: () => [], getVariableById: () => null,
    getCollectionById: id => collections.find(c => c.id === id), getGroupList: () => [],
    createCollection(name) { const id = 'collection-1', collection = { id, name, isExternal: false, modes: [{ id: 'day', name: 'Day', collectionId: id }] }; collections.push(collection); return collection; },
    createVariable() { nativeCreates++; throw Object.assign(Error(`index not ready\r\ncredential=${credential}`), { code: 'INDEX_DELAY' }); } };
  const response = await h.call('ensure_color_variable', { pageId, collectionName: 'Test', name: 'Accent', color: '#123456' });
  assert.equal(response.isError, true); const failed = value(response);
  assert.equal(failed.code, 'RESULT_UNCONFIRMED'); assert.equal(failed.resultConfirmed, false); assert.equal(failed.safeToRetry, false);
  assert.equal(failed.causeCode, 'INDEX_DELAY'); assert.match(failed.hint, /createVariable: .*index not ready/);
  assert.deepEqual(failed.partialSideEffects, [
    { operation: 'createCollection', status: 'dispatched', returnedId: 'collection-1' },
    { operation: 'createVariable', status: 'dispatched', collectionId: 'collection-1' },
  ]);
  assert.equal(collections.length, 1); assert.equal(nativeCreates, 1);
  const message = p.element('task').textContent;
  assert.match(message, /变量创建结果未确认.*可能已写入.*先只读核对.*勿重放/);
  for (const detail of ['INDEX_DELAY', 'createVariable:', 'index not ready', 'createCollection', 'returnedId=collection-1']) assert.ok(message.includes(detail));
  for (const text of [message, JSON.stringify(wire.at(-1)), JSON.stringify(failed)]) assert.ok(!text.includes(credential));

  // Even a malformed forwarded host receipt is filtered at the UI boundary, not just by the Hub.
  const post = p.mg.ui.postMessage;
  p.mg.ui.postMessage = m => post(m.kind === 'result' ? { ...m, stack: 'private-stack', credential, error: `refused; Bearer ${credential}`,
    hint: 'x'.repeat(170), fieldPath: 'f'.repeat(161), causeCode: 'C'.repeat(65), suggestion: 'private-name', resultConfirmed: 'false',
    partialSideEffects: Array.from({ length: 12 }, () => ({ operation: 'createVariable', returnedId: credential, collectionId: 'c'.repeat(129), modeId: 'ok-id', name: 'private-name' })),
  } : m);
  const filtered = value(await malformed()), sent = wire.at(-1);
  assert.equal(sent.hint.length, 160); assert.equal(sent.partialSideEffects.length, 10);
  assert.deepEqual(sent.partialSideEffects[0], { operation: 'createVariable', modeId: 'ok-id' });
  for (const key of ['fieldPath', 'suggestion', 'causeCode', 'resultConfirmed', 'credential', 'stack']) assert.ok(!(key in sent));
  assert.deepEqual(filtered.partialSideEffects, sent.partialSideEffects);
  for (const text of [JSON.stringify(sent), JSON.stringify(filtered), p.element('task').textContent]) {
    assert.ok(!text.includes(credential)); assert.doesNotMatch(text, /private-name|private-stack/);
  }
});

test('file color token persists across page activations and independent stdio clients', { timeout: 25000 }, async t => {
  const h = await setup(t), p = h.plugin, collections = [], variables = [];
  p.mg.variables = {
    getCollections: () => collections, getCollectionById: id => collections.find(c => c.id === id),
    getGroupList: () => [], getModes: id => collections.find(c => c.id === id)?.modes,
    async createCollection(name) {
      const id = `col-${collections.length + 1}`, c = { id, name, isExternal: false, modes: [{ id: 'day', name: 'Default', collectionId: id }] };
      collections.push(c); return c;
    },
    getVariables: ({ collectionId, type } = {}) => variables.filter(v => (!collectionId || v.collectionId === collectionId) && (!type || v.type === type)),
    getVariableById: id => variables.find(v => v.id === id),
    async createVariable({ collectionId, name, type, value }) {
      const v = { id: `color-${variables.length + 1}`, collectionId, type, name, alias: '', isExternal: false, modes: { day: [{ floatData: [value.r, value.g, value.b, value.a] }] } };
      variables.push(v); return v;
    },
    async setVariableReferenceInLayer({ id, layerId, index, baseProperty }) {
      assert.equal(baseProperty, 'fillColor'); p.nodes.get(layerId).fills[index].colorStyleId = id;
    },
  };
  const call = async (c, name, args = {}) => { const r = await c.callTool({ name, arguments: args }); assert.ok(!r.isError, r.content[0].text); return value(r); };
  const activate = async (client, first) => {
    // No panel controls left to set: opening the panel already grants page scope with creation permission.
    await p.element('toggle').onclick();
    if (first) { await until(() => p.element('state').textContent === '待接入', 'first trust'); await h.approve(); }
    await until(() => p.element('state').textContent === '已开启', 'active');
    const canvas = (await call(client, 'list_canvases')).canvases[0];
    assertFullPageGrant(canvas.scope, p.mg.document.currentPage);
    assert.equal(canvas.scope.rootId, p.mg.document.currentPage.id);
    await call(client, 'use_canvas', { canvasId: canvas.canvasId });
  };
  async function design(client, name) {
    const pageId = p.mg.document.currentPage.id;
    let definition = { collectionName: 'Booking', name: 'action-primary', color: '#2563EB' };
    if (client !== h.client) {
      const [entry] = (await call(client, 'list_resources', { kind: 'color', query: 'primary' })).resources;
      const detail = await call(client, 'list_resources', { kind: 'color', variableId: entry.variableId });
      assert.deepEqual({ collectionName: detail.collectionName, name: detail.name, color: detail.color }, definition);
      definition = { collectionName: detail.collectionName, name: detail.name, color: detail.color };
    }
    const token = await call(client, 'ensure_color_variable', { pageId, ...definition });
    const { rootIds: [id] } = await call(client, 'create_design', { pageId, nodes: [{ type: 'rect', name, fill: '#ffffff' }] });
    const tree = async () => (await call(client, 'get_node_tree', { pageId, nodeId: id, depth: 0 })).root;
    await call(client, 'bind_color_variable', { pageId, id, index: 0, variableId: token.variableId });
    assert.equal((await tree()).fills[0].colorStyleId, token.variableId); return { id, token };
  }
  await activate(h.client, true); const login = await design(h.client, 'Login');
  const page2 = p.createPage('checkout-page'); page2.name = 'Checkout';
  p.mg.document.currentPage = page2; p.events.get('currentpagechange')();
  await until(() => p.element('state').textContent === '未开启' && p.element('page').textContent.includes('Checkout'), 'page switch invalidates activation');
  const next = new Client({ name: 'checkout-agent', version: '1' }); t.after(() => next.close());
  await next.connect(new StdioClientTransport({ command: process.execPath, args: [fileURLToPath(new URL('../server.mjs', import.meta.url))], env: { ...process.env, MASTERGO_HUB_STATE: h.stateFile, MASTERGO_HUB_AUTOSTART: '0' } }));
  await activate(next, false); const confirm = await design(next, 'Confirm');
  assert.equal(login.token.result, 'created'); assert.equal(confirm.token.result, 'reused');
  assert.equal(collections.length, 1); assert.equal(variables.length, 1); assert.equal(login.token.variableId, confirm.token.variableId);
  assert.notEqual(login.id, confirm.id); assert.equal(p.nodes.get(login.id).parent.id, p.page.id); assert.equal(p.nodes.get(confirm.id).parent.id, page2.id);
  assert.equal(p.nodes.get(login.id).fills[0].colorStyleId, p.nodes.get(confirm.id).fills[0].colorStyleId);
});

test('numeric tokens, multi-mode collections and page-mode switching work through the real Hub', { timeout: 25000 }, async t => {
  const h = await setup(t), p = h.plugin, collections = [], variables = [], layerModes = new Map(), switches = [];
  const modesOf = id => collections.find(collection => collection.id === id)?.modes ?? [];
  p.mg.variables = {
    getCollections: () => collections,
    getCollectionById: id => collections.find(collection => collection.id === id),
    getGroupList: () => [],
    getModes: id => modesOf(id),
    async createCollection(name) {
      const id = `col-${collections.length + 1}`, collection = { id, name, isExternal: false, modes: [{ id: `${id}-light`, name: 'Mode 1', collectionId: id }] };
      collections.push(collection); return collection;
    },
    async renameMode(id, modeId, name) { const mode = modesOf(id).find(entry => entry.id === modeId); mode.name = name; },
    async addMode(id, name) {
      const collection = collections.find(entry => entry.id === id);
      const mode = { id: `${id}-mode-${collection.modes.length + 1}`, name, collectionId: id };
      collection.modes.push(mode); return mode;
    },
    getVariables: ({ collectionId, type, resolve } = {}) => variables
      .filter(variable => (!collectionId || variable.collectionId === collectionId) && (!type || variable.type === type))
      .map(variable => {
        if (!resolve) return variable;
        const resolvedValues = {};
        for (const [modeId, values] of Object.entries(variable.modes)) resolvedValues[modeId] = { status: 'resolved', value: values[0] };
        return { ...variable, resolvedValues };
      }),
    getVariableById: id => variables.find(variable => variable.id === id),
    async createVariable({ collectionId, name, type, value }) {
      const variable = { id: `var-${variables.length + 1}`, collectionId, type, name, isExternal: false, modes: { [modesOf(collectionId)[0].id]: [value] } };
      variables.push(variable); return variable;
    },
    async setVariableValue({ id, modeId, value }) { const variable = variables.find(entry => entry.id === id); variable.modes[modeId] = [value]; return variable; },
    async setVariableReferenceInLayer({ id, layerId, paddingProperty, baseProperty }) {
      const variable = variables.find(entry => entry.id === id), mode = modesOf(variable.collectionId)[0], layer = p.nodes.get(layerId);
      if (paddingProperty === 'all') for (const side of ['paddingTop', 'paddingRight', 'paddingBottom', 'paddingLeft']) layer[side] = variable.modes[mode.id][0];
      if (baseProperty === 'opacity') layer.opacity = variable.modes[mode.id][0];
      layerModes.set(layerId, [{ collectionId: variable.collectionId, modeId: mode.id, modeName: mode.name, isExplicit: false, parentModeId: mode.id }]);
    },
    getLayerVariableModes: layerId => layerModes.get(layerId) ?? [],
    getLayerVariableValue: (variableId, layerId) => {
      const variable = variables.find(entry => entry.id === variableId);
      const bound = (layerModes.get(layerId) ?? []).find(entry => entry.collectionId === variable.collectionId);
      return { status: 'resolved', value: variable.modes[bound.modeId][0], resolvedModeId: bound.modeId, resolvedVia: [variableId] };
    },
    setPageVariableMode(collectionId, modeId, pageId) {
      switches.push({ collectionId, modeId, pageId });
      for (const [layerId, entries] of layerModes) {
        layerModes.set(layerId, entries.map(entry => entry.collectionId === collectionId ? { ...entry, modeId, parentModeId: modeId } : entry));
      }
    },
  };
  const call = async (name, args = {}) => { const result = await h.call(name, args); assert.ok(!result.isError, result.content[0].text); return value(result); };
  await p.element('toggle').onclick();
  await until(() => p.element('state').textContent === '待接入', 'first trust');
  await h.approve();
  await until(() => p.element('state').textContent === '已开启', 'active');
  const canvas = (await call('list_canvases')).canvases[0];
  assertFullPageGrant(canvas.scope, p.page);
  await call('use_canvas', { canvasId: canvas.canvasId });
  const pageId = p.mg.document.currentPage.id;
  const token = await call('ensure_number_variable', { pageId, collectionName: 'Theme', name: 'Space/Panel',
    modes: [{ name: 'Light', value: 16 }, { name: 'Dark', value: 8 }] });
  assert.equal(token.result, 'created'); assert.deepEqual(token.modes.map(mode => mode.value), [16, 8]);
  const { rootIds: [id] } = await call('create_design', { pageId, nodes: [{ type: 'frame', name: '卡片', width: 200,
    layout: { flexMode: 'VERTICAL', itemSpacing: 8, paddingTop: 4, paddingRight: 4, paddingBottom: 4, paddingLeft: 4 } }] });
  const tree = async () => (await call('get_node_tree', { pageId, nodeId: id, depth: 0 })).root;
  const bound = await call('bind_number_variable', { pageId, id, target: 'padding:all', variableId: token.variableId });
  assert.equal(bound.value, 16); assert.equal(bound.modeId, token.modes[0].modeId); assert.equal(bound.target, 'padding:all');
  assert.equal((await tree()).layout.paddingTop, 16);
  assert.equal(bound.verifiedBy, 'property-value-change');
  const equal = await h.call('bind_number_variable', { pageId, id, target: 'padding:right', variableId: token.variableId });
  assert.equal(equal.isError, true); assert.equal(value(equal).code, 'RESULT_UNCONFIRMED'); assert.equal(value(equal).safeToRetry, false);
  const switched = await call('set_variable_mode', { pageId, collectionName: 'Theme', modeName: 'Dark', probeLayerId: id });
  assert.equal(switched.verifiedBy, 'layer-mode-readback'); assert.equal(switched.modeId, token.modes[1].modeId);
  assert.deepEqual(switches, [{ collectionId: token.collectionId, modeId: token.modes[1].modeId, pageId }]);
  const detail = await call('list_resources', { kind: 'number', variableId: token.variableId });
  assert.deepEqual(detail.modes.map(mode => [mode.name, mode.value]), [['Light', 16], ['Dark', 8]]);
});

test('command receipt tells the agent what an unconfirmed write did, without replaying it', async t => {
  const h = await setup(t), p = h.plugin, pageId = p.page.id;
  await p.element('toggle').onclick();
  await until(() => p.element('state').textContent === '待接入', 'approval'); await h.approve();
  await until(() => p.element('state').textContent === '已开启', 'enabled'); await h.call('canvas_context');
  const created = value(await h.call('create_design', { pageId, nodes: [{ type: 'rect', name: 'receipt-once', width: 40 }] }));
  assert.match(created.commandId, /^[a-f0-9-]{36}$/);
  const nodes = p.nodes.size;
  const receipt = value(await h.call('get_command_receipt', { commandId: created.commandId }));
  assert.equal(receipt.found, true);
  assert.equal(receipt.receipt.commandId, created.commandId);
  assert.equal(receipt.receipt.tool, 'create_design');
  assert.equal(receipt.receipt.status, 'completed');
  assert.deepEqual(receipt.receipt.result.rootIds, created.rootIds);
  assert.equal(p.nodes.size, nodes, 'looking up a receipt must not create or replay anything');
  const unknown = value(await h.call('get_command_receipt', { commandId: 'no-such-command' }));
  assert.equal(unknown.found, false);
  assert.equal(unknown.status, 'unknown');
  const saved = p.saved.get('canvas-bridge-receipts');
  assert.ok(Array.isArray(saved), 'receipts must be persisted so they survive a reconnect');
  assert.equal(saved.some(entry => entry.commandId === created.commandId), true);
});
