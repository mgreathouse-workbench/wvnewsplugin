// The go-live "should do" list (Michael 2026-12-17):
//
//   - artwork approved mid-run is swapped in by Refresh Artwork, and the System
//     is told, which clears its "On the page with older artwork" flag;
//   - the colour check reads the page plan, not a broadsheet guess;
//   - classified listings placed on a page are recorded as printed;
//   - the publication picker hides retired specials and groups the rest;
//   - the master a page gets is the most specific match, not the first letter.
//
//   npm test

const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const Module = require('node:module');

// ── Fakes: InDesign, UXP, and the API indesign.js talks to ─────────────

const fake = {
  app: null,
  EmptyFrameFittingOptions: { CONTENT_TO_FRAME: 'CONTENT_TO_FRAME' },
  FitOptions: { CONTENT_TO_FRAME: 'CONTENT_TO_FRAME' },
  ScriptLanguage: {}, UndoModes: {}, UserInteractionLevels: {},
};
const written = [];
const fakeUxp = {
  storage: {
    formats: { binary: 'binary', utf8: 'utf8' },
    localFileSystem: {
      getTemporaryFolder: async () => ({
        createFile: async (name) => {
          written.push(name);
          return { nativePath: `/tmp/wvnews/${name}`, write: async () => {} };
        },
      }),
    },
  },
};
let artwork = () => null;
const fakeApi = {
  fetchAssetContent: async (...args) => artwork(...args),
  fetchBinary: async () => new ArrayBuffer(4),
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
const adPiece = require('../plugin/wvnews-print/ad-piece.js');
const h = require('../plugin/wvnews-print/ui/html.js');
const { chooseMaster, OPENER_MASTER_NAME, INSIDE_MASTER_NAME } = require('../plugin/wvnews-print/master-pick.js');
const { createCommon } = require('../plugin/wvnews-print/views/common.js');
const { publicationOptions } = require('../plugin/wvnews-print/views/setup.js');
const { createMarketplace, planPageFor } = require('../plugin/wvnews-print/features/marketplace.js');
const { createPages } = require('../plugin/wvnews-print/features/pages.js');

const ED = 'EXT_121826';

// A built page whose active page holds frames with these Script Labels.
// `art` maps a label to the version stamped on it; `withGraphic` to frames
// already holding a graphic.
function pageWith(labels, { withGraphic = [], art = {}, folio = 'A6' } = {}) {
  const items = labels.map((label) => {
    const tags = { ...(art[label] ? { 'wvnews-art-version': art[label] } : {}) };
    const it = {
      label,
      removed: false,
      placed: [],
      tags,
      graphics: { length: withGraphic.includes(label) ? 1 : 0 },
      frameFittingOptions: {},
      place(p) { it.placed.push(p); it.graphics.length = 1; },
      fit() {},
      remove() { it.removed = true; },
      insertLabel(k, v) { tags[k] = v; },
      extractLabel(k) { return tags[k] || ''; },
    };
    return it;
  });
  const page = { name: '6', allPageItems: items, parent: { allPageItems: [] } };
  const doc = {
    name: 'wv_EXT_121826_A6.indd',
    layoutWindows: { length: 1, item: () => ({ activePage: page }) },
    pages: { item: () => page },
    swatches: { item: () => 'None' },
    extractLabel: (k) => (k === 'wvnews-folio' ? folio : ''),
  };
  fake.app = { documents: { length: 1, item: () => doc }, activeDocument: doc, scriptPreferences: {}, doScript: (fn) => fn() };
  return Object.fromEntries(items.map((it) => [it.label, it]));
}

const fileFor = (assetId, v) => `https://storage.googleapis.com/ads/${assetId}-v${v}.pdf`;

// ── Mid-run artwork ───────────────────────────────────────────────────

test('Refresh swaps in newer artwork over a stamped frame, and stamps the new version', async () => {
  written.length = 0;
  const frames = pageWith(['order-9300', 'order-9400'], {
    withGraphic: ['order-9300', 'order-9400'], art: { 'order-9300': '1', 'order-9400': '2' },
  });
  artwork = (ed, kind, assetId) => ({ id: assetId, fileUrl: fileFor(assetId, 2), artVersion: '2', placedVersion: '1' });

  const r = await id.refreshPlacedAdsOnActivePage(ED);

  assert.deepEqual({ replaced: r.replaced, unchanged: r.unchanged, failed: r.failed }, { replaced: 1, unchanged: 1, failed: 0 });
  assert.equal(frames['order-9300'].placed.length, 1, 'v1 on the page, v2 approved: swapped');
  assert.equal(frames['order-9300'].tags['wvnews-art-version'], '2');
  assert.equal(frames['order-9400'].placed.length, 0, 'already v2: left alone, crop and all');
  assert.deepEqual(r.swapped, [{ assetId: '9300', pieceKey: null, frameLabel: 'order-9300' }]);
  assert.ok(r.details.some((d) => d.includes('newer artwork placed (v1 → v2)')), r.details.join('\n'));
  assert.ok(written.includes('order-9300-refresh-v2.pdf'), written.join(', '));
});

test('A frame placed before stamping goes by what the System recorded on the page', async () => {
  const frames = pageWith(['order-9300', 'order-9500'], { withGraphic: ['order-9300', 'order-9500'] });
  artwork = (ed, kind, assetId) => (assetId === '9300'
    ? { id: assetId, fileUrl: fileFor(assetId, 3), artVersion: '3', placedVersion: '2' }
    // Nothing recorded and nothing stamped: no way to tell, so it stays.
    : { id: assetId, fileUrl: fileFor(assetId, 3), artVersion: '3', placedVersion: null });

  const r = await id.refreshPlacedAdsOnActivePage(ED);

  assert.equal(frames['order-9300'].placed.length, 1);
  assert.equal(frames['order-9500'].placed.length, 0);
  assert.deepEqual(r.swapped.map((s) => s.assetId), ['9300']);
});

test('An older System (no artVersion) leaves placed art alone, as before', async () => {
  const frames = pageWith(['order-9300'], { withGraphic: ['order-9300'], art: { 'order-9300': '1' } });
  artwork = () => ({ id: '9300', fileUrl: fileFor('9300', 2) });
  const r = await id.refreshPlacedAdsOnActivePage(ED);
  assert.equal(frames['order-9300'].placed.length, 0);
  assert.equal(r.replaced, 0);
});

test('A piece swapped in is reported with its piece; a filler is never reported', async () => {
  pageWith(['order-8123#p2', 'order-8123#p2-holding', 'filler-abc']);
  artwork = (ed, kind, assetId, pieceKey) => ({ id: assetId, fileUrl: fileFor(`${assetId}-${pieceKey || 'f'}`, 1), artVersion: kind === 'order' ? '1' : null });
  const r = await id.refreshPlacedAdsOnActivePage(ED);
  assert.equal(r.replaced, 2);
  assert.deepEqual(r.swapped, [{ assetId: '8123', pieceKey: 'p2', frameLabel: 'order-8123#p2' }]);
});

function pagesWith({ swapped, recordFails = false }) {
  const recorded = [];
  const store = {
    state: { edition: { id: ED, siteId: 'exponent-telegram', editionDate: '2026-12-18' }, checkouts: {}, pageFiles: {} },
    set(patch) { Object.assign(this.state, patch); },
  };
  const pages = createPages({
    store,
    run: (label, fn) => fn({ progress() {} }),
    api: { recordPlacement: async (p) => { if (recordFails) throw new Error('HTTP 500'); recorded.push(p); } },
    id: {
      refreshPlacedAdsOnActivePage: async () => ({ checked: 3, replaced: swapped.length, unchanged: 0, failed: 0, details: [], swapped }),
      activeDocFolio: () => 'A6',
      activeDocument: () => ({ name: 'wv_EXT_121826_A6.indd' }),
    },
    fmt: { plural: (n, w) => `${n} ${w}${n === 1 ? '' : 's'}` },
    persist: {},
    fail: (msg) => new Error(msg),
    host: {},
  });
  return { pages, recorded };
}

test('Refresh tells the System once per order, under the page folio, so the old-artwork flag clears', async () => {
  const { pages, recorded } = pagesWith({ swapped: [
    { assetId: '8123', pieceKey: 'p1', frameLabel: 'order-8123#p1' },
    { assetId: '8123', pieceKey: 'p2', frameLabel: 'order-8123#p2' },
    { assetId: '9300', pieceKey: null, frameLabel: 'order-9300' },
  ] });
  const r = await pages.refreshPlacedAds();
  assert.deepEqual(recorded.map((p) => [p.assetId, p.pageAssignment, p.editionDate, p.status]), [
    ['8123', 'A6', '2026-12-18', 'placed'],
    ['9300', 'A6', '2026-12-18', 'placed'],
  ]);
  assert.equal(recorded[0].pieceKey, 'p1');
  assert.equal(r.kind, 'success');
});

test('Refresh says so when the System could not be told, and keeps the page', async () => {
  const { pages } = pagesWith({ swapped: [{ assetId: '9300', pieceKey: null, frameLabel: 'order-9300' }], recordFails: true });
  const r = await pages.refreshPlacedAds();
  assert.equal(r.kind, 'warning');
  assert.match(r.details, /order-9300: placed, but the System was not told \(HTTP 500\)/);
});

// ── Colour check and liners from the Marketplace ──────────────────────

const PLAN = {
  plan: {
    pages: [
      { folio: 'A1', color: { color: true, reason: 'FC' } },
      { folio: 'A2', color: { color: false, reason: 'BW' } },
      { folio: 'B2', color: { color: true, reason: 'FC' } },
      { folio: 'A6', color: { color: false, reason: 'BW' } },
    ],
  },
};

function marketplaceWith({ ads = [], classifieds = [], plan = PLAN, folio = 'A2', printed = null } = {}) {
  const calls = { placed: [], recorded: [], plans: 0, printed: [], blocks: [] };
  const store = {
    state: {
      edition: { id: ED, siteId: 'exponent-telegram', editionDate: '2026-12-18', pageFormat: 'tab-5' },
      market: { ads: { items: ads }, classifieds: { items: classifieds }, legals: { items: [{ id: 'L1' }] } },
      placedAds: {},
    },
    set(patch) { Object.assign(this.state, patch); },
  };
  const m = createMarketplace({
    store,
    run: (label, fn) => fn(),
    api: {
      recordPlacement: async (p) => { calls.recorded.push(p); },
      getEditionPlan: async () => { calls.plans++; if (plan instanceof Error) throw plan; return plan; },
      recordLinersPrinted: async (siteId, body) => {
        calls.printed.push({ siteId, ...body });
        if (printed instanceof Error) throw printed;
        return printed || { recorded: body.ids.length };
      },
      fetchSectionHeaders: async () => ({ headers: [] }),
    },
    id: {
      activePageLabel: () => '2',
      activeDocFolio: () => folio,
      placeAdSized: async (ad) => { calls.placed.push(ad); return { page: folio, frameLabel: adPiece.adFrameLabel(ad) }; },
      placeMarketplaceBlock: async (kind, items) => { calls.blocks.push(kind); return { placed: items.length, frame: 'Classifieds' }; },
    },
    fmt: { plural: (n, w) => `${n} ${w}${n === 1 ? '' : 's'}` },
    fail: (msg) => new Error(msg),
    adPiece,
  });
  return { m, calls };
}

const colourAd = { id: 'C1', kind: 'order', advertiser: 'ZZTEST Hardware', colorRequired: true, widthIn: 5, heightIn: 4, fileUrl: 'https://x/c1.pdf', artVersion: '1' };

test('planPageFor matches a folio however it is written, and a bare number only when it is unique', () => {
  const pages = PLAN.plan.pages;
  assert.equal(planPageFor(pages, 'a-02').folio, 'A2');
  assert.equal(planPageFor(pages, 'A 6').folio, 'A6');
  assert.equal(planPageFor(pages, '1').folio, 'A1', 'only A1 is page 1');
  assert.equal(planPageFor(pages, '2'), null, 'A2 or B2: not a guess');
  assert.equal(planPageFor(pages, 'C9'), null);
  assert.equal(planPageFor(pages, ''), null);
});

test('A colour ad on a page the plan says is black and white is refused, by the plan', async () => {
  const { m, calls } = marketplaceWith({ ads: [colourAd], folio: 'A2' });
  await assert.rejects(m.placeAd('C1'), /needs colour, but A2 prints black and white/);
  assert.equal(calls.placed.length, 0);
  assert.equal(calls.plans, 1);
});

test('A colour ad on a colour page is placed, stamped with its artwork version', async () => {
  const { m, calls } = marketplaceWith({ ads: [colourAd], folio: 'B2' });
  const r = await m.placeAd('C1');
  assert.equal(r.kind, 'success');
  assert.equal(calls.placed[0].artVersion, '1');
  assert.equal(calls.recorded[0].pageAssignment, 'B2');
});

test('A page the plan does not have is unknown: placed with a warning that says why', async () => {
  const { m } = marketplaceWith({ ads: [colourAd], folio: 'D4' });
  const r = await m.placeAd('C1');
  assert.equal(r.kind, 'warning');
  assert.match(r.text, /Could not confirm this is a colour page \(D4 is not in the page plan\)\./);
});

test('A black-and-white ad never waits on the plan', async () => {
  const { m, calls } = marketplaceWith({ ads: [{ ...colourAd, colorRequired: false }], folio: 'A2' });
  await m.placeAd('C1');
  assert.equal(calls.plans, 0);
  assert.equal(calls.placed.length, 1);
});

test('Placing classifieds records each listing as printed for the run and the page', async () => {
  const { m, calls } = marketplaceWith({ classifieds: [{ id: 'a1__theet' }, { id: 'a2__theet' }, { id: 'a1__theet' }], folio: 'B4' });
  const r = await m.placeLiners('classifieds');
  assert.equal(r, 'Placed 3 classifieds on B4.');
  assert.deepEqual(calls.printed, [{
    siteId: 'exponent-telegram', ids: ['a1__theet', 'a2__theet'], date: '2026-12-18', pageAssignment: 'B4',
  }]);
});

test('A listing the System could not record is a warning, never a failed placement', async () => {
  const some = marketplaceWith({ classifieds: [{ id: 'a1' }, { id: 'a2' }], printed: { recorded: 1 } });
  const r1 = await some.m.placeLiners('classifieds');
  assert.equal(r1.kind, 'warning');
  assert.match(r1.text, /1 of 2 listings could not be recorded as printed\./);

  const down = marketplaceWith({ classifieds: [{ id: 'a1' }], printed: new Error('HTTP 405') });
  const r2 = await down.m.placeLiners('classifieds');
  assert.match(r2.text, /not recorded as printed \(HTTP 405\)/);
  assert.deepEqual(down.calls.blocks, ['classifieds'], 'the block was placed');
});

test('Legals are not recorded as classifieds', async () => {
  const { m, calls } = marketplaceWith({});
  await m.placeLiners('legals');
  assert.equal(calls.printed.length, 0);
});

// ── The publication picker ────────────────────────────────────────────

const SITES = [
  { id: 'exponent-telegram', name: 'The Exponent Telegram', code: 'EXT' },
  { id: 'your-bulletin-board', name: 'Your Bulletin Board', code: 'YBB' },
  { id: 'weston-fact-book', name: 'Weston Fact Book', code: 'WFB', special: true },
  { id: 'jacksons-mill-jubilee-old', name: 'Jacksons Mill Jubilee (old)', code: 'JMJ', special: true, retired: true },
  { id: 'bridal-tab', name: 'Bridal Tab', code: 'BRT', special: true },
];

test('The picker lists the papers, then the special publications A–Z, without the retired', () => {
  const opts = publicationOptions(SITES, 'exponent-telegram', (x) => x.name);
  assert.deepEqual(opts, [
    { value: 'exponent-telegram', label: 'The Exponent Telegram' },
    { value: 'your-bulletin-board', label: 'Your Bulletin Board' },
    { divider: true },
    { heading: 'Special publications (2)' },
    { value: 'bridal-tab', label: 'Bridal Tab' },
    { value: 'weston-fact-book', label: 'Weston Fact Book' },
  ]);
});

test('A retired special stays in the list while it is the one chosen', () => {
  const opts = publicationOptions(SITES, 'jacksons-mill-jubilee-old', (x) => x.name);
  assert.ok(opts.some((o) => o.value === 'jacksons-mill-jubilee-old'));
  assert.ok(opts.some((o) => o.heading === 'Special publications (3)'));
});

test('The picker draws the divider and an unpickable heading', () => {
  const ui = createCommon(h);
  const out = h.render(ui.picker({ id: 'p', change: 'setPublication', value: 'bridal-tab',
    options: publicationOptions(SITES, 'bridal-tab', (x) => x.name) }));
  assert.ok(out.includes('<sp-menu-divider></sp-menu-divider>'));
  assert.ok(out.includes('<sp-menu-item class="menu-heading" disabled>Special publications (2)</sp-menu-item>'));
  assert.ok(out.includes('<sp-menu-item value="bridal-tab" selected>Bridal Tab</sp-menu-item>'));
  assert.ok(!out.includes('Jacksons Mill'));
});

// ── Master pages ──────────────────────────────────────────────────────

const M = (name) => ({ name, baseName: name.replace(/^[A-Z]-/, ''), prefix: (name.match(/^([A-Z])-/) || [])[1] || '' });

test('The exact master wins over a letter that comes first', () => {
  const masters = [M('A-Parent'), M('B-Inside Pages'), M('C-Front Page'), M('A-Front Page')];
  assert.deepEqual(chooseMaster(masters, OPENER_MASTER_NAME), { index: 3, how: 'exact', guess: false });
  assert.deepEqual(chooseMaster(masters, INSIDE_MASTER_NAME), { index: 1, how: 'exact', guess: false });
});

test('The same name under another letter beats a bare letter', () => {
  const masters = [M('A-Parent'), M('C-Front Page'), M('D-Inside Pages')];
  assert.equal(chooseMaster(masters, OPENER_MASTER_NAME).index, 1);
  assert.equal(chooseMaster(masters, INSIDE_MASTER_NAME).index, 2);
});

test('A master that says what it is beats a bare letter', () => {
  const masters = [M('A-YBB Inside'), M('B-YBB Cover')];
  assert.deepEqual(chooseMaster(masters, OPENER_MASTER_NAME), { index: 1, how: 'words', guess: false });
  assert.deepEqual(chooseMaster(masters, INSIDE_MASTER_NAME), { index: 0, how: 'words', guess: false });
});

test('The letter alone is a guess, and says so; nothing at all is null', () => {
  const masters = [M('A-Parent'), M('B-Factbook')];
  assert.deepEqual(chooseMaster(masters, OPENER_MASTER_NAME), { index: 0, how: 'letter', guess: true });
  assert.deepEqual(chooseMaster(masters, INSIDE_MASTER_NAME), { index: 1, how: 'letter', guess: true });
  assert.equal(chooseMaster([M('X-Odd')], INSIDE_MASTER_NAME), null);
  assert.equal(chooseMaster([], OPENER_MASTER_NAME), null);
});

test('A master read with only its full name still matches', () => {
  assert.equal(chooseMaster([{ name: 'B-Inside Pages' }], INSIDE_MASTER_NAME).how, 'exact');
  assert.equal(chooseMaster([{ name: 'Q-Front Page' }], OPENER_MASTER_NAME).how, 'name');
});
