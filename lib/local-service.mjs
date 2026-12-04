import { readFileSync } from 'node:fs';
import { spawn } from 'node:child_process';
import { createHub, defaultStatePath } from '../hub.mjs';
import { isKnownProtocol } from './protocol.mjs';

export function readHubState(path = defaultStatePath()) {
  try {
    const state = JSON.parse(readFileSync(path, 'utf8'));
    if (!isKnownProtocol(state.protocol) || !Number.isInteger(state.port) || state.port < 1 || state.port > 65535 || !/^[a-f0-9]{64}$/.test(state.secret) || typeof state.serverId !== 'string') throw Error('Invalid state');
    return state;
  } catch (error) {
    if (error.code === 'ENOENT') return null;
    throw Error('无法读取本机 Hub 状态；请检查状态文件与访问权限。');
  }
}
export async function hubRequest(path, endpoint, options = {}) {
  const state = readHubState(path);
  if (!state) throw Error('Hub 尚未初始化；先在 Agent 中启用 canvas-bridge');
  let response;
  try {
    response = await fetch(`http://127.0.0.1:${state.port}${endpoint}`, { ...options, headers: { 'content-type': 'application/json', 'x-hub-secret': state.secret, ...(options.headers || {}) }, signal: AbortSignal.timeout(3000) });
  } catch { throw Error('无法连接本机 Hub；请在 Agent 中启用 canvas-bridge，并检查端口是否被占用。'); }
  const body = await response.json();
  if (!response.ok) throw Error(body.error || '本机 Hub 请求失败');
  return { response, body };
}
export async function startService(path = defaultStatePath(), options = {}) {
  const hub = createHub({ ...options, stateFile: path }); await hub.listen(); return hub;
}
export function openBrowser(url, spawnProcess = spawn) {
  const target = typeof url === 'string' && url.match(/^http:\/\/127\.0\.0\.1:([1-9][0-9]{0,4})\/manage#bootstrap=[a-f0-9]{48}$/);
  if (!target || Number(target[1]) > 65535) return Promise.reject(Error('无效的本机管理入口，未请求打开浏览器。'));
  const command = process.platform === 'win32' ? 'cmd.exe' : process.platform === 'darwin' ? 'open' : 'xdg-open';
  const args = process.platform === 'win32' ? ['/d', '/s', '/c', `start "" "${url}"`] : [url];
  return new Promise((resolve, reject) => {
    const child = spawnProcess(command, args, { stdio: 'ignore', windowsHide: true, detached: true });
    child.once('error', () => reject(Error('浏览器打开请求失败，请手动打开上方本机入口。')));
    child.once('spawn', () => { child.unref(); resolve(); });
  });
}
export async function manageService(path = defaultStatePath(), { open = true } = {}) {
  const state = readHubState(path), { body } = await hubRequest(path, '/admin/bootstrap', { method: 'POST', body: '{}' });
  const url = new URL(body.url);
  if (url.origin !== `http://127.0.0.1:${state.port}` || url.pathname !== '/manage' || url.search || !/^#bootstrap=[a-f0-9]{48}$/.test(url.hash) || url.username || url.password) throw Error('Hub 返回了无效的本机管理入口。');
  if (open) {
    try { await openBrowser(url.href); } catch (error) { throw Error(`${error.message}\n${url.href}`); }
  }
  return url.href;
}
export async function statusService(path = defaultStatePath()) {
  return (await hubRequest(path, '/state')).body;
}
export async function stopService(path = defaultStatePath()) {
  const state = readHubState(path);
  const url = new URL(await manageService(path, { open: false }));
  const token = new URLSearchParams(url.hash.slice(1)).get('bootstrap');
  const { response, body } = await hubRequest(path, '/admin/exchange', { method: 'POST', body: JSON.stringify({ token }) });
  const cookie = response.headers.get('set-cookie')?.split(';')[0];
  if (!cookie || !body.csrf || !state) throw Error('Hub 管理会话创建失败');
  await hubRequest(path, '/admin/stop', { method: 'POST', body: '{}', headers: { cookie, 'x-csrf-token': body.csrf } });
  return true;
}
export async function cli(argv = process.argv.slice(2)) {
  const action = argv[0], path = argv[1] || defaultStatePath();
  if (action === 'start') {
    const hub = await startService(path);
    const close = () => hub.close().catch(error => { console.error(error.message); process.exitCode = 1; });
    process.once('SIGINT', close); process.once('SIGTERM', close);
    console.log(`Hub listening on 127.0.0.1:${hub.state.port}`); return;
  }
  if (action === 'manage') {
    const url = await manageService(path, { open: false });
    console.log('本机管理入口（60 秒内有效，请勿转发）：\n' + url);
    await openBrowser(url); return;
  }
  if (action === 'status') { console.log(JSON.stringify(await statusService(path))); return; }
  if (action === 'stop') { await stopService(path); console.log('Hub stopping'); return; }
  throw Error('Usage: node service.mjs start|manage|status|stop [stateFile]');
}
