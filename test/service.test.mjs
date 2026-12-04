import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { EventEmitter } from 'node:events';
import { startService, statusService, manageService, stopService, readHubState, openBrowser } from '../lib/local-service.mjs';

test('independent service starts, authenticates management, stops and restarts without replacing trust identity', { timeout: 8000 }, async t => {
  const folder = await mkdtemp(join(process.env.PI_SCRATCH_DIR || tmpdir(), 'canvas-service-')), file = join(folder, 'hub.json');
  let hub;
  t.after(async () => { await hub?.close(); await rm(folder, { recursive: true, force: true }); });
  assert.equal(readHubState(file), null);
  await assert.rejects(statusService(file), /初始化/);
  hub = await startService(file, { port: 0 });
  const first = await statusService(file);
  assert.equal(first.running, true); assert.equal(first.active, false);
  const url = new URL(await manageService(file, { open: false }));
  assert.equal(url.port, String(hub.state.port)); assert.match(url.hash, /^#bootstrap=[a-f0-9]{48}$/);
  await assert.rejects(startService(file, { port: hub.state.port }), /EADDRINUSE/);
  assert.equal((await statusService(file)).instanceId, first.instanceId);
  await stopService(file); await hub.close();
  await assert.rejects(statusService(file), /无法连接/);
  hub = await startService(file, { port: 0 });
  const next = await statusService(file);
  assert.equal(next.serverId, first.serverId); assert.notEqual(next.instanceId, first.instanceId);
});

test('browser launch returns after dispatch without waiting for the browser to exit', { timeout: 1500 }, async () => {
  const url = 'http://127.0.0.1:45917/manage#bootstrap=' + 'a'.repeat(48);
  const child = new EventEmitter(); let unreferenced = false;
  child.unref = () => { unreferenced = true; };
  await openBrowser(url, (command, args, options) => {
    assert.equal(options.detached, true); assert.equal(options.stdio, 'ignore');
    assert.ok(args.join(' ').includes(url));
    queueMicrotask(() => child.emit('spawn')); return child;
  });
  assert.equal(unreferenced, true);
  await assert.rejects(openBrowser(url, () => {
    const failed = new EventEmitter(); queueMicrotask(() => failed.emit('error', Error('launch denied'))); return failed;
  }), /手动打开/);
});

test('browser launcher rejects malformed or external management URLs before spawning', async () => {
  let spawned = false;
  for (const url of ['http://127.0.0.1:45917/manage', 'https://evil.example/manage#bootstrap=' + 'a'.repeat(48), 'http://127.0.0.1:70000/manage#bootstrap=' + 'a'.repeat(48), 'http://127.0.0.1:45917/manage#bootstrap=" & calc & "']) {
    await assert.rejects(openBrowser(url, () => { spawned = true; }), /无效的本机管理入口/);
  }
  assert.equal(spawned, false);
});
