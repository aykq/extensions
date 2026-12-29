// Fake browser for the behaviour tests. The same file serves both builds; the manifest decides which API shape is used.
'use strict';

const fs = require('fs');
const path = require('path');
const vm = require('vm');

const SRC = path.join(__dirname, '..', 'src');
const read = (...p) => fs.readFileSync(path.join(SRC, ...p), 'utf8');
const MANIFEST = JSON.parse(read('manifest.json'));
const MESSAGES = JSON.parse(read('_locales', 'en', 'messages.json'));
const CHROMIUM = Boolean(MANIFEST.background.service_worker);
const ORIGIN = CHROMIUM
  ? 'chrome-extension://abcdefghijklmnopabcdefghijklmnop/'
  : 'moz-extension://11111111-2222-3333-4444-555555555555/';
const SUSPEND_PAGE = ORIGIN + 'suspend/suspend.html';
const PAUSE_ICON = ORIGIN + 'icons/48.png';
const GREY = 'data:image/png;base64,R1JFWQ==';
const MINUTE = 60 * 1000;

// Timers inside the extension run ten times faster, the ratios between them stay the same.
const SPEED = 10;

const wait = (ms) => new Promise((r) => setTimeout(r, ms));
const clone = (v) => (v === undefined ? undefined : JSON.parse(JSON.stringify(v)));
const message = (key, subs) => {
  let text = (MESSAGES[key] || {}).message || key;
  (subs || []).forEach((s, i) => { text = text.replace(new RegExp(`\\$P${i + 1}\\$`, 'gi'), s); });
  return text;
};
const isSuspended = (url) => String(url || '').startsWith(SUSPEND_PAGE);
const suspendUrl = (id, url, title = 'T', extra = '') =>
  `${SUSPEND_PAGE}?id=${id}&url=${encodeURIComponent(url)}&t=${encodeURIComponent(title)}&ts=${encodeURIComponent('2026-10-01T10:00:00.000Z')}${extra}`;

function makeWorld(tabs = []) {
  const world = {
    local: {}, session: {}, alarms: {}, tabs: [], created: [], updates: [], discarded: [], reloaded: [], wentBack: [], menus: {},
    skew: 0, nextId: 1000, sw: null,
    // Fault injection: return true (or an Error) to make the call fail.
    fail: { get: null, set: null, remove: null, update: null, create: null },
    // Called when a site icon is requested and when a tab is reloaded.
    onFetch: null,
    onReload: null,
    // While true, navigations are accepted but never finish.
    stuck: false,
    // While true, the placeholder pages never answer.
    mute: false,
    fetchDelay: 5,
  };
  tabs.forEach((t, i) => world.tabs.push({
    id: i + 1, index: i, windowId: 1, active: false, highlighted: false, pinned: false, audible: false,
    incognito: false, discarded: false, status: 'complete', title: 'Tab ' + (i + 1), favIconUrl: '', ...t,
  }));
  return world;
}

function records(world) {
  if (!CHROMIUM) return world.local.suspended || {};
  return Object.fromEntries(Object.entries(world.local).filter(([k]) => k.startsWith('s:')).map(([k, v]) => [k.slice(2), v]));
}

function seedRecords(world, map) {
  if (CHROMIUM) for (const [id, e] of Object.entries(map)) world.local['s:' + id] = e;
  else world.local.suspended = { ...(world.local.suspended || {}), ...map };
}

const touchesRecords = (keys) => [].concat(keys).some((k) => k === 'suspended' || String(k).startsWith('s:'));

function boot(world) {
  const names = ['onInstalled', 'onStartup', 'onMessage', 'onAlarm', 'onCommand', 'menuShown', 'menuClicked',
    'tabActivated', 'tabUpdated', 'tabCreated', 'tabRemoved', 'tabReplaced'];
  const L = Object.fromEntries(names.map((n) => [n, []]));
  const ev = (arr) => ({
    addListener: (fn) => arr.push(fn),
    removeListener: (fn) => { const i = arr.indexOf(fn); if (i !== -1) arr.splice(i, 1); },
  });
  const fault = (kind, arg) => {
    const r = world.fail[kind] && world.fail[kind](arg);
    if (r) throw r instanceof Error ? r : new Error(kind + ' failed');
  };
  const emit = (list, ...args) => { for (const fn of list.slice()) Promise.resolve(fn(...args)).catch(() => {}); };
  const find = (id) => world.tabs.find((t) => t.id === id);

  function commit(tab, url) {
    if (!world.tabs.includes(tab)) return;
    delete tab.pendingUrl;
    if (tab.goingBack) { delete tab.goingBack; tab.history.pop(); }
    else if (tab.url !== url) (tab.history ||= []).push(tab.url);
    tab.url = url;
    tab.status = 'complete';
    tab.discarded = false;
    if (isSuspended(url)) {
      const p = new URL(url).searchParams;
      const entry = records(world)[p.get('id')];
      tab.title = p.get('t') || url;
      tab.favIconUrl = (entry && entry.greyFavIconUrl) || PAUSE_ICON;
    }
    if (world.sw) emit(world.sw.L.tabUpdated, tab.id, { status: 'complete', url }, clone(tab));
  }

  function navigate(tab, url) {
    tab.status = 'loading';
    if (CHROMIUM) tab.pendingUrl = url;
    if (!world.stuck) setTimeout(() => commit(tab, url), 5);
  }

  const api = {
    i18n: { getMessage: message, getUILanguage: () => 'en' },
    runtime: {
      id: 'self',
      getURL: (p) => new URL(p, ORIGIN).toString(),
      // Plays the placeholder page of the addressed tab, the only page that listens.
      sendMessage: async (m) => {
        const tab = find(m.tabId);
        if (world.mute) return new Promise(() => {});
        if (m.action !== 'go-back' || !tab || tab.discarded || !isSuspended(tab.url)) throw new Error('Receiving end does not exist');
        const previous = (tab.history || []).at(-1);
        if (!previous) return false;
        tab.goingBack = true;
        world.wentBack.push(tab.id);
        navigate(tab, previous);
        return true;
      },
      onInstalled: ev(L.onInstalled), onStartup: ev(L.onStartup), onMessage: ev(L.onMessage),
    },
    storage: {
      local: {
        get: async (key) => {
          await wait(0);
          fault('get', key);
          if (key === null || key === undefined) return clone(world.local);
          const out = {};
          for (const k of [].concat(key)) if (k in world.local) out[k] = clone(world.local[k]);
          return out;
        },
        set: async (obj) => { await wait(0); fault('set', obj); Object.assign(world.local, clone(obj)); },
        remove: async (key) => { await wait(0); fault('remove', key); for (const k of [].concat(key)) delete world.local[k]; },
      },
      session: {
        get: async (key) => (key in world.session ? { [key]: clone(world.session[key]) } : {}),
        set: async (obj) => { Object.assign(world.session, clone(obj)); },
      },
      onChanged: ev([]),
    },
    alarms: {
      create: (name, info) => { world.alarms[name] = info; },
      get: async (name) => world.alarms[name] || null,
      clear: async (name) => { delete world.alarms[name]; },
      onAlarm: ev(L.onAlarm),
    },
    commands: { onCommand: ev(L.onCommand) },
    action: { openPopup: async () => {} },
    tabs: {
      query: async (q = {}) => world.tabs.filter((t) =>
        (q.windowId === undefined || t.windowId === q.windowId)
        && (q.active === undefined || t.active === q.active)
        && (q.highlighted === undefined || t.highlighted === q.highlighted)).map(clone),
      get: async (id) => { if (!find(id)) throw new Error('No tab with id: ' + id); return clone(find(id)); },
      update: async (id, props) => {
        fault('update', { id, ...props });
        const tab = find(id);
        if (!tab) throw new Error('No tab with id: ' + id);
        world.updates.push({ id, ...props });
        if (props.url) navigate(tab, props.url);
        return clone(tab);
      },
      create: async (props) => {
        fault('create', props);
        world.created.push(props);
        const tab = { id: world.nextId++, index: world.tabs.length, windowId: 1, active: props.active !== false, highlighted: false,
          pinned: false, audible: false, incognito: false, discarded: false, status: 'loading', title: '', favIconUrl: '', url: '' };
        if (tab.active) for (const t of world.tabs) if (t.windowId === 1) t.active = false;
        world.tabs.push(tab);
        navigate(tab, props.url);
        return clone(tab);
      },
      remove: async (id) => { await sw.close(id); },
      discard: async (id) => { world.discarded.push(id); if (find(id)) find(id).discarded = true; },
      reload: async (id) => {
        world.reloaded.push(id);
        if (world.onReload) world.onReload(id);
        const tab = find(id);
        if (tab) { tab.discarded = false; navigate(tab, tab.url); }
      },
      onActivated: ev(L.tabActivated), onUpdated: ev(L.tabUpdated), onMoved: ev([]), onCreated: ev(L.tabCreated),
      onRemoved: ev(L.tabRemoved), onReplaced: ev(L.tabReplaced),
    },
  };
  const menus = {
    removeAll: async () => { world.menus = {}; },
    create: (o) => { world.menus[o.id] = { ...o }; },
    update: async (id, patch) => { Object.assign(world.menus[id] || {}, patch); },
    refresh: () => {},
    onShown: ev(L.menuShown),
    onClicked: ev(L.menuClicked),
  };
  api[CHROMIUM ? 'contextMenus' : 'menus'] = menus;

  class FakeDate extends Date {
    constructor(...a) { if (a.length) super(...a); else super(FakeDate.now()); }
    static now() { return Date.now() + world.skew; }
  }

  const noop = () => {};
  const sandbox = {
    [CHROMIUM ? 'chrome' : 'browser']: api,
    console: { log: noop, warn: noop, error: noop },
    setTimeout: (fn, ms, ...a) => setTimeout(fn, (ms || 0) / SPEED, ...a),
    clearTimeout,
    Date: FakeDate, URL, URLSearchParams, crypto, btoa, TextEncoder, Uint8Array, AbortController, Blob, structuredClone,
    fetch: async (url) => {
      await wait(world.fetchDelay);
      if (world.onFetch && !String(url).startsWith('data:')) await world.onFetch(String(url));
      return { ok: true, headers: { get: () => null }, blob: async () => new Blob([new Uint8Array([1, 2, 3, 4])]) };
    },
    createImageBitmap: async () => ({ width: 32, height: 32, close: noop }),
    OffscreenCanvas: function () {
      return {
        getContext: () => ({
          drawImage: noop, beginPath: noop, arc: noop, fill: noop, roundRect: noop,
          getImageData: (x, y, w, h) => ({ data: new Uint8ClampedArray(w * h * 4).fill(128) }),
        }),
        convertToBlob: async () => new Blob([new Uint8Array([137, 80, 78, 71])]),
      };
    },
    FileReader: function () {
      this.readAsDataURL = () => { this.result = 'data:image/png;base64,iVBORw=='; setTimeout(() => this.onload && this.onload(), 1); };
    },
  };
  sandbox.globalThis = sandbox;
  vm.createContext(sandbox);
  vm.runInContext(read('background.js'), sandbox, { filename: 'background.js' });

  const fire = (name, ...args) => Promise.allSettled(L[name].slice().map((fn) => fn(...args)));
  const sw = {
    L,
    fire,
    install: () => fire('onInstalled', { reason: 'install' }),
    startup: () => fire('onStartup'),
    alarm: (name) => fire('onAlarm', { name }),
    shortcut: () => fire('onCommand', 'toggle-suspend'),
    // Resolves to { rejected } when the listener rejects, which is what sendMessage does to its caller in Firefox.
    send: (msg, sender = {}) => (CHROMIUM
      ? new Promise((resolve) => L.onMessage[0](msg, { id: 'self', ...sender }, resolve))
      : L.onMessage[0](msg, { id: 'self', ...sender }).catch((e) => ({ rejected: String(e.message || e) }))),
    finish: (id, url) => commit(find(id), url),
    activate: async (id) => {
      const tab = find(id);
      const previous = world.tabs.find((t) => t.windowId === tab.windowId && t.active);
      for (const t of world.tabs) if (t.windowId === tab.windowId) t.active = t.id === id;
      const info = { tabId: id, windowId: tab.windowId };
      if (!CHROMIUM && previous) info.previousTabId = previous.id;
      await fire('tabActivated', info);
    },
    close: async (id, isWindowClosing = false) => {
      const tab = find(id);
      world.tabs = world.tabs.filter((t) => t.id !== id);
      await fire('tabRemoved', id, { windowId: tab.windowId, isWindowClosing });
    },
  };
  world.sw = sw;
  return sw;
}

// Same browser session, the background script is run again from the top.
const restartWorker = (world) => boot(world);

// New browser session: memory-only storage is gone and every tab has a new id.
function restartBrowser(world, keepTabs = true) {
  world.session = {};
  const tabs = world.tabs;
  world.tabs = keepTabs ? tabs : [];
  for (const t of tabs) { t.id = world.nextId++; if (!t.active) { t.discarded = true; } }
  return boot(world);
}

module.exports = {
  CHROMIUM, ORIGIN, SUSPEND_PAGE, PAUSE_ICON, GREY, MINUTE, SRC, read, message, wait, clone, isSuspended, suspendUrl,
  makeWorld, records, seedRecords, touchesRecords, boot, restartWorker, restartBrowser,
};
