import assert from 'node:assert/strict';
import { once } from 'node:events';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { createMcpServer, pngContent } from '../server.mjs';
import { PROTOCOL } from '../lib/protocol.mjs';

const entry = fileURLToPath(new URL('../server.mjs', import.meta.url));
const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+a5S8AAAAASUVORK5CYII=', 'base64');
const value = (result) => JSON.parse(result.content[0].text);
async function clientFor(t, stateFile) {
  const client = new Client({ name: 'acceptance', version: '1' });
  t.after(() => client.close());
  await client.connect(new StdioClientTransport({ command: process.execPath, args: [entry], env: { ...process.env, MASTERGO_HUB_STATE: stateFile, MASTERGO_HUB_AUTOSTART: '0' } }));
  return client;
}
async function workspace(t) {
  const folder = await mkdtemp(join(process.env.PI_SCRATCH_DIR || tmpdir(), 'canvas-mcp-'));
  t.after(() => rm(folder, { recursive: true, force: true }));
  return join(folder, 'hub.json');
}
async function stubHub(t, stateFile, options = {}) {
  const secret = 'b'.repeat(64);
  const calls = [];
  let session = 'session-1';
  let failure;
  let invalidImage = false;
  let approvalFailure, approvalSupported = true;
  const hub = createServer(async (req, res) => {
    if (req.headers['x-hub-secret'] !== secret) { res.writeHead(403).end('{}'); return; }
    const data = [];
    for await (const chunk of req) data.push(chunk);
    const body = JSON.parse(Buffer.concat(data).toString() || '{}');
    calls.push({ path: req.url, body });
    const reply = (status, result) => { res.writeHead(status, { 'content-type': 'application/json' }); res.end(JSON.stringify(result)); };
    if (req.url === '/state') return reply(200, { protocol: options.protocol ?? PROTOCOL, running: true, active: true, serverId: 'server-1', capabilities: { agentApproval: approvalSupported }, commandTimeoutMs: options.commandTimeoutMs });
    if (req.url === '/agent/register') return reply(200, { agentId: 'agent-1' });
    if (req.url === '/canvases') return reply(200, { canvases: [{ canvasId: 'canvas-1' }] });
    if (req.url === '/bind' || req.url === '/context') return reply(200, { canvasSessionId: session, canvasId: 'canvas-1', activationId: 'activation-1', scope: options.scope });
    if (req.url === '/agent/approve') {
      if (approvalFailure === 'disconnect') return res.destroy();
      if (approvalFailure === 'invalid') { res.writeHead(200, { 'content-type': 'application/json' }); return res.end('invalid'); }
      return reply(200, { approved: true, requestId: body.requestId, installationId: body.installationId });
    }
    if (req.url === '/command') {
      if (failure) return reply(409, failure);
      if (body.canvasSessionId !== session) return reply(409, { code: 'SCOPE_CHANGED', error: '范围已改变', dispatched: false });
      if (options.disconnect) return res.destroy();
      if (options.commandValue !== undefined) return reply(200, { ok: true, value: options.commandValue, ...(options.commandId ? { commandId: options.commandId } : {}) });
      if (body.tool === 'get_screenshot') return reply(200, { ok: true, value: { mimeType: 'image/png', base64: Buffer.from(invalidImage ? [0, 1, 2] : png).toString('base64'), byteLength: invalidImage ? 3 : png.length, nodeId: 'root-1', pageId: 'page-1' } });
      return reply(200, { ok: true, value: { pageId: 'page-1', tool: body.tool, args: body.args }, ...(options.commandId ? { commandId: options.commandId } : {}) });
    }
    return reply(404, {});
  });
  hub.listen(0, '127.0.0.1');
  await once(hub, 'listening');
  t.after(() => new Promise((resolve) => { hub.closeAllConnections(); hub.close(resolve); }));
  await writeFile(stateFile, JSON.stringify({ port: hub.address().port, secret, serverId: 'server-1' }));
  return { calls, setSession(next) { session = next; }, setFailure(next) { failure = next; }, invalidImage() { invalidImage = true; }, setApprovalFailure(next) { approvalFailure = next; }, setApprovalSupported(value) { approvalSupported = value; } };
}

test('MCP initializes offline, exposes the current tools and rejects removed pairing', { timeout: 10000 }, async (t) => {
  const path = await workspace(t);
  const client = await clientFor(t, path);
  const names = (await client.listTools()).tools.map(({ name }) => name);
  assert.deepEqual(names.sort(), ['service_status', 'list_canvases', 'approve_connection', 'use_canvas', 'canvas_context', 'search_nodes', 'get_node_tree', 'get_screenshot', 'locate_node', 'create_design', 'sync_tree', 'update_node', 'update_nodes', 'edit_structure', 'list_resources', 'create_component_instance', 'ensure_color_variable', 'bind_color_variable', 'ensure_number_variable', 'bind_number_variable', 'bind_boolean_variable', 'bind_string_variable', 'unlink_variable_reference', 'apply_team_style', 'set_variable_mode', 'delete_variable', 'get_command_receipt'].sort());
  assert.equal(names.length, 27);
  const locate = (await client.listTools()).tools.find(tool => tool.name === 'locate_node');
  assert.deepEqual(locate.inputSchema.required, ['pageId', 'nodeId']);
  assert.deepEqual(locate.annotations, { readOnlyHint: false, destructiveHint: false, idempotentHint: true });
  const state = value(await client.callTool({ name: 'service_status', arguments: {} }));
  assert.equal(state.running, false);
  assert.equal(state.code, 'SERVICE_OFFLINE');
  const removed = await client.callTool({ name: 'pair_canvas', arguments: {} });
  assert.equal(removed.isError, true);
  assert.equal(value(removed).code, 'UNKNOWN_TOOL');
  const offline = await client.callTool({ name: 'list_canvases', arguments: {} });
  assert.equal(offline.isError, true);
  assert.equal(value(offline).code, 'SERVICE_OFFLINE');
});

test('stdio exposes the design-source workflow on initialize and at design entry points', async t => {
  const client = await clientFor(t, await workspace(t));
  const instructions = client.getInstructions();
  assert.equal(client.getServerVersion().name, 'canvas-bridge');
  assert.equal(client.getServerVersion().title, '画布桥');
  assert.match(instructions, /独立第三方工具，并非官方 MCP/);
  assert.match(instructions, /请选择设计来源：自由绘制，还是使用组件库生成/);
  assert.match(instructions, /等待回答/);
  assert.match(instructions, /已有稿沿用当前方案，不重复询问/);
  assert.match(instructions, /即使允许访问资源也不主动查询/);
  assert.match(instructions, /allowResources 是访问权限，不是设计来源/);
  assert.match(instructions, /原生自动布局容器/);
  assert.match(instructions, /get_node_tree 核对父子层级/);
  assert.match(instructions, /主库按目标界面选择一次，不逐个询问组件/);
  assert.match(instructions, /沿用该界面已确认的主库/);
  assert.match(instructions, /多个适合时在首次写入前只问一次主库/);
  assert.match(instructions, /不把局部用库扩大成整页迁移/);
  assert.match(instructions, /同一角色跨页复用/);
  assert.match(instructions, /ensure_color_variable/);
  const { tools } = await client.listTools();
  assert.match(tools.find(tool => tool.name === 'bind_number_variable').description, /Equal numbers alone do not prove a property reference/);
  assert.match(tools.find(tool => tool.name === 'set_variable_mode').description, /editable page scope/);
  assert.match(tools.find(tool => tool.name === 'delete_variable').description, /allowVariableDeletion=true/);
  const ensure = tools.find(tool => tool.name === 'ensure_color_variable');
  assert.deepEqual(ensure.inputSchema.required, ['pageId', 'collectionName', 'name']);
  assert.equal(ensure.annotations.readOnlyHint, false);
  for (const color of ['red', '#abc', '#12345678']) {
    const bad = await client.callTool({ name: ensure.name, arguments: { pageId: 'p', collectionName: 'App', name: 'primary', color } });
    assert.equal(value(bad).code, 'INVALID_ARGUMENT');
  }
  for (const name of ['canvas_context', 'create_design', 'list_resources', 'create_component_instance']) {
    assert.ok(tools.find(tool => tool.name === name).description.includes(instructions));
  }
});

test('stdio tools bind, relay exact arguments, return PNG image content and preserve confirmed errors', { timeout: 15000 }, async (t) => {
  const path = await workspace(t);
  const hub = await stubHub(t, path);
  const client = await clientFor(t, path);
  const call = (name, args = {}) => client.callTool({ name, arguments: args });
  assert.equal(value(await call('list_canvases')).canvases[0].canvasId, 'canvas-1');
  assert.equal(value(await call('use_canvas', { canvasId: 'canvas-1' })).canvasSessionId, 'session-1');
  const tree = await call('get_node_tree', { nodeId: 'root-1', depth: 2, maxNodes: 20 });
  assert.equal(value(tree).tool, 'get_node_tree');
  assert.deepEqual(hub.calls.at(-1).body, { agentId: 'agent-1', canvasSessionId: 'session-1', tool: 'get_node_tree', args: { nodeId: 'root-1', depth: 2, maxNodes: 20 } });
  assert.equal(value(await call('search_nodes', { query: 'Confirm', match: 'contains', maxScan: 80, maxResults: 5 })).tool, 'search_nodes');
  assert.deepEqual(hub.calls.at(-1).body.args, { query: 'Confirm', match: 'contains', maxScan: 80, maxResults: 5 });
  assert.equal((await call('search_nodes', { query: 'Confirm', match: 'near' })).isError, true);
  const created = await call('create_design', { pageId: 'page-1', parentId: 'root-1', nodes: [{ type: 'rect', name: 'Button' }] });
  assert.equal(created.isError, undefined);
  const screenshot = await call('get_screenshot', { nodeId: 'root-1' });
  assert.equal(screenshot.content[1].type, 'image');
  assert.equal(screenshot.content[1].mimeType, 'image/png');
  assert.deepEqual(Buffer.from(screenshot.content[1].data, 'base64'), png);
  assert.deepEqual([value(screenshot).width, value(screenshot).height], [1, 1]);
  hub.invalidImage();
  assert.equal(value(await call('get_screenshot')).code, 'INVALID_IMAGE');
  const count = hub.calls.length;
  assert.equal(value(await call('get_node_tree', { depth: 9 })).code, 'INVALID_ARGUMENT');
  assert.equal(hub.calls.length, count);
  hub.setFailure({ code: 'RESULT_UNCONFIRMED', error: 'SECRET raw draft must not pass', dispatched: true, resultConfirmed: false, safeToRetry: false,
    causeCode: 'CONFLICT', hint: 'createVariable: host said\r\nno', partialSideEffects: [{ operation: 'setVariableValue', returnedId: 'variable-1', name: 'SECRET raw draft', stack: 'private stack' }, { operation: 'createVariable', returnedId: 'x'.repeat(129) }] });
  const unconfirmed = value(await call('update_node', { pageId: 'page-1', id: 'node-1', patch: { fill: '#000000' } }));
  assert.equal(unconfirmed.safeToRetry, false); assert.equal(unconfirmed.resultConfirmed, false);
  assert.equal(unconfirmed.dispatched, true); assert.equal(unconfirmed.causeCode, 'CONFLICT');
  assert.doesNotMatch(unconfirmed.error, /SECRET|stack/);
  assert.deepEqual(unconfirmed.partialSideEffects, [{ operation: 'setVariableValue', returnedId: 'variable-1' }, { operation: 'createVariable' }]);
  // The plugin's stage diagnostic must survive both the hub and the MCP layer, with newlines folded.
  assert.equal(unconfirmed.hint, 'createVariable: host said no');
  assert.equal(hub.calls.filter((entry) => entry.path === '/command' && entry.body.tool === 'update_node').length, 1);
  hub.setFailure({ code: 'ROLLBACK_FAILED', causeCode: 'CONFLICT', error: 'private rollback trace', dispatched: true, resultConfirmed: true, safeToRetry: true });
  const legacy = await call('update_node', { pageId: 'page-1', id: 'node-1', patch: { fill: '#ffffff' } });
  assert.equal(legacy.isError, true);
  assert.deepEqual(value(legacy), { code: 'RESULT_UNCONFIRMED', causeCode: 'ROLLBACK_FAILED', resultConfirmed: false, safeToRetry: false, dispatched: true, error: unconfirmed.error });
  assert.equal(hub.calls.filter(entry => entry.path === '/command' && entry.body.tool === 'update_node').length, 2);
});

test('unconfirmed command diagnostics distinguish reads, viewport and writes without replay', { timeout: 10000 }, async t => {
  const path = await workspace(t), options = {}, hub = await stubHub(t, path, options), client = await clientFor(t, path);
  const call = (name, args = {}) => client.callTool({ name, arguments: args });
  await call('use_canvas', { canvasId: 'canvas-1' });
  const cases = [
    ['get_node_tree', {}, /读取结果未确认.*原.*范围.*只读查询/, /写入|重放/],
    ['locate_node', { pageId: 'page-1', nodeId: 'n' }, /定位结果未确认.*视口/, /写入|只读查询/],
    ['update_node', { pageId: 'page-1', id: 'n', patch: { width: 80 } }, /写入结果未确认.*不要重放/, /重新读取后重试/],
  ];
  for (const disconnected of [false, true]) {
    options.disconnect = disconnected;
    hub.setFailure(disconnected ? undefined : { code: 'RESULT_UNCONFIRMED', error: '旧 Hub：画布写入结果未确认。SECRET', dispatched: true, safeToRetry: true });
    for (const [tool, args, expected, unwanted] of cases) {
      const result = await call(tool, args); assert.equal(result.isError, true);
      const receipt = value(result); assert.equal(receipt.code, 'RESULT_UNCONFIRMED');
      assert.equal(receipt.resultConfirmed, false); assert.equal(receipt.safeToRetry, false);
      assert.match(receipt.error, expected); assert.doesNotMatch(receipt.error, unwanted); assert.doesNotMatch(receipt.error, /SECRET/);
    }
  }
  const names = cases.map(([tool]) => tool);
  assert.deepEqual(hub.calls.filter(c => c.path === '/command').map(c => c.body.tool), [...names, ...names]);
});

test('binding expires on a scope change, and context may bind the single enabled canvas', { timeout: 12000 }, async (t) => {
  const path = await workspace(t);
  const hub = await stubHub(t, path);
  const client = await clientFor(t, path);
  const call = (name, args = {}) => client.callTool({ name, arguments: args });
  assert.equal(value(await call('get_node_tree')).code, 'CANVAS_NOT_BOUND');
  assert.equal(value(await call('canvas_context')).pageId, 'page-1');
  hub.setSession('session-2');
  assert.equal(value(await call('get_node_tree')).code, 'SCOPE_CHANGED');
  assert.equal(value(await call('get_node_tree')).code, 'CANVAS_NOT_BOUND');
  assert.equal(value(await call('use_canvas', { canvasId: 'canvas-1' })).canvasSessionId, 'session-2');
  assert.equal(value(await call('get_node_tree')).pageId, 'page-1');
});

test('PNG boundary rejects malformed bytes, signatures and excessive dimensions', () => {
  const encode = bytes => Buffer.from(bytes).toString('base64');
  const valid = { mimeType: 'image/png', base64: encode(png), byteLength: png.length };
  assert.equal(pngContent(valid).content[1].type, 'image');
  // Bytes are forwarded as the exact base64 the plugin produced; the adapter never re-encodes them.
  assert.equal(pngContent(valid).content[1].data, valid.base64);
  // Only the base64 shape is accepted: the retired number array must never slip through again.
  assert.throws(() => pngContent({ ...valid, base64: undefined, bytes: [...png] }), /PNG/);
  for (const base64 of ['', 'not base64!', 'AAAA', encode([1, 2]), encode(png).slice(0, -4), encode(png) + '=']) {
    assert.throws(() => pngContent({ ...valid, base64 }), /PNG/);
  }
  assert.throws(() => pngContent({ ...valid, byteLength: png.length + 1 }), /PNG/);
  assert.throws(() => pngContent({ ...valid, base64: encode([...png].map((value, index) => index ? value : 0)) }), /签名/);
  const huge = Buffer.from(png);
  huge.writeUInt32BE(100000, 16);
  huge.writeUInt32BE(100000, 20);
  assert.throws(() => pngContent({ ...valid, base64: encode(huge), byteLength: huge.length }), /像素/);
});

test('MCP approval validates arguments, requires a capable Hub and never retries an uncertain approval', { timeout: 15000 }, async t => {
  const path = await workspace(t), hub = await stubHub(t, path), client = await clientFor(t, path);
  const call = args => client.callTool({ name: 'approve_connection', arguments: args });
  const args = { requestId: 'request-1', installationId: 'installation-1' };
  assert.equal(value(await call({ requestId: args.requestId })).code, 'INVALID_ARGUMENT');
  assert.equal(hub.calls.length, 0);
  hub.setApprovalSupported(false);
  assert.equal(value(await call(args)).code, 'VERSION_MISMATCH');
  assert.equal(hub.calls.some(c => c.path === '/agent/approve'), false);
  hub.setApprovalSupported(true);
  assert.deepEqual(value(await call(args)), { approved: true, ...args });
  for (const failure of ['disconnect', 'invalid']) {
    hub.setApprovalFailure(failure);
    const count = hub.calls.filter(c => c.path === '/agent/approve').length;
    const result = value(await call(args));
    assert.equal(result.code, 'APPROVAL_UNCONFIRMED'); assert.equal(result.safeToRetry, false);
    assert.equal(hub.calls.filter(c => c.path === '/agent/approve').length, count + 1);
  }
});

test('update_nodes schema relays exact batches and rejects malformed entries before dispatch', { timeout: 15000 }, async t => {
  const path = await workspace(t), hub = await stubHub(t, path), client = await clientFor(t, path);
  const call = (args) => client.callTool({ name: 'update_nodes', arguments: args });
  const tool = (await client.listTools()).tools.find(entry => entry.name === 'update_nodes');
  assert.deepEqual(tool.inputSchema.required, ['pageId', 'nodes', 'patch']);
  assert.equal(tool.inputSchema.properties.nodes.items.required.join(','), 'id');
  assert.equal(tool.annotations.readOnlyHint, false);
  await client.callTool({ name: 'use_canvas', arguments: { canvasId: 'canvas-1' } });
  const count = hub.calls.length;
  const bad = [
    { pageId: 'page-1', nodes: [], patch: { name: 'x' } },
    { pageId: 'page-1', nodes: [{ id: 'n1', extra: 'x' }], patch: { name: 'x' } },
    { pageId: 'page-1', nodes: [{ id: 'n1' }, { id: 'n1' }], patch: { name: 'x' } },
    { pageId: 'page-1', nodes: [{ id: 'n1' }], patch: { instanceProperties: { variants: [{ property: 'p', value: 'v' }] } } },
  ];
  for (const args of bad) {
    const result = value(await call(args));
    assert.equal(result.code, 'INVALID_ARGUMENT', JSON.stringify(args));
  }
  assert.equal(hub.calls.length, count);
  const args = { pageId: 'page-1', nodes: [{ id: 'n1' }], patch: { opacity: 0.5 } };
  assert.equal(value(await call(args)).tool, 'update_nodes');
  assert.deepEqual(hub.calls.at(-1).body.args, args);
});

test('MCP reports stopped batches as errors without losing individual outcomes or authorizing replay', { timeout: 15000 }, async t => {
  const path = await workspace(t), options = {}, hub = await stubHub(t, path, options), client = await clientFor(t, path);
  await client.callTool({ name: 'use_canvas', arguments: { canvasId: 'canvas-1' } });
  const nodes = ['n1', 'n2', 'n3'].map(id => ({ id }));
  const call = () => client.callTool({ name: 'update_nodes', arguments: { pageId: 'page-1', nodes, patch: { opacity: 0.5 } } });
  const receipt = { status: 'stopped', pageId: 'page-1', code: 'RESULT_UNCONFIRMED', resultConfirmed: false, safeToRetry: false, results: [
    { id: 'n1', status: 'applied', node: { id: 'n1', text: 'x'.repeat(1500) } },
    { id: 'n2', status: 'result_unconfirmed', safeToRetry: false }, { id: 'n3', status: 'not_executed' },
  ] };
  options.commandValue = receipt;
  const check = (result, expected, statuses) => {
    assert.equal(result.isError, true);
    const { summary, ...full } = value(result);
    assert.deepEqual(full, expected);
    assert.deepEqual(summary, { statuses, ids: nodes.map(({ id }) => id) });
    const preview = result.content[0].text.slice(0, 500);
    assert.ok(preview.includes(JSON.stringify(summary)), 'all item outcomes must precede the long node readback');
    assert.ok(preview.includes(`"safeToRetry":${expected.safeToRetry}`));
  };
  check(await call(), receipt, ['applied', 'result_unconfirmed', 'not_executed']);
  options.commandValue = { ...receipt, code: 'CONFLICT', resultConfirmed: true, safeToRetry: true,
    results: [receipt.results[0], { id: 'n2', status: 'not_executed' }, receipt.results[2]] };
  check(await call(), { ...options.commandValue, safeToRetry: false, reportedSafeToRetry: true }, ['applied', 'not_executed', 'not_executed']);
  options.commandValue = { ...options.commandValue, results: nodes.map(({ id }) => ({ id, status: 'not_executed' })) };
  check(await call(), options.commandValue, ['not_executed', 'not_executed', 'not_executed']);
  options.commandValue = { ...options.commandValue, results: options.commandValue.results.slice(0, 1) };
  check(await call(), { ...options.commandValue, safeToRetry: false, reportedSafeToRetry: true }, ['not_executed', 'unreported', 'unreported']);
  options.commandValue = { status: 'completed', results: nodes.map(({ id }) => ({ id, status: 'applied' })) };
  const complete = await call(); assert.equal(complete.isError, undefined); assert.deepEqual(value(complete), options.commandValue);
  assert.equal(hub.calls.filter(({ path }) => path === '/command').length, 5);
});

test('a short stopped-batch preview keeps all twenty statuses ahead of long native IDs', async t => {
  const path = await workspace(t), options = {};
  await stubHub(t, path, options);
  const client = await clientFor(t, path);
  await client.callTool({ name: 'use_canvas', arguments: { canvasId: 'canvas-1' } });
  const nodes = Array.from({ length: 20 }, (_, i) => ({ id: `${'n'.repeat(195)}${i}` }));
  const statuses = nodes.map((_, i) => ['applied', 'result_unconfirmed'][i] ?? 'not_executed');
  options.commandValue = { status: 'stopped', code: 'RESULT_UNCONFIRMED', resultConfirmed: false, safeToRetry: false,
    results: nodes.map(({ id }, i) => ({ id, status: statuses[i] })) };
  const result = await client.callTool({ name: 'update_nodes', arguments: { pageId: 'page-1', nodes, patch: { opacity: 0.5 } } });
  const preview = result.content[0].text.slice(0, 500);
  assert.equal(result.isError, true);
  assert.ok(preview.includes('"safeToRetry":false') && preview.includes(JSON.stringify(statuses)));
  assert.deepEqual(value(result).summary.ids, nodes.map(({ id }) => id));
  assert.deepEqual(value(result).results, options.commandValue.results);
});

test('MCP refuses page-wide or destructive variable tools against older Hubs without the bound grants', { timeout: 15000 }, async t => {
  const path = await workspace(t), options = {}, hub = await stubHub(t, path, options), client = await clientFor(t, path);
  const page = { kind: 'page', pageId: 'page-1', rootId: 'page-1', allowResources: true, readOnly: false };
  const mode = { pageId: page.pageId, collectionName: 'Theme', modeName: 'Dark' }, deletion = { pageId: page.pageId, variableId: 'v', name: 'surface' };
  const bind = () => client.callTool({ name: 'use_canvas', arguments: { canvasId: 'canvas-1' } });
  for (const [scope, name, args, code] of [
    [{ ...page, kind: 'frame', rootId: 'frame' }, 'set_variable_mode', mode, 'PAGE_SCOPE_REQUIRED'],
    [{ ...page, kind: 'frame', rootId: 'frame', allowVariableDeletion: true }, 'delete_variable', deletion, 'PAGE_SCOPE_REQUIRED'],
    [{ ...page, allowVariableCreation: true }, 'delete_variable', deletion, 'VARIABLE_DELETION_DISABLED'],
    [{ ...page, readOnly: true, allowVariableDeletion: true }, 'delete_variable', deletion, 'READ_ONLY'],
    [{ ...page, allowResources: false, allowVariableDeletion: true }, 'delete_variable', deletion, 'RESOURCES_DISABLED'],
  ]) {
    options.scope = scope; await bind();
    const result = await client.callTool({ name, arguments: args });
    assert.equal(result.isError, true); assert.equal(value(result).code, code); assert.equal(value(result).dispatched, false);
  }
  assert.equal(hub.calls.some(c => c.path === '/command'), false);
  options.scope = page; await bind();
  assert.equal((await client.callTool({ name: 'set_variable_mode', arguments: mode })).isError, undefined);
  options.scope = { ...page, allowVariableDeletion: true }; await bind();
  assert.equal((await client.callTool({ name: 'delete_variable', arguments: deletion })).isError, undefined);
  assert.deepEqual(hub.calls.filter(c => c.path === '/command').map(c => c.body.args), [mode, deletion]);
});

test('MCP uses the running Hub command budget plus grace, bounded control deadlines and no write replay', { timeout: 10000 }, async t => {
  const path = await workspace(t), options = {}, hub = await stubHub(t, path, options);
  const server = createMcpServer({ stateFile: path }), client = new Client({ name: 'budget-test', version: '1' });
  const [s, c] = InMemoryTransport.createLinkedPair(); await server.connect(s); await client.connect(c);
  t.after(() => client.close());
  const deadlines = [], timeout = AbortSignal.timeout.bind(AbortSignal);
  t.mock.method(AbortSignal, 'timeout', ms => { deadlines.push(ms); return timeout(ms); });
  const call = () => client.callTool({ name: 'update_node', arguments: { pageId: 'page-1', id: 'n', patch: { opacity: 0.5 } } });
  const previous = process.env.MASTERGO_HUB_COMMAND_TIMEOUT;
  try {
    await client.callTool({ name: 'use_canvas', arguments: { canvasId: 'canvas-1' } });
    assert.deepEqual(deadlines.splice(0), [1500, 20000, 20000]);
    for (const [advertised, local, expected] of [[90_000, '1', 95_000], [200, '100000', 5200], [600_000, 'invalid', 605_000], [undefined, '1', 65_000], [undefined, '90000', 95_000]]) {
      options.commandTimeoutMs = advertised; process.env.MASTERGO_HUB_COMMAND_TIMEOUT = local;
      assert.equal((await call()).isError, undefined);
      assert.deepEqual(deadlines.splice(0), [1500, expected]);
    }
    for (const bad of [null, '60000', 0, 0.5, 2147483647, undefined]) {
      options.commandTimeoutMs = bad; process.env.MASTERGO_HUB_COMMAND_TIMEOUT = 'invalid';
      const error = value(await call()); assert.equal(error.code, 'INVALID_TIMEOUT'); assert.equal(error.dispatched, false);
      assert.deepEqual(deadlines.splice(0), [1500]);
    }
    options.commandTimeoutMs = 60_000; options.disconnect = true;
    const interrupted = value(await call()); assert.equal(interrupted.code, 'RESULT_UNCONFIRMED');
    assert.equal(interrupted.resultConfirmed, false); assert.equal(interrupted.safeToRetry, false);
    assert.deepEqual(deadlines, [1500, 65_000]);
    options.disconnect = false; hub.setFailure({});
    const malformed = value(await call()); assert.equal(malformed.code, 'RESULT_UNCONFIRMED');
    assert.equal(malformed.resultConfirmed, false); assert.equal(malformed.safeToRetry, false);
    assert.equal(hub.calls.filter(c => c.path === '/command').length, 7);
  } finally {
    if (previous === undefined) delete process.env.MASTERGO_HUB_COMMAND_TIMEOUT;
    else process.env.MASTERGO_HUB_COMMAND_TIMEOUT = previous;
  }
});

test('a Hub command id reaches the caller once and survives a lost reply for later lookup', { timeout: 10000 }, async t => {
  const path = await workspace(t), options = { commandId: 'b7b0c6c4-2a55-4c4b-9f0b-2d1b0d0a6f11' }, hub = await stubHub(t, path, options);
  const server = createMcpServer({ stateFile: path }), client = new Client({ name: 'receipt-test', version: '1' });
  const [s, c] = InMemoryTransport.createLinkedPair(); await server.connect(s); await client.connect(c);
  t.after(() => client.close());
  const call = (name, args) => client.callTool({ name, arguments: args });
  const lookup = (await client.listTools()).tools.find(tool => tool.name === 'get_command_receipt');
  assert.deepEqual(lookup.inputSchema.required, ['commandId']);
  assert.deepEqual(lookup.annotations, { readOnlyHint: true, destructiveHint: false, idempotentHint: true });
  await call('use_canvas', { canvasId: 'canvas-1' });
  const answered = value(await call('get_command_receipt', { commandId: options.commandId }));
  assert.equal(answered.commandId, options.commandId);
  assert.equal(hub.calls.filter(c => c.path === '/command').at(-1).body.args.commandId, options.commandId);
  // A lost reply must hand the same id back so the caller can look it up instead of replaying the write.
  hub.setFailure({ code: 'RESULT_UNCONFIRMED', error: '连接中断', commandId: options.commandId, dispatched: true, resultConfirmed: false, safeToRetry: false });
  const lost = value(await call('update_node', { pageId: 'page-1', id: 'n', patch: { opacity: 0.5 } }));
  assert.equal(lost.code, 'RESULT_UNCONFIRMED');
  assert.equal(lost.commandId, options.commandId);
  assert.equal(lost.safeToRetry, false);
  assert.equal(hub.calls.filter(c => c.path === '/command').length, 2);
});

test('a Hub that still speaks protocol 1 is refused instead of silently served', { timeout: 10000 }, async t => {
  const path = await workspace(t), hub = await stubHub(t, path, { protocol: 1 });
  const server = createMcpServer({ stateFile: path }), client = new Client({ name: 'protocol-test', version: '1' });
  const [s, c] = InMemoryTransport.createLinkedPair(); await server.connect(s); await client.connect(c);
  t.after(() => client.close());
  const error = value(await client.callTool({ name: 'list_canvases', arguments: {} }));
  assert.equal(error.code, 'VERSION_MISMATCH');
  assert.equal(error.dispatched, false);
  // The status call comes first in practice, so it must refuse instead of echoing the old state.
  const status = value(await client.callTool({ name: 'service_status', arguments: {} }));
  assert.equal(status.code, 'VERSION_MISMATCH');
  assert.equal(status.dispatched, false);
  assert.equal(hub.calls.filter(c => c.path !== '/state').length, 0, 'no request may reach an older Hub');
});
