// A newer plugin on the website (features/updates.js).

const test = require('node:test');
const assert = require('node:assert/strict');
const { createUpdates, isNewer, releaseVersion } = require('../plugin/wvnews-print/features/updates.js');
const { fail } = require('../plugin/wvnews-print/ui/actions.js');

function world(latest, { version = '0.6.1' } = {}) {
  const opened = [];
  const store = { state: { user: {}, update: null, activity: null }, set(p) { Object.assign(this.state, p); } };
  const w = { latest };
  const updates = createUpdates({
    store, fail, persist: {}, version, server: 'https://x.test',
    run: (label, fn) => fn(),
    host: { openExternal: async (u) => { opened.push(u); } },
    api: { fetchLatestPlugin: async () => { if (w.latest instanceof Error) throw w.latest; return w.latest; } },
  });
  return { updates, store, opened, w };
}
const release = (version, filename = `wvnews-print-${version}.ccx`) => ({ version, filename });

test('versions compare as numbers', () => {
  assert.equal(isNewer('0.6.10', '0.6.9'), true);
  assert.equal(isNewer('1.0.0', '0.6.12'), true);
  for (const v of ['0.6.1', '0.6.0', '0.5.9', 'unknown', '', null]) assert.equal(isNewer(v, '0.6.1'), false, String(v));
  assert.equal(isNewer('9.9.9', ''), false);
});

test('a release whose typed version is not its file\'s is not trusted', () => {
  assert.equal(releaseVersion(release('0.6.2')), '0.6.2');
  assert.equal(releaseVersion(release('v0.6.2', 'plugin.ccx')), '0.6.2');
  assert.equal(releaseVersion(release('0.6.20', 'wvnews-print-0.6.2.ccx')), '');
  assert.equal(releaseVersion(null), '');
});

test('a newer build is required, until it is taken down', async () => {
  const { updates, store, opened, w } = world(release('0.6.2'));
  await updates.check();
  assert.deepEqual(store.state.update, { version: '0.6.2', current: '0.6.1' });
  assert.throws(() => updates.requireCurrent(), /0\.6\.2 is required/);
  await updates.download();
  assert.deepEqual(opened, ['https://x.test/admin/print-layout/install']);
  w.latest = release('0.6.1');
  assert.match(await updates.recheck(), /newest version/);
  updates.requireCurrent();
});

test('the website not answering locks nobody out, and does not lift a notice already up', async () => {
  const { updates, store, w } = world(new Error('HTTP 503'));
  await updates.check();
  assert.equal(store.state.update, null);
  w.latest = release('0.6.2');
  await updates.check();
  w.latest = new Error('HTTP 503');
  await updates.check();
  assert.equal(store.state.update.version, '0.6.2');
});
