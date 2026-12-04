// Single schema source: MCP tool definitions live in server.mjs `tools`, and everything that must agree with them is
// derived instead of restated by hand — the plugin's argument table and the hub's accepted tool names. Run
// `npm run gen:contract` after changing a tool; `--check` fails when either generated file is stale.
import { readFile, writeFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { tools } from '../server.mjs';

const target = fileURLToPath(new URL('../plugin/main.js', import.meta.url));
const namesTarget = fileURLToPath(new URL('../lib/tool-names.mjs', import.meta.url));
const open = '  // <generated:tool-contract>';
const close = '  // </generated:tool-contract>';
// The hub carries the canvas session itself, so the plugin never sees these inside `args`.
const session = new Set(['canvasSessionId']);

function project(tool) {
  const properties = tool.inputSchema?.properties ?? {};
  const args = Object.keys(properties).filter(key => !session.has(key)).sort();
  const params = {};
  for (const key of args) {
    const property = properties[key] ?? {}, entry = {};
    if (property.type) entry.type = property.type;
    for (const field of ['minimum', 'maximum', 'minLength', 'maxLength', 'minItems', 'maxItems']) {
      if (typeof property[field] === 'number') entry[field] = property[field];
    }
    if (Array.isArray(property.enum)) entry.enum = property.enum;
    if (typeof property.pattern === 'string') entry.pattern = property.pattern;
    params[key] = entry;
  }
  return { args, params };
}

export function buildContract() {
  const contract = {};
  for (const tool of tools) contract[tool.name] = project(tool);
  return contract;
}

export function render(contract) {
  const rows = Object.entries(contract).map(([name, entry]) => `    ${JSON.stringify(name)}: ${JSON.stringify(entry)},`);
  return `${open}\n  // Generated from server.mjs \`tools\`. Do not edit by hand.\n  const TOOL_CONTRACT = {\n${rows.join('\n')}\n  };\n${close}`;
}

// The hub used to keep its own hand-written tool list, so a new tool was refused at dispatch time and the failure
// looked like a bad argument. The same generator now emits the names the hub accepts.
export function renderNames() {
  const names = tools.map(tool => JSON.stringify(tool.name)).join(', ');
  return '// Generated from server.mjs `tools`. Do not edit by hand: run `npm run gen:contract`.\n' +
    `export const TOOL_NAMES = Object.freeze([${names}]);\n`;
}

async function main() {
  const source = await readFile(target, 'utf8');
  const start = source.indexOf(open), end = source.indexOf(close);
  if (start < 0 || end < 0 || end < start) throw Error(`plugin/main.js is missing the ${open} … ${close} markers`);
  const next = source.slice(0, start) + render(buildContract()) + source.slice(end + close.length);
  const names = await readFile(namesTarget, 'utf8').catch(() => '');
  const namesNext = renderNames();
  if (process.argv.includes('--check')) {
    if (next !== source || namesNext !== names) {
      console.error('generated tool contract is stale: run `npm run gen:contract`');
      process.exitCode = 1;
      return;
    }
    console.log(`tool contract is current (${tools.length} tools)`);
    return;
  }
  if (next !== source) await writeFile(target, next);
  if (namesNext !== names) await writeFile(namesTarget, namesNext);
  console.log(next === source && namesNext === names
    ? `tool contract unchanged (${tools.length} tools)`
    : `tool contract regenerated for ${tools.length} tools`);
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) await main();
