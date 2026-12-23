// The right-click menu, dragging text, closing tabs and the options page.
'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const vm = require('vm');

const SRC = path.join(__dirname, '..', 'src');
const read = (f) => fs.readFileSync(path.join(SRC, f), 'utf8');
const tick = () => new Promise((r) => setTimeout(r, 5));
const DEFAULTS = { minDistance: 60, blockedSites: [] };

function run(file, sandbox) {
  Object.assign(sandbox, { console, URL, setTimeout, clearTimeout });
  sandbox.globalThis = sandbox;
  vm.createContext(sandbox);
  vm.runInContext(read(file), sandbox, { filename: file });
}

async function openTab({ saved = {}, hostname = 'example.com' } = {}) {
  const listeners = {}, did = [], changed = [];
  let trails = 0;
  const window = {
    innerWidth: 1280, innerHeight: 720, devicePixelRatio: 1,
    history: { back: () => did.push('back'), forward: () => did.push('forward') },
    addEventListener: (t, fn) => (listeners[t] ||= []).push(fn),
    removeEventListener: (t, fn) => { listeners[t] = listeners[t].filter((f) => f !== fn); },
  };
  const ctx = new Proxy({}, { get: () => () => {}, set: () => true });
  const chrome = {
    runtime: { id: 'x', sendMessage: async (m) => { did.push(m.action); } },
    storage: { sync: { get: async (d) => ({ ...d, ...saved }) }, onChanged: { addListener: (fn) => changed.push(fn) } },
  };
  run('content.js', {
    window, chrome, location: { hostname }, requestAnimationFrame: () => 1, cancelAnimationFrame: () => {},
    document: {
      visibilityState: 'visible',
      createElement: () => ({ style: { setProperty() {} }, getContext: () => ctx, remove: () => { trails--; } }),
      documentElement: { appendChild: () => { trails++; } },
    },
  });
  await tick();
  const fire = (type, e) => {
    const event = { isTrusted: true, prevented: false, stopped: false, preventDefault() { this.prevented = true; }, stopPropagation() { this.stopped = true; }, ...e };
    for (const fn of listeners[type] || []) fn(event);
    return event;
  };
  // Returns the events the page would have seen.
  const drag = (button, held, [x0, y0], [x1, y1], menu = true) => {
    const seen = [fire('mousedown', { button, buttons: held, clientX: x0, clientY: y0 })];
    for (let i = 1; i <= 10; i++) seen.push(fire('mousemove', { buttons: held, clientX: x0 + (x1 - x0) * i / 10, clientY: y0 + (y1 - y0) * i / 10 }));
    seen.push(fire('mouseup', { button, buttons: 0, clientX: x1, clientY: y1 }));
    if (button === 2 && menu) seen.push(fire('contextmenu', { button: 2 }));
    return seen;
  };
  return { fire, drag, did, trails: () => trails, change: async (next) => { saved = next; changed.forEach((fn) => fn({}, 'sync')); await tick(); } };
}

test('a plain right click opens the menu, also right after a gesture', async () => {
  const p = await openTab();
  assert.equal(p.drag(2, 2, [300, 300], [300, 300]).at(-1).prevented, false);
  assert.equal(p.drag(2, 2, [300, 300], [150, 300]).at(-1).prevented, true);
  assert.equal(p.drag(2, 2, [300, 300], [300, 300]).at(-1).prevented, false);
  assert.deepEqual(p.did, ['back']);
});

test('dragging or selecting text with the left button is never touched', async () => {
  const p = await openTab();
  for (const to of [[100, 300], [500, 300], [300, 100], [300, 500]]) {
    const seen = p.drag(0, 1, [300, 300], to);
    seen.push(p.fire('click', { button: 0 }));
    assert.ok(seen.every((e) => !e.prevented && !e.stopped));
  }
  assert.deepEqual([p.did, p.trails()], [[], 0]);
});

test('pressing the right button while dragging text does not start a gesture', { todo: true }, async () => {
  const p = await openTab();
  p.fire('mousedown', { button: 0, buttons: 1, clientX: 300, clientY: 200 });
  p.drag(2, 3, [300, 200], [300, 400]);
  assert.deepEqual(p.did, []);
  const click = p.fire('click', { button: 0 });
  assert.equal(click.prevented, false);
});

test('the keyboard menu key works after a gesture whose own menu event never came', { todo: true }, async () => {
  const p = await openTab();
  p.drag(2, 2, [300, 300], [300, 100], false);
  p.fire('keydown', { key: 'ContextMenu' });
  assert.equal(p.fire('contextmenu', { button: 0 }).prevented, false);
});

test('holding Escape keeps the menu closed until the right button is released', async () => {
  const p = await openTab();
  p.fire('mousedown', { button: 2, buttons: 2, clientX: 300, clientY: 300 });
  p.fire('mousemove', { buttons: 2, clientX: 200, clientY: 300 });
  for (let i = 0; i < 3; i++) p.fire('keydown', { key: 'Escape' });
  p.fire('mouseup', { button: 2, buttons: 0, clientX: 200, clientY: 300 });
  assert.equal(p.fire('contextmenu', { button: 2 }).prevented, true);
  assert.deepEqual([p.did, p.trails()], [[], 0]);
});

test('a left click during a stroke cancels it and the menu stays closed', async () => {
  const p = await openTab();
  p.fire('mousedown', { button: 2, buttons: 2, clientX: 300, clientY: 300 });
  p.fire('mousemove', { buttons: 2, clientX: 200, clientY: 300 });
  p.fire('mousedown', { button: 0, buttons: 3, clientX: 200, clientY: 300 });
  p.fire('mouseup', { button: 2, buttons: 0, clientX: 200, clientY: 300 });
  assert.equal(p.fire('contextmenu', { button: 2 }).prevented, true);
  assert.deepEqual(p.did, []);
});

test('the middle button does not restart a stroke', async () => {
  const p = await openTab();
  p.fire('mousedown', { button: 2, buttons: 2, clientX: 300, clientY: 300 });
  p.fire('mousemove', { buttons: 2, clientX: 250, clientY: 300 });
  p.fire('mousedown', { button: 1, buttons: 6, clientX: 250, clientY: 300 });
  p.fire('mousemove', { buttons: 6, clientX: 200, clientY: 300 });
  p.fire('mouseup', { button: 2, buttons: 4, clientX: 200, clientY: 300 });
  assert.deepEqual(p.did, ['back']);
});

test('changed options reach tabs that are already open', async () => {
  const p = await openTab();
  await p.change({ minDistance: 200 });
  p.drag(2, 2, [300, 300], [150, 300]);
  await p.change({ blockedSites: ['example.com'] });
  const blocked = p.drag(2, 2, [500, 300], [100, 300]);
  assert.deepEqual(p.did, []);
  assert.equal(blocked.at(-1).prevented, false);
  await p.change({});
  p.drag(2, 2, [300, 300], [150, 300]);
  assert.deepEqual(p.did, ['back']);
});

test('damaged saved options fall back to the defaults', async () => {
  for (const saved of [{ minDistance: 'x', blockedSites: 'example.com' }, { minDistance: null, blockedSites: null }, { blockedSites: ['', null, 5] }]) {
    const p = await openTab({ saved });
    p.drag(2, 2, [300, 300], [250, 300]);
    p.drag(2, 2, [300, 300], [235, 300]);
    assert.deepEqual(p.did, ['back']);
  }
});

function background(tabs, failUpdate) {
  let onMessage;
  const did = [];
  run('background.js', { chrome: {
    runtime: { id: 'x', onMessage: { addListener: (fn) => { onMessage = fn; } } },
    tabs: {
      query: async () => tabs,
      update: async (id) => { if (failUpdate) throw new Error('No tab with id'); did.push('activate ' + id); },
      remove: async (id) => { did.push('close ' + id); },
      create: async ({ index, windowId, openerTabId }) => { did.push(`open ${windowId}/${index} from ${openerTabId}`); },
      reload: async (id) => { did.push('reload ' + id); },
    },
  } });
  return { did, send: async (action, tab) => { onMessage({ action }, { tab }); await tick(); } };
}

test('the tab is closed even when its neighbour cannot be activated', { todo: true }, async () => {
  const tabs = [{ id: 1, index: 0, windowId: 1 }, { id: 2, index: 1, windowId: 1 }];
  const b = background(tabs, true);
  await b.send('closeTabFocusNext', tabs[0]);
  assert.deepEqual(b.did, ['close 1']);
});

test('the right neighbour is activated whatever order the browser lists the tabs in', async () => {
  const tabs = [{ id: 3, index: 2, windowId: 1 }, { id: 1, index: 0, windowId: 1 }, { id: 2, index: 1, windowId: 1 }];
  const b = background(tabs);
  await b.send('closeTabFocusNext', tabs[2]);
  assert.deepEqual(b.did, ['activate 3', 'close 2']);
});

test('each gesture acts on the tab it was drawn in', async () => {
  const tabs = [{ id: 1, index: 0, windowId: 3 }, { id: 2, index: 1, windowId: 3 }];
  const b = background(tabs);
  await b.send('newTabAfterCurrent', tabs[1]);
  await b.send('reload', tabs[0]);
  await b.send('closeTabFocusNext', tabs[1]);
  assert.deepEqual(b.did, ['open 3/2 from 2', 'reload 1', 'activate 1', 'close 2']);
});

async function openOptions(saved = {}, failSave = false) {
  const els = {};
  const $ = (id) => (els[id] ||= { value: '', textContent: '', on: {}, addEventListener(t, fn) { this.on[t] = fn; } });
  run('options.js', {
    document: { getElementById: $, querySelectorAll: () => [] },
    chrome: {
      runtime: { id: 'x' }, i18n: { getMessage: (k) => k },
      storage: { sync: { get: async (d) => ({ ...d, ...saved }), set: async (o) => { if (failSave) throw new Error('quota'); Object.assign(saved, JSON.parse(JSON.stringify(o))); } } },
    },
  });
  await tick();
  const change = async (id, value) => { $(id).value = value; await Promise.resolve($(id).on.change()).catch(() => {}); };
  return { $, saved, change };
}

test('the options page shows what is saved, or the defaults', async () => {
  const empty = await openOptions();
  assert.deepEqual([empty.$('minDistance').value, empty.$('blockedSites').value], [DEFAULTS.minDistance, '']);
  const set = await openOptions({ minDistance: 90, blockedSites: ['a.com', 'b.com'] });
  assert.deepEqual([set.$('minDistance').value, set.$('blockedSites').value], [90, 'a.com\nb.com']);
});

test('saving one option keeps the other', async () => {
  const o = await openOptions({ minDistance: 90, blockedSites: ['a.com'] });
  await o.change('minDistance', '120');
  assert.deepEqual(o.saved, { minDistance: 120, blockedSites: ['a.com'] });
  assert.equal(o.$('status').textContent, 'optSaved');
  await o.change('blockedSites', 'a.com\nb.com');
  assert.deepEqual(o.saved, { minDistance: 120, blockedSites: ['a.com', 'b.com'] });
});

test('nothing is reported as saved when saving fails', async () => {
  const o = await openOptions({}, true);
  await o.change('minDistance', '120');
  assert.equal(o.$('status').textContent, '');
});

test('a length out of range is saved as the default and shown that way', { todo: true }, async () => {
  const o = await openOptions();
  for (const bad of ['500', '5', '']) {
    await o.change('minDistance', bad);
    assert.equal(o.saved.minDistance, 60);
    assert.equal(Number(o.$('minDistance').value), 60);
  }
});

test('pasted addresses become plain host names', async () => {
  const o = await openOptions();
  await o.change('blockedSites', ' https://www.Example.com/maps?x=1 \n\nexample.com\nmaps.other.org/path\nhttp://localhost:8080/');
  assert.deepEqual(o.saved.blockedSites, ['example.com', 'maps.other.org', 'localhost']);
});

for (const [typed, hostname] of [['example.com:8080', 'example.com'], ['bücher.example', 'xn--bcher-kva.example'], ['192.168.1.5:3000/app', '192.168.1.5']]) {
  test(`gestures are really off on a site entered as ${typed}`, { todo: true }, async () => {
    const o = await openOptions();
    await o.change('blockedSites', typed);
    const p = await openTab({ saved: o.saved, hostname });
    p.drag(2, 2, [300, 300], [150, 300]);
    assert.deepEqual(p.did, []);
  });
}
