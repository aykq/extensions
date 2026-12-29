// Runs one of the extension's page scripts against a small fake DOM.
'use strict';

const vm = require('vm');
const { CHROMIUM, ORIGIN, SUSPEND_PAGE, read, message, wait } = require('./fake-browser.js');

function makeElement(tag = 'div') {
  const listeners = {};
  const classes = new Set();
  const inner = {};
  const el = {
    tag, listeners, children: [], style: {}, dataset: {}, textContent: '', value: '', checked: false,
    classList: {
      add: (c) => classes.add(c), remove: (c) => classes.delete(c), contains: (c) => classes.has(c),
      toggle: (c) => (classes.has(c) ? classes.delete(c) : classes.add(c)),
    },
    addEventListener: (type, fn) => (listeners[type] ||= []).push(fn),
    append: (...c) => el.children.push(...c),
    appendChild: (c) => el.children.push(c),
    replaceChildren: (...c) => { el.children = c; },
    querySelectorAll: () => [],
    querySelector: (s) => (inner[s] ||= makeElement()),
    closest: () => null,
    remove: () => {},
    click: () => {},
    // Resolves when every handler has finished.
    fire: (type) => Promise.allSettled((listeners[type] || []).map((fn) => fn({ target: el, stopPropagation() {}, preventDefault() {} }))),
  };
  return el;
}

const text = (el) => [el.textContent, ...el.children.map(text)].join(' ');
const all = (el, test) => [el, ...el.children.flatMap((c) => all(c, () => true))].filter(test);

// answer(message) plays the background script; throw to make sendMessage reject.
async function openPage(file, { answer = () => ({}), local = {}, search = '', failStorage = false, confirm = true } = {}) {
  const byId = {};
  const sent = [];
  const tabsCreated = [];
  const changed = [];
  const messages = [];
  const history = { length: 2, went: 0, back() { this.went++; } };
  const body = makeElement('body');
  const head = makeElement('head');
  const api = {
    i18n: { getMessage: message, getUILanguage: () => 'en' },
    runtime: {
      id: 'self',
      getURL: (p) => new URL(p, ORIGIN).toString(),
      sendMessage: async (m) => { sent.push(JSON.parse(JSON.stringify(m))); return answer(m); },
      onMessage: { addListener: (fn) => messages.push(fn) },
    },
    storage: {
      local: {
        get: async (keys) => {
          if (failStorage) throw new Error('storage broken');
          return Object.fromEntries([].concat(keys).filter((k) => k in local).map((k) => [k, local[k]]));
        },
        set: async (o) => { Object.assign(local, o); },
      },
      onChanged: { addListener: (fn) => changed.push(fn) },
    },
    tabs: { create: async (p) => { tabsCreated.push(p); }, getCurrent: async () => ({ id: 7 }) },
  };
  const location = { search, href: SUSPEND_PAGE + search };
  const blobs = [];
  const sandbox = {
    [CHROMIUM ? 'chrome' : 'browser']: api,
    window: { location }, location, history,
    document: {
      title: '', body, head,
      getElementById: (id) => (byId[id] ||= makeElement()),
      createElement: makeElement,
      querySelector: (s) => body.children.find((c) => '.' + c.className === s) || null,
      querySelectorAll: () => [],
    },
    Image: function () { setTimeout(() => this.onload && this.onload(), 0); },
    Blob: function (parts) { blobs.push(parts.join('')); },
    confirm: () => confirm,
    console: { log() {}, warn() {}, error() {} },
    setTimeout: (fn, ms) => setTimeout(fn, ms).unref(), clearTimeout,
    setInterval: () => 0, clearInterval() {},
    URLSearchParams,
    URL: Object.assign(function (...a) { return new URL(...a); }, { createObjectURL: () => 'blob:x', revokeObjectURL() {} }),
  };
  sandbox.globalThis = sandbox;
  vm.createContext(sandbox);
  vm.runInContext(read(...file.split('/')), sandbox, { filename: file });
  await wait(10);
  const $ = (id) => sandbox.document.getElementById(id);
  return {
    $, sent, tabsCreated, location, blobs, head, document: sandbox.document,
    visible: (id) => !$(id).classList.contains('hidden'),
    toast: () => { const t = body.children.find((c) => /toast/.test(c.className)); return t ? t.textContent : null; },
    icon: () => head.children.at(-1).href,
    storageChanged: (changes) => changed.forEach((fn) => fn(changes, 'local')),
    history,
    receive: (m, sender = { id: 'self' }) => new Promise((resolve) => { messages.forEach((fn) => fn(m, sender, resolve)); setTimeout(resolve, 30, 'no answer'); }),
    actions: () => sent.map((m) => m.action),
  };
}

module.exports = { openPage, text, all };
