// Chromium only: data of older versions, icon reloads after a restart, leftover backups.
'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { GREY, MINUTE, wait, suspendUrl, makeWorld, records, seedRecords, boot } = require('./fake-browser.js');

const settle = () => wait(150);
const oldBlob = () => ({ u1: { originalUrl: 'https://a.example/', title: 'A', greyFavIconUrl: GREY, suspendedAt: '2026-01-01T00:00:00.000Z' } });
const suspendedTab = () => ({ url: suspendUrl('u1', 'https://a.example/'), active: true, highlighted: true });

test('old data that does not fit twice into storage does not block restoring', async () => {
  const world = makeWorld([suspendedTab(), { ...suspendedTab(), url: suspendUrl('u2', 'https://b.example/'), windowId: 2, highlighted: false }]);
  world.local.suspended = oldBlob();
  world.fail.set = (o) => Object.keys(o).some((k) => k.startsWith('s:'));
  const sw = boot(world);
  await sw.shortcut();
  await sw.send({ action: 'unsuspend' }, { tab: world.tabs[1] });
  await settle();
  assert.deepEqual(world.tabs.map((t) => t.url), ['https://a.example/', 'https://b.example/']);
  assert.ok(world.local.suspended.u1, 'the old data stays until it has been copied');
  assert.ok(world.alarms['tab-backup'], 'backups keep running');
});

test('old data is moved later, once there is space', async () => {
  const world = makeWorld([{ url: 'https://front.example/', active: true }]);
  world.local.suspended = oldBlob();
  world.fail.set = (o) => Object.keys(o).some((k) => k.startsWith('s:'));
  await boot(world).install();
  world.fail.set = null;
  const res = await boot(world).send({ action: 'get-suspended-list' });
  assert.equal(res.suspended.u1.originalUrl, 'https://a.example/');
  assert.equal(world.local.suspended, undefined);
  assert.ok(world.alarms['tab-backup']);
});

test('a broken old record does not stop the others from being moved', async () => {
  const world = makeWorld([{ url: 'https://front.example/', active: true }]);
  world.local.suspended = { bad: null, ...oldBlob() };
  world.local.backups = [{ timestamp: 't', tabCount: 1, tabs: [{ url: 'https://b.example/', favIconUrl: 'data:x' }] }];
  await boot(world).install();
  assert.deepEqual(Object.keys(records(world)), ['u1']);
  assert.equal(world.local.storageVersion, 2);
});

test('icon repair after a restart never reloads a tab the user has restored meanwhile', async () => {
  const lost = (i) => ({ url: suspendUrl('r' + i, 'https://r.example/' + i), status: 'unloaded', discarded: true });
  const world = makeWorld([{ url: 'https://front.example/', active: true }, ...[1, 2, 3, 4, 5, 6].map(lost)]);
  seedRecords(world, Object.fromEntries([1, 2, 3, 4, 5, 6].map((i) => ['r' + i, { originalUrl: 'https://r.example/' + i, title: 'R', greyFavIconUrl: GREY, suspendedAt: new Date().toISOString() }])));
  world.onReload = () => Object.assign(world.tabs[6], { url: 'https://r.example/6', discarded: false, status: 'complete', title: 'half-filled form' });
  await boot(world).startup();
  await wait(600);
  assert.ok(world.reloaded.includes(2));
  assert.ok(!world.reloaded.includes(7), JSON.stringify(world.reloaded));
});

test('a tab that got a new id keeps its idle clock and its record', async () => {
  const world = makeWorld([{ url: 'https://front.example/', active: true }, { url: suspendUrl('u1', 'https://a.example/') }]);
  seedRecords(world, { u1: { originalUrl: 'https://a.example/', suspendedAt: new Date().toISOString() } });
  const sw = boot(world);
  await sw.install();
  world.tabs[1].id = 77;
  await sw.fire('tabReplaced', 77, 2);
  assert.ok(records(world).u1);
  assert.ok(world.session.tabState.lastActive[77]);
  await sw.close(77);
  await settle();
  assert.deepEqual(records(world), {});
});

test('a leftover backup is still there three hours later', async () => {
  const world = makeWorld([{ url: 'https://front.example/', active: true }]);
  seedRecords(world, { gone: { originalUrl: 'https://lost.example/', title: 'Lost', suspendedAt: '2026-01-01T00:00:00.000Z' } });
  const sw = boot(world);
  await sw.startup();
  world.skew = 2 * MINUTE;
  await sw.alarm('orphan-startup-check');
  assert.ok(world.local.backups.some((b) => b.isOrphanedSession));
  for (let i = 1; i <= 36; i++) { world.skew = i * 5 * MINUTE; await sw.alarm('tab-backup'); }
  assert.match(JSON.stringify(world.local), /lost\.example/);
});

test('automatic backup skips unchanged tabs and records a real change', async () => {
  const world = makeWorld([{ url: 'https://a.example/', active: true }]);
  const sw = boot(world);
  await sw.install();
  await sw.alarm('tab-backup');
  await sw.alarm('tab-backup');
  assert.equal(world.local.backups.length, 1);
  world.tabs.push({ ...world.tabs[0], id: 2, index: 1, active: false, url: 'https://b.example/', title: 'B' });
  await sw.alarm('tab-backup');
  assert.equal(world.local.backups.length, 2);
  assert.deepEqual(world.local.backups[0].tabs.map((t) => t.url), ['https://a.example/', 'https://b.example/']);
});

test('manual backup always creates a snapshot even when nothing changed', async () => {
  const world = makeWorld([{ url: 'https://a.example/', active: true }]);
  const sw = boot(world);
  await sw.install();
  await sw.alarm('tab-backup');
  await sw.send({ action: 'create-backup-now' });
  await sw.fire('menuClicked', { menuItemId: 'backup-now' }, world.tabs[0]);
  assert.equal(world.local.backups.length, 3);
});
