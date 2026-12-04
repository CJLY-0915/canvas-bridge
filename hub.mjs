import { createHmac, randomBytes, randomUUID, timingSafeEqual } from 'node:crypto';
import { mkdirSync, readFileSync, renameSync, writeFileSync, rmSync } from 'node:fs';
import { dirname } from 'node:path';
import { createServer } from 'node:http';
import { fileURLToPath } from 'node:url';
import { WebSocketServer } from 'ws';
import { defaultStatePath } from './lib/paths.mjs';
import { failureReceipt } from './lib/diagnostics.mjs';
import { hubCommandTimeout } from './lib/command-timeout.mjs';
import { bridgeVersion } from './lib/version.mjs';
import { CAPABILITIES, PROTOCOL, VERSION_MISMATCH_HINT, isKnownProtocol } from './lib/protocol.mjs';
export { defaultStatePath } from './lib/paths.mjs';
// The accepted tool names come from the one place the tools are declared (server.mjs `tools`), not from a second list.
import { TOOL_NAMES } from './lib/tool-names.mjs';

const MAX_BODY = 10 * 1024 * 1024;
export const RESOURCES = new Set(['list_resources', 'create_component_instance', 'apply_team_style', 'bind_color_variable', 'bind_number_variable', 'bind_boolean_variable', 'bind_string_variable', 'ensure_color_variable', 'ensure_number_variable', 'set_variable_mode', 'delete_variable']);
export const WRITES = new Set(['create_design', 'sync_tree', 'update_node', 'update_nodes', 'edit_structure', 'create_component_instance', 'apply_team_style', 'bind_color_variable', 'bind_number_variable', 'bind_boolean_variable', 'bind_string_variable', 'unlink_variable_reference', 'ensure_color_variable', 'ensure_number_variable', 'set_variable_mode', 'delete_variable']);
const TOOLS = new Set(TOOL_NAMES);
const random = (bytes = 32) => randomBytes(bytes).toString('hex');
const proof = (key, payload) => createHmac('sha256', key).update(payload, 'utf8').digest('hex');
const hex64 = value => typeof value === 'string' && /^[a-f0-9]{64}$/.test(value);
const equalProof = (a, b) => hex64(a) && hex64(b) && timingSafeEqual(Buffer.from(a, 'hex'), Buffer.from(b, 'hex'));
const text = value => typeof value === 'string' && value.length > 0 && value.length <= 200;
const record = value => value && typeof value === 'object' && !Array.isArray(value);
const failure = (code, message = code, status = 400, extras = {}) => Object.assign(Error(message), { code, status, dispatched: false, safeToRetry: true, ...extras });

export function unconfirmedCommandMessage(tool) {
  if (tool === 'locate_node') return '视口定位结果未确认；请先核对当前视口。';
  if (TOOLS.has(tool) && !WRITES.has(tool)) return '读取结果未确认。请用 list_canvases 核对原文件、页面和授权范围，必要时用 use_canvas 重新绑定，再发起新的只读查询。';
  return '画布写入结果未确认；先用 get_command_receipt 按 commandId 查明结果，再只读核对画布，不要重放。';
}

export function assertToolPermissions(tool, scope) {
  if (WRITES.has(tool) && scope.readOnly !== false) throw failure('READ_ONLY', '当前授权为只读；请关闭 MCP，切换为可编辑后重新开启。', 403);
  if (RESOURCES.has(tool) && scope.allowResources !== true) throw failure('RESOURCES_DISABLED', '请在插件中明确允许资源访问。', 403);
  if ((tool === 'ensure_color_variable' || tool === 'ensure_number_variable') && scope.allowVariableCreation !== true) throw failure('VARIABLE_CREATION_DISABLED', '请在插件中明确允许创建本文件变量。', 403);
  if ((tool === 'set_variable_mode' || tool === 'delete_variable') && scope.kind !== 'page') throw failure('PAGE_SCOPE_REQUIRED', '此操作需要明确授权当前页面；选中画板的授权不包含页面操作。', 403);
  if (tool === 'delete_variable' && scope.allowVariableDeletion !== true) throw failure('VARIABLE_DELETION_DISABLED', '删除会影响整个文件，需在插件中单独允许删除本文件变量。', 403);
}

function load(path) {
  try {
    const state = JSON.parse(readFileSync(path, 'utf8'));
    // The stored marker only says which wire protocol wrote the file. Any earlier marker is migrated below by
    // rewriting it while keeping serverId/secret/trusts, so it must never be a reason to refuse to start.
    if (!isKnownProtocol(state.protocol) || !text(state.serverId) || !hex64(state.secret) || !record(state.trusts) || !Object.values(state.trusts).every(hex64)) throw Error('Invalid state');
    return state;
  } catch (error) {
    if (error.code === 'ENOENT') return null;
    throw Error('Hub 状态无法读取或版本不兼容；请检查指定状态文件，勿覆盖现有凭据。');
  }
}
function save(path, state) {
  mkdirSync(dirname(path), { recursive: true });
  const temporary = `${path}.${random(8)}.tmp`;
  try { writeFileSync(temporary, JSON.stringify(state), { mode: 0o600, flag: 'wx' }); renameSync(temporary, path); }
  finally { rmSync(temporary, { force: true }); }
}

export function createHub({ stateFile = defaultStatePath(), port = Number(process.env.MASTERGO_HUB_PORT || 45917), host = '127.0.0.1', commandTimeout } = {}) {
  const commandTimeoutMs = hubCommandTimeout(commandTimeout);
  if (host !== '127.0.0.1' || !Number.isInteger(port) || port < 0 || port > 65535) throw Error('Hub requires a valid loopback port');
  const old = load(stateFile);
  const state = { protocol: PROTOCOL, port, serverId: old?.serverId || randomUUID(), instanceId: randomUUID(), secret: old?.secret || random(), trusts: { ...old?.trusts }, pid: process.pid };
  // A file written by any older wire protocol keeps its serverId, secret and trusts; only the marker is rewritten.
  if (old && old.protocol !== PROTOCOL) save(stateFile, state);
  const approvals = new Map(), bootstraps = new Map(), sessions = new Map(), agents = new Map(), bindings = new Map();
  // Several plugin windows can be enabled at the same time, so activations are pooled by canvasId instead of one slot.
  const activations = new Map();
  let pendingCommand = null, closing, heartbeat;
  const sendWs = (ws, message) => { if (ws.readyState === 1) ws.send(JSON.stringify(message)); };
  const liveCanvas = active => !!active && !active.draining && !active.ws.revoked && active.ws.readyState === 1;
  const publicCanvas = active => ({ canvasId: active.canvasId, activationId: active.activationId, scope: active.scope, capabilities: active.capabilities });
  const publicCanvases = () => [...activations.values()].filter(liveCanvas).map(publicCanvas);
  const clearBindings = canvasId => { for (const [agentId, binding] of bindings) if (binding.canvasId === canvasId) bindings.delete(agentId); };
  // Losing one canvas must only take its own activation and bindings with it; the other pooled canvases stay usable.
  const dropCanvas = canvasId => { activations.delete(canvasId); clearBindings(canvasId); };
  const dropSocketCanvases = ws => { for (const active of [...activations.values()]) if (active.ws === ws) dropCanvas(active.canvasId); };
  const dropAll = () => { activations.clear(); bindings.clear(); };
  // `/context` without a canvasId still means the canvas this Agent already works on, so a second enabled canvas
  // never silently retargets a session that was bound to another one.
  function bindTarget(agentId, canvasId) {
    const live = [...activations.values()].filter(liveCanvas);
    if (canvasId !== undefined) return live.find(active => active.canvasId === canvasId) || null;
    const bound = bindings.get(agentId)?.canvasId;
    return live.find(active => active.canvasId === bound) || (live.length === 1 ? live[0] : null);
  }
  const pendingConnections = () => [...approvals.values()].filter(p => p.ws.readyState === 1 && !p.ws.revoked && p.expiresAt > Date.now()).map(p => ({ requestId: p.id, installationId: p.ws.installationId, label: p.ws.label, expiresAt: p.expiresAt }));
  function approveRequest(requestId, installationId) {
    const p = approvals.get(requestId);
    if (!p || p.ws.readyState !== 1 || p.ws.revoked || p.expiresAt <= Date.now()) throw failure('REQUEST_EXPIRED', '连接请求已过期，请在插件关闭后重新开启 MCP。', 404);
    const ws = p.ws;
    if (installationId !== undefined && installationId !== ws.installationId) throw failure('REQUEST_MISMATCH', '请求与安装身份不匹配，未批准。', 409);
    if (Object.hasOwn(state.trusts, ws.installationId)) throw failure('TRUST_EXISTS', undefined, 409);
    const credential = random(); state.trusts[ws.installationId] = credential;
    try { save(stateFile, state); } catch (error) { delete state.trusts[ws.installationId]; throw error; }
    approvals.delete(p.id); ws.authed = true; clearTimeout(ws.deadline);
    sendWs(ws, { kind: 'trusted', serverId: state.serverId, credential });
    return { approved: true, requestId: p.id, installationId: ws.installationId };
  }
  function settle(error, value) {
    const task = pendingCommand; if (!task) return;
    pendingCommand = null; clearTimeout(task.timer);
    const active = activations.get(task.canvasId);
    if (active?.ws === task.ws && active.draining) {
      dropCanvas(active.canvasId); sendWs(task.ws, { kind: 'deactivated' });
    }
    error ? task.reject(error) : task.resolve(value);
  }
  const unconfirmed = (task = pendingCommand) => failure('RESULT_UNCONFIRMED', '连接中断或执行超时。' + unconfirmedCommandMessage(task?.tool), 502, { dispatched: true, resultConfirmed: false, safeToRetry: false, commandId: task?.id });
  function dispatch(active, tool, args) {
    if (!active || active.ws.readyState !== 1) throw failure('NO_ACTIVE_CANVAS', undefined, 409);
    return new Promise((resolve, reject) => {
      const id = randomUUID(), ws = active.ws;
      const timer = setTimeout(() => { dropCanvas(active.canvasId); settle(unconfirmed()); ws.terminate(); }, commandTimeoutMs);
      pendingCommand = { id, ws, tool, canvasId: active.canvasId, resolve, reject, timer };
      ws.send(JSON.stringify({ kind: 'command', id, tool, args, scope: active.scope, activationId: active.activationId }), error => {
        if (error && pendingCommand?.id === id) { dropCanvas(active.canvasId); settle(unconfirmed()); ws.terminate(); }
      });
    });
  }
  const http = createServer((req, res) => {
    handle(req, res).catch(error => {
      if (!res.destroyed && !res.headersSent) send(res, error.status || 500, { code: error.code || 'INTERNAL_ERROR', error: error.code ? error.message : 'Hub internal error', commandId: error.commandId, dispatched: error.dispatched ?? false, resultConfirmed: error.resultConfirmed, safeToRetry: error.safeToRetry ?? false, causeCode: error.causeCode, partialSideEffects: error.partialSideEffects, fieldPath: error.fieldPath, suggestion: error.suggestion, hint: error.hint });
    });
  });
  http.requestTimeout = 30000;
  const hostOkay = req => [`127.0.0.1:${state.port}`, `localhost:${state.port}`].includes(req.headers.host);
  const sameOrigin = req => !req.headers.origin || req.headers.origin === `http://${req.headers.host}`;
  function send(res, code, body, headers = {}) {
    res.writeHead(code, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store', 'x-content-type-options': 'nosniff', ...headers });
    res.end(JSON.stringify(body));
  }
  async function readBody(req) {
    const chunks = []; let size = 0;
    for await (const chunk of req) { size += chunk.length; if (size > MAX_BODY) throw failure('LIMIT_EXCEEDED', undefined, 413); chunks.push(chunk); }
    let body; try { body = JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}'); } catch { throw failure('INVALID_ARGUMENT', 'Invalid JSON'); }
    if (!record(body)) throw failure('INVALID_ARGUMENT', 'Expected an object');
    return body;
  }
  function sessionFor(req) {
    const sid = (req.headers.cookie || '').match(/(?:^|;\s*)hub_session=([a-f0-9]{64})(?:;|$)/)?.[1];
    const session = sessions.get(sid);
    if (!session || session.expires < Date.now()) { sessions.delete(sid); return null; }
    return session;
  }
  async function handle(req, res) {
    res.setHeader('content-security-policy', "default-src 'self'; script-src 'self'; style-src 'self'; connect-src 'self'; object-src 'none'; base-uri 'none'; frame-ancestors 'none'");
    if (!hostOkay(req)) throw failure('INVALID_HOST');
    const path = new URL(req.url, `http://${req.headers.host}`).pathname;
    if (req.method === 'GET' && ['/manage', '/manage.js', '/manage.css'].includes(path)) {
      const name = path === '/manage' ? 'index.html' : path.slice(1);
      res.writeHead(200, { 'content-type': path === '/manage' ? 'text/html; charset=utf-8' : path.endsWith('.js') ? 'text/javascript; charset=utf-8' : 'text/css; charset=utf-8', 'cache-control': 'no-store', 'referrer-policy': 'no-referrer' });
      return res.end(readFileSync(new URL(`./manager/${name}`, import.meta.url)));
    }
    if (!sameOrigin(req)) throw failure('ORIGIN_REJECTED', undefined, 403);
    if (req.method === 'GET' && path === '/info') return send(res, 200, { protocol: PROTOCOL, running: true, serverId: state.serverId });
    if (path === '/admin/bootstrap' && req.method === 'POST') {
      if (req.headers['x-hub-secret'] !== state.secret) throw failure('AUTH_REQUIRED', undefined, 403);
      if (bootstraps.size >= 32) throw failure('BUSY', undefined, 429);
      const token = random(24); bootstraps.set(token, Date.now() + 60000);
      return send(res, 200, { url: `http://127.0.0.1:${state.port}/manage#bootstrap=${token}` });
    }
    if (path === '/admin/exchange' && req.method === 'POST') {
      const b = await readBody(req), until = bootstraps.get(b.token);
      bootstraps.delete(b.token);
      if (!until || until < Date.now()) throw failure('BOOTSTRAP_INVALID', undefined, 403);
      const sid = random(), csrf = random(24);
      sessions.set(sid, { csrf, expires: Date.now() + 3600000 });
      return send(res, 200, { csrf }, { 'set-cookie': `hub_session=${sid}; HttpOnly; SameSite=Strict; Path=/; Max-Age=3600` });
    }
    if (path.startsWith('/admin/')) {
      const session = sessionFor(req);
      if (!session) throw failure('ADMIN_AUTH_REQUIRED', undefined, 403);
      if (req.method === 'GET' && path === '/admin/session') return send(res, 200, { csrf: session.csrf });
      if (req.headers['x-csrf-token'] !== session.csrf) throw failure('ADMIN_AUTH_REQUIRED', undefined, 403);
      if (req.method === 'GET' && path === '/admin/requests') return send(res, 200, { requests: pendingConnections() });
      if (req.method === 'GET' && path === '/admin/trusts') return send(res, 200, { trusts: Object.keys(state.trusts) });
      if (req.method !== 'POST') throw failure('NOT_FOUND', undefined, 404);
      const b = await readBody(req);
      if (path === '/admin/approve' || path === '/admin/reject') {
        const p = approvals.get(b.requestId);
        if (!p || p.ws.readyState !== 1 || p.expiresAt <= Date.now()) throw failure('REQUEST_EXPIRED', undefined, 404);
        const ws = p.ws;
        if (path === '/admin/reject') {
          approvals.delete(p.id); sendWs(ws, { kind: 'error', code: 'AUTH_REJECTED', error: '本机用户已拒绝授权' }); ws.close(1008);
        } else {
          approveRequest(b.requestId);
        }
        return send(res, 200, { ok: true });
      }
      if (path === '/admin/revoke') {
        if (!text(b.installationId)) throw failure('INVALID_ARGUMENT');
        const before = state.trusts[b.installationId]; delete state.trusts[b.installationId];
        try { save(stateFile, state); } catch (error) { if (before) state.trusts[b.installationId] = before; throw error; }
        for (const ws of wss.clients) if (ws.installationId === b.installationId) {
          ws.revoked = true;
          dropSocketCanvases(ws);
          if (pendingCommand?.ws === ws) settle(unconfirmed());
          ws.close(1008, 'trust revoked');
        }
        return send(res, 200, { ok: true });
      }
      if (path === '/admin/stop') { send(res, 200, { ok: true }); setImmediate(() => service.close()); return; }
      throw failure('NOT_FOUND', undefined, 404);
    }
    if (req.headers['x-hub-secret'] !== state.secret) throw failure('AUTH_REQUIRED', undefined, 403);
    if (req.method === 'GET' && path === '/state') return send(res, 200, { protocol: PROTOCOL, version: bridgeVersion, running: true, active: publicCanvases().length > 0, serverId: state.serverId, instanceId: state.instanceId, commandTimeoutMs, capabilities: CAPABILITIES, pendingConnections: pendingConnections() });
    if (req.method !== 'POST') throw failure('NOT_FOUND', undefined, 404);
    const b = await readBody(req);
    if (path === '/agent/register') {
      if (agents.size >= 1024) throw failure('BUSY', 'Too many Agent connections', 429);
      const agentId = randomUUID(); agents.set(agentId, Date.now()); return send(res, 200, { agentId });
    }
    if (!agents.has(b.agentId)) throw failure('AGENT_NOT_FOUND', undefined, 403);
    agents.set(b.agentId, Date.now());
    if (path === '/canvases') return send(res, 200, { canvases: publicCanvases(), pendingConnections: pendingConnections() });
    if (path === '/agent/approve') {
      if (!text(b.requestId) || !text(b.installationId)) throw failure('INVALID_ARGUMENT');
      return send(res, 200, approveRequest(b.requestId, b.installationId));
    }
    if (path === '/bind' || path === '/context') {
      const canvas = bindTarget(b.agentId, b.canvasId);
      // With more than one canvas enabled, /context without a canvasId cannot guess one; say so instead of binding a wrong canvas.
      if (!canvas && b.canvasId === undefined && publicCanvases().length > 1) throw failure('NO_ACTIVE_CANVAS', '已开启多个画布；请用 list_canvases 选择 canvasId 后再绑定。', 409);
      if (!canvas || (path === '/bind' && b.canvasId !== canvas.canvasId)) throw failure('NO_ACTIVE_CANVAS', undefined, 409);
      // Only the public projection crosses HTTP: the pooled record also holds the live plugin socket.
      const binding = { ...publicCanvas(canvas), canvasSessionId: randomUUID() }; bindings.set(b.agentId, binding); return send(res, 200, binding);
    }
    if (path !== '/command') throw failure('NOT_FOUND', undefined, 404);
    const binding = bindings.get(b.agentId);
    const active = binding && activations.get(binding.canvasId);
    if (!active || binding.activationId !== active.activationId || b.canvasSessionId !== binding.canvasSessionId) throw failure('SCOPE_CHANGED', undefined, 409);
    if (!TOOLS.has(b.tool) || !record(b.args)) throw failure('INVALID_ARGUMENT');
    if (active.draining) throw failure('DEACTIVATING', undefined, 409);
    if (pendingCommand) throw failure('BUSY', undefined, 409);
    assertToolPermissions(b.tool, active.scope);
    if (b.tool === 'locate_node' && !active.capabilities.viewportLocate) throw failure('UNSUPPORTED_CAPABILITY', '当前插件或宿主不支持定位图层视口；未执行任何图层读取。', 501);
    if (b.tool === 'search_nodes' && !active.capabilities.nodeSearch) throw failure('UNSUPPORTED_CAPABILITY', '当前画布插件不支持图层搜索；请更新并重新启用插件。未执行整棵树读取。', 501);
    if (b.tool === 'get_screenshot' && !active.scope.allowScreenshot) throw failure('SCREENSHOT_DISABLED', '请在插件中明确允许截图后重新开启 MCP。', 403);
    if (b.tool === 'get_screenshot' && !active.capabilities.screenshot) throw failure('UNSUPPORTED_CAPABILITY', '当前插件或宿主不支持截图；请更新插件或选择可导出的目标节点。', 501);
    if (b.args.pageId !== undefined && b.args.pageId !== active.scope.pageId) throw failure('PAGE_OUT_OF_SCOPE', '请求的 pageId 与当前授权页面不一致；未派发到画布，现有画布绑定仍然有效。', 409);
    const issued = await dispatch(active, b.tool, b.args); return send(res, 200, { ok: true, commandId: issued.commandId, value: issued.value });
  }

  const wss = new WebSocketServer({ noServer: true, maxPayload: MAX_BODY, perMessageDeflate: false });
  http.on('upgrade', (req, socket, head) => {
    const origin = req.headers.origin;
    const originOkay = !origin || origin === 'null' || /^https:\/\/[^/]+$/i.test(origin) || /^http:\/\/(?:127\.0\.0\.1|localhost):[0-9]{1,5}$/.test(origin);
    if (!hostOkay(req) || req.url !== '/canvas' || wss.clients.size >= 8 || !originOkay) { socket.end('HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n'); return; }
    wss.handleUpgrade(req, socket, head, ws => wss.emit('connection', ws));
  });
  wss.on('connection', ws => {
    ws.alive = true;
    const deadline = ms => { clearTimeout(ws.deadline); ws.deadline = setTimeout(() => { sendWs(ws, { kind: 'error', code: 'REQUEST_EXPIRED', error: '连接或授权请求已过期' }); ws.close(1008); }, ms); };
    deadline(10000);
    ws.on('pong', () => { ws.alive = true; });
    ws.on('message', (data, binary) => {
      try {
        if (ws.revoked) return;
        if (binary) throw failure('INVALID_ARGUMENT');
        const m = JSON.parse(data.toString()); if (!record(m)) throw failure('INVALID_ARGUMENT');
        if (!ws.hello) {
          if (m.kind !== 'hello') throw failure('INVALID_ARGUMENT');
          // A stale plugin ships its own protocol number; reject it instead of negotiating down.
          if (m.protocol !== PROTOCOL) throw failure('VERSION_MISMATCH', VERSION_MISMATCH_HINT, 409);
          if (!text(m.installationId) || !/^[a-zA-Z0-9_-]{8,128}$/.test(m.installationId) || typeof m.clientNonce !== 'string' || !/^[a-f0-9]{32,128}$/.test(m.clientNonce) || (m.label !== undefined && (typeof m.label !== 'string' || m.label.length > 100))) throw failure('INVALID_ARGUMENT');
          ws.hello = true; ws.installationId = m.installationId; ws.clientNonce = m.clientNonce; ws.label = m.label || '';
          const credential = Object.hasOwn(state.trusts, m.installationId) ? state.trusts[m.installationId] : null;
          if (!credential) {
            const id = randomUUID(); approvals.set(id, { id, ws, expiresAt: Date.now() + 120000 }); deadline(120000);
            return sendWs(ws, { kind: 'approval_required', requestId: id, serverId: state.serverId });
          }
          ws.challenge = { credential, serverNonce: random() }; deadline(10000);
          return sendWs(ws, { kind: 'challenge', serverId: state.serverId, serverNonce: ws.challenge.serverNonce, proof: proof(credential, `server|${state.serverId}|${ws.installationId}|${ws.clientNonce}|${ws.challenge.serverNonce}`) });
        }
        if (!ws.authed) {
          if (!ws.challenge || m.kind !== 'authenticate' || !equalProof(m.proof, proof(ws.challenge.credential, `client|${state.serverId}|${ws.installationId}|${ws.clientNonce}|${ws.challenge.serverNonce}`))) throw failure('AUTH_REJECTED');
          ws.authed = true; ws.challenge = null; clearTimeout(ws.deadline);
          return sendWs(ws, { kind: 'authenticated', serverId: state.serverId });
        }
        if (m.kind === 'activate') {
          // A new canvas may join while another one is active; only a command still running on this very socket
          // has to settle first, because its scope is the one being replaced here.
          if (pendingCommand?.ws === ws) return sendWs(ws, { kind: 'error', code: 'BUSY', error: '上一指令仍在执行，请稍后重新开启' });
          const s = m.scope, c = m.capabilities;
          if (!record(s) || ![s.documentId, s.pageId, s.rootId].every(text) || !['frame', 'page'].includes(s.kind) || (s.kind === 'page' && s.rootId !== s.pageId) || typeof s.readOnly !== 'boolean' || typeof s.allowScreenshot !== 'boolean' || !record(c) || c.nodeTree !== true || typeof c.screenshot !== 'boolean' || (c.nodeSearch !== undefined && typeof c.nodeSearch !== 'boolean') || (c.viewportLocate !== undefined && typeof c.viewportLocate !== 'boolean')) throw failure('INVALID_ARGUMENT');
          if (s.allowResources !== undefined && typeof s.allowResources !== 'boolean') throw failure('INVALID_ARGUMENT');
          if (Object.hasOwn(s, 'allowVariableCreation') && typeof s.allowVariableCreation !== 'boolean') throw failure('INVALID_ARGUMENT');
          const declaresDeletion = Object.hasOwn(s, 'allowVariableDeletion');
          if (declaresDeletion && typeof s.allowVariableDeletion !== 'boolean') throw failure('INVALID_ARGUMENT');
          dropSocketCanvases(ws);
          const scope = { documentId: s.documentId, pageId: s.pageId, kind: s.kind, rootId: s.rootId, readOnly: s.readOnly, allowScreenshot: s.allowScreenshot, allowResources: s.allowResources === true };
          if (Object.hasOwn(s, 'allowVariableCreation')) scope.allowVariableCreation = s.allowVariableCreation;
          if (declaresDeletion) scope.allowVariableDeletion = s.allowVariableDeletion && s.kind === 'page' && !s.readOnly && scope.allowResources;
          const active = { ws, scope, capabilities: { nodeTree: true, nodeSearch: c.nodeSearch === true, screenshot: c.screenshot, viewportLocate: c.viewportLocate === true }, canvasId: randomUUID(), activationId: randomUUID(), draining: false };
          activations.set(active.canvasId, active);
          return sendWs(ws, { kind: 'activated', canvasId: active.canvasId, activationId: active.activationId });
        }
        if (m.kind === 'result') {
          if (!pendingCommand || pendingCommand.ws !== ws || pendingCommand.id !== m.id) return;
          if (typeof m.ok !== 'boolean' || (m.ok && !Object.hasOwn(m, 'value')) || (!m.ok && typeof m.error !== 'string')) throw failure('INVALID_ARGUMENT');
          if (m.ok) return settle(null, { commandId: m.id, value: m.value });
          const receipt = { resultConfirmed: true, safeToRetry: true, ...failureReceipt(m, 'EXECUTION_FAILED') };
          return settle(failure(receipt.code, receipt.resultConfirmed ? m.error.slice(0, 500) : unconfirmedCommandMessage(pendingCommand.tool), 422, { dispatched: true, commandId: m.id, ...receipt }));
        }
        if (m.kind === 'deactivate' || m.kind === 'context_changed') {
          const active = [...activations.values()].find(canvas => canvas.ws === ws);
          if (!active) return;
          clearBindings(active.canvasId);
          if (m.kind === 'deactivate' && pendingCommand?.ws === ws) { active.draining = true; return; }
          dropCanvas(active.canvasId); return sendWs(ws, { kind: 'deactivated' });
        }
        throw failure('INVALID_ARGUMENT');
      // The close reason carries the code so the panel can explain a refusal instead of only a socket number.
      } catch (error) { const code = error.code || 'INVALID_ARGUMENT'; sendWs(ws, { kind: 'error', code, error: error.code ? error.message : 'Invalid protocol message' }); ws.close(1008, String(code)); }
    });
    ws.on('close', () => {
      clearTimeout(ws.deadline);
      for (const [id, request] of approvals) if (request.ws === ws) approvals.delete(id);
      dropSocketCanvases(ws);
      if (pendingCommand?.ws === ws) settle(unconfirmed());
    });
    ws.on('error', () => ws.terminate());
  });
  heartbeat = setInterval(() => {
    const now = Date.now();
    for (const [token, until] of bootstraps) if (until < now) bootstraps.delete(token);
    for (const [id, session] of sessions) if (session.expires < now) sessions.delete(id);
    for (const [id, used] of agents) if (used < now - 86400000) { agents.delete(id); bindings.delete(id); }
    for (const ws of wss.clients) { if (!ws.alive) { ws.terminate(); continue; } ws.alive = false; ws.ping(); }
  }, 15000); heartbeat.unref();
  const service = { http, wss, state, stateFile,
    listen: () => new Promise((resolve, reject) => {
      const failed = error => { clearInterval(heartbeat); reject(error); };
      http.once('error', failed);
      http.listen(port, host, () => {
        http.off('error', failed); state.port = http.address().port;
        try { save(stateFile, state); resolve(http.address()); } catch (error) { service.close().then(() => reject(error)); }
      });
    }),
    close: () => {
      if (closing) return closing;
      clearInterval(heartbeat); dropAll(); settle(unconfirmed());
      for (const ws of wss.clients) { clearTimeout(ws.deadline); ws.terminate(); }
      closing = new Promise(resolve => { wss.close(() => { http.close(resolve); http.closeAllConnections(); }); });
      return closing;
    },
  };
  return service;
}
export const shared = Object.freeze({ createHub, defaultStatePath });
export default shared;
if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  const hub = createHub({ stateFile: process.argv[2] || defaultStatePath() });
  hub.listen().then(() => console.log(`Hub listening on 127.0.0.1:${hub.state.port}`)).catch(error => { console.error(error.message); process.exitCode = 1; });
}
