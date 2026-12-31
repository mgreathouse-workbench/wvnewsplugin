// Update Ads, and Rebuild asking first (Betsy Brigner, 2026-12-31: an ad moved
// on the grid, Rebuild moved it on the page and took her editorial off).
// InDesign and the website are faked.

const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const Module = require('node:module');

const PLUGIN = path.join(__dirname, '..', 'plugin', 'wvnews-print');
const doc = {
  name: 'wv_JHD_010527_A5.indd',
  viewPreferences: { horizontalMeasurementUnits: 'INCHES', verticalMeasurementUnits: 'INCHES', rulerOrigin: 'PAGE' },
  colors: { item: () => 'Black' }, extractLabel: () => '',
};
let depth = 0;
const fake = {
  app: {
    documents: { length: 1, item: () => doc }, activeDocument: doc, scriptPreferences: {},
    doScript(fn) { depth++; try { fn(); } finally { depth--; } },
  },
  MeasurementUnits: { POINTS: 'POINTS' }, RulerOrigin: { SPREAD_ORIGIN: 'SPREAD' }, TextWrapModes: {},
  ScriptLanguage: {}, UndoModes: {}, UserInteractionLevels: {}, FitOptions: { CONTENT_TO_FRAME: 'fit' },
  EmptyFrameFittingOptions: {}, VerticalJustification: {}, Justification: {}, SaveOptions: {},
};
let content = {};
const realLoad = Module._load;
Module._load = function load(request, parent, ...rest) {
  if (request === 'indesign') return fake;
  if (request === 'uxp') {
    return { storage: { formats: {}, localFileSystem: { getTemporaryFolder: async () => ({
      createFile: async (name) => ({ nativePath: `/tmp/${name}`, write: async () => {} }) }) } } };
  }
  if (request === './api.js' && parent && parent.filename === path.join(PLUGIN, 'indesign.js')) {
    return {
      fetchAssetContent: async (_ed, _kind, id) => content[id] || null,
      fetchBinary: async (u) => { if (/broken/.test(u)) throw new Error('HTTP 500'); return new ArrayBuffer(8); },
    };
  }
  if (request === './auth.js') return { getAccessToken: async () => 'token' };
  return realLoad.call(this, request, parent, ...rest);
};
const indesign = require('../plugin/wvnews-print/indesign.js');
const { decide, stampGrid, gridOn } = require('../plugin/wvnews-print/ad-moves.js');
const { createPages } = require('../plugin/wvnews-print/features/pages.js');
const { fail } = require('../plugin/wvnews-print/ui/actions.js');
const fmt = require('../plugin/wvnews-print/ui/format.js');
const spreadPairs = require('../plugin/wvnews-print/spread-pairs.js');
const h = require('../plugin/wvnews-print/ui/html.js');
const { createCommon } = require('../plugin/wvnews-print/views/common.js');
const { createPagesView } = require('../plugin/wvnews-print/views/pages.js');

// A broadsheet page `x` points across its spread, with frames on it.
let nextId = 1;
function pageAt(x = 0) {
  const items = [];
  const frame = (label, at, extra = {}) => {
    const kept = {};
    const f = {
      id: nextId++, label, geometricBounds: [...at], pic: extra.pic || null, fits: 0, moves: 0,
      textWrapPreferences: {}, frameFittingOptions: {}, textFramePreferences: {},
      texts: { item: () => ({}) }, parentStory: extra.story,
      insertLabel(k, v) { kept[k] = v; }, extractLabel: (k) => kept[k] || '',
      move(_to, [dx, dy]) {
        assert.ok(depth, 'InDesign is changed only inside the undo step');
        if (extra.locked) throw new Error('The item is locked');
        f.moves++;
        const [t, l, b, r] = f.geometricBounds;
        f.geometricBounds = [t + dy, l + dx, b + dy, r + dx];
      },
      place(p) { f.pic = p; }, fit() { f.fits++; },
      get graphics() { return { length: f.pic ? 1 : 0, item: () => ({}) }; },
    };
    items.push(f);
    return f;
  };
  const add = (label) => ({ add: ({ geometricBounds }) => frame(label, geometricBounds) });
  const page = {
    name: 'A5', bounds: [0, x, 1540.8, x + 792],
    marginPreferences: { top: 18, left: 18, bottom: 18, right: 18 },
    rectangles: add(''), textFrames: add(''),
    get allPageItems() { return items; },
  };
  doc.pages = { length: 1, item: () => page };
  return { page, items, frame };
}
const slot = (id, over = {}) => ({ id: `order:${id}`, orderId: id, label: 'Acme', widthIn: 3.4167, startColumn: 1, topOffsetIn: 5, depthIn: 4, ...over });
const planOf = (slots, over = {}, rest = []) => [{ folio: 'A5', format: 'broadsheet', columnCount: 6, slots, unplaced: [], ...over }, ...rest];
const boundsFor = (page, s) => indesign.adSlotBounds(page, 'broadsheet', s, indesign.liveAreaOrigin(page, 'broadsheet'));
const update = (plan) => indesign.updateAdsOnPage({ editionId: 'JHD_010527', folio: 'A5', plan });
const near = (a, b) => a.forEach((n, i) => assert.ok(Math.abs(n - b[i]) < 0.01, `${a} is not ${b}`));

for (const x of [0, 792]) {
  test(`an ad moved on the grid moves on the page with its artwork, and the story stays (page at ${x})`, async () => {
    content = {};
    const { page, frame } = pageAt(x);
    const from = boundsFor(page, slot('1'));
    const ad = frame('order-1', from, { pic: 'art.pdf' });
    stampGrid(ad, page.bounds, from);
    const story = frame('', [100, x + 50, 300, x + 200], { story: { id: 9, overflows: false } });
    const before = [...story.geometricBounds];
    const to = slot('1', { topOffsetIn: 12, startColumn: 4 });
    const r = await update(planOf([to]));
    assert.deepEqual([r.moved, r.added, r.failed, r.waiting], [1, 0, 0, []]);
    near(ad.geometricBounds, boundsFor(page, to));
    assert.deepEqual([ad.pic, ad.fits], ['art.pdf', 0], 'the same picture, its crop kept');
    assert.deepEqual([story.geometricBounds, story.moves], [before, 0]);
    assert.deepEqual([doc.viewPreferences.rulerOrigin, doc.viewPreferences.verticalMeasurementUnits], ['PAGE', 'INCHES'], 'the rulers are put back');
    assert.equal((await update(planOf([to]))).moved, 0, 'a second click changes nothing');
  });
}

test('an ad built on the page is known by its place on the grid', async () => {
  const { page, items } = pageAt();
  await indesign.placeAdSlotsForPage(doc, page, planOf([slot('1')])[0], {}, []);
  const ad = items.find((f) => f.label === 'order-1');
  const b = boundsFor(page, slot('1'));
  near(gridOn(ad), [b[0] - page.bounds[0], b[1] - page.bounds[1], b[2] - page.bounds[0], b[3] - page.bounds[1]]);
});

test('moved by hand stays until the grid moves it; without the mark it goes to the grid', () => {
  const grid = [0, 0, 10, 10]; const hand = [50, 0, 60, 10]; const moved = [90, 0, 100, 10];
  assert.equal(decide(hand, grid, grid), 'hand');
  assert.equal(decide(hand, moved, grid), 'move');
  assert.equal(decide(hand, grid, null), 'move');
  assert.equal(decide([0.2, 0, 10.2, 10], grid, null), 'same');
});

test('a resized ad is fitted again, and a grey box takes its caption along', async () => {
  const { page, frame } = pageAt();
  const art = frame('order-1', boundsFor(page, slot('1')), { pic: 'art.pdf' });
  const grey = frame('order-2', boundsFor(page, slot('2', { startColumn: 4 })));
  const caption = frame('order-2-holding', grey.geometricBounds);
  const to2 = slot('2', { startColumn: 4, topOffsetIn: 14 });
  const r = await update(planOf([slot('1', { depthIn: 6 }), to2]));
  assert.equal(r.moved, 2);
  near(art.geometricBounds, boundsFor(page, slot('1', { depthIn: 6 })));
  assert.equal(art.fits, 1);
  near(caption.geometricBounds, boundsFor(page, to2));
  assert.equal(grey.fits, 0);
});

test('new ads are added, with artwork or as a grey box; one that will not download is said', async () => {
  content = { 1: { fileUrl: 'https://x.test/a.pdf', artVersion: '3' }, 3: { fileUrl: 'https://x.test/broken.pdf' } };
  const { items } = pageAt();
  const r = await update(planOf([slot('1'), slot('2', { startColumn: 4 }), slot('3', { topOffsetIn: 12 })]));
  assert.deepEqual([r.added, r.failed], [2, 1]);
  assert.deepEqual(items.map((f) => f.label), ['order-1', 'order-2', 'order-2-holding']);
  assert.match(items[0].pic, /order-1\.pdf$/);
  assert.deepEqual(r.placed, [{ assetId: '1', pieceKey: null, frameLabel: 'order-1', folio: 'A5' }]);
  assert.match(r.waiting.join(), /3 Acme: not added/);
});

test('nothing is ever deleted: ads gone from the grid, doubled or locked are named', async () => {
  content = {};
  const { page, frame, items } = pageAt();
  const at = boundsFor(page, slot('1'));
  frame('order-1', at); frame('order-7', at); frame('order-8', at); frame('order-8', at); frame('order-6', at);
  frame('order-9', at, { locked: true });
  const r = await update(planOf(
    [slot('8', { topOffsetIn: 9 }), slot('9', { topOffsetIn: 9 })],
    { unplaced: [{ kind: 'order', id: '6' }, { kind: 'story', id: 's' }] },
    [{ folio: 'A7', slots: [slot('1')] }],
  ));
  assert.equal(items.length, 6);
  const said = r.waiting.join('\n');
  assert.match(said, /1: is on A7 in the grid now\. Delete it from A5/);
  assert.match(said, /7: is not on the grid/);
  assert.match(said, /8 Acme: is on the page more than once/);
  assert.match(said, /9 Acme: could not be moved/);
  assert.doesNotMatch(said, /^6/m);
  assert.equal(r.moved, 0);
});

test('an ad landing on a picture, or cutting a story off, is said', async () => {
  const { page, frame } = pageAt();
  const story = { id: 9, overflows: false };
  frame('', [0, 0, 10, 10], { story });
  const ad = frame('order-1', boundsFor(page, slot('1')), { pic: 'a.pdf' });
  const to = slot('1', { topOffsetIn: 12 });
  frame('photo', boundsFor(page, to), { pic: 'p.jpg' });
  const move = ad.move;
  ad.move = (...a) => { move(...a); story.overflows = true; };
  const said = (await update(planOf([to]))).waiting.join('\n');
  assert.match(said, /over a picture/);
  assert.match(said, /A story no longer fits its box/);
});

test('no grid for the page: nothing is changed', async () => {
  pageAt();
  await assert.rejects(update([]), /no ad grid for A5/);
  await assert.rejects(update([{ folio: 'A5', columnCount: null, slots: [] }]), /no ad grid for A5/);
});

// ── The panel ─────────────────────────────────────────────────────────

const ED = 'JHD_010527';
const hand = { folio: 'A5', currentVersion: 3, versions: [{ version: 2, note: 'Built by plugin' }, { version: 3, note: '' }] };
const built = { folio: 'A5', currentVersion: 2, versions: [{ version: 2, note: 'Built by plugin' }] };

function panel(t, { file = hand, held = false, open = false, listFails = false, result = {} } = {}) {
  const calls = [];
  const store = {
    state: {
      edition: { id: ED, siteId: 'jackson-herald', editionDate: '2027-01-05', status: 'built', pages: [{ folio: 'A5' }] },
      checkouts: held ? { [`${ED}::A5`]: { editionId: ED, folio: 'A5', fileName: 'f', tempPath: '/f' } } : {},
      spreads: {}, pageFiles: {}, snippetsById: {}, rebuildAsk: null,
    },
    set(patch) { Object.assign(this.state, patch); },
  };
  const ctx = {
    store, run: (label, fn) => fn({ progress() {} }), fmt, persist: {}, fail, spreadPairs,
    heldDisk: { write() {} }, host: { hostname: () => 'mac' },
    editions: { refreshCurrent: async () => store.state.edition },
    api: {
      listEditionPages: async () => { if (listFails) throw new Error('down'); return [file]; },
      getEditionPlan: async () => ({ plan: { pages: [{ folio: 'A5' }] } }),
    },
    id: {
      openPageFor: () => (open ? {} : null), closeOpenPageDoc: () => ({ found: 0, closed: 0 }), openDocumentNames: () => [],
      findOpenDocByTempPath: () => null, readPageBytes: async () => new ArrayBuffer(5),
      buildEditionPages: async () => { calls.push('build'); return { results: [{ folio: 'A5', saved: true, version: 4 }] }; },
      updateAdsOnPage: async (a) => { calls.push(['ads', a.folio, a.plan.length]); return { moved: 0, added: 0, failed: 0, waiting: [], details: [], placed: [], ...result }; },
    },
  };
  const pages = createPages(ctx);
  t.after(() => pages.stopTimers());
  return { pages, store, calls };
}

test('Rebuild asks first when a page has work on it, is open, or cannot be told', async (t) => {
  for (const [opts, open] of [[{}, false], [{ file: built, held: true, open: true }, true], [{ file: built, open: true }, true],
    [{ file: built, listFails: true }, false], [{ file: { folio: 'A5', currentVersion: 3 } }, false]]) {
    const { pages, store, calls } = panel(t, opts);
    await pages.rebuild('A5');
    assert.deepEqual(store.state.rebuildAsk, { folio: 'A5', open });
    assert.deepEqual(calls, []);
    pages.cancelRebuild();
    assert.equal(store.state.rebuildAsk, null);
    assert.equal(pages.confirmRebuild(), undefined, 'nothing left to confirm');
  }
});

test('Rebuild goes ahead once confirmed, and at once on a page just as it was built', async (t) => {
  const a = panel(t);
  await a.pages.rebuild('A5');
  assert.equal((await a.pages.confirmRebuild()).text, 'Rebuilt A5 as v4.');
  assert.deepEqual([a.calls, a.store.state.rebuildAsk], [['build'], null]);
  const b = panel(t, { file: built });
  await b.pages.rebuild('A5');
  assert.deepEqual(b.calls, ['build']);
});

test('Update Ads needs the page open here, says what it did, and remembers new artwork for check-in', async (t) => {
  await assert.rejects(panel(t).pages.updateAds('A5'), /Open A5 first/);
  await assert.rejects(panel(t, { held: true }).pages.updateAds('A5'), /window is closed\. Reopen it/);
  const w = panel(t, { held: true, open: true, result: { moved: 2, added: 1, waiting: ['7: look'], placed: [{ assetId: '1', pieceKey: null, frameLabel: 'order-1' }] } });
  const r = await w.pages.updateAds('A5');
  assert.equal(r.kind, 'warning');
  assert.match(r.text, /^A5: 2 ads moved and 1 ad added\. .*Check in to save it\. 1 thing to check: see Details\.$/);
  assert.equal(w.store.state.checkouts[`${ED}::A5`].art[0].assetId, '1');
  const none = await panel(t, { held: true, open: true }).pages.updateAds('A5');
  assert.deepEqual([none.kind, none.text], ['info', 'A5: no ads needed to move.']);
});

test('the row asks, and offers Update Ads where it can be used', () => {
  const ui = createCommon(h);
  const view = createPagesView({ ...h, fmt, ui });
  const co = { editionId: ED, folio: 'A5', fileName: 'f' };
  const out = (state, mine) => h.render(view.render({
    edition: { id: ED, status: 'built', pages: [{ folio: 'A5' }] }, pageFiles: { A5: hand }, pageFilesLoaded: true,
    checkouts: mine ? { [`${ED}::A5`]: co } : {}, openDocs: mine ? ['f'] : [], now: Date.now(), snippets: [], snippetsById: {}, ...state,
  }, { heldFor: () => (mine ? [co] : []), spreadsFor: () => [], pairOf: () => null }));
  assert.match(out({ rebuildAsk: { folio: 'A5', open: false } }), /Rebuild A5 and lose the work on it\?[\s\S]*cancel, open A5 and click Update Ads/);
  const held = out({ rebuildAsk: { folio: 'A5', open: true } }, true);
  assert.match(held, /closes without saving/);
  assert.equal(held.match(/data-action="updateAds" data-arg="A5"/g).length, 2, 'under Checked out, and in the question');
  assert.doesNotMatch(out({}), /updateAds|confirmRebuild/);
});
