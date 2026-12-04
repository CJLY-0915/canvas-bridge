import test from 'node:test';
import assert from 'node:assert/strict';
import { createHmac, webcrypto } from 'node:crypto';
import { once } from 'node:events';
import { WebSocketServer } from 'ws';
import { pluginHarness, until } from './helpers/plugin-host.mjs';
import { bridgeVersion } from '../lib/version.mjs';

const tick = () => new Promise(resolve => setImmediate(resolve));

// A minimal bridge peer: it grants trust on the first hello, answers a reconnect with the saved-credential
// challenge, and records every activation so a test can read the scope the panel actually committed to.
async function connectedPanel(t, options = {}) {
  const server = new WebSocketServer({ host: '127.0.0.1', port: 0 });
  await once(server, 'listening');
  const activations = [];
  server.on('connection', ws => ws.on('message', raw => {
    const message = JSON.parse(String(raw));
    if (message.kind === 'hello' && !activations.length) {
      ws.send(JSON.stringify({ kind: 'approval_required', serverId: 'test-server', requestId: 'test-request' }));
      ws.send(JSON.stringify({ kind: 'trusted', serverId: 'test-server', credential: 'b'.repeat(64) }));
    } else if (message.kind === 'hello') {
      const serverNonce = 'c'.repeat(32);
      const proof = createHmac('sha256', 'b'.repeat(64)).update(`server|test-server|${message.installationId}|${message.clientNonce}|${serverNonce}`).digest('hex');
      ws.send(JSON.stringify({ kind: 'challenge', serverId: 'test-server', serverNonce, proof }));
    } else if (message.kind === 'authenticate') {
      ws.send(JSON.stringify({ kind: 'authenticated', serverId: 'test-server' }));
    } else if (message.kind === 'activate') {
      const activationId = `activation-${activations.length + 1}`;
      activations.push({ ...message, activationId });
      ws.send(JSON.stringify({ kind: 'activated', activationId }));
    }
  }));
  const plugin = pluginHarness(server.address().port, new Map(), options);
  t.after(async () => {
    await plugin.close();
    for (const ws of server.clients) ws.terminate();
    await new Promise(resolve => server.close(resolve));
  });
  if (options.setScopeReceipt) {
    // Stands in for a host that answers setScope with something other than the request it received.
    const receive = plugin.mg.ui.onmessage;
    plugin.mg.ui.onmessage = message => {
      if (message.action !== 'setScope' && message.action !== 'bindActivation') return receive(message);
      const value = message.action === 'setScope' ? options.setScopeReceipt({ ...message.args }) : { ...message.args };
      plugin.mg.ui.postMessage({ kind: 'control_result', channel: message.channel, id: message.id, ok: true, value });
    };
  }
  await until(() => plugin.element('file').textContent === '集成测试文件', 'canvas ready');
  return { plugin, server, activations };
}

// A command takes the same route the Hub uses, so its receipt shows what the local authorization let through.
async function runCommand(plugin, activation, command) {
  plugin.mg.ui.onmessage({ ...command, kind: 'command', channel: plugin.channel(), scope: { ...activation.scope }, activationId: activation.activationId });
  await until(() => plugin.receipts.some(item => item.kind === 'result' && item.id === command.id), 'command receipt');
  return plugin.receipts.find(item => item.kind === 'result' && item.id === command.id);
}

test('UI reads host context with parent, iframe-self and native source-less receipts without a Hub', async t => {
  for (const options of [{}, { nativeMessages: true }, { selfMessages: true }]) {
    const plugin = pluginHarness(1, new Map(), options); t.after(() => plugin.close());
    await until(() => plugin.element('file').textContent === '集成测试文件', 'host inspection');
    assert.equal(plugin.element('state').textContent, '未开启');
    assert.equal(plugin.element('diag').textContent, `画布桥 ${bridgeVersion} · 尚未连接`);
    assert.equal(plugin.element('documentId').textContent, '文件 ID doc-1');
    assert.equal(plugin.element('toggle').disabled, false);
    assert.equal(plugin.element('retryInspect').hidden, true);
    assert.equal(plugin.sockets.length, 0);
  }
});

test('UI always authorizes the current page with every permission when MCP is opened', async t => {
  const plugin = pluginHarness(1, new Map()); t.after(() => plugin.close());
  await until(() => plugin.element('file').textContent === '集成测试文件', 'host inspection');
  await plugin.element('toggle').onclick();
  const request = plugin.hostMessages.find(message => message.action === 'setScope');
  assert.deepEqual({ ...request.args }, {
    documentId: 'doc-1', pageId: 'page-1', kind: 'page', rootId: 'page-1',
    readOnly: false, allowScreenshot: true, allowResources: true, allowVariableCreation: true, allowVariableDeletion: true,
  });
});

test('UI accepts channel-correlated host receipts forwarded by a different window', async t => {
  for (const stringMessages of [false, true]) {
    const plugin = pluginHarness(1, new Map(), { forwardedMessages: true, stringMessages }); t.after(() => plugin.close());
    await until(() => plugin.element('file').textContent === '集成测试文件', 'forwarded host inspection');
    assert.equal(plugin.element('state').textContent, '未开启');
    assert.equal(plugin.element('toggle').disabled, false);
    assert.equal(plugin.sockets.length, 0);
  }
});

test('closed and reopened plugin initializes a fresh message channel without clearing saved trust', async t => {
  const saved = new Map([['canvas-bridge-trust', { installationId: 'a'.repeat(32), serverId: 'saved-server', credential: 'b'.repeat(64) }]]);
  const first = pluginHarness(1, saved, { nativeMessages: true });
  await until(() => first.element('file').textContent === '集成测试文件', 'first open');
  const channel = first.channel(); await first.close();
  const reopened = pluginHarness(1, saved, { nativeMessages: true }); t.after(() => reopened.close());
  await until(() => reopened.element('file').textContent === '集成测试文件', 'reopen');
  assert.notEqual(reopened.channel(), channel);
  assert.equal(saved.get('canvas-bridge-trust').serverId, 'saved-server');
});

test('UI rejects unrelated receipts, exposes host timeout and recovers through explicit inspect retry', { timeout: 8000 }, async t => {
  const plugin = pluginHarness(1, new Map(), { nativeMessages: true, dropHostMessages: true }); t.after(() => plugin.close());
  const request = plugin.hostMessages[0];
  const forged = { kind: 'control_result', id: request.id, channel: plugin.channel(), ok: true, value: { fileName: 'Forged', selection: [], pageName: 'Forged', pageListenerAvailable: true } };
  plugin.deliverEvent({ source: {}, data: { ...forged, channel: 'f'.repeat(32) } });
  plugin.deliverEvent({ source: null, data: { ...forged, channel: '0'.repeat(32) } });
  plugin.deliverEvent({ source: null, data: { ...forged, id: 'unknown' } });
  plugin.deliverEvent({ source: {}, data: { ...forged, ok: 'true' } });
  plugin.deliverEvent({ source: {}, data: { ...forged, kind: 'unrelated' } });
  await tick(); assert.notEqual(plugin.element('file').textContent, 'Forged');
  await until(() => plugin.element('state').textContent === '初始化失败', 'visible timeout', 6500);
  assert.equal(plugin.element('file').textContent, '未能读取当前文件');
  assert.match(plugin.element('status').textContent, /宿主消息通道未响应/);
  assert.match(plugin.element('status').textContent, /阶段=initialize/);
  assert.match(plugin.element('status').textContent, /收到=5，协议消息=4，通道匹配=2/);
  assert.equal(plugin.element('retryInspect').hidden, false);
  assert.equal(plugin.element('toggle').disabled, true);
  plugin.resumeHost(); await plugin.element('retryInspect').onclick();
  assert.equal(plugin.element('file').textContent, '集成测试文件');
  assert.equal(plugin.element('state').textContent, '未开启');
  assert.equal(plugin.element('toggle').disabled, false);
  assert.equal(plugin.sockets.length, 0);
});

test('inactive UI invalidates a previously read selection after inspect timeout and can retry', { timeout: 9000 }, async t => {
  const plugin = pluginHarness(1, new Map()); t.after(() => plugin.close());
  await until(() => plugin.element('file').textContent === '集成测试文件', 'first inspection');
  const receive = plugin.mg.ui.onmessage;
  plugin.mg.ui.onmessage = () => {};
  plugin.events.get('selectionchange')();
  await until(() => plugin.element('status').textContent.includes('阶段=inspect'), 'refresh timeout', 6500);
  assert.equal(plugin.element('retryInspect').hidden, false);
  // The stale context is dropped, so an unopened panel never keeps acting on a selection it could not re-read.
  assert.equal(plugin.element('file').textContent, '未能读取当前文件');
  assert.equal(plugin.element('documentId').textContent, '');
  assert.equal(plugin.element('toggle').disabled, true);
  plugin.page.selection = [];
  plugin.mg.ui.onmessage = receive;
  await plugin.element('retryInspect').onclick();
  assert.equal(plugin.element('retryInspect').hidden, true);
  assert.equal(plugin.element('file').textContent, '集成测试文件');
  // Selection no longer gates opening: authorization is the current page, whatever is selected.
  assert.equal(plugin.element('toggle').disabled, false);
  plugin.page.selection = [plugin.frame]; plugin.events.get('selectionchange')();
  await until(() => !plugin.element('toggle').disabled, 'fresh frame');
  assert.equal(plugin.sockets.length, 0);
});

test('UI reports a mismatched host version from a forwarded receipt', async t => {
  const plugin = pluginHarness(1, new Map(), { dropHostMessages: true }); t.after(() => plugin.close());
  const request = plugin.hostMessages[0];
  plugin.deliverEvent({ source: {}, data: { kind: 'control_result', id: request.id, channel: plugin.channel(), ok: true, value: { ready: true, bridgeVersion: '0.3.1' } } });
  await tick();
  assert.equal(plugin.element('state').textContent, '初始化失败');
  assert.match(plugin.element('status').textContent, /版本不一致/);
  assert.equal(plugin.element('toggle').disabled, true);
  assert.equal(plugin.element('retryInspect').hidden, false);
});

test('missing or failing secure random support reports initialization errors without unsafe fallback', async t => {
  for (const crypto of [undefined, {}, { getRandomValues() { throw Error('random source unavailable'); } }]) {
    const plugin = pluginHarness(1, new Map(), { crypto }); t.after(() => plugin.close());
    assert.equal(plugin.element('state').textContent, '初始化失败');
    assert.equal(plugin.element('file').textContent, '未能读取当前文件');
    assert.equal(plugin.element('toggle').disabled, true);
    assert.equal(plugin.hostMessages.length, 0);
    assert.match(plugin.element('status').textContent, /安全随机数|random source unavailable/);
  }
});

test('missing Web Crypto HMAC still reads file and starts the local connection', async t => {
  const plugin = pluginHarness(1, new Map(), { crypto: { getRandomValues: bytes => webcrypto.getRandomValues(bytes) } }); t.after(() => plugin.close());
  await until(() => plugin.element('file').textContent === '集成测试文件', 'file read without subtle crypto');
  await plugin.element('toggle').onclick();
  assert.doesNotMatch(plugin.element('status').textContent, /不支持安全 HMAC/);
  assert.equal(plugin.sockets.length, 1);
});

test('variable creation is always granted on the current page and reaches the host', async t => {
  const { plugin, activations } = await connectedPanel(t);
  await plugin.element('toggle').onclick();
  await until(() => plugin.element('state').textContent === '已开启', 'activation');
  assert.equal(activations[0].scope.allowResources, true);
  assert.equal(activations[0].scope.allowVariableCreation, true);
  // The harness host exposes no variables API, so an authorized creation stops at the capability, never at the grant.
  const receipt = await runCommand(plugin, activations[0], { id: 'create-1', tool: 'ensure_color_variable',
    args: { pageId: 'page-1', collectionName: 'Semantic', name: 'Brand', color: '#FF0000' } });
  assert.equal(receipt.ok, false);
  assert.equal(receipt.code, 'UNSUPPORTED_CAPABILITY');
});

test('variable deletion is granted with the page authorization and deletes without a separate opt-in', async t => {
  const { plugin, activations } = await connectedPanel(t);
  const variables = new Map([['variable-1', { id: 'variable-1', name: 'Brand', type: 'COLOR', isExternal: false, collectionId: 'collection-1' }]]);
  plugin.mg.variables = { getVariableById: id => variables.get(id) ?? null, deleteVariable: id => { variables.delete(id); } };
  await plugin.element('toggle').onclick();
  await until(() => plugin.element('state').textContent === '已开启', 'activation');
  assert.equal(activations[0].scope.allowVariableDeletion, true);
  const receipt = await runCommand(plugin, activations[0], { id: 'delete-1', tool: 'delete_variable',
    args: { pageId: 'page-1', variableId: 'variable-1', name: 'Brand' } });
  assert.equal(receipt.ok, true);
  assert.equal(receipt.value.deleted, true);
  assert.equal(variables.size, 0);
});

test('UI reconnect reuses the confirmed page scope and never downgrades its permissions', { timeout: 10000 }, async t => {
  const { plugin, activations } = await connectedPanel(t, { viewportLocate: true });
  await plugin.element('toggle').onclick();
  await until(() => plugin.element('state').textContent === '已开启', 'first activation');
  assert.equal(activations[0].capabilities.nodeSearch, true);
  assert.equal(activations[0].capabilities.viewportLocate, true);
  const original = activations[0].scope;
  assert.deepEqual({ ...original }, {
    documentId: 'doc-1', pageId: 'page-1', kind: 'page', rootId: 'page-1',
    readOnly: false, allowScreenshot: true, allowResources: true, allowVariableCreation: true, allowVariableDeletion: true,
  });
  // The confirmed scope, not the live canvas, decides a reconnect: the panel drops the frame selection and still
  // re-activates the same page scope with every permission intact.
  plugin.page.selection = []; plugin.events.get('selectionchange')();
  plugin.sockets[0].terminate();
  await until(() => activations.length === 2 && plugin.element('state').textContent === '已开启', 'reconnected activation');
  assert.equal(activations[1].capabilities.nodeSearch, true);
  assert.deepEqual({ ...activations[1].scope }, { ...original });
  // Every confirmation the panel sends - opening, activation and the reconnect - carries the committed scope unchanged.
  const scopes = plugin.hostMessages.filter(message => message.action === 'setScope');
  assert.ok(scopes.length >= 2);
  for (const scope of scopes) assert.deepEqual({ ...scope.args }, { ...original });
});

test('UI refuses a reconnect that would downgrade the confirmed grants', { timeout: 10000 }, async t => {
  // Replaces the old "a legacy host that omits a grant keeps it false" assertion: the panel now always requests
  // creation and deletion, so a host that drops either grant is refused instead of silently narrowing the scope.
  const downgrade = { active: false };
  const { plugin, activations } = await connectedPanel(t, {
    viewportLocate: true,
    setScopeReceipt: value => {
      if (downgrade.active) { delete value.allowVariableCreation; delete value.allowVariableDeletion; }
      return value;
    },
  });
  await plugin.element('toggle').onclick();
  await until(() => plugin.element('state').textContent === '已开启', 'first activation');
  downgrade.active = true; plugin.sockets[0].terminate();
  await until(() => plugin.element('state').textContent === '未开启', 'refused reconnect');
  assert.match(plugin.element('status').textContent, /权限与原授权范围不符/);
  assert.equal(activations.length, 1);
});
