/**
 * Tests for the Firefox build: bulk suspend without lost updates, restoring when a record is missing,
 * bulk restore from a multi-selection, discard rules, automatic suspension rules and background restarts.
 *
 * Run:  node tests/blob-race.test.js
 */
'use strict';

const fs = require('fs');
const path = require('path');
const vm = require('vm');

const SRC = fs.readFileSync(path.join(__dirname, '..', 'src', 'background.js'), 'utf8');
const MSGS = JSON.parse(fs.readFileSync(path.join(__dirname, '..', 'src', '_locales', 'en', 'messages.json'), 'utf8'));
const EXT_ORIGIN = 'moz-extension://11111111-2222-3333-4444-555555555555/';
const SUSPEND_PREFIX = EXT_ORIGIN + 'suspend/suspend.html';
// Base64 of "BLUE"; the favicon stub decodes any data URL containing it to blue pixels.
const BLUE_ICON_MARK = 'QkxVRQ';

let pass = 0;
let fail = 0;

function check(name, cond, extra) {
  if (cond) {
    pass++;
    console.log('  OK   ' + name);
  } else {
    fail++;
    console.log('  FAIL ' + name + (extra ? '  -> ' + extra : ''));
  }
}

const tick = () => new Promise((r) => setTimeout(r, 40));
// Long enough for the discard path to finish (FAVICON_PERSIST_GRACE_MS is 350 ms).
// A short tick would let "was not discarded" checks pass for the wrong reason.
const settle = () => new Promise((r) => setTimeout(r, 700));

function createBrowserWorld(tabs) {
  return { local: {}, session: {}, tabs, updates: [], created: [], discarded: [], menus: {} };
}

function boot(world, opts) {
  const L = {
    onInstalled: [], onStartup: [], onMessage: [], onAlarm: [], onCommand: [],
    tabActivated: [], tabUpdated: [], tabMoved: [], tabCreated: [], tabRemoved: [],
    menuShown: [], menuClicked: [],
  };
  // A storage stub without latency serializes read-modify-write races and hides them.
  const ioLatency = (opts && opts.storageLatency)
    ? () => new Promise((r) => setTimeout(r, opts.storageLatency))
    : () => Promise.resolve();
  const ev = (arr) => ({
    addListener: (fn) => arr.push(fn),
    removeListener: (fn) => { const i = arr.indexOf(fn); if (i !== -1) arr.splice(i, 1); },
  });
  const clone = (v) => JSON.parse(JSON.stringify(v));
  const alarms = {};

  const browserApi = {
    i18n: { getMessage: (k) => (MSGS[k] || {}).message || k },
    runtime: {
      getURL: (p) => EXT_ORIGIN + String(p).replace(/^\//, ''),
      onInstalled: ev(L.onInstalled),
      onStartup: ev(L.onStartup),
      onMessage: ev(L.onMessage),
    },
    storage: {
      local: {
        get: async (key) => {
          await ioLatency();
          return key in world.local ? { [key]: clone(world.local[key]) } : {};
        },
        set: async (obj) => { await ioLatency(); Object.assign(world.local, clone(obj)); },
      },
      session: {
        get: async (key) => (key in world.session ? { [key]: clone(world.session[key]) } : {}),
        set: async (obj) => { Object.assign(world.session, clone(obj)); },
      },
      onChanged: ev([]),
    },
    alarms: {
      create: (name, info) => { alarms[name] = info; },
      get: async (name) => alarms[name] || null,
      clear: async (name) => { delete alarms[name]; },
      onAlarm: ev(L.onAlarm),
    },
    commands: { onCommand: ev(L.onCommand) },
    action: { openPopup: async () => {} },
    menus: {
      removeAll: async () => { world.menus = {}; },
      create: (o) => { world.menus[o.id] = Object.assign({}, o); },
      update: async (id, patch) => { Object.assign(world.menus[id] || {}, patch); },
      refresh: () => {},
      onShown: ev(L.menuShown),
      onClicked: ev(L.menuClicked),
    },
    tabs: {
      query: async (q) => {
        const f = q || {};
        return world.tabs.filter((t) =>
          (f.windowId === undefined || t.windowId === f.windowId) &&
          (f.active === undefined || t.active === f.active) &&
          (f.highlighted === undefined || Boolean(t.highlighted) === f.highlighted)
        ).map(clone);
      },
      get: async (id) => {
        const t = world.tabs.find((x) => x.id === id);
        if (!t) throw new Error('No tab with id ' + id);
        return clone(t);
      },
      update: async (id, props) => {
        if (world.onUpdate) world.onUpdate(id, props);
        world.updates.push(Object.assign({ id: id }, props));
        const t = world.tabs.find((x) => x.id === id);
        if (t) Object.assign(t, props);
        return t ? clone(t) : null;
      },
      create: async (props) => { world.created.push(props); return Object.assign({ id: 999 }, props); },
      discard: async (id) => { world.discarded.push(id); },
      onActivated: ev(L.tabActivated), onUpdated: ev(L.tabUpdated),
      onMoved: ev(L.tabMoved), onCreated: ev(L.tabCreated), onRemoved: ev(L.tabRemoved),
    },
  };

  const sandbox = {
    browser: browserApi, console: console,
    setTimeout: setTimeout, clearTimeout: clearTimeout,
    Promise: Promise, Date: Date, Math: Math, JSON: JSON,
    Object: Object, Array: Array, Set: Set, Map: Map,
    String: String, Number: Number, Boolean: Boolean, Error: Error,
    URL: URL, URLSearchParams: URLSearchParams, crypto: crypto,
    Uint8Array: Uint8Array, RegExp: RegExp, TextEncoder: TextEncoder, structuredClone: structuredClone,
    fetch: async () => { throw new Error('offline in test'); },
    createImageBitmap: async () => { throw new Error('offline in test'); },
    OffscreenCanvas: function () { throw new Error('offline in test'); },
    FileReader: function () { throw new Error('offline in test'); },
  };

  if (opts && opts.favicon) {
    const delay = (ms) => new Promise((r) => setTimeout(r, ms));
    const noop = () => {};
    sandbox.Blob = Blob;
    sandbox.fetch = async (url) => {
      await delay(40);
      const blob = new Blob([new Uint8Array([1, 2, 3, 4])]);
      blob.tint = String(url).indexOf(BLUE_ICON_MARK) !== -1 ? 'blue' : 'grey';
      blob.svg = String(url).indexOf('.svg') !== -1 || String(url).indexOf('image/svg') !== -1;
      return { ok: true, headers: { get: () => null }, blob: async () => blob };
    };
    sandbox.AbortController = AbortController;
    sandbox.createImageBitmap = async (blob) => {
      if (blob && blob.svg) { const e = new Error('svg'); e.name = 'InvalidStateError'; throw e; }
      return { width: 32, height: 32, close: noop, tint: blob && blob.tint };
    };
    sandbox.Image = function () { this.naturalWidth = 32; this.tint = 'grey'; this.decode = async () => {}; };
    sandbox.OffscreenCanvas = function () {
      let tint = 'grey';
      return {
        getContext: () => ({
          filter: '', fillStyle: '',
          drawImage: (img) => { tint = (img && img.tint) || 'grey'; },
          beginPath: noop, arc: noop, fill: noop, roundRect: noop,
          getImageData: (x, y, w, h) => {
            const data = new Uint8ClampedArray(w * h * 4);
            for (let i = 0; i < data.length; i += 4) {
              if (tint === 'blue') { data[i] = 20; data[i + 1] = 90; data[i + 2] = 240; }
              else { data[i] = data[i + 1] = data[i + 2] = 128; }
              data[i + 3] = 255;
            }
            return { data };
          },
        }),
        convertToBlob: async () => new Blob([new Uint8Array([137, 80, 78, 71])]),
      };
    };
    sandbox.FileReader = function () {
      this.readAsDataURL = () => {
        this.result = 'data:image/png;base64,iVBORw0KGgo=';
        setTimeout(() => this.onload && this.onload(), 1);
      };
    };
  }

  sandbox.globalThis = sandbox;
  vm.createContext(sandbox);
  vm.runInContext(SRC, sandbox, { filename: 'background.js' });
  return { L: L, alarms: alarms };
}

(async () => {
  console.log('\n-- Bulk suspend (12 tabs) --');
  const N = 12;
  const many = [];
  for (let i = 1; i <= N; i++) {
    many.push({
      id: i, index: i - 1, windowId: 1, active: i === 1, highlighted: true,
      pinned: false, discarded: false,
      url: 'https://ayni.example/sayfa' + i, title: 'Sayfa ' + i,
      favIconUrl: 'https://ayni.example/favicon.ico',
    });
  }
  const w1 = createBrowserWorld(many);
  const sw1 = boot(w1, { favicon: true, storageLatency: 5 });
  for (const fn of sw1.L.onInstalled) await fn();
  for (const fn of sw1.L.onCommand) await fn('toggle-suspend');
  await settle();
  await settle();

  const stored = w1.local.suspended || {};
  const uuids = Object.keys(stored);
  check(N + ' tabs ALL in the `suspended` blob',
    uuids.length === N, uuids.length + '/' + N);
  const withGrey = uuids.filter((u) => stored[u].greyFavIconUrl);
  check('EVERY grayscale favicon was written (icon consistency)',
    withGrey.length === N, withGrey.length + '/' + N + ' ikon yazildi');

  console.log('\n-- Missing record: restore from the URL parameter --');
  const lostUrl = SUSPEND_PREFIX + '?id=lost&url=' +
    encodeURIComponent('https://kayip.example/makale') + '&t=Kayip&ts=1';
  const w2 = createBrowserWorld([
    { id: 1, index: 0, windowId: 1, active: true, highlighted: true, pinned: false,
      url: lostUrl, title: 'Kayip' },
  ]);
  w2.local.suspended = {};
  const sw2 = boot(w2);
  for (const fn of sw2.L.onInstalled) await fn();
  for (const fn of sw2.L.onCommand) await fn('toggle-suspend');
  await tick();
  check('with a missing record the correct URL opens, not a blank page',
    w2.updates.some((u) => u.url === 'https://kayip.example/makale'),
    JSON.stringify(w2.updates));
  check('did not fall back to about:newtab',
    !w2.updates.some((u) => u.url === 'about:newtab'), JSON.stringify(w2.updates));

  const loopUrl = SUSPEND_PREFIX + '?id=loop&url=' +
    encodeURIComponent(SUSPEND_PREFIX + '?id=x') + '&t=L&ts=1';
  const w3 = createBrowserWorld([
    { id: 1, index: 0, windowId: 1, active: true, highlighted: true, pinned: false,
      url: loopUrl, title: 'L' },
  ]);
  w3.local.suspended = {};
  const sw3 = boot(w3);
  for (const fn of sw3.L.onInstalled) await fn();
  for (const fn of sw3.L.onCommand) await fn('toggle-suspend');
  await tick();
  check('a loop back to the suspend page is refused',
    w3.updates.every((u) => String(u.url || '').indexOf(SUSPEND_PREFIX) !== 0),
    JSON.stringify(w3.updates));

  console.log('\n-- Background restart keeps idle clocks --');
  const w2b = createBrowserWorld([
    { id: 1, index: 0, windowId: 1, active: true, highlighted: true, pinned: false,
      url: 'https://one.example/', title: 'One', favIconUrl: '' },
    { id: 2, index: 1, windowId: 1, active: false, highlighted: false, pinned: false,
      url: 'https://two.example/', title: 'Two', favIconUrl: '' },
  ]);
  w2b.local.autoSuspend = { enabled: true, thresholdMinutes: 15 };
  const sw2b = boot(w2b);
  for (const fn of sw2b.L.onInstalled) await fn();
  w2b.session.tabState.lastActive[2] = Date.now() - 20 * 60 * 1000;
  const sw2c = boot(w2b);
  for (const fn of sw2c.L.onAlarm) await fn({ name: 'auto-suspend-check' });
  await tick();
  check('after a restart the idle tab is still auto-suspended',
    w2b.updates.some((u) => u.id === 2 && String(u.url || '').indexOf(SUSPEND_PREFIX) === 0), JSON.stringify(w2b.updates));
  check('after a restart the active tab is left alone',
    !w2b.updates.some((u) => u.id === 1), JSON.stringify(w2b.updates));
  check('a restart does not reset the idle clock of other tabs',
    w2b.session.tabState.lastActive[2] <= Date.now() - 19 * 60 * 1000 || w2b.updates.length > 0);

  console.log('\n-- Bulk restore (multi-selection) --');
  const susUrl = (i) => SUSPEND_PREFIX + '?id=u' + i + '&url=' +
    encodeURIComponent('https://geri.example/' + i) + '&t=G' + i + '&ts=1';
  const allSus = [];
  const store = {};
  for (let i = 1; i <= 4; i++) {
    allSus.push({ id: i, index: i - 1, windowId: 1, active: i === 1, highlighted: true,
      pinned: false, url: susUrl(i), title: 'G' + i });
    store['u' + i] = { originalUrl: 'https://geri.example/' + i, title: 'G' + i };
  }
  const w4 = createBrowserWorld(allSus);
  w4.local.suspended = store;
  const sw4 = boot(w4);
  for (const fn of sw4.L.onInstalled) await fn();
  for (const fn of sw4.L.onCommand) await fn('toggle-suspend');
  await tick();
  const geri = [1, 2, 3, 4].filter((i) =>
    w4.updates.some((u) => u.id === i && u.url === 'https://geri.example/' + i));
  check('with all suspended, all 4 tabs were restored',
    geri.length === 4, 'geri yuklenen: ' + geri.join(','));
  check('restored records were removed from storage',
    Object.keys(w4.local.suspended || {}).length === 0,
    JSON.stringify(Object.keys(w4.local.suspended || {})));

  const w5 = createBrowserWorld([
    { id: 1, index: 0, windowId: 1, active: true, highlighted: true, pinned: false,
      url: susUrl(1), title: 'G1' },
    { id: 2, index: 1, windowId: 1, active: false, highlighted: true, pinned: false,
      url: 'https://acik.example/', title: 'Acik' },
  ]);
  w5.local.suspended = { u1: { originalUrl: 'https://geri.example/1', title: 'G1' } };
  const sw5 = boot(w5);
  for (const fn of sw5.L.onInstalled) await fn();
  for (const fn of sw5.L.onCommand) await fn('toggle-suspend');
  await tick();
  check('in a mixed selection the open tab was suspended',
    w5.updates.some((u) => u.id === 2 && String(u.url).indexOf(SUSPEND_PREFIX) === 0),
    JSON.stringify(w5.updates));
  check('in a mixed selection the suspended tab was NOT restored',
    !w5.updates.some((u) => u.id === 1), JSON.stringify(w5.updates));

  console.log('\n-- Pinned tab handling --');
  const w6 = createBrowserWorld([
    { id: 1, index: 0, windowId: 1, active: true, highlighted: true, pinned: true,
      url: 'https://pinli.example/', title: 'Pinli' },
  ]);
  const sw6 = boot(w6);
  for (const fn of sw6.L.onInstalled) await fn();
  for (const fn of sw6.L.onCommand) await fn('toggle-suspend');
  await tick();
  check('a pinned tab can be suspended by hand',
    w6.updates.some((u) => String(u.url).indexOf(SUSPEND_PREFIX) === 0),
    JSON.stringify(w6.updates));
  check('suspending did not touch the pinned state',
    !w6.updates.some((u) => 'pinned' in u), JSON.stringify(w6.updates));

  console.log('\n-- Fixes ported from the Chromium build --');
  const msg = (swx, message, sender) => swx.L.onMessage[0](message, sender || {});

  const pctUrl = SUSPEND_PREFIX + '?id=pct&url=' + encodeURIComponent('https://a.example/?q=100%25') +
    '&t=' + encodeURIComponent('50% off') + '&ts=1';
  const wD = createBrowserWorld([
    { id: 1, index: 0, windowId: 1, active: true, pinned: false, url: pctUrl, title: 'x' },
  ]);
  const swD = boot(wD);
  const exp = await msg(swD, { action: 'get-all-tabs-for-export' });
  check('a URL and title containing % survive without double decoding',
    exp.tabs && exp.tabs[0] && exp.tabs[0].url === 'https://a.example/?q=100%25' && exp.tabs[0].title === '50% off',
    JSON.stringify(exp));

  const wA = createBrowserWorld([{ id: 1, index: 0, windowId: 1, active: true, pinned: false, url: 'https://p.example/', title: 'P' }]);
  const swA = boot(wA);
  const preset = { periodInMinutes: 15, delayInMinutes: 15, marker: true };
  swA.alarms['tab-backup'] = preset;
  for (const fn of swA.L.onInstalled) await fn();
  await tick();
  check('the backup alarm was not reset', swA.alarms['tab-backup'] === preset, JSON.stringify(swA.alarms['tab-backup']));

  wA.local.backups = [{ timestamp: 't2', tabCount: 0, tabs: [] }, { timestamp: 't1', tabCount: 0, tabs: [] }];
  await msg(swA, { action: 'delete-backup', timestamp: 't1' });
  check('delete-backup removed the right backup by timestamp',
    wA.local.backups.length === 1 && wA.local.backups[0].timestamp === 't2',
    JSON.stringify(wA.local.backups.map((b) => b.timestamp)));

  for (const bad of ['DATA:text/html,<b>x</b>', ' javascript:alert(1)', 'file:///c:/x', 'moz-extension://x/y.html', 'about:config']) {
    await msg(swA, { action: 'restore-tab', url: bad, asSuspended: false });
  }
  check('non-http(s) addresses are NOT opened by restore-tab', wA.created.length === 0, JSON.stringify(wA.created));
  await msg(swA, { action: 'restore-tab', url: 'https://ok.example/', asSuspended: false });
  check('an http(s) address is opened by restore-tab', wA.created.length === 1, JSON.stringify(wA.created));
  const foreign = await msg(swA, { action: 'get-backups' }, { id: 'baska-eklenti' });
  check('a message from a foreign sender is rejected', Boolean(foreign && foreign.error), JSON.stringify(foreign));

  const wQ = createBrowserWorld([
    { id: 1, index: 0, windowId: 1, active: true, pinned: false,
      url: SUSPEND_PREFIX + '?id=shared&url=https%3A%2F%2Fq.example%2F&t=Q&ts=1', title: 'Q' },
    { id: 2, index: 1, windowId: 1, active: false, pinned: false,
      url: SUSPEND_PREFIX + '?id=shared&url=https%3A%2F%2Fq.example%2F&t=Q&ts=1', title: 'Q2' },
  ]);
  wQ.local.suspended = { shared: { originalUrl: 'https://q.example/', title: 'Q', suspendedAt: new Date().toISOString() } };
  const swQ = boot(wQ);
  for (const fn of swQ.L.onInstalled) await fn();
  await msg(swQ, { action: 'unsuspend' }, { tab: wQ.tabs[0] });
  check('restoring a duplicated tab did not delete the shared record',
    Boolean(wQ.local.suspended && wQ.local.suspended.shared), JSON.stringify(wQ.local.suspended));

  const wR = createBrowserWorld([
    { id: 1, index: 0, windowId: 1, active: true, pinned: false, discarded: false, status: 'complete',
      url: SUSPEND_PREFIX + '?id=r&url=https%3A%2F%2Fr.example%2F&t=R&ts=1', title: 'R' },
    { id: 2, index: 1, windowId: 1, active: false, pinned: false, url: 'https://s.example/', title: 'S' },
  ]);
  const swR = boot(wR);
  for (const fn of swR.L.onInstalled) await fn();
  await tick();
  wR.tabs[0].active = false; wR.tabs[0].status = 'loading';
  wR.tabs[1].active = true;
  for (const fn of swR.L.tabActivated) await fn({ tabId: 2 });
  await settle();
  check('a tab that is still loading (restore in progress) is NOT discarded', wR.discarded.indexOf(1) === -1, JSON.stringify(wR.discarded));

  const wR2 = createBrowserWorld([
    { id: 1, index: 0, windowId: 1, active: true, pinned: false, discarded: false, status: 'complete',
      url: SUSPEND_PREFIX + '?id=r2&url=https%3A%2F%2Fr.example%2F&t=R&ts=1', title: 'R' },
    { id: 2, index: 1, windowId: 1, active: false, pinned: false, url: 'https://s.example/', title: 'S' },
  ]);
  const swR2 = boot(wR2);
  for (const fn of swR2.L.onInstalled) await fn();
  await tick();
  await msg(swR2, { action: 'unsuspend' }, { tab: wR2.tabs[0] });
  wR2.tabs[0].url = SUSPEND_PREFIX + '?id=r2&url=https%3A%2F%2Fr.example%2F&t=R&ts=1';
  wR2.tabs[0].active = false; wR2.tabs[1].active = true;
  for (const fn of swR2.L.tabActivated) await fn({ tabId: 2 });
  await settle();
  check('restore guard: no discard when the tab is switched before commit', wR2.discarded.indexOf(1) === -1, JSON.stringify(wR2.discarded));

  const wR3 = createBrowserWorld([
    { id: 1, index: 0, windowId: 1, active: true, pinned: false, discarded: false, status: 'complete',
      url: SUSPEND_PREFIX + '?id=r3&url=https%3A%2F%2Fr.example%2F&t=R&ts=1', title: 'R' },
    { id: 2, index: 1, windowId: 1, active: false, pinned: false, url: 'https://s.example/', title: 'S' },
  ]);
  const swR3 = boot(wR3);
  for (const fn of swR3.L.onInstalled) await fn();
  await tick();
  wR3.tabs[0].active = false; wR3.tabs[1].active = true;
  for (const fn of swR3.L.tabActivated) await fn({ tabId: 2 });
  await settle();
  check('normally a suspended background tab is discarded', wR3.discarded.indexOf(1) !== -1, JSON.stringify(wR3.discarded));

  const wT = createBrowserWorld([
    { id: 1, index: 0, windowId: 1, active: true, pinned: false, url: 'https://a.example/', title: 'A' },
    { id: 2, index: 1, windowId: 1, active: false, pinned: false, audible: true, url: 'https://ses.example/', title: 'Ses' },
    { id: 3, index: 2, windowId: 1, active: false, pinned: false, url: 'https://sessiz.example/', title: 'Sessiz' },
  ]);
  wT.local.autoSuspend = { enabled: true, thresholdMinutes: 0 };
  const swT = boot(wT);
  for (const fn of swT.L.onInstalled) await fn();
  await tick();
  for (const fn of swT.L.onAlarm) await fn({ name: 'auto-suspend-check' });
  await tick();
  check('an audible tab is NOT auto-suspended', !wT.updates.some((u) => u.id === 2), JSON.stringify(wT.updates));
  check('a silent tab is auto-suspended', wT.updates.some((u) => u.id === 3), JSON.stringify(wT.updates));

  const wI = createBrowserWorld([
    { id: 1, index: 0, windowId: 1, active: true, pinned: false, incognito: true, url: 'https://gizli.example/', title: 'Gizli' },
  ]);
  const swI = boot(wI);
  for (const fn of swI.L.onInstalled) await fn();
  const rI = await msg(swI, { action: 'suspend-active' });
  check('a private tab is NOT suspended', Boolean(rI && rI.error) && wI.updates.length === 0, JSON.stringify([rI, wI.updates]));

  console.log('\n-- Zen workspaces: tabs.query sees only the active workspace --');
  const oldTs = new Date(Date.now() - 2 * 60 * 60 * 1000).toISOString();
  const wZ = createBrowserWorld([
    { id: 1, index: 0, windowId: 1, active: true, pinned: false, url: 'https://gorunen.example/', title: 'V' },
  ]);
  wZ.local.suspended = {
    hidden: { originalUrl: 'https://baska-alan.example/', title: 'H', favIconUrl: '', greyFavIconUrl: 'data:image/png;base64,R1JFWQ==', suspendedAt: oldTs },
  };
  const swZ = boot(wZ);
  for (const fn of swZ.L.onInstalled) await fn();
  for (const fn of swZ.L.onAlarm) await fn({ name: 'tab-backup' });
  for (const fn of swZ.L.onAlarm) await fn({ name: 'orphan-startup-check' });
  check('a record whose tab is in another workspace is NOT deleted by the backup pass',
    Boolean(wZ.local.suspended.hidden && wZ.local.suspended.hidden.greyFavIconUrl), JSON.stringify(wZ.local.suspended));
  check('no false orphan snapshot is written for it',
    !(wZ.local.backups || []).some((b) => b.isOrphanedSession), JSON.stringify(wZ.local.backups));
  check('the backup still lists the suspended tab of the other workspace',
    (wZ.local.backups || [])[0] && wZ.local.backups[0].tabs.some((t) => t.url === 'https://baska-alan.example/' && t.suspended),
    JSON.stringify((wZ.local.backups || [])[0]));

  const wZ2 = createBrowserWorld([
    { id: 1, index: 0, windowId: 1, active: true, pinned: false, url: 'https://gorunen.example/', title: 'V' },
  ]);
  wZ2.local.suspended = {
    gone: { originalUrl: 'https://kapandi.example/', title: 'G', suspendedAt: oldTs, lastSeen: Date.now() - 31 * 24 * 60 * 60 * 1000 },
  };
  const swZ2 = boot(wZ2);
  for (const fn of swZ2.L.onInstalled) await fn();
  for (const fn of swZ2.L.onAlarm) await fn({ name: 'tab-backup' });
  check('a record unseen for over 30 days is still treated as orphaned',
    !wZ2.local.suspended.gone && (wZ2.local.backups || []).some((b) => b.isOrphanedSession), JSON.stringify(wZ2.local.suspended));

  console.log('\n-- Backup size --');
  const iconA = 'data:image/png;base64,' + 'A'.repeat(4000);
  const wK = createBrowserWorld([
    { id: 1, index: 0, windowId: 1, active: true, pinned: false, url: 'https://a.example/', title: 'A', favIconUrl: iconA },
    { id: 2, index: 1, windowId: 1, active: false, pinned: false, url: 'https://a.example/2', title: 'A2', favIconUrl: iconA },
  ]);
  wK.local.backups = [{ timestamp: 'old', tabCount: 1, tabs: [{ url: 'https://eski.example/', title: 'E', favIconUrl: iconA, suspended: true, pinned: false, windowId: 1 }] }];
  const swK = boot(wK);
  for (const fn of swK.L.onInstalled) await fn();
  await msg(swK, { action: 'create-backup-now' });
  const rawK = JSON.stringify(wK.local.backups);
  check('backups no longer embed data: icons', rawK.indexOf('data:') === -1, rawK.slice(0, 300));
  check('a shared icon is stored once', Object.keys(wK.local.backupIcons || {}).length === 1, JSON.stringify(Object.keys(wK.local.backupIcons || {})));
  const gotK = await msg(swK, { action: 'get-backups' });
  check('get-backups returns the icons in place, older backups included',
    gotK.backups.length === 2 && gotK.backups.every((b) => b.tabs.every((t) => t.favIconUrl === iconA && !('favIcon' in t))),
    JSON.stringify(gotK.backups).slice(0, 300));
  await msg(swK, { action: 'create-backup-now' });
  check('an unchanged tab list does not add a backup', wK.local.backups.length === 2, String(wK.local.backups.length));
  wK.tabs.push({ id: 3, index: 2, windowId: 1, active: false, pinned: false, url: 'https://b.example/', title: 'B', favIconUrl: 'data:image/png;base64,QkJC' });
  await msg(swK, { action: 'create-backup-now' });
  check('a changed tab list adds a backup', wK.local.backups.length === 3 && Object.keys(wK.local.backupIcons).length === 2, String(wK.local.backups.length));
  await msg(swK, { action: 'delete-backup', timestamp: wK.local.backups[0].timestamp });
  check('deleting a backup drops icons no backup uses', Object.keys(wK.local.backupIcons).length === 1, JSON.stringify(Object.keys(wK.local.backupIcons)));
  await msg(swK, { action: 'restore-tab', url: 'https://a.example/', asSuspended: true, title: 'A', favIconUrl: gotK.backups[0].tabs[0].favIconUrl });
  const restoredK = Object.values(wK.local.suspended || {}).find((e) => e.originalUrl === 'https://a.example/');
  check('a tab restored from a backup keeps its icon source', Boolean(restoredK && restoredK.favIconUrl === iconA), JSON.stringify(restoredK).slice(0, 200));

  const greyOnly = 'data:image/png;base64,R1JFWU9OTFk=';
  const wG2 = createBrowserWorld([
    { id: 1, index: 0, windowId: 1, active: true, pinned: false, url: 'https://gorunen.example/', title: 'V' },
    { id: 2, index: 1, windowId: 1, active: false, pinned: false, discarded: true,
      url: SUSPEND_PREFIX + '?id=g1&url=https%3A%2F%2Fgri.example%2F&t=G&ts=1', title: 'G' },
  ]);
  wG2.local.suspended = {
    g1: { originalUrl: 'https://gri.example/', title: 'G', favIconUrl: '', greyFavIconUrl: greyOnly, suspendedAt: new Date().toISOString(), lastSeen: Date.now() },
    g2: { originalUrl: 'https://gri2.example/', title: 'G2', favIconUrl: '', greyFavIconUrl: greyOnly, suspendedAt: new Date().toISOString(), lastSeen: Date.now() },
  };
  const swG2 = boot(wG2);
  for (const fn of swG2.L.onInstalled) await fn();
  await msg(swG2, { action: 'create-backup-now' });
  const rawG2 = JSON.stringify(wG2.local.backups);
  check('the grey icon of a suspended tab is kept in the backup once, not inline',
    rawG2.indexOf('data:') === -1 && Object.values(wG2.local.backupIcons || {}).filter((v) => v === greyOnly).length === 1, rawG2.slice(0, 300));
  const gotG2 = await msg(swG2, { action: 'get-backups' });
  const tabsG2 = gotG2.backups[0].tabs.filter((t) => t.suspended);
  check('get-backups returns the grey icon for both the visible and the hidden suspended tab',
    tabsG2.length === 2 && tabsG2.every((t) => t.greyFavIconUrl === greyOnly && !('greyIcon' in t)), JSON.stringify(tabsG2).slice(0, 300));
  await msg(swG2, { action: 'restore-tab', url: 'https://gri.example/', asSuspended: true, title: 'G', favIconUrl: '', greyFavIconUrl: greyOnly });
  const newG2 = Object.entries(wG2.local.suspended).find(([id, e]) => id !== 'g1' && id !== 'g2' && e.originalUrl === 'https://gri.example/');
  check('restoring as suspended uses the backed-up grey icon when the site icon is missing',
    Boolean(newG2 && newG2[1].greyFavIconUrl === greyOnly), JSON.stringify(newG2));
  await msg(swG2, { action: 'restore-all-backup', tabs: tabsG2 });
  const allG2 = Object.values(wG2.local.suspended).filter((e) => e.greyFavIconUrl === greyOnly);
  check('restore-all also carries the grey icon over', allG2.length === 5, String(allG2.length));
  await msg(swG2, { action: 'restore-tab', url: 'https://kotu.example/', asSuspended: true, title: 'K', favIconUrl: '', greyFavIconUrl: 'javascript:alert(1)' });
  const badG2 = Object.values(wG2.local.suspended).find((e) => e.originalUrl === 'https://kotu.example/');
  check('a grey icon that is not a data:image URL is ignored', Boolean(badG2) && !badG2.greyFavIconUrl, JSON.stringify(badG2));

  console.log('\n-- Repairing records lost earlier --');
  const greyFromSession = 'data:image/png;base64,U0VTU0lPTg==';
  const wP = createBrowserWorld([
    { id: 1, index: 0, windowId: 1, active: true, pinned: false, url: 'https://aktif.example/', title: 'A' },
    { id: 2, index: 1, windowId: 1, active: false, pinned: false, discarded: true, favIconUrl: greyFromSession,
      url: SUSPEND_PREFIX + '?id=lost1&url=' + encodeURIComponent('https://kayip.example/1') + '&t=K1&ts=' + encodeURIComponent(oldTs), title: 'K1' },
    { id: 3, index: 2, windowId: 1, active: false, pinned: false, discarded: true, favIconUrl: EXT_ORIGIN + 'icons/48.png',
      url: SUSPEND_PREFIX + '?id=lost2&url=' + encodeURIComponent('https://kayip.example/2') + '&t=K2&ts=1', title: 'K2' },
  ]);
  wP.local.suspended = {};
  const swP = boot(wP, { favicon: true });
  for (const fn of swP.L.onInstalled) await fn();
  for (const fn of swP.L.onAlarm) await fn({ name: 'tab-backup' });
  const r1 = wP.local.suspended.lost1;
  check('a lost record is rebuilt from the suspend URL',
    Boolean(r1 && r1.originalUrl === 'https://kayip.example/1' && r1.title === 'K1' && r1.suspendedAt === oldTs), JSON.stringify(r1));
  check('the rebuilt record takes the grey icon the session kept on the tab',
    Boolean(r1 && r1.greyFavIconUrl === greyFromSession), JSON.stringify(r1));
  const r2 = wP.local.suspended.lost2;
  check('the extension pause icon is never stored as the grey icon',
    Boolean(r2) && !r2.greyFavIconUrl, JSON.stringify(r2));

  // Zen re-encodes the pause icon, so it reaches the extension as a data: URL that matches no bundled file.
  const stubPauseData = 'data:image/png;base64,' + BLUE_ICON_MARK + '==';
  const wP3 = createBrowserWorld([
    { id: 1, index: 0, windowId: 1, active: true, pinned: false, url: 'https://aktif.example/', title: 'A' },
    { id: 4, index: 1, windowId: 1, active: false, pinned: false, discarded: true, favIconUrl: stubPauseData,
      url: SUSPEND_PREFIX + '?id=lost3&url=' + encodeURIComponent('https://kayip.example/3') + '&t=K3&ts=1', title: 'K3' },
  ]);
  wP3.local.suspended = {};
  const swP3 = boot(wP3, { favicon: true });
  for (const fn of swP3.L.onInstalled) await fn();
  for (const fn of swP3.L.onAlarm) await fn({ name: 'tab-backup' });
  check('the pause icon reported as a data: URL is not taken for the grey icon',
    Boolean(wP3.local.suspended.lost3) && !wP3.local.suspended.lost3.greyFavIconUrl, JSON.stringify(wP3.local.suspended.lost3));

  const wP2 = createBrowserWorld([
    { id: 5, index: 0, windowId: 1, active: true, pinned: false, discarded: false, status: 'complete',
      url: SUSPEND_PREFIX + '?id=page&url=' + encodeURIComponent('https://sayfa.example/') + '&t=S&ts=1', title: 'S' },
  ]);
  wP2.local.suspended = { page: { originalUrl: 'https://sayfa.example/', title: 'S', favIconUrl: 'https://sayfa.example/f.ico', greyFavIconUrl: '' } };
  const swP2 = boot(wP2, { favicon: true });
  for (const fn of swP2.L.onInstalled) await fn();
  await msg(swP2, { action: 'repair-record' }, { id: undefined, tab: wP2.tabs[0] });
  check('the page can ask for its missing grey icon to be generated again',
    Boolean(wP2.local.suspended.page.greyFavIconUrl), JSON.stringify(wP2.local.suspended.page));

  console.log('\n-- Grey icon is ready before the page loads --');
  const wG = createBrowserWorld([
    { id: 1, index: 0, windowId: 1, active: true, pinned: false, url: 'https://ilk.example/', title: 'I', favIconUrl: 'https://ilk.example/f.ico' },
  ]);
  let greyAtNavigation = null;
  wG.onUpdate = (id, props) => {
    if (String(props.url || '').indexOf(SUSPEND_PREFIX) !== 0) return;
    const uuid = new URL(props.url).searchParams.get('id');
    greyAtNavigation = Boolean(wG.local.suspended && wG.local.suspended[uuid] && wG.local.suspended[uuid].greyFavIconUrl);
  };
  const swG = boot(wG, { favicon: true });
  for (const fn of swG.L.onInstalled) await fn();
  await msg(swG, { action: 'suspend-active' });
  check('the record already holds the grey icon when the tab navigates to the suspend page',
    greyAtNavigation === true, String(greyAtNavigation));

  const wS = createBrowserWorld([
    { id: 1, index: 0, windowId: 1, active: true, pinned: false, url: 'https://svg.example/', title: 'S', favIconUrl: 'https://svg.example/icon.svg' },
  ]);
  const swS = boot(wS, { favicon: true });
  for (const fn of swS.L.onInstalled) await fn();
  await msg(swS, { action: 'suspend-active' });
  const rs = Object.values(wS.local.suspended || {})[0];
  check('an SVG favicon still gets a grey icon', Boolean(rs && rs.greyFavIconUrl), JSON.stringify(rs));

  const wB = createBrowserWorld([{ id: 1, index: 0, windowId: 1, active: true, pinned: false, url: 'https://p.example/', title: 'P' }]);
  const swB = boot(wB, { favicon: true });
  for (const fn of swB.L.onInstalled) await fn();
  await msg(swB, { action: 'restore-tab', url: 'https://yedek.example/', asSuspended: true, title: 'Y', favIconUrl: 'https://yedek.example/f.ico' });
  await settle();
  const rb = Object.values(wB.local.suspended || {})[0];
  check('restoring a backup tab as suspended also generates its grey icon',
    Boolean(rb && rb.greyFavIconUrl), JSON.stringify(rb));

  console.log('\n' + (fail === 0
    ? 'ALL TESTS PASSED (' + pass + ')'
    : fail + ' TESTS FAILED (' + pass + ' passed)'));
  process.exit(fail === 0 ? 0 : 1);
})();
