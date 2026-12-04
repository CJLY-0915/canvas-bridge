import { readHubState, startService } from './local-service.mjs';
import { PROTOCOL } from './protocol.mjs';

const pause = ms => new Promise(resolve => setTimeout(resolve, ms));

export function createAutoHub({ stateFile, port = process.env.MASTERGO_HUB_PORT === undefined ? undefined : Number(process.env.MASTERGO_HUB_PORT) } = {}) {
  let owned, inflight, closed = false;
  async function probe() {
    const state = readHubState(stateFile);
    if (!state) return null;
    let response;
    try {
      response = await fetch(`http://127.0.0.1:${state.port}/state`, { headers: { 'x-hub-secret': state.secret }, signal: AbortSignal.timeout(1500) });
    } catch (error) {
      if (error.cause?.code === 'ECONNREFUSED') return null;
      throw Error('本机 Hub 暂时无法确认；未尝试覆盖运行中的服务。');
    }
    if (!response.ok) throw Error('本机端口上的服务未通过 Hub 身份验证；请检查端口与状态文件。');
    const body = await response.json();
    // A running Hub from an older release keeps serving protocol 1; report it instead of reusing or replacing it.
    if (body.protocol !== PROTOCOL) {
      const mismatch = Error('本机运行中的画布服务协议版本过旧；请关闭其他会话里的旧版画布桥后重试。');
      mismatch.code = 'VERSION_MISMATCH'; throw mismatch;
    }
    if (body.serverId !== state.serverId || body.running !== true) throw Error('本机服务身份不匹配；请检查端口与状态文件。');
    return body;
  }
  async function prepare() {
    if (closed) throw Error('MCP adapter is closing');
    const existing = await probe();
    if (existing) return existing;
    const saved = readHubState(stateFile);
    try {
      const started = await startService(stateFile, { port: port ?? saved?.port ?? 45917 });
      if (closed) { await started.close(); throw Error('MCP adapter is closing'); }
      if (owned) await owned.close();
      owned = started;
      return { running: true, protocol: PROTOCOL, serverId: started.state.serverId, instanceId: started.state.instanceId };
    } catch (error) {
      if (error.code !== 'EADDRINUSE') throw error;
      // Concurrent adapters race on the same port; only the listening Hub persists its state.
      for (let attempt = 0; attempt < 10 && !closed; attempt++) {
        await pause(50);
        const active = await probe(); if (active) return active;
      }
      throw Error('本机桥接端口已被占用，且未发现可认证的 Hub；未覆盖其他服务。');
    }
  }
  return {
    ensure() {
      if (!inflight) inflight = prepare().finally(() => { inflight = null; });
      return inflight;
    },
    async close() {
      closed = true;
      await inflight?.catch(() => {});
      await owned?.close();
    },
  };
}
