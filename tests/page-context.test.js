// Step 4 of DESIGN-spread-documents.md: acting on the right page of a spread.
//
// pageContext() finds the page being worked on (the selection's, else the
// page in view), its folio and its own file. The placement features search
// only that page and its pasteboard, so nothing reaches the facing page.
// In a spread or whole-edition document, Place Classifieds fills the selected
// frame's story, and refuses here what check-in would refuse later.
//
//   npm test

const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const Module = require('node:module');

// ── Fakes: InDesign, UXP, and the API indesign.js talks to ─────────────

const fake = {
  app: null,
  ScriptLanguage: { UXPSCRIPT: 'UXPSCRIPT' },
  UndoModes: { ENTIRE_SCRIPT: 'ENTIRE_SCRIPT', FAST_ENTIRE_SCRIPT: 'FAST_ENTIRE_SCRIPT' },
  Justification: { LEFT_JUSTIFIED: 'LEFT_JUSTIFIED' },
  UserInteractionLevels: {},
  EmptyFrameFittingOptions: { CONTENT_TO_FRAME: 'CONTENT_TO_FRAME' },
  FitOptions: { CONTENT_TO_FRAME: 'CONTENT_TO_FRAME' },
};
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
const { FOLIO_KEY, PB_KEY, SPREAD_KEY } = require('../plugin/wvnews-print/spread-files.js');
const { createMarketplace } = require('../plugin/wvnews-print/features/marketplace.js');
const { createBudget } = require('../plugin/wvnews-print/features/budget.js');
const adPiece = require('../plugin/wvnews-print/ad-piece.js');

const ED = 'EXT_121826';

// ── A spread document: A2|A3 on one spread, as assembleSpread leaves it ──

let nextId = 1;
function item(label, { page = null, x = 0, w = 50, tag = '', cls = 'Rectangle', graphic = false } = {}) {
  const tags = tag ? { [PB_KEY]: tag } : {};
  const it = {
    id: nextId++,
    label,
    parentPage: page,
    geometricBounds: [100, x, 200, x + w],
    tags,
    placed: [],
    graphics: { length: graphic ? 1 : 0 },
    frameFittingOptions: {},
    allPageItems: [],
    place(p) { it.placed.push(p); it.graphics.length = 1; },
    fit() {},
    remove() { it.removed = true; },
    insertLabel(k, v) { tags[k] = v; },
    extractLabel(k) { return tags[k] || ''; },
    toString() { return `[object ${cls}]`; },
  };
  return it;
}

function page(folio, name, left, offset, spread) {
  const tags = folio ? { [FOLIO_KEY]: folio } : {};
  return {
    id: 1000 + offset,
    name,
    documentOffset: offset,
    bounds: [0, left, 1000, left + 600],
    parent: spread,
    allPageItems: [],
    extractLabel: (k) => tags[k] || '',
  };
}

// `on` maps a folio to the labels on its page; `pasteboard` lists items off
// the pages with their x and tag.
function spreadDoc({ kind = 'pair', on = {}, pasteboard = [] } = {}) {
  const spread = { pages: [], pageItems: [], allPageItems: [] };
  const L = page('A2', '2', 0, 0, spread);
  const R = page('A3', '3', 600, 1, spread);
  spread.pages = [L, R];
  const byLabel = {};
  for (const [folio, labels] of Object.entries(on)) {
    const p = folio === 'A2' ? L : R;
    for (const label of labels) {
      const it = item(label, { page: p, x: p.bounds[1] + 50 });
      p.allPageItems.push(it);
      spread.pageItems.push(it);
      byLabel[label] = it;
    }
  }
  for (const pb of pasteboard) {
    const it = item(pb.label, { x: pb.x, tag: pb.tag });
    spread.pageItems.push(it);
    byLabel[pb.label] = it;
  }
  spread.allPageItems = [...spread.pageItems];
  const label = JSON.stringify({ editionId: ED, key: 'A2-A3', kind, folios: ['A2', 'A3'], facings: [['A2', 'A3']] });
  const doc = {
    name: `wv_${ED}_A2-A3.indd`,
    layoutWindows: windowOn(L),
    pages: { length: 2, item: (i) => [L, R][i] },
    swatches: { item: () => 'None' },
    extractLabel: (k) => (k === SPREAD_KEY ? label : ''),
  };
  open(doc);
  return { doc, L, R, items: byLabel };
}

// A page file as Build Pages leaves it: one page, its folio on the document.
function pageFile({ folio = 'A6', labels = [], pasteboard = [] } = {}) {
  const spread = { pageItems: [], allPageItems: [] };
  const P = page('', '6', 0, 0, spread);
  spread.pages = [P];
  const byLabel = {};
  for (const label of labels) {
    const it = item(label, { page: P, x: 50 });
    P.allPageItems.push(it);
    byLabel[label] = it;
  }
  for (const label of pasteboard) {
    const it = item(label, { x: 700 });
    spread.pageItems.push(it);
    byLabel[label] = it;
  }
  spread.allPageItems = [...P.allPageItems, ...spread.pageItems];
  const doc = {
    name: `wv_${ED}_${folio}.indd`,
    layoutWindows: windowOn(P),
    pages: { length: 1, item: () => P },
    swatches: { item: () => 'None' },
    extractLabel: (k) => (k === 'wvnews-folio' ? folio : ''),
  };
  open(doc);
  return { doc, P, items: byLabel };
}

// A document's layout windows as UXP gives them: a collection read with
// item(i), where windows[0] is undefined, not an array.
function windowOn(page) {
  return { length: 1, item: (i) => (i === 0 ? { activePage: page } : undefined) };
}

function open(...docs) {
  fake.app = {
    documents: { length: docs.length, item: (i) => docs[i] },
    activeDocument: docs[0],
    selection: [],
    scriptPreferences: {},
    doScript(fn) { return fn(); },
  };
}
const select = (...items) => { fake.app.selection = items; };

// ── pageContext ────────────────────────────────────────────────────────

test('In a spread, the page is the selection\'s, with its own folio and file', () => {
  const { items } = spreadDoc({ on: { A2: ['a'], A3: ['b'] } });
  select(items.b);
  const pc = id.pageContext();
  assert.equal(pc.folio, 'A3');
  assert.equal(pc.fileName, `wv_${ED}_A3.indd`, 'the page file it goes back to, not the spread');
  assert.equal(pc.run.key, 'A2-A3');
  assert.equal(id.activeDocFolio(), 'A3');
  assert.equal(id.activePageFileName(), `wv_${ED}_A3.indd`);
});

test('With nothing selected it is the page in view; a pasteboard selection does not count', () => {
  const { items } = spreadDoc({ on: { A3: ['b'] }, pasteboard: [{ label: 'loose', x: 1300 }] });
  assert.equal(id.pageContext().folio, 'A2', 'the window is on A2');
  select(items.loose);
  assert.equal(id.pageContext().folio, 'A2');
});

// YBB (2026-12-20): Place Classifieds started on page 1 with page 3 in view.
// The window was read as doc.layoutWindows[0], undefined in UXP, so the page
// in view was always the first.
test('With nothing selected and the window on the right-hand page, it is that page', () => {
  const { doc, R } = spreadDoc({ on: { A3: ['b'] } });
  doc.layoutWindows = windowOn(R);
  assert.equal(id.pageContext().folio, 'A3');
  assert.equal(id.pageContext().page, R);
  assert.equal(id.activePageLabel(), R.name);
});

test('A text selection counts by its frame', () => {
  const { items } = spreadDoc({ on: { A3: ['body'] } });
  select({ parentTextFrames: [items.body] });
  assert.equal(id.pageContext().folio, 'A3');
});

test('A page without its label is named by its place in the spread', () => {
  const { R, items } = spreadDoc({ on: { A3: ['b'] } });
  R.extractLabel = () => '';
  select(items.b);
  assert.equal(id.pageContext().folio, 'A3');
});

test('In a page file the folio is the document\'s label, else the page name, and the file is the document', () => {
  const { doc } = pageFile({ folio: 'A6' });
  assert.equal(id.pageContext().folio, 'A6');
  assert.equal(id.pageContext().fileName, `wv_${ED}_A6.indd`);
  assert.equal(id.pageContext().run, null);
  doc.extractLabel = () => '';
  assert.equal(id.activeDocFolio(), '6', 'not built by the plugin: InDesign\'s page name, as before');
});

// ── Publish Ads and Refresh Artwork: this page only ─────────────────────

test('Publish Ads in a spread takes this page\'s ads and the pasteboard beside it, never the facing page\'s', () => {
  const { items } = spreadDoc({
    on: { A2: ['order-101'], A3: ['order-102', 'order-103-holding'] },
    pasteboard: [
      { label: 'order-201', x: -300 },                 // left of A2: nearest A2
      { label: 'order-202', x: -300, tag: 'A3|0|0' },  // came from A3: tagged, so A3's wherever it sits
      { label: 'order-203', x: 1400 },                 // right of A3
    ],
  });
  assert.deepEqual(id.placedAdOrderIdsOnActivePage(), ['101', '201']);
  select(items['order-102']);
  assert.deepEqual(id.placedAdOrderIdsOnActivePage(), ['102', '202', '203']);
});

test('Publish Ads in a page file still takes the page and its whole pasteboard', () => {
  pageFile({ labels: ['order-301'], pasteboard: ['order-302'] });
  assert.deepEqual(id.placedAdOrderIdsOnActivePage(), ['301', '302']);
});

test('Refresh Artwork in a spread swaps only this page\'s wells, and names its folio and file', async () => {
  const { items } = spreadDoc({ on: { A2: ['order-401'], A3: ['order-402'] } });
  artwork = (ed, kind, assetId) => ({ id: assetId, fileUrl: `https://x/${assetId}.pdf`, artVersion: '1' });
  select(items['order-402']);
  const r = await id.refreshPlacedAdsOnActivePage(ED);
  assert.equal(r.checked, 1);
  assert.equal(items['order-401'].placed.length, 0, 'the facing page is not touched');
  assert.equal(items['order-402'].placed.length, 1);
  assert.equal(r.folio, 'A3');
  assert.equal(r.fileName, `wv_${ED}_A3.indd`);
});

test('A well listed on both the page and its spread is checked once', async () => {
  const { P, items } = pageFile({ labels: ['order-501'] });
  P.parent.allPageItems = [items['order-501']];   // InDesign lists page items on the spread too
  artwork = () => ({ id: '501', fileUrl: 'https://x/501.pdf', artVersion: '1' });
  const r = await id.refreshPlacedAdsOnActivePage(ED);
  assert.equal(r.checked, 1);
  assert.equal(items['order-501'].placed.length, 1);
});

// ── Paginate and the placement check ──────────────────────────────────

test('Paginate refuses a spread in front, before anything is placed', async () => {
  spreadDoc();
  await assert.rejects(
    id.autoPaginatePage('exponent-daily', 'A2', [{ id: 's1' }]),
    /Paginate is not available in a spread yet\. Check in A2–A3/,
  );
});

test('An open spread counts as its pages\' files for the placement check', async () => {
  const { items } = spreadDoc({ on: { A2: ['story'] } });
  items.story.tags['wvnews-asset-id'] = 'asset-9';
  const r = await id.verifyPlacedAssets();
  assert.ok(r.docNames.includes(`wv_${ED}_A2.indd`) && r.docNames.includes(`wv_${ED}_A3.indd`), r.docNames.join(', '));
  assert.deepEqual(r.assetIds, ['asset-9']);
});

// ── Liners into the selected story ────────────────────────────────────

// A story threaded through `frames`: [{ folio, label, columns }] on a spread
// document of `kind`.
function chainIn(kind, frames) {
  const sp = spreadDoc({ kind });
  const story = { textContainers: [] };
  for (const f of frames) {
    const it = item(f.label || '', { page: f.folio === 'A2' ? sp.L : sp.R, cls: 'TextFrame' });
    it.parentStory = story;
    it.textFramePreferences = { textColumnCount: f.columns || 1 };
    story.textContainers.push(it);
  }
  return { ...sp, story };
}

test('In a spread, Place Classifieds needs a text frame selected', async () => {
  spreadDoc();
  await assert.rejects(id.placeMarketplaceBlock('classifieds', [{ id: 'c1', text: 'x' }]), /Select the text frame the classifieds start in/);
  const { items } = spreadDoc({ on: { A2: ['photo'] } });
  select(items.photo);
  await assert.rejects(id.placeMarketplaceBlock('classifieds', [{ id: 'c1', text: 'x' }]), /Select the text frame/);
});

test('A frame labelled for something else is refused: the liners need a story of their own', async () => {
  const { story } = chainIn('edition', [{ folio: 'A2' }, { folio: 'A3', label: 'storyFrame' }]);
  select(story.textContainers[0]);
  await assert.rejects(id.placeMarketplaceBlock('classifieds', [{ id: 'c1', text: 'x' }]),
    /A frame of the selected story on A3 is labelled "storyFrame"/);
});

test('A whole edition\'s liner story may cross pages, but not with two frames on one page', async () => {
  const { story } = chainIn('edition', [{ folio: 'A2' }, { folio: 'A3' }, { folio: 'A3' }]);
  select(story.textContainers[1]);
  await assert.rejects(id.placeMarketplaceBlock('classifieds', [{ id: 'c1', text: 'x' }]),
    /two frames on A3\. For now the liners take one frame per page/);
});

test('In a facing pair the liner story stays on one page: check-in cannot cut it', async () => {
  const { story } = chainIn('pair', [{ folio: 'A2' }, { folio: 'A3' }]);
  select(story.textContainers[0]);
  await assert.rejects(id.placeMarketplaceBlock('classifieds', [{ id: 'c1', text: 'x' }]),
    /runs from A2 to A3\. In a spread a story cannot cross the gutter/);
});

test('A story running onto the pasteboard is refused', async () => {
  const { story } = chainIn('edition', [{ folio: 'A2' }]);
  story.textContainers[0].parentPage = null;
  select(story.textContainers[0]);
  await assert.rejects(id.placeMarketplaceBlock('classifieds', [{ id: 'c1', text: 'x' }]), /onto the pasteboard/);
});

// ── What the Marketplace says and records ─────────────────────────────

function marketplaceWith(block, folio = 'A6') {
  const calls = { printed: [] };
  const store = {
    state: {
      edition: { id: ED, siteId: 'your-bulletin-board', editionDate: '2026-12-17' },
      market: { classifieds: { items: [{ id: 'a1' }, { id: 'a2' }, { id: 'a3' }] }, legals: { items: [{ id: 'L1' }] }, obits: { items: [{ id: 'o1' }] } },
    },
    set(patch) { Object.assign(this.state, patch); },
  };
  const m = createMarketplace({
    store,
    run: (label, fn) => fn(),
    api: {
      recordLinersPrinted: async (siteId, body) => { calls.printed.push(body); return { recorded: body.ids.length }; },
      fetchSectionHeaders: async () => ({ headers: [] }),
    },
    id: { activeDocFolio: () => folio, placeMarketplaceBlock: async () => block },
    fmt: { plural: (n, w, many = `${w}s`) => `${n} ${n === 1 ? w : many}` },
    fail: (msg) => new Error(msg),
    adPiece,
  });
  return { m, calls };
}

test('Liners placed across a run say which pages, and are recorded as printed without one page', async () => {
  const { m, calls } = marketplaceWith({ placed: 3, chain: true, folios: ['A2', 'A3', 'A4'], leftOver: 0 });
  const r = await m.placeLiners('classifieds');
  assert.equal(r, 'Placed 3 classifieds into the selected story, A2 to A4.');
  assert.equal(calls.printed[0].pageAssignment, '');
});

test('Liners placed in the classified boxes say so, and how many boxes the plugin drew', async () => {
  const drew = await marketplaceWith({ placed: 249, chain: true, folios: ['A2', 'A3', 'A4', 'A5', 'A6'], leftOver: 0, boxes: { drawn: 2 } }).m.placeLiners('classifieds');
  assert.equal(drew, 'Placed 249 classifieds in the classified boxes, A2 to A6, 2 new boxes below the folio.');
  const none = await marketplaceWith({ placed: 249, chain: true, folios: ['A2', 'A5'], leftOver: 0, boxes: { drawn: 0 } }).m.placeLiners('classifieds');
  assert.equal(none, 'Placed 249 classifieds in the classified boxes, A2 to A5.');
});

test('Liners placed in one page\'s frame are recorded under that page', async () => {
  const { m, calls } = marketplaceWith({ placed: 3, chain: true, folios: ['A5'], leftOver: 0 }, 'A2');
  const r = await m.placeLiners('classifieds');
  assert.equal(r, 'Placed 3 classifieds into the selected story on A5.');
  assert.equal(calls.printed[0].pageAssignment, 'A5');
});

test('Liners that run over are a warning, because check-in refuses them', async () => {
  const { m } = marketplaceWith({ placed: 3, chain: true, folios: ['A2', 'A3'], leftOver: 12 });
  const r = await m.placeLiners('classifieds');
  assert.equal(r.kind, 'warning');
  assert.match(r.text, /12 listings did not fit\. Add frames to the chain: check-in refuses liners that run over\./);
});

test('Liners placed on a single page name the page and the new block, not a selected frame', async () => {
  const two = await marketplaceWith({ placed: 6, frame: '', folio: 'A10', overset: false, columns: 2 }).m.placeLiners('classifieds');
  assert.equal(two, 'Placed 6 classifieds on A10, in a new block threaded across 2 columns.');
  const one = await marketplaceWith({ placed: 16, frame: '', folio: 'A10', overset: false, columns: 1 }).m.placeLiners('obits');
  assert.equal(one, 'Placed 16 obituaries on A10, in a new one-column block.');
  // No folio from the placement: the front document's.
  const legals = await marketplaceWith({ placed: 1, frame: '', folio: '', overset: false }, 'B3').m.placeLiners('legals');
  assert.equal(legals, 'Placed 1 legal notices on B3.');
});

test('A block stopped at the gutter says so', async () => {
  const { m } = marketplaceWith({ placed: 1, frame: '', folio: 'A2', overset: true });
  const r = await m.placeLiners('legals');
  assert.equal(r.kind, 'warning');
  assert.match(r.text, /ran out of room on A2 without crossing to the facing page/);
});

// ── Budget records: the page's folio and file ──────────────────────────

test('A story block placed in a spread is recorded under the page\'s folio and file', async () => {
  const recorded = [];
  const store = {
    state: { edition: { id: ED, siteId: 'exponent-telegram', editionDate: '2026-12-18' },
      budget: { assets: [{ id: 's1', headline: 'Council', pageAssignment: 'A9' }], templates: [] },
      storyId: 's1', blockId: '4col_story' },
    set(patch) { Object.assign(this.state, patch); },
  };
  const budget = createBudget({
    store,
    run: (label, fn) => fn({ progress() {} }),
    api: { recordPlacement: async (p) => { recorded.push(p); }, fetchBudget: async () => ({ assets: store.state.budget.assets }) },
    id: {
      placeAndBindStoryBlock: async () => ({ framesBound: ['headline'] }),
      activeDocFolio: () => 'A3',
      activePageFileName: () => `wv_${ED}_A3.indd`,
      activePageLabel: () => '3',
      activeDocument: () => ({ name: `wv_${ED}_A2-A3.indd` }),
    },
    fmt: { plural: (n, w) => `${n} ${w}${n === 1 ? '' : 's'}`, normalizeFolio: (f) => f },
    persist: {},
    fail: (msg) => new Error(msg),
  });
  await budget.placeBlock().catch(() => {});
  assert.equal(recorded[0].pageAssignment, 'A3');
  assert.equal(recorded[0].documentName, `wv_${ED}_A3.indd`);
});
