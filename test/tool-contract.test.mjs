// The MCP tool definitions in server.mjs are the single source for the argument surface. These assertions keep the
// derived plugin table honest: a tool that is advertised but not enforced, or a stale generated region, fails here
// instead of surfacing as "the adapter says yes, the plugin says no" in the field.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { tools } from '../server.mjs';
import { buildContract, render, renderNames } from '../scripts/gen-tool-contract.mjs';
import { TOOL_NAMES } from '../lib/tool-names.mjs';

const pluginPath = fileURLToPath(new URL('../plugin/main.js', import.meta.url));
const open = '  // <generated:tool-contract>';
const close = '  // </generated:tool-contract>';

test('the generated argument table matches server.mjs', async () => {
  const source = await readFile(pluginPath, 'utf8');
  const start = source.indexOf(open), end = source.indexOf(close);
  assert.ok(start > 0 && end > start, 'plugin/main.js must contain the generated region');
  assert.equal(source.slice(start, end + close.length), render(buildContract()),
    'run `npm run gen:contract` after changing a tool');
});

test('every advertised tool has one contract entry and no tool is duplicated', () => {
  const names = tools.map(tool => tool.name);
  assert.equal(new Set(names).size, names.length, 'tool names must be unique');
  const contract = buildContract();
  assert.deepEqual(Object.keys(contract).sort(), [...names].sort());
});

test('the derived table keeps exactly the arguments the schema advertises', () => {
  const contract = buildContract();
  for (const tool of tools) {
    const advertised = Object.keys(tool.inputSchema?.properties ?? {}).filter(key => key !== 'canvasSessionId').sort();
    assert.deepEqual(contract[tool.name].args, advertised, `${tool.name} arguments drifted from its schema`);
    for (const key of advertised) {
      const rule = contract[tool.name].params[key];
      assert.ok(rule && typeof rule === 'object', `${tool.name}.${key} has no rule`);
      if (tool.inputSchema.properties[key].type) assert.equal(rule.type, tool.inputSchema.properties[key].type);
    }
  }
});

test('scalar bounds survive the projection', () => {
  const contract = buildContract();
  // Spot-check the three shapes the readers depend on rather than restating every number here.
  assert.deepEqual(contract.get_node_tree.params.maxBytes,
    { type: 'integer', minimum: 4096, maximum: 1048576 });
  assert.deepEqual(contract.get_node_tree.params.expandInstances, { type: 'boolean' });
  assert.equal(contract.create_design.params.nodes.type, 'array');
  assert.equal(contract.create_design.params.nodes.maxItems, 100);
  assert.equal(contract.search_nodes.params.match.type, 'string');
  assert.deepEqual(contract.search_nodes.params.match.enum, ['exact', 'contains']);
});

test('the hub accepts exactly the advertised tools, so a new tool cannot be silently undispatched', async () => {
  // A tool that exists in server.mjs but not in the hub's accepted set used to come back as a bare INVALID_ARGUMENT.
  assert.deepEqual([...TOOL_NAMES].sort(), tools.map(tool => tool.name).sort());
  const file = await readFile(fileURLToPath(new URL('../lib/tool-names.mjs', import.meta.url)), 'utf8');
  assert.equal(file, renderNames(), 'run `npm run gen:contract` after changing a tool');
});

test('every gated tool is advertised, and a mutating tool can never sit outside the write gate', async () => {
  const { RESOURCES, WRITES } = await import('../hub.mjs');
  for (const name of [...WRITES, ...RESOURCES]) assert.ok(TOOL_NAMES.includes(name), `${name} is gated but not advertised`);
  // Canvas commands are the ones carrying pageId; a mutating one missing from WRITES would pass a read-only scope.
  // locate_node is a canvas command that changes the viewport only, so it is not a document write.
  for (const tool of tools.filter(entry => Object.hasOwn(entry.inputSchema?.properties ?? {}, 'pageId')
    && entry.annotations?.readOnlyHint === false && entry.name !== 'locate_node')) {
    assert.ok(WRITES.has(tool.name), `${tool.name} advertises a mutation but is not gated as a write`);
  }
  for (const tool of tools.filter(entry => WRITES.has(entry.name))) {
    assert.equal(tool.annotations?.readOnlyHint, false, `${tool.name} is gated as a write and must not be advertised readOnly`);
  }
});

test('server, hub and plugin agree on write and resource tool gates', async () => {
  const [{ WRITES, RESOURCES }, server, plugin] = await Promise.all([
    import('../hub.mjs'), readFile(new URL('../server.mjs', import.meta.url), 'utf8'), readFile(pluginPath, 'utf8'),
  ]);
  function sortedNames(source, declaration, label) {
    const match = source.match(declaration);
    assert.ok(match, `Cannot find ${label} tool list`);
    return JSON.parse(`[${match[1].replaceAll("'", '"').replace(/,\s*$/, '')}]`).sort();
  }
  const serverWrites = sortedNames(server, /\bconst\s+write\s*=\s*\[([^\]]*)\]\s*\.includes\(\s*tool\.name\s*\)/, 'server write');
  const pluginWrites = sortedNames(plugin, /\bconst\s+WRITE_TOOLS\s*=\s*\[([^\]]*)\]/, 'plugin write');
  const pluginResources = sortedNames(plugin, /\bconst\s+RESOURCE_TOOLS\s*=\s*\[([^\]]*)\]/, 'plugin resource');
  assert.deepEqual(serverWrites, [...WRITES].sort(), 'server write classification drifted from hub WRITES');
  assert.deepEqual(pluginWrites, [...WRITES].sort(), 'plugin write gate drifted from hub WRITES');
  assert.deepEqual(pluginResources, [...RESOURCES].sort(), 'plugin resource gate drifted from hub RESOURCES');
});
