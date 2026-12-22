// Changing a page's snippet after it is built (Michael, 2026-12-21: "For
// something like the YBB, you have no idea which page Wheels will start on
// because of the difference in liners ... once someone starts building, pages
// may need to be changed"). Page layout on the website keeps assigning
// snippets; a page's row in the panel can now change it too.
//
//   - Every piece a snippet placement puts down is marked as the snippet's.
//   - Changing it on an open page takes the old pieces off, except a box
//     holding a story, photo or ad ("Take it off, keep filled boxes"), and
//     puts the new snippet where it was drawn, on that page, even a page of
//     a spread or of YBB opened whole.
//   - The page plan on the website is saved with every page in it: a page
//     left out of a snippet-only save loses its snippet there.
//
// InDesign and the website are faked.
//
//   npm test

const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const Module = require('node:module');

const fake = {
  app: { documentPreferences: {}, documents: [] },
  MeasurementUnits: { INCHES: 'INCHES' },
  RulerOrigin: { SPREAD_ORIGIN: 'SPREAD', PAGE_ORIGIN: 'PAGE' },
};
const downloads = [];
const PLUGIN = path.join(__dirname, '..', 'plugin', 'wvnews-print');
const realLoad = Module._load;
Module._load = function load(request, parent, ...rest) {
  if (request === 'indesign') return fake;
  if (request === 'uxp') {
    return {
      storage: {
        formats: { binary: 'binary' },
        localFileSystem: {
          getTemporaryFolder: async () => ({
            createFile: async (name) => ({ nativePath: `/tmp/${name}`, write: async () => {} }),
          }),
        },
      },
    };
  }
  if (request === './api.js' && parent && parent.filename === path.join(PLUGIN, 'indesign.js')) {
    return { downloadSnippetBinary: async (s) => { downloads.push(s.id); return new ArrayBuffer(8); } };
  }
  if (request === './auth.js') return { getAccessToken: async () => 'token' };
  return realLoad.call(this, request, parent, ...rest);
};

const indesign = require('../plugin/wvnews-print/indesign.js');
const {
  placeSnippetIntoActiveDoc, changeSnippetOnPage, splitSnippetPieces, holdsPlacedContent, SNIPPET_KEY,
} = indesign;
const { createPages, planPagesWith, snippetChangeLines } = require('../plugin/wvnews-print/features/pages.js');
const { fail } = require('../plugin/wvnews-print/ui/actions.js');
const fmt = require('../plugin/wvnews-print/ui/format.js');
const spreadPairs = require('../plugin/wvnews-print/spread-pairs.js');
const h = require('../plugin/wvnews-print/ui/html.js');
const { createCommon } = require('../plugin/wvnews-print/views/common.js');
const { createPagesView } = require('../plugin/wvnews-print/views/pages.js');

const near = (a, b) => a.forEach((n, i) => assert.ok(Math.abs(n - b[i]) < 1e-9, `${a} is not ${b}`));

// ── A fake InDesign document ──────────────────────────────────────────
//
// Pages of W x H tile their spreads left to right in spread coordinates, as
// InDesign's spread ruler origin has them. `pageItems` of a page are the
// top-level items whose left edge is on it; labels are a map per item.

const W = 10.3;
const H = 11;
let nextId = 1;

function item(cls, at, extra = {}) {
  const labels = new Map();
  const it = {
    id: nextId++, cls, geometricBounds: [...at], removed: false, moves: [],
    label: extra.label || '',
    parentStory: extra.text != null ? { characters: { length: extra.text.length } } : undefined,
    allGraphics: extra.graphic ? [{}] : [],
    pageItems: extra.kids || [],
    insertLabel(k, v) { labels.set(k, v); },
    extractLabel(k) { return labels.get(k) || ''; },
    remove() { this.removed = true; },
    toString() { return `[object ${cls}]`; },
  };
  if (extra.boxLabel) labels.set('Label', extra.boxLabel);
  if (extra.mark) labels.set(SNIPPET_KEY, extra.mark);
  return it;
}

// A document of `spreads`, each a list of page names: [['1'], ['2', '3']].
function documentOf(spreads, { name = 'doc.indd' } = {}) {
  const all = [];
  const pages = [];
  const spreadObjs = spreads.map((names, si) => {
    const sp = { id: `spread${si}`, items: [] };
    sp.pages = names.map((n, pi) => {
      const pg = {
        id: `page${n}`, name: n, parent: sp, documentOffset: pages.length,
        bounds: [0, pi * W, H, (pi + 1) * W],
        marginPreferences: { top: 0.25, left: 0.25 },
        extractLabel: () => '',
        toString: () => '[object Page]',
      };
      Object.defineProperty(pg, 'pageItems', { configurable: true, get: () => sp.items.filter((it) => !it.removed && pageUnder(sp, it) === pg) });
      Object.defineProperty(pg, 'allPageItems', { get: () => pg.pageItems });
      pages.push(pg);
      return pg;
    });
    const list = sp.pages;
    sp.pages = { item: (i) => list[i], length: list.length };
    sp.list = list;
    Object.defineProperty(sp, 'allPageItems', { get: () => sp.items.filter((it) => !it.removed) });
    return sp;
  });
  const doc = {
    name,
    pages: { item: (i) => pages[i], length: pages.length },
    viewPreferences: { rulerOrigin: 'PAGE' },
    textFrames: [],
    extractLabel: () => '',
  };
  Object.defineProperty(doc, 'allPageItems', { get: () => spreadObjs.flatMap((sp) => sp.allPageItems) });
  const put = (sp, it) => {
    it.parent = sp;
    Object.defineProperty(it, 'parentPage', { configurable: true, get: () => pageUnder(sp, it) });
    it.move = (to, by) => {
      it.moves.push(by || 'page');
      if (by) {
        const [dx, dy] = by;
        it.geometricBounds = [it.geometricBounds[0] + dy, it.geometricBounds[1] + dx, it.geometricBounds[2] + dy, it.geometricBounds[3] + dx];
        return;
      }
      // To a page of another spread: InDesign keeps the spread coordinates.
      const target = to.parent;
      it.parent.items = it.parent.items.filter((x) => x !== it);
      target.items.push(it);
      put(target, it);
    };
    if (!sp.items.includes(it)) sp.items.push(it);
  };
  return { doc, pages, spreads: spreadObjs, put, all };
}

function pageUnder(sp, it) {
  const x = it.geometricBounds[1];
  return sp.list.find((pg) => x >= pg.bounds[1] - 1e-9 && x < pg.bounds[3]) || null;
}

// What InDesign does with page.place in original-location mode: the snippet
// lands at its drawn spread coordinates on the spread `lands` names, whatever
// page was asked for. `drawn` is [top, left, bottom, right] on a right-hand
// page; on a two-page spread its right-hand page starts at x = W.
function placesOnto(world, drawn, { lands = null, offsetX = W } = {}) {
  const placed = [];
  for (const pg of world.pages) {
    pg.place = () => {
      const sp = lands || pg.parent;
      const dx = sp.list.length > 1 ? offsetX : 0;
      for (const at of drawn) {
        const it = item('Rectangle', [at[0], at[1] + dx, at[2], at[3] + dx], { graphic: true });
        world.put(sp, it);
        placed.push(it);
      }
    };
  }
  return placed;
}

test('the build marks every piece of the snippet it places as that snippet', async () => {
  const w = documentOf([['1']]);
  const placed = placesOnto(w, [[0.5, 0.25, 2.5, 10.05], [3, 0.25, 4, 5]]);
  assert.equal(await placeSnippetIntoActiveDoc(w.doc, '/x.idms', { id: 'snip-wheels', name: 'YBB wheels banner' }), true);
  assert.equal(placed.length, 2);
  for (const it of placed) assert.equal(it.extractLabel(SNIPPET_KEY), 'snip-wheels');
});

test('on a left-hand page of a spread the snippet is moved over from the right-hand page it landed on', async () => {
  const w = documentOf([['1'], ['2', '3'], ['4', '5']]);
  const placed = placesOnto(w, [[0.5, 0.25, 2.5, 10.05]]);
  const four = w.pages[3];
  assert.equal(await placeSnippetIntoActiveDoc(w.doc, '/x.idms', { id: 's' }, four), true);
  near(placed[0].geometricBounds, [0.5, 0.25, 2.5, 10.05]);
  assert.equal(placed[0].parentPage, four);
  assert.equal(w.doc.viewPreferences.rulerOrigin, 'PAGE', 'the ruler origin is put back');
});

test('on the right-hand page it landed on, the snippet is not moved', async () => {
  const w = documentOf([['1'], ['2', '3']]);
  const placed = placesOnto(w, [[0.5, 0.25, 2.5, 10.05]]);
  await placeSnippetIntoActiveDoc(w.doc, '/x.idms', { id: 's' }, w.pages[2]);
  assert.deepEqual(placed[0].moves, []);
  near(placed[0].geometricBounds, [0.5, W + 0.25, 2.5, W + 10.05]);
});

test('a snippet that lands on another spread is taken to the page asked for, its place on the page kept', async () => {
  const w = documentOf([['1'], ['2', '3'], ['4', '5']]);
  const placed = placesOnto(w, [[1, 0.5, 3, 9.8]], { lands: null });
  // InDesign puts it on the first spread, whichever page was asked for.
  for (const pg of w.pages) {
    const first = w.spreads[0];
    pg.place = () => { const it = item('Rectangle', [1, 0.5, 3, 9.8], { graphic: true }); w.put(first, it); placed.push(it); };
  }
  const five = w.pages[4];
  await placeSnippetIntoActiveDoc(w.doc, '/x.idms', { id: 's' }, five);
  assert.equal(placed[0].parent, w.spreads[2]);
  near(placed[0].geometricBounds, [1, W + 0.5, 3, W + 9.8]);
  assert.equal(placed[0].parentPage, five);
});

test('a filled box is a labelled box holding text or a picture; snippet art and empty boxes are not', () => {
  const banner = item('Rectangle', [0, 0, 1, 1], { graphic: true });            // YBB banner: unlabelled art
  const emptyStory = item('TextFrame', [0, 0, 1, 1], { label: 'story1', text: '' });
  const story = item('TextFrame', [0, 0, 1, 1], { label: 'story1', text: 'Council meets' });
  const photo = item('Rectangle', [0, 0, 1, 1], { boxLabel: 'image1', graphic: true });
  const emptyAd = item('Rectangle', [0, 0, 1, 1], { boxLabel: 'advertisement1' });
  const chromeText = item('TextFrame', [0, 0, 1, 1], { text: 'SPORTS' });
  const group = item('Group', [0, 0, 1, 1], { kids: [chromeText, story] });
  const decor = item('Group', [0, 0, 1, 1], { kids: [banner, emptyStory] });
  assert.deepEqual(
    [banner, emptyStory, story, photo, emptyAd, chromeText, group, decor].map(holdsPlacedContent),
    [false, false, true, true, false, false, true, false],
  );
  const { remove, keep } = splitSnippetPieces([banner, story, emptyAd], holdsPlacedContent);
  assert.deepEqual(remove, [banner, emptyAd]);
  assert.deepEqual(keep, [story]);
});

// ── changeSnippetOnPage, in a fake InDesign ───────────────────────────

function openPageFile(editionId, folio, pieces) {
  const w = documentOf([[folio]], { name: fmt.pageFileName(editionId, folio) });
  for (const it of pieces) w.put(w.spreads[0], it);
  fake.app.documents = [w.doc];
  return w;
}

test('a box handed out as a generic page item is read as what it is', () => {
  // UXP's pageItems collections give a PageItem whose label reads but whose
  // text does not; getElements() gives the TextFrame.
  const story = item('TextFrame', [3, 0.25, 9, 5], { label: 'story1', text: 'A story', mark: 'snip-merch' });
  const generic = {
    label: 'story1', extractLabel: (k) => story.extractLabel(k), getElements: () => [story],
    toString: () => '[object PageItem]',
  };
  const w = openPageFile('YBB_122426', 'A7', []);
  Object.defineProperty(w.pages[0], 'pageItems', { get: () => [generic] });
  return changeSnippetOnPage({ editionId: 'YBB_122426', folio: 'A7', snippet: null }).then((r) => {
    assert.deepEqual(r.kept, ['story1']);
    assert.equal(story.removed, false);
  });
});

test('changing the snippet on an open page takes the old one off, keeps a filled box and places the new one', async () => {
  const merchandise = item('Rectangle', [0.5, 0.25, 2.5, 10.05], { graphic: true, mark: 'snip-merch' });
  const filled = item('TextFrame', [3, 0.25, 9, 5], { label: 'story1', text: 'A story', mark: 'snip-merch' });
  const liners = item('TextFrame', [3, 5.2, 10, 10], { label: 'classified-body', text: 'listings' });
  const w = openPageFile('YBB_122426', 'A7', [merchandise, filled, liners]);
  const placed = placesOnto(w, [[0.5, 0.25, 2.5, 10.05]]);
  downloads.length = 0;

  const r = await changeSnippetOnPage({ editionId: 'YBB_122426', folio: 'A7', snippet: { id: 'snip-wheels', name: 'YBB wheels banner' } });

  assert.deepEqual(downloads, ['snip-wheels']);
  assert.equal(merchandise.removed, true);
  assert.equal(filled.removed, false, 'the box holding a story stays');
  assert.equal(filled.extractLabel(SNIPPET_KEY), '', 'and is no longer the snippet’s');
  assert.equal(liners.removed, false, 'the liners are not the snippet’s');
  assert.equal(placed.length, 1);
  assert.equal(placed[0].extractLabel(SNIPPET_KEY), 'snip-wheels');
  assert.deepEqual(r, { removed: 1, kept: ['story1'], unmarked: false, placed: true, overset: false });
});

test('a page built before pieces were marked keeps its old snippet, and says so', async () => {
  const old = item('Rectangle', [0.5, 0.25, 2.5, 10.05], { graphic: true });
  const w = openPageFile('YBB_122426', 'A7', [old]);
  placesOnto(w, [[0.5, 0.25, 2.5, 10.05]]);
  const r = await changeSnippetOnPage({ editionId: 'YBB_122426', folio: 'A7', snippet: { id: 'snip-wheels' } });
  assert.equal(old.removed, false);
  assert.equal(r.unmarked, true);
  assert.equal(r.removed, 0);
});

test('choosing no snippet takes the old one off and places nothing', async () => {
  const old = item('Rectangle', [0.5, 0.25, 2.5, 10.05], { graphic: true, mark: 'snip-merch' });
  const w = openPageFile('YBB_122426', 'A7', [old]);
  const placed = placesOnto(w, [[0.5, 0.25, 2.5, 10.05]]);
  downloads.length = 0;
  const r = await changeSnippetOnPage({ editionId: 'YBB_122426', folio: 'A7', snippet: null });
  assert.equal(old.removed, true);
  assert.equal(placed.length, 0);
  assert.deepEqual(downloads, []);
  assert.equal(r.placed, true);
});

test('a page that is not open is refused, and nothing is downloaded', async () => {
  fake.app.documents = [];
  downloads.length = 0;
  await assert.rejects(
    changeSnippetOnPage({ editionId: 'YBB_122426', folio: 'A7', snippet: { id: 'x' } }),
    /A7 is not open in InDesign/,
  );
  assert.deepEqual(downloads, []);
});

test('the classifieds running past their last box after the change is reported', async () => {
  const w = openPageFile('YBB_122426', 'A7', []);
  placesOnto(w, [[0.5, 0.25, 2.5, 10.05]]);
  w.doc.textFrames = [{ label: 'classified-body', parentStory: { overflows: true } }];
  const r = await changeSnippetOnPage({ editionId: 'YBB_122426', folio: 'A7', snippet: { id: 's' } });
  assert.equal(r.overset, true);
});

// ── The page plan ─────────────────────────────────────────────────────

test('the plan is saved with every page, only the one page changed', () => {
  const pages = [
    { folio: 'A1', snippetId: 'front', assets: [{}] },
    { folio: 'A2' },
    { folio: 'A7', snippetId: 'snip-merch' },
  ];
  assert.deepEqual(planPagesWith(pages, 'A7', 'snip-wheels'), [
    { folio: 'A1', snippetId: 'front' },
    { folio: 'A2', snippetId: null },
    { folio: 'A7', snippetId: 'snip-wheels' },
  ]);
  assert.equal(planPagesWith(pages, 'A1', '')[0].snippetId, null);
});

test('Details names what was taken off, what was left, and anything to check', () => {
  const warnings = [];
  const lines = snippetChangeLines('A7', 'YBB merchandise banner', 'YBB wheels banner',
    { removed: 1, kept: ['story1'], unmarked: false, placed: true, overset: true }, warnings);
  assert.deepEqual(lines, [
    'Took 1 piece of YBB merchandise banner off A7.',
    '   ! Left story1 on A7: it holds a story, photo or ad. Move or delete it by hand.',
    'Placed YBB wheels banner on A7, where it was drawn.',
    '   ! The classifieds now run past their last box. Add a box on a later page, then place them again.',
  ]);
  assert.equal(warnings.length, 2);
  const w2 = [];
  assert.deepEqual(snippetChangeLines('A7', 'YBB merchandise banner', 'no snippet',
    { removed: 0, kept: [], unmarked: true, placed: true, overset: false }, w2),
  ['   ! A7 was built before the plugin marked snippet pieces, so YBB merchandise banner is still on it. Delete it by hand.']);
});

// ── The panel: pick, confirm, change ──────────────────────────────────

const ED = 'YBB_122426';
const SNIPS = {
  'snip-merch': { id: 'snip-merch', name: 'YBB merchandise banner', siteId: 'your-bulletin-board' },
  'snip-wheels': { id: 'snip-wheels', name: 'YBB wheels banner', siteId: 'your-bulletin-board' },
};

function panel(t, { open = true, held = true, saveFails = false } = {}) {
  const calls = [];
  const plan = [{ folio: 'A6', snippetId: null }, { folio: 'A7', snippetId: 'snip-merch' }, { folio: 'A8', snippetId: 'snip-wheels' }];
  const store = {
    state: {
      edition: { id: ED, siteId: 'your-bulletin-board', status: 'built', pages: plan.map((p) => ({ ...p })) },
      checkouts: held ? { [`${ED}::A7`]: { editionId: ED, folio: 'A7', spread: 'A1-A12' } } : {},
      spreads: {},
      pageFiles: { A7: { folio: 'A7', currentVersion: 3 } },
      snippets: Object.values(SNIPS),
      snippetsById: SNIPS,
      snippetChange: null,
    },
    set(patch) { Object.assign(this.state, patch); },
  };
  const api = {
    async updateEdition(editionId, body) {
      calls.push(['save', body.pages.map((p) => `${p.folio}=${p.snippetId}`).join(' ')]);
      if (saveFails) throw new Error('Network down.');
      for (const p of body.pages) store.state.edition.pages.find((x) => x.folio === p.folio).snippetId = p.snippetId;
      return {};
    },
  };
  const id = {
    openPageFor: (editionId, folio) => (open && folio === 'A7' ? { doc: {}, page: {} } : null),
    async changeSnippetOnPage(args) {
      calls.push(['page', args.folio, args.snippet && args.snippet.id]);
      return { removed: 1, kept: [], unmarked: false, placed: true, overset: false };
    },
  };
  const ctx = {
    store, run: (label, fn) => fn({ progress() {} }), api, id, fmt, persist: {}, fail, spreadPairs,
    heldDisk: { write() {} }, host: { hostname: () => 'mac' },
    editions: { refreshCurrent: async () => store.state.edition },
  };
  const pages = createPages(ctx);
  t.after(() => pages.stopTimers());
  return { pages, store, calls };
}

test('picking a snippet asks first and changes nothing yet', (t) => {
  const { pages, store, calls } = panel(t);
  pages.pickSnippet('snip-wheels', 'A7');
  assert.deepEqual(store.state.snippetChange, { folio: 'A7', snippetId: 'snip-wheels', onPage: true });
  assert.deepEqual(calls, []);
  pages.cancelSnippet();
  assert.equal(store.state.snippetChange, null);
  pages.pickSnippet('snip-merch', 'A7');
  assert.equal(store.state.snippetChange, null, 'the snippet it already has is no change');
});

test('confirmed on a page open here: the page changes, then the plan is saved with every page', async (t) => {
  const { pages, store, calls } = panel(t);
  pages.pickSnippet('snip-wheels', 'A7');
  const r = await pages.changeSnippet();
  assert.deepEqual(calls, [
    ['page', 'A7', 'snip-wheels'],
    ['save', 'A6=null A7=snip-wheels A8=snip-wheels'],
  ]);
  assert.equal(r.kind, 'success');
  assert.equal(r.text, 'A7 now has YBB wheels banner.');
  assert.match(r.details, /Took 1 piece of YBB merchandise banner off A7\./);
  assert.match(r.details, /page layout on the website shows it too/);
  assert.equal(store.state.snippetChange, null);
});

test('a built page not open here changes only in the plan, and says the page still has the old one', async (t) => {
  const { pages, store, calls } = panel(t, { open: false });
  pages.pickSnippet('snip-wheels', 'A7');
  assert.equal(store.state.snippetChange.onPage, false);
  const r = await pages.changeSnippet();
  assert.deepEqual(calls, [['save', 'A6=null A7=snip-wheels A8=snip-wheels']]);
  assert.equal(r.kind, 'warning');
  assert.match(r.text, /A7 is not open here, so the page itself still has YBB merchandise banner/);
});

test('a page open here but not checked out to this panel is not changed in InDesign', async (t) => {
  const { pages, calls } = panel(t, { held: false });
  pages.pickSnippet('snip-wheels', 'A7');
  await pages.changeSnippet();
  assert.deepEqual(calls.map((c) => c[0]), ['save']);
});

test('when the plan will not save after the page changed, it says how to save it', async (t) => {
  const { pages, calls } = panel(t, { saveFails: true });
  pages.pickSnippet('snip-wheels', 'A7');
  await assert.rejects(pages.changeSnippet(), (err) => {
    assert.match(err.message, /A7 has YBB wheels banner in InDesign, but the page plan on the website still says YBB merchandise banner: Network down\. Pick YBB wheels banner again to save it\./);
    return true;
  });
  assert.equal(calls.length, 2);
});

// ── The page row ──────────────────────────────────────────────────────

const ui = createCommon(h);
const pagesView = createPagesView({ ...h, fmt, ui, foliosOf: () => [], previewEditionId: () => '' });

function rowsOf(state) {
  const s = {
    edition: { id: ED, siteId: 'your-bulletin-board', status: 'built', pages: [{ folio: 'A6' }, { folio: 'A7', snippetId: 'snip-merch' }] },
    activity: null, pageFilesLoading: false, pageFilesLoaded: true,
    pageFiles: { A6: { folio: 'A6', currentVersion: 3, lock: null }, A7: { folio: 'A7', currentVersion: 3, lock: null } },
    checkouts: {}, spreads: {}, openDocs: [], now: Date.now(), snippets: Object.values(SNIPS), snippetsById: SNIPS,
    confirmBuild: false, autoCheckin: true, spreadsBeta: false, snippetChange: null,
    ...state,
  };
  const d = {
    heldFor: () => [], spreadsFor: () => [],
    pairOf: () => null, oneDocument: false,
  };
  return h.render(pagesView.render(s, d));
}

test('each page row has the snippet as a menu of the publication’s snippets', () => {
  const out = rowsOf({});
  assert.match(out, /<sp-picker id="page-snip-A7"[^>]*data-change="pickSnippet" data-arg="A7"/);
  assert.match(out, /<sp-menu-item value="snip-merch" selected>YBB merchandise banner<\/sp-menu-item>/);
  assert.match(out, /<sp-menu-item value="">No snippet<\/sp-menu-item>/);
  assert.doesNotMatch(out, /callout-actions[\s\S]*confirmSnippet/);
});

test('the row asks before changing, in words that fit where the page is', () => {
  const onPage = rowsOf({ snippetChange: { folio: 'A7', snippetId: 'snip-wheels', onPage: true } });
  assert.match(onPage, /Change A7 from YBB merchandise banner to YBB wheels banner\?/);
  assert.match(onPage, /the old snippet comes off the page, except any of its boxes holding a story, photo or ad/);
  assert.match(onPage, /data-action="confirmSnippet"[^>]*>Change Snippet</);
  assert.match(onPage, /<sp-menu-item value="snip-wheels" selected>/, 'the menu shows the pick while it asks');

  const notOpen = rowsOf({ snippetChange: { folio: 'A7', snippetId: 'snip-wheels', onPage: false } });
  assert.match(notOpen, /only the plan changes: the page keeps YBB merchandise banner until it is rebuilt/);
  assert.match(notOpen, />Save to Plan</);
});

test('someone else’s page has the menu off', () => {
  const later = new Date(Date.now() + 60 * 60000).toISOString();
  const out = rowsOf({
    pageFiles: {
      A6: { folio: 'A6', currentVersion: 3, lock: null },
      A7: { folio: 'A7', currentVersion: 3, lock: { displayName: 'Krista', expiresAt: later } },
    },
  });
  assert.match(out, /<sp-picker id="page-snip-A7"[^>]*disabled/);
  assert.doesNotMatch(out, /<sp-picker id="page-snip-A6"[^>]*disabled/);
});
