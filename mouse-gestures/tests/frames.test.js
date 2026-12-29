// Strokes that start in, end in or cross an embedded frame. Several copies of content.js share one tab.
'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const vm = require('vm');

const read = (f) => fs.readFileSync(path.join(__dirname, '..', 'src', f), 'utf8');
const tick = () => new Promise((r) => setTimeout(r, 5));

function openTab({ blocked = [], hosts = ['page.example', 'embed.example'], ancestorOrigins = true } = {}) {
  const did = [], sent = [], frames = [], onMessage = [];
  const tab = { id: 7, index: 0, windowId: 1 };
  const background = { URL, console };
  background.chrome = {
    runtime: { id: 'x', onMessage: { addListener: (fn) => onMessage.push(fn) } },
    tabs: {
      query: async () => [tab], update: async () => {}, reload: async () => did.push('reload'),
      remove: async () => did.push('close'), create: async () => did.push('new'),
      sendMessage: async (id, m) => { assert.equal(id, 7); for (const f of frames) f.receive(JSON.parse(JSON.stringify(m))); },
    },
  };
  vm.runInContext(read('background.js'), vm.createContext(background));
  const top = {};
  hosts.forEach((hostname, i) => {
    const listeners = {}, inbox = [];
    const window = i ? {} : top;
    const nothing = new Proxy({}, { get: () => () => {}, set: () => true });
    Object.assign(window, {
      top, length: i ? 0 : hosts.length - 1, innerWidth: 800, innerHeight: 600, devicePixelRatio: 1,
      history: { back: () => did.push('back'), forward: () => did.push('forward') },
      addEventListener: (t, fn) => (listeners[t] ||= []).push(fn),
      removeEventListener: (t, fn) => { listeners[t] = listeners[t].filter((f) => f !== fn); },
    });
    vm.runInContext(read('content.js'), vm.createContext({
      window, URL, console, requestAnimationFrame: () => 1, cancelAnimationFrame: () => {},
      location: { hostname, ...(i && ancestorOrigins ? { ancestorOrigins: ['https://' + hosts[0]] } : {}) },
      document: {
        visibilityState: 'visible', referrer: i ? 'https://' + hosts[0] + '/' : '',
        createElement: () => ({ style: { setProperty() {} }, getContext: () => nothing, remove() {} }),
        documentElement: { appendChild() {} },
      },
      chrome: {
        runtime: {
          id: 'x', onMessage: { addListener: (fn) => inbox.push(fn) },
          sendMessage: async (m) => { sent.push(m); onMessage.forEach((fn) => fn(m, { tab })); },
        },
        storage: { sync: { get: async (d) => ({ ...d, blockedSites: blocked }) }, onChanged: { addListener() {} } },
      },
    }));
    const fire = (type, e) => {
      const event = { isTrusted: true, prevented: false, preventDefault() { this.prevented = true; }, stopPropagation() {}, ...e };
      (listeners[type] || []).forEach((fn) => fn(event));
      return event;
    };
    frames.push({
      receive: (m) => inbox.forEach((fn) => fn(m)), fire,
      down: (x, y) => fire('mousedown', { button: 2, buttons: 2, clientX: x, clientY: y }),
      move: (...points) => points.forEach(([x, y]) => fire('mousemove', { buttons: 2, clientX: x, clientY: y })),
      up: (x, y) => { fire('mouseup', { button: 2, buttons: 0, clientX: x, clientY: y }); return fire('contextmenu', { button: 2 }).prevented; },
    });
  });
  return { did, sent, page: frames[0], embed: frames[1], frames };
}

test('a stroke inside a frame works like one on the page', async () => {
  const t = openTab();
  await tick();
  t.embed.down(100, 100);
  t.embed.move([100, 150], [100, 200]);
  assert.equal(t.embed.up(100, 220), true);
  await tick();
  assert.deepEqual(t.did, ['close']);
});

// Client positions jump at the border because every frame counts from its own corner.
for (const [name, from, to] of [['page to frame', 'page', 'embed'], ['frame to page', 'embed', 'page']]) {
  test(`a stroke from ${name} is read as one, and no menu opens`, async () => {
    for (const [step, want] of [[[0, 30], 'close'], [[0, -30], 'new'], [[-30, 0], 'back'], [[30, 0], 'forward']]) {
      const t = openTab();
      await tick();
      t[from].down(400, 400);
      t[from].move([400 + step[0], 400 + step[1]]);
      await tick();
      t[to].move([90 + step[0], 700 + step[1]], [90 + 2 * step[0], 700 + 2 * step[1]]);
      assert.equal(t[to].up(90 + 2 * step[0], 700 + 2 * step[1]), true);
      await tick();
      assert.deepEqual(t.did, [want], name);
    }
  });
}

test('right and back over a border reloads', async () => {
  const t = openTab();
  await tick();
  t.page.down(100, 100);
  t.page.move([140, 100]);
  await tick();
  t.embed.move([5, 40], [80, 40], [5, 40]);
  t.embed.up(5, 40);
  await tick();
  assert.deepEqual(t.did, ['reload']);
});

test('a canceled stroke does nothing, wherever it is canceled', async () => {
  for (const cancel of [(f) => f.fire('keydown', { key: 'Escape' }), (f) => assert.equal(f.fire('mousedown', { button: 0, buttons: 3 }).prevented, true)]) {
    const t = openTab();
    await tick();
    t.page.down(100, 100);
    t.page.move([100, 160]);
    await tick();
    t.embed.move([10, 10]);
    cancel(t.embed);
    await tick();
    assert.equal(t.embed.up(10, 200), true);
    await tick();
    assert.deepEqual(t.did, []);
  }
});

test('a plain right click still opens the menu in every frame, also after a crossing stroke', async () => {
  const t = openTab();
  await tick();
  t.page.down(100, 100);
  t.page.move([100, 160]);
  await tick();
  t.embed.move([10, 10]);
  t.embed.up(10, 60);
  await tick();
  for (const f of [t.embed, t.page, t.embed]) {
    f.down(50, 50);
    assert.equal(f.up(50, 50), false);
    await tick();
  }
});

test('a site on the off list is off inside its frames too, and a listed embed is off everywhere', async () => {
  for (const opts of [{ blocked: ['page.example'] }, { blocked: ['page.example'], ancestorOrigins: false }, { blocked: ['embed.example'] }]) {
    const t = openTab(opts);
    await tick();
    t.embed.down(100, 100);
    t.embed.move([100, 200]);
    assert.equal(t.embed.up(100, 200), false);
    await tick();
    assert.deepEqual(t.did, []);
  }
});

test('a page without frames sends nothing but the action', async () => {
  const t = openTab({ hosts: ['page.example'] });
  await tick();
  t.page.down(100, 100);
  t.page.move([100, 200]);
  t.page.up(100, 200);
  assert.deepEqual(JSON.parse(JSON.stringify(t.sent)), [{ action: 'closeTabFocusNext' }]);
});
