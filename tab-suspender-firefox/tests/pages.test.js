// The suspended page and the popup, as the user sees them.
'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { CHROMIUM, GREY, PAUSE_ICON, message, wait, suspendUrl } = require('./fake-browser.js');
const { openPage, text, all } = require('./fake-page.js');

const ADDRESS = 'https://a.example/x?q=100%25';
const search = (url = ADDRESS, title = '50% off') => new URL(suspendUrl('u1', url, title)).search;
const stored = (entry) => (CHROMIUM ? { 's:u1': entry } : { suspended: { u1: entry } });
const page = (opts) => openPage('suspend/suspend.js', { search: search(), ...opts });

test('the suspended page shows the title, the address and the grey icon', async () => {
  const p = await page({ local: stored({ originalUrl: ADDRESS, greyFavIconUrl: GREY }) });
  assert.equal(p.document.title, '50% off');
  assert.equal(p.$('tab-title').textContent, '50% off');
  assert.equal(p.$('tab-url').textContent, ADDRESS);
  assert.equal(p.$('tab-url').href, ADDRESS);
  assert.equal(p.icon(), GREY);
  assert.ok(p.visible('state-suspended') && !p.visible('state-error') && !p.visible('state-loading'));
});

test('the suspended page still works without its record or its storage', async () => {
  for (const opts of [{}, { failStorage: true }]) {
    const p = await page(opts);
    assert.equal(p.$('tab-url').textContent, ADDRESS);
    assert.equal(p.icon(), PAUSE_ICON);
    assert.ok(p.visible('state-suspended'));
  }
});

test('the icon is replaced when the background finishes it later', async () => {
  const p = await page({});
  p.storageChanged(Object.fromEntries(Object.entries(stored({ greyFavIconUrl: GREY })).map(([k, v]) => [k, { newValue: v }])));
  assert.equal(p.icon(), GREY);
});

test('Restore leaves the navigation to the background when it succeeds', async () => {
  const p = await page({ answer: () => ({ success: true }) });
  const before = p.location.href;
  await p.$('btn-unsuspend').fire('click');
  assert.ok(p.actions().includes('unsuspend'));
  assert.equal(p.location.href, before);
});

test('Restore opens the address by itself when the background does not answer', async () => {
  for (const answer of [() => undefined, () => { throw new Error('no receiver'); }]) {
    const p = await page({ answer });
    await p.$('btn-unsuspend').fire('click');
    assert.equal(p.location.href, ADDRESS);
  }
});

test('Restore opens the address by itself when the background answers with an error', async () => {
  const p = await page({ answer: () => ({ error: 'storage broken' }) });
  await p.$('btn-unsuspend').fire('click');
  assert.equal(p.location.href, ADDRESS);
});

test('a crafted address is never followed', async () => {
  const p = await page({ search: search('javascript:alert(1)'), answer: () => undefined });
  const before = p.location.href;
  await p.$('btn-unsuspend').fire('click');
  assert.equal(p.location.href, before);
  assert.equal(p.$('tab-url').href, '#');
});

const TABS = [
  { url: 'https://a.example/1', title: '<img src=x onerror=alert(1)>', favIconUrl: 'https://a.example/f.ico', suspended: true, pinned: true },
  { url: 'https://a.example/2', title: 'Two', suspended: false, pinned: false },
];
const BACKUP = { timestamp: '2026-12-01T10:00:00.000Z', tabCount: 2, tabs: TABS };

function background(overrides = {}) {
  const answers = {
    'get-stats': { totalTabs: 5, activeTabs: 3, suspendedCount: 2 },
    'get-backups': { backups: [BACKUP] },
    'get-auto-suspend-settings': { settings: { enabled: true, thresholdMinutes: 60 } },
    'get-backup-settings': { backupIntervalMinutes: 7 },
    'set-backup-settings': { success: true, backupIntervalMinutes: 180 },
    'get-all-tabs-for-export': { tabs: TABS },
    'unsuspend-all': { success: true, count: 2 },
    ...overrides,
  };
  return (m) => { const a = m.action in answers ? answers[m.action] : { success: true }; if (a instanceof Error) throw a; return JSON.parse(JSON.stringify(a)); };
}
const popup = (overrides) => openPage('popup/popup.js', { answer: background(overrides) });
const FAILURES = [['an error answer', { error: 'Disk full' }], ['a rejected message', new Error('Disk full')]];

test('the popup shows the counts and the saved settings', async () => {
  const p = await popup();
  assert.deepEqual(['stat-total', 'stat-active', 'stat-suspended'].map((id) => p.$(id).textContent), [5, 3, 2]);
  assert.equal(p.$('auto-suspend-toggle').checked, true);
  assert.equal(p.$('auto-suspend-threshold').value, '60');
  assert.equal(p.$('backup-interval').value, 7);
});

test('changing the settings sends the chosen values', async () => {
  const p = await popup();
  p.$('auto-suspend-threshold').value = '120';
  await p.$('auto-suspend-threshold').fire('change');
  assert.deepEqual(p.sent.at(-1), { action: 'set-auto-suspend-settings', settings: { enabled: true, thresholdMinutes: 120 } });
  p.$('backup-interval').value = '999';
  await p.$('backup-interval').fire('change');
  assert.equal(p.sent.at(-1).backupIntervalMinutes, 999);
  assert.equal(p.$('backup-interval').value, 180);
});

test('a backup opens with its tabs, and one tab is restored with its state', async () => {
  const p = await popup();
  await p.$('backup-list').children[0].fire('click');
  const list = p.$('detail-tab-list');
  assert.match(text(list), /<img src=x onerror=alert\(1\)>/);
  assert.match(text(list), /a\.example\/2/);
  const open = all(list, (e) => e.className === 'btn-open-tab');
  await open[0].fire('click');
  const { action, url, title, asSuspended } = p.sent.at(-1);
  assert.deepEqual([action, url, title, asSuspended], ['restore-tab', TABS[0].url, TABS[0].title, true]);
  await open[1].fire('click');
  assert.equal(p.sent.at(-1).asSuspended, false);
});

test('restoring a whole backup sends every tab, but only after confirmation', async () => {
  const yes = await popup();
  await yes.$('backup-list').children[0].fire('click');
  await yes.$('btn-restore-all').fire('click');
  assert.deepEqual(yes.sent.at(-1), { action: 'restore-all-backup', tabs: TABS });
  assert.equal(yes.toast(), message('toastAllTabsOpened'));
  const no = await openPage('popup/popup.js', { answer: background(), confirm: false });
  await no.$('backup-list').children[0].fire('click');
  await no.$('btn-restore-all').fire('click');
  assert.ok(!no.actions().includes('restore-all-backup'));
});

test('exports contain every address, title and state', async () => {
  const p = await popup();
  await p.$('btn-export-all-json').fire('click');
  assert.deepEqual(JSON.parse(p.blobs.at(-1)).tabs, TABS.map(({ url, title, suspended, pinned }) => ({ url, title, suspended, pinned })));
  await p.$('btn-export-all-txt').fire('click');
  for (const t of TABS) assert.ok(p.blobs.at(-1).includes(t.url));
  await p.$('backup-list').children[0].fire('click');
  await p.$('btn-export-json').fire('click');
  assert.equal(JSON.parse(p.blobs.at(-1)).tabs.length, 2);
});

for (const [how, failure] of FAILURES) {
  test(`"Back Up Now" does not claim success after ${how}`, async () => {
    const p = await popup({ 'create-backup-now': failure });
    await p.$('btn-backup-now').fire('click');
    assert.equal(p.toast(), 'Disk full');
  });

  test(`"Suspend" does not claim success after ${how}`, async () => {
    const p = await popup({ 'suspend-active': failure });
    await p.$('btn-suspend-active').fire('click');
    assert.equal(p.toast(), 'Disk full');
  });

  test(`opening tabs from a backup does not claim success after ${how}`, async () => {
    const p = await popup({ 'restore-all-backup': failure, 'restore-tab': failure });
    await p.$('backup-list').children[0].fire('click');
    await p.$('btn-restore-all').fire('click');
    assert.equal(p.toast(), 'Disk full');
    p.document.body.children.length = 0;
    await all(p.$('detail-tab-list'), (e) => e.className === 'btn-open-tab')[0].fire('click');
    assert.equal(p.toast(), 'Disk full');
  });

  test(`a backup stays in the list after ${how} to deleting it`, async () => {
    const p = await popup({ 'delete-backup': failure });
    const row = p.$('backup-list').children[0];
    await row.querySelector('.btn-delete').fire('click');
    assert.equal(p.toast(), 'Disk full');
    assert.equal(p.$('backup-list').children.length, 1);
  });

  test(`the popup opens after ${how} to every request`, async () => {
    const p = await openPage('popup/popup.js', { answer: () => { if (failure instanceof Error) throw failure; return failure; } });
    await wait(10);
    assert.deepEqual([p.$('stat-total').textContent, p.$('backup-interval').value], ['', '']);
  });
}

test('the suspended page goes back only when it is the addressed tab and has somewhere to go', async () => {
  const p = await page({});
  assert.equal(await p.receive({ action: 'go-back', tabId: 8 }), 'no answer');
  assert.equal(await p.receive({ action: 'go-back', tabId: 7 }, { id: 'other' }), 'no answer');
  assert.equal(p.history.went, 0);
  assert.equal(await p.receive({ action: 'go-back', tabId: 7 }), true);
  assert.equal(await p.receive({ action: 'go-back', tabId: 7 }), true);
  assert.equal(p.history.went, 1, 'asked twice, goes back once');
  p.history.length = 1;
  assert.equal(await p.receive({ action: 'go-back', tabId: 7 }), false);
});

test('restoring every suspended tab asks first', async () => {
  for (const [confirm, count, asked] of [[true, 5, true], [false, 5, false], [false, 1, true]]) {
    const p = await openPage('popup/popup.js', { answer: background({ 'get-stats': { totalTabs: 9, activeTabs: 4, suspendedCount: count } }), confirm });
    await p.$('btn-unsuspend-all').fire('click');
    assert.equal(p.actions().includes('unsuspend-all'), asked);
  }
});

test('gestures load on the suspended page only when they are switched on', async () => {
  for (const on of [true, false, undefined]) {
    const p = await page({ local: { ...stored({ originalUrl: ADDRESS, greyFavIconUrl: GREY }), suspendGestures: on } });
    await wait(10);
    assert.deepEqual(p.document.body.children.map((c) => c.src), on ? ['gestures.js'] : []);
    assert.ok(p.visible('state-suspended'));
  }
});

test('the gesture switch shows and saves the setting', async () => {
  const local = { suspendGestures: true };
  const p = await openPage('popup/popup.js', { answer: background(), local });
  assert.equal(p.$('gestures-toggle').checked, true);
  p.$('gestures-toggle').checked = false;
  await p.$('gestures-toggle').fire('change');
  assert.equal(local.suspendGestures, false);
});

test('gestures.js is the content script of Mouse Gestures', () => {
  const fs = require('fs'), path = require('path');
  const lines = (...p) => fs.readFileSync(path.join(__dirname, '..', ...p), 'utf8').replace(/\r\n/g, '\n');
  assert.equal(lines('src', 'suspend', 'gestures.js'), lines('..', 'mouse-gestures', 'src', 'content.js'));
});
