import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, symlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { pluginZip, root, sources } from './plugin-zip.mjs';

const windows = process.platform === 'win32';
const tar = windows ? 'tar.exe' : 'tar';
const archiveOptions = { stdio: 'inherit', timeout: 30_000 };

function checkFile(source, packed) {
  assert.ok(lstatSync(packed).isFile(), `Not a regular file: ${packed}`);
  assert.ok(readFileSync(packed).equals(readFileSync(source)), `Byte mismatch: ${packed} vs ${source}`);
}

function checkLib(packageDir, dir = 'lib') {
  for (const entry of readdirSync(join(root, dir), { withFileTypes: true })) {
    const file = join(dir, entry.name);
    if (entry.isDirectory()) checkLib(packageDir, file);
    else checkFile(join(root, file), join(packageDir, file));
  }
}

function checkPluginZip(packageDir, scratch) {
  const embedded = join(packageDir, pluginZip);
  // Windows tar auto-detects other formats too; a tarball named .zip is not a plugin ZIP.
  const zipBytes = readFileSync(embedded);
  assert.ok(zipBytes.subarray(0, 4).equals(Buffer.from('PK\x03\x04')), `Expected a ZIP local file header: ${embedded}`);
  const names = execFileSync(windows ? tar : 'unzip', windows ? ['-tf', embedded] : ['-Z1', embedded],
    { encoding: 'utf8', timeout: 30_000 }).replace(/\r?\n$/, '').split(/\r?\n/);
  assert.deepEqual(names.sort(), sources.map(file => basename(file)).sort(), 'Unexpected entries in the packed plugin ZIP');
  const unpacked = join(scratch, 'plugin');
  mkdirSync(unpacked);
  if (windows) execFileSync(tar, ['-xf', embedded, '-C', unpacked], archiveOptions);
  else execFileSync('unzip', ['-q', embedded, '-d', unpacked], archiveOptions);
  for (const file of sources) checkFile(join(root, file), join(unpacked, basename(file)));
  assert.ok(zipBytes.equals(readFileSync(join(root, pluginZip))), `Embedded ZIP differs from ${pluginZip}`);
}

async function smoke(packageDir, scratch) {
  const pkg = JSON.parse(readFileSync(join(packageDir, 'package.json'), 'utf8'));
  symlinkSync(realpathSync(join(root, 'node_modules')), join(packageDir, 'node_modules'), windows ? 'junction' : 'dir');
  const client = new Client({ name: 'pack-check', version: '1' });
  const request = { timeout: 10_000 };
  try {
    await client.connect(new StdioClientTransport({
      command: process.execPath, args: [join(packageDir, pkg.bin['canvas-bridge'])], cwd: scratch,
      env: { MASTERGO_HUB_STATE: join(scratch, 'hub.json'), MASTERGO_HUB_AUTOSTART: '0', MASTERGO_HUB_PORT: '0' },
    }), request);
    const info = client.getServerVersion();
    assert.equal(info.name, 'canvas-bridge');
    assert.equal(info.version, pkg.version);
    const { tools } = await client.listTools(undefined, request);
    assert.ok(tools.some(tool => tool.name === 'service_status'), 'tools/list is missing service_status');
    const status = await client.callTool({ name: 'service_status', arguments: {} }, undefined, request);
    assert.ok(!status.isError);
    assert.equal(JSON.parse(status.content[0].text).code, 'SERVICE_OFFLINE');
    console.log(`stdio initialize: ${info.name}@${info.version}; tools/list: ${tools.length}; service_status: SERVICE_OFFLINE`);
  } finally {
    await client.close();
  }
}

async function checkContract() {
  const { buildContract, render } = await import('./gen-tool-contract.mjs');
  const source = readFileSync(join(root, 'plugin', 'main.js'), 'utf8');
  const open = '  // <generated:tool-contract>', close = '  // </generated:tool-contract>';
  const start = source.indexOf(open), end = source.indexOf(close);
  assert.ok(start > 0 && end > start, 'plugin/main.js is missing the generated tool contract');
  assert.equal(source.slice(start, end + close.length), render(buildContract()),
    'the plugin argument table is stale: run npm run gen:contract');
  console.log(`tool contract: ${Object.keys(buildContract()).length} tools, current`);
}

async function verify(tgz) {
  const scratch = mkdtempSync(join(process.env.PI_SCRATCH_DIR || tmpdir(), 'canvas-bridge pack '));
  try {
    execFileSync(tar, ['-xzf', tgz, '-C', scratch], archiveOptions);
    const packageDir = join(scratch, 'package');
    checkLib(packageDir);
    checkPluginZip(packageDir, scratch);
    await checkContract();
    await smoke(packageDir, scratch);
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
}

// npm's JS entry avoids a shell / npm.cmd quoting round trip for paths containing spaces.
const npm = process.env.npm_execpath;
if (!npm) throw new Error('Run this check with npm run pack:check');
const dist = join(root, 'dist');
mkdirSync(dist, { recursive: true });
const output = mkdtempSync(join(dist, 'candidate-'));
try {
  execFileSync(process.execPath, [npm, 'pack', '--offline', '--loglevel=error', '--ignore-scripts=false', '--pack-destination', output],
    { cwd: root, stdio: 'inherit', timeout: 90_000 });
  const files = readdirSync(output);
  assert.ok(files.length === 1 && files[0].endsWith('.tgz'), `Expected one new .tgz in ${output}`);
  const tgz = join(output, files[0]);
  await verify(tgz);
  console.log(`Verified candidate: ${tgz}`);
} catch (error) {
  rmSync(output, { recursive: true, force: true });
  throw error;
}
