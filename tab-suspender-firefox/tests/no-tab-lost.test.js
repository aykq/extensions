// What a user must never lose: a tab, its address and its title. The same file runs against both builds.
'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const {
  CHROMIUM, GREY, MINUTE, PAUSE_ICON, wait, isSuspended, suspendUrl, makeWorld, records, seedRecords, touchesRecords,
  boot, restartWorker, restartBrowser,
} = require('./fake-browser.js');

const settle = () => wait(150);
const tabOf = (world, id) => world.tabs.find((t) => t.id === id);
const param = (url, name) => new URL(url).searchParams.get(name);
const urls = (list) => list.map((t) => t.url);
const longAgo = () => new Date(Date.now() - 2 * 60 * MINUTE).toISOString();
const record = (url, extra = {}) => ({
  originalUrl: url, title: 'Title of ' + url, favIconUrl: '', greyFavIconUrl: GREY, suspendedAt: longAgo(), windowId: 1, lastSeen: Date.now(), ...extra,
});
const quotaError = () => new Error('Resource::kQuotaBytes quota exceeded');

async function start(tabs, setup) {
  const world = makeWorld(tabs);
  if (setup) setup(world);
  const sw = boot(world);
  await sw.install();
  return { world, sw };
}

async function startIdle(tabs) {
  const s = await start(tabs, (w) => { w.local.autoSuspend = { enabled: true, thresholdMinutes: 15 }; });
  s.world.skew = 20 * MINUTE;
  return s;
}

test('suspend and restore give back the exact address, in the same tab', async () => {
  const address = 'https://a.example/p%C3%A4th?q=100%25&url=https%3A%2F%2Fother.example%2F&id=7#part-2';
  const { world, sw } = await start([{ url: address, title: '50% off & more #1', active: true, highlighted: true, pinned: true }]);
  await sw.shortcut();
  await settle();
  const tab = tabOf(world, 1);
  assert.ok(isSuspended(tab.url));
  assert.equal(param(tab.url, 'url'), address);
  assert.equal(tab.title, '50% off & more #1');
  assert.equal(Object.values(records(world))[0].originalUrl, address);
  assert.equal(Object.values(records(world))[0].title, '50% off & more #1');
  await sw.shortcut();
  await settle();
  assert.equal(tabOf(world, 1).url, address);
  assert.equal(world.tabs.length, 1);
  assert.ok(world.updates.every((u) => Object.keys(u).sort().join() === 'id,url'), 'only the address of the tab is changed');
  assert.deepEqual(records(world), {});
});

test('60 tabs suspended at once all come back', async () => {
  const list = Array.from({ length: 60 }, (_, i) => ({ url: `https://many.example/${i}`, title: 'Page ' + i, highlighted: true, active: i === 0, favIconUrl: 'https://many.example/f.ico' }));
  const { world, sw } = await start(list);
  await sw.shortcut();
  await settle();
  assert.equal(Object.keys(records(world)).length, 60);
  assert.ok(world.tabs.every((t) => isSuspended(t.url)));
  assert.equal(new Set(world.tabs.map((t) => param(t.url, 'id'))).size, 60);
  const res = await sw.send({ action: 'unsuspend-all' });
  await settle();
  assert.equal(res.count, 60);
  assert.deepEqual(urls(world.tabs), urls(list));
  assert.deepEqual(records(world), {});
});

test('a tab that navigates while its icon is prepared keeps the new address', async () => {
  const { world, sw } = await start([{ url: 'https://a.example/old', title: 'Old', active: true, highlighted: true, favIconUrl: 'https://a.example/f.ico' }]);
  world.onFetch = () => Object.assign(tabOf(world, 1), { url: 'https://a.example/new', title: 'New' });
  await sw.shortcut();
  await settle();
  assert.equal(param(tabOf(world, 1).url, 'url'), 'https://a.example/new');
  assert.equal(param(tabOf(world, 1).url, 't'), 'New');
  assert.equal(Object.values(records(world))[0].originalUrl, 'https://a.example/new');
});

test('a tab that moves to a page that cannot be suspended is left alone', async () => {
  const { world, sw } = await start([{ url: 'https://a.example/', active: true, highlighted: true, favIconUrl: 'https://a.example/f.ico' }]);
  world.onFetch = () => { tabOf(world, 1).url = 'about:config'; };
  await sw.shortcut();
  await settle();
  assert.equal(tabOf(world, 1).url, 'about:config');
  assert.deepEqual(records(world), {});
});

for (const [what, change] of [
  ['opened by the user', { active: true }], ['playing audio', { audible: true }], ['pinned', { pinned: true }],
]) {
  test(`automatic suspension skips a tab that is ${what} while others are being suspended`, async () => {
    const { world, sw } = await startIdle([
      { url: 'https://front.example/', active: true },
      { url: 'https://first.example/', favIconUrl: 'https://first.example/f.ico' },
      { url: 'https://second.example/', favIconUrl: 'https://second.example/f.ico' },
    ]);
    world.onFetch = () => {
      if (change.active) tabOf(world, 1).active = false;
      Object.assign(tabOf(world, 3), change);
    };
    await sw.alarm('auto-suspend-check');
    await settle();
    assert.ok(isSuspended(tabOf(world, 2).url));
    assert.equal(tabOf(world, 3).url, 'https://second.example/');
    assert.equal(Object.keys(records(world)).length, 1);
  });
}

test('automatic suspension skips a tab that was visited while others were being suspended', async () => {
  const { world, sw } = await startIdle([
    { url: 'https://front.example/', active: true },
    { url: 'https://first.example/', favIconUrl: 'https://first.example/f.ico' }, { url: 'https://second.example/' },
  ]);
  world.onFetch = async () => { world.onFetch = null; await sw.activate(3); await sw.activate(1); };
  await sw.alarm('auto-suspend-check');
  await settle();
  assert.deepEqual(world.updates.map((u) => u.id), [2]);
});

test('a tab that moves to another site does not keep the icon of the first one', async () => {
  const { world, sw } = await start([{ url: 'https://a.example/', active: true, favIconUrl: 'https://a.example/f.ico' }]);
  world.onFetch = () => { world.onFetch = () => { throw new Error('offline'); }; Object.assign(tabOf(world, 1), { url: 'https://b.example/', favIconUrl: 'https://b.example/f.ico' }); };
  await sw.send({ action: 'suspend-active' });
  assert.deepEqual(Object.values(records(world)).map((r) => [r.originalUrl, r.greyFavIconUrl]), [['https://b.example/', '']]);
});

test('automatic suspension skips pinned, audible, active, private, discarded and non-web tabs', async () => {
  const { world, sw } = await startIdle([
    { url: 'https://active.example/', active: true },
    { url: 'https://pinned.example/', pinned: true },
    { url: 'https://audible.example/', audible: true },
    { url: 'https://private.example/', incognito: true },
    { url: 'https://discarded.example/', discarded: true },
    { url: 'https://otherwindow.example/', windowId: 2, active: true },
    { url: 'file:///c:/x.txt' },
    { url: 'https://idle.example/' },
  ]);
  await sw.alarm('auto-suspend-check');
  await settle();
  assert.deepEqual(world.updates.map((u) => u.id), [8]);
});

test('automatic suspension waits for the chosen time and does nothing when turned off', async () => {
  const tabs = [{ url: 'https://active.example/', active: true }, { url: 'https://idle.example/' }];
  const early = await startIdle(tabs);
  early.world.skew = 14 * MINUTE;
  await early.sw.alarm('auto-suspend-check');
  const off = await startIdle(tabs);
  off.world.local.autoSuspend.enabled = false;
  await off.sw.alarm('auto-suspend-check');
  await settle();
  assert.deepEqual([early.world.updates, off.world.updates], [[], []]);
});

test('leaving a tab in a second window restarts its idle clock', async () => {
  const { world, sw } = await startIdle([
    { url: 'https://w1.example/', active: true },
    { url: 'https://w2-used-for-long.example/', windowId: 2, active: true },
    { url: 'https://w2-other.example/', windowId: 2 },
  ]);
  world.skew = 0;
  await sw.activate(3);
  await sw.activate(2);
  await sw.activate(1);
  for (let minute = 1; minute <= 60; minute++) {
    world.skew = minute * MINUTE;
    await sw.alarm('auto-suspend-check');
  }
  await settle();
  world.updates.length = 0;
  world.tabs[2].url = 'https://w2-other.example/';
  await sw.activate(3);
  world.skew += MINUTE;
  await sw.alarm('auto-suspend-check');
  await settle();
  assert.deepEqual(world.updates.filter((u) => u.id === 2), []);
});

test('a tab closed while its icon is prepared leaves no record behind', async () => {
  const { world, sw } = await start([
    { url: 'https://front.example/', active: true },
    { url: 'https://a.example/', highlighted: true, favIconUrl: 'https://a.example/f.ico' },
  ]);
  world.onFetch = () => { world.tabs = world.tabs.filter((t) => t.id !== 2); };
  await sw.shortcut();
  await settle();
  assert.deepEqual(records(world), {});
});

test('when the browser refuses the navigation the tab stays and no record is left', async () => {
  const { world, sw } = await start([{ url: 'https://a.example/', active: true }]);
  world.fail.update = () => true;
  const res = await sw.send({ action: 'suspend-active' });
  await settle();
  assert.ok(res.error || res.rejected);
  assert.equal(tabOf(world, 1).url, 'https://a.example/');
  assert.deepEqual(records(world), {});
});

test('a tab is still suspended, with its address, when the record cannot be written', async () => {
  const { world, sw } = await start([{ url: 'https://a.example/x', title: 'X', active: true }]);
  world.fail.set = () => quotaError();
  const res = await sw.send({ action: 'suspend-active' });
  await settle();
  assert.equal(res.success, true);
  assert.equal(param(tabOf(world, 1).url, 'url'), 'https://a.example/x');
  await sw.send({ action: 'unsuspend' }, { tab: tabOf(world, 1) });
  await settle();
  assert.equal(tabOf(world, 1).url, 'https://a.example/x');
});

for (const [what, title] of [['cut in half', 'a'.repeat(399) + '\u{1F600} end'], ['already broken', 'half \uD83D emoji']]) {
  test(`a title with an emoji that is ${what} does not stop suspending`, async () => {
    const { world, sw } = await start([{ url: 'https://a.example/', title, active: true }]);
    const res = await sw.send({ action: 'suspend-active' });
    await settle();
    assert.equal(res.success, true);
    assert.equal(param(tabOf(world, 1).url, 'url'), 'https://a.example/');
    assert.equal(param(tabOf(world, 1).url, 't'), what === 'cut in half' ? 'a'.repeat(399) : 'half  emoji');
  });
}

test('a whole emoji stays in the title', async () => {
  const { world, sw } = await start([{ url: 'https://a.example/', title: 'Hi \u{1F600}', active: true }]);
  await sw.send({ action: 'suspend-active' });
  await settle();
  assert.equal(param(tabOf(world, 1).url, 't'), 'Hi \u{1F600}');
});

test('a full disk does not stop the shortcut from restoring a tab', async () => {
  const { world, sw } = await start([{ url: suspendUrl('u1', 'https://a.example/'), active: true, highlighted: true }],
    (w) => seedRecords(w, { u1: record('https://a.example/') }));
  world.fail.set = () => quotaError();
  await sw.shortcut();
  await settle();
  assert.equal(tabOf(world, 1).url, 'https://a.example/');
});

test('an unreadable record does not stop a restore', async () => {
  const { world, sw } = await start([{ url: suspendUrl('u1', 'https://a.example/'), active: true, highlighted: true }],
    (w) => seedRecords(w, { u1: record('https://a.example/') }));
  world.fail.get = (k) => k && touchesRecords(k);
  await sw.shortcut();
  await settle();
  assert.equal(tabOf(world, 1).url, 'https://a.example/');
});

test('a restore succeeds even when the old record cannot be removed', async () => {
  const { world, sw } = await start([{ url: suspendUrl('u1', 'https://a.example/'), active: true }],
    (w) => seedRecords(w, { u1: record('https://a.example/') }));
  world.fail.remove = () => true;
  world.fail.set = (o) => touchesRecords(Object.keys(o));
  const res = await sw.send({ action: 'unsuspend' }, { tab: tabOf(world, 1) });
  await settle();
  assert.equal(tabOf(world, 1).url, 'https://a.example/');
  assert.equal(res.success, true);
});

test('a restore the browser refuses keeps the suspended tab and its record', async () => {
  const { world, sw } = await start([{ url: suspendUrl('u1', 'https://a.example/'), active: true }],
    (w) => seedRecords(w, { u1: record('https://a.example/') }));
  world.fail.update = () => true;
  const res = await sw.send({ action: 'unsuspend' }, { tab: tabOf(world, 1) });
  assert.ok(res.error || res.rejected);
  assert.ok(isSuspended(tabOf(world, 1).url));
  assert.ok(records(world).u1);
});

test('a suspended tab whose record was deleted restores and is backed up from its own address', async () => {
  const { world, sw } = await start([{ url: suspendUrl('gone', 'https://a.example/x', 'Kept title'), active: true }]);
  await sw.send({ action: 'create-backup-now' });
  const { backups } = await sw.send({ action: 'get-backups' });
  assert.deepEqual(backups[0].tabs.map((t) => [t.url, t.title, t.suspended]), [['https://a.example/x', 'Kept title', true]]);
  for (const id of Object.keys(records(world))) delete (CHROMIUM ? world.local : world.local.suspended)[CHROMIUM ? 's:' + id : id];
  await sw.send({ action: 'unsuspend' }, { tab: tabOf(world, 1) });
  await settle();
  assert.equal(tabOf(world, 1).url, 'https://a.example/x');
});

test('storage that cannot be read at all does not stop a restore after a background restart', async () => {
  const { world } = await start([{ url: suspendUrl('u1', 'https://a.example/'), active: true, highlighted: true }]);
  world.fail.get = () => true;
  await restartWorker(world).shortcut();
  await settle();
  assert.equal(tabOf(world, 1).url, 'https://a.example/');
});

test('a tab that is being restored is not discarded when you switch away', async () => {
  const { world, sw } = await start([
    { url: suspendUrl('u1', 'https://a.example/'), active: true }, { url: 'https://b.example/' },
  ], (w) => seedRecords(w, { u1: record('https://a.example/') }));
  world.stuck = true;
  await sw.send({ action: 'unsuspend' }, { tab: tabOf(world, 1) });
  tabOf(world, 1).status = 'complete';
  delete tabOf(world, 1).pendingUrl;
  await sw.activate(2);
  await settle();
  assert.deepEqual(world.discarded, []);
});

test('suspended tabs survive a background restart and a browser restart', async () => {
  const { world, sw } = await start([
    { url: 'https://front.example/', active: true },
    { url: 'https://a.example/1', highlighted: true }, { url: 'https://a.example/2', highlighted: true },
  ]);
  await sw.shortcut();
  await settle();
  restartWorker(world);
  await world.sw.alarm('tab-backup');
  const again = restartBrowser(world);
  await again.startup();
  world.skew = 60 * MINUTE;
  await again.alarm('orphan-startup-check');
  await again.alarm('tab-backup');
  await settle();
  assert.equal(Object.keys(records(world)).length, 2);
  await again.send({ action: 'unsuspend-all' });
  await settle();
  assert.deepEqual(urls(world.tabs).sort(), ['https://a.example/1', 'https://a.example/2', 'https://front.example/']);
});

test('an overdue backup alarm during session restore does not delete records', async () => {
  const world = makeWorld([{ url: suspendUrl('u1', 'https://a.example/') }]);
  seedRecords(world, { u1: record('https://a.example/') });
  const late = world.tabs;
  const sw = restartBrowser(world, false);
  await Promise.all([sw.startup(), sw.alarm('tab-backup')]);
  await settle();
  world.tabs = late;
  assert.ok(records(world).u1);
  assert.ok(!(world.local.backups || []).some((b) => b.isOrphanedSession));
});

test('records without a tab become a leftover backup, and stay if that backup cannot be written', async () => {
  const forgotten = { gone: record('https://lost.example/', { lastSeen: Date.now() - 40 * 24 * 60 * MINUTE }) };
  const { world, sw } = await start([{ url: 'https://front.example/', active: true }], (w) => seedRecords(w, forgotten));
  world.skew = 5 * MINUTE;
  world.fail.set = (o) => 'backups' in o;
  await sw.alarm('orphan-startup-check');
  await settle();
  assert.ok(records(world).gone, 'kept while the backup fails');
  world.fail.set = null;
  await sw.alarm('orphan-startup-check');
  await settle();
  assert.equal(records(world).gone, undefined);
  const left = world.local.backups.find((b) => b.isOrphanedSession);
  assert.deepEqual(left.tabs.map((t) => [t.url, t.title, t.suspended]), [['https://lost.example/', 'Title of https://lost.example/', true]]);
});

test('one damaged record does not stop backups or the leftover scan', async () => {
  const { world, sw } = await start([{ url: 'https://front.example/', active: true }],
    (w) => seedRecords(w, { bad: null, gone: record('https://lost.example/', { lastSeen: Date.now() - 40 * 24 * 60 * MINUTE }) }));
  world.skew = 5 * MINUTE;
  const res = await sw.send({ action: 'create-backup-now' });
  assert.equal(res.success, true);
  await sw.alarm('orphan-startup-check');
  await settle();
  assert.ok(world.local.backups.some((b) => b.isOrphanedSession && b.tabs[0].url === 'https://lost.example/'));
});

test('a freshly suspended record is not treated as a leftover', async () => {
  const fresh = record('https://new.example/', { suspendedAt: new Date().toISOString(), lastSeen: Date.now() - 40 * 24 * 60 * MINUTE });
  const { world, sw } = await start([{ url: 'https://front.example/', active: true }], (w) => seedRecords(w, { fresh }));
  world.skew = 5 * MINUTE;
  await sw.alarm('orphan-startup-check');
  await settle();
  assert.ok(records(world).fresh);
});

test('closing a tab deletes its record, closing a window keeps it', async () => {
  const { world, sw } = await start([
    { url: 'https://front.example/', active: true },
    { url: suspendUrl('u1', 'https://a.example/1') }, { url: suspendUrl('u2', 'https://a.example/2'), windowId: 2 },
  ], (w) => seedRecords(w, { u1: record('https://a.example/1'), u2: record('https://a.example/2') }));
  await sw.close(2);
  await sw.close(3, true);
  await settle();
  assert.deepEqual(Object.keys(records(world)), ['u2']);
});

test('restoring a whole backup goes on after a tab that cannot be opened', async () => {
  const { world, sw } = await start([{ url: 'https://front.example/', active: true }]);
  world.fail.create = (p) => /bad\.example/.test(p.url);
  const tabs = ['https://a.example/1', 'https://bad.example/', 'https://a.example/2', 'https://a.example/3']
    .map((url, i) => ({ url, title: 'T' + i, suspended: i === 1 || i === 2 }));
  const res = await sw.send({ action: 'restore-all-backup', tabs });
  await settle();
  assert.equal(world.created.length, 3);
  assert.equal(param(world.created[1].url, 'url'), 'https://a.example/2');
  assert.ok(res.error, 'the popup is told that a tab is missing');
  assert.equal(Object.keys(records(world)).length, 1);
});

test('restoring from a backup opens the tabs even when storage is full', async () => {
  const { world, sw } = await start([{ url: 'https://front.example/', active: true }]);
  world.fail.set = () => quotaError();
  const all = await sw.send({ action: 'restore-all-backup', tabs: [
    { url: 'https://a.example/1', title: '1', suspended: true }, { url: 'https://a.example/2', title: '2', suspended: true }] });
  const one = await sw.send({ action: 'restore-tab', url: 'https://a.example/3', title: '3', asSuspended: true });
  await settle();
  assert.deepEqual(world.created.map((c) => param(c.url, 'url')), ['https://a.example/1', 'https://a.example/2', 'https://a.example/3']);
  assert.deepEqual([all.success, one.success], [true, true]);
});

test('restoring a whole backup skips addresses that are not web pages and opens in the background', async () => {
  const { world, sw } = await start([{ url: 'https://front.example/', active: true }]);
  const res = await sw.send({ action: 'restore-all-backup', tabs: [
    { url: 'javascript:alert(1)' }, { url: 'https://a.example/1' }, { url: 'https://a.example/2', title: 'Two', suspended: true }] });
  await settle();
  assert.equal(res.success, true);
  assert.deepEqual(world.created.map((c) => c.active), [false, false]);
  assert.equal(world.created[0].url, 'https://a.example/1');
  assert.equal(param(world.created[1].url, 't'), 'Two');
});

test('when storage is full a new backup replaces the oldest ones', async () => {
  const old = (n) => ({ timestamp: '2026-01-0' + n, tabCount: 1, tabs: [{ url: 'https://old.example/' + n, title: 'x', suspended: false }] });
  const { world, sw } = await start([{ url: 'https://now.example/', active: true }], (w) => { w.local.backups = [old(4), old(3), old(2), old(1)]; });
  world.fail.set = (o) => (o.backups && o.backups.length > 3 ? quotaError() : null);
  const res = await sw.send({ action: 'create-backup-now' });
  assert.equal(res.success, true);
  assert.deepEqual(world.local.backups.map((b) => b.tabs[0].url), ['https://now.example/', 'https://old.example/4', 'https://old.example/3']);
});

test('a write error that is not about space never costs an old backup', async () => {
  const { world, sw } = await start([{ url: 'https://now.example/', active: true }], (w) => {
    w.local.backups = [2, 1].map((n) => ({ timestamp: 't' + n, tabCount: 1, tabs: [{ url: 'https://old.example/' + n, suspended: false }] }));
  });
  world.fail.set = (o) => Boolean(o.backups && o.backups.length > 2);
  const res = await sw.send({ action: 'create-backup-now' });
  assert.ok(res.error || res.rejected);
  assert.deepEqual(world.local.backups.map((b) => b.timestamp), ['t2', 't1']);
});

test('backups keep the newest 20 and one more for the day', async () => {
  const { world, sw } = await start([{ url: 'https://now.example/0', active: true }]);
  for (let i = 1; i <= 22; i++) {
    tabOf(world, 1).url = 'https://now.example/' + i;
    await sw.send({ action: 'create-backup-now' });
  }
  assert.equal(world.local.backups.length, 21);
  assert.equal(world.local.backups[0].tabs[0].url, 'https://now.example/22');
  assert.equal(world.local.backups[19].tabs[0].url, 'https://now.example/3');
});

test('private tabs are not suspended, backed up or exported', async () => {
  const { world, sw } = await start([
    { url: 'https://secret.example/', title: 'Secret', active: true, highlighted: true, incognito: true }, { url: 'https://open.example/', pinned: true },
  ]);
  await sw.shortcut();
  await sw.send({ action: 'create-backup-now' });
  const exported = await sw.send({ action: 'get-all-tabs-for-export' });
  await settle();
  assert.deepEqual(world.updates, []);
  assert.doesNotMatch(JSON.stringify([world.local, exported]), /secret/i);
  assert.deepEqual(exported.tabs.map((t) => [t.url, t.pinned, t.suspended]), [['https://open.example/', true, false]]);
});

test('a second shortcut press while suspending does not create a second record', async () => {
  const { world, sw } = await start([{ url: 'https://a.example/', active: true, highlighted: true, favIconUrl: 'https://a.example/f.ico' }]);
  await Promise.all([sw.shortcut(), sw.shortcut()]);
  await settle();
  assert.equal(Object.keys(records(world)).length, 1);
  assert.equal(world.updates.length, 1);
});

test('restoring a tab while its icon is being made again leaves no record behind', async () => {
  const { world, sw } = await start([{ url: 'https://front.example/', active: true }]);
  world.tabs.push({ ...tabOf(world, 1), id: 2, active: false, discarded: true, status: 'unloaded', favIconUrl: PAUSE_ICON,
    url: suspendUrl('u1', 'https://a.example/', 'A', '&fav=' + encodeURIComponent('https://a.example/f.ico')) });
  world.fetchDelay = 60;
  await Promise.all([
    sw.alarm(CHROMIUM ? 'orphan-startup-check' : 'tab-backup'),
    wait(30).then(() => sw.send({ action: 'unsuspend' }, { tab: tabOf(world, 2) })),
  ]);
  await settle();
  assert.equal(tabOf(world, 2).url, 'https://a.example/');
  assert.deepEqual(records(world), {});
});

test('settings: the backup interval is kept between 1 and 180 minutes', async () => {
  const { world, sw } = await start([{ url: 'https://a.example/', active: true }]);
  assert.equal(world.alarms['tab-backup'].periodInMinutes, 15);
  assert.equal((await sw.send({ action: 'get-backup-settings' })).backupIntervalMinutes, 15);
  const set = async (v) => (await sw.send({ action: 'set-backup-settings', backupIntervalMinutes: v })).backupIntervalMinutes;
  assert.deepEqual([await set(0), await set(7), await set(999), await set('x')], [1, 7, 180, 15]);
  assert.equal(world.alarms['tab-backup'].periodInMinutes, 15);
  restartWorker(world);
  assert.equal((await world.sw.send({ action: 'get-backup-settings' })).backupIntervalMinutes, 15);
  const saved = await start([{ url: 'https://a.example/', active: true }], (w) => { w.local.backupIntervalMinutes = 5; });
  assert.equal(saved.world.alarms['tab-backup'].periodInMinutes, 5);
  assert.equal((await saved.sw.send({ action: 'get-backup-settings' })).backupIntervalMinutes, 5);
});

test('restoring goes back to the page instead of loading it again, also when the tab was discarded', async () => {
  const { world, sw } = await start([{ url: 'https://a.example/form' }, { url: 'https://b.example/', active: true, highlighted: true }]);
  const tab = tabOf(world, 1);
  for (const discarded of [false, true]) {
    tab.active = tab.highlighted = true;
    await sw.shortcut();
    await settle();
    assert.ok(isSuspended(tab.url));
    tab.discarded = discarded;
    world.updates.length = 0;
    await sw.send({ action: 'unsuspend' }, { tab: { ...tab } });
    await settle();
    assert.equal(tab.url, 'https://a.example/form');
    assert.deepEqual(world.updates, []);
    assert.deepEqual(tab.history, [], 'the placeholder is not left behind in the history');
  }
  assert.equal(world.wentBack.length, 2);
});

test('a tab whose previous page is another address still restores the right one', async () => {
  const { world, sw } = await start([{ url: suspendUrl('r1', 'https://right.example/'), active: true, highlighted: true, history: ['https://wrong.example/'] }]);
  await sw.shortcut();
  await settle();
  assert.equal(tabOf(world, 1).url, 'https://right.example/');
});

test('a placeholder that never answers does not block a restore', async () => {
  const { world, sw } = await start([{ url: suspendUrl('r1', 'https://a.example/'), active: true, history: ['https://a.example/'] }]);
  world.mute = true;
  const res = await sw.send({ action: 'unsuspend' }, { tab: { ...tabOf(world, 1) } });
  await settle();
  assert.equal(res.success, true);
  assert.equal(tabOf(world, 1).url, 'https://a.example/');
});

test('a discarded tab without history still opens its address', async () => {
  const { world, sw } = await start([{ url: suspendUrl('r1', 'https://a.example/'), discarded: true }, { url: 'https://b.example/', active: true }]);
  await sw.send({ action: 'unsuspend' }, { tab: { ...tabOf(world, 1) } });
  await settle();
  assert.equal(tabOf(world, 1).url, 'https://a.example/');
});

test('a double click on Restore navigates once', async () => {
  const { world, sw } = await start([{ url: suspendUrl('r1', 'https://a.example/'), active: true, history: ['https://before.example/', 'https://a.example/'] }]);
  const tab = { ...tabOf(world, 1) };
  await Promise.all([sw.send({ action: 'unsuspend' }, { tab }), sw.send({ action: 'unsuspend' }, { tab })]);
  await settle();
  assert.equal(tabOf(world, 1).url, 'https://a.example/');
  assert.equal(world.wentBack.length, 1);
  assert.deepEqual(world.updates, []);
});

test('restoring everything loads a few tabs at a time', async () => {
  const { world, sw } = await start(Array.from({ length: 20 }, (_, i) => ({ url: suspendUrl('r' + i, `https://many.example/${i}`), active: i === 0 })));
  world.stuck = true;
  const done = sw.send({ action: 'unsuspend-all' });
  await settle();
  assert.equal(world.tabs.filter((t) => t.status === 'loading').length, 5);
  world.stuck = false;
  world.tabs.filter((t) => t.status === 'loading').forEach((t) => sw.finish(t.id, `https://many.example/${t.id - 1}`));
  await done;
  assert.ok(world.tabs.every((t) => !isSuspended(t.url)));
});

test('pinned tabs come back pinned from a backup', async () => {
  const { world, sw } = await start([{ url: 'https://now.example/', active: true }]);
  await sw.send({ action: 'restore-all-backup', tabs: [
    { url: 'https://a.example/', pinned: true }, { url: 'https://b.example/', pinned: true, suspended: true }, { url: 'https://c.example/', pinned: false }] });
  assert.deepEqual(world.created.map((c) => c.pinned), [true, true, false]);
});

test('old backups are thinned out to the last one of each day, for a week', async () => {
  const at = (day, hour) => ({ timestamp: new Date(2026, 9, day, hour).toISOString(), tabCount: 1, tabs: [{ url: `https://old.example/${day}/${hour}` }] });
  const recent = Array.from({ length: 20 }, (_, i) => at(20, 23 - i));
  const older = Array.from({ length: 10 }, (_, i) => [at(19 - i, 20), at(19 - i, 8)]).flat();
  const { world, sw } = await start([{ url: 'https://now.example/', active: true }], (w) => { w.local.backups = [...recent, ...older]; });
  await sw.send({ action: 'create-backup-now' });
  const kept = world.local.backups.map((b) => b.tabs[0].url);
  assert.equal(kept[0], 'https://now.example/');
  assert.equal(kept[19], 'https://old.example/20/5');
  assert.deepEqual(kept.slice(20), ['20/4', '19/20', '18/20', '17/20', '16/20', '15/20', '14/20'].map((x) => 'https://old.example/' + x));
});

test('gestures on a suspended page: close, new tab, restore', async () => {
  const { world, sw } = await start([
    { url: 'https://left.example/' }, { url: suspendUrl('r1', 'https://a.example/'), active: true, history: ['https://a.example/'] }, { url: 'https://right.example/' }]);
  const tab = { ...tabOf(world, 2) };
  await sw.send({ action: 'newTabAfterCurrent' }, { tab });
  assert.deepEqual([world.created.at(-1).index, world.created.at(-1).openerTabId], [2, 2]);
  await sw.send({ action: 'reload' }, { tab });
  await settle();
  assert.equal(tabOf(world, 2).url, 'https://a.example/');
  tabOf(world, 2).url = suspendUrl('r2', 'https://a.example/');
  await sw.send({ action: 'closeTabFocusNext' }, { tab: { ...tabOf(world, 2) } });
  assert.equal(tabOf(world, 2), undefined);
  assert.deepEqual(world.updates.at(-1), { id: 3, active: true });
});

test('going back from the placeholder with the browser leaves no leftover record', async () => {
  const url = suspendUrl('r1', 'https://a.example/');
  const { world, sw } = await start([{ url, active: true }, { url: suspendUrl('r2', 'https://b.example/') }], (w) => seedRecords(w, { r1: record('https://a.example/'), r2: record('https://b.example/') }));
  sw.finish(1, 'https://a.example/');
  sw.finish(2, 'https://other.example/');
  await settle();
  assert.deepEqual(Object.keys(records(world)), ['r2'], 'a tab that went elsewhere keeps its record');
});
