// Nothing awaited inside InDesign's doScript (found on staging, 2026-12-18).
//
//   - The Budget tab checked which stories are on the open pages every five
//     seconds, in a doScript, and made its next call into InDesign while that
//     doScript was still in flight. InDesign hung at 100% CPU and the panel
//     stopped answering clicks.
//   - Place Classifieds downloaded each category banner inside its doScript.
//     Every banner failed, "Invalid object for this request", and left an empty
//     inline frame that pushed the listings into extra columns.
//
// So the check reads InDesign directly, outside doScript, and the placer
// downloads everything before its doScript, whose callback awaits nothing.
// An async callback returns a promise even when it throws at once, so the fake
// doScript below can tell an async callback without a working page.
//
//   npm test

const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const Module = require('node:module');

// ── Fakes: InDesign, UXP, and the API indesign.js talks to ─────────────

const events = [];
const fake = { app: null, ScriptLanguage: { UXPSCRIPT: 'UXPSCRIPT' }, UndoModes: { ENTIRE_SCRIPT: 'ENTIRE_SCRIPT' } };
const fakeUxp = {
  storage: {
    formats: { binary: 'binary', utf8: 'utf8' },
    localFileSystem: {
      getTemporaryFolder: async () => ({
        createFile: async (name) => ({ nativePath: `/tmp/wvnews/${name}`, write: async () => {} }),
      }),
    },
  },
};
let failDownload = () => false;
const fakeApi = {
  fetchBinary: async (url) => {
    events.push(`download ${url}`);
    if (failDownload(url)) throw new Error('404');
    return new ArrayBuffer(4);
  },
};

const PLUGIN = path.join(__dirname, '..', 'plugin', 'wvnews-print');
const realLoad = Module._load;
Module._load = function load(request, parent, ...rest) {
  if (request === 'indesign') return fake;
  if (request === 'uxp') return fakeUxp;
  if (request === './api.js' && parent && parent.filename === path.join(PLUGIN, 'indesign.js')) return fakeApi;
  if (request === './auth.js') return { getAccessToken: async () => 'token' };
  return realLoad.call(this, request, parent, ...rest);
};
const id = require('../plugin/wvnews-print/indesign.js');
const { createBudget } = require('../plugin/wvnews-print/features/budget.js');
const { createStore } = require('../plugin/wvnews-print/ui/store.js');

// A doScript that records when it ran and whether its callback was async. No
// document is open, so the callback stops at "Open a document first."; the
// placer reports that, it does not throw it.
function recordingDoScript() {
  const seen = { calls: 0, async: false };
  fake.app = {
    documents: { length: 0, item: () => null },
    doScript(fn) {
      seen.calls++;
      events.push('doScript');
      const r = fn();
      if (r && typeof r.then === 'function') { seen.async = true; r.catch(() => {}); }
    },
  };
  return seen;
}

const banners = {
  'help-wanted': 'https://cdn.example/section-headers/help-wanted.pdf',
  pets: 'https://cdn.example/section-headers/pets.pdf',
  legals: 'https://cdn.example/section-headers/legals.pdf',
};
const listings = [
  { id: 'c1', category: 'Help Wanted', text: 'DRIVER WANTED: CDL required.' },
  { id: 'c2', category: 'Pets', text: 'FREE KITTENS: to good homes.', photoUrl: 'https://cdn.example/photos/kittens.jpg' },
];

// ── Place Classifieds ─────────────────────────────────────────────────

test('Place Classifieds downloads every banner and photo before its doScript, which awaits nothing', async () => {
  events.length = 0;
  failDownload = () => false;
  const seen = recordingDoScript();

  await assert.rejects(id.placeMarketplaceBlock('classifieds', listings, null, banners));

  assert.equal(seen.calls, 1);
  assert.equal(seen.async, false, 'the doScript callback must not be async');
  const at = events.indexOf('doScript');
  const before = events.slice(0, at);
  assert.ok(before.includes(`download ${banners['help-wanted']}`), events.join('\n'));
  assert.ok(before.includes(`download ${banners.pets}`), events.join('\n'));
  assert.ok(before.includes('download https://cdn.example/photos/kittens.jpg'), events.join('\n'));
  assert.deepEqual(events.slice(at + 1), [], 'nothing is downloaded once the doScript has started');
  assert.ok(!before.includes(`download ${banners.legals}`), 'only the banners these listings show');
});

test('A banner that will not download does not stop the placement', async () => {
  events.length = 0;
  failDownload = (url) => url === banners.pets;
  const seen = recordingDoScript();

  await assert.rejects(id.placeMarketplaceBlock('classifieds', listings, null, banners), /Open a document first/);

  assert.equal(seen.calls, 1, 'still placed; that category gets its text header');
  assert.equal(seen.async, false);
});

test('Legals download their banner first; obituaries their portraits', async () => {
  events.length = 0;
  failDownload = () => false;
  let seen = recordingDoScript();
  await assert.rejects(id.placeMarketplaceBlock('legals', [{ id: 'l1', text: 'NOTICE OF SALE' }], null, banners));
  assert.equal(seen.async, false);
  assert.deepEqual(events, [`download ${banners.legals}`, 'doScript']);

  events.length = 0;
  seen = recordingDoScript();
  await assert.rejects(id.placeMarketplaceBlock('obits', [{ id: 'o1', name: 'Jane Doe', text: 'Of Clarksburg.', photoUrl: 'https://cdn.example/photos/jane.jpg' }], null, null));
  assert.equal(seen.async, false);
  assert.deepEqual(events, ['download https://cdn.example/photos/jane.jpg', 'doScript']);
});

// ── The Budget tab's placement check ──────────────────────────────────

test('the placement check reads InDesign directly, not in a doScript', () => {
  const stamped = { extractLabel: (k) => (k === 'wvnews-asset-id' ? 'story-7' : '') };
  const doc = { name: 'wv_EXT_101726_A2.indd', pages: { length: 1, item: () => ({ allPageItems: [stamped, { extractLabel: () => '' }] }) } };
  fake.app = {
    documents: { length: 1, item: () => doc },
    doScript() { throw new Error('the placement check must not use doScript'); },
  };

  const r = id.verifyPlacedAssets();

  assert.equal(typeof (r && r.then), 'undefined', 'returns its result, not a promise');
  assert.deepEqual(r, { docNames: ['wv_EXT_101726_A2.indd'], assetIds: ['story-7'] });
});

test('each tick of the check finishes before the next call into InDesign starts', (t) => {
  t.mock.timers.enable({ apis: ['setInterval'] });
  const calls = [];
  let inCheck = false;
  const store = createStore({ user: { id: 'u' }, view: 'budget', budget: { assets: [] }, activity: null, placement: null });
  const budget = createBudget({
    store,
    run: async () => {},
    api: {},
    fmt: {},
    persist: {},
    fail: (m) => new Error(m),
    id: {
      verifyPlacedAssets() {
        inCheck = true;
        calls.push('check');
        inCheck = false;
        return { docNames: ['wv_EXT_101726_A2.indd'], assetIds: [] };
      },
    },
    pages: {
      refreshOpenDocs() {
        assert.equal(inCheck, false, 'refreshOpenDocs ran while the check was in flight');
        calls.push('open documents');
      },
    },
  });

  budget.startVerifier();
  t.mock.timers.tick(5000);

  assert.deepEqual(calls, ['check', 'open documents']);
  assert.deepEqual(store.state.placement, { checked: true, docs: ['wv_EXT_101726_A2.indd'], ids: [] },
    'recorded in the same tick: nothing was awaited');
});
