// Firefox only: the shared record blob, backup icons and discarding in several windows.
'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { GREY, wait, suspendUrl, makeWorld, records, seedRecords, boot } = require('./fake-browser.js');

const settle = () => wait(150);
const entry = (url, extra) => ({ originalUrl: url, title: 'T', favIconUrl: '', greyFavIconUrl: GREY, suspendedAt: new Date().toISOString(), lastSeen: Date.now(), ...extra });

test('a suspended tab in a second window is discarded when you leave it', async () => {
  const world = makeWorld([
    { url: 'https://w1.example/', active: true },
    { url: suspendUrl('u1', 'https://a.example/'), windowId: 2, active: true, favIconUrl: GREY }, { url: 'https://w2.example/', windowId: 2 },
  ]);
  seedRecords(world, { u1: entry('https://a.example/') });
  const sw = boot(world);
  await sw.install();
  await sw.activate(3);
  await settle();
  assert.deepEqual(world.discarded, [2]);
});

test('no backup points at an icon that was not saved', async () => {
  const world = makeWorld([{ url: 'https://a.example/', active: true, favIconUrl: GREY }]);
  const sw = boot(world);
  await sw.install();
  world.fail.set = (o) => 'backupIcons' in o;
  await sw.send({ action: 'create-backup-now' });
  const icons = world.local.backupIcons || {};
  for (const b of world.local.backups || []) for (const t of b.tabs) if (t.favIcon) assert.ok(icons[t.favIcon]);
});

test('backups that are kept when storage is full keep their icons', async () => {
  const world = makeWorld([{ url: 'https://now.example/', active: true, favIconUrl: GREY }]);
  const icon = (n) => 'data:image/png;base64,' + 'ABC'[n].repeat(8);
  world.local.backups = [0, 1, 2].map((n) => ({ timestamp: 't' + n, tabCount: 1, tabs: [{ url: 'https://old.example/' + n, title: 'x', favIconUrl: icon(n), suspended: false }] }));
  const sw = boot(world);
  await sw.install();
  world.fail.set = (o) => (o.backups && o.backups.length > 2 ? new Error('QuotaExceededError') : null);
  await sw.send({ action: 'create-backup-now' });
  const { backups } = await sw.send({ action: 'get-backups' });
  assert.deepEqual(backups.map((b) => b.tabs[0].favIconUrl), [GREY, icon(0)]);
  assert.equal(Object.keys(world.local.backupIcons).length, 2);
});

test('records from before version 1.2.1 are kept and marked as seen', async () => {
  const world = makeWorld([{ url: 'https://front.example/', active: true }]);
  seedRecords(world, { old: entry('https://old.example/', { lastSeen: undefined, suspendedAt: '2026-01-01T00:00:00.000Z' }) });
  const sw = boot(world);
  await sw.install();
  await sw.alarm('tab-backup');
  await settle();
  assert.equal(records(world).old.originalUrl, 'https://old.example/');
  assert.ok(records(world).old.lastSeen);
  assert.ok(world.local.backups[0].tabs.some((t) => t.url === 'https://old.example/'));
});
