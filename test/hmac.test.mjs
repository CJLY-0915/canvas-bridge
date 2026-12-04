import test from 'node:test';
import assert from 'node:assert/strict';
import vm from 'node:vm';
import { readFile } from 'node:fs/promises';
import { createHmac, webcrypto } from 'node:crypto';

const html = await readFile(new URL('../plugin/ui.html', import.meta.url), 'utf8');
const vendor = html.match(/\/\* BEGIN vendored[^\n]*\n([\s\S]*?)\n\/\* END vendored js-sha256 \*\//)[1];
const implementation = html.match(/  async function hmac\(secret, payload\) \{[\s\S]*?\n  \}/)[0];
const hex = html.match(/  const hex = [^\n]+/)[0];
function load(crypto = {}) {
  const context = { window: {}, crypto, TextEncoder, Uint8Array };
  vm.runInNewContext(`${vendor}\n${hex}\n${implementation}\nglobalThis.hmac = hmac;`, context);
  return context;
}

test('bundled HMAC-SHA256 matches RFC 4231 including binary and oversized keys', () => {
  const { window } = load();
  const cases = [
    [new Uint8Array(20).fill(0x0b), 'Hi There', 'b0344c61d8db38535ca8afceaf0bf12b881dc200c9833da726e9376c2e32cff7'],
    ['Jefe', 'what do ya want for nothing?', '5bdcc146bf60754e6a042426089575c75a003f089d2739839dec58b964ec3843'],
    [new Uint8Array(20).fill(0xaa), new Uint8Array(50).fill(0xdd), '773ea91e36800e46854db8ebd09181a72959098b3ef8c122d9635514ced565fe'],
    [new Uint8Array(131).fill(0xaa), 'Test Using Larger Than Block-Size Key - Hash Key First', '60e431591ee0b67f0d8a26aacbf5b77f8e0bc6213728c5140546040f0ee37f54'],
  ];
  for (const [key, message, expected] of cases) assert.equal(window.sha256.hmac(key, message), expected);
});

test('production HMAC native and bundled paths match Node across block boundaries and UTF-8', async () => {
  const bundled = load(), native = load(webcrypto);
  const credential = '0123456789abcdef'.repeat(4);
  for (const length of [0, 1, 55, 56, 63, 64, 65, 127, 128, 129, 1024]) {
    for (const key of ['key', credential, '密钥🔒'.repeat(20)]) {
      const payload = 'server|服务|🔒|' + 'x'.repeat(length);
      const expected = createHmac('sha256', key).update(payload).digest('hex');
      assert.equal(await bundled.hmac(key, payload), expected);
      assert.equal(await native.hmac(key, payload), expected);
    }
  }
  const payload = 'client|server|installation|nonce|nonce';
  const proof = await bundled.hmac(credential, payload);
  assert.equal(proof, createHmac('sha256', credential).update(payload).digest('hex'));
  assert.notEqual(proof, createHmac('sha256', Buffer.from(credential, 'hex')).update(payload).digest('hex'));
});

test('HMAC fails explicitly on missing bundled module or a native API rejection', async () => {
  const missing = load(); delete missing.window.sha256;
  await assert.rejects(missing.hmac('key', 'message'), /内置 HMAC-SHA256 模块未加载/);
  const native = load({ subtle: { async importKey() { throw Error('native key rejected'); }, async sign() {} } });
  await assert.rejects(native.hmac('key', 'message'), /native key rejected/);
});
