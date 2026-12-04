import { execFileSync } from 'node:child_process';
import { lstatSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, renameSync, rmSync } from 'node:fs';
import { basename, dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

export const root = fileURLToPath(new URL('..', import.meta.url));
export const pluginZip = 'dist/canvas-bridge-mastergo-plugin.zip';
export const sources = ['plugin/manifest.json', 'plugin/main.js', 'plugin/ui.html', 'THIRD_PARTY_NOTICES.md'];

function protectExistingTgz() {
  if (process.env.npm_command !== 'pack' || process.env.npm_config_dry_run === 'true') return;
  const { name, version } = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8'));
  const filename = `${name.replace(/^@/, '').replace('/', '-')}-${version}.tgz`;
  const tgz = resolve(process.env.INIT_CWD || root, process.env.npm_config_pack_destination || '.', filename);
  if (lstatSync(tgz, { throwIfNoEntry: false })) throw new Error(`Refusing to replace ${tgz}; use npm run pack:check for a new candidate.`);
}

function buildPluginZip() {
  protectExistingTgz();
  for (const file of sources) {
    if (!lstatSync(join(root, file)).isFile()) throw new Error(`Expected a regular file: ${file}`);
  }
  const destination = join(root, pluginZip);
  mkdirSync(dirname(destination), { recursive: true });
  // Stage on the same volume: a failed archiver must never replace the previous ZIP.
  const stage = mkdtempSync(join(dirname(destination), '.plugin-'));
  try {
    const zip = join(stage, basename(pluginZip));
    const options = { cwd: root, stdio: 'inherit', timeout: 30_000 };
    if (process.platform === 'win32') {
      const files = sources.flatMap(file => ['-C', dirname(join(root, file)), basename(file)]);
      execFileSync('tar.exe', ['--format=zip', '-cf', zip, ...files], options);
    } else {
      execFileSync('zip', ['-q', '-j', '-MM', zip, ...sources], options);
    }
    renameSync(zip, destination);
  } finally {
    rmSync(stage, { recursive: true, force: true });
  }
}

if (process.argv[1] && realpathSync.native(process.argv[1]) === realpathSync.native(fileURLToPath(import.meta.url))) buildPluginZip();
