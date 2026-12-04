'use strict';
(() => {
  const $ = id => document.getElementById(id);
  let csrf = '', refreshing = false, timer;
  const status = text => { $('status').textContent = text; };
  async function api(path, body) {
    const response = await fetch(path, { method: body === undefined ? 'GET' : 'POST', headers: { 'content-type': 'application/json', 'x-csrf-token': csrf }, body: body === undefined ? undefined : JSON.stringify(body), signal: AbortSignal.timeout(5000) });
    const value = await response.json();
    if (!response.ok) throw Error(value.error || '管理请求失败');
    return value;
  }
  function button(label, action, primary = false) {
    const element = document.createElement('button'); element.type = 'button'; element.textContent = label;
    if (primary) element.className = 'primary';
    element.onclick = async () => {
      element.disabled = true;
      try { await action(); await refresh(); } catch (error) { status(error.message); }
      finally { element.disabled = false; }
    };
    return element;
  }
  function empty(list, text) { if (!list.children.length) { const li = document.createElement('li'); li.textContent = text; list.append(li); } }
  async function refresh() {
    if (refreshing) return;
    refreshing = true; $('refresh').disabled = true;
    try {
      const [requests, trusts] = await Promise.all([api('/admin/requests'), api('/admin/trusts')]);
      const rq = $('requests'), tr = $('trusts'); rq.replaceChildren(); tr.replaceChildren();
      for (const request of requests.requests) {
        const li = document.createElement('li'), detail = document.createElement('div'), id = document.createElement('small');
        detail.textContent = request.label || '未命名安装'; id.textContent = '安装 ID：' + request.installationId; detail.append(id); li.append(detail);
        li.append(button('批准', () => api('/admin/approve', { requestId: request.requestId }), true), button('拒绝', () => api('/admin/reject', { requestId: request.requestId })));
        rq.append(li);
      }
      for (const installationId of trusts.trusts) {
        const li = document.createElement('li'), detail = document.createElement('div'); detail.textContent = installationId; li.append(detail, button('撤销信任', () => api('/admin/revoke', { installationId }))); tr.append(li);
      }
      empty(rq, '暂无待批准请求'); empty(tr, '暂无已信任安装'); status('管理会话已连接');
    } catch (error) { status(error.message); }
    finally { refreshing = false; $('refresh').disabled = false; }
  }
  $('refresh').onclick = refresh;
  (async () => {
    const params = new URLSearchParams(location.hash.slice(1)), token = params.get('bootstrap');
    history.replaceState(null, '', location.pathname);
    const session = token ? await api('/admin/exchange', { token }) : await api('/admin/session');
    csrf = session.csrf; $('content').hidden = false;
    await refresh(); timer = setInterval(refresh, 3000);
  })().catch(error => { status('未登录：' + error.message); $('help').hidden = false; });
  window.addEventListener('pagehide', () => clearInterval(timer));
})();
