import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import vm from 'node:vm';
import { bridgeVersion } from '../lib/version.mjs';

const source = await readFile(new URL('../plugin/main.js', import.meta.url), 'utf8');
const json = (value) => value === undefined ? undefined : JSON.parse(JSON.stringify(value));

function harness() {
  const nodes = new Map();
  const messages = [];
  const loadedFonts = new Set();
  const calls = [];
  let nextId = 0;
  let snapshot;
  const controls = { fontResult: true, fontHook: null, resizeError: false, removeError: false, createFailAt: 0,
    layoutFieldFailure: null, layoutIgnore: null, layoutUnsupported: null, layoutHook: null,
    insertError: false, insertIgnore: false, insertHook: null, cloneErrorAfter: false, removeErrorAfter: false,
    textResizeIgnore: false, textResizeError: false, textMetrics: false };
  const defaultFont = { family: 'Mock Sans', style: 'Regular' };
  const fontKey = (font) => JSON.stringify([font.family, font.style]);
  const editable = ['name', 'x', 'y', 'width', 'height', 'fills', 'strokeWeight', 'opacity', 'cornerRadius', 'textAutoResize', '_characters', '_fontSize', '_layout', 'textStyles', 'componentProperties', 'variantProperties'];

  function node(type, id = `node-${++nextId}`) {
    const value = {
      type, id, name: type, x: 0, y: 0, width: 100, height: 100, removed: false, isVisible: true, isLocked: false, rotation: 0,
      parent: null, fills: [], strokes: [], strokeWeight: 0, opacity: 1, cornerRadius: 0,
      remove() {
        if (controls.removeError) throw new Error('mock remove failed');
        for (const child of [...(this.children || [])]) child.remove();
        if (this.parent) this.parent.children = this.parent.children.filter((child) => child !== this);
        this.parent = null;
        this.removed = true;
        if (controls.removeErrorAfter) throw new Error('mock remove failed after deletion');
      },
      resize(width, height) {
        if (this.type === 'TEXT') checkFonts(this);
        if (controls.resizeError) throw new Error('mock resize failed');
        this.width = width;
        this.height = height;
        if (this.type === 'FRAME' && this.flexMode !== 'NONE' && this._layout) {
          this._layout.mainAxisSizingMode = 'FIXED'; this._layout.crossAxisSizingMode = 'FIXED';
        }
      },
    };
    value.clone = function () {
      calls.push(['clone', this.id]);
      const cloneTree = original => {
        const copy = node(original.type);
        for (const key of editable) if (key in original) {
          if (key === 'textAutoResize') copy._textAutoResize = original.textAutoResize;
          else copy[key] = json(original[key]);
        }
        for (const child of original.children || []) {
          const nested = cloneTree(child); copy.children.push(nested); nested.parent = copy;
        }
        return copy;
      };
      const copy = cloneTree(this);
      this.parent.children.push(copy); copy.parent = this.parent;
      if (controls.cloneErrorAfter) throw new Error('mock clone failed after allocation');
      return copy;
    };
    if (type === 'PAGE' || type === 'FRAME') {
      value.children = [];
      value.appendChild = function (child) {
        if (child.parent) child.parent.children = child.parent.children.filter((entry) => entry !== child);
        child.parent = this;
        this.children.push(child);
        // Reparenting changes local coordinates; the plugin must set them afterwards.
        child.x = -999;
        child.y = -999;
      };
      value.insertChild = function (index, child) {
        calls.push(['insertChild', this.id, index, child.id]);
        if (controls.insertIgnore) return;
        if (child.parent) child.parent.children = child.parent.children.filter(entry => entry !== child);
        this.children.splice(index, 0, child); child.parent = this;
        child.x = -999; child.y = -999;
        controls.insertHook?.(this, child);
        if (controls.insertError) throw new Error('mock insert failed after mutation');
      };
    }
    if (type === 'FRAME') {
      value._layout = { flexMode: 'NONE', itemSpacing: 0, paddingTop: 0, paddingRight: 0, paddingBottom: 0, paddingLeft: 0,
        mainAxisAlignItems: 'FLEX_START', crossAxisAlignItems: 'FLEX_START', mainAxisSizingMode: 'FIXED', crossAxisSizingMode: 'FIXED',
        flexWrap: 'NO_WRAP', crossAxisSpacing: 0, crossAxisAlignContent: 'AUTO' };
      for (const key of Object.keys(value._layout)) {
        if (controls.layoutUnsupported === key) continue;
        Object.defineProperty(value, key, { configurable: true,
          get() { return this._layout[key]; },
          set(item) {
            if (controls.layoutFieldFailure === key) throw new Error(`mock ${key} setter failed`);
            if (controls.layoutIgnore === key) return;
            if (key !== 'flexMode' && this.flexMode === 'NONE') throw new Error(`${key} requires native auto-layout`);
            // Documented host rules: wrap needs HORIZONTAL, and the cross-axis pair is honoured only on a wrapping frame.
            if (key === 'flexWrap' && this.flexMode !== 'HORIZONTAL') throw new Error(`${key} requires HORIZONTAL`);
            if (['crossAxisSpacing', 'crossAxisAlignContent'].includes(key) && this.flexWrap !== 'WRAP') return;
            calls.push(['layout', this.id, key, item]);
            this._layout[key] = item;
            controls.layoutHook?.(this, key, item);
          },
        });
      }
    }
    if (type === 'PAGE') value.selection = [];
    if (type === 'TEXT') {
      value._characters = '';
      value._fontSize = 12;
      value._textAutoResize = 'WIDTH_AND_HEIGHT';
      Object.defineProperty(value, 'textAutoResize', {
        get() { return this._textAutoResize; },
        set(mode) {
          if (controls.textResizeError && mode === 'HEIGHT') throw new Error('mock textAutoResize failed');
          if (controls.textResizeIgnore && mode === 'HEIGHT') return;
          this._textAutoResize = mode;
          calls.push(['textAutoResize', this.id, mode]);
          if (controls.textMetrics && mode === 'HEIGHT') this.height = Math.max(1, Math.ceil(this.characters.length * this._fontSize / this.width)) * this._fontSize;
        },
      });
      value.textStyles = [{ start: 0, end: 0, textStyle: { fontName: defaultFont, fontSize: 12, lineHeightByPx: 14 } }];
      value.setRangeLineHeight = function (start, end, lineHeight) {
        checkFonts(this);
        assert.equal(start, 0); assert.equal(end, Array.from(this.characters).length);
        calls.push(['setRangeLineHeight', this.id, start, end, json(lineHeight)]);
        this.textStyles = [{ start, end, textStyle: { ...this.textStyles[0].textStyle, lineHeightByPx: lineHeight.value } }];
      };
      Object.defineProperty(value, 'characters', {
        get() { return this._characters; },
        set(text) { checkFonts(this); this._characters = text; this.name = text; },
      });
      value.setRangeFontSize = function (start, end, size) {
        checkFonts(this);
        assert.equal(start, 0);
        assert.equal(end, Array.from(this.characters).length);
        assert.ok(end > start, 'font size must target a real character range');
        calls.push(['setRangeFontSize', this.id, start, end, size]);
        this._fontSize = size;
      };
      value.setRangeFontWeight = function (start, end, weight) {
        checkFonts(this);
        assert.equal(start, 0); assert.equal(end, Array.from(this.characters).length);
        calls.push(['setRangeFontWeight', this.id, start, end, weight]);
        this.textStyles = [{ start, end, textStyle: { ...this.textStyles[0].textStyle, fontWeight: weight } }];
      };
      value.setRangeLetterSpacing = function (start, end, spacing) {
        checkFonts(this);
        assert.equal(start, 0); assert.equal(end, Array.from(this.characters).length);
        calls.push(['setRangeLetterSpacing', this.id, start, end, json(spacing)]);
        this.textStyles = [{ start, end, textStyle: { ...this.textStyles[0].textStyle, letterSpacing: spacing } }];
      };
      value.setRangeFontName = function (start, end, font) {
        checkFonts(this);
        assert.equal(start, 0); assert.equal(end, Array.from(this.characters).length);
        calls.push(['setRangeFontName', this.id, start, end, json(font)]);
        this.textStyles = [{ start, end, textStyle: { ...this.textStyles[0].textStyle, fontName: font } }];
      };
      for (const unsupported of ['fontName', 'fontSize', 'layoutMode']) {
        Object.defineProperty(value, unsupported, { set() { throw new Error(`unsupported API ${unsupported}`); } });
      }
    }
    nodes.set(id, value);
    return value;
  }

  function checkFonts(value) {
    for (const segment of value.textStyles) {
      assert.ok(loadedFonts.has(fontKey(segment.textStyle.fontName)), 'fonts must load before editing text');
    }
  }

  const page = node('PAGE', 'page-1');
  page.name = 'Current page';
  const otherPage = node('PAGE', 'page-2');
  const events = new Map(), storage = new Map();
  const mg = {
    documentId: 'document-test',
    document: { id: 'document-test', name: 'Test file', currentPage: page },
    variables: { getLayerVariableModes() { return []; } },
    on(event, callback) { events.set(event, callback); },
    clientStorage: { async getAsync(key) { return storage.get(key); }, async setAsync(key, value) { storage.set(key, value); } },
    ui: { postMessage(value) { messages.push(json(value)); } },
    showUI(html, options) { calls.push(['showUI', html, json(options)]); },
    getNodeById(id) { return nodes.get(id) || null; },
    async loadFontAsync(font) {
      calls.push(['loadFontAsync', json(font)]);
      if (controls.fontHook) await controls.fontHook(font);
      if (controls.fontResult !== false) loadedFonts.add(fontKey(font));
      return controls.fontResult;
    },
    commitUndo() {
      calls.push(['commitUndo']);
      snapshot = [...nodes.values()].map((value) => [value, Object.fromEntries(editable.filter((key) => key in value).map((key) => [key, json(value[key])])),
        value.parent, value.children ? [...value.children] : undefined, value.removed]);
    },
    triggerUndo() {
      calls.push(['triggerUndo']);
      const existing = new Set(snapshot.map(([value]) => value));
      for (const value of nodes.values()) if (!existing.has(value)) { value.parent = null; value.removed = true; if (value.children) value.children = []; }
      for (const [value, properties, parent, children, removed] of snapshot) {
        const { textAutoResize, ...rest } = properties;
        Object.assign(value, rest);
        if (textAutoResize !== undefined) value._textAutoResize = textAutoResize;
        value.parent = parent; value.removed = removed;
        if (children) value.children = [...children];
      }
    },
  };
  for (const [method, type] of [['createFrame', 'FRAME'], ['createRectangle', 'RECTANGLE'], ['createEllipse', 'ELLIPSE'], ['createText', 'TEXT']]) {
    mg[method] = () => {
      if (controls.createFailAt && nextId + 1 === controls.createFailAt) throw new Error('mock creation failed');
      const value = node(type);
      mg.document.currentPage.appendChild(value);
      return value;
    };
  }
  vm.runInNewContext(source, { mg, Uint8Array, __html__: '<html>mock UI</html>', setTimeout, clearTimeout }, { filename: 'main.js' });
  const channel = 'a'.repeat(32);
  let requestId = 0, scope, activationId = 'activation-test';
  async function control(action, args = {}) {
    const id = `control-${++requestId}`;
    await mg.ui.onmessage({ kind: 'control', channel, id, action, args });
    return messages.findLast(message => message.id === id);
  }
  async function authorize(options = {}) {
    const result = await control('setScope', { pageId: page.id, kind: 'page', rootId: page.id, readOnly: false, allowScreenshot: true, ...options });
    assert.equal(result.ok, true, result.error); scope = result.value;
    assert.equal((await control('bindActivation', { activationId })).ok, true);
  }
  const ready = (async () => { await control('inspect'); await authorize(); messages.length = 0; })();
  async function send(tool, args, id = `request-${++requestId}`) {
    await ready;
    await mg.ui.onmessage({ kind: 'command', channel, scope, activationId, id, tool, args });
    return messages.findLast(message => message.id === id);
  }
  return { mg, page, otherPage, nodes, messages, calls, controls, node, send, control, authorize, ready, events, channel,
    get scope() { return scope; } };
}

const design = (nodes) => ({ pageId: 'page-1', nodes });
const rect = (extra = {}) => ({ type: 'rect', name: 'Rectangle', ...extra });
const text = (extra = {}) => ({ type: 'text', name: 'Title', text: 'Hello', ...extra });
function rejected(result, pattern) {
  assert.equal(result.kind, 'result');
  assert.equal(result.ok, false);
  assert.equal(typeof result.error, 'string');
  if (pattern) assert.match(result.error, pattern);
  assert.equal('value' in result, false);
}
function rejectedWith(result, code, message) {
  rejected(result);
  assert.equal(result.code, code);
  assert.equal(result.error, message);
}

test('manifest points directly to JavaScript and UI; UI opens at 320x380', async () => {
  const manifest = JSON.parse(await readFile(new URL('../plugin/manifest.json', import.meta.url), 'utf8'));
  assert.equal(manifest.api, '1.0.0');
  assert.equal(manifest.main, './main.js');
  assert.equal(manifest.ui, './ui.html');
  assert.ok(manifest.name);
  const h = harness();
  assert.deepEqual(h.calls[0], ['showUI', '<html>mock UI</html>', { width: 320, height: 380 }]);
});

test('context returns page and selected node summaries without mutation', async () => {
  const h = harness();
  const selected = h.mg.createRectangle();
  selected.name = 'Selected';
  h.page.selection = [selected];
  const result = await h.send('canvas_context', {}, 'context');
  assert.equal(result.ok, true);
  assert.equal(result.id, 'context');
  assert.equal(result.value.pageId, h.page.id);
  assert.equal(result.value.pageName, 'Current page');
  assert.equal(result.value.selection[0].id, selected.id);
  assert.equal(result.value.selection[0].parentId, h.page.id);
  assert.equal(h.calls.some(([name]) => name === 'commitUndo'), false);
});

test('draws nested frame/rect/text with normalized RGBA, local coordinates and font range API', async () => {
  const h = harness();
  const result = await h.send('create_design', design([
    { type: 'frame', name: 'Card', x: 50, y: 70, width: 300, height: 210, fill: '#FFFFFF', radius: 16,
      children: [rect({ x: 12, y: 14, width: 50, height: 30, fill: '#FF8000', radius: 4 }),
        text({ x: 20, y: 30, width: 180, height: 40, fontSize: 24 })] },
  ]));
  assert.equal(result.ok, true, result.error);
  assert.equal(result.value.nodes.length, 3);
  const [frame, rectangle, title] = result.value.nodes.map(({ id }) => h.nodes.get(id));
  assert.deepEqual(result.value.rootIds, [frame.id]);
  assert.equal(frame.parent, h.page);
  assert.equal(frame.flexMode, 'NONE');
  assert.equal(rectangle.parent, frame);
  assert.equal(title.parent, frame);
  assert.deepEqual([frame.x, frame.y, rectangle.x, rectangle.y, title.x, title.y], [50, 70, 12, 14, 20, 30]);
  assert.deepEqual(json(rectangle.fills), [{ type: 'SOLID', color: { r: 1, g: 128 / 255, b: 0, a: 1 } }]);
  assert.equal(rectangle.cornerRadius, 4);
  assert.equal(title.name, 'Title');
  assert.equal(title.characters, 'Hello');
  assert.equal(title._fontSize, 24);
  assert.equal(title.textAutoResize, 'NONE');
  assert.deepEqual([title.width, title.height], [180, 40]);
  assert.equal(h.calls.filter(([name]) => name === 'commitUndo').length, 2);
});

test('creates and updates native ellipses, overall opacity, solid strokes and whole-run line height with readback', async () => {
  const h = harness();
  const created = await h.send('create_design', design([
    { type: 'ellipse', name: 'Oval', width: 80, height: 40, fill: '#112233', stroke: '#AABBCC', strokeWeight: 2, opacity: 0.4 },
    text({ text: 'line height', lineHeight: 28 }),
  ]));
  assert.equal(created.ok, true, created.error);
  const ellipse = h.nodes.get(created.value.nodes[0].id), title = h.nodes.get(created.value.nodes[1].id);
  assert.equal(ellipse.type, 'ELLIPSE'); assert.equal(ellipse.opacity, 0.4); assert.equal(ellipse.strokeWeight, 2);
  assert.equal(ellipse.strokes[0].type, 'SOLID'); assert.deepEqual(json(ellipse.strokes[0].color), { r: 170 / 255, g: 187 / 255, b: 204 / 255, a: 1 });
  assert.equal(title.textStyles[0].textStyle.lineHeightByPx, 28);
  const tree = await h.send('get_node_tree', { pageId: h.page.id, nodeId: h.page.id, depth: 2 });
  const ellipseReadback = tree.value.root.children.find(node => node.id === ellipse.id);
  const textReadback = tree.value.root.children.find(node => node.id === title.id);
  assert.equal(ellipseReadback.type, 'ELLIPSE'); assert.equal(ellipseReadback.opacity, 0.4); assert.equal(ellipseReadback.strokeWeight, 2);
  assert.deepEqual(json(ellipseReadback.strokes), json(ellipse.strokes)); assert.equal(textReadback.lineHeight, 28);
  const update = await h.send('update_node', { pageId: h.page.id, id: ellipse.id, patch: { opacity: 0.75, stroke: '#010203', strokeWeight: 3 } });
  assert.equal(update.ok, true, update.error); assert.equal(ellipse.opacity, 0.75); assert.equal(ellipse.strokeWeight, 3);
  assert.equal((await h.send('update_node', { pageId: h.page.id, id: title.id, patch: { lineHeight: 32 } })).ok, true);
  assert.equal(title.textStyles[0].textStyle.lineHeightByPx, 32);
});

test('missing native ellipse creator is reported explicitly before any layer is created', async () => {
  const h = harness(); h.mg.createEllipse = undefined;
  const result = await h.send('create_design', design([{ type: 'ellipse', name: 'Oval' }]));
  assert.equal(result.code, 'UNSUPPORTED_CAPABILITY'); assert.match(result.error, /mg\.createEllipse/);
  assert.equal(h.page.children.length, 0);
});

test('unbound numeric property edits preserve unrelated variable references', async () => {
  const h = harness(), created = await h.send('create_design', design([rect()]));
  const node = h.nodes.get(created.value.nodes[0].id);
  node.fills = [{ type: 'SOLID', colorStyleId: 'fill-token', color: { r: 1, g: 0, b: 0, a: 1 } }];
  assert.equal((await h.send('update_node', { pageId: h.page.id, id: node.id, patch: { name: 'Fill token stays' } })).ok, true);
  assert.equal(node.fills[0].colorStyleId, 'fill-token');
  node.strokes = [{ type: 'SOLID', colorStyleId: 'stroke-token', color: { r: 0, g: 0, b: 0, a: 1 } }];
  const strokeResult = await h.send('update_node', { pageId: h.page.id, id: node.id, patch: { stroke: '#FFFFFF' } });
  assert.equal(strokeResult.code, 'BOUND_COLOR'); assert.equal(node.strokes[0].colorStyleId, 'stroke-token');
  const update = await h.send('update_node', { pageId: h.page.id, id: node.id, patch: { opacity: 0.5 } });
  assert.equal(update.ok, true, update.error); assert.equal(node.opacity, 0.5);
  assert.equal(node.fills[0].colorStyleId, 'fill-token');
  const unsupportedNode = h.node('RECTANGLE'); h.page.appendChild(unsupportedNode); unsupportedNode.opacity = undefined;
  const unsupported = await h.send('update_node', { pageId: h.page.id, id: unsupportedNode.id, patch: { opacity: 0.25 } });
  assert.equal(unsupported.code, 'UNSUPPORTED_CAPABILITY'); assert.equal(unsupportedNode.opacity, undefined);
});

test('missing whole-run line-height setter returns unsupported without changing text or layout', async () => {
  const h = harness(), created = await h.send('create_design', design([text({ text: 'Before', width: 120, textAutoResize: 'HEIGHT' })]));
  const title = h.nodes.get(created.value.nodes[0].id), before = [title.characters, title.height, title.textStyles[0].textStyle.lineHeightByPx];
  title.setRangeLineHeight = undefined;
  const result = await h.send('update_node', { pageId: h.page.id, id: title.id, patch: { text: 'After', lineHeight: 30 } });
  assert.equal(result.code, 'UNSUPPORTED_CAPABILITY'); assert.deepEqual([title.characters, title.height, title.textStyles[0].textStyle.lineHeightByPx], before);
});

test('updates existing layers, preserves unspecified size and text layer names', async () => {
  const h = harness();
  const created = await h.send('create_design', design([rect(), text()]));
  const [rectangle, title] = created.value.nodes.map(({ id }) => h.nodes.get(id));
  const edit = await h.send('update_node', { pageId: h.page.id, id: rectangle.id,
    patch: { name: 'Edited', x: -5, y: 0, width: 250, fill: '#123456', radius: 0 } }, 42);
  assert.equal(edit.id, 42);
  assert.equal(edit.ok, true, edit.error);
  assert.equal(edit.value.node.name, 'Edited');
  assert.deepEqual([rectangle.width, rectangle.height], [250, 100]);
  assert.equal((await h.send('update_node', { pageId: h.page.id, id: title.id, patch: { text: 'Updated', fontSize: 30 } })).ok, true);
  assert.equal(title.characters, 'Updated');
  assert.equal(title.name, 'Title');
  assert.equal(title._fontSize, 30);
});

test('empty text supports fontSize and keeps a stable layer name', async () => {
  const h = harness();
  const result = await h.send('create_design', design([text({ text: '', fontSize: 18 })]));
  assert.equal(result.ok, true, result.error);
  const title = h.nodes.get(result.value.nodes[0].id);
  assert.equal(title.characters, '');
  assert.equal(title._fontSize, 18);
  assert.equal(title.name, 'Title');
});

test('validates values, unknown fields and type-specific properties before creating anything', async () => {
  const invalid = [
    { type: 'ellipse', name: 'Invalid opacity', opacity: 1.1 },
    { type: 'ellipse', name: 'Invalid stroke', stroke: 'red' },
    { type: 'ellipse', name: 'Invalid stroke width', strokeWeight: -1 },
    rect({ name: '' }), rect({ name: 'x'.repeat(201) }), rect({ x: NaN }), rect({ y: Infinity }),
    rect({ x: 1000001 }), rect({ width: 0 }), rect({ height: -1 }), rect({ width: 100001 }),
    rect({ fill: 'red' }), rect({ fill: '#fff' }), rect({ radius: -1 }), rect({ opacity: 1.5 }),
    rect({ children: [] }), rect({ text: 'invalid' }), rect({ fontSize: 12 }),
    text({ radius: 3 }), text({ text: 'x'.repeat(10001) }), text({ fontSize: 0 }), text({ fontSize: 1001 }),
    { type: '__proto__', name: 'No' }, null,
  ];
  for (const spec of invalid) {
    const h = harness();
    rejected(await h.send('create_design', design([spec])));
    assert.equal(h.page.children.length, 0);
  }
});

test('counts nested nodes toward 100 and limits depth to 8, allowing exact boundaries', async () => {
  const deep = (depth) => depth === 1 ? rect() : { type: 'frame', name: 'Nested', children: [deep(depth - 1)] };
  let h = harness();
  assert.equal((await h.send('create_design', design(Array.from({ length: 100 }, () => rect())))).ok, true);
  h = harness();
  assert.equal((await h.send('create_design', design([deep(8)]))).ok, true);
  for (const nodes of [[], Array.from({ length: 101 }, () => rect()), [deep(9)],
    [{ type: 'frame', name: 'F', children: Array.from({ length: 100 }, () => rect()) }]]) {
    h = harness();
    rejected(await h.send('create_design', design(nodes)));
    assert.equal(h.page.children.length, 0);
  }
});

test('rejects cross-page requests, missing/removed nodes, unsupported types and patches', async () => {
  const h = harness();
  const foreign = h.node('RECTANGLE');
  h.otherPage.appendChild(foreign);
  const local = h.mg.createRectangle();
  const unsupported = h.node('COMPONENT');
  h.page.appendChild(unsupported);
  rejected(await h.send('create_design', { pageId: h.otherPage.id, nodes: [rect()] }), /current page/);
  for (const args of [
    { pageId: h.otherPage.id, id: foreign.id, patch: { name: 'x' } },
    { pageId: h.page.id, id: foreign.id, patch: { name: 'x' } },
    { pageId: h.page.id, id: 'missing', patch: { name: 'x' } },
    { pageId: h.page.id, id: unsupported.id, patch: { name: 'x' } },
    { pageId: h.page.id, id: local.id, patch: { rotation: 90 } },
    { pageId: h.page.id, id: local.id, patch: {} },
    { pageId: h.page.id, id: local.id, patch: { name: 'Must not apply', text: 'invalid' } },
  ]) rejected(await h.send('update_node', args));
  assert.equal(local.name, 'RECTANGLE');
  local.remove();
  const removed = await h.send('update_node', { pageId: h.page.id, id: local.id, patch: { name: 'x' } });
  rejected(removed); assert.equal(removed.code, 'NODE_NOT_FOUND');
});

test('nested unknown layout fields report the exact path and fix without native writes', async () => {
  const h = harness();
  await h.ready;
  const result = await h.send('create_design', design([{ type: 'frame', name: 'Bad', layout: { flexmode: 'VERTICAL' } }]));
  rejected(result);
  assert.equal(result.fieldPath, 'nodes[0].layout.flexmode');
  assert.equal(result.suggestion, 'flexMode');
  assert.match(result.error, /nodes\[0\]\.layout\.flexmode.*flexMode/);
  assert.equal(h.page.children.length, 0);
  assert.equal(h.calls.some(([name]) => ['createFrame', 'createRectangle', 'createText'].includes(name)), false);
});

test('unknown tools and malformed envelopes get error receipts and do not poison the queue', async () => {
  const h = harness();
  await h.ready;
  const messages = [null, {}, { kind: 'other', id: 'a', tool: 'canvas_context', args: {} },
    { kind: 'command', id: {}, tool: 'canvas_context', args: {} },
    { kind: 'command', id: 'a', tool: 'eval', args: { code: 'throw new Error()' } },
    { kind: 'command', id: 'b', tool: 'canvas_context', args: { extra: true } }];
  for (const message of messages) {
    await h.mg.ui.onmessage(message);
    rejected(h.messages.at(-1));
  }
  assert.equal(h.messages.length, messages.length);
  assert.equal((await h.send('canvas_context', {})).ok, true);
});

test('font false/rejection cleans up newly created trees while preserving existing layers', async () => {
  for (const mode of ['false', 'reject']) {
    const h = harness();
    const existing = h.mg.createRectangle();
    existing.name = 'Existing';
    if (mode === 'false') h.controls.fontResult = false;
    else h.controls.fontHook = () => { throw new Error('font service failed'); };
    const result = await h.send('create_design', design([{ type: 'frame', name: 'F', children: [rect(), text()] }]));
    rejected(result, /font/);
    assert.deepEqual(h.page.children, [existing]);
    assert.equal(existing.name, 'Existing');
    assert.equal(h.calls.some(([name]) => name === 'triggerUndo'), false);
  }
});

test('cleans up after creation and property setter failures', async () => {
  for (const mode of ['create', 'resize']) {
    const h = harness();
    if (mode === 'create') h.controls.createFailAt = 2;
    else h.controls.resizeError = true;
    rejected(await h.send('create_design', design([rect({ width: 200 }), text()])), /failed/);
    assert.equal(h.page.children.length, 0);
    assert.ok([...h.nodes.values()].filter((value) => value.type !== 'PAGE').every((value) => value.removed));
  }
});

test('reports cleanup errors instead of claiming rollback succeeded', async () => {
  const h = harness();
  h.controls.fontResult = false;
  h.controls.removeError = true;
  const result = await h.send('create_design', design([text()]));
  uncertain(result, 'ROLLBACK_FAILED'); assert.match(result.hint, /cleanup failed:.*mock remove failed/);
  assert.equal(h.page.children.length, 1);
});

test('update setter failure triggers undo and restores already changed text', async () => {
  const h = harness();
  const result = await h.send('create_design', design([text()]));
  const title = h.nodes.get(result.value.nodes[0].id);
  h.controls.resizeError = true;
  rejected(await h.send('update_node', { pageId: h.page.id, id: title.id, patch: { text: 'Partial', width: 200 } }), /resize failed/);
  assert.equal(title.characters, 'Hello');
  assert.equal(title.name, 'Title');
  assert.equal(title.width, 100);
  assert.equal(h.calls.filter(([name]) => name === 'triggerUndo').length, 1);
});

test('loads every distinct font in mixed text and accepts documented void return', async () => {
  const h = harness();
  const title = h.mg.createText();
  title.textStyles.push({ textStyle: { fontName: { family: 'Second Font', style: 'Bold' } } }, title.textStyles[0]);
  h.controls.fontResult = undefined;
  const result = await h.send('update_node', { pageId: h.page.id, id: title.id, patch: { text: 'Mixed' } });
  assert.equal(result.ok, true, result.error);
  assert.equal(h.calls.filter(([name]) => name === 'loadFontAsync').length, 2);
});

test('page switching during font loading rolls back creation and prevents edits', async () => {
  for (const mode of ['create', 'update']) {
    const h = harness();
    const existing = h.mg.createText();
    h.controls.fontHook = () => { h.mg.document.currentPage = h.otherPage; };
    const result = mode === 'create'
      ? await h.send('create_design', design([text()]))
      : await h.send('update_node', { pageId: h.page.id, id: existing.id, patch: { text: 'No' } });
    rejected(result, /current|page|authorization/i);
    assert.deepEqual(h.page.children, [existing]);
    assert.equal(existing.characters, '');
    assert.equal(h.otherPage.children.length, 0);
  }
});

test('serializes commands through async fonts and emits one receipt per command', async () => {
  const h = harness();
  let release;
  const gate = new Promise((resolve) => { release = resolve; });
  h.controls.fontHook = () => gate;
  const first = h.send('create_design', design([text()]), 'first');
  const second = h.send('canvas_context', {}, 'second');
  await h.ready;
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(h.messages.length, 0);
  release();
  await Promise.all([first, second]);
  assert.deepEqual(h.messages.map(({ id }) => id), ['first', 'second']);
  assert.ok(h.messages.every(({ ok }) => ok));
});

test('rejects auto-layout geometry changes but permits names and paints', async () => {
  const h = harness();
  const frame = h.mg.createFrame();
  frame.flexMode = 'HORIZONTAL';
  const child = h.mg.createRectangle();
  frame.appendChild(child);
  rejected(await h.send('update_node', { pageId: h.page.id, id: child.id, patch: { x: 20 } }), /auto-layout/);
  assert.equal(child.x, -999);
  assert.equal((await h.send('update_node', { pageId: h.page.id, id: child.id,
    patch: { name: 'Renamed', fill: '#000000' } })).ok, true);
  assert.equal(child.name, 'Renamed');
});

test('sizes Unicode text using code points rather than UTF-16 code units', async () => {
  const h = harness();
  const result = await h.send('create_design', design([text({ text: '中文👍👨‍👧', fontSize: 28 })]));
  assert.equal(result.ok, true, result.error);
  const call = h.calls.find(([name]) => name === 'setRangeFontSize');
  assert.equal(call[3], Array.from('中文👍👨‍👧').length);
});

test('rejects non-string node types and missing font styles explicitly', async () => {
  const h = harness();
  rejected(await h.send('create_design', design([{ type: ['rect'], name: 'Invalid' }])), /type must/);
  assert.equal(h.page.children.length, 0);
  const title = h.mg.createText();
  title.textStyles = [];
  rejected(await h.send('update_node', { pageId: h.page.id, id: title.id, patch: { text: 'No' } }), /no font styles/);
  assert.equal(title.characters, '');
});

test('reports undo failure when the host cannot roll back an edit', async () => {
  const h = harness();
  const title = h.mg.createText();
  h.controls.resizeError = true;
  h.mg.triggerUndo = () => { throw new Error('mock undo failed'); };
  const result = await h.send('update_node', { pageId: h.page.id, id: title.id, patch: { text: 'Partial', width: 200 } });
  uncertain(result, 'ROLLBACK_FAILED'); assert.match(result.hint, /mock undo failed/);
});

test('enforces frame boundaries and preserves the selected scope when selection changes', async () => {
  const h = harness(); await h.ready;
  const frame = h.mg.createFrame(), outside = h.mg.createRectangle();
  await h.authorize({ kind: 'frame', rootId: frame.id });
  h.page.selection = [outside];
  const created = await h.send('create_design', design([rect()]));
  assert.equal(created.ok, true, created.error);
  assert.equal(h.nodes.get(created.value.rootIds[0]).parent, frame);
  rejected(await h.send('update_node', { pageId: h.page.id, id: outside.id, patch: { name: 'No' } }), /outside/);
  rejected(await h.send('get_node_tree', { nodeId: outside.id }), /outside/);
});

test('enforces read-only and screenshot permissions in the execution thread', async () => {
  const h = harness(); await h.ready;
  await h.authorize({ readOnly: true, allowScreenshot: false });
  rejected(await h.send('create_design', design([rect()])), /read-only/);
  rejected(await h.send('get_screenshot', {}), /disabled/);
  assert.equal((await h.send('get_node_tree', {})).ok, true);
});

test('tree readback reports bounds and writes need no snapshot token', async () => {
  const h = harness();
  await h.send('create_design', design([rect(), rect(), rect()]));
  const tree = await h.send('get_node_tree', { maxNodes: 2, depth: 2 });
  assert.equal(tree.value.nodesReturned, 2); assert.equal(tree.value.truncated, true);
  const detail = tree.value.root.children[0], node = h.nodes.get(detail.id);
  assert.equal(detail.expectedSnapshot, undefined); assert.equal(detail.snapshotTruncated, undefined);
  node.name = 'Changed manually';
  const update = await h.send('update_node', { pageId: h.page.id, id: node.id, patch: { name: 'Tokenless' } });
  assert.equal(update.ok, true, update.error); assert.equal(update.value.revision, undefined);
  assert.equal(node.name, 'Tokenless');
});

test('searches authorized layers with independent scan/result limits and compact paths', async () => {
  const h = harness(); await h.ready;
  const root = h.mg.createFrame(); root.name = 'Workspace';
  const section = h.node('FRAME'); section.name = 'Actions'; root.appendChild(section);
  const label = h.node('TEXT'); label.name = 'Confirm'; label._characters = 'private copy'; section.appendChild(label);
  const shape = h.node('RECTANGLE'); shape.name = 'Confirm'; section.appendChild(shape);
  const sibling = h.mg.createRectangle(); sibling.name = 'Confirm';
  await h.authorize({ kind: 'frame', rootId: root.id, readOnly: true });

  const exact = await h.send('search_nodes', { query: 'Confirm', match: 'exact', type: 'TEXT' });
  assert.equal(exact.ok, true, JSON.stringify(exact));
  assert.deepEqual(json(exact.value.results), [{ id: label.id, name: 'Confirm', type: 'TEXT', parentPath: [
    { id: root.id, name: 'Workspace', type: 'FRAME' }, { id: section.id, name: 'Actions', type: 'FRAME' },
  ] }]);
  assert.equal(JSON.stringify(exact.value).includes('private copy'), false);
  assert.equal(exact.value.truncated, false);
  const typeOnly = await h.send('search_nodes', { type: 'RECTANGLE' });
  assert.equal(typeOnly.ok, true); assert.deepEqual(json(typeOnly.value.results).map(result => result.id), [shape.id]);
  const emptyQuery = await h.send('search_nodes', { query: '', type: 'RECTANGLE' });
  rejected(emptyQuery, /query/); assert.equal(emptyQuery.code, 'INVALID_ARGUMENT');
  const both = await h.send('search_nodes', { query: 'Confirm', type: 'RECTANGLE' });
  assert.deepEqual(json(both.value.results).map(result => result.id), [shape.id]);

  const boundaryRoot = h.mg.createFrame(); boundaryRoot.name = 'Boundary';
  const boundaryLeaf = h.node('RECTANGLE'); boundaryLeaf.name = 'Leaf'; boundaryRoot.appendChild(boundaryLeaf);
  await h.authorize({ kind: 'frame', rootId: boundaryRoot.id, readOnly: true });
  const complete = await h.send('search_nodes', { maxScan: 2, type: 'RECTANGLE' });
  assert.equal(complete.value.scanned, 2); assert.equal(complete.value.scanTruncated, false);
  await h.authorize({ kind: 'frame', rootId: root.id, readOnly: true });

  const nested = await h.send('search_nodes', { nodeId: section.id, query: 'firm', maxScan: 20, maxResults: 1 });
  assert.equal(nested.value.results.length, 1);
  assert.deepEqual(json(nested.value.results[0].parentPath), [{ id: root.id, name: 'Workspace', type: 'FRAME' }, { id: section.id, name: 'Actions', type: 'FRAME' }]);
  assert.equal(nested.value.resultsTruncated, true);
  assert.equal(nested.value.scanTruncated, false);

  const exactLimit = await h.send('search_nodes', { query: 'absent', maxScan: 4 });
  assert.equal(exactLimit.value.scanned, 4);
  assert.equal(exactLimit.value.scanTruncated, false);
  const partial = await h.send('search_nodes', { query: 'absent', maxScan: 1 });
  assert.deepEqual(json(partial.value.results), []);
  assert.equal(partial.value.scanned, 1);
  assert.equal(partial.value.scanTruncated, true);
  assert.equal(partial.value.truncated, true);

  const outside = await h.send('search_nodes', { nodeId: sibling.id, query: 'Confirm' });
  rejected(outside, /outside/); assert.equal(outside.code, 'OUTSIDE_SCOPE');
});

test('revocation interrupts asynchronous fonts and page events immediately invalidate authorization', async () => {
  const h = harness(); await h.ready;
  h.controls.fontHook = async () => { await h.control('clearScope'); };
  rejected(await h.send('create_design', design([text()])), /Authorization changed/);
  assert.equal(h.page.children.length, 0);
  await h.authorize(); h.mg.document.currentPage = h.otherPage; h.events.get('currentpagechange')();
  rejected(await h.send('canvas_context', {}), /authorization/i);
});

test('PNG export uses public exportAsync and rejects oversized or revoked exports', async () => {
  const h = harness(); await h.ready;
  const node = h.mg.createFrame();
  node.exportAsync = async options => { assert.deepEqual(json(options), { format: 'PNG' }); return new Uint8Array(24); };
  const shot = await h.send('get_screenshot', { nodeId: node.id });
  // The sandbox never materializes the PNG as a byte array or one huge string: it sends base64 chunks the UI joins.
  assert.equal(shot.value.byteLength, 24); assert.equal(shot.value.chunkCount, 1);
  const chunks = h.messages.filter(message => message.kind === 'image_chunk');
  assert.equal(chunks.length, 1); assert.equal(chunks[0].seq, 0); assert.equal(chunks[0].total, 1); assert.equal(chunks[0].data.length, 32);
  const large = new Uint8Array(70000);
  for (let index = 0; index < large.length; index++) large[index] = index & 0xff;
  node.exportAsync = async () => large;
  const big = await h.send('get_screenshot', { nodeId: node.id });
  assert.equal(big.value.byteLength, 70000); assert.equal(big.value.chunkCount, 3);
  const parts = h.messages.filter(message => message.kind === 'image_chunk' && message.total === 3).sort((a, b) => a.seq - b.seq);
  assert.deepEqual(parts.map(part => part.seq), [0, 1, 2]);
  // Every chunk stays small enough for the fixed sandbox heap, and the concatenation is still one valid PNG.
  assert.ok(parts.every(part => part.data.length <= 43692), 'chunks must stay bounded');
  assert.deepEqual(Buffer.from(parts.map(part => part.data).join(''), 'base64'), Buffer.from(large));
  for (const size of [25, 26]) {
    const bytes = new Uint8Array(size);
    for (let index = 0; index < size; index++) bytes[index] = (index * 7 + 3) & 0xff;
    node.exportAsync = async () => bytes;
    const tail = await h.send('get_screenshot', { nodeId: node.id });
    assert.equal(tail.value.byteLength, size);
    // Exact base64, so both padding widths ('=' and '==') are covered by a real encoder comparison.
    assert.equal(h.messages.filter(message => message.kind === 'image_chunk' && message.total === 1).at(-1).data, Buffer.from(bytes).toString('base64'));
  }
  node.width = 10000; node.height = 10000;
  rejected(await h.send('get_screenshot', { nodeId: node.id }), /pixels/);
  node.width = 100; node.height = 100;
  node.exportAsync = async () => { await h.control('clearScope'); return new Uint8Array(24); };
  rejected(await h.send('get_screenshot', { nodeId: node.id }), /Authorization changed/);
});

test('a new UI initializes against a surviving host and immediately invalidates the old authorization', async () => {
  const h = harness(); await h.ready;
  const newChannel = 'b'.repeat(32);
  await h.mg.ui.onmessage({ kind: 'control', action: 'initialize', channel: newChannel, id: 'new-ui-init', args: { protocol: 3 } });
  const init = h.messages.findLast(message => message.id === 'new-ui-init');
  assert.equal(init.ok, true); assert.equal(init.channel, newChannel);
  assert.equal(init.value.protocol, 3);
  assert.equal(init.value.bridgeVersion, bridgeVersion);
  rejected(await h.send('create_design', design([rect()])), /channel/i);
  await h.mg.ui.onmessage({ kind: 'control', action: 'inspect', channel: newChannel, id: 'new-ui-inspect' });
  assert.equal(h.messages.at(-1).value.pageId, h.page.id);
  await h.mg.ui.onmessage({ kind: 'command', tool: 'canvas_context', args: {}, channel: newChannel, activationId: 'activation-test', id: 'new-ui-command' });
  rejected(h.messages.at(-1), /authorization/i);
  assert.equal(h.page.children.length, 0);
});

test('page authorization reports document and other-page reads as scope refusals without losing authorization', async () => {
  const h = harness(); await h.ready;
  const document = h.node('DOCUMENT', 'document-root');
  h.page.parent = document; h.otherPage.parent = document;
  const otherNode = h.node('RECTANGLE'); h.otherPage.appendChild(otherNode);
  for (const node of [document, h.otherPage, otherNode]) {
    const result = await h.send('get_node_tree', { nodeId: node.id });
    rejected(result, /authorized page/); assert.equal(result.code, 'OUTSIDE_SCOPE');
  }
  const missing = await h.send('get_node_tree', { nodeId: 'missing' });
  rejected(missing, /not found/i); assert.equal(missing.code, 'NODE_NOT_FOUND');
  const tree = await h.send('get_node_tree', {});
  assert.equal(tree.ok, true); assert.equal(tree.value.root.id, h.page.id);
  assert.equal(tree.value.root.childrenCount, 0); assert.equal(tree.value.truncated, false);
  assert.equal((await h.send('canvas_context', {})).ok, true);
  assert.equal(h.calls.some(([name]) => name === 'commitUndo'), false);
});

const autoLayout = (extra = {}) => ({ flexMode: 'VERTICAL', itemSpacing: 12,
  paddingTop: 10, paddingRight: 20, paddingBottom: 30, paddingLeft: 40,
  mainAxisAlignItems: 'FLEX_START', crossAxisAlignItems: 'CENTER',
  mainAxisSizingMode: 'AUTO', crossAxisSizingMode: 'FIXED', ...extra });

test('native layout creates nested frames after child text is styled and reads every field back', async () => {
  const h = harness();
  const layout = autoLayout();
  const result = await h.send('create_design', design([{ type: 'frame', name: 'Stack', width: 320, layout,
    children: [text({ fontSize: 24 }), { type: 'frame', name: 'Row', height: 48,
      layout: autoLayout({ flexMode: 'HORIZONTAL', mainAxisSizingMode: 'AUTO', crossAxisSizingMode: 'FIXED' }), children: [rect({ width: 40, height: 32 })] }] }]));
  assert.equal(result.ok, true, result.error);
  const frame = h.nodes.get(result.value.rootIds[0]);
  const tree = (await h.send('get_node_tree', { nodeId: frame.id })).value.root;
  // The read face reports the native wrap defaults too; autoLayout() stays an input patch and omits them.
  assert.deepEqual(tree.layout, { ...layout, flexWrap: 'NO_WRAP', crossAxisSpacing: 0, crossAxisAlignContent: 'AUTO' });
  assert.equal(tree.layoutMode, 'VERTICAL');
  assert.equal(tree.width, 320);
  assert.equal(tree.children[1].layout.flexMode, 'HORIZONTAL');
  const enabled = h.calls.filter(call => call[0] === 'layout' && call[2] === 'flexMode' && call[3] !== 'NONE');
  assert.deepEqual(enabled.map(call => call[1]), [tree.children[1].id, frame.id]);
  assert.ok(h.calls.indexOf(h.calls.find(call => call[0] === 'setRangeFontSize')) < h.calls.indexOf(enabled[0]));
});

test('layout partial updates, direction changes, one-axis sizes and NONE preserve omitted settings', async () => {
  const h = harness();
  const result = await h.send('create_design', design([{ type: 'frame', name: 'Stack', width: 320, layout: autoLayout() }]));
  const id = result.value.rootIds[0], frame = h.nodes.get(id);
  let update = await h.send('update_node', { pageId: h.page.id, id, patch: { layout: { itemSpacing: -4, paddingRight: 0 } } });
  assert.equal(update.ok, true, update.error);
  assert.equal(frame.paddingLeft, 40); assert.equal(frame.mainAxisSizingMode, 'AUTO');
  update = await h.send('update_node', { pageId: h.page.id, id, patch: { width: 400 } });
  assert.equal(update.ok, true, update.error);
  assert.equal(frame.mainAxisSizingMode, 'AUTO'); assert.equal(frame.crossAxisSizingMode, 'FIXED');
  update = await h.send('update_node', { pageId: h.page.id, id, patch: { height: 200 } });
  assert.equal(update.ok, true, update.error); assert.equal(frame.mainAxisSizingMode, 'FIXED');
  update = await h.send('update_node', { pageId: h.page.id, id, patch: { layout: { flexMode: 'HORIZONTAL', mainAxisSizingMode: 'AUTO', crossAxisSizingMode: 'AUTO' } } });
  assert.equal(update.ok, true, update.error);
  update = await h.send('update_node', { pageId: h.page.id, id, patch: { width: 420 } });
  assert.equal(update.ok, true, update.error);
  assert.equal(frame.mainAxisSizingMode, 'FIXED'); assert.equal(frame.crossAxisSizingMode, 'AUTO');
  assert.equal((await h.send('update_node', { pageId: h.page.id, id, patch: { layout: { flexMode: 'NONE' } } })).ok, true);
  assert.equal(frame.flexMode, 'NONE'); assert.equal(frame.itemSpacing, -4);
  rejected(await h.send('update_node', { pageId: h.page.id, id, patch: { layout: { itemSpacing: 3 } } }), /require/);
});

test('layout validates shape, native enums, type, size conflicts and child coordinates before creating', async () => {
  const invalid = [
    { layout: null }, { layout: [] }, { layout: {} }, { layout: { flexMode: 'ROW' } },
    { layout: { layoutMode: 'HORIZONTAL' } }, { layout: { flexMode: 'NONE', itemSpacing: 4 } },
    { layout: { itemSpacing: 4 } }, { layout: autoLayout({ paddingTop: -1 }) },
    { layout: autoLayout({ paddingLeft: Infinity }) }, { layout: autoLayout({ itemSpacing: NaN }) },
    { layout: autoLayout({ mainAxisAlignItems: 'SPACE_BETWEEN' }) },
    { layout: autoLayout({ crossAxisAlignItems: 'STRETCH' }) },
    { layout: autoLayout({ mainAxisSizingMode: 'HUG' }) },
    { height: 100, layout: autoLayout() },
    { width: 100, layout: autoLayout({ flexMode: 'HORIZONTAL' }) },
    { layout: autoLayout(), children: [rect({ x: 1 })] },
  ];
  for (const extra of invalid) {
    const h = harness();
    rejected(await h.send('create_design', design([{ type: 'frame', name: 'Invalid', ...extra }])));
    assert.equal(h.page.children.length, 0);
    assert.equal(h.calls.some(call => call[0] === 'commitUndo'), false);
  }
  for (const spec of [rect({ layout: autoLayout() }), text({ layout: autoLayout() })]) {
    const h = harness(); rejected(await h.send('create_design', design([spec])), /frame/);
  }
});

test('native auto-layout permits child size and text edits and rejects explicit child positions', async () => {
  const h = harness();
  const created = await h.send('create_design', design([{ type: 'frame', name: 'Auto', width: 300, layout: autoLayout(), children: [text()] }]));
  const frame = h.nodes.get(created.value.rootIds[0]), child = frame.children[0];
  const update = await h.send('update_node', { pageId: h.page.id, id: child.id, patch: { width: 100, text: 'Edited', fontSize: 18 } });
  assert.equal(update.ok, true, update.error); assert.equal(child.characters, 'Edited');
  rejected(await h.send('update_node', { pageId: h.page.id, id: child.id, patch: { y: 3 } }), /auto-layout/);
  const append = await h.send('create_design', { pageId: h.page.id, parentId: frame.id, nodes: [rect({ width: 70 })] });
  assert.equal(append.ok, true, append.error);
  rejected(await h.send('create_design', { pageId: h.page.id, parentId: frame.id, nodes: [rect({ x: 1 })] }), /auto-layout/);
});

test('all native layout fields are written back without a snapshot token', async () => {
  const h = harness();
  const created = await h.send('create_design', design([{ type: 'frame', name: 'Auto', width: 300, layout: autoLayout(), children: [rect()] }]));
  const id = created.value.rootIds[0], frame = h.nodes.get(id);
  for (const [key, replacement] of Object.entries({ flexMode: 'HORIZONTAL', itemSpacing: 33, paddingTop: 42, paddingRight: 43,
    paddingBottom: 44, paddingLeft: 45, mainAxisAlignItems: 'CENTER', crossAxisAlignItems: 'FLEX_END',
    mainAxisSizingMode: 'FIXED', crossAxisSizingMode: 'AUTO' })) {
    const result = await h.send('update_node', { pageId: h.page.id, id, patch: { layout: { [key]: replacement } } });
    assert.equal(result.ok, true, `${key}: ${result.error}`);
    assert.equal(frame[key], replacement, `${key} was not written`);
  }
  const child = frame.children[0];
  assert.equal((await h.send('update_node', { pageId: h.page.id, id: child.id, patch: { name: 'Child edit' } })).ok, true);
  assert.equal(child.name, 'Child edit');
});

test('layout setter failure rolls back layout, paint, name, size and native child movement', async () => {
  const h = harness();
  const created = await h.send('create_design', design([{ type: 'frame', name: 'Auto', width: 300, layout: autoLayout(), children: [rect()] }]));
  const id = created.value.rootIds[0], frame = h.nodes.get(id);
  const before = (await h.send('get_node_tree', { nodeId: id })).value;
  h.controls.layoutHook = (node, key) => { if (node === frame && key === 'itemSpacing') { node.children[0].x = 22; node.height = 432; } };
  h.controls.layoutFieldFailure = 'paddingRight';
  rejected(await h.send('update_node', { pageId: h.page.id, id, patch: { name: 'Partial', fill: '#FF0000', width: 400,
    layout: { itemSpacing: 20, paddingRight: 5 } } }), /setter failed/);
  assert.deepEqual((await h.send('get_node_tree', { nodeId: id })).value, before);
  assert.equal(h.calls.filter(call => call[0] === 'triggerUndo').length, 1);
});

test('unsupported or ignored native fields fail honestly and failed creates remove the complete tree', async () => {
  for (const mode of ['missing', 'throw', 'ignore']) {
    const h = harness();
    if (mode === 'missing') h.controls.layoutUnsupported = 'paddingRight';
    if (mode === 'throw') h.controls.layoutFieldFailure = 'paddingRight';
    if (mode === 'ignore') h.controls.layoutIgnore = 'paddingRight';
    const existing = h.mg.createRectangle();
    const result = await h.send('create_design', design([{ type: 'frame', name: 'Auto', width: 300, layout: autoLayout(), children: [text()] }]));
    rejected(result, /paddingRight/);
    if (mode !== 'throw') assert.equal(result.code, 'UNSUPPORTED_CAPABILITY');
    assert.deepEqual(h.page.children, [existing]);
    assert.ok([...h.nodes.values()].filter(node => node.type !== 'PAGE' && node !== existing).every(node => node.removed));
  }
  const h = harness(), frame = h.mg.createFrame();
  delete frame.paddingLeft;
  const result = await h.send('update_node', { pageId: h.page.id, id: frame.id, patch: { name: 'Must not apply', layout: { flexMode: 'VERTICAL', paddingLeft: 10 } } });
  assert.equal(result.code, 'UNSUPPORTED_CAPABILITY'); assert.equal(frame.name, 'FRAME');
  assert.equal(Object.hasOwn(frame, 'paddingLeft'), false);
  const tree = (await h.send('get_node_tree', { nodeId: frame.id })).value.root;
  assert.equal(Object.hasOwn(tree.layout, 'paddingLeft'), false);
});

test('ignored update setter rolls back and ineffective host undo is reported as ROLLBACK_FAILED', async () => {
  for (const noUndo of [false, true]) {
    const h = harness(), frame = h.mg.createFrame();
    h.controls.layoutIgnore = 'itemSpacing';
    if (noUndo) h.mg.triggerUndo = () => {};
    const result = await h.send('update_node', { pageId: h.page.id, id: frame.id,
      patch: { name: 'Partial', layout: { flexMode: 'VERTICAL', itemSpacing: 8 } } });
    if (noUndo) { uncertain(result, 'ROLLBACK_FAILED'); assert.match(result.hint, /did not apply/); }
    else { rejected(result, /did not apply/); assert.equal(result.code, 'UNSUPPORTED_CAPABILITY'); }
    if (!noUndo) { assert.equal(frame.name, 'FRAME'); assert.equal(frame.flexMode, 'NONE'); }
  }
});

test('an ineffective native fill write is reported as a fill failure', async () => {
  const h = harness(), frame = h.mg.createFrame(), stored = [];
  Object.defineProperty(frame, 'fills', { get: () => stored, set: () => {}, configurable: true, enumerable: true });
  const result = await h.send('update_node', { pageId: h.page.id, id: frame.id, patch: { fill: '#3366FF', radius: 12 } });
  assert.equal(result.code, 'UNSUPPORTED_CAPABILITY');
  assert.match(result.error, /did not apply native fill/);
  assert.equal(frame.cornerRadius, 0);
});

test('float32 host readback does not turn a correct write into a failure', async () => {
  const h = harness(), frame = h.mg.createFrame();
  let stored = 1;
  Object.defineProperty(frame, 'opacity', { get: () => stored, set: value => { stored = Math.fround(value); }, configurable: true, enumerable: true });
  const result = await h.send('update_node', { pageId: h.page.id, id: frame.id, patch: { opacity: 0.4 } });
  assert.equal(result.ok, true, result.error);
  assert.equal(stored, Math.fround(0.4));
});

test('legacy absolute designs work when the host has no native layout fields', async () => {
  const h = harness();
  const create = h.mg.createFrame;
  h.mg.createFrame = () => { const node = create(); for (const key of Object.keys(node._layout)) delete node[key]; return node; };
  const created = await h.send('create_design', design([{ type: 'frame', name: 'Legacy', x: 10, y: 20, width: 100, children: [rect({ x: 5, y: 6 })] }]));
  assert.equal(created.ok, true, created.error);
  const frame = h.nodes.get(created.value.rootIds[0]);
  assert.equal(Object.hasOwn(frame, 'flexMode'), false);
  assert.equal((await h.send('update_node', { pageId: h.page.id, id: frame.children[0].id, patch: { x: 7, width: 80 } })).ok, true);
  const tree = (await h.send('get_node_tree', { nodeId: frame.id })).value.root;
  assert.equal(Object.hasOwn(tree, 'layout'), false);
});

test('MCP tool schemas expose callable native layout for creates and partial updates without service access', async () => {
  const { Client } = await import('@modelcontextprotocol/sdk/client/index.js');
  const { InMemoryTransport } = await import('@modelcontextprotocol/sdk/inMemory.js');
  const { createMcpServer } = await import('../server.mjs');
  const server = createMcpServer({ stateFile: 'must-not-read-state.json' });
  const client = new Client({ name: 'layout-schema-test', version: '1' });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  await server.connect(serverTransport); await client.connect(clientTransport);
  try {
    const tools = (await client.listTools()).tools;
    const create = tools.find(tool => tool.name === 'create_design');
    const update = tools.find(tool => tool.name === 'update_node');
    const layout = create.inputSchema.$defs.node.properties.layout;
    assert.deepEqual(layout, update.inputSchema.properties.patch.properties.layout);
    assert.deepEqual(update.inputSchema.required, ['pageId', 'id', 'patch']);
    const batch = tools.find(tool => tool.name === 'update_nodes');
    assert.deepEqual(batch.inputSchema.properties.nodes.items.required, ['id']);
    assert.deepEqual(layout.properties.flexMode.enum, ['NONE', 'HORIZONTAL', 'VERTICAL']);
    assert.deepEqual(Object.keys(layout.properties).sort(), ['crossAxisAlignContent', 'crossAxisAlignItems', 'crossAxisSizingMode', 'crossAxisSpacing', 'flexMode', 'flexWrap', 'itemSpacing', 'mainAxisAlignItems', 'mainAxisSizingMode', 'paddingBottom', 'paddingLeft', 'paddingRight', 'paddingTop']);
    assert.equal(layout.additionalProperties, false);
    assert.match(create.description, /frame.layout=/);
    assert.match(update.description, /flexMode:"NONE"/);
  } finally { await client.close(); await server.close(); }
});

test('font loading detects changed parent layout before updating auto-layout text', async () => {
  const h = harness(), frame = h.mg.createFrame(), title = h.mg.createText();
  frame.flexMode = 'VERTICAL'; frame.appendChild(title);
  h.controls.fontHook = () => { frame.itemSpacing = 37; };
  const result = await h.send('update_node', { pageId: h.page.id, id: title.id, patch: { text: 'Stale' } });
  assert.equal(result.code, 'CONFLICT'); assert.equal(title.characters, '');
  assert.equal(frame.itemSpacing, 37);
  assert.equal(h.calls.some(call => call[0] === 'triggerUndo'), false);
});

test('failed create inside existing auto-layout verifies restored parent and reports native cleanup side effects', async () => {
  for (const leavesSideEffect of [false, true]) {
    const h = harness(), parent = h.mg.createFrame(), existing = h.mg.createRectangle();
    parent.flexMode = 'VERTICAL'; parent.appendChild(existing);
    const before = (await h.send('get_node_tree', { nodeId: parent.id })).value;
    h.controls.layoutHook = (node, key) => {
      if (leavesSideEffect && node !== parent && key === 'itemSpacing') { parent.width = 765; existing.x = 99; }
    };
    h.controls.layoutFieldFailure = 'paddingRight';
    const result = await h.send('create_design', { pageId: h.page.id, parentId: parent.id,
      nodes: [{ type: 'frame', name: 'Fail', width: 300, layout: autoLayout(), children: [rect()] }] });
    assert.deepEqual(parent.children, [existing]);
    if (leavesSideEffect) {
      uncertain(result, 'ROLLBACK_FAILED'); assert.match(result.hint, /parent\/layout state changed/);
    } else { rejected(result, /paddingRight/); assert.deepEqual((await h.send('get_node_tree', { nodeId: parent.id })).value, before); }
  }
});

async function detail(h, node, options = {}) {
  const result = await h.send('get_node_tree', { nodeId: node.id, ...options });
  assert.equal(result.ok, true, result.error);
  return result.value.root;
}
async function structureArgs(h, node, operation, parent, extra = {}) {
  return { pageId: h.page.id, id: node.id, operation, ...(parent ? { parentId: parent.id } : {}), ...extra };
}

test('structure move uses final indexes forward, backward, append, same-position and across parents', async () => {
  const h = harness(), first = h.mg.createRectangle(), second = h.mg.createRectangle(), third = h.mg.createRectangle();
  for (const [index, order] of [[2, [second, third, first]], [0, [first, second, third]], [0, [first, second, third]]]) {
    const result = await h.send('edit_structure', await structureArgs(h, first, 'move', h.page, { index }));
    assert.equal(result.ok, true, result.error); assert.equal(result.value.id, first.id);
    assert.equal(result.value.operation, 'move'); assert.equal(result.value.index, index);
    assert.deepEqual(h.page.children, order);
  }
  const appended = await h.send('edit_structure', await structureArgs(h, first, 'move', h.page));
  assert.equal(appended.value.index, 2); assert.deepEqual(h.page.children, [second, third, first]);
  const destination = h.mg.createFrame(); destination.flexMode = 'VERTICAL';
  const moved = await h.send('edit_structure', await structureArgs(h, first, 'move', destination, { index: 0 }));
  assert.equal(moved.ok, true, moved.error); assert.equal(first.parent, destination);
  assert.equal(moved.value.sourceParentId, h.page.id); assert.equal(moved.value.node.parentId, destination.id);
  assert.equal(h.calls.filter(call => call[0] === 'insertChild').length, 5);
});

test('structure duplicate returns a new subtree id, retains source and supports delete', async () => {
  const h = harness();
  const created = await h.send('create_design', design([{ type: 'frame', name: 'Original', children: [text({ width: 120, textAutoResize: 'HEIGHT' })] }]));
  const original = h.nodes.get(created.value.rootIds[0]), parent = h.mg.createFrame();
  const result = await h.send('edit_structure', await structureArgs(h, original, 'duplicate', parent, { index: 0 }));
  assert.equal(result.ok, true, result.error); assert.notEqual(result.value.id, original.id);
  assert.equal(result.value.sourceId, original.id); assert.equal(result.value.operation, 'duplicate');
  const copy = h.nodes.get(result.value.id);
  assert.equal(copy.parent, parent); assert.equal(original.parent, h.page);
  assert.notEqual(copy.children[0].id, original.children[0].id);
  assert.equal(copy.children[0].characters, 'Hello'); assert.equal(copy.children[0].textAutoResize, 'HEIGHT');
  const deleted = await h.send('edit_structure', await structureArgs(h, copy, 'delete'));
  assert.equal(deleted.ok, true, deleted.error); assert.equal(deleted.value.id, copy.id);
  assert.equal(deleted.value.operation, 'delete'); assert.equal(copy.removed, true);
  assert.equal(copy.children.length, 0); assert.equal(original.removed, false);
  assert.equal('parentId' in deleted.value, false);
});

test('structure validates destinations, operations and final index before mutation', async () => {
  const h = harness(), node = h.mg.createRectangle();
  const valid = await structureArgs(h, node, 'move', h.page);
  const invalid = [
    { ...valid, parentId: undefined }, { ...valid, operation: 'remove' },
    ...[-1, 1, 0.5, NaN, null, '0'].map(index => ({ ...valid, index })),
    ...['parentId', 'index'].map(key => ({ pageId: h.page.id, id: node.id, operation: 'delete', [key]: key === 'index' ? 0 : 'x' })),
    { ...valid, extra: true },
  ];
  for (const args of invalid) rejected(await h.send('edit_structure', args));
  assert.deepEqual(h.page.children, [node]);
  assert.equal(h.calls.some(call => ['commitUndo', 'insertChild', 'clone'].includes(call[0])), false);
});

test('structure refuses local scope escapes, scope roots, other pages, missing targets and cycles', async () => {
  const h = harness(); await h.ready;
  const root = h.mg.createFrame(), child = h.mg.createFrame(), nested = h.mg.createFrame(), outside = h.mg.createRectangle();
  root.appendChild(child); child.appendChild(nested);
  const foreign = h.node('RECTANGLE'); h.otherPage.appendChild(foreign);
  await h.authorize({ kind: 'frame', rootId: root.id });
  const base = await structureArgs(h, child, 'move', root);
  for (const args of [
    { ...base, id: root.id }, { ...base, id: outside.id }, { ...base, parentId: h.page.id },
    { ...base, parentId: outside.id }, { ...base, parentId: foreign.id },
    { ...base, id: foreign.id }, { ...base, pageId: h.otherPage.id }, { ...base, id: 'missing' },
    { ...base, parentId: child.id }, { ...base, parentId: nested.id },
  ]) rejected(await h.send('edit_structure', args));
  assert.equal(child.parent, root); assert.equal(nested.parent, child);
  const allowed = await h.send('edit_structure', await structureArgs(h, nested, 'move', root));
  assert.equal(allowed.ok, true, allowed.error); assert.equal(nested.parent, root);
  assert.equal(outside.parent, h.page);
});

test('structure read-only, forged scope and revoked authorization cannot mutate', async () => {
  const h = harness(), node = h.mg.createRectangle(); await h.ready;
  const args = await structureArgs(h, node, 'delete');
  await h.authorize({ readOnly: true });
  assert.equal((await h.send('edit_structure', args)).code, 'READ_ONLY');
  await h.authorize();
  await h.mg.ui.onmessage({ kind: 'command', channel: h.channel, id: 'forged-structure', tool: 'edit_structure', args,
    activationId: 'activation-test', scope: { documentId: 'document-test', pageId: h.page.id, kind: 'page', rootId: h.page.id, readOnly: true, allowScreenshot: true } });
  assert.equal(h.messages.at(-1).code, 'SCOPE_CHANGED');
  await h.control('clearScope');
  assert.equal((await h.send('edit_structure', args)).code, 'SCOPE_CHANGED');
  assert.equal(node.removed, false);
});

test('structure rejects component subtrees and instance internals while allowing instance deletion', async () => {
  for (const forbidden of ['COMPONENT', 'COMPONENT_SET', 'GROUP']) {
    const h = harness(), source = h.mg.createFrame(), destination = h.mg.createFrame();
    const special = h.node(forbidden); special.children = []; special.parent = source; source.children.push(special);
    const child = h.mg.createFrame(); special.children.push(child); child.parent = special;
    const leaf = h.mg.createRectangle(); child.appendChild(leaf);
    for (const operation of ['move', 'duplicate', 'delete']) {
      rejected(await h.send('edit_structure', await structureArgs(h, source, operation, operation === 'delete' ? null : destination)), /ordinary|components/);
      rejected(await h.send('edit_structure', await structureArgs(h, leaf, operation, operation === 'delete' ? null : destination)), /ordinary|components/);
    }
    const ordinary = h.mg.createRectangle();
    rejected(await h.send('edit_structure', await structureArgs(h, ordinary, 'move', child)), /components/);
    await h.authorize({ kind: 'frame', rootId: child.id });
    rejected(await h.send('edit_structure', await structureArgs(h, leaf, 'delete')), /components/);
    assert.equal(h.calls.some(call => ['clone', 'insertChild', 'commitUndo'].includes(call[0])), false);
  }
  // Host remove() exists for instances, so deletion is allowed; moving, duplicating and rewriting their internals are not.
  {
    const h = harness(), source = h.mg.createFrame(), destination = h.mg.createFrame();
    const special = h.node('INSTANCE'); special.children = []; special.parent = source; source.children.push(special);
    const child = h.mg.createFrame(); special.children.push(child); child.parent = special;
    const leaf = h.mg.createRectangle(); child.appendChild(leaf);
    for (const operation of ['move', 'duplicate']) {
      rejected(await h.send('edit_structure', await structureArgs(h, source, operation, destination)), /ordinary|components/);
      rejected(await h.send('edit_structure', await structureArgs(h, special, operation, destination)), /ordinary|components/);
    }
    await h.authorize({ kind: 'frame', rootId: child.id });
    rejected(await h.send('edit_structure', await structureArgs(h, leaf, 'delete')), /components|instances/);
    await h.authorize();
    const container = await h.send('edit_structure', await structureArgs(h, source, 'delete'));
    assert.equal(container.ok, true, container.error);
    assert.equal(special.removed, true); assert.equal(child.removed, true); assert.equal(leaf.removed, true);
  }
  // Real instances hold vectors and other component-owned types inside; only the instance itself is judged.
  {
    const h = harness(), source = h.mg.createFrame();
    const instance = h.node('INSTANCE'); instance.children = []; instance.parent = source; source.children.push(instance);
    const vector = h.node('PEN'); vector.children = []; vector.parent = instance; instance.children.push(vector);
    const result = await h.send('edit_structure', await structureArgs(h, source, 'delete'));
    assert.equal(result.ok, true, result.error);
    assert.equal(instance.removed, true); assert.equal(vector.removed, true);
  }
});

test('delete_variable requires the exact native name and reports host refusal as a confirmed failure', async () => {
  const h = harness();
  const store = new Map([['v-color', { id: 'v-color', name: 'surface/page', type: 'COLOR', isExternal: false, collectionId: 'c-1' }]]);
  h.mg.variables = {
    getVariableById: id => store.get(id) ?? null,
    deleteVariable(id) { h.calls.push(['deleteVariable', id]); store.delete(id); },
  };
  await h.ready; await h.authorize({ allowResources: true, allowVariableDeletion: true });
  const mismatch = await h.send('delete_variable', { pageId: h.page.id, variableId: 'v-color', name: 'surface' });
  assert.equal(mismatch.code, 'CONFLICT'); assert.equal(store.has('v-color'), true);
  assert.equal(h.calls.some(call => call[0] === 'deleteVariable'), false);
  const ok = await h.send('delete_variable', { pageId: h.page.id, variableId: 'v-color', name: 'surface/page' });
  assert.equal(ok.ok, true, ok.error); assert.equal(ok.value.deleted, true); assert.equal(store.has('v-color'), false);
  store.set('v-keep', { id: 'v-keep', name: 'keep', type: 'NUMBER', isExternal: false, collectionId: 'c-1' });
  h.mg.variables.deleteVariable = id => { h.calls.push(['deleteVariable', id]); throw new Error('Variable is in use'); };
  const refused = await h.send('delete_variable', { pageId: h.page.id, variableId: 'v-keep', name: 'keep' });
  assert.equal(refused.ok, false); assert.match(refused.error, /in use/);
  assert.notEqual(refused.code, 'RESULT_UNCONFIRMED');
  delete h.mg.variables.deleteVariable;
  const unsupported = await h.send('delete_variable', { pageId: h.page.id, variableId: 'v-keep', name: 'keep' });
  assert.equal(unsupported.code, 'UNSUPPORTED_CAPABILITY'); assert.equal(store.has('v-keep'), true);
  // The host settles deletes on a later turn, so a still-resolvable id is queued work, not a refusal: the receipt
  // says pending and the caller re-checks, because blocking on such a call stalls the whole command queue.
  store.set('v-async', { id: 'v-async', name: 'async/delete', type: 'COLOR', isExternal: false, collectionId: 'c-1' });
  h.mg.variables.deleteVariable = id => { h.calls.push(['deleteVariable', id]); return Promise.resolve().then(() => store.delete(id)); };
  const deferred = await h.send('delete_variable', { pageId: h.page.id, variableId: 'v-async', name: 'async/delete' });
  uncertain(deferred, 'UNSUPPORTED_CAPABILITY'); assert.equal(deferred.value, undefined);
  // A no-op native call is still pending, never a completed delete.
  store.set('v-stuck', { id: 'v-stuck', name: 'stuck', type: 'COLOR', isExternal: false, collectionId: 'c-1' });
  h.mg.variables.deleteVariable = () => {};
  const stuck = await h.send('delete_variable', { pageId: h.page.id, variableId: 'v-stuck', name: 'stuck' });
  assert.equal(stuck.ok, true, stuck.error); assert.equal(stuck.value.deletionPending, true);
  assert.equal(store.has('v-stuck'), true);
  for (const broken of [() => { throw Error('index unavailable'); }, () => undefined]) {
    const get = id => store.get(id) ?? null;
    h.mg.variables.getVariableById = get;
    h.mg.variables.deleteVariable = () => { h.mg.variables.getVariableById = broken; };
    uncertain(await h.send('delete_variable', { pageId: h.page.id, variableId: 'v-stuck', name: 'stuck' }));
  }
});

test('deep descendant changes no longer block a structural delete or duplicate', async () => {
  for (const operation of ['delete', 'duplicate']) for (const change of ['text', 'name', 'mode', 'order', 'remove']) {
    const h = harness();
    const created = await h.send('create_design', design([{ type: 'frame', name: 'Outer', children: [{ type: 'frame', name: 'Inner', children: [text(), rect()] }] }]));
    const source = h.nodes.get(created.value.rootIds[0]), inner = source.children[0], title = inner.children[0];
    const target = h.mg.createFrame();
    const args = await structureArgs(h, source, operation, operation === 'delete' ? null : target);
    if (change === 'text') title.characters = 'Manual text';
    if (change === 'name') title.name = 'Manual name';
    if (change === 'mode') title.textAutoResize = 'HEIGHT';
    if (change === 'order') inner.children.reverse();
    if (change === 'remove') inner.children[1].remove();
    const result = await h.send('edit_structure', args);
    assert.equal(result.ok, true, `${operation}/${change}: ${result.error}`);
    if (operation === 'delete') { assert.equal(source.removed, true); assert.equal(target.children.length, 0); }
    else {
      assert.equal(source.removed, false); assert.equal(source.parent, h.page);
      assert.equal(target.children[0].id, result.value.id); assert.notEqual(result.value.id, source.id);
    }
  }
});

test('destination deep changes and source sibling reorder do not block a structural move', async () => {
  const h = harness(), source = h.mg.createRectangle(), sibling = h.mg.createRectangle(), target = h.mg.createFrame();
  const nested = h.mg.createFrame(), leaf = h.mg.createRectangle(); target.appendChild(nested); nested.appendChild(leaf);
  leaf.name = 'Changed deep in destination';
  h.page.children.unshift(sibling);
  const moved = await h.send('edit_structure', await structureArgs(h, source, 'move', target));
  assert.equal(moved.ok, true, moved.error);
  assert.equal(source.parent, target); assert.equal(moved.value.sourceParentId, h.page.id);
  assert.equal(moved.value.parentId, target.id); assert.equal(target.children.at(-1).id, source.id);
});

test('structure failures undo source/destination order, descendant deletion, clones and native layout side effects', async () => {
  for (const mode of ['move', 'duplicate', 'clone', 'delete', 'ignored']) {
    const h = harness(), source = h.mg.createFrame(), child = h.mg.createRectangle(), target = h.mg.createFrame();
    source.appendChild(child); source.flexMode = 'VERTICAL'; target.flexMode = 'HORIZONTAL';
    const before = (await h.send('get_node_tree', { depth: 8 })).value;
    const args = await structureArgs(h, source, mode === 'clone' ? 'duplicate' : mode === 'ignored' ? 'move' : mode, mode === 'delete' ? null : target);
    h.controls.insertHook = () => { target.width = 777; child.x = 73; };
    if (mode === 'clone') h.controls.cloneErrorAfter = true;
    else if (mode === 'delete') h.controls.removeErrorAfter = true;
    else if (mode === 'ignored') h.controls.insertIgnore = true;
    else h.controls.insertError = true;
    rejected(await h.send('edit_structure', args), /failed|did not apply/);
    assert.deepEqual((await h.send('get_node_tree', { depth: 8 })).value, before, mode);
    assert.equal(h.calls.filter(call => call[0] === 'triggerUndo').length, mode === 'ignored' ? 0 : 1);
    assert.ok([...h.nodes.values()].filter(node => ![h.page, h.otherPage, source, child, target].includes(node)).every(node => node.removed));
  }
});

test('ineffective structural undo is ROLLBACK_FAILED and duplicate command ids never reexecute', async () => {
  const h = harness(), node = h.mg.createRectangle(), target = h.mg.createFrame();
  const args = await structureArgs(h, node, 'duplicate', target);
  h.controls.insertError = true; h.mg.triggerUndo = () => {};
  const result = await h.send('edit_structure', args, 'no-replay');
  uncertain(result, 'ROLLBACK_FAILED'); assert.equal(target.children.length, 1);
  const retried = await h.send('edit_structure', args, 'no-replay');
  assert.equal(retried.code, 'DUPLICATE_COMMAND'); assert.equal(target.children.length, 1);
  assert.equal(h.calls.filter(call => call[0] === 'clone').length, 1);
  const clean = harness(), rectangle = clean.mg.createRectangle();
  const deleteArgs = await structureArgs(clean, rectangle, 'delete');
  assert.equal((await clean.send('edit_structure', deleteArgs, 'success-no-replay')).ok, true);
  assert.equal((await clean.send('edit_structure', deleteArgs, 'success-no-replay')).code, 'DUPLICATE_COMMAND');
});

test('queued structure applies after an earlier queued text update and never replays', async () => {
  const h = harness();
  const created = await h.send('create_design', design([{ type: 'frame', name: 'Container', children: [text()] }]));
  const source = h.nodes.get(created.value.rootIds[0]), title = source.children[0];
  const args = await structureArgs(h, source, 'delete');
  let release; const gate = new Promise(resolve => { release = resolve; });
  h.controls.fontHook = () => gate;
  const update = h.send('update_node', { pageId: h.page.id, id: title.id, patch: { text: 'Concurrent edit' } });
  const deletion = h.send('edit_structure', args, 'queued-delete');
  await new Promise(resolve => setImmediate(resolve)); release();
  assert.equal((await update).ok, true);
  const result = await deletion;
  assert.equal(result.ok, true, result.error);
  assert.equal(source.removed, true); assert.equal(title.characters, 'Concurrent edit');
  assert.equal((await h.send('edit_structure', await structureArgs(h, title, 'delete'), 'queued-delete')).code, 'DUPLICATE_COMMAND');
});

test('explicit HEIGHT text creates and updates at fixed width, reads mode back and preserves legacy fixed sizes', async () => {
  const h = harness(); h.controls.textMetrics = true;
  const created = await h.send('create_design', design([text({ text: 'Long title '.repeat(15), width: 120, fontSize: 20, textAutoResize: 'HEIGHT' })]));
  assert.equal(created.ok, true, created.error);
  const title = h.nodes.get(created.value.rootIds[0]);
  assert.equal(title.width, 120); assert.ok(title.height > 100);
  const state = await detail(h, title); assert.equal(state.textAutoResize, 'HEIGHT');
  const result = await h.send('update_node', { pageId: h.page.id, id: title.id,
    patch: { text: 'Another long title '.repeat(20), width: 160, fontSize: 24, textAutoResize: 'HEIGHT' } });
  assert.equal(result.ok, true, result.error); assert.equal(title.width, 160); assert.equal(title.textAutoResize, 'HEIGHT');
  assert.equal((await detail(h, title)).textAutoResize, 'HEIGHT');
  const fixed = await h.send('update_node', { pageId: h.page.id, id: title.id, patch: { width: 200, height: 48 } });
  assert.equal(fixed.ok, true, fixed.error); assert.equal(title.textAutoResize, 'NONE');
  assert.deepEqual([title.width, title.height], [200, 48]);
  const modeOnly = await h.send('update_node', { pageId: h.page.id, id: title.id, patch: { textAutoResize: 'HEIGHT' } });
  assert.equal(modeOnly.ok, true, modeOnly.error); assert.equal(title.width, 200);
  title.textAutoResize = 'NONE';
  assert.equal((await h.send('update_node', { pageId: h.page.id, id: title.id, patch: { text: 'Live tree edit' } })).ok, true);
});

test('text resize validates types and size conflicts and cleans failed create/update host setters', async () => {
  for (const spec of [rect({ textAutoResize: 'HEIGHT' }), text({ width: 120, height: 20, textAutoResize: 'HEIGHT' }),
    text({ textAutoResize: 'HEIGHT' }), text({ textAutoResize: 'AUTO' })]) {
    const h = harness(); rejected(await h.send('create_design', design([spec]))); assert.equal(h.page.children.length, 0);
  }
  for (const mode of ['ignore', 'throw']) {
    const h = harness(), existing = h.mg.createRectangle();
    h.controls[mode === 'ignore' ? 'textResizeIgnore' : 'textResizeError'] = true;
    rejected(await h.send('create_design', design([text({ width: 120, textAutoResize: 'HEIGHT' })])), /textAutoResize/);
    assert.deepEqual(h.page.children, [existing]);
    h.controls.textResizeIgnore = false; h.controls.textResizeError = false;
    const created = await h.send('create_design', design([text({ width: 100, height: 40 })]));
    const title = h.nodes.get(created.value.rootIds[0]), before = await detail(h, title);
    h.controls[mode === 'ignore' ? 'textResizeIgnore' : 'textResizeError'] = true;
    rejected(await h.send('update_node', { pageId: h.page.id, id: title.id, patch: { text: 'Partial', width: 160, textAutoResize: 'HEIGHT' } }), /textAutoResize/);
    assert.deepEqual(await detail(h, title), before);
  }
});

test('MCP exposes conditional structure DSL and rejects malformed structure arguments before service access', async () => {
  const { Client } = await import('@modelcontextprotocol/sdk/client/index.js');
  const { InMemoryTransport } = await import('@modelcontextprotocol/sdk/inMemory.js');
  const { createMcpServer } = await import('../server.mjs');
  const server = createMcpServer({ prepareService: () => { throw new Error('service must not run for invalid args'); } });
  const client = new Client({ name: 'structure-schema-test', version: '1' });
  const [ct, st] = InMemoryTransport.createLinkedPair(); await server.connect(st); await client.connect(ct);
  try {
    const tools = (await client.listTools()).tools, structure = tools.find(tool => tool.name === 'edit_structure');
    assert.deepEqual(structure.inputSchema.required, ['pageId', 'id', 'operation']);
    assert.deepEqual(structure.inputSchema.properties.operation.enum, ['move', 'duplicate', 'delete']);
    assert.equal(structure.inputSchema.oneOf.length, 2); assert.equal(structure.annotations.idempotentHint, false);
    const create = tools.find(tool => tool.name === 'create_design'), update = tools.find(tool => tool.name === 'update_node');
    assert.deepEqual(create.inputSchema.$defs.node.properties.textAutoResize.enum, ['NONE', 'HEIGHT']);
    assert.deepEqual(create.inputSchema.$defs.node.properties.textAutoResize, update.inputSchema.properties.patch.properties.textAutoResize);
    const base = { pageId: 'p', id: 'n' };
    for (const args of [{ ...base, operation: 'move' }, { ...base, operation: 'duplicate' },
      { ...base, operation: 'delete', index: 0 }, { ...base, operation: 'delete', parentId: 'parent' },
      { ...base, operation: 'bad' }, { ...base, operation: 'move', parentId: 'p', index: -1 }, { ...base, operation: 'move', extra: true }]) {
      const result = await client.callTool({ name: 'edit_structure', arguments: args });
      assert.equal(result.isError, true); assert.equal(JSON.parse(result.content[0].text).code, 'INVALID_ARGUMENT');
    }
  } finally { await client.close(); await server.close(); }
});

test('frame-scope structure rollback and root updates never traverse outside siblings', async () => {
  const h = harness(); await h.ready;
  const root = h.mg.createFrame(), source = h.mg.createRectangle(), target = h.mg.createFrame(), outside = h.mg.createRectangle();
  root.appendChild(source); root.appendChild(target);
  Object.defineProperty(outside, 'strokes', { get() { throw new Error('outside sibling must not be inspected'); } });
  await h.authorize({ kind: 'frame', rootId: root.id });
  const before = await detail(h, root);
  const args = await structureArgs(h, source, 'move', target);
  h.controls.insertError = true;
  const failed = await h.send('edit_structure', args);
  rejected(failed, /mock insert failed/); assert.notEqual(failed.code, 'ROLLBACK_FAILED');
  assert.deepEqual(await detail(h, root), before);
  h.controls.resizeError = true;
  const update = await h.send('update_node', { pageId: h.page.id, id: root.id, patch: { name: 'Partial', width: 500 } });
  rejected(update, /mock resize failed/); assert.notEqual(update.code, 'ROLLBACK_FAILED');
  assert.deepEqual(await detail(h, root), before);
  h.controls.fontHook = () => h.control('clearScope');
  const revoked = await h.send('create_design', design([text({ width: 180, textAutoResize: 'HEIGHT' })]));
  assert.equal(revoked.code, 'SCOPE_CHANGED');
  assert.deepEqual(root.children, [source, target]);
});

test('structure guards revocation during a native mutation and verifies cleanup in the original scope', async () => {
  const h = harness(); await h.ready;
  const root = h.mg.createFrame(), source = h.mg.createRectangle(), target = h.mg.createFrame();
  root.appendChild(source); root.appendChild(target);
  await h.authorize({ kind: 'frame', rootId: root.id });
  const before = await detail(h, root), args = await structureArgs(h, source, 'duplicate', target);
  h.controls.insertHook = () => { void h.control('clearScope'); };
  const result = await h.send('edit_structure', args);
  assert.equal(result.code, 'SCOPE_CHANGED', result.error);
  await h.authorize({ kind: 'frame', rootId: root.id });
  assert.deepEqual(await detail(h, root), before); assert.equal(target.children.length, 0);
});

test('structure refuses unsupported host methods and missing text resize capability without partial writes', async () => {
  const h = harness(), source = h.mg.createRectangle(), target = h.mg.createFrame();
  source.clone = undefined;
  assert.equal((await h.send('edit_structure', await structureArgs(h, source, 'duplicate', target))).code, 'UNSUPPORTED_CAPABILITY');
  target.insertChild = undefined;
  assert.equal((await h.send('edit_structure', await structureArgs(h, source, 'move', target))).code, 'UNSUPPORTED_CAPABILITY');
  source.remove = undefined;
  assert.equal((await h.send('edit_structure', await structureArgs(h, source, 'delete'))).code, 'UNSUPPORTED_CAPABILITY');
  assert.equal(h.calls.some(call => call[0] === 'commitUndo'), false);
  const title = h.mg.createText(); title._textAutoResize = undefined;
  const result = await h.send('update_node', { pageId: h.page.id, id: title.id, patch: { text: 'Must not apply', textAutoResize: 'HEIGHT' } });
  assert.equal(result.code, 'UNSUPPORTED_CAPABILITY'); assert.equal(title.characters, '');
});

test('same-parent duplication keeps final index and live bounds/type checks refuse before mutation', async () => {
  const h = harness(), source = h.mg.createFrame(), target = h.mg.createFrame(), nested = h.mg.createRectangle();
  target.appendChild(nested);
  const copied = await h.send('edit_structure', await structureArgs(h, source, 'duplicate', h.page, { index: 0 }));
  assert.equal(copied.ok, true, copied.error); assert.equal(h.page.children[0].id, copied.value.id);
  assert.deepEqual(h.page.children.slice(1), [source, target]);
  nested.remove();
  const outOfBounds = await h.send('edit_structure', await structureArgs(h, source, 'move', target, { index: 1 }));
  assert.equal(outOfBounds.code, 'INVALID_ARGUMENT', outOfBounds.error);
  assert.match(outOfBounds.error, /index must be a final integer position/);
  const args = await structureArgs(h, source, 'delete');
  const component = h.node('COMPONENT'); component.parent = source; source.children.push(component);
  rejected(await h.send('edit_structure', args), /component definitions/);
  assert.equal(source.removed, false); assert.equal(source.parent, h.page);
});

async function resourceHarness(options = {}) {
  const h = harness(); await h.ready;
  await h.authorize({ allowResources: true, ...options });
  const state = h.resources = {
    libraries: [{ id: 'library-1', name: 'UI kit', componentList: [
      { type: 'COMPONENT', ukey: 'button-key', name: 'Button' },
      { type: 'COMPONENT_SET', ukey: 'set-key', name: 'Button variants' },
      { type: 'COMPONENT', ukey: 'icon-key', name: 'Icon' },
    ], style: { colors: [
      { ukey: 'library-color-key', name: 'Brand remote', collectionName: 'Brand kit',
        values: [{ modeName: 'Default', value: [{ type: 'SOLID', color: { r: 0.2, g: 0.4, b: 0.8, a: 1 } }] }] },
      { ukey: 'library-color-bare', name: 'Bare' },
    ], numbers: [
      { ukey: 'library-number-key', name: 'Space remote', values: [{ modeName: 'Regular', value: 12 }, { modeName: 'Compact', value: 6 }] },
      { ukey: 'library-number-inset', name: 'Inset', values: [{ modeName: 'Default', value: 8 }] },
    ], strings: [
      { ukey: 'library-string-key', name: 'Action label', values: [{ modeName: 'Default', value: 'Publish' }] },
      { ukey: 'library-string-title', name: 'Title', values: [{ modeName: 'EN', value: 'Home' }, { modeName: 'FR', value: 'Accueil' }] },
    ], bools: [
      { ukey: 'library-boolean-key', name: 'Show details', values: [{ modeName: 'Default', value: false }] },
      { ukey: 'library-boolean-badge', name: 'Show badge', values: [{ modeName: 'Regular', value: true }, { modeName: 'Compact', value: false }] },
    ] } }],
    variables: [{ id: 'color-1', type: 'COLOR', isExternal: false, name: 'Brand', collectionId: 'collection-1' },
      { id: 'external-color', type: 'COLOR', isExternal: true, name: 'Remote' },
      { id: 'number-1', type: 'FLOAT', isExternal: false, name: 'Spacing' }],
  };
  h.mg.getTeamLibraryAsync = async () => {
    h.calls.push(['getTeamLibraryAsync']); await state.libraryHook?.(); return state.libraries;
  };
  h.mg.importComponentByKeyAsync = async key => {
    h.calls.push(['importComponentByKeyAsync', key]); await state.importHook?.();
    return state.imported ?? { type: 'COMPONENT', createInstance() {
      h.calls.push(['createInstance']); const instance = h.node('INSTANCE');
      h.mg.document.currentPage.appendChild(instance); return instance;
    } };
  };
  const referenceSlot = (node, options) => {
    if (options.textProperty === 'textContent') return [node, 'textContentStyleId'];
    if (options.strokeProperty === 'color') return [node.strokes[options.index], 'colorStyleId'];
    const fill = node.fills[options.index];
    return [Number.isInteger(options.gradientStopIndex) ? fill.gradientStops[options.gradientStopIndex] : fill, 'colorStyleId'];
  };
  h.mg.variables = {
    getVariables(options) { h.calls.push(['getVariables', json(options)]); return state.variables; },
    getVariableById(id) { h.calls.push(['getVariableById', id]); return state.variables.find(variable => variable.id === id) ?? null; },
    getLayerVariableModes() { throw new Error('mock layer modes are unavailable for imported ukeys'); },
    getLayerVariableValue() { throw new Error('mock layer values are unavailable for imported ukeys'); },
    async setVariableReferenceInLayer(options) {
      h.calls.push(['setVariableReferenceInLayer', json(options)]);
      const node = h.nodes.get(options.layerId);
      if (options.dimensionProperty || options.baseProperty === 'visible') {
        const family = options.dimensionProperty ? 'numbers' : 'bools';
        const token = state.libraries.flatMap(library => library.style?.[family] ?? []).find(entry => entry.ukey === options.id);
        if (!token) throw new Error('mock team token not found');
        node[options.dimensionProperty ?? 'isVisible'] = token.values[state.teamModeIndex ?? 0].value;
      } else if (!state.ignoreReference) {
        const [slot, key] = referenceSlot(node, options);
        // The native setter accepts a ukey but writes the imported file reference, not the key.
        const local = state.variables.some(variable => variable.id === options.id);
        const imported = options.textProperty === 'textContent' ? 'imported-string-1' : 'imported-color-1';
        slot[key] = state.wrongReference ?? (local ? options.id : imported);
      }
      await state.bindHook?.();
    },
    async unlinkVariableReferenceInLayer(options) {
      h.calls.push(['unlinkVariableReferenceInLayer', json(options)]);
      if (state.ignoreUnlink) return;
      const [slot, key] = referenceSlot(h.nodes.get(options.layerId), options);
      delete slot[key];
    },
  };
  return h;
}
const resourceCalls = h => h.calls.filter(call => ['getTeamLibraryAsync', 'importComponentByKeyAsync', 'getVariables', 'getVariableById', 'setVariableReferenceInLayer', 'createInstance'].includes(call[0]));
const variableCalls = (h, method) => h.calls.filter(call => call[0] === method).map(([, options]) => options);
async function instanceArgs(h, parent = h.page, extra = {}) {
  return { pageId: h.page.id, parentId: parent.id, componentUkey: 'button-key', ...extra };
}
async function colorTarget(h) {
  const target = h.mg.createRectangle();
  target.fills = [{ type: 'SOLID', color: { r: 1, g: 0, b: 0, a: 1 } }, { type: 'SOLID', color: { r: 0, g: 0, b: 1, a: 1 } }];
  return target;
}
async function colorArgs(h, target, extra = {}) {
  return { pageId: h.page.id, id: target.id, variableId: 'color-1', index: 1, ...extra };
}
function uncertain(result, causeCode) {
  rejected(result, /unconfirmed.*never replay/i);
  assert.equal(result.code, 'RESULT_UNCONFIRMED'); assert.equal(result.resultConfirmed, false); assert.equal(result.safeToRetry, false);
  // Every unconfirmed receipt must carry a diagnostic; an error object field that never leaves the plugin is useless.
  assert.equal(typeof result.hint, 'string');
  if (causeCode) assert.equal(result.causeCode, causeCode);
}

test('S4 resource permission defaults false, accepts legacy scopes and refuses forged permission envelopes', async () => {
  const h = harness(); await h.ready;
  const scope = (await h.send('canvas_context', {})).value.scope;
  assert.equal(scope.allowResources, false);
  for (const [tool, args] of [['list_resources', { kind: 'component' }], ['create_component_instance', {}], ['bind_color_variable', {}]]) {
    assert.equal((await h.send(tool, args)).code, 'RESOURCES_DISABLED');
  }
  const raw = async (scope, id, tool = 'canvas_context', args = {}) => {
    await h.mg.ui.onmessage({ kind: 'command', channel: h.channel, scope, activationId: 'activation-test', id, tool, args });
    return h.messages.at(-1);
  };
  const { allowResources, ...legacy } = scope;
  assert.equal((await raw(legacy, 'legacy-context')).ok, true);
  assert.equal((await raw(legacy, 'legacy-resources', 'list_resources', { kind: 'color' })).code, 'RESOURCES_DISABLED');
  assert.equal((await raw({ ...scope, allowResources: true }, 'forged-resource')).code, 'SCOPE_CHANGED');
  assert.equal((await raw({ ...scope, allowResources: null }, 'null-resource')).code, 'SCOPE_CHANGED');
  const bad = await h.control('setScope', { ...scope, allowResources: 'true' });
  assert.equal(bad.ok, false); assert.match(bad.error, /boolean/);
  await h.authorize({ allowResources: true });
  assert.equal((await raw(legacy, 'downgraded-resource')).code, 'SCOPE_CHANGED');
  assert.equal(resourceCalls(h).length, 0);
});

test('S4 lists only concrete subscribed components with bounded name search, pagination and compact output', async () => {
  const h = await resourceHarness({ readOnly: true });
  h.resources.libraries.push({ id: 'library-2', name: 'Extra', componentList: [
    { type: 'COMPONENT', ukey: 'button-key', name: 'Duplicate' }, { type: 'COMPONENT', ukey: 'button-2', name: 'BUTTON large' },
    { type: 'COMPONENT', ukey: '', name: 'Bad key' },
  ] });
  Object.defineProperty(h.page, 'children', { get() { throw new Error('resource listing must not enumerate canvas layers'); } });
  const result = await h.send('list_resources', { kind: 'component', query: 'bUtToN', limit: 1 });
  assert.equal(result.ok, true, result.error);
  assert.deepEqual(result.value, { kind: 'component', resources: [{ componentUkey: 'button-key', name: 'Button', libraryId: 'library-1', libraryName: 'UI kit', componentSetName: null }], offset: 0, limit: 1, hasMore: true, nextOffset: 1 });
  const next = (await h.send('list_resources', { kind: 'component', query: 'button', offset: 1, limit: 1 })).value;
  assert.deepEqual(next.resources.map(resource => resource.componentUkey), ['button-2']); assert.equal(next.hasMore, false);
  assert.equal((await h.send('list_resources', { kind: 'component', offset: 10000 })).value.resources.length, 0);
  // The set name is what identifies a control; the stored name is only the variant string.
  h.resources.libraries[0].componentList.push(
    { type: 'COMPONENT_SET', ukey: 'segmented-set', name: 'Segmented' },
    { type: 'COMPONENT', ukey: 'seg-item', name: 'Selected=True,Item text', componentSetUkey: 'segmented-set',
      properties: [{ type: 'VARIANT', name: 'Selected', variantOptions: ['True', 'False'] }] });
  const bySet = (await h.send('list_resources', { kind: 'component', query: 'segmented' })).value;
  assert.deepEqual(bySet.resources.map(resource => resource.componentSetName), ['Segmented']);
  assert.equal(h.calls.some(call => ['commitUndo', 'importComponentByKeyAsync'].includes(call[0])), false);
});

test('S4 exact component details use only structured raw variant evidence in the matching catalog family', async () => {
  const h = await resourceHarness({ readOnly: true });
  const [button, set] = h.resources.libraries[0].componentList;
  button.componentSetUkey = set.ukey;
  const size = { type: 'VARIANT', name: 'Size', alias: 'Dimension', variantOptions: ['Default', 'Wide'], variantOptionsAlias: ['Normal', 'Large'] };
  set.properties = [size, { type: 'TEXT', name: 'Text' }];
  const decoy = { ...set, properties: [{ ...size, variantOptions: ['Unrelated'] }] };
  h.resources.libraries.push({ id: 'other', componentList: [decoy] });
  h.resources.libraries[0].componentList.push({ ...decoy, ukey: 'other-set' });
  const args = { kind: 'component', componentUkey: button.ukey };
  const read = async () => (await h.send('list_resources', args)).value;
  const expected = { property: 'Size', options: ['Default', 'Wide'], sourceUkey: set.ukey };
  assert.deepEqual(await read(), { kind: 'component', componentUkey: button.ukey, name: 'Button', libraryId: 'library-1', libraryName: 'UI kit', componentSetName: 'Button variants', componentSetUkey: set.ukey, variants: [expected] });
  delete set.properties;
  assert.equal((await read()).variants, null);
  button.properties = [size];
  assert.deepEqual((await read()).variants, [{ ...expected, sourceUkey: button.ukey }]);
  set.properties = decoy.properties;
  assert.deepEqual((await read()).variants, [{ property: 'Size', options: null, sourceUkey: null }]);
  delete button.componentSetUkey;
  assert.equal((await read()).variants, null);
  h.resources.libraries[1].componentList.push({ ...button });
  assert.equal((await h.send('list_resources', args)).code, 'UNSUPPORTED_CAPABILITY');
  assert.equal((await h.send('list_resources', { ...args, componentUkey: set.ukey })).code, 'RESOURCE_NOT_FOUND');
  assert.ok(resourceCalls(h).every(call => call[0] === 'getTeamLibraryAsync'));
});

test('S4 exact component details reject mixed modes, disabled resources and oversized metadata', async () => {
  const h = await resourceHarness(), args = { kind: 'component', componentUkey: 'button-key' };
  for (const patch of [{ query: 'Button' }, { offset: 0 }, { limit: 1 }, { kind: 'color' }, { componentUkey: '' }]) {
    assert.equal((await h.send('list_resources', { ...args, ...patch })).code, 'INVALID_ARGUMENT');
  }
  await h.authorize({ allowResources: false });
  assert.equal((await h.send('list_resources', args)).code, 'RESOURCES_DISABLED');
  assert.equal(resourceCalls(h).length, 0);
  await h.authorize({ allowResources: true, readOnly: true });
  const [button, set] = h.resources.libraries[0].componentList;
  button.componentSetUkey = set.ukey;
  set.properties = [{ type: 'VARIANT', name: 'Size', variantOptions: Array(257).fill('Default') }];
  assert.equal((await h.send('list_resources', args)).code, 'LIMIT_EXCEEDED');
});

test('S4 lists only exact local nonexternal COLOR variable IDs and calls the typed local API', async () => {
  const h = await resourceHarness();
  h.resources.variables.push(h.resources.variables[0], { id: 'unknown-origin', type: 'COLOR', name: 'Unknown' });
  const result = await h.send('list_resources', { kind: 'color' });
  assert.equal(result.ok, true, result.error);
  assert.deepEqual(result.value, { kind: 'color', resources: [{ variableId: 'color-1', name: 'Brand', collectionId: 'collection-1' }], offset: 0, limit: 25, hasMore: false });
  assert.deepEqual(h.calls.find(call => call[0] === 'getVariables'), ['getVariables', { type: 'COLOR' }]);
  assert.equal((await h.send('list_resources', { kind: 'color', query: 'missing' })).value.resources.length, 0);
});

test('S4 rejects unbounded or malformed listing inputs and oversized native collections', async () => {
  const h = await resourceHarness();
  for (const args of [{}, { kind: 'all' }, { kind: 'component', extra: true },
    ...[null, -1, 10001, 0.5, '1'].map(offset => ({ kind: 'component', offset })),
    ...[null, 0, 101, 0.5, '1'].map(limit => ({ kind: 'component', limit })),
    ...['', 'x'.repeat(201), null].map(query => ({ kind: 'color', query }))]) {
    assert.equal((await h.send('list_resources', args)).code, 'INVALID_ARGUMENT');
  }
  assert.equal(resourceCalls(h).length, 0);
  h.resources.variables = Array.from({ length: 10001 }, () => ({ type: 'COLOR', isExternal: false, id: 'one' }));
  assert.equal((await h.send('list_resources', { kind: 'color' })).code, 'LIMIT_EXCEEDED');
  h.resources.libraries = [{ componentList: Array.from({ length: 6000 }, () => ({ type: 'COMPONENT_SET' })) },
    { componentList: Array.from({ length: 4001 }, () => ({ type: 'COMPONENT_SET' })) }];
  assert.equal((await h.send('list_resources', { kind: 'component' })).code, 'LIMIT_EXCEEDED');
});

test('S4 resource capability failures report errors without fallback enumeration or mutations', async () => {
  const h = await resourceHarness();
  h.mg.getTeamLibraryAsync = undefined;
  assert.equal((await h.send('list_resources', { kind: 'component' })).code, 'UNSUPPORTED_CAPABILITY');
  h.mg.getTeamLibraryAsync = async () => ({ libraries: [] });
  assert.equal((await h.send('list_resources', { kind: 'component' })).code, 'UNSUPPORTED_CAPABILITY');
  h.mg.getTeamLibraryAsync = async () => [null];
  assert.equal((await h.send('list_resources', { kind: 'component' })).code, 'UNSUPPORTED_CAPABILITY');
  h.mg.variables.getVariables = undefined;
  assert.equal((await h.send('list_resources', { kind: 'color' })).code, 'UNSUPPORTED_CAPABILITY');
  const target = await colorTarget(h);
  h.mg.variables.setVariableReferenceInLayer = undefined;
  assert.equal((await h.send('bind_color_variable', await colorArgs(h, target))).code, 'UNSUPPORTED_CAPABILITY');
  h.mg.importComponentByKeyAsync = undefined;
  assert.equal((await h.send('create_component_instance', await instanceArgs(h))).code, 'UNSUPPORTED_CAPABILITY');
  assert.equal(h.calls.some(call => call[0] === 'commitUndo'), false);
});

test('S4 creates a native instance under the authorized frame with readback and command deduplication', async () => {
  const h = await resourceHarness(), root = h.mg.createFrame();
  await h.authorize({ kind: 'frame', rootId: root.id, allowResources: true });
  const args = await instanceArgs(h, root);
  const result = await h.send('create_component_instance', args, 'native-instance');
  assert.equal(result.ok, true, result.error);
  const instance = h.nodes.get(result.value.id);
  assert.equal(instance.type, 'INSTANCE'); assert.equal(instance.parent, root);
  assert.deepEqual(root.children, [instance]); assert.deepEqual(h.page.children, [root]);
  assert.equal(result.value.node.id, instance.id); assert.equal(result.value.node.parentId, root.id);
  assert.equal(result.value.componentUkey, 'button-key');
  assert.equal(result.value.expectedParentSnapshot, undefined); assert.equal(result.value.revision, undefined);
  assert.equal(result.value.node.expectedSnapshot, undefined);
  assert.equal((await h.send('create_component_instance', args, 'native-instance')).code, 'DUPLICATE_COMMAND');
  assert.equal(h.calls.filter(call => call[0] === 'createInstance').length, 1);
  assert.equal(h.calls.some(call => call[0] === 'triggerUndo'), false);
});

test('S4 uses only the documented factory on a subscribed remote component', async () => {
  const h = await resourceHarness(), parent = h.mg.createFrame();
  const component = await h.mg.importComponentByKeyAsync('button-key');
  for (const field of ['type', 'removed']) Object.defineProperty(component, field, { get() { throw Error('remote metadata unavailable'); } });
  h.resources.imported = component;
  const result = await h.send('create_component_instance', await instanceArgs(h, parent));
  assert.equal(result.ok, true, result.error);
  assert.equal(result.value.node.type, 'INSTANCE'); assert.equal(result.value.parentId, parent.id);
  assert.equal(h.calls.filter(call => call[0] === 'createInstance').length, 1);
});

test('S4 empty imports and missing factories stay unconfirmed without attempting instance creation', async () => {
  for (const handle of [null, {}]) {
    const h = await resourceHarness(); h.mg.importComponentByKeyAsync = async () => handle;
    const args = await instanceArgs(h), result = await h.send('create_component_instance', args, 'missing-factory');
    uncertain(result); assert.match(result.error, /inspect the canvas.*never replay/);
    assert.equal(h.calls.filter(call => call[0] === 'createInstance').length, 0);
    assert.equal(h.page.children.length, 0);
    assert.equal((await h.send('create_component_instance', args, 'missing-factory')).code, 'DUPLICATE_COMMAND');
  }
});

test('S4 instance creation validates exact subscribed keys before import', async () => {
  const h = await resourceHarness(), parent = h.mg.createFrame();
  const base = await instanceArgs(h, parent);
  for (const args of [{ ...base, componentUkey: 'set-key' }, { ...base, componentUkey: 'Button' }, { ...base, componentUkey: ' button-key' },
    { ...base, parentId: undefined }, { ...base, extra: true }]) rejected(await h.send('create_component_instance', args));
  assert.equal(h.calls.some(call => call[0] === 'importComponentByKeyAsync'), false); assert.equal(parent.children.length, 0);
  parent.name = 'Manually changed before the command';
  const created = await h.send('create_component_instance', base);
  assert.equal(created.ok, true, created.error); assert.equal(parent.children.at(-1).id, created.value.id);
});

test('S4 resource writes require write permission and refuse out-of-scope destinations and component/instance ancestors', async () => {
  const h = await resourceHarness({ readOnly: true }), target = await colorTarget(h);
  assert.equal((await h.send('create_component_instance', await instanceArgs(h))).code, 'READ_ONLY');
  assert.equal((await h.send('bind_color_variable', await colorArgs(h, target))).code, 'READ_ONLY');
  for (const type of ['COMPONENT', 'COMPONENT_SET', 'INSTANCE', 'GROUP']) {
    const local = await resourceHarness(), special = local.node(type), frame = local.mg.createFrame(), leaf = await colorTarget(local);
    local.page.appendChild(special); special.children = [frame]; frame.parent = special; frame.appendChild(leaf);
    local.page.children = local.page.children.filter(node => node !== frame);
    await local.authorize({ kind: 'frame', rootId: frame.id, allowResources: true });
    rejected(await local.send('create_component_instance', await instanceArgs(local, frame)), /components|instances|nonordinary/);
    rejected(await local.send('bind_color_variable', await colorArgs(local, leaf)), /components|instances|nonordinary/);
    assert.equal(resourceCalls(local).length, 0);
  }
  await h.authorize({ kind: 'frame', rootId: h.mg.createFrame().id, allowResources: true });
  assert.equal((await h.send('create_component_instance', { pageId: h.page.id, parentId: h.page.id, componentUkey: 'button-key' })).code, 'OUTSIDE_SCOPE');
  assert.equal((await h.send('bind_color_variable', { pageId: h.page.id, id: target.id, variableId: 'color-1', index: 0 })).code, 'OUTSIDE_SCOPE');
});

test('S4 library awaits the parent recheck, revocation and page changes before dispatching import', async () => {
  for (const mode of ['conflict', 'page', 'revoke', 'replace']) {
    const h = await resourceHarness(), parent = h.mg.createFrame(), args = await instanceArgs(h, parent);
    h.resources.libraryHook = async () => {
      if (mode === 'conflict') parent.name = 'Manual edit';
      if (mode === 'page') { h.mg.document.currentPage = h.otherPage; h.events.get('currentpagechange')(); }
      if (mode === 'revoke') await h.control('clearScope');
      if (mode === 'replace') await h.authorize({ allowResources: true });
    };
    assert.equal((await h.send('create_component_instance', args)).code, mode === 'conflict' ? 'CONFLICT' : 'SCOPE_CHANGED');
    assert.equal(h.calls.some(call => call[0] === 'importComponentByKeyAsync'), false);
    assert.equal((await h.send('list_resources', { kind: 'component' })).ok, mode === 'conflict');
  }
});

test('S4 import awaits recheck of current authorization without global undo or false success', async () => {
  for (const mode of ['conflict', 'page', 'revoke', 'reject', 'unsupported']) {
    const h = await resourceHarness(), parent = h.mg.createFrame(), args = await instanceArgs(h, parent);
    h.resources.importHook = async () => {
      if (mode === 'conflict' || mode === 'reject') parent.name = 'Independent edit preserved';
      if (mode === 'page') { h.mg.document.currentPage = h.otherPage; h.events.get('currentpagechange')(); }
      if (mode === 'revoke') await h.control('clearScope');
      if (mode === 'reject') throw new Error('native import failed after host side effects');
    };
    if (mode === 'unsupported') h.resources.imported = { type: 'COMPONENT_SET' };
    const result = await h.send('create_component_instance', args, 'uncertain-import');
    uncertain(result, mode === 'conflict' ? 'CONFLICT' : ['page', 'revoke'].includes(mode) ? 'SCOPE_CHANGED' : undefined);
    assert.equal(parent.children.length, 0); assert.equal(h.otherPage.children.length, 0);
    if (mode === 'conflict' || mode === 'reject') assert.equal(parent.name, 'Independent edit preserved');
    assert.equal((await h.send('create_component_instance', args, 'uncertain-import')).code, 'DUPLICATE_COMMAND');
    assert.equal(h.calls.some(call => ['triggerUndo', 'createInstance'].includes(call[0])), false);
  }
});

test('S4 failed or ignored native append removes only the new instance and never replays', async () => {
  for (const mode of ['throw', 'ignore', 'after-append', 'readback']) {
    const h = await resourceHarness(), parent = h.mg.createFrame(), existing = h.node('INSTANCE');
    h.page.appendChild(existing);
    const args = await instanceArgs(h, parent), append = parent.appendChild;
    parent.appendChild = instance => {
      if (mode === 'throw') throw new Error('native append failed');
      if (mode === 'ignore') return;
      append.call(parent, instance);
      if (mode === 'after-append') throw new Error('native append failed after mutation');
      Object.defineProperty(instance, 'strokes', { get() { throw new Error('native readback failed'); } });
    };
    const result = await h.send('create_component_instance', args, 'append-failure');
    uncertain(result);
    assert.match(result.error, /inspect the canvas.*never replay/);
    assert.deepEqual(h.page.children, [parent, existing]); assert.deepEqual(parent.children, []);
    assert.equal(existing.removed, false);
    assert.ok([...h.nodes.values()].filter(node => node.type === 'INSTANCE' && node !== existing).every(node => node.removed));
    assert.equal((await h.send('create_component_instance', args, 'append-failure')).code, 'DUPLICATE_COMMAND');
    assert.equal(h.calls.filter(call => call[0] === 'createInstance').length, 1);
    assert.equal(h.calls.some(call => call[0] === 'triggerUndo'), false);
  }
});

test('S4 instance cleanup failures stay unconfirmed with diagnostics and preserve other objects', async () => {
  for (const mode of ['throw', 'ignore', 'missing']) {
    const h = await resourceHarness(), parent = h.mg.createFrame(), existing = h.mg.createRectangle();
    const args = await instanceArgs(h, parent);
    h.resources.imported = { type: 'COMPONENT', createInstance() {
      h.calls.push(['createInstance']); const instance = h.node('INSTANCE'); h.page.appendChild(instance);
      instance.remove = mode === 'missing' ? undefined : mode === 'ignore' ? () => {} : () => { throw new Error('native remove failed'); };
      return instance;
    } };
    parent.appendChild = () => { throw new Error('native append failed'); };
    const result = await h.send('create_component_instance', args);
    uncertain(result); assert.match(result.error, /inspect the canvas.*never replay/);
    assert.equal(existing.removed, false); assert.equal(parent.removed, false);
    assert.equal(h.page.children.filter(node => node.type === 'INSTANCE').length, 1);
    assert.equal(h.calls.some(call => call[0] === 'triggerUndo'), false);
  }
});

test('S4 creation without a confirmed new instance never removes an existing object or scans for allocations', async () => {
  for (const mode of ['wrong-type', 'throw-after-create']) {
    const h = await resourceHarness(), parent = h.mg.createFrame(), existing = h.mg.createRectangle();
    const args = await instanceArgs(h, parent);
    h.resources.imported = { type: 'COMPONENT', createInstance() {
      if (mode === 'wrong-type') return existing;
      const orphan = h.node('INSTANCE'); h.page.appendChild(orphan);
      throw new Error('native create failed after allocation');
    } };
    const result = await h.send('create_component_instance', args);
    uncertain(result); assert.match(result.error, /inspect the canvas.*never replay/);
    assert.equal(existing.removed, false); assert.equal(existing.parent, h.page);
    assert.equal(h.page.children.filter(node => node.type === 'INSTANCE').length, mode === 'wrong-type' ? 0 : 1);
    assert.equal(h.calls.some(call => call[0] === 'triggerUndo'), false);
  }
});

test('S4 color binding calls native fillColor, returns verified reference and protects bindings from ordinary fill patches', async () => {
  const h = await resourceHarness(), target = await colorTarget(h), first = json(target.fills[0]);
  target.fills[1].id = 'paint-before';
  h.resources.bindHook = () => { target.fills[1].id = 'paint-after'; };
  const args = await colorArgs(h, target), result = await h.send('bind_color_variable', args, 'native-color');
  assert.equal(result.ok, true, result.error);
  assert.deepEqual(h.calls.find(call => call[0] === 'setVariableReferenceInLayer'), ['setVariableReferenceInLayer', { id: 'color-1', layerId: target.id, baseProperty: 'fillColor', index: 1 }]);
  assert.equal(result.value.node.fills[1].colorStyleId, 'color-1'); assert.deepEqual(target.fills[0], first);
  assert.equal(result.value.node.fills[1].id, 'paint-after');
  assert.equal(result.value.node.expectedSnapshot, undefined); assert.equal(result.value.revision, undefined);
  const before = json(target.fills);
  assert.equal((await h.send('update_node', { pageId: h.page.id, id: target.id, patch: { name: 'Must not apply', fill: '#FFFFFF' } })).code, 'BOUND_COLOR');
  assert.equal(target.name, 'RECTANGLE'); assert.deepEqual(target.fills, before);
  assert.equal((await h.send('update_node', { pageId: h.page.id, id: target.id, patch: { name: 'Still editable' } })).ok, true);
  assert.equal(target.fills[1].colorStyleId, 'color-1');
  assert.equal((await h.send('bind_color_variable', args, 'native-color')).code, 'DUPLICATE_COMMAND');
  assert.equal(h.calls.filter(call => call[0] === 'setVariableReferenceInLayer').length, 1);
});

test('S4 binding rejects external keys, non-COLOR variables, wrong identity and invalid indexes before mutation', async () => {
  const h = await resourceHarness(), target = await colorTarget(h), base = await colorArgs(h, target);
  for (const args of [
    ...['missing-key', 'external-color', 'number-1', 'Brand'].map(variableId => ({ ...base, variableId })),
    ...[undefined, null, -1, 2, 1.5, NaN, '1'].map(index => ({ ...base, index })),
    { ...base, extra: true },
  ]) rejected(await h.send('bind_color_variable', args));
  const lookup = h.mg.variables.getVariableById;
  h.mg.variables.getVariableById = () => ({ id: 'different-id', type: 'COLOR', isExternal: false });
  assert.equal((await h.send('bind_color_variable', base)).code, 'RESOURCE_NOT_FOUND');
  // An id that is not a local COLOR variable falls through to the subscribed-library lookup, which is why it ends as
  // RESOURCE_NOT_FOUND rather than being accepted on the strength of its shape.
  assert.equal(h.calls.some(call => call[0] === 'getTeamLibraryAsync'), true);
  h.mg.variables.getVariableById = lookup;
  target.fills[1].type = 'GRADIENT_LINEAR';
  rejected(await h.send('bind_color_variable', await colorArgs(h, target)), /SOLID/);
  assert.equal(h.calls.some(call => ['commitUndo', 'setVariableReferenceInLayer'].includes(call[0])), false);
  target.fills[1].type = 'SOLID';
  target.name = 'Changed before the command';
  const bound = await h.send('bind_color_variable', base);
  assert.equal(bound.ok, true, bound.error);
  assert.equal(target.name, 'Changed before the command'); assert.equal(target.fills[1].colorStyleId, 'color-1');
});

test('S4 native binding readback mismatch and rejection are unconfirmed and never undo or replay', async () => {
  for (const mode of ['ignore', 'wrong', 'reject']) {
    const h = await resourceHarness(), target = await colorTarget(h), args = await colorArgs(h, target);
    if (mode === 'ignore') h.resources.ignoreReference = true;
    if (mode === 'wrong') h.resources.wrongReference = 'different-reference';
    if (mode === 'reject') h.resources.bindHook = () => { target.name = 'Independent edit'; throw new Error('native bind rejection'); };
    uncertain(await h.send('bind_color_variable', args, 'uncertain-color'));
    if (mode === 'reject') { assert.equal(target.name, 'Independent edit'); assert.equal(target.fills[1].colorStyleId, 'color-1'); }
    assert.equal((await h.send('bind_color_variable', args, 'uncertain-color')).code, 'DUPLICATE_COMMAND');
    assert.equal(h.calls.filter(call => call[0] === 'setVariableReferenceInLayer').length, 1);
    assert.equal(h.calls.some(call => call[0] === 'triggerUndo'), false);
  }
});

test('S4 asynchronous binding detects page changes, scope revocation and concurrent context changes after mutation', async () => {
  for (const mode of ['page', 'revoke', 'replace', 'name', 'other-fill', 'other-fill-id', 'target-visibility', 'layout', 'variable']) {
    const h = await resourceHarness(), parent = h.mg.createFrame(), target = await colorTarget(h);
    parent.appendChild(target); const args = await colorArgs(h, target);
    h.resources.bindHook = async () => {
      if (mode === 'page') { h.mg.document.currentPage = h.otherPage; h.events.get('currentpagechange')(); }
      if (mode === 'revoke') await h.control('clearScope');
      if (mode === 'replace') await h.authorize({ allowResources: true });
      if (mode === 'name') target.name = 'Concurrent edit';
      if (mode === 'other-fill') target.fills[0].color.r = 0.5;
      if (mode === 'other-fill-id') target.fills[0].id = 'unrelated-paint';
      if (mode === 'target-visibility') target.fills[1].isVisible = false;
      if (mode === 'layout') parent.flexMode = 'VERTICAL';
      if (mode === 'variable') h.resources.variables[0].isExternal = true;
    };
    uncertain(await h.send('bind_color_variable', args), ['page', 'revoke', 'replace'].includes(mode) ? 'SCOPE_CHANGED' : mode === 'variable' ? 'RESOURCE_NOT_FOUND' : 'CONFLICT');
    assert.equal(target.fills[1].colorStyleId, 'color-1'); assert.equal(h.otherPage.children.length, 0);
    assert.equal(h.calls.some(call => call[0] === 'triggerUndo'), false);
  }
});

test('S4 MCP schemas specify resource permissions, exact IDs, write semantics and reject invalid arguments before service access', async () => {
  const { Client } = await import('@modelcontextprotocol/sdk/client/index.js');
  const { InMemoryTransport } = await import('@modelcontextprotocol/sdk/inMemory.js');
  const { createMcpServer } = await import('../server.mjs');
  const server = createMcpServer({ prepareService: () => { throw new Error('service must not run for invalid resource arguments'); } });
  const client = new Client({ name: 'resource-schema-test', version: '1' });
  const [ct, st] = InMemoryTransport.createLinkedPair(); await server.connect(st); await client.connect(ct);
  try {
    const tools = (await client.listTools()).tools;
    const list = tools.find(tool => tool.name === 'list_resources'), create = tools.find(tool => tool.name === 'create_component_instance'), bind = tools.find(tool => tool.name === 'bind_color_variable');
    assert.deepEqual(list.inputSchema.properties.kind.enum, ['component', 'color', 'number', 'team-color', 'team-number', 'team-string', 'team-boolean', 'team-style']); assert.equal(list.annotations.readOnlyHint, true);
    const variableRules = list.inputSchema.allOf.filter(rule => rule.if.required.includes('variableId'));
    assert.equal(variableRules.length, 1); assert.deepEqual(variableRules[0].then.properties.kind.enum, ['color', 'number']);
    assert.deepEqual(list.inputSchema.allOf.filter(rule => rule.if.required.includes('componentUkey')).map(rule => rule.then.properties.kind.enum), [['component']]);
    assert.deepEqual(create.inputSchema.required, ['pageId', 'parentId', 'componentUkey']);
    assert.deepEqual(bind.inputSchema.required, ['pageId', 'id', 'variableId', 'index']);
    for (const tool of [list, create, bind]) { assert.equal(tool.inputSchema.additionalProperties, false); assert.match(tool.description, /allowResources=true/); }
    for (const tool of [create, bind]) { assert.equal(tool.annotations.readOnlyHint, false); assert.equal(tool.annotations.idempotentHint, false); assert.match(tool.description, /RESULT_UNCONFIRMED/); }
    for (const [name, args] of [['list_resources', {}], ['list_resources', { kind: 'all' }], ['list_resources', { kind: 'color', limit: 101 }],
      ['list_resources', { kind: 'component', offset: null }], ['create_component_instance', { pageId: 'p', parentId: 'f' }],
      ['create_component_instance', { pageId: 'p', parentId: 'f', componentUkey: 'k', extra: true }],
      ['bind_color_variable', { pageId: 'p', id: 'n', variableId: 'v' }],
      ['bind_color_variable', { pageId: 'p', id: 'n', variableId: 'v', index: -1 }]]) {
      const result = await client.callTool({ name, arguments: args });
      assert.equal(result.isError, true); assert.equal(JSON.parse(result.content[0].text).code, 'INVALID_ARGUMENT');
    }
  } finally { await client.close(); await server.close(); }
});

test('S4 listing itself rejects results received after page changes or resource permission revocation', async () => {
  for (const kind of ['component', 'color']) for (const mode of ['page', 'revoke']) {
    const h = await resourceHarness();
    const revoke = async () => {
      if (mode === 'page') h.mg.document.currentPage = h.otherPage;
      else await h.authorize({ allowResources: false });
    };
    if (kind === 'component') h.resources.libraryHook = revoke;
    else h.mg.variables.getVariables = async () => { await revoke(); return h.resources.variables; };
    const result = await h.send('list_resources', { kind });
    assert.equal(result.code, 'SCOPE_CHANGED'); assert.equal('value' in result, false);
    assert.equal(h.calls.some(call => call[0] === 'triggerUndo'), false);
  }
});

test('S4 binding permits native resolved-color changes and reports references beyond the compact fill preview', async () => {
  const h = await resourceHarness(), target = await colorTarget(h);
  target.fills = Array.from({ length: 10 }, () => ({ type: 'SOLID', color: { r: 1, g: 0, b: 0, a: 1 } }));
  h.resources.bindHook = () => { target.fills[9].color = { r: 0, g: 1, b: 0, a: 1 }; };
  const result = await h.send('bind_color_variable', await colorArgs(h, target, { index: 9 }));
  assert.equal(result.ok, true, result.error); assert.equal(result.value.index, 9);
  assert.equal(result.value.colorStyleId, 'color-1'); assert.equal(result.value.node.fills.length, 8);
  assert.equal(target.fills[9].colorStyleId, 'color-1');
});

function attachNode(h, parent, type = 'FRAME') {
  const child = h.node(type); parent.children.push(child); child.parent = parent; return child;
}

test('deep pages stay cheap to read and small targets remain editable with local rollback', async () => {
  const h = harness();
  const deep = attachNode(h, h.page);
  let current = deep, reads = 0;
  for (let i = 0; i < 12000; i++) {
    current = attachNode(h, current);
    Object.defineProperty(current, 'strokes', { get() { reads++; return []; } });
  }
  const shallow = await h.send('get_node_tree', { depth: 0, maxNodes: 1 });
  assert.equal(shallow.ok, true, shallow.error); assert.equal(shallow.value.nodesReturned, 1);
  assert.equal(shallow.value.root.childrenTruncated, true);
  assert.equal(shallow.value.root.snapshotTruncated, undefined); assert.equal(shallow.value.root.expectedSnapshot, undefined);
  assert.ok(reads <= 32, `deep nodes inspected: ${reads}`);
  const small = attachNode(h, h.page, 'RECTANGLE'), target = attachNode(h, h.page);
  reads = 0;
  const info = await detail(h, small);
  assert.equal(info.snapshotTruncated, undefined); assert.equal(info.expectedSnapshot, undefined);
  assert.equal((await h.send('update_node', { pageId: h.page.id, id: small.id, patch: { name: 'Editable' } })).ok, true);
  h.controls.resizeError = true;
  const failedUpdate = await h.send('update_node', { pageId: h.page.id, id: small.id, patch: { name: 'Partial', width: 200 } });
  rejected(failedUpdate, /mock resize failed/); assert.notEqual(failedUpdate.code, 'ROLLBACK_FAILED'); assert.equal(small.name, 'Editable');
  h.controls.insertError = true;
  const failedMove = await h.send('edit_structure', await structureArgs(h, small, 'move', target));
  rejected(failedMove, /mock insert failed/); assert.notEqual(failedMove.code, 'ROLLBACK_FAILED'); assert.equal(small.parent, h.page);
  h.controls.insertError = false;
  const copied = await h.send('edit_structure', await structureArgs(h, small, 'duplicate', target));
  assert.equal(copied.ok, true, copied.error);
  assert.equal(reads, 0, 'small edits and rollback must not inspect the unrelated deep subtree');
});

test('wide page reads stay bounded and a small target on a wide page can be updated', async () => {
  const h = harness();
  for (let i = 0; i < 10000; i++) attachNode(h, h.page, 'RECTANGLE');
  const children = h.page.children;
  let indexes = 0, states = 0;
  for (const child of children) Object.defineProperty(child, 'strokes', { get() { states++; return []; } });
  h.page.children = new Proxy(children, { get(array, key, receiver) {
    if (/^\d+$/.test(String(key))) indexes++;
    return Reflect.get(array, key, receiver);
  } });
  const shallow = await h.send('get_node_tree', { depth: 0, maxNodes: 1 });
  assert.equal(shallow.ok, true, shallow.error); assert.equal(shallow.value.root.childrenCount, 10000);
  assert.equal(shallow.value.root.childrenTruncated, true); assert.ok(indexes <= 500); assert.ok(states <= 500);
  const small = children.at(-1);
  indexes = 0; states = 0;
  const info = await detail(h, small, { depth: 0 });
  assert.equal(info.snapshotTruncated, undefined); assert.ok(indexes <= 500); assert.equal(states, 1);
  // This success path needs no mock undo copy of the entire document.
  h.mg.commitUndo = () => { h.calls.push(['commitUndo']); };
  indexes = 0; states = 0;
  const update = await h.send('update_node', { pageId: h.page.id, id: small.id, patch: { name: 'Wide page edit' } });
  assert.equal(update.ok, true, update.error); assert.equal(small.name, 'Wide page edit');
  assert.ok(indexes <= 2000, `sibling indexes read: ${indexes}`); assert.ok(states <= 4);
  const prior = h.calls.length;
  const structure = await h.send('edit_structure', await structureArgs(h, small, 'delete'));
  assert.equal(structure.code, 'LIMIT_EXCEEDED'); assert.equal(small.removed, false);
  assert.equal(h.calls.slice(prior).some(call => ['commitUndo', 'clone', 'insertChild'].includes(call[0])), false);
});

test('structural edits over the 500-node limit are refused before any native mutation', async () => {
  const h = harness(), source = attachNode(h, h.page), destination = attachNode(h, h.page);
  for (let i = 0; i < 1000; i++) attachNode(h, source, 'RECTANGLE');
  const prior = h.calls.length;
  for (const operation of ['move', 'duplicate']) {
    const result = await h.send('edit_structure', await structureArgs(h, source, operation, destination));
    assert.equal(result.code, 'LIMIT_EXCEEDED', `${operation}: ${result.error}`);
    assert.match(result.error, /Subtree exceeds the 500-node structural limit/);
  }
  const tooLargeToDelete = await h.send('edit_structure', await structureArgs(h, source, 'delete'));
  assert.equal(tooLargeToDelete.code, 'UNSUPPORTED_CAPABILITY', tooLargeToDelete.error);
  assert.match(tooLargeToDelete.error, /Subtree is too large to delete through this tool/);
  assert.equal(source.parent, h.page); assert.equal(source.removed, false); assert.equal(source.children.length, 1000);
  assert.deepEqual(destination.children, []);
  assert.equal(h.calls.slice(prior).some(call => ['commitUndo', 'clone', 'insertChild'].includes(call[0])), false);
  // A subtree inside the limit stays editable, including one that is deep rather than wide.
  const deep = attachNode(h, h.page);
  let current = deep;
  for (let i = 0; i < 100; i++) current = attachNode(h, current);
  const moved = await h.send('edit_structure', await structureArgs(h, deep, 'move', destination));
  assert.equal(moved.ok, true, moved.error); assert.equal(deep.parent, destination);
});

test('one read stays inside the node and byte budget for many large subtrees', async () => {
  const h = harness();
  let reads = 0;
  const watch = node => Object.defineProperty(node, 'strokes', { get() { reads++; return []; } });
  watch(h.page);
  for (let i = 0; i < 10; i++) {
    const branch = attachNode(h, h.page); watch(branch);
    for (let j = 0; j < 20; j++) watch(attachNode(h, branch, 'RECTANGLE'));
  }
  const small = await h.send('get_node_tree', { depth: 2, maxNodes: 500 });
  assert.equal(small.ok, true, small.error);
  assert.equal(small.value.nodesReturned, 211); assert.equal(reads, 211);
  const nested = small.value.root.children[0].children[0];
  assert.equal(nested.expectedSnapshot, undefined); assert.equal(nested.snapshotTruncated, undefined);
  for (let i = 0; i < 100; i++) {
    let current = h.page;
    for (let j = 0; j < 40; j++) { current = attachNode(h, current); watch(current); }
  }
  reads = 0;
  const large = await h.send('get_node_tree', { depth: 8, maxNodes: 500 });
  assert.equal(large.ok, true, large.error);
  // The byte budget may stop before maxNodes when one deep subtree is itself large; either way the reply is bounded.
  assert.ok(large.value.nodesReturned > 200 && large.value.nodesReturned <= 500);
  assert.equal(large.value.truncated, true);
  assert.ok(large.value.bytes <= 262144, `bytes ${large.value.bytes} must stay inside the default budget`);
  assert.match(large.value.cursor, /#\d+$/);
  assert.ok(reads <= 2000, `nodes inspected: ${reads}`);
});

function publicInstance(h, parent = h.page) {
  const instance = h.node('INSTANCE'); parent.appendChild(instance);
  instance.children = [];
  instance.componentProperties = [
    { id: 'text-id#1', name: 'Title', alias: '显示标题', type: 'TEXT', value: 'Original' },
    { id: 'text-id#2', name: 'Title', type: 'TEXT', value: 'Other' },
    { id: 'visible-id', name: 'Visible', type: 'BOOLEAN', value: true },
    { id: 'swap-id', name: 'Icon', type: 'INSTANCE_SWAP', value: 'icon-key' },
    { name: 'size-native', type: 'VARIANT', value: 'Small', valueAlias: '小' },
  ];
  instance.variantProperties = [{ property: 'size-native', value: 'Small', componentSetProperAlias: '尺寸', alias: '小' },
    { property: 'state-native', value: 'Default' }];
  Object.defineProperty(instance, 'mainComponent', { get() { throw new Error('must not read the definition'); } });
  Object.defineProperty(instance, 'exposedInstances', { get() { throw new Error('must not follow exposed nested instances'); } });
  instance.detachInstance = () => { throw new Error('must not detach'); };
  instance.setProperties = function (properties) {
    h.calls.push(['setProperties', this.id, json(properties)]);
    for (const [id, value] of Object.entries(properties)) this.componentProperties.find(item => item.id === id).value = value;
  };
  instance.setVariantPropertyValues = function (properties) {
    h.calls.push(['setVariantPropertyValues', this.id, json(properties)]);
    const [property, value] = Object.entries(properties)[0];
    // Invalid native values may be silently ignored by the host.
    if (!['Small', 'Large', '', 'constructor'].includes(value)) return;
    this.variantProperties.find(item => item.property === property).value = value;
    this.componentProperties.find(item => item.type === 'VARIANT').value = value;
    this.width = value === 'Large' ? 200 : 100;
  };
  return instance;
}
async function publicPropertyArgs(h, instance, changes = { text: [{ id: 'text-id#1', value: 'Changed' }] }) {
  return { pageId: h.page.id, id: instance.id, patch: { instanceProperties: changes } };
}

test('instance public properties read exact identities and aliases, work without resource permission and return native readback', async () => {
  const h = harness(), root = h.mg.createFrame(), instance = publicInstance(h, root), sibling = publicInstance(h);
  await h.ready; await h.authorize({ kind: 'frame', rootId: root.id, allowResources: false });
  instance.layoutPositioning = 'ABSOLUTE';
  const before = await detail(h, instance, { depth: 0 });
  assert.deepEqual(before.instanceProperties.componentProperties, instance.componentProperties);
  assert.deepEqual(before.instanceProperties.variantProperties, instance.variantProperties);
  assert.equal(before.instanceProperties.textSetterAvailable, true); assert.equal(before.instanceProperties.variantSetterAvailable, true);
  assert.equal(before.layoutPositioning, 'ABSOLUTE');
  const args = await publicPropertyArgs(h, instance, { text: [{ id: 'text-id#1', value: '中文👍' }, { id: 'text-id#2', value: '' }],
    variants: [{ property: 'size-native', value: 'Large' }] });
  const result = await h.send('update_node', args, 'public-override');
  assert.equal(result.ok, true, result.error);
  assert.equal(instance.type, 'INSTANCE'); assert.equal(instance.width, 200); assert.equal(instance.name, 'INSTANCE');
  assert.deepEqual(h.calls.filter(call => ['setProperties', 'setVariantPropertyValues'].includes(call[0])), [
    ['setVariantPropertyValues', instance.id, { 'size-native': 'Large' }],
    ['setProperties', instance.id, { 'text-id#1': '中文👍', 'text-id#2': '' }],
  ]);
  const { childrenCount, ...readback } = await detail(h, instance);
  assert.deepEqual(result.value.node, readback);
  assert.equal(result.value.node.expectedSnapshot, undefined); assert.equal(result.value.revision, undefined);
  assert.equal(sibling.componentProperties[0].value, 'Original'); assert.equal(resourceCalls(h).length, 0);
  assert.equal((await h.send('update_node', args, 'public-override')).code, 'DUPLICATE_COMMAND');
});

test('instance public patches reject unknown IDs, display names, aliases, unsupported types, duplicate keys and mixed invalid patches before mutation', async () => {
  const h = harness(), instance = publicInstance(h), base = await publicPropertyArgs(h, instance);
  const invalid = [
    {}, { text: [] }, { variants: [] }, { other: [] }, { text: null },
    ...['missing', 'Title', '显示标题', 'visible-id', 'swap-id', 'size-native'].map(id => ({ text: [{ id, value: 'No' }] })),
    { text: [{ id: 'text-id#1', value: false }] }, { text: [{ id: 'text-id#1', value: 'x'.repeat(10001) }] },
    { text: [{ id: 'text-id#1', value: 'No', extra: true }] }, { text: [{ name: 'Title', value: 'No' }] },
    { text: [{ id: 'text-id#1', value: 'One' }, { id: 'text-id#1', value: 'Two' }] },
    ...['尺寸', '小', 'missing', 'Title'].map(property => ({ variants: [{ property, value: 'Large' }] })),
    { variants: [{ property: 'size-native', value: true }] },
    { variants: [{ property: 'size-native', value: 'Large' }, { property: 'state-native', value: 'Default' }] },
    { text: [{ id: 'text-id#1', value: 'No' }, { id: 'visible-id', value: 'No' }] },
  ];
  for (const changes of invalid) rejected(await h.send('update_node', { ...base, patch: { instanceProperties: changes } }));
  for (const patch of [{ ...base.patch, name: 'No' }, { ...base.patch, width: 12 }, { name: 'No' }, { layoutPositioning: 'ABSOLUTE' }]) {
    rejected(await h.send('update_node', { ...base, patch }));
  }
  rejected(await h.send('update_node', { ...base, extra: true }));
  const ordinary = h.mg.createRectangle();
  rejected(await h.send('update_node', { ...base, id: ordinary.id }));
  rejected(await h.send('create_design', design([rect({ instanceProperties: { text: [{ id: 'text-id#1', value: 'No' }] } })])));
  assert.equal(instance.componentProperties[0].value, 'Original');
  assert.equal(h.calls.some(call => ['setProperties', 'setVariantPropertyValues', 'commitUndo'].includes(call[0])), false);
});

test('instance metadata ambiguity is refused before mutation', async () => {
  for (const ambiguity of ['id', 'property', 'missing-id']) {
    const h = harness(), instance = publicInstance(h);
    if (ambiguity === 'id') instance.componentProperties[1].id = instance.componentProperties[0].id;
    if (ambiguity === 'property') instance.variantProperties.push({ ...instance.variantProperties[0] });
    if (ambiguity === 'missing-id') delete instance.componentProperties[0].id;
    const changes = ambiguity === 'property' ? { variants: [{ property: 'size-native', value: 'Large' }] } : undefined;
    rejected(await h.send('update_node', await publicPropertyArgs(h, instance, changes)));
    assert.equal(h.calls.some(call => call[0] === 'commitUndo'), false);
  }
});

test('instance overrides enforce read-only, exact scope and ordinary ancestors above the scope root', async () => {
  const h = harness(), instance = publicInstance(h); await h.ready;
  const args = await publicPropertyArgs(h, instance);
  await h.authorize({ readOnly: true, allowResources: false });
  assert.equal((await detail(h, instance)).instanceProperties.componentProperties[0].value, 'Original');
  assert.equal((await h.send('update_node', args)).code, 'READ_ONLY');
  const root = h.mg.createFrame(); await h.authorize({ kind: 'frame', rootId: root.id });
  assert.equal((await h.send('update_node', args)).code, 'OUTSIDE_SCOPE');
  assert.equal((await h.send('get_node_tree', { nodeId: instance.id })).code, 'OUTSIDE_SCOPE');
  const foreign = publicInstance(h, h.otherPage);
  assert.equal((await h.send('update_node', { ...args, id: foreign.id })).code, 'OUTSIDE_SCOPE');
  for (const type of ['INSTANCE', 'COMPONENT', 'COMPONENT_SET', 'GROUP']) {
    const local = harness(), container = local.node(type), frame = local.mg.createFrame();
    local.page.appendChild(container); container.children = [];
    local.page.children = local.page.children.filter(node => node !== frame); frame.parent = container; container.children.push(frame);
    const nested = publicInstance(local, frame), leaf = local.mg.createRectangle(); frame.appendChild(leaf);
    const definition = local.node('COMPONENT'); local.page.appendChild(definition);
    await local.ready; await local.authorize({ kind: 'frame', rootId: frame.id });
    rejected(await local.send('update_node', await publicPropertyArgs(local, nested)), /components|instances/);
    rejected(await local.send('update_node', { pageId: local.page.id, id: leaf.id, patch: { name: 'No' } }), /components|instances/);
    await local.authorize();
    rejected(await local.send('update_node', { pageId: local.page.id, id: definition.id, patch: { name: 'No' } }));
    assert.equal(local.calls.some(call => call[0] === 'commitUndo'), false);
  }
});

test('instance missing setters, missing public arrays and oversized properties fail before setters', async () => {
  for (const mode of ['text-setter', 'variant-setter', 'text-array', 'variant-array', 'undo']) {
    const h = harness(), instance = publicInstance(h), variant = mode.startsWith('variant');
    if (mode === 'text-setter') instance.setProperties = undefined;
    if (mode === 'variant-setter') instance.setVariantPropertyValues = undefined;
    if (mode === 'text-array') instance.componentProperties = undefined;
    if (mode === 'variant-array') instance.variantProperties = undefined;
    if (mode === 'undo') h.mg.triggerUndo = undefined;
    const changes = variant ? { variants: [{ property: 'size-native', value: 'Large' }] } : undefined;
    const result = await h.send('update_node', await publicPropertyArgs(h, instance, changes));
    assert.equal(result.code, 'UNSUPPORTED_CAPABILITY', `${mode}: ${result.error}`);
    assert.equal(h.calls.some(call => call[0] === 'commitUndo'), false);
  }
  for (const field of ['componentProperties', 'variantProperties']) {
    const h = harness(), instance = publicInstance(h);
    instance[field] = Array.from({ length: 101 }, () => ({ id: 'id', type: 'TEXT', value: 'value', property: 'property' }));
    assert.equal((await h.send('get_node_tree', { nodeId: instance.id })).code, 'LIMIT_EXCEEDED');
  }
  const h = harness(), instance = h.node('INSTANCE'); h.page.appendChild(instance);
  const data = (await detail(h, instance)).instanceProperties;
  assert.equal(data.componentProperties, null); assert.equal(data.variantProperties, null);
  assert.equal(data.textSetterAvailable, false);
});

test('instance variant values require exact native readback, rollback ignored values and permit empty or prototype-like native strings', async () => {
  const h = harness(), instance = publicInstance(h);
  const before = await detail(h, instance);
  const invalid = await h.send('update_node', await publicPropertyArgs(h, instance, { variants: [{ property: 'size-native', value: '显示大' }] }));
  assert.equal(invalid.code, 'UNSUPPORTED_CAPABILITY'); assert.deepEqual(await detail(h, instance), before);
  for (const value of ['Large', '', 'constructor']) {
    const result = await h.send('update_node', await publicPropertyArgs(h, instance, { variants: [{ property: 'size-native', value }] }));
    assert.equal(result.ok, true, result.error); assert.equal(instance.variantProperties[0].value, value);
  }
  instance.componentProperties[0].id = '__proto__';
  const result = await h.send('update_node', await publicPropertyArgs(h, instance, { text: [{ id: '__proto__', value: 'exact native ID' }] }));
  assert.equal(result.ok, true, result.error); assert.equal(instance.componentProperties[0].value, 'exact native ID');
});

test('instance synchronous setter errors and unintended public changes restore only the bounded native transaction', async () => {
  for (const mode of ['throw', 'ignore', 'schema', 'unrequested', 'other-variant', 'revoke']) {
    const h = harness(), root = h.mg.createFrame(), instance = publicInstance(h, root), other = publicInstance(h, root);
    await h.ready; await h.authorize({ kind: 'frame', rootId: root.id });
    const before = await detail(h, root), setter = instance.setProperties;
    instance.setProperties = function (properties) {
      if (mode === 'ignore') return;
      setter.call(this, properties);
      if (mode === 'throw') throw new Error('native setter failed after text mutation');
      if (mode === 'schema') this.componentProperties[0].id = 'new-id';
      if (mode === 'unrequested') this.componentProperties[1].value = 'Unexpected';
      if (mode === 'other-variant') this.variantProperties[1].value = 'Unexpected';
      if (mode === 'revoke') void h.control('clearScope');
    };
    const result = await h.send('update_node', await publicPropertyArgs(h, instance, {
      text: [{ id: 'text-id#1', value: 'Partial' }], variants: [{ property: 'size-native', value: 'Large' }],
    }));
    rejected(result);
    assert.notEqual(result.code, 'RESULT_UNCONFIRMED', `${mode}: ${result.error}`);
    if (mode === 'revoke') await h.authorize({ kind: 'frame', rootId: root.id });
    assert.deepEqual(await detail(h, root), before, mode);
    assert.equal(other.componentProperties[0].value, 'Original');
    assert.equal(h.calls.filter(call => call[0] === 'triggerUndo').length, 1);
  }
});

test('instance rollback failure and asynchronous contract violations stay unconfirmed and never replay', async () => {
  for (const mode of ['undo-throws', 'undo-ignored', 'async']) {
    const h = harness(), instance = publicInstance(h), args = await publicPropertyArgs(h, instance), setter = instance.setProperties;
    instance.setProperties = function (properties) {
      setter.call(this, properties);
      if (mode === 'async') return Promise.reject(new Error('unsupported async host'));
      throw new Error('native partial failure');
    };
    if (mode === 'undo-throws') h.mg.triggerUndo = () => { throw new Error('undo unavailable'); };
    if (mode === 'undo-ignored') h.mg.triggerUndo = () => {};
    const result = await h.send('update_node', args, 'unconfirmed-properties');
    uncertain(result, mode === 'async' ? 'UNSUPPORTED_CAPABILITY' : 'ROLLBACK_FAILED');
    if (mode !== 'async') assert.match(result.error, /Rollback was attempted/);
    assert.equal((await h.send('update_node', args, 'unconfirmed-properties')).code, 'DUPLICATE_COMMAND');
    assert.equal(h.calls.filter(call => call[0] === 'setProperties').length, 1);
    if (mode === 'async') assert.equal(h.calls.some(call => call[0] === 'triggerUndo'), false);
  }
});

test('MCP instance schema is update-only, documents canonical keys and rejects malformed overrides before service access', async () => {
  const { Client } = await import('@modelcontextprotocol/sdk/client/index.js');
  const { InMemoryTransport } = await import('@modelcontextprotocol/sdk/inMemory.js');
  const { createMcpServer } = await import('../server.mjs');
  const server = createMcpServer({ prepareService: () => { throw new Error('must not access service'); } });
  const client = new Client({ name: 'instance-properties-schema', version: '1' });
  const [ct, st] = InMemoryTransport.createLinkedPair(); await server.connect(st); await client.connect(ct);
  try {
    const tools = (await client.listTools()).tools, update = tools.find(tool => tool.name === 'update_node');
    const properties = update.inputSchema.properties.patch.properties.instanceProperties;
    assert.deepEqual(properties.properties.text.items.required, ['id', 'value']);
    assert.deepEqual(properties.properties.variants.items.required, ['property', 'value']);
    assert.equal(properties.properties.variants.maxItems, 1); assert.equal(properties.additionalProperties, false);
    assert.equal(tools.find(tool => tool.name === 'create_design').inputSchema.$defs.node.properties.instanceProperties, undefined);
    assert.match(update.description, /no allowResources/); assert.match(update.description, /RESULT_UNCONFIRMED/);
    const base = { pageId: 'p', id: 'i', patch: { instanceProperties: { text: [{ id: 't', value: '' }] } } };
    for (const args of [{ ...base, patch: { ...base.patch, name: 'mixed' } },
      ...[null, {}, { text: [] }, { variants: [{ property: 'v', value: false }] }, { text: [{ id: 't', value: 'v', type: 'TEXT' }] },
        { text: [{ id: 't', value: 'a' }, { id: 't', value: 'b' }] },
        { variants: [{ property: 'v', value: 'a' }, { property: 'w', value: 'b' }] }].map(changes => ({ ...base, patch: { instanceProperties: changes } }))]) {
      const result = await client.callTool({ name: 'update_node', arguments: args });
      assert.equal(result.isError, true); assert.equal(JSON.parse(result.content[0].text).code, 'INVALID_ARGUMENT');
    }
  } finally { await client.close(); await server.close(); }
});

test('instance ignored or rejected setters with no mutation never undo an earlier operation', async () => {
  for (const mode of ['ignore', 'reject']) {
    const h = harness(), instance = publicInstance(h), existing = h.mg.createRectangle();
    existing.name = 'Earlier user work';
    const args = await publicPropertyArgs(h, instance);
    instance.setProperties = () => { if (mode === 'reject') throw new Error('native validation rejected'); };
    h.mg.triggerUndo = () => { existing.name = 'Unrelated undo'; throw new Error('must not undo an empty transaction'); };
    const result = await h.send('update_node', args);
    rejected(result); assert.notEqual(result.code, 'RESULT_UNCONFIRMED');
    assert.equal(instance.componentProperties[0].value, 'Original'); assert.equal(existing.name, 'Earlier user work');
  }
});

test('instance unreadable post-mutation state stays unconfirmed without undo', async () => {
  const local = harness(), target = publicInstance(local), args = await publicPropertyArgs(local, target);
  target.setProperties = () => {
    Object.defineProperty(target, 'componentProperties', { get() { throw new Error('native readback unavailable'); } });
    throw new Error('native partial failure');
  };
  uncertain(await local.send('update_node', args));
  assert.equal(local.calls.some(call => call[0] === 'triggerUndo'), false);
});

test('ordinary text update rechecks component ancestors after asynchronous font loading', async () => {
  const h = harness(), frame = h.mg.createFrame(), title = h.mg.createText(), component = h.node('COMPONENT');
  frame.appendChild(title); h.page.appendChild(component); component.children = [];
  h.controls.fontHook = () => {
    h.page.children = h.page.children.filter(node => node !== frame);
    component.children.push(frame); frame.parent = component;
  };
  const result = await h.send('update_node', { pageId: h.page.id, id: title.id, patch: { text: 'Must not write inside definition' } });
  rejected(result, /components|instances/); assert.equal(title.characters, '');
  assert.equal(h.calls.some(call => call[0] === 'commitUndo'), false);
});

const ensureArgs = (extra = {}) => ({ pageId: 'page-1', collectionName: 'Semantic', name: 'Color/Text/Primary', color: '#3366cc', ...extra });
const ensureMutations = h => h.calls.filter(call => ['createCollection', 'createVariable', 'deleteCollection', 'deleteVariable', 'triggerUndo', 'commitUndo'].includes(call[0]));
async function ensureHarness(options = {}) {
  const h = harness(); await h.ready;
  await h.authorize({ allowResources: true, allowVariableCreation: true, ...options });
  const state = h.colors = { collections: [], variables: [], groups: [], grouped: false };
  h.collection = (name = 'Semantic', id = `collection-${state.collections.length + 1}`) => {
    const collection = { id, name, isExternal: false, modes: [{ id: `${id}-mode`, name: 'Mode 1', collectionId: id }] };
    state.collections.push(collection); return collection;
  };
  h.variable = (extra = {}) => {
    const collection = state.collections.find(value => !value.isExternal) ?? h.collection();
    const variable = { id: `variable-${state.variables.length + 1}`, name: 'Color/Text/Primary', type: 'COLOR', isExternal: false,
      collectionId: collection.id, alias: 'not-a-semantic-lookup-key',
      modes: { [collection.modes[0].id]: [{ floatData: [0.2, 0.4, 0.8, 1] }] }, ...extra };
    state.variables.push(variable); return variable;
  };
  h.group = (variable, path = 'Color/Text/Primary') => {
    const parts = path.split('/'); variable.name = parts.pop();
    let tree = [{ id: variable.id, name: variable.name, isLeaf: true, level: parts.length }];
    for (let index = parts.length - 1; index >= 0; index--) tree = [{ id: `group-${index}-${parts[index]}`, name: parts[index],
      currentPath: parts.slice(0, index + 1).join('/'), isLeaf: false, level: index, children: tree }];
    state.groups.push(...tree);
  };
  h.mg.variables = {
    getCollections(includeExternal) { h.calls.push(['getCollections', includeExternal]); return state.collections; },
    getCollectionById(id) { h.calls.push(['getCollectionById', id]); return state.collections.find(value => value.id === id) ?? null; },
    getVariables(options) {
      h.calls.push(options === undefined ? ['getVariables'] : ['getVariables', json(options)]);
      if (!options?.resolve) return state.variables;
      return state.variables.map(variable => {
        const resolvedValues = {};
        for (const [modeId, values] of Object.entries(variable.modes || {})) {
          const raw = Array.isArray(values) ? values[0] : undefined;
          const value = variable.type === 'COLOR'
            ? (raw && Array.isArray(raw.floatData) ? { r: raw.floatData[0], g: raw.floatData[1], b: raw.floatData[2], a: raw.floatData[3] } : undefined)
            : (typeof raw === 'number' ? raw : undefined);
          resolvedValues[modeId] = value === undefined ? { status: 'unresolved' } : { status: 'resolved', value };
        }
        return { ...variable, resolvedValues };
      });
    },
    getVariableById(id) { h.calls.push(['getVariableById', id]); return state.variables.find(value => value.id === id) ?? null; },
    getGroupList(id) { h.calls.push(['getGroupList', id]); return state.groups; },
    async createCollection(name) {
      h.calls.push(['createCollection', name]); const result = h.collection(name);
      await state.collectionHook?.(result); return result;
    },
    async createVariable(options) {
      h.calls.push(['createVariable', json(options)]);
      const collection = state.collections.find(value => value.id === options.collectionId);
      const rawModes = options.type === 'COLOR'
        ? (assert.deepEqual(Object.keys(options.value).sort(), ['a', 'b', 'g', 'r']),
          [{ modeId: collection.modes[0].id, floatData: ['r', 'g', 'b', 'a'].map(key => options.value[key]) }])
        : [options.value];
      const result = h.variable({ name: options.name, type: options.type, collectionId: collection.id,
        modes: { [collection.modes[0].id]: rawModes } });
      if (state.grouped) h.group(result, options.name);
      await state.variableHook?.(result); return result;
    },
    getModes(collectionId) {
      h.calls.push(['getModes', collectionId]);
      const collection = state.collections.find(value => value.id === collectionId);
      return collection ? collection.modes.map(mode => ({ ...mode, collectionId })) : [];
    },
    renameMode(collectionId, modeId, name) {
      h.calls.push(['renameMode', collectionId, modeId, name]);
      const collection = state.collections.find(value => value.id === collectionId);
      collection.modes.find(value => value.id === modeId).name = name;
    },
    addMode(collectionId, name) {
      h.calls.push(['addMode', collectionId, name]);
      const collection = state.collections.find(value => value.id === collectionId);
      const mode = { id: `${collectionId}-mode-${collection.modes.length + 1}`, name, collectionId };
      collection.modes.push(mode); return mode;
    },
    async setVariableValue(options) {
      h.calls.push(['setVariableValue', json(options)]);
      const variable = state.variables.find(value => value.id === options.id);
      variable.modes[options.modeId] = variable.type === 'COLOR'
        ? [{ floatData: ['r', 'g', 'b', 'a'].map(key => options.value[key]) }] : [options.value];
      return variable;
    },
    deleteCollection(id) { h.calls.push(['deleteCollection', id]); throw new Error('must never delete'); },
    deleteVariable(id) { h.calls.push(['deleteVariable', id]); throw new Error('must never delete'); },
  };
  return h;
}

test('ensure_color_variable requires editable, resource and explicit local variable-creation permission before any API read', async () => {
  for (const [options, code] of [[{ allowResources: true }, 'VARIABLE_CREATION_DISABLED'], [{ readOnly: true, allowResources: true, allowVariableCreation: true }, 'READ_ONLY'],
    [{ allowVariableCreation: true }, 'RESOURCES_DISABLED']]) {
    const h = await ensureHarness(); await h.authorize(options); h.calls.length = 0;
    assert.equal((await h.send('ensure_color_variable', ensureArgs(), 'denied-write')).code, code);
    assert.deepEqual(h.calls, []);
    assert.equal((await h.send('ensure_color_variable', ensureArgs(), 'denied-write')).code, 'DUPLICATE_COMMAND');
  }
});

test('a host that indexes a new variable on a later turn is verified instead of reported as unknown', async () => {
  const h = await ensureHarness(), state = h.colors;
  // The variable exists natively right away but shows up in getVariables one turn later.
  state.variableHook = result => { state.variables = state.variables.filter(value => value !== result); setTimeout(() => state.variables.push(result), 20); };
  const result = await h.send('ensure_color_variable', ensureArgs());
  assert.equal(result.ok, true, result.error);
  assert.equal(result.value.result, 'created'); assert.equal(state.variables.length, 1);
});

test('a freshly created collection whose first mode appears later is still configured', async () => {
  const h = await ensureHarness(), state = h.colors;
  // The host exposes the new collection before it has initialised its default mode.
  state.collectionHook = collection => {
    const modes = collection.modes; collection.modes = [];
    setTimeout(() => { collection.modes = modes; }, 20);
  };
  const { color, ...rest } = ensureArgs();
  const result = await h.send('ensure_color_variable', { ...rest,
    modes: [{ name: 'Light', color: '#3366cc' }, { name: 'Dark', color: '#111111' }] });
  assert.equal(result.ok, true, `${result.causeCode} / ${result.hint}`);
  assert.deepEqual(result.value.modes.map(mode => mode.name), ['Light', 'Dark']);
});

test('ensure_color_variable permission defaults false, preserves legacy false and rejects spoofed/omitted enabled envelopes', async () => {
  const h = harness(); await h.ready;
  const scope = (await h.send('canvas_context', {})).value.scope;
  assert.equal(scope.allowVariableCreation, false);
  const raw = async (scope, id, tool = 'canvas_context') => {
    await h.mg.ui.onmessage({ kind: 'command', channel: h.channel, scope, activationId: 'activation-test', id, tool,
      args: tool === 'canvas_context' ? {} : ensureArgs() }); return h.messages.at(-1);
  };
  const { allowVariableCreation, ...legacy } = scope;
  assert.equal((await raw(legacy, 'legacy-variable-false')).ok, true);
  await h.authorize({ allowResources: true });
  const resourceScope = (await h.send('canvas_context', {})).value.scope;
  delete resourceScope.allowVariableCreation;
  assert.equal((await raw(resourceScope, 'legacy-ensure-denied', 'ensure_color_variable')).code, 'VARIABLE_CREATION_DISABLED');
  for (const value of [true, null, 0, 'true']) assert.equal((await raw({ ...scope, allowVariableCreation: value }, `spoof-${value}`)).code, 'SCOPE_CHANGED');
  for (const value of [null, 1, 'true', undefined]) {
    const result = await h.control('setScope', { ...scope, allowVariableCreation: value });
    assert.equal(result.ok, false); assert.match(result.error, /boolean/);
  }
  await h.authorize({ allowResources: true, allowVariableCreation: true });
  const enabled = (await h.send('canvas_context', {})).value.scope;
  delete enabled.allowVariableCreation;
  assert.equal((await raw(enabled, 'omit-enabled')).code, 'SCOPE_CHANGED');
});

test('ensure_color_variable creates an exact local collection and COLOR with documented RGBA, then reuses native ID', async () => {
  const h = await ensureHarness(), result = await h.send('ensure_color_variable', ensureArgs(), 'create-semantic');
  assert.equal(result.ok, true, result.error);
  assert.deepEqual(result.value, { result: 'created', variableId: 'variable-1', collectionId: 'collection-1', name: 'Color/Text/Primary', color: '#3366CC' });
  assert.deepEqual(ensureMutations(h), [['createCollection', 'Semantic'], ['createVariable', {
    name: 'Color/Text/Primary', type: 'COLOR', collectionId: 'collection-1', value: { r: 0.2, g: 0.4, b: 0.8, a: 1 },
  }]]);
  assert.equal((await h.send('ensure_color_variable', ensureArgs(), 'create-semantic')).code, 'DUPLICATE_COMMAND');
  const reused = await h.send('ensure_color_variable', ensureArgs({ color: '#3366CC' }));
  assert.equal(reused.value.result, 'reused'); assert.equal(reused.value.variableId, result.value.variableId);
  assert.equal(ensureMutations(h).length, 2);
});

test('ensure_color_variable verifies grouped semantic paths by native leaf ID for creation and existing reuse', async () => {
  for (const create of [true, false]) {
    const h = await ensureHarness(); h.collection(); h.colors.grouped = true;
    if (!create) h.group(h.variable());
    const result = await h.send('ensure_color_variable', ensureArgs());
    assert.equal(result.ok, true, result.error); assert.equal(result.value.result, create ? 'created' : 'reused');
    assert.equal(h.colors.variables[0].name, 'Primary'); assert.equal(result.value.name, 'Color/Text/Primary');
    assert.equal(ensureMutations(h).length, create ? 1 : 0);
  }
  const h = await ensureHarness(); h.group(h.variable(), 'Other/Primary');
  const result = await h.send('ensure_color_variable', ensureArgs({ name: 'Primary' }));
  assert.equal(result.ok, true, result.error); assert.equal(result.value.result, 'created');
  assert.notEqual(result.value.variableId, 'variable-1');
});

test('ensure_color_variable fails closed on same-name types, values, references, unknown origin and unsafe modes without overwriting', async () => {
  const cases = [v => { v.type = 'NUMBER'; }, v => { v.isExternal = true; }, v => { delete v.isExternal; },
    v => { v.modes = {}; }, v => { v.modes.extra = [{ floatData: [0.2, 0.4, 0.8, 1] }]; },
    v => { Object.values(v.modes)[0][0] = { reference: 'another-variable' }; },
    v => { Object.values(v.modes)[0][0].reference = 'another-variable'; },
    v => { Object.values(v.modes)[0][0].floatData = [0.2, 0.4, 0.8, 0.5]; },
    v => { Object.values(v.modes)[0][0].floatData = [0.21, 0.4, 0.8, 1]; },
    v => { Object.values(v.modes)[0][0].floatData = new Array(4); },
    v => { Object.values(v.modes)[0].push({ floatData: [0.2, 0.4, 0.8, 1] }); },
    v => { Object.values(v.modes)[0][0] = { r: 0.2, g: 0.4, b: 0.8, a: 1 }; }];
  for (const alter of cases) {
    const h = await ensureHarness(), variable = h.variable(); alter(variable);
    assert.equal((await h.send('ensure_color_variable', ensureArgs())).code, 'CONFLICT');
    assert.deepEqual(ensureMutations(h), []);
  }
  const h = await ensureHarness(), collection = h.collection();
  collection.modes.push({ id: 'dark', name: 'Dark', collectionId: collection.id });
  const multiMode = await h.send('ensure_color_variable', ensureArgs());
  assert.equal(multiMode.code, 'INVALID_ARGUMENT'); assert.match(multiMode.error, /native modes/);
  assert.deepEqual(ensureMutations(h), []);
});

test('ensure_color_variable refuses duplicate collections, semantic names and group identities, ignoring external collection names', async () => {
  for (const setup of [h => { h.collection(); h.collection(); }, h => { h.variable(); h.variable(); },
    h => { const variable = h.variable(); h.group(variable); h.colors.groups.push(...h.colors.groups); }]) {
    const h = await ensureHarness(); setup(h);
    assert.equal((await h.send('ensure_color_variable', ensureArgs())).code, 'CONFLICT');
    assert.deepEqual(ensureMutations(h), []);
  }
  const h = await ensureHarness(), external = h.collection(); external.isExternal = true;
  const result = await h.send('ensure_color_variable', ensureArgs());
  assert.equal(result.ok, true, result.error); assert.equal(result.value.collectionId, 'collection-2');
  assert.equal(external.isExternal, true);
});

test('ensure_color_variable keeps the grouped path when the host lists the leaf at its group level too', async () => {
  const h = await ensureHarness(); h.collection();
  const variable = h.variable({ name: 'Color/Text/Primary' });
  h.colors.groups = [
    { id: variable.id, name: 'Primary', isLeaf: true, level: 0 },
    { id: 'group-0-Color', name: 'Color', isLeaf: false, children: [
      { id: 'group-1-Text', name: 'Text', isLeaf: false, children: [{ id: variable.id, name: 'Primary', isLeaf: true }] },
    ] },
  ];
  const result = await h.send('ensure_color_variable', ensureArgs({ color: '#3366CC' }));
  assert.equal(result.ok, true, result.error);
  assert.equal(result.value.result, 'reused'); assert.equal(result.value.name, 'Color/Text/Primary');
  assert.deepEqual(ensureMutations(h), []);
});

test('ensure_color_variable ignores group leaves of other collections instead of reporting ambiguity', async () => {
  const h = await ensureHarness(); h.collection();
  const variable = h.variable({ name: 'Primary' });
  h.colors.groups = [
    { id: 'foreign-variable', name: 'Primary', isLeaf: true, level: 0 },
    { id: 'group-0-Color', name: 'Color', isLeaf: false, children: [
      { id: 'group-1-Text', name: 'Text', isLeaf: false, children: [{ id: variable.id, name: 'Primary', isLeaf: true }] },
    ] },
    { id: 'group-0-Spacing', name: 'Spacing', isLeaf: false, children: [{ id: 'foreign-number', name: 'Primary', isLeaf: true }] },
  ];
  const result = await h.send('ensure_color_variable', ensureArgs({ color: '#3366CC' }));
  assert.equal(result.ok, true, result.error);
  assert.equal(result.value.name, 'Color/Text/Primary'); assert.deepEqual(ensureMutations(h), []);
});

test('group leaves reported under several paths conflict unless the native name confirms one of them', async () => {
  const h = await ensureHarness(); h.collection();
  const variable = h.variable({ name: 'Primary' });
  const leaf = { id: variable.id, name: 'Primary', isLeaf: true };
  h.colors.groups = [
    { id: 'group-0-Color', name: 'Color', isLeaf: false, children: [
      { id: 'group-1-Text', name: 'Text', isLeaf: false, children: [leaf] }] },
    { id: 'group-0-Other', name: 'Other', isLeaf: false, children: [
      { id: 'group-1-Text-2', name: 'Text', isLeaf: false, children: [leaf] }] },
  ];
  assert.equal((await h.send('ensure_color_variable', ensureArgs())).code, 'CONFLICT');
  assert.deepEqual(ensureMutations(h), []);
});
test('ensure_color_variable rejects invalid arguments, missing capabilities and bounded-scan overflow before mutation', async () => {
  const h = await ensureHarness();
  for (const patch of [{ color: '#abc' }, { color: '#3366CCFF' }, { name: 'Color//Primary' }, { name: 'Color/ Primary' },
    { name: 'Primary\n' }, { collectionName: '' }, { pageId: 'page-2' }, { extra: true }, { name: 'x'.repeat(201) }]) {
    rejected(await h.send('ensure_color_variable', ensureArgs(patch)));
  }
  assert.deepEqual(ensureMutations(h), []);
  for (const method of Object.keys(h.mg.variables).filter(name => !name.startsWith('delete') && !['renameMode', 'addMode', 'setVariableValue', 'getModes'].includes(name))) {
    const current = h.mg.variables[method]; h.mg.variables[method] = undefined;
    assert.equal((await h.send('ensure_color_variable', ensureArgs())).code, 'UNSUPPORTED_CAPABILITY'); h.mg.variables[method] = current;
  }
  h.colors.variables = Array.from({ length: 10001 }, (_, index) => ({ id: `v-${index}` }));
  assert.equal((await h.send('ensure_color_variable', ensureArgs())).code, 'LIMIT_EXCEEDED');
  h.colors.variables = []; h.colors.collections = new Array(10001);
  assert.equal((await h.send('ensure_color_variable', ensureArgs())).code, 'LIMIT_EXCEEDED');
  assert.deepEqual(ensureMutations(h), []);
});

test('ensure_color_variable rechecks authorization after asynchronous reads and creation, never dispatching the next write after revocation', async () => {
  for (const stage of ['read', 'collection', 'variable']) for (const mode of ['clear', 'replace', 'page']) {
    const h = await ensureHarness();
    const revoke = async () => {
      if (mode === 'clear') await h.control('clearScope');
      if (mode === 'replace') await h.authorize({ allowResources: true, allowVariableCreation: false });
      if (mode === 'page') { h.mg.document.currentPage = h.otherPage; h.events.get('currentpagechange')(); }
    };
    if (stage === 'read') h.mg.variables.getVariables = async () => { await revoke(); return []; };
    if (stage === 'collection') h.colors.collectionHook = revoke;
    if (stage === 'variable') { h.collection(); h.colors.variableHook = revoke; }
    const result = await h.send('ensure_color_variable', ensureArgs(), `revoke-${stage}-${mode}`);
    if (stage === 'read') assert.equal(result.code, 'SCOPE_CHANGED');
    else { uncertain(result, 'SCOPE_CHANGED'); assert.equal(result.partialSideEffects.length, 1); }
    assert.equal(ensureMutations(h).length, stage === 'read' ? 0 : 1);
    assert.equal((await h.send('ensure_color_variable', ensureArgs(), `revoke-${stage}-${mode}`)).code, 'DUPLICATE_COMMAND');
  }
});

test('ensure_color_variable reports dispatched partial side effects on rejected/null/native failures without undo, deletion or replay', async () => {
  for (const stage of ['collection', 'variable']) for (const failure of ['before', 'after', 'null']) {
    const h = await ensureHarness(); if (stage === 'variable') h.collection();
    const method = stage === 'collection' ? 'createCollection' : 'createVariable', create = h.mg.variables[method];
    h.mg.variables[method] = async (...args) => {
      if (failure === 'before') { h.calls.push([method]); throw new Error('host rejected before acknowledgement'); }
      await create(...args);
      if (failure === 'after') throw new Error('host rejected after native allocation');
      return null;
    };
    const result = await h.send('ensure_color_variable', ensureArgs(), 'failed-ensure');
    uncertain(result); assert.equal(result.partialSideEffects[0].operation, method);
    assert.doesNotMatch(result.error, /host rejected after|host rejected before|partial side effects/);
    assert.equal('name' in result.partialSideEffects[0], false);
    assert.equal(ensureMutations(h).length, 1);
    assert.equal((await h.send('ensure_color_variable', ensureArgs(), 'failed-ensure')).code, 'DUPLICATE_COMMAND');
  }
});

test('ensure_color_variable refuses wrong native readback and preexisting create IDs, retaining uncertain allocations', async () => {
  for (const mode of ['variable-id', 'variable-name', 'variable-collection', 'variable-type', 'collection-id', 'collection-name', 'color', 'external', 'group', 'duplicate', 'preexisting']) {
    const h = await ensureHarness(); h.collection();
    if (mode === 'preexisting') {
      const old = h.variable({ name: 'Other' });
      h.mg.variables.createVariable = async options => { h.calls.push(['createVariable', json(options)]); return old; };
    } else h.colors.variableHook = () => {
      if (mode === 'variable-id') h.mg.variables.getVariableById = () => ({ ...h.colors.variables[0], id: 'wrong-id' });
      if (mode === 'variable-name') h.mg.variables.getVariableById = () => ({ ...h.colors.variables[0], name: 'Wrong' });
      if (mode === 'variable-collection') h.mg.variables.getVariableById = () => ({ ...h.colors.variables[0], collectionId: 'wrong-collection' });
      if (mode === 'variable-type') h.mg.variables.getVariableById = () => ({ ...h.colors.variables[0], type: 'NUMBER' });
      if (mode === 'collection-id') h.mg.variables.getCollectionById = () => ({ ...h.colors.collections[0], id: 'wrong-id' });
      if (mode === 'collection-name') h.mg.variables.getCollectionById = () => ({ ...h.colors.collections[0], name: 'Wrong' });
      if (mode === 'color') h.mg.variables.getVariableById = () => ({ ...h.colors.variables[0], modes: {} });
      if (mode === 'external') h.mg.variables.getVariableById = () => ({ ...h.colors.variables[0], isExternal: true });
      if (mode === 'group') h.group(h.colors.variables[0], 'Wrong/Primary');
      if (mode === 'duplicate') h.variable();
    };
    const result = await h.send('ensure_color_variable', ensureArgs());
    uncertain(result, 'CONFLICT'); assert.equal(ensureMutations(h).length, 1);
    assert.ok(h.colors.variables.length >= 1);
  }
});

test('ensure_color_variable retains a newly created collection when variable creation fails and reports both dispatches', async () => {
  const h = await ensureHarness();
  h.mg.variables.createVariable = async options => { h.calls.push(['createVariable', json(options)]); throw new Error('variable allocation uncertain'); };
  const result = await h.send('ensure_color_variable', ensureArgs());
  uncertain(result);
  // A host error without a code still names which native step failed, through the code that does survive.
  assert.equal(result.causeCode, 'STAGE_CREATE_VARIABLE');
  assert.deepEqual(result.partialSideEffects.map(effect => effect.operation), ['createCollection', 'createVariable']);
  assert.equal(result.partialSideEffects[0].returnedId, 'collection-1');
  assert.equal(h.colors.collections.length, 1); assert.equal(h.colors.variables.length, 0);
  assert.equal(ensureMutations(h).length, 2);
});

test('ensure_color_variable cannot enable permissions through inherited control arguments', async () => {
  const h = harness(); await h.ready;
  const scope = (await h.send('canvas_context', {})).value.scope;
  delete scope.allowVariableCreation; delete scope.allowResources; delete scope.allowVariableDeletion;
  const args = Object.assign(Object.create({ allowVariableCreation: true, allowResources: true, allowVariableDeletion: true }), scope);
  const result = await h.control('setScope', args);
  assert.equal(result.ok, true, result.error);
  assert.equal(result.value.allowVariableCreation, false); assert.equal(result.value.allowResources, false);
  assert.equal(result.value.allowVariableDeletion, false);
});

test('ensure_color_variable bounds native group tree width and depth before writes', async () => {
  const h = await ensureHarness(); h.collection();
  h.colors.groups = new Array(10001);
  assert.equal((await h.send('ensure_color_variable', ensureArgs())).code, 'LIMIT_EXCEEDED');
  let tree = [];
  for (let index = 0; index < 34; index++) tree = [{ id: `g-${index}`, name: 'G', isLeaf: false, children: tree }];
  h.colors.groups = tree;
  assert.equal((await h.send('ensure_color_variable', ensureArgs())).code, 'LIMIT_EXCEEDED');
  assert.deepEqual(ensureMutations(h), []);
});

test('read-only exact token lookup returns semantic identity, not guesses for aliases or modes', async () => {
  const h = await ensureHarness({ readOnly: true, allowVariableCreation: false }), c = h.collection(), v = h.variable();
  h.group(v);
  const read = () => h.send('list_resources', { kind: 'color', variableId: v.id });
  assert.deepEqual((await read()).value, { kind: 'color', name: 'Color/Text/Primary', variableId: v.id, collectionName: c.name, collectionId: c.id, color: '#3366CC' });
  v.modes[c.modes[0].id][0].reference = 'alias-id'; assert.equal((await read()).value.color, null);
  c.modes.push({ id: 'night', name: 'Night', collectionId: c.id });
  const multi = (await read()).value;
  assert.equal(multi.color, undefined);
  assert.deepEqual(multi.modes, [{ name: 'Mode 1', color: null }, { name: 'Night', color: null }]);
  assert.equal((await h.send('list_resources', { kind: 'color', variableId: v.id, query: 'Primary' })).code, 'INVALID_ARGUMENT');
  assert.deepEqual(ensureMutations(h), []);
});

test('page-scope explicit current page ID does not depend on page node lookup', async () => {
  const h = harness(); await h.ready; await h.authorize({ kind: 'page', rootId: h.page.id });
  const lookup = h.mg.getNodeById; h.mg.getNodeById = id => id === h.page.id ? null : lookup(id);
  const r = await h.send('get_node_tree', { pageId: h.page.id, nodeId: h.page.id, depth: 0 });
  assert.equal(r.ok, true, r.error); assert.equal(r.value.root.id, h.page.id);
});

test('ensure verifies fresh collection and scoped mode IDs instead of a partial creation receipt', async () => {
  const h = await ensureHarness(), create = h.mg.variables.createCollection;
  h.mg.variables.createCollection = async name => { const c = await create(name); delete c.modes[0].collectionId; return { ...c, modes: [] }; };
  h.mg.variables.getModes = id => { assert.equal(id, h.colors.collections[0].id); return h.colors.collections[0].modes; };
  const r = await h.send('ensure_color_variable', ensureArgs()); assert.equal(r.ok, true, r.error); assert.equal(r.value.result, 'created');
  for (const modes of [[], [{ id: 'mismatch' }], [{ id: 'a' }, { id: 'b' }], [{ ...h.colors.collections[0].modes[0], collectionId: 'other' }]]) {
    h.mg.variables.getModes = () => modes;
    assert.equal((await h.send('ensure_color_variable', ensureArgs())).code, 'UNSUPPORTED_CAPABILITY');
  }
  assert.equal(h.calls.filter(c => c[0] === 'createVariable').length, 1);
});

test('creation receipt without parseable raw COLOR is confirmed from the fresh native read', async () => {
  const h = await ensureHarness(), create = h.mg.variables.createVariable;
  h.mg.variables.createVariable = async options => {
    const v = await create(options);
    return { id: v.id, name: v.name, type: v.type, collectionId: v.collectionId };
  };
  const r = await h.send('ensure_color_variable', ensureArgs());
  assert.equal(r.ok, true, r.error); assert.equal(r.value.result, 'created');
  assert.equal(r.value.variableId, h.colors.variables[0].id);
});

test('created variable whose authoritative color differs stays unconfirmed with side effects', async () => {
  const h = await ensureHarness();
  h.colors.variableHook = () => { h.colors.variables.at(-1).modes[h.colors.collections[0].modes[0].id][0].floatData = [1, 0, 0, 1]; };
  const r = await h.send('ensure_color_variable', ensureArgs());
  uncertain(r, 'CONFLICT'); assert.equal(r.partialSideEffects.at(-1).operation, 'createVariable');
  assert.equal(h.calls.filter(c => c[0] === 'createVariable').length, 1);
});

function variableHost(h) {
  const state = h.colors, layerModes = h.layerModes = new Map();
  const modesOf = id => state.collections.find(collection => collection.id === id)?.modes ?? [];
  const numberTargets = {
    paddingProperty: { all: ['paddingTop', 'paddingRight', 'paddingBottom', 'paddingLeft'], topBottom: ['paddingTop', 'paddingBottom'],
      leftRight: ['paddingLeft', 'paddingRight'], top: ['paddingTop'], right: ['paddingRight'], bottom: ['paddingBottom'], left: ['paddingLeft'] },
    radiusProperty: { all: ['topLeftRadius', 'topRightRadius', 'bottomRightRadius', 'bottomLeftRadius'], topLeft: ['topLeftRadius'],
      topRight: ['topRightRadius'], bottomRight: ['bottomRightRadius'], bottomLeft: ['bottomLeftRadius'] },
    strokeProperty: { all: ['strokeWeight'], top: ['strokeTopWeight'] },
  };
  Object.assign(h.mg.variables, {
    getModes(id) { h.calls.push(['getModes', id]); return modesOf(id); },
    async renameMode(id, modeId, mode) {
      h.calls.push(['renameMode', id, modeId, mode]);
      const entry = modesOf(id).find(value => value.id === modeId);
      if (!entry) throw new Error('mock mode not found');
      entry.name = mode;
    },
    async addMode(id, name) {
      h.calls.push(['addMode', id, name]);
      const collection = state.collections.find(value => value.id === id);
      const mode = { id: `${id}-mode-${collection.modes.length + 1}`, name, collectionId: id };
      collection.modes.push(mode);
      return mode;
    },
    async setVariableValue(options) {
      h.calls.push(['setVariableValue', json(options)]);
      const variable = state.variables.find(value => value.id === options.id);
      variable.modes[options.modeId] = variable.type === 'COLOR'
        ? [{ modeId: options.modeId, floatData: [options.value.r, options.value.g, options.value.b, options.value.a] }]
        : [options.value];
      return variable;
    },
    async setVariableReferenceInLayer(options) {
      h.calls.push(['setVariableReferenceInLayer', json(options)]);
      const variable = state.variables.find(value => value.id === options.id);
      const collection = state.collections.find(value => value.id === variable.collectionId);
      const mode = collection.modes[0], value = variable.modes[mode.id]?.[0];
      const layer = h.mg.getNodeById(options.layerId);
      const fields = numberTargets.paddingProperty[options.paddingProperty] ?? numberTargets.radiusProperty[options.radiusProperty]
        ?? numberTargets.strokeProperty[options.strokeProperty];
      if (fields) for (const field of fields) layer[field] = value;
      if (options.dimensionProperty) layer[options.dimensionProperty] = value;
      if (options.baseProperty === 'opacity') layer.opacity = value;
      if (options.baseProperty === 'visible') layer.isVisible = value;
      if (options.effectProperty === 'blur') layer.effects[options.index].radius = value;
      if (options.effectProperty === 'x') layer.effects[options.index].offset.x = value;
      if (options.textProperty) for (const segment of layer.textStyles) {
        if (options.textProperty === 'fontSize') segment.textStyle.fontSize = value;
        if (options.textProperty === 'fontWeight') segment.textStyle.fontWeight = value;
        if (options.textProperty === 'letterSpacing') segment.textStyle.letterSpacing = { value, unit: 'PIXELS' };
        if (options.textProperty === 'lineHeight') segment.textStyle.lineHeightByPx = value;
      }
      layerModes.set(options.layerId, [{ collectionId: variable.collectionId, modeId: mode.id, modeName: mode.name, isExplicit: false, parentModeId: mode.id }]);
    },
    getLayerVariableModes(layerId) { h.calls.push(['getLayerVariableModes', layerId]); return layerModes.get(layerId) ?? []; },
    getLayerVariableValue(variableId, layerId) {
      h.calls.push(['getLayerVariableValue', variableId, layerId]);
      const variable = state.variables.find(value => value.id === variableId);
      const bound = (layerModes.get(layerId) ?? []).find(entry => entry.collectionId === variable.collectionId);
      if (!bound) throw new Error('mock layer does not use this collection');
      return { status: 'resolved', value: variable.modes[bound.modeId][0], resolvedModeId: bound.modeId, resolvedVia: [variableId] };
    },
    setPageVariableMode(collectionId, modeId, pageId) {
      h.calls.push(['setPageVariableMode', collectionId, modeId, pageId]);
      const modeName = modesOf(collectionId).find(mode => mode.id === modeId)?.name;
      for (const [layerId, entries] of layerModes) {
        layerModes.set(layerId, entries.map(entry => entry.collectionId === collectionId
          ? { ...entry, modeId, parentModeId: modeId, modeName } : entry));
      }
    },
  });
  return h;
}

test('ensure_number_variable creates, reuses and refuses conflicting local NUMBER tokens', async () => {
  const h = variableHost(await ensureHarness());
  const args = { pageId: 'page-1', collectionName: 'Semantic', name: 'Space/Section', value: 24 };
  const created = await h.send('ensure_number_variable', args, 'number-create');
  assert.equal(created.ok, true, created.error);
  assert.deepEqual(created.value, { result: 'created', variableId: 'variable-1', collectionId: 'collection-1', name: 'Space/Section', value: 24 });
  assert.deepEqual(h.calls.filter(call => call[0] === 'createVariable').at(-1)[1],
    { name: 'Space/Section', type: 'NUMBER', collectionId: 'collection-1', value: 24 });
  const reused = await h.send('ensure_number_variable', args);
  assert.equal(reused.ok, true, reused.error); assert.equal(reused.value.result, 'reused');
  assert.equal((await h.send('ensure_number_variable', { ...args, value: 25 })).code, 'CONFLICT');
  assert.equal((await h.send('ensure_number_variable', { ...args, value: -1 })).code, 'CONFLICT');
  assert.equal(h.calls.filter(call => call[0] === 'createVariable').length, 1);
  assert.equal((await h.send('ensure_number_variable', { pageId: 'page-1', collectionName: 'Semantic', name: 'Space/Section' })).code, 'INVALID_ARGUMENT');
});
test('ensure_number_variable re-reads documented values when a fresh variable still resolves as unresolved', async () => {
  const h = variableHost(await ensureHarness());
  const original = h.mg.variables.getVariables; let stale = 2;
  h.mg.variables.getVariables = options => {
    const result = original(options);
    if (options?.resolve && stale > 0) {
      stale--;
      for (const variable of result) {
        for (const modeId of Object.keys(variable.resolvedValues ?? {})) variable.resolvedValues[modeId] = { status: 'unresolved' };
      }
    }
    return result;
  };
  const created = await h.send('ensure_number_variable', { pageId: 'page-1', collectionName: 'Semantic', name: 'Space/Card', value: 16 }, 'number-lag');
  assert.equal(created.ok, true, created.error);
  assert.equal(created.value.result, 'created');
  assert.equal(stale, 0);
});


test('ensure_color_variable builds exact multi-mode collections and reuses them per mode', async () => {
  const h = variableHost(await ensureHarness());
  const args = { pageId: 'page-1', collectionName: 'Theme', name: 'Surface/Base',
    modes: [{ name: 'Light', color: '#FFFFFF' }, { name: 'Dark', color: '#111111' }] };
  const created = await h.send('ensure_color_variable', args, 'theme-create');
  assert.equal(created.ok, true, created.error);
  assert.deepEqual(created.value.modes.map(entry => [entry.name, entry.color]), [['Light', '#FFFFFF'], ['Dark', '#111111']]);
  assert.deepEqual(h.calls.filter(call => ['createCollection', 'renameMode', 'addMode', 'createVariable', 'setVariableValue'].includes(call[0])).map(call => call[0]),
    ['createCollection', 'renameMode', 'addMode', 'createVariable', 'setVariableValue', 'setVariableValue']);
  assert.deepEqual(h.colors.collections[0].modes.map(mode => mode.name), ['Light', 'Dark']);
  const reused = await h.send('ensure_color_variable', args);
  assert.equal(reused.ok, true, reused.error); assert.equal(reused.value.result, 'reused');
  assert.equal((await h.send('ensure_color_variable', { ...args, modes: [{ name: 'Light', color: '#FFFFFF' }, { name: 'Dark', color: '#000000' }] })).code, 'CONFLICT');
  assert.equal((await h.send('ensure_color_variable', { ...args, modes: [{ name: 'Light', color: '#FFFFFF' }, { name: 'Night', color: '#000000' }] })).code, 'CONFLICT');
  // A single color cannot describe both native modes; the caller is told to pass them instead of being told the host
  // cannot do multi-mode at all.
  const vague = await h.send('ensure_color_variable', { pageId: 'page-1', collectionName: 'Theme', name: 'Other/Token', color: '#123456' });
  assert.equal(vague.code, 'INVALID_ARGUMENT'); assert.match(vague.error, /native modes \(Light, Dark\)/);
  assert.equal(h.calls.filter(call => call[0] === 'createVariable').length, 1);
});

test('multi-mode numbers stay independent per mode and are never merged by value', async () => {
  const h = variableHost(await ensureHarness());
  const args = { pageId: 'page-1', collectionName: 'Theme', name: 'Space/Panel',
    modes: [{ name: 'Light', value: 16 }, { name: 'Dark', value: 8 }] };
  const created = await h.send('ensure_number_variable', args, 'number-modes');
  assert.equal(created.ok, true, created.error);
  assert.deepEqual(created.value.modes.map(entry => [entry.name, entry.value]), [['Light', 16], ['Dark', 8]]);
  const collection = h.colors.collections[0];
  assert.equal(h.colors.variables[0].modes[collection.modes[1].id][0], 8);
  const reused = await h.send('ensure_number_variable', args);
  assert.equal(reused.value.result, 'reused');
  assert.equal((await h.send('ensure_number_variable', { ...args, modes: [{ name: 'Light', value: 16 }, { name: 'Dark', value: 12 }] })).code, 'CONFLICT');
  assert.equal((await h.send('ensure_number_variable', { pageId: 'page-1', collectionName: 'Theme', name: 'Space/Panel', value: 16 })).code, 'INVALID_ARGUMENT');
  const reversed = await h.send('ensure_number_variable', { ...args, name: 'OrderCheck', modes: [{ name: 'Dark', value: 41 }, { name: 'Light', value: 17 }] });
  assert.equal(reversed.ok, true, reversed.error);
  const stored = h.colors.variables.find(v => v.id === reversed.value.variableId);
  assert.deepEqual(collection.modes.map(m => [m.name, stored.modes[m.id][0]]), [['Light', 17], ['Dark', 41]]);
  const incomplete = await h.send('ensure_number_variable', { ...args, name: 'MustNotExist', modes: [{ name: 'Dark', value: 4 }] });
  assert.equal(incomplete.code, 'CONFLICT'); assert.equal(h.colors.variables.length, 2);
  const single = await h.send('ensure_number_variable', { ...args, collectionName: 'One', name: 'Pad', modes: [{ name: 'Light', value: 8 }] });
  assert.equal(single.ok, true, single.error); assert.equal(h.colors.collections[1].modes[0].name, 'Light');
});

test('bind_number_variable binds documented numeric targets and verifies the layer readback', async () => {
  const h = variableHost(await ensureHarness()), collection = h.collection();
  const variable = h.variable({ name: 'Space/Pad', type: 'NUMBER', modes: { [collection.modes[0].id]: [16] } });
  const frame = h.node('FRAME', 'frame-pad'); h.page.appendChild(frame);
  frame.flexMode = 'VERTICAL';
  for (const side of ['paddingTop', 'paddingRight', 'paddingBottom', 'paddingLeft']) frame[side] = 4;
  const tree = await h.send('get_node_tree', { pageId: 'page-1', nodeId: frame.id, depth: 0 });
  assert.equal(tree.ok, true, tree.error);
  const bound = await h.send('bind_number_variable', { pageId: 'page-1', id: frame.id, variableId: variable.id, target: 'padding:all' }, 'bind-padding');
  assert.equal(bound.ok, true, bound.error);
  assert.deepEqual(h.calls.filter(call => call[0] === 'setVariableReferenceInLayer').at(-1)[1], { id: variable.id, layerId: frame.id, paddingProperty: 'all' });
  assert.equal(bound.value.value, 16); assert.equal(bound.value.target, 'padding:all'); assert.equal(bound.value.modeId, collection.modes[0].id);
  assert.equal(bound.value.verifiedBy, 'property-value-change');
  const renamed = h.node('FRAME', 'frame-renamed'); h.page.appendChild(renamed);
  renamed.name = 'Renamed before the command'; renamed.flexMode = 'VERTICAL';
  for (const side of ['paddingTop', 'paddingRight', 'paddingBottom', 'paddingLeft']) renamed[side] = 4;
  const rebound = await h.send('bind_number_variable', { pageId: 'page-1', id: renamed.id, variableId: variable.id, target: 'padding:all' }, 'bind-rebind');
  assert.equal(rebound.ok, true, rebound.error); assert.equal(renamed.name, 'Renamed before the command');
  assert.equal(renamed.paddingTop, 16);
  const textTarget = await h.send('bind_number_variable', { pageId: 'page-1', id: frame.id, variableId: variable.id, target: 'fontSize' }, 'bind-text');
  assert.equal(textTarget.code, 'INVALID_ARGUMENT');
  const unknown = await h.send('bind_number_variable', { pageId: 'page-1', id: frame.id, variableId: variable.id, target: 'gap' }, 'bind-gap');
  assert.equal(unknown.code, 'INVALID_ARGUMENT');
  // A host value that disagrees with the bound layer property is never reported as success.
  const mismatch = variableHost(await ensureHarness()), other = mismatch.collection();
  const drifting = mismatch.variable({ name: 'Space/Pad', type: 'NUMBER', modes: { [other.modes[0].id]: [16] } });
  const shifted = mismatch.node('FRAME', 'frame-shifted'); mismatch.page.appendChild(shifted);
  shifted.flexMode = 'VERTICAL';
  for (const side of ['paddingTop', 'paddingRight', 'paddingBottom', 'paddingLeft']) shifted[side] = 16;
  mismatch.mg.variables.getLayerVariableValue = () => ({ status: 'resolved', value: 30, resolvedModeId: other.modes[0].id, resolvedVia: [drifting.id] });
  uncertain(await mismatch.send('bind_number_variable', { pageId: 'page-1', id: shifted.id, variableId: drifting.id, target: 'padding:all' }, 'bind-mismatch'));
});

test('set_variable_mode switches only the page mode and confirms it through the probe layer', async () => {
  const h = variableHost(await ensureHarness()), collection = h.collection('Theme');
  collection.modes.push({ id: 'dark', name: 'Dark', collectionId: collection.id });
  h.variable({ name: 'Surface/Base', collectionId: collection.id, modes: { [collection.modes[0].id]: [{ floatData: [1, 1, 1, 1] }] } });
  const probe = h.node('RECTANGLE', 'probe-rect'); h.page.appendChild(probe);
  h.layerModes.set(probe.id, [{ collectionId: collection.id, modeId: collection.modes[0].id, modeName: 'Mode 1', isExplicit: false, parentModeId: collection.modes[0].id }]);
  const switched = await h.send('set_variable_mode', { pageId: 'page-1', collectionName: 'Theme', modeName: 'Dark', probeLayerId: probe.id }, 'switch-mode');
  assert.equal(switched.ok, true, switched.error);
  assert.equal(switched.value.modeId, 'dark'); assert.equal(switched.value.verifiedBy, 'layer-mode-readback'); assert.equal(switched.value.previousModeId, collection.modes[0].id);
  assert.deepEqual(h.calls.filter(call => call[0] === 'setPageVariableMode').at(-1), ['setPageVariableMode', collection.id, 'dark', 'page-1']);
  const plain = await h.send('set_variable_mode', { pageId: 'page-1', collectionName: 'Theme', modeName: 'Dark' });
  assert.equal(plain.value.verifiedBy, 'native-sync-call');
  assert.equal((await h.send('set_variable_mode', { pageId: 'page-1', collectionName: 'Theme', modeName: 'Missing' })).code, 'RESOURCE_NOT_FOUND');
  assert.equal((await h.send('set_variable_mode', { pageId: 'page-1', collectionName: 'Absent', modeName: 'Dark' })).code, 'RESOURCE_NOT_FOUND');
  const unusedProbe = h.node('RECTANGLE', 'probe-unused'); h.page.appendChild(unusedProbe);
  assert.equal((await h.send('set_variable_mode', { pageId: 'page-1', collectionName: 'Theme', modeName: 'Dark', probeLayerId: unusedProbe.id })).code, 'UNSUPPORTED_CAPABILITY');
});

async function batchArgs(h, nodes, patch) {
  const entries = [];
  for (const node of nodes) entries.push({ id: node.id });
  return { pageId: h.page.id, nodes: entries, patch };
}

test('update_nodes applies one patch to explicit ids and reads every entry back', async () => {
  const h = harness();
  const a = h.mg.createRectangle(), b = h.mg.createRectangle();
  const result = await h.send('update_nodes', await batchArgs(h, [a, b], { fill: '#112233', opacity: 0.5 }));
  assert.equal(result.ok, true, result.error);
  assert.equal(result.value.status, 'completed');
  assert.deepEqual(result.value.results.map(item => item.status), ['applied', 'applied']);
  assert.deepEqual(result.value.results.map(item => item.id), [a.id, b.id]);
  for (const node of [a, b]) {
    assert.equal(node.opacity, 0.5);
    assert.equal(node.fills[0].type, 'SOLID'); assert.equal(node.fills[0].color.g, 0x22 / 255);
  }
  assert.equal(result.value.results[0].node.id, a.id);
  assert.equal(h.calls.some(call => call[0] === 'commitUndo'), false);
});

test('update_nodes preflight rejects an unsupported property and duplicates with zero writes', async () => {
  const h = harness();
  const a = h.mg.createRectangle(), b = h.mg.createRectangle();
  const renamed = await h.send('update_nodes', await batchArgs(h, [a, b], { name: 'Renamed' }));
  assert.equal(renamed.ok, true, renamed.error);
  assert.deepEqual([a.name, b.name], ['Renamed', 'Renamed']);
  const title = h.mg.createText();
  const before = title.characters;
  const invalid = await h.send('update_nodes', await batchArgs(h, [a, title], { text: 'Batch' }));
  assert.equal(invalid.code, 'INVALID_ARGUMENT'); assert.match(invalid.error, /patch\.text/);
  assert.equal(title.characters, before); assert.equal(a.name, 'Renamed');
  const duplicated = await batchArgs(h, [a], { name: 'Again' });
  duplicated.nodes.push({ ...duplicated.nodes[0] });
  const duplicate = await h.send('update_nodes', duplicated);
  assert.match(duplicate.error, /duplicates/);
  assert.equal(a.name, 'Renamed');
});

test('update_nodes refuses read-only scopes, out-of-scope ids and component subtrees', async () => {
  const h = harness(); await h.ready;
  const rect = h.mg.createRectangle();
  const args = await batchArgs(h, [rect], { name: 'No' });
  await h.authorize({ readOnly: true });
  assert.equal((await h.send('update_nodes', args)).code, 'READ_ONLY');
  assert.equal(rect.name, 'RECTANGLE');

  const local = harness(); await local.ready;
  const frame = local.mg.createFrame(), inside = local.mg.createRectangle(), outside = local.mg.createRectangle();
  frame.appendChild(inside);
  const entries = [];
  for (const node of [outside, inside]) entries.push({ id: node.id });
  await local.authorize({ kind: 'frame', rootId: frame.id });
  assert.equal((await local.send('update_nodes', { pageId: local.page.id, nodes: entries, patch: { name: 'No' } })).code, 'OUTSIDE_SCOPE');
  assert.equal(inside.name, 'RECTANGLE'); assert.equal(outside.name, 'RECTANGLE');

  await local.authorize();
  const component = local.node('COMPONENT'); local.page.appendChild(component); component.children = [];
  const leaf = local.node('RECTANGLE'); component.children.push(leaf); leaf.parent = component;
  const ordinary = local.mg.createRectangle();
  const target = { pageId: local.page.id, nodes: [{ id: ordinary.id },
    { id: leaf.id }], patch: { name: 'No' } };
  const rejectedBatch = await local.send('update_nodes', target);
  assert.equal(rejectedBatch.ok, false); assert.match(rejectedBatch.error, /components|instances/);
  assert.equal(leaf.name, 'RECTANGLE'); assert.equal(ordinary.name, 'RECTANGLE');
});

test('update_nodes stops at the first native failure without rollback or replay', async () => {
  const h = harness();
  const frame = h.mg.createFrame(), second = h.mg.createFrame();
  h.controls.layoutFieldFailure = 'itemSpacing';
  const result = await h.send('update_nodes', await batchArgs(h, [frame, second], { opacity: 0.5, layout: { flexMode: 'VERTICAL', itemSpacing: 8 } }));
  assert.equal(result.ok, true, result.error);
  assert.equal(result.value.status, 'stopped'); assert.equal(result.value.code, 'RESULT_UNCONFIRMED');
  assert.equal(result.value.resultConfirmed, false); assert.equal(result.value.safeToRetry, false);
  assert.deepEqual(result.value.results.map(item => item.status), ['result_unconfirmed', 'not_executed']);
  assert.match(result.value.results[0].error, /setter failed/);
  assert.equal(frame.opacity, 0.5); assert.equal(second.opacity, 1);
  assert.equal(h.calls.some(call => call[0] === 'triggerUndo'), false);
  assert.equal((await h.send('update_nodes', await batchArgs(h, [second], { name: 'Again' }))).ok, true);

  const clean = harness();
  const c = clean.mg.createRectangle(), d = clean.mg.createRectangle();
  clean.controls.resizeError = true;
  const untouched = await clean.send('update_nodes', await batchArgs(clean, [c, d], { width: 200 }));
  assert.deepEqual(untouched.value.results.map(item => item.status), ['not_executed', 'not_executed']);
  assert.equal(untouched.value.code, 'WRITE_FAILED'); assert.equal(untouched.value.safeToRetry, true);
  assert.deepEqual([c.width, d.width], [100, 100]);
});
test('locate_node requires viewport capability and leaves page, selection and document data unchanged', async () => {
  const h = harness(), target = h.node('RECTANGLE', 'target');
  h.page.appendChild(target);
  const selection = [...h.page.selection], page = h.mg.document.currentPage, position = [target.x, target.y];
  const missing = await h.control('inspect');
  assert.equal(missing.value.capabilities.viewportLocate, false);
  const unsupported = await h.send('locate_node', { pageId: h.page.id, nodeId: target.id });
  rejected(unsupported); assert.equal(unsupported.code, 'UNSUPPORTED_CAPABILITY');
  let calls = 0;
  h.mg.viewport = { scrollAndZoomIntoView(nodes) { calls++; assert.equal(nodes.length, 1); assert.equal(nodes[0], target); } };
  assert.equal((await h.control('inspect')).value.capabilities.viewportLocate, true);
  await h.authorize({ readOnly: true });
  const args = { pageId: h.page.id, nodeId: target.id };
  const first = await h.send('locate_node', args);
  assert.equal(first.ok, true); assert.deepEqual(first.value, { pageId: h.page.id, id: target.id, located: true });
  const second = await h.send('locate_node', args);
  assert.deepEqual(second.value, first.value); assert.equal(calls, 2);
  assert.equal(h.mg.document.currentPage, page); assert.deepEqual(h.page.selection, selection);
  assert.deepEqual([target.x, target.y], position);
});

test('locate_node rejects nodes outside the authorized frame and on another page', async () => {
  const h = harness(); await h.ready;
  const root = h.mg.createFrame(), outside = h.mg.createRectangle(), other = h.node('RECTANGLE', 'other-page-node');
  h.mg.viewport = { scrollAndZoomIntoView() {} };
  h.otherPage.appendChild(other);
  await h.authorize({ kind: 'frame', rootId: root.id });
  rejected(await h.send('locate_node', { pageId: h.page.id, nodeId: outside.id }), /outside the authorized frame/);
  rejected(await h.send('locate_node', { pageId: h.page.id, nodeId: other.id }), /outside the authorized page/);
  rejected(await h.send('locate_node', { pageId: h.otherPage.id, nodeId: other.id }), /pageId must identify the current page/);
});

test('ignored ordinary updates and rejected structural writes never undo earlier work', async () => {
  const h = harness(), frame = h.mg.createFrame(), rect = h.mg.createRectangle();
  const prior = h.mg.createRectangle(); prior.name = 'committed';
  h.mg.triggerUndo = () => { prior.name = 'undone'; };
  h.controls.resizeError = true;
  rejected(await h.send('update_node', { pageId: h.page.id, id: rect.id, patch: { width: 160 } }), /resize failed/);
  frame.insertChild = () => { throw Error('rejected before moving'); };
  rejected(await h.send('edit_structure', await structureArgs(h, rect, 'move', frame)), /rejected before moving/);
  assert.equal(prior.name, 'committed'); assert.equal(rect.parent, h.page);
});

test('a batch reports every applied entry and refuses to replay the same command id', async () => {
  const h = harness(), frame = h.mg.createFrame(), child = h.mg.createRectangle();
  frame.appendChild(child);
  const args = await batchArgs(h, [child, frame], { name: 'changed' });
  const result = await h.send('update_nodes', args, 'batch-once');
  assert.equal(result.ok, true, result.error); assert.equal(result.value.status, 'completed');
  assert.deepEqual(result.value.results.map(r => r.status), ['applied', 'applied']);
  assert.equal(child.name, 'changed'); assert.equal(frame.name, 'changed');
  const replay = await h.send('update_nodes', args, 'batch-once');
  assert.equal(replay.code, 'DUPLICATE_COMMAND');
  assert.deepEqual([child.name, frame.name], ['changed', 'changed']);
});

test('create_design refuses frames beneath a component or instance even above the authorized root', async () => {
  for (const type of ['COMPONENT', 'INSTANCE']) {
    const h = harness(); await h.ready;
    const definition = h.node(type), frame = h.mg.createFrame(); h.page.appendChild(definition);
    h.page.children = h.page.children.filter(n => n !== frame); definition.children = [frame]; frame.parent = definition;
    for (const scope of [{}, {kind:'frame', rootId:frame.id}]) {
      await h.authorize(scope);
      const size = h.nodes.size;
      rejected(await h.send('create_design', { ...design([rect()]), parentId: frame.id }), /components|instances/);
      assert.equal(h.nodes.size, size); assert.equal(frame.children.length, 0);
    }
  }
});

test('page effects require page scope and deletion has a separate opt-in at the host', async () => {
  const h = harness(); await h.ready;
  const frame = h.mg.createFrame();
  await h.authorize({ kind: 'frame', rootId: frame.id, allowResources: true, allowVariableDeletion: true });
  assert.equal((await h.send('canvas_context', {})).value.scope.allowVariableDeletion, false);
  for (const tool of ['set_variable_mode', 'delete_variable']) assert.equal((await h.send(tool, {})).code, 'PAGE_SCOPE_REQUIRED');
  await h.authorize({allowResources: true, allowVariableCreation: true});
  assert.equal((await h.send('delete_variable', {})).code, 'VARIABLE_DELETION_DISABLED');
});

test('numeric binding re-reads the live proxy, tolerates managed reflow and child edits, and refuses unrelated layer changes or unprovable equal values', async () => {
  for (const scenario of ['reflow', 'proxy', 'other-padding', 'child-name', 'absolute-child', 'equal']) {
    const h = variableHost(await ensureHarness()), collection = h.collection();
    const variable = h.variable({ type: 'NUMBER', name: 'QA', modes: { [collection.modes[0].id]: [8] } });
    const frame = h.mg.createFrame(), child = h.mg.createRectangle(); frame.appendChild(child);
    frame.flexMode = 'HORIZONTAL'; frame.paddingTop = scenario === 'equal' ? 8 : 4;
    child.layoutPositioning = scenario === 'absolute-child' ? 'ABSOLUTE' : 'AUTO'; child.y = frame.paddingTop;
    const base = h.mg.variables.setVariableReferenceInLayer;
    h.mg.variables.setVariableReferenceInLayer = async options => {
      if (scenario === 'equal') {
        h.layerModes.set(frame.id, [{ collectionId: collection.id, modeId: collection.modes[0].id }]);
        return; // Another property on this layer already uses the collection; this setter did nothing.
      }
      if (scenario === 'proxy') {
        const replacement = h.node('FRAME', frame.id); replacement.parent = h.page;
        h.page.children[h.page.children.indexOf(frame)] = replacement;
        Object.assign(replacement, {name: frame.name, x: frame.x, y: frame.y, flexMode: 'HORIZONTAL', paddingTop: 4, children: [child]}); child.parent = replacement;
      }
      await base(options); child.y = 8;
      if (scenario === 'child-name') child.name = 'user edit';
      if (scenario === 'other-padding') frame.paddingRight = 7;
    };
    const result = await h.send('bind_number_variable', { pageId: h.page.id, id: frame.id, variableId: variable.id, target: 'padding:top' });
    if (['reflow', 'proxy', 'child-name', 'absolute-child'].includes(scenario)) { assert.equal(result.ok, true, result.hint); assert.equal(result.value.node.layout.paddingTop, 8); }
    else uncertain(result, scenario === 'equal' ? 'UNSUPPORTED_CAPABILITY' : 'CONFLICT');
  }
});

test('a host that refuses a property before mutating is a definite failure, not an unconfirmed write', async () => {
  // A scope violation arrives as an uncoded throw and leaves the property untouched: nothing was written, so the caller is
  // not sent to audit a receipt. An uncoded throw that happens after the value moved must still stay unconfirmed.
  const numeric = variableHost(await ensureHarness()), collection = numeric.collection();
  const variable = numeric.variable({ type: 'NUMBER', name: 'Scope/Refused', modes: { [collection.modes[0].id]: [16] } });
  const frame = numeric.mg.createFrame(); frame.flexMode = 'VERTICAL'; frame.paddingTop = 4;
  numeric.mg.variables.setVariableReferenceInLayer = async () => { throw Error('Variable "space/middle" scope does not support this property'); };
  const refused = await numeric.send('bind_number_variable', { pageId: numeric.page.id, id: frame.id, variableId: variable.id, target: 'padding:top' });
  assert.equal(refused.ok, false);
  assert.equal(refused.code, 'UNSUPPORTED_CAPABILITY', refused.hint);
  assert.notEqual(refused.resultConfirmed, false, 'a provable no-op is never reported as an unconfirmed write');
  assert.match(refused.error, /refused by the host/); assert.match(refused.hint, /scope does not support this property/);
  assert.equal(frame.paddingTop, 4);
  numeric.mg.variables.setVariableReferenceInLayer = async () => { frame.paddingTop = 8; throw Error('sandbox aborted after the write'); };
  uncertain(await numeric.send('bind_number_variable', { pageId: numeric.page.id, id: frame.id, variableId: variable.id, target: 'padding:top' }));

  const colors = await resourceHarness(), layer = await colorTarget(colors);
  colors.mg.variables.setVariableReferenceInLayer = async () => { throw Error('Variable "Brand" scope does not support this property'); };
  const colorRefused = await colors.send('bind_color_variable', await colorArgs(colors, layer));
  assert.equal(colorRefused.code, 'UNSUPPORTED_CAPABILITY', colorRefused.hint);
  assert.notEqual(colorRefused.resultConfirmed, false);
  assert.equal(layer.fills[1].colorStyleId, undefined, 'the refused fill keeps no reference');
});

test('mode setup failure identifies the stage without claiming a variable was dispatched', async () => {
  const h = variableHost(await ensureHarness());
  h.mg.variables.renameMode = () => { throw Error('mode index unavailable'); };
  const result = await h.send('ensure_number_variable', { pageId: h.page.id, collectionName: 'New', name: 'Pad', modes: [{name: 'Light', value: 8}] });
  uncertain(result, 'STAGE_CONFIGURE_MODES'); assert.match(result.hint, /^configureModes:/);
  assert.deepEqual(result.partialSideEffects.map(e => e.operation), ['createCollection', 'renameMode']);
  assert.equal(h.colors.variables.length, 0);
});

test('command receipts answer "did it land?" from local storage without running the command again', async () => {
  const h = harness();
  const first = await h.send('canvas_context', {}, 'cmd-a');
  assert.equal(first.ok, true, first.error);
  const found = await h.send('get_command_receipt', { commandId: 'cmd-a' }, 'cmd-b');
  assert.equal(found.ok, true, found.error);
  assert.equal(found.value.found, true);
  assert.equal(found.value.commandId, 'cmd-a');
  assert.equal(found.value.receipt.commandId, 'cmd-a');
  assert.equal(found.value.receipt.tool, 'canvas_context');
  assert.equal(found.value.receipt.status, 'completed');
  assert.equal(found.value.receipt.result.pageId, h.mg.document.currentPage.id);
  const stored = await h.mg.clientStorage.getAsync('canvas-bridge-receipts');
  assert.deepEqual(json(stored.map(entry => entry.commandId)), ['cmd-a'], 'a lookup must not add a receipt of its own');
  const unknown = await h.send('get_command_receipt', { commandId: 'cmd-missing' }, 'cmd-c');
  assert.equal(unknown.value.found, false);
  assert.equal(unknown.value.status, 'unknown');
  const invalid = await h.send('get_command_receipt', {}, 'cmd-d');
  assert.equal(invalid.ok, false);
  assert.equal(invalid.code, 'INVALID_ARGUMENT');

  const failed = await h.send('update_node', { pageId: h.mg.document.currentPage.id, id: 'node-missing', patch: { name: 'x' } }, 'cmd-e');
  assert.equal(failed.ok, false);
  const failureReceipt = await h.send('get_command_receipt', { commandId: 'cmd-e' }, 'cmd-f');
  assert.equal(failureReceipt.value.receipt.status, 'failed');
  assert.equal(failureReceipt.value.receipt.result.code, failed.code);
  assert.equal(failureReceipt.value.receipt.result.safeToRetry, failed.safeToRetry);
});

test('a bounded read walks the whole tree with a cursor that resumes from the root', async () => {
  const h = harness(); await h.ready;
  const created = await h.send('create_design', design([{ type: 'frame', name: 'Deck', width: 400, children: [
    { type: 'frame', name: 'Fat', width: 300, children: Array.from({ length: 30 }, (_, index) => rect({ name: `Fat-${index}` })) },
    { type: 'rect', name: 'Slim', width: 20 }] }]));
  assert.equal(created.ok, true, created.error);
  const nodeId = created.value.rootIds[0];
  const ids = root => {
    const out = [], stack = [root];
    while (stack.length) { const current = stack.pop(); out.push(current.id); for (const child of current.children || []) stack.push(child); }
    return out;
  };
  const full = (await h.send('get_node_tree', { nodeId, depth: 3, maxNodes: 500, maxBytes: 1048576 })).value;
  assert.equal(full.truncated, false, 'the reference read must be complete');
  const reference = ids(full.root).sort();

  let reply = (await h.send('get_node_tree', { nodeId, depth: 3, maxBytes: 4096 })).value;
  assert.equal(reply.truncated, true);
  assert.ok(reply.bytes <= 4096, `the first chunk used ${reply.bytes}`);
  const fat = reply.root.children[0];
  assert.equal(fat.name, 'Fat');
  assert.ok(fat.children.length > 0 && fat.children.length < 30, 'the budget must cut inside the nested container');
  assert.equal(fat.childrenTruncated, true);
  assert.equal(reply.root.children.some(child => child.name === 'Slim'), false, 'the walk must not skip past the cut');

  const delivered = new Set(), cursors = new Set();
  let chunks = 0;
  for (;;) {
    assert.ok(reply.bytes <= 4096, `chunk ${chunks} used ${reply.bytes} of the requested budget`);
    for (const id of ids(reply.root)) delivered.add(id);
    chunks++;
    if (!reply.cursor) break;
    assert.equal(cursors.has(reply.cursor), false, `the walk repeated a cursor: ${reply.cursor}`);
    cursors.add(reply.cursor);
    assert.ok(chunks < 30, 'the walk must terminate');
    const next = await h.send('get_node_tree', { nodeId, depth: 3, maxBytes: 4096, cursor: reply.cursor });
    assert.equal(next.ok, true, `resuming ${reply.cursor} failed: ${next.code} ${next.error}`);
    reply = next.value;
    assert.equal(reply.root.id, nodeId, 'a resumed reply is rooted at the requested node again');
  }
  assert.deepEqual([...delivered].sort(), reference, 'the walk must deliver every node exactly once');

  const broken = await h.send('get_node_tree', { nodeId, cursor: 'not-a-cursor' });
  assert.equal(broken.code, 'INVALID_ARGUMENT');
  const foreign = await h.send('get_node_tree', { nodeId, depth: 3, cursor: 'other-node#0' });
  assert.equal(foreign.code, 'INVALID_ARGUMENT', 'a cursor from another tree must not be followed');
  const shallow = await h.send('get_node_tree', { nodeId, depth: 1, cursor: `${nodeId}#0>a#0>b#0` });
  assert.equal(shallow.code, 'INVALID_ARGUMENT', 'a cursor needs the depth that produced it');
});

test('a control message is answered while a long read is still running', async () => {
  const h = harness(); await h.ready;
  await h.send('create_design', design([{ type: 'frame', name: 'Wide', width: 400,
    children: Array.from({ length: 60 }, () => rect()) }]));
  h.messages.length = 0;
  const read = h.send('get_node_tree', { depth: 2, maxNodes: 500 }, 'long-read');
  const control = h.control('inspect');
  const [controlReply, readReply] = await Promise.all([control, read]);
  assert.equal(controlReply.ok, true, controlReply.error);
  assert.equal(readReply.ok, true, readReply.error);
  assert.equal(readReply.value.nodesReturned, 62);
  assert.ok(h.messages.indexOf(controlReply) < h.messages.indexOf(readReply),
    'the control reply must not wait for the whole read to finish');
});

test('a sandbox heap overflow becomes OUT_OF_MEMORY instead of killing the runtime', async () => {
  const h = harness(); await h.ready;
  const node = h.mg.createFrame();
  let exhausted = false;
  // Measured on the real host: the sandbox raises a catchable InternalError when its heap is gone.
  Object.defineProperty(node, 'fills', { configurable: true, enumerable: true,
    get() { if (exhausted) throw Object.assign(Error('out of memory'), { name: 'InternalError' }); return []; } });
  exhausted = true;
  // A read changed nothing, so the caller may retry a smaller one.
  const read = await h.send('get_node_tree', { pageId: h.page.id, nodeId: node.id, depth: 0 });
  assert.equal(read.code, 'OUT_OF_MEMORY');
  assert.equal(read.safeToRetry, true); assert.equal(read.resultConfirmed, true);
  assert.match(read.error, /内存不足/); assert.match(read.error, /缩小读取范围/);
  // A write may already have applied part of itself: never mark it retryable.
  const write = await h.send('update_node', { pageId: h.page.id, id: node.id, patch: { width: 240 } });
  assert.equal(write.code, 'OUT_OF_MEMORY');
  assert.equal(write.resultConfirmed, false); assert.equal(write.safeToRetry, false);
  // The runtime is still usable afterwards, which is the whole point of catching it here.
  exhausted = false;
  assert.equal((await h.send('get_node_tree', { pageId: h.page.id, nodeId: node.id, depth: 0 })).ok, true);
});

test('a receipt that cannot be stored still answers the command and never stalls the queue', async () => {
  // Under heap pressure clientStorage writes throw. A reply must not depend on that: the old path awaited the receipt
  // inside the same body, so a throw there rejected the queue chain and could swallow the reply itself.
  const h = harness(); await h.ready;
  const storage = h.mg.clientStorage, original = storage.setAsync;
  storage.setAsync = async (key, value) => {
    if (key === 'canvas-bridge-receipts') throw Object.assign(Error('out of memory'), { name: 'InternalError' });
    return original.call(storage, key, value);
  };
  const hung = new Promise(resolve => setTimeout(() => resolve({ ok: false, code: 'HANG' }), 2000));
  const answered = await Promise.race([h.send('get_node_tree', { nodeId: h.page.id, depth: 1 }, 'receipt-hang-1'), hung]);
  assert.notEqual(answered.code, 'HANG', 'a command must answer even when its receipt cannot be stored');
  assert.equal(answered.ok, true, answered.error);
  // A failing command has to answer for the same reason, and the queue must still serve what follows.
  const failed = await Promise.race([h.send('get_node_tree', { nodeId: 'no-such-node', depth: 1 }, 'receipt-hang-2'), hung]);
  assert.notEqual(failed.code, 'HANG');
  assert.equal(failed.code, 'NODE_NOT_FOUND');
  storage.setAsync = original;
  const after = await h.send('get_node_tree', { nodeId: h.page.id, depth: 1 }, 'receipt-hang-3');
  assert.equal(after.ok, true, after.error);
  // The two replies that could not be persisted must not cost the caller its answer; storage recovers for the next one.
  const stored = (await storage.getAsync('canvas-bridge-receipts')) || [];
  assert.equal(stored.some(entry => entry.commandId === 'receipt-hang-3'), true);
});

test('instance internals are read by default and can be switched off without hiding them', async () => {
  const h = harness();
  // The scope root comes from the host factory so it sits on the page; the instance subtree is built by hand,
  // because host factories attach their own nodes elsewhere and would leak into the read.
  const source = h.mg.createFrame(), instance = h.node('INSTANCE');
  const inner = h.node('FRAME'), leaf = h.node('RECTANGLE');
  for (const node of [instance, inner, leaf]) node.children = [];
  source.children.push(instance); instance.parent = source;
  instance.children.push(inner); inner.parent = instance;
  inner.children.push(leaf); leaf.parent = inner;
  await h.authorize({ kind: 'frame', rootId: source.id });

  const walk = value => {
    const out = [], stack = [value.root];
    while (stack.length) { const node = stack.pop(); out.push(node); for (const child of node.children || []) stack.push(child); }
    return out;
  };
  const expanded = await h.send('get_node_tree', { nodeId: source.id, depth: 3 });
  assert.equal(expanded.ok, true, expanded.error);
  const all = walk(expanded.value);
  assert.deepEqual([instance.id, inner.id, leaf.id].filter(id => all.some(node => node.id === id)),
    [instance.id, inner.id, leaf.id], 'the instance subtree is part of the default read');

  const collapsed = await h.send('get_node_tree', { nodeId: source.id, depth: 3, expandInstances: false });
  assert.equal(collapsed.ok, true, collapsed.error);
  const flat = walk(collapsed.value), seen = flat.find(node => node.id === instance.id);
  assert.equal(seen.type, 'INSTANCE');
  assert.equal(seen.children, undefined, 'instance internals are omitted');
  assert.equal(seen.childrenCount, 1, 'the native child count stays visible');
  assert.equal(seen.childrenOmitted, 1);
  assert.equal(flat.some(node => node.id === inner.id || node.id === leaf.id), false);
  const invalid = await h.send('get_node_tree', { depth: 1, expandInstances: 'yes' });
  assert.equal(invalid.code, 'INVALID_ARGUMENT');
});

test('the generated contract enforces names, types, ranges and enums before the handler runs', async () => {
  const h = harness(); await h.ready;
  const pageId = h.page.id;
  const unknown = await h.send('get_node_tree', { nodeId: pageId, depth: 1, nope: true });
  assert.equal(unknown.code, 'INVALID_ARGUMENT');
  assert.match(unknown.error, /args\.nope is unsupported/);
  const type = await h.send('search_nodes', { pageId, query: 'x', maxScan: 'many' });
  assert.equal(type.code, 'INVALID_ARGUMENT');
  assert.match(type.error, /maxScan must be an integer/);
  const range = await h.send('search_nodes', { pageId, query: 'x', maxScan: 20000 });
  assert.equal(range.code, 'INVALID_ARGUMENT');
  const empty = await h.send('search_nodes', { pageId, query: 'x', maxResults: 0 });
  assert.equal(empty.code, 'INVALID_ARGUMENT');
  const enumValue = await h.send('search_nodes', { pageId, query: 'x', match: 'fuzzy' });
  assert.equal(enumValue.code, 'INVALID_ARGUMENT');
  assert.match(enumValue.error, /must be one of exact, contains/);
  const boolean = await h.send('get_node_tree', { nodeId: pageId, expandInstances: 'yes' });
  assert.equal(boolean.code, 'INVALID_ARGUMENT');
  // None of those limits is restated in searchNodes any more: the rejection is the contract doing the work.
  assert.equal((await h.send('search_nodes', { pageId, query: 'x', maxScan: 10, maxResults: 1 })).ok, true);
});

test('a running scan answers a control message instead of starving the panel deadline', async () => {
  const h = harness(); await h.ready;
  // More nodes than one yield slice, so the scan has to return to the host in the middle of the walk.
  for (let index = 0; index < 300; index++) h.mg.createFrame();
  const scanning = h.mg.ui.onmessage({ kind: 'command', channel: h.channel, scope: h.scope, activationId: 'activation-test',
    id: 'long-scan', tool: 'search_nodes', args: { pageId: h.page.id, type: 'FRAME', maxScan: 10000 } });
  // The host delivers this only at a turn boundary, so it is answered only if the scan yields while it runs.
  setTimeout(() => { h.mg.ui.onmessage({ kind: 'control', channel: h.channel, id: 'control-during-scan', action: 'inspect' }); }, 0);
  await scanning;
  const scanned = h.messages.find(message => message.id === 'long-scan');
  assert.equal(scanned.ok, true, scanned.error);
  const order = h.messages.map(message => message.id).filter(id => ['long-scan', 'control-during-scan'].includes(id));
  assert.deepEqual(order, ['control-during-scan', 'long-scan'],
    'a control must be answered while a scan runs, not after it');
});

test('a plain read pays no snapshot work and reports the session node-state budget', async () => {
  const h = harness(); await h.ready;
  const target = attachNode(h, h.page);
  let states = 0;
  Object.defineProperty(target, 'strokes', { get() { states++; return []; } });
  const command = (id, tool, args) => h.mg.ui.onmessage({ kind: 'command', channel: h.channel, scope: h.scope, activationId: 'activation-test', id, tool, args });
  const reply = id => h.messages.find(message => message.id === id);

  await command('plain-read', 'get_node_tree', { nodeId: target.id, depth: 0 });
  const plain = reply('plain-read');
  assert.equal(plain.ok, true, plain.error);
  assert.equal(states, 1, 'one node is described once, with no subtree hash');
  assert.equal(plain.value.root.expectedSnapshot, undefined);
  assert.equal(plain.value.root.snapshotTruncated, undefined);

  // The token surface is gone instead of tolerated: a leftover argument or tool is refused.
  await command('with-tokens', 'get_node_tree', { nodeId: target.id, depth: 0, includeSnapshots: true });
  assert.equal(reply('with-tokens').code, 'INVALID_ARGUMENT');
  await command('one-snapshot', 'get_node_snapshot', { nodeId: target.id });
  assert.equal(reply('one-snapshot').code, 'INVALID_ARGUMENT');

  // The session pressure the sandbox dies of is reported, not discovered after a crash.
  const inspected = await h.control('inspect');
  assert.ok(inspected.value.session.nodeStates > 0, JSON.stringify(inspected.value.session));
  assert.equal(inspected.value.session.nodeStateBudget, 1500000);
});

test('writes of every kind apply without a snapshot token', async () => {
  const h = harness(); await h.ready;
  const target = attachNode(h, h.page);
  const renamed = await h.send('update_node', { pageId: h.page.id, id: target.id, patch: { name: 'No token' } });
  assert.equal(renamed.ok, true, renamed.error); assert.equal(target.name, 'No token');
  assert.equal(renamed.value.revision, undefined);
  const batch = await h.send('update_nodes', { pageId: h.page.id, nodes: [{ id: target.id }], patch: { opacity: 0.5 } });
  assert.equal(batch.ok, true, batch.error);
  assert.equal(target.opacity, 0.5);
  const removed = await h.send('edit_structure', { pageId: h.page.id, id: target.id, operation: 'delete' });
  assert.equal(removed.ok, true, removed.error); assert.equal(target.removed, true);
  assert.equal(removed.value.revision, undefined);
});

test('native scene state reads isVisible, isLocked and rotation instead of Figma-style aliases', async () => {
  const h = harness();
  const created = await h.send('create_design', design([{ type: 'rect', name: 'Toggle' }]));
  assert.equal(created.ok, true, created.error);
  const node = h.nodes.get(created.value.rootIds[0]);
  node.isVisible = false; node.isLocked = true; node.rotation = 45;
  const tree = (await h.send('get_node_tree', { nodeId: node.id })).value.root;
  assert.equal(tree.isVisible, false); assert.equal(tree.isLocked, true); assert.equal(tree.rotation, 45);
  assert.equal(Object.hasOwn(tree, 'visible'), false); assert.equal(Object.hasOwn(tree, 'locked'), false);
});

test('wrap layout lands flexWrap before the WRAP-only cross-axis fields and refuses them unwrapped', async () => {
  const h = harness();
  const created = await h.send('create_design', design([{ type: 'frame', name: 'Wrap', width: 320,
    layout: { flexMode: 'HORIZONTAL', flexWrap: 'WRAP', crossAxisSpacing: 8, crossAxisAlignContent: 'SPACE_BETWEEN' } }]));
  assert.equal(created.ok, true, created.error);
  const node = h.nodes.get(created.value.rootIds[0]);
  assert.equal(node.flexWrap, 'WRAP'); assert.equal(node.crossAxisSpacing, 8); assert.equal(node.crossAxisAlignContent, 'SPACE_BETWEEN');
  const layout = (await h.send('get_node_tree', { nodeId: node.id })).value.root.layout;
  assert.equal(layout.flexWrap, 'WRAP'); assert.equal(layout.crossAxisSpacing, 8); assert.equal(layout.crossAxisAlignContent, 'SPACE_BETWEEN');

  // One patch that turns wrapping on and sets a dependent property must apply flexWrap first.
  const plain = await h.send('create_design', design([{ type: 'frame', name: 'Row', width: 320, layout: { flexMode: 'HORIZONTAL' } }]));
  const row = h.nodes.get(plain.value.rootIds[0]);
  h.calls.length = 0;
  const patched = await h.send('update_node', { pageId: h.page.id, id: row.id, patch: { layout: { flexWrap: 'WRAP', crossAxisSpacing: 4, crossAxisAlignContent: 'AUTO' } } });
  assert.equal(patched.ok, true, patched.error);
  assert.deepEqual(h.calls.filter(call => call[0] === 'layout').map(call => call[2]), ['flexWrap', 'crossAxisSpacing', 'crossAxisAlignContent']);
  assert.equal(row.crossAxisSpacing, 4);

  rejected(await h.send('update_node', { pageId: h.page.id, id: row.id, patch: { layout: { flexWrap: 'NO_WRAP', crossAxisSpacing: 4 } } }), /requires flexWrap WRAP/);
  const column = await h.send('create_design', design([{ type: 'frame', name: 'Column', width: 200, layout: { flexMode: 'VERTICAL' } }]));
  const id = column.value.rootIds[0];
  rejected(await h.send('update_node', { pageId: h.page.id, id, patch: { layout: { flexWrap: 'WRAP' } } }), /requires flexMode HORIZONTAL/);
  rejected(await h.send('update_node', { pageId: h.page.id, id, patch: { layout: { crossAxisAlignContent: 'AUTO' } } }), /requires flexWrap WRAP/);

  // A direction change in the same patch invalidates wrap, so its dependents must fail as arguments, before any write.
  const wrapped = await h.send('create_design', design([{ type: 'frame', name: 'Wrapped', width: 320, layout: { flexMode: 'HORIZONTAL', flexWrap: 'WRAP' } }]));
  const wrappedId = wrapped.value.rootIds[0];
  h.calls.length = 0;
  rejected(await h.send('update_node', { pageId: h.page.id, id: wrappedId, patch: { layout: { flexMode: 'VERTICAL', crossAxisSpacing: 8 } } }), /requires flexWrap WRAP/);
  assert.equal(h.calls.some(call => call[0] === 'layout'), false, 'argument errors precede every native layout write');
});

test('color binding reaches gradient stops and team library colors with explicit provenance', async () => {
  const h = await resourceHarness(), parent = h.mg.createFrame();
  const gradient = h.mg.createRectangle();
  gradient.fills = [{ type: 'SOLID', color: { r: 1, g: 0, b: 0, a: 1 } },
    { type: 'GRADIENT_LINEAR', gradientStops: [{ color: { r: 0, g: 0, b: 0, a: 1 }, position: 0 }, { color: { r: 1, g: 1, b: 1, a: 1 }, position: 1 }] }];
  parent.appendChild(gradient);
  const stopArgs = { pageId: h.page.id, id: gradient.id, variableId: 'color-1', index: 1, gradientStopIndex: 1 };
  const bound = await h.send('bind_color_variable', stopArgs);
  assert.equal(bound.ok, true, bound.error);
  assert.deepEqual(h.calls.find(call => call[0] === 'setVariableReferenceInLayer')[1],
    { id: 'color-1', layerId: gradient.id, baseProperty: 'fillColor', index: 1, gradientStopIndex: 1 });
  assert.equal(bound.value.gradientStopIndex, 1); assert.equal(bound.value.variableSource, 'file'); assert.equal(bound.value.colorStyleId, 'color-1');
  assert.equal(gradient.fills[1].gradientStops[1].colorStyleId, 'color-1');
  assert.equal(gradient.fills[1].colorStyleId, undefined, 'the paint level reference stays untouched');
  rejected(await h.send('bind_color_variable', { ...stopArgs, gradientStopIndex: 2 }), /existing gradient stop/);
  rejected(await h.send('bind_color_variable', { ...stopArgs, index: 0 }), /requires a gradient fill/);

  // A concurrent rebind of the whole paint is a real change and must not be masked by a stop-level binding.
  h.resources.bindHook = () => { gradient.fills[1].colorStyleId = 'someone-else'; };
  uncertain(await h.send('bind_color_variable', { ...stopArgs, gradientStopIndex: 0 }), 'CONFLICT');
  h.resources.bindHook = null; delete gradient.fills[1].colorStyleId;

  // A team library color is imported by the host, so the confirmed reference is the imported copy, not the ukey.
  const solid = h.mg.createRectangle(); solid.fills = [{ type: 'SOLID', color: { r: 0, g: 0, b: 1, a: 1 } }];
  parent.appendChild(solid);
  const remote = await h.send('bind_color_variable', { pageId: h.page.id, id: solid.id, variableId: 'library-color-key', index: 0 });
  assert.equal(remote.ok, true, remote.error);
  assert.equal(remote.value.variableSource, 'team-library'); assert.equal(remote.value.variableId, 'library-color-key');
  assert.equal(remote.value.colorStyleId, 'imported-color-1'); assert.equal(solid.fills[0].colorStyleId, 'imported-color-1');
  rejected(await h.send('bind_color_variable', { pageId: h.page.id, id: solid.id, variableId: 'not-a-subscribed-key', index: 0 }), /subscribed team library/);

  // The same ukey cannot prove a new reference: an unchanged one is either that import or a silent host no-op.
  h.resources.ignoreReference = true; solid.fills[0].colorStyleId = 'color-1';
  uncertain(await h.send('bind_color_variable', { pageId: h.page.id, id: solid.id, variableId: 'library-color-key', index: 0 }), 'UNSUPPORTED_CAPABILITY');
  h.resources.ignoreReference = false;
});

test('team-color listing returns the ukey that bind_color_variable actually accepts', async () => {
  const h = await resourceHarness();
  const listed = await h.send('list_resources', { kind: 'team-color' });
  assert.equal(listed.ok, true, listed.error);
  assert.equal(listed.value.kind, 'team-color');
  const brand = listed.value.resources.find(token => token.ukey === 'library-color-key');
  assert.equal(brand.name, 'Brand remote'); assert.equal(brand.libraryName, 'UI kit'); assert.equal(brand.collectionName, 'Brand kit');
  assert.equal(brand.color, '#3366CC');
  // An entry whose library never published values stays listed, but its color is unknown rather than guessed.
  const bare = listed.value.resources.find(token => token.ukey === 'library-color-bare');
  assert.equal(bare.name, 'Bare'); assert.equal(Object.hasOwn(bare, 'color'), false);
  assert.deepEqual((await h.send('list_resources', { kind: 'team-color', query: 'remote' })).value.resources.map(token => token.ukey), ['library-color-key']);
  // The listed ukey is the whole point: it binds in one step, with no separate import call.
  const target = await colorTarget(h);
  const bound = await h.send('bind_color_variable', { pageId: h.page.id, id: target.id, variableId: brand.ukey, index: 1 });
  assert.equal(bound.ok, true, bound.error);
  assert.equal(bound.value.variableSource, 'team-library'); assert.equal(bound.value.colorStyleId, 'imported-color-1');
  assert.deepEqual(variableCalls(h, 'setVariableReferenceInLayer'), [{ id: brand.ukey, layerId: target.id, baseProperty: 'fillColor', index: 1 }]);
});

test('bind_color_variable binds an indexed SOLID stroke and rejects fill-only addresses', async () => {
  const h = await resourceHarness(), layer = await colorTarget(h);
  layer.strokes = [json(layer.fills[0]), { type: 'GRADIENT_LINEAR', gradientStops: [] }, json(layer.fills[1])];
  const args = await colorArgs(h, layer, { target: 'stroke', index: 2 });
  const before = json(layer.fills), first = json(layer.strokes[0]);
  rejectedWith(await h.send('bind_color_variable', { ...args, gradientStopIndex: 0 }),
    'INVALID_ARGUMENT', 'gradientStopIndex is only valid for fill targets');
  rejectedWith(await h.send('bind_color_variable', { ...args, index: 1 }),
    'INVALID_ARGUMENT', 'index must identify an existing SOLID stroke');
  assert.deepEqual(variableCalls(h, 'setVariableReferenceInLayer'), []);

  const bound = await h.send('bind_color_variable', args);
  assert.equal(bound.ok, true, bound.hint ?? bound.error);
  assert.deepEqual(variableCalls(h, 'setVariableReferenceInLayer'), [{ id: args.variableId, layerId: layer.id, strokeProperty: 'color', index: 2 }]);
  const { node, ...receipt } = bound.value;
  assert.deepEqual(receipt, { ...args, variableSource: 'file', colorStyleId: args.variableId });
  assert.equal(node.strokes[2].colorStyleId, args.variableId);
  assert.deepEqual(layer.strokes[0], first);
  assert.deepEqual(layer.fills, before);
});

test('bind_color_variable guards against concurrent stroke rebinds', async () => {
  const h = await resourceHarness(), layer = await colorTarget(h);
  layer.strokes = json(layer.fills);
  layer.strokes[0].colorStyleId = 'old-reference';
  h.resources.bindHook = () => { layer.strokes[0].colorStyleId = 'concurrent-reference'; };
  const args = await colorArgs(h, layer, { target: 'stroke' });
  const bound = await h.send('bind_color_variable', args);
  uncertain(bound, 'CONFLICT');
  assert.equal(bound.hint, 'Node or parent context changed during binding');
  assert.equal(layer.strokes[0].colorStyleId, 'concurrent-reference');
  assert.equal(layer.strokes[1].colorStyleId, args.variableId);

  h.resources.bindHook = () => { layer.strokes[1].colorStyleId = 'target-replaced'; };
  uncertain(await h.send('bind_color_variable', args));
  assert.equal(layer.strokes[1].colorStyleId, 'target-replaced');
});

test('bind_number_variable binds stroke weights and indexed effect values', async () => {
  const h = variableHost(await ensureHarness()), collection = h.collection();
  const modeId = collection.modes[0].id;
  const variable = h.variable({ name: 'Measure', type: 'NUMBER', modes: { [modeId]: [16] } });
  const layer = h.mg.createRectangle();
  layer.strokeWeight = 2; layer.strokeTopWeight = 3;
  layer.effects = [
    { type: 'DROP_SHADOW', radius: 4, offset: { x: 1, y: 2 } },
    { type: 'DROP_SHADOW', radius: 8, offset: { x: 3, y: 4 } },
  ];
  const args = { pageId: h.page.id, id: layer.id, variableId: variable.id };
  for (const [target, params, native] of [
    ['stroke:all', {}, { strokeProperty: 'all' }],
    ['stroke:top', {}, { strokeProperty: 'top' }],
    ['effect:blur', { effectIndex: 1 }, { effectProperty: 'blur', index: 1 }],
    ['effect:x', { effectIndex: 0 }, { effectProperty: 'x', index: 0 }],
  ]) {
    const bound = await h.send('bind_number_variable', { ...args, target, ...params });
    assert.equal(bound.ok, true, `${target}: ${bound.hint ?? bound.error}`);
    assert.deepEqual(variableCalls(h, 'setVariableReferenceInLayer').at(-1), { id: variable.id, layerId: layer.id, ...native });
    const { node, ...receipt } = bound.value;
    assert.equal(node.id, layer.id);
    assert.deepEqual(receipt, { ...args, target, value: 16, variableSource: 'file', verifiedBy: 'property-value-change', modeId });
  }
  assert.equal(layer.strokeWeight, 16);
  assert.equal(layer.strokeTopWeight, 16);
  assert.deepEqual(layer.effects.map(({ radius, offset }) => ({ radius, offset })), [
    { radius: 4, offset: { x: 16, y: 2 } }, { radius: 16, offset: { x: 3, y: 4 } },
  ]);
});

test('bind_number_variable validates effectIndex before native binding', async () => {
  const h = variableHost(await ensureHarness()), collection = h.collection();
  const variable = h.variable({ name: 'Blur', type: 'NUMBER', modes: { [collection.modes[0].id]: [8] } });
  const layer = h.mg.createRectangle(); layer.effects = [{ type: 'DROP_SHADOW', radius: 2, offset: { x: 0, y: 0 } }];
  const args = { pageId: h.page.id, id: layer.id, variableId: variable.id, target: 'effect:blur' };
  rejectedWith(await h.send('bind_number_variable', args), 'INVALID_ARGUMENT', 'effectIndex must be a nonnegative integer for effect targets');
  rejectedWith(await h.send('bind_number_variable', { ...args, effectIndex: 1 }), 'INVALID_ARGUMENT', 'effectIndex must identify an existing effect');
  assert.deepEqual(variableCalls(h, 'setVariableReferenceInLayer'), []);
});

test('list_resources lists keyed team numbers, strings and booleans and searches library names', async () => {
  const h = await resourceHarness({ readOnly: true });
  const { style } = h.resources.libraries[0], library = { libraryId: 'library-1', libraryName: 'UI kit' };
  for (const [kind, family, expected] of [
    ['team-number', 'numbers', [
      { ukey: 'library-number-key', name: 'Space remote', modes: [{ name: 'Regular', value: 12 }, { name: 'Compact', value: 6 }] },
      { ukey: 'library-number-inset', name: 'Inset', value: 8 },
    ]],
    ['team-string', 'strings', [
      { ukey: 'library-string-key', name: 'Action label', value: 'Publish' },
      { ukey: 'library-string-title', name: 'Title', modes: [{ name: 'EN', value: 'Home' }, { name: 'FR', value: 'Accueil' }] },
    ]],
    ['team-boolean', 'bools', [
      { ukey: 'library-boolean-key', name: 'Show details', value: false },
      { ukey: 'library-boolean-badge', name: 'Show badge', modes: [{ name: 'Regular', value: true }, { name: 'Compact', value: false }] },
    ]],
  ]) {
    const { values } = style[family][0];
    style[family].push({ name: 'Missing key', values });
    const listed = await h.send('list_resources', { kind });
    assert.equal(listed.ok, true, listed.error);
    assert.equal(listed.value.kind, kind);
    assert.deepEqual(listed.value.resources, expected.map(token => ({ ...token, ...library })), kind);
  }
  h.resources.libraries.push({ id: 'library-2', name: 'Marketing Kit', style: {
    numbers: [{ ...style.numbers[1], ukey: 'campaign-inset' }],
  } });
  const matched = await h.send('list_resources', { kind: 'team-number', query: 'mArKeTiNg' });
  assert.equal(matched.ok, true, matched.error);
  assert.deepEqual(matched.value.resources, [{ ukey: 'campaign-inset', name: 'Inset', libraryId: 'library-2', libraryName: 'Marketing Kit', value: 8 }]);
});

test('bind_number_variable confirms team ukeys against documented mode values', async () => {
  const h = await resourceHarness(), layer = h.mg.createRectangle();
  h.resources.teamModeIndex = 1;
  const args = { pageId: h.page.id, id: layer.id, variableId: 'library-number-key', target: 'dimension:width' };
  const native = { id: args.variableId, layerId: layer.id, dimensionProperty: 'width' };
  const bound = await h.send('bind_number_variable', args);
  assert.equal(bound.ok, true, bound.hint ?? bound.error);
  const { node, ...receipt } = bound.value;
  assert.deepEqual(receipt, { ...args, variableSource: 'team-library', verifiedBy: 'property-value-change', value: 6 });
  assert.equal(node.width, 6);
  assert.equal(layer.width, 6);

  h.resources.bindHook = () => { layer.width = 19; };
  const mismatch = await h.send('bind_number_variable', args);
  uncertain(mismatch, 'UNSUPPORTED_CAPABILITY');
  assert.equal(mismatch.hint, 'Layer property does not match any documented team library value');
  assert.equal(layer.width, 19);
  assert.deepEqual(variableCalls(h, 'setVariableReferenceInLayer'), [native, native]);
});

test('bind_boolean_variable confirms changed visibility from a team ukey', async () => {
  const h = await resourceHarness(), layer = h.mg.createRectangle();
  const args = { pageId: h.page.id, id: layer.id, variableId: 'library-boolean-key', target: 'visible' };
  assert.equal(layer.isVisible, true);
  const bound = await h.send('bind_boolean_variable', args);
  assert.equal(bound.ok, true, bound.hint ?? bound.error);
  assert.deepEqual(variableCalls(h, 'setVariableReferenceInLayer'), [{ id: args.variableId, layerId: layer.id, baseProperty: 'visible' }]);
  const { node, ...receipt } = bound.value;
  assert.deepEqual(receipt, { ...args, value: false, variableSource: 'team-library', verifiedBy: 'property-value-change' });
  assert.equal(node.isVisible, false);
  assert.equal(layer.isVisible, false);
});

test('bind_string_variable requires a new imported reference for a team ukey', async () => {
  const h = await resourceHarness(), layer = h.mg.createText();
  layer.textContentStyleId = 'previous-reference'; layer._characters = 'Publish';
  const args = { pageId: h.page.id, id: layer.id, variableId: 'library-string-key', target: 'textContent' };
  const native = { id: args.variableId, layerId: layer.id, textProperty: 'textContent' };
  const bound = await h.send('bind_string_variable', args);
  assert.equal(bound.ok, true, bound.hint ?? bound.error);
  const { node, ...receipt } = bound.value;
  assert.deepEqual(receipt, { ...args, characterCount: 7, variableSource: 'team-library', verifiedBy: 'textContentStyleId' });
  assert.equal(node.text, 'Publish');
  assert.equal(layer.textContentStyleId, 'imported-string-1');

  h.resources.ignoreReference = true;
  const unchanged = await h.send('bind_string_variable', args);
  uncertain(unchanged, 'UNSUPPORTED_CAPABILITY');
  assert.equal(unchanged.hint, 'Host did not confirm the native textContentStyleId reference');
  assert.equal(layer.textContentStyleId, 'imported-string-1');
  assert.deepEqual(variableCalls(h, 'setVariableReferenceInLayer'), [native, native]);
});

test('binders reject forged or wrong-family team ukeys before writing', async () => {
  const h = await resourceHarness(), rect = h.mg.createRectangle(), text = h.mg.createText();
  for (const [family, tool, layer, target, otherKey] of [
    ['NUMBER', 'bind_number_variable', rect, 'dimension:width', 'library-boolean-key'],
    ['BOOLEAN', 'bind_boolean_variable', rect, 'visible', 'library-string-key'],
    ['STRING', 'bind_string_variable', text, 'textContent', 'library-number-key'],
  ]) for (const variableId of ['forged-ukey', otherKey]) {
    const result = await h.send(tool, { pageId: h.page.id, id: layer.id, variableId, target });
    rejectedWith(result, 'RESOURCE_NOT_FOUND', `variableId must exactly identify a local ${family} variable or a ${family} token in a subscribed team library`);
  }
  assert.deepEqual(variableCalls(h, 'setVariableReferenceInLayer'), []);
});

test('boolean and string binders reject invalid targets and non-text textContent', async () => {
  const h = await resourceHarness(), rect = h.mg.createRectangle(), text = h.mg.createText();
  const args = { pageId: h.page.id, id: rect.id, variableId: 'local-token' };
  rejectedWith(await h.send('bind_boolean_variable', { ...args, target: 'visibility' }), 'INVALID_ARGUMENT', 'target must be one of visible');
  rejectedWith(await h.send('bind_string_variable', { ...args, id: text.id, target: 'characters' }), 'INVALID_ARGUMENT', 'target must be one of textContent');
  rejectedWith(await h.send('bind_string_variable', { ...args, target: 'textContent' }), 'INVALID_ARGUMENT', 'textContent requires a TEXT layer');
  assert.deepEqual(variableCalls(h, 'setVariableReferenceInLayer'), []);
});

test('bind_boolean_variable does not confirm unresolved or unchanged local visibility', async () => {
  const h = variableHost(await ensureHarness()), collection = h.collection();
  const variable = h.variable({ name: 'Hide details', type: 'BOOLEAN', modes: { [collection.modes[0].id]: [false] } });
  const layer = h.mg.createRectangle();
  const args = { pageId: h.page.id, id: layer.id, variableId: variable.id, target: 'visible' };
  const resolve = h.mg.variables.getLayerVariableValue;
  h.mg.variables.getLayerVariableValue = (...inputs) => ({ ...resolve(...inputs), status: 'unresolved' });
  assert.equal(layer.isVisible, true);
  const unresolved = await h.send('bind_boolean_variable', args);
  uncertain(unresolved, 'UNSUPPORTED_CAPABILITY');
  assert.equal(unresolved.hint, 'Effective boolean value was not confirmed on this layer');
  assert.equal(layer.isVisible, false);

  h.mg.variables.getLayerVariableValue = resolve;
  const unchanged = await h.send('bind_boolean_variable', args);
  uncertain(unchanged, 'UNSUPPORTED_CAPABILITY');
  assert.equal(unchanged.hint, 'Visibility was already equal; the host does not expose a property-specific boolean reference');
  assert.equal(layer.isVisible, false);
  const native = { id: variable.id, layerId: layer.id, baseProperty: 'visible' };
  assert.deepEqual(variableCalls(h, 'setVariableReferenceInLayer'), [native, native]);
});

test('bind_string_variable verifies the exact local STRING id', async () => {
  const h = await resourceHarness(), layer = h.mg.createText();
  const variableId = 'string-1';
  h.resources.variables.push({ id: variableId, type: 'STRING', isExternal: false, name: 'Action label' });
  layer.textContentStyleId = 'old-reference';
  const args = { pageId: h.page.id, id: layer.id, variableId, target: 'textContent' };
  const bound = await h.send('bind_string_variable', args);
  assert.equal(bound.ok, true, bound.hint ?? bound.error);
  assert.deepEqual(variableCalls(h, 'setVariableReferenceInLayer'), [{ id: variableId, layerId: layer.id, textProperty: 'textContent' }]);
  assert.equal(bound.value.variableSource, 'file');
  assert.equal(bound.value.verifiedBy, 'textContentStyleId');
  assert.equal(layer.textContentStyleId, variableId);

  h.resources.wrongReference = 'different-local-id';
  const mismatch = await h.send('bind_string_variable', args);
  uncertain(mismatch, 'UNSUPPORTED_CAPABILITY');
  assert.equal(mismatch.hint, 'Host did not confirm the native textContentStyleId reference');
  assert.equal(layer.textContentStyleId, 'different-local-id');
});

test('unlink_variable_reference clears fill, gradient stop, stroke and text references', async () => {
  const h = await resourceHarness(), layer = await colorTarget(h), text = h.mg.createText();
  layer.strokes = json(layer.fills);
  layer.fills[0].colorStyleId = 'keep-fill'; layer.fills[1].colorStyleId = 'remove-fill';
  layer.strokes[0].colorStyleId = 'keep-stroke'; layer.strokes[1].colorStyleId = 'remove-stroke';
  const stop = { position: 1, color: layer.fills[1].color, colorStyleId: 'remove-stop' };
  const gradient = { type: 'GRADIENT_LINEAR', colorStyleId: 'keep-gradient', gradientStops: [
    { position: 0, color: layer.fills[0].color, colorStyleId: 'keep-stop' }, stop,
  ] };
  layer.fills.push(gradient); text.textContentStyleId = 'remove-text'; text._characters = 'Keep text';
  const expectedCalls = [];
  for (const [node, target, address, native, slot, key] of [
    [layer, 'fill:color', { index: 1 }, { baseProperty: 'fillColor' }, layer.fills[1], 'colorStyleId'],
    [layer, 'fill:color', { index: 2, gradientStopIndex: 1 }, { baseProperty: 'fillColor' }, stop, 'colorStyleId'],
    [layer, 'stroke:color', { index: 1 }, { strokeProperty: 'color' }, layer.strokes[1], 'colorStyleId'],
    [text, 'textContent', {}, { textProperty: 'textContent' }, text, 'textContentStyleId'],
  ]) {
    const args = { pageId: h.page.id, id: node.id, target, ...address }, removedVariableId = slot[key];
    const result = await h.send('unlink_variable_reference', args);
    assert.equal(result.ok, true, `${target}: ${result.hint ?? result.error}`);
    const { node: readback, ...receipt } = result.value;
    assert.deepEqual(receipt, { ...args, removedVariableId, verifiedBy: 'reference-cleared' });
    assert.equal(readback.id, node.id);
    assert.equal(slot[key], undefined);
    expectedCalls.push({ layerId: node.id, ...native, ...address });
  }
  assert.deepEqual(variableCalls(h, 'unlinkVariableReferenceInLayer'), expectedCalls);
  assert.deepEqual([layer.fills[0].colorStyleId, gradient.colorStyleId, gradient.gradientStops[0].colorStyleId,
    layer.strokes[0].colorStyleId, text.characters], ['keep-fill', 'keep-gradient', 'keep-stop', 'keep-stroke', 'Keep text']);
});

test('unlink_variable_reference rejects invalid targets and missing references before writing', async () => {
  const h = await resourceHarness(), layer = await colorTarget(h), text = h.mg.createText();
  const base = { pageId: h.page.id, id: layer.id };
  rejectedWith(await h.send('unlink_variable_reference', { ...base, target: 'fill:color', index: 1 }),
    'RESOURCE_NOT_FOUND', 'No variable reference was found on that property');
  rejectedWith(await h.send('unlink_variable_reference', { ...base, target: 'visible' }),
    'INVALID_ARGUMENT', 'target must be one of fill:color, stroke:color, textContent');
  rejectedWith(await h.send('unlink_variable_reference', { ...base, target: 'fill:color' }),
    'INVALID_ARGUMENT', 'index must be a nonnegative integer for this target');
  rejectedWith(await h.send('unlink_variable_reference', { ...base, id: text.id, target: 'textContent', gradientStopIndex: 0 }),
    'INVALID_ARGUMENT', 'gradientStopIndex is only valid for fill:color');
  rejectedWith(await h.send('unlink_variable_reference', { ...base, target: 'textContent' }), 'INVALID_ARGUMENT', 'textContent requires a TEXT layer');
  assert.deepEqual(variableCalls(h, 'unlinkVariableReferenceInLayer'), []);
});

test('unlink_variable_reference does not confirm a native no-op', async () => {
  const h = await resourceHarness(), layer = await colorTarget(h);
  layer.fills[1].colorStyleId = 'color-1'; h.resources.ignoreUnlink = true;
  const result = await h.send('unlink_variable_reference', { pageId: h.page.id, id: layer.id, target: 'fill:color', index: 1 });
  uncertain(result, 'UNSUPPORTED_CAPABILITY');
  assert.equal(result.hint, 'Host did not clear the native variable reference');
  assert.equal(layer.fills[1].colorStyleId, 'color-1');
  assert.deepEqual(variableCalls(h, 'unlinkVariableReferenceInLayer'), [{ layerId: layer.id, baseProperty: 'fillColor', index: 1 }]);
});

test('unlink_variable_reference requires write permission, not resource access', async () => {
  const h = await resourceHarness({ readOnly: true }), layer = await colorTarget(h);
  layer.fills[1].colorStyleId = 'color-1';
  const args = { pageId: h.page.id, id: layer.id, target: 'fill:color', index: 1 };
  rejectedWith(await h.send('unlink_variable_reference', args), 'READ_ONLY', 'This canvas is read-only');
  assert.deepEqual(variableCalls(h, 'unlinkVariableReferenceInLayer'), []);
  assert.equal(layer.fills[1].colorStyleId, 'color-1');

  await h.authorize({ allowResources: false });
  rejectedWith(await h.send('bind_color_variable', await colorArgs(h, layer)), 'RESOURCES_DISABLED', 'Resources are disabled in this local authorization');
  const removed = await h.send('unlink_variable_reference', args);
  assert.equal(removed.ok, true, removed.hint ?? removed.error);
  assert.equal(removed.value.removedVariableId, 'color-1');
  assert.equal(layer.fills[1].colorStyleId, undefined);
  assert.deepEqual(variableCalls(h, 'unlinkVariableReferenceInLayer'), [{ layerId: layer.id, baseProperty: 'fillColor', index: 1 }]);
  assert.deepEqual(resourceCalls(h), []);
});

async function teamStyleHarness(options) {
  const h = await resourceHarness(options);
  const paint = { type: 'SOLID', color: { r: 0.2, g: 0.4, b: 0.8, a: 1 } };
  const entry = (ukey, name, value = [paint]) => ({ ukey, name, type: 'PAINT',
    values: [{ modeId: 'default', modeName: 'Default', value }] });
  const themed = entry('themed-paint', 'Themed');
  themed.values.push({ modeId: 'dark', modeName: 'Dark', value: [paint] });
  Object.assign(h.resources.libraries[0].style, {
    paints: [entry('brand-paint', 'Brand paint'), themed,
      entry('translucent-paint', 'Translucent', [{ ...paint, color: { ...paint.color, a: 0.5 } }]),
      entry('gradient-paint', 'Gradient', [{ type: 'GRADIENT_LINEAR', gradientStops: [] }])],
    strokeWidths: [entry('outline-style', 'Outline')],
    effects: [entry('effect-style', 'Shadow')], texts: [entry('text-style', 'Heading')], grids: [entry('grid-style', 'Grid')],
  });
  h.resources.libraries.push({ id: 'library-2', name: 'Layout kit', style: {
    cornerRadiuses: [entry('corner-style', 'Rounded', 8)],
    paddings: [entry('padding-style', 'Card padding', 16)],
    spacings: [entry('spacing-style', 'Card spacing', 24)],
  } });
  h.mg.importStyleByKeyAsync = async ukey => {
    h.calls.push(['importStyleByKeyAsync', ukey]);
    return { id: 'imported-style-1', type: 'PAINT', paints: [] };
  };
  return h;
}
const styleImports = h => h.calls.filter(([method]) => method === 'importStyleByKeyAsync').map(([, ukey]) => ukey);

test('list_resources flattens supported team styles across subscribed libraries', async () => {
  const h = await teamStyleHarness({ readOnly: true });
  const ui = { libraryId: 'library-1', libraryName: 'UI kit' }, layout = { libraryId: 'library-2', libraryName: 'Layout kit' };
  const kind = 'team-style', result = await h.send('list_resources', { kind });
  assert.equal(result.ok, true, result.error);
  assert.deepEqual(result.value, { kind, offset: 0, limit: 25, hasMore: false, resources: [
    { ukey: 'brand-paint', name: 'Brand paint', family: 'paints', ...ui, color: '#3366CC' },
    { ukey: 'themed-paint', name: 'Themed', family: 'paints', ...ui },
    { ukey: 'translucent-paint', name: 'Translucent', family: 'paints', ...ui },
    { ukey: 'gradient-paint', name: 'Gradient', family: 'paints', ...ui },
    { ukey: 'outline-style', name: 'Outline', family: 'strokeWidths', ...ui },
    { ukey: 'corner-style', name: 'Rounded', family: 'cornerRadiuses', ...layout },
    { ukey: 'padding-style', name: 'Card padding', family: 'paddings', ...layout },
    { ukey: 'spacing-style', name: 'Card spacing', family: 'spacings', ...layout },
  ] });
  assert.deepEqual(styleImports(h), []);
});

test('apply_team_style uses the imported style id for fill and stroke paints', async () => {
  const h = await teamStyleHarness(), layer = await colorTarget(h);
  layer.strokes = json(layer.fills);
  layer.fillStyleId = 'old-fill'; layer.strokeFillStyleId = 'old-stroke';
  const args = { pageId: h.page.id, id: layer.id, ukey: 'brand-paint' };
  const expected = { ...args, family: 'paints', libraryId: 'library-1', libraryName: 'UI kit', styleId: 'imported-style-1', verifiedBy: 'style-id' };
  const filled = await h.send('apply_team_style', args);
  assert.equal(filled.ok, true, filled.hint ?? filled.error);
  const { node: filledNode, ...fillReceipt } = filled.value;
  assert.deepEqual(fillReceipt, { ...expected, field: 'fillStyleId' });
  assert.equal(filledNode.id, layer.id);
  assert.equal(layer.fillStyleId, expected.styleId);
  assert.equal(layer.strokeFillStyleId, 'old-stroke');

  const stroked = await h.send('apply_team_style', { ...args, target: 'stroke' });
  assert.equal(stroked.ok, true, stroked.hint ?? stroked.error);
  const { node: strokedNode, ...strokeReceipt } = stroked.value;
  assert.deepEqual(strokeReceipt, { ...expected, target: 'stroke', field: 'strokeFillStyleId' });
  assert.equal(strokedNode.id, layer.id);
  assert.equal(layer.strokeFillStyleId, expected.styleId);
  assert.deepEqual(styleImports(h), [args.ukey, args.ukey]);
});

test('apply_team_style verifies the spacing style after native itemSpacing changes', async () => {
  const h = await teamStyleHarness(), frame = h.mg.createFrame();
  frame.flexMode = 'HORIZONTAL'; frame.itemSpacing = 4;
  let styleId = '';
  Object.defineProperty(frame, 'spacingStyleId', {
    get: () => styleId,
    set(id) { styleId = id; frame.itemSpacing = 24; },
  });
  const args = { pageId: h.page.id, id: frame.id, ukey: 'spacing-style' };
  const result = await h.send('apply_team_style', args);
  assert.equal(result.ok, true, result.hint ?? result.error);
  const { node, ...receipt } = result.value;
  assert.deepEqual(receipt, { ...args, family: 'spacings', field: 'spacingStyleId', libraryId: 'library-2', libraryName: 'Layout kit',
    styleId: 'imported-style-1', verifiedBy: 'style-id' });
  assert.equal(frame.spacingStyleId, receipt.styleId);
  assert.equal(frame.itemSpacing, 24);
  assert.equal(node.layout.itemSpacing, 24);
  assert.deepEqual(styleImports(h), [args.ukey]);
});

test('apply_team_style rejects unsupported stroke targets, bound paints and unknown keys before import', async () => {
  const h = await teamStyleHarness(), layer = await colorTarget(h);
  layer.strokes = json(layer.fills);
  layer.fillStyleId = ''; layer.strokeFillStyleId = '';
  const args = { pageId: h.page.id, id: layer.id };
  rejectedWith(await h.send('apply_team_style', { ...args, ukey: 'outline-style', target: 'stroke' }),
    'INVALID_ARGUMENT', 'family strokeWidths has no stroke variant; apply it without target');
  for (const ukey of ['forged-style', 'effect-style', 'text-style', 'grid-style']) {
    rejectedWith(await h.send('apply_team_style', { ...args, ukey }), 'RESOURCE_NOT_FOUND', 'ukey must exactly identify a style in a subscribed team library');
  }
  const message = 'a paint on this layer already carries a variable reference; use unlink_variable_reference or bind_color_variable instead';
  const paint = { ...args, ukey: 'brand-paint' };
  layer.fills[1].colorStyleId = 'fill-variable';
  rejectedWith(await h.send('apply_team_style', paint), 'BOUND_COLOR', message);
  assert.equal(layer.fills[1].colorStyleId, 'fill-variable');
  delete layer.fills[1].colorStyleId;
  layer.strokes[0].colorStyleId = 'stroke-variable';
  rejectedWith(await h.send('apply_team_style', { ...paint, target: 'stroke' }), 'BOUND_COLOR', message);
  assert.deepEqual(styleImports(h), []);
  assert.equal(layer.strokes[0].colorStyleId, 'stroke-variable');
});

test('apply_team_style does not confirm a style id the host did not retain', async () => {
  const h = await teamStyleHarness(), layer = await colorTarget(h), attempts = [];
  Object.defineProperty(layer, 'fillStyleId', { get: () => 'old-fill', set: id => attempts.push(id) });
  const result = await h.send('apply_team_style', { pageId: h.page.id, id: layer.id, ukey: 'brand-paint' });
  uncertain(result, 'UNSUPPORTED_CAPABILITY');
  assert.equal(result.hint, 'Host did not confirm the applied style id');
  assert.deepEqual(attempts, ['imported-style-1']);
  assert.equal(layer.fillStyleId, 'old-fill');
  assert.deepEqual(styleImports(h), ['brand-paint']);
});

test('unlink_variable_reference refuses a gradient stop on a stroke', async () => {
  const h = await resourceHarness(), layer = await colorTarget(h);
  layer.strokes = json(layer.fills);
  layer.strokes[1].colorStyleId = 'stroke-reference';
  rejectedWith(await h.send('unlink_variable_reference',
    { pageId: h.page.id, id: layer.id, target: 'stroke:color', index: 1, gradientStopIndex: 0 }),
  'INVALID_ARGUMENT', 'gradientStopIndex is only valid for fill:color');
  assert.equal(layer.strokes[1].colorStyleId, 'stroke-reference');
  assert.deepEqual(variableCalls(h, 'unlinkVariableReferenceInLayer'), []);
});

test('a stroke bind still detects a concurrent rebind of the same-index fill', async () => {
  const h = await resourceHarness(), layer = await colorTarget(h);
  layer.strokes = json(layer.fills);
  layer.fills[1].colorStyleId = 'keep-fill';
  // The fill and the stroke live in different arrays: masking one must never hide the other.
  h.resources.bindHook = async () => { layer.fills[1].colorStyleId = 'concurrent-fill'; };
  const result = await h.send('bind_color_variable',
    { pageId: h.page.id, id: layer.id, variableId: 'color-1', index: 1, target: 'stroke' });
  uncertain(result, 'CONFLICT');
  assert.equal(result.hint, 'Node or parent context changed during binding');
  assert.equal(layer.fills[1].colorStyleId, 'concurrent-fill');
});

test('bind_string_variable tolerates a host that rewrites the layer text', async () => {
  const h = await resourceHarness(), layer = h.mg.createText();
  layer.textContentStyleId = 'previous-reference';
  // Binding a STRING variable changes the visible text itself; that is the expected effect, not unrelated drift.
  // Rewrite the text content only: a layer rename is unrelated drift and stays guarded.
  h.resources.bindHook = async () => { layer._characters = 'Remote copy'; };
  const result = await h.send('bind_string_variable',
    { pageId: h.page.id, id: layer.id, variableId: 'library-string-key', target: 'textContent' });
  assert.equal(result.ok, true, result.hint ?? result.error);
  assert.equal(result.value.characterCount, 'Remote copy'.length);
  assert.equal(layer.textContentStyleId, 'imported-string-1');
  assert.equal(layer.characters, 'Remote copy');
});

test('apply_team_style reports CONFLICT when a reference lands during the import', async () => {
  const h = await teamStyleHarness(), layer = await colorTarget(h);
  layer.fillStyleId = '';
  const native = h.mg.importStyleByKeyAsync;
  h.mg.importStyleByKeyAsync = async ukey => { layer.fills[1].colorStyleId = 'late-reference'; return native(ukey); };
  const result = await h.send('apply_team_style', { pageId: h.page.id, id: layer.id, ukey: 'brand-paint' });
  uncertain(result, 'CONFLICT');
  assert.equal(result.hint, 'a paint gained a variable reference while the style was being imported');
  assert.equal(layer.fills[1].colorStyleId, 'late-reference');
  assert.equal(layer.fillStyleId, '');
});

// --- Regression tests for the defects found in the official-MCP comparison (B1, B2, B3, B5, B6) and sync_tree. ---

test('B1: text readback exposes the native font size so a size write can be verified', async () => {
  const h = harness(); await h.ready; await h.authorize({ readOnly: false });
  const text = h.mg.createText();
  text.textStyles = [{ textStyle: { fontName: { family: 'Mock Sans', style: 'Regular' }, fontSize: 14, lineHeightByPx: 20 } }];
  await h.mg.loadFontAsync({ family: 'Mock Sans', style: 'Regular' }); await h.mg.loadFontAsync({ family: 'Mock Sans', style: 'Bold' });
  text.characters = 'Title';
  const single = (await h.send('get_node_tree', { nodeId: text.id })).value.root;
  assert.equal(single.fontSize, 14); assert.equal(single.lineHeight, 20); assert.equal(single.fontFamily, 'Mock Sans');
  // Mixed runs keep the per-segment truth hidden instead of reporting a whole-run guess.
  text.textStyles = [{ textStyle: { fontName: { family: 'Mock Sans', style: 'Regular' }, fontSize: 12 } },
    { textStyle: { fontName: { family: 'Mock Serif', style: 'Bold' }, fontSize: 16 } }];
  const mixed = (await h.send('get_node_tree', { nodeId: text.id })).value.root;
  assert.equal('fontSize' in mixed, false); assert.equal('fontFamily' in mixed, false);
});

test('B5: color listing includes native PAINT tokens and reads their per-mode value by id', async () => {
  const h = await ensureHarness(), state = h.colors, collection = h.collection('Semantic');
  state.variables.push({ id: 'paint-1', name: 'Blue/600', type: 'PAINT', isExternal: false, collectionId: collection.id,
    modes: { [collection.modes[0].id]: [{ type: 'SOLID', color: { r: 0.2, g: 0.4, b: 0.8, a: 1 } }] } });
  const listed = await h.send('list_resources', { kind: 'color' });
  assert.equal(listed.ok, true, listed.error);
  assert.deepEqual(listed.value.resources.map(resource => resource.variableId), ['paint-1']);
  assert.equal(listed.value.hasMore, false);
  const detail = await h.send('list_resources', { kind: 'color', variableId: 'paint-1' });
  assert.equal(detail.ok, true, `${detail.code}: ${detail.error}`);
  assert.equal(detail.value.color, '#3366CC');
});

test('B5: reading one color by id survives a host that cannot describe its variable groups', async () => {
  const h = await ensureHarness(), state = h.colors, collection = h.collection('Semantic');
  state.variables.push({ id: 'paint-1', name: 'Blue/600', type: 'PAINT', isExternal: false, collectionId: collection.id,
    modes: { [collection.modes[0].id]: [{ type: 'SOLID', color: { r: 0.2, g: 0.4, b: 0.8, a: 1 } }] } });
  // Same ambiguous shape the creation path already tolerates: a leaf that still carries children.
  h.mg.variables.getGroupList = () => [{ id: 'group', name: 'Color', isLeaf: false,
    children: [{ id: 'leaf', name: 'Text', isLeaf: true, children: [{ id: 'stray', name: 'Stray', isLeaf: true }] }] }];
  const detail = await h.send('list_resources', { kind: 'color', variableId: 'paint-1' });
  assert.equal(detail.ok, true, `${detail.code}: ${detail.error}`);
  assert.equal(detail.value.color, '#3366CC');
  assert.equal(detail.value.name, 'Blue/600');
});

test('B3: an unresolvable native group list never turns a confirmed creation into an unknown result', async () => {
  const h = await ensureHarness(), state = h.colors;
  // The host answers getGroupList with a leaf that still carries children: an ambiguous group identity.
  h.mg.variables.getGroupList = () => [{ id: 'group', name: 'Color', isLeaf: false,
    children: [{ id: 'leaf', name: 'Text', isLeaf: true, children: [{ id: 'stray', name: 'Stray', isLeaf: true }] }] }];
  const result = await h.send('ensure_color_variable', ensureArgs());
  assert.equal(result.ok, true, `${result.code}: ${result.hint}`);
  assert.equal(result.value.result, 'created'); assert.equal(result.value.variableId, state.variables[0].id);
  assert.equal(state.variables.length, 1);
});

test('B6: a padding-only layout patch leaves every other native layout field unchanged', async () => {
  const h = harness(); await h.ready; await h.authorize({ readOnly: false });
  const frame = h.mg.createFrame(); h.page.appendChild(frame);
  assert.equal((await h.send('update_node', { pageId: h.page.id, id: frame.id, patch: { layout: { flexMode: 'HORIZONTAL' } } })).ok, true);
  assert.equal(frame.flexWrap, 'NO_WRAP');
  // The native padding setter re-derives flexWrap on its own; the patch never asked for that.
  Object.defineProperty(frame, 'paddingTop', { configurable: true,
    get() { return frame._padTop ?? 0; }, set(value) { frame._padTop = value; frame.flexWrap = 'WRAP'; } });
  const result = await h.send('update_node', { pageId: h.page.id, id: frame.id, patch: { layout: { paddingTop: 24 } } });
  assert.equal(result.ok, true, result.error);
  assert.equal(frame._padTop, 24); assert.equal(frame.flexWrap, 'NO_WRAP');
});

test('B2: a batch height change applies to every sibling in an auto-layout column', async () => {
  const h = harness(); await h.ready; await h.authorize({ readOnly: false });
  const column = h.mg.createFrame(); h.page.appendChild(column);
  assert.equal((await h.send('update_node', { pageId: h.page.id, id: column.id, patch: { layout: { flexMode: 'VERTICAL', itemSpacing: 8 } } })).ok, true);
  const cards = ['A', 'B', 'C'].map(name => { const card = h.mg.createFrame(); card.name = name; card.layoutPositioning = 'AUTO'; column.appendChild(card); return card; });
  let y = 0;
  for (const card of cards) { card.y = y; y += 100 + 8; }
  // Native auto layout moves the siblings below a resized card: derived position, not a foreign edit.
  for (const card of cards) card.resize = function (width, height) {
    this.width = width; this.height = height;
    let next = 0;
    for (const sibling of column.children) { sibling.y = next; next += sibling.height + column.itemSpacing; }
  };
  const result = await h.send('update_nodes', { pageId: h.page.id, nodes: cards.map(card => ({ id: card.id })), patch: { height: 120 } });
  assert.equal(result.ok, true, result.error);
  assert.deepEqual(result.value.results.map(entry => entry.status), ['applied', 'applied', 'applied']);
});

test('sync_tree replaces a container whole, refuses a stale snapshot and refuses component children', async () => {
  const h = harness(); await h.ready; await h.authorize({ readOnly: false });
  const container = h.mg.createFrame(); h.page.appendChild(container);
  const keep = h.mg.createRectangle(); keep.name = 'Old'; container.appendChild(keep);
  const stale = [keep.id];
  const created = await h.send('sync_tree', { pageId: h.page.id, parentId: container.id, expectedChildIds: stale,
    nodes: [{ type: 'text', name: 'Headline', text: 'Hello', width: 200, textAutoResize: 'HEIGHT', fontSize: 14 }] });
  assert.equal(created.ok, true, created.error);
  assert.equal(keep.removed, true); assert.deepEqual(created.value.removedChildIds, [keep.id]);
  assert.equal(container.children.length, 1); assert.equal(container.children[0].name, 'Headline');
  const current = container.children.map(node => node.id);
  const again = await h.send('sync_tree', { pageId: h.page.id, parentId: container.id, expectedChildIds: stale, nodes: [{ type: 'rect', name: 'New' }] });
  rejected(again); assert.equal(again.code, 'CONFLICT');
  assert.deepEqual(container.children.map(node => node.id), current);
  const instance = h.node('INSTANCE'); container.appendChild(instance);
  const blocked = await h.send('sync_tree', { pageId: h.page.id, parentId: container.id, expectedChildIds: container.children.map(node => node.id), nodes: [{ type: 'rect', name: 'New' }] });
  rejected(blocked); assert.equal(blocked.code, 'UNSUPPORTED_CAPABILITY');
});

// --- N4 (text run weight/family/tracking) and the sync_tree kept-child contract. ---

test('N4: text run weight, family and letter spacing are written through native setters and read back', async () => {
  const h = harness(); await h.ready; await h.authorize({ readOnly: false });
  const created = await h.send('create_design', { pageId: h.page.id, nodes: [
    { type: 'text', name: 'Title', text: '产线 A 实时监控', width: 320, height: 26, fontSize: 20, lineHeight: 26,
      fontWeight: 600, fontFamily: 'Inter Semi', letterSpacing: 0.4 }] });
  assert.equal(created.ok, true, created.error);
  const id = created.value.rootIds[0];
  const read = (await h.send('get_node_tree', { pageId: h.page.id, nodeId: id })).value.root;
  assert.equal(read.fontWeight, 600); assert.equal(read.fontFamily, 'Inter Semi'); assert.equal(read.letterSpacing, 0.4);
  const patched = await h.send('update_node', { pageId: h.page.id, id, patch: { fontWeight: 400, letterSpacing: -0.2 } });
  assert.equal(patched.ok, true, patched.error);
  const after = (await h.send('get_node_tree', { pageId: h.page.id, nodeId: id })).value.root;
  assert.equal(after.fontWeight, 400); assert.equal(after.letterSpacing, -0.2); assert.equal(after.fontFamily, 'Inter Semi');
});

test('N4: a host without a run setter fails the weight write explicitly instead of reporting success', async () => {
  const h = harness(); await h.ready; await h.authorize({ readOnly: false });
  const created = await h.send('create_design', { pageId: h.page.id, nodes: [{ type: 'text', name: 'Heading', text: 'Heading', width: 120, height: 20 }] });
  assert.equal(created.ok, true, created.error);
  const text = h.mg.getNodeById(created.value.rootIds[0]);
  text.setRangeFontWeight = undefined;
  const result = await h.send('update_node', { pageId: h.page.id, id: text.id, patch: { fontWeight: 600 } });
  rejected(result, /no font-weight channel/); assert.equal(result.code, 'UNSUPPORTED_CAPABILITY');
  assert.equal(text.textStyles[0].textStyle.fontWeight, undefined);
});

test('N4: an unavailable font family fails as RESOURCE_NOT_FOUND even when the host throws on load', async () => {
  const h = harness(); await h.ready; await h.authorize({ readOnly: false });
  const created = await h.send('create_design', { pageId: h.page.id, nodes: [{ type: 'text', name: 'Label', text: 'Label', width: 120, height: 20 }] });
  assert.equal(created.ok, true, created.error);
  const id = created.value.rootIds[0];
  const family = h.mg.getNodeById(id).textStyles[0].textStyle.fontName.family;
  h.controls.fontHook = font => { if (font.family === 'Missing Face') throw new Error('load fontName failed'); };
  const result = await h.send('update_node', { pageId: h.page.id, id, patch: { fontFamily: 'Missing Face' } });
  rejected(result, /font unavailable: Missing Face/); assert.equal(result.code, 'RESOURCE_NOT_FOUND');
  assert.equal(h.mg.getNodeById(id).textStyles[0].textStyle.fontName.family, family);
});

test('N4: a run property write needs nonempty text, like lineHeight', async () => {
  const h = harness(); await h.ready; await h.authorize({ readOnly: false });
  const text = h.mg.createText(); h.page.appendChild(text);
  const result = await h.send('update_node', { pageId: h.page.id, id: text.id, patch: { letterSpacing: 1 } });
  rejected(result, /nonempty text/); assert.equal(result.code, 'UNSUPPORTED_CAPABILITY');
});

test('sync_tree keeps a declared instance child and applies the declared order', async () => {
  const h = harness(); await h.ready; await h.authorize({ readOnly: false });
  const container = h.mg.createFrame(); h.page.appendChild(container);
  const first = h.mg.createRectangle(); first.name = 'First'; container.appendChild(first);
  const instance = h.node('INSTANCE'); instance.name = 'Kept'; container.appendChild(instance);
  const last = h.mg.createRectangle(); last.name = 'Last'; container.appendChild(last);
  const result = await h.send('sync_tree', { pageId: h.page.id, parentId: container.id,
    expectedChildIds: container.children.map(node => node.id),
    nodes: [{ type: 'rect', name: 'New head' }, { type: 'existing', id: instance.id }, { type: 'rect', name: 'New tail' }] });
  assert.equal(result.ok, true, result.error);
  assert.deepEqual(result.value.keptChildIds, [instance.id]);
  assert.deepEqual(result.value.removedChildIds, [first.id, last.id]);
  assert.equal(instance.removed, false); assert.equal(instance.parent, container);
  assert.deepEqual(container.children.map(node => node.name), ['New head', 'Kept', 'New tail']);
});

test('sync_tree reorders kept children alone without creating anything', async () => {
  const h = harness(); await h.ready; await h.authorize({ readOnly: false });
  const container = h.mg.createFrame(); h.page.appendChild(container);
  const a = h.mg.createRectangle(); a.name = 'A'; container.appendChild(a);
  const b = h.mg.createRectangle(); b.name = 'B'; container.appendChild(b);
  const result = await h.send('sync_tree', { pageId: h.page.id, parentId: container.id,
    expectedChildIds: [a.id, b.id], nodes: [{ type: 'existing', id: b.id }, { type: 'existing', id: a.id }] });
  assert.equal(result.ok, true, result.error);
  assert.deepEqual(result.value.rootIds, []); assert.deepEqual(result.value.removedChildIds, []);
  assert.deepEqual(container.children.map(node => node.name), ['B', 'A']);
});

test('sync_tree refuses an existing entry that is not a current child of the container', async () => {
  const h = harness(); await h.ready; await h.authorize({ readOnly: false });
  const container = h.mg.createFrame(); h.page.appendChild(container);
  const child = h.mg.createRectangle(); child.name = 'Child'; container.appendChild(child);
  const result = await h.send('sync_tree', { pageId: h.page.id, parentId: container.id,
    expectedChildIds: [child.id], nodes: [{ type: 'existing', id: 'not-a-child' }] });
  rejected(result, /not a current child/); assert.equal(result.code, 'NODE_NOT_FOUND');
  assert.equal(child.removed, false);
});
