import vm from 'node:vm';
import { readFile } from 'node:fs/promises';
import { webcrypto } from 'node:crypto';
import WebSocket from 'ws';

const main = await readFile(new URL('../../plugin/main.js', import.meta.url), 'utf8');
const html = await readFile(new URL('../../plugin/ui.html', import.meta.url), 'utf8');
const script = html.match(/<script>([\s\S]*?)<\/script>/)[1];
export const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+a5S8AAAAASUVORK5CYII=', 'base64');

export function pluginHarness(port, saved = new Map(), options = {}) {
  const nodes = new Map(), events = new Map(), listeners = new Map(), sockets = [], timers = new Set();
  const elements = new Map();
  let serial = 0, uiChannel, disposed = false, heldControl;
  // The panel no longer ships scope, mode or permission controls: every canvas opens with full authority on the
  // current page. Read a control only when the markup still has it, otherwise expose the fixed new-contract value.
  const fixedDefaults = { scope: 'page', mode: 'edit', screenshots: true, resources: true, variableCreation: true, variableDeletion: true };
  const element = id => {
    if (!elements.has(id)) elements.set(id, { value: Object.hasOwn(fixedDefaults, id) && typeof fixedDefaults[id] === 'string' ? fixedDefaults[id] : '',
      checked: fixedDefaults[id] === true, disabled: false, textContent: '', open: false, hidden: false, onchange() {} });
    return elements.get(id);
  };
  const inMarkup = id => html.includes(`id="${id}"`);
  const selectValue = id => {
    const markup = html.match(new RegExp(`<select\\b[^>]*\\bid="${id}"[^>]*>([\\s\\S]*?)</select>`))?.[1];
    const options = [...(markup || '').matchAll(/<option\b([^>]*)>/g)];
    const attrs = options.find(([, value]) => /\bselected(?:\s|=|$)/.test(value))?.[1] ?? options[0]?.[1];
    return attrs?.match(/\bvalue="([^"]+)"/)?.[1] ?? fixedDefaults[id];
  };
  const checkboxChecked = id => new RegExp(`<input\\b(?=[^>]*\\bid="${id}")(?=[^>]*\\bchecked(?:\\s|=|>))[^>]*>`).test(html);
  Object.assign(element('port'), { value: String(port) });
  if (inMarkup('scope')) element('scope').value = selectValue('scope');
  if (inMarkup('mode')) element('mode').value = selectValue('mode');
  for (const id of ['screenshots', 'resources', 'variableCreation', 'variableDeletion']) if (inMarkup(id)) element(id).checked = checkboxChecked(id);
  const hostMessages = [], receipts = [];
  let receiveHost = !options.dropHostMessages;
  const parent = { postMessage(message) { uiChannel = message.channel; hostMessages.push(message); if (receiveHost) queueMicrotask(() => mg.ui.onmessage(message)); } };
  const forwardedSource = {};
  const deliver = message => listeners.get('message')?.({ source: options.forwardedMessages ? forwardedSource : options.selfMessages ? window : options.nativeMessages ? null : parent, data: options.stringMessages ? JSON.stringify(message) : message });
  function node(type, id = `node-${++serial}`) {
    const item = { type, id, name: type, x: 0, y: 0, width: 200, height: 100, removed: false, parent: null, fills: [], cornerRadius: 0,
      resize(w, h) { this.width = w; this.height = h; },
      remove() { for (const child of [...(this.children || [])]) child.remove(); this.removed = true; if (this.parent) this.parent.children = this.parent.children.filter(n => n !== this); this.parent = null; },
      clone() {
        const copy = node(type);
        for (const key of ['name','width','height','x','y','textAutoResize','characters','flexMode','fills','cornerRadius','itemSpacing','mainAxisSizingMode','crossAxisSizingMode','mainAxisAlignItems','crossAxisAlignItems','paddingTop','paddingRight','paddingBottom','paddingLeft','flexWrap','crossAxisSpacing','crossAxisAlignContent','isVisible','isLocked','rotation']) if (key in this) copy[key] = structuredClone(this[key]);
        this.parent.appendChild(copy);
        for (const child of [...(this.children || [])]) copy.appendChild(child.clone());
        return copy;
      },
      async exportAsync() { return new Uint8Array(png); },
    };
    if (['PAGE', 'FRAME'].includes(type)) {
      item.children = []; item.flexMode = 'NONE';
      item.appendChild = child => { if (child.parent) child.parent.children = child.parent.children.filter(n => n !== child); child.parent = item; item.children.push(child); };
      item.insertChild = (index, child) => { item.appendChild(child); item.children.pop(); item.children.splice(index, 0, child); };
    }
    if (type === 'TEXT') Object.assign(item, { characters: '', textAutoResize: 'WIDTH_AND_HEIGHT',
      textStyles: [{ textStyle: { fontName: { family: 'Test', style: 'Regular' } } }],
      setRangeFontSize() {},
      // Run setters write the same textStyles shape the host reports back, so readback stays honest.
      setRangeFontWeight(start, end, weight) { for (const segment of this.textStyles) segment.textStyle.fontWeight = weight; },
      setRangeLetterSpacing(start, end, spacing) { for (const segment of this.textStyles) segment.textStyle.letterSpacing = { ...spacing }; },
      setRangeFontName(start, end, font) { for (const segment of this.textStyles) segment.textStyle.fontName = { ...font }; } });
    if (type === 'FRAME') Object.assign(item, { mainAxisSizingMode: 'FIXED', crossAxisSizingMode: 'FIXED', mainAxisAlignItems: 'FLEX_START', crossAxisAlignItems: 'FLEX_START', itemSpacing: 0, paddingTop: 0, paddingRight: 0, paddingBottom: 0, paddingLeft: 0, flexWrap: 'NO_WRAP', crossAxisSpacing: 0, crossAxisAlignContent: 'AUTO' });
    if (type !== 'PAGE' && type !== 'DOCUMENT') Object.assign(item, { isVisible: true, isLocked: false, rotation: 0 });
    if (type === 'PAGE') item.selection = [];
    nodes.set(id, item); return item;
  }
  const page = node('PAGE', 'page-1'), frame = node('FRAME', 'frame-1');
  page.name = '集成测试页'; frame.name = '目标画板'; page.appendChild(frame); page.selection = [frame];
  const mg = { documentId: 'doc-1', document: { id: 'doc-1', name: '集成测试文件', currentPage: page },
    getNodeById: id => nodes.get(id), on: (name, callback) => events.set(name, callback),
    showUI() { if (typeof mg.ui.onmessage !== 'function') throw Error('Host receiver must be installed before showing UI'); }, commitUndo() {}, triggerUndo() {},
    createFrame: () => { const n = node('FRAME'); mg.document.currentPage.appendChild(n); return n; },
    createText: () => { const n = node('TEXT'); mg.document.currentPage.appendChild(n); return n; }, loadFontAsync: async () => true,
    createRectangle: () => { const n = node('RECTANGLE'); mg.document.currentPage.appendChild(n); return n; },
    clientStorage: { async getAsync(key) { return saved.get(key); }, async setAsync(key, value) { saved.set(key, structuredClone(value)); } },
    ui: { postMessage(message) {
      receipts.push(message);
      if (heldControl && message.kind === 'control_result' && hostMessages.find(m => m.id === message.id)?.action === heldControl.action) {
        // A retried control is the same step, so hold the whole run and let every deadline in it expire.
        if (--heldControl.remaining > 0) return;
        const { resolve } = heldControl; heldControl = null; resolve(message); return;
      }
      queueMicrotask(() => deliver(message));
    } },
    viewport: options.viewportLocate ? { scrollAndZoomIntoView() {} } : undefined,
  };
  const setTimer = (fn, ms) => { if (disposed) return null; const timer = setTimeout(() => { timers.delete(timer); fn(); }, ms); timers.add(timer); return timer; };
  const clearTimer = timer => { clearTimeout(timer); timers.delete(timer); };
  vm.runInNewContext(main, { mg, Uint8Array, __html__: html, setTimeout: setTimer, clearTimeout: clearTimer }, { filename: 'plugin/main.js' });
  class Socket extends WebSocket { constructor(url) { super(url); this.on('error', () => {}); sockets.push(this); } }
  const window = { addEventListener: (name, callback) => listeners.set(name, callback) };
  const uiTimer = (fn, ms) => setTimer(fn, options.uiDelays?.[ms] ?? ms);
  vm.runInNewContext(script, { document: { getElementById: element }, window, parent, crypto: Object.hasOwn(options, 'crypto') ? options.crypto : webcrypto, Uint8Array, TextEncoder, WebSocket: Socket, setTimeout: uiTimer, clearTimeout: clearTimer }, { filename: 'plugin/ui.html' });
  return { element, mg, nodes, page, frame, events, saved, sockets, deliver, hostMessages, receipts, channel: () => uiChannel,
    createPage: id => node('PAGE', id),
    holdNextControlReceipt(action, count = 1) {
      if (heldControl) throw Error('A control receipt is already on hold');
      return new Promise(resolve => { heldControl = { action, remaining: count, resolve }; });
    },
    resumeHost() { receiveHost = true; },
    deliverEvent(event) { listeners.get('message')?.(event); },
    async close() { disposed = true; for (const timer of timers) clearTimeout(timer); for (const ws of sockets) ws.terminate(); await new Promise(resolve => setImmediate(resolve)); },
  };
}
export async function until(predicate, label, timeout = 5000) {
  const end = Date.now() + timeout;
  while (!predicate()) {
    if (Date.now() > end) throw Error('Timed out: ' + label);
    await new Promise(resolve => setTimeout(resolve, 20));
  }
}
