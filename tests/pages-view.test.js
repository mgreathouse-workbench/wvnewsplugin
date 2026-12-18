// The Pages tab and Setup for spreads (DESIGN-spread-documents.md §4, §10.4,
// decisions 9, 13, 17 and 18): the Setup switch, Open Spread on a newspaper's
// centre pair, Open All Pages (and every page's Open) for a paper made as one
// document, and a spread you hold as one row under Checked out. The views are pure functions of state, rendered to
// text here.
//
//   npm test

const test = require('node:test');
const assert = require('node:assert/strict');

const h = require('../plugin/wvnews-print/ui/html.js');
const fmt = require('../plugin/wvnews-print/ui/format.js');
const spreadPairs = require('../plugin/wvnews-print/spread-pairs.js');
const { createCommon } = require('../plugin/wvnews-print/views/common.js');
const { createPagesView } = require('../plugin/wvnews-print/views/pages.js');
const { createSetupView } = require('../plugin/wvnews-print/views/setup.js');
const { createPages } = require('../plugin/wvnews-print/features/pages.js');
const { CONFIG } = require('../plugin/wvnews-print/config.js');

const ui = createCommon(h);
const deps = { ...h, fmt, ui, foliosOf: () => [], previewEditionId: () => '' };
const pagesView = createPagesView(deps);
const setupView = createSetupView(deps);

// A 4-page section, whose centre spread is A2|A3.
const EXT = { id: 'EXT_121826', siteId: 'exponent-telegram', folios: ['A1', 'A2', 'A3', 'A4'] };
const YBB = { id: 'YBB_121726', siteId: 'your-bulletin-board', folios: Array.from({ length: 12 }, (_, i) => `A${i + 1}`) };
const later = () => new Date(Date.now() + 74 * 60000 + 30000).toISOString();
const mine = () => ({ email: 'me', expiresAt: later() });

// The state the Pages tab renders from, and what app.js derives for it.
function pagesOf(ed, { beta = false, files = {}, checkouts = {}, spreads = {}, openDocs = [] } = {}) {
  const pageFiles = Object.fromEntries(ed.folios.map((f) => [f, { folio: f, currentVersion: 3, lock: null, ...(files[f] || {}) }]));
  const s = {
    edition: { id: ed.id, siteId: ed.siteId, status: 'built', pages: ed.folios.map((folio) => ({ folio })) },
    activity: null, pageFilesLoading: false, pageFilesLoaded: true, pageFiles,
    checkouts, spreads, openDocs, now: Date.now(), snippetsById: {}, confirmBuild: false,
    autoCheckin: true, spreadsBeta: beta,
  };
  const d = {
    heldFor: (editionId) => Object.values(s.checkouts).filter((c) => c.editionId === editionId),
    spreadsFor: (editionId) => Object.values(s.spreads).filter((sp) => sp.editionId === editionId),
    pairOf: (folio) => spreadPairs.openableSpreadFor(s.edition, folio),
    oneDocument: spreadPairs.madeAsOneDocument(s.edition),
  };
  return h.render(pagesView.render(s, d));
}

// The row for one folio in the Pages list (rows are one line of markup each).
function rowOf(out, folio) {
  const rows = out.split('<div class="row').filter((r) => r.includes(`<span class="cell-folio">${folio}</span>`));
  return rows[rows.length - 1] || '';
}
const count = (out, text) => out.split(text).length - 1;

// A spread held by this panel: its pages' records and its own.
function held(ed, key, folios, kind, extra = {}) {
  const checkouts = Object.fromEntries(folios.map((f) => [`${ed.id}::${f}`, {
    editionId: ed.id, folio: f, fileName: `wv_${ed.id}_${f}.indd`, lock: mine(), spread: key,
  }]));
  const spreads = { [`${ed.id}::${key}`]: { editionId: ed.id, key, kind, folios, fileName: `wv_${ed.id}_${key}.indd`, ...extra } };
  return { checkouts, spreads };
}

// ── The switch ─────────────────────────────────────────────────────

test("with the switch off, a newspaper's Pages tab is as it was: no Open Spread, no Open All Pages, no pairing", () => {
  const out = pagesOf(EXT);
  assert.equal(count(out, 'openSpread'), 0);
  assert.equal(count(out, 'openEdition'), 0);
  assert.equal(count(out, 'row--pair-left'), 0);
  assert.equal(count(out, 'data-action="openPage"'), EXT.folios.length);
  assert.match(rowOf(out, 'A2'), /title="Check out and open in InDesign"/);
});

test('YBB opens whole with the switch off or on: Open All Pages, and every Open says so (decision 18)', () => {
  for (const beta of [false, true]) {
    const out = pagesOf(YBB, { beta });
    assert.equal(count(out, 'data-action="openEdition"'), 1, `beta ${beta}`);
    assert.equal(count(out, 'openSpread'), 0, `beta ${beta}`);
    assert.equal(count(out, 'row--pair-left'), 0, `beta ${beta}`);
    assert.equal(count(out, 'data-action="openPage"'), YBB.folios.length, `beta ${beta}`);
    for (const f of YBB.folios) assert.match(rowOf(out, f), /title="Check out every page and open them in InDesign as one document">Open</, f);
  }
});

test('Setup shows the switch, off by default and checked when on', () => {
  const base = { sites: [], siteId: '', editions: [], editionsLoading: false, activity: null, form: null };
  const off = h.render(setupView.render({ ...base }));
  assert.match(off, /<sp-checkbox size="s" data-change="setSpreadsBeta">Open facing pages as spreads \(beta\)<\/sp-checkbox>/);
  const on = h.render(setupView.render({ ...base, spreadsBeta: true }));
  assert.match(on, /data-change="setSpreadsBeta" checked>Open facing pages as spreads \(beta\)/);
});

test('turning the switch on is kept for the next panel and the next InDesign', () => {
  const written = [];
  const persist = {};
  const store = { state: {}, set(p) { Object.assign(this.state, p); } };
  const pages = createPages({ store, persist, prefs: { write: (p) => written.push(p) }, fmt, spreadPairs });
  pages.setSpreadsBeta(true);
  assert.equal(store.state.spreadsBeta, true);
  assert.equal(persist.spreadsBeta, true);
  pages.setSpreadsBeta(false);
  assert.deepEqual(written, [{ spreadsBeta: true }, { spreadsBeta: false }]);
  assert.equal(store.state.spreadsBeta, false);
});

// ── Open Spread ────────────────────────────────────────────────────

test('with the switch on, the left page of the centre spread offers Open Spread, and the pair sits together', () => {
  const out = pagesOf(EXT, { beta: true });
  // A1 is the front and A4 the back page of a 4-pager: neither faces anything.
  assert.match(rowOf(out, 'A2'), /data-action="openSpread" data-arg="A2"/);
  for (const f of ['A1', 'A3', 'A4']) assert.doesNotMatch(rowOf(out, f), /openSpread/, f);
  assert.equal(count(out, 'row--pair-left'), 1);
  assert.match(rowOf(out, 'A2'), /title="Check out A2 and A3 and open them in InDesign as one spread"/);
  // Each page can still be opened on its own.
  assert.equal(count(out, 'data-action="openPage"'), 4);
});

test("a newspaper offers only each section's centre spread; YBB none, since it opens whole", () => {
  const ext = { ...EXT, folios: ['A1', 'A2', 'A3', 'A4', 'A5', 'A6', 'A7', 'A8', 'A9', 'A10', 'A11', 'A12', 'B1', 'B2', 'B3', 'B4', 'B5', 'B6'] };
  const out = pagesOf(ext, { beta: true });
  // A6|A7 is the centre of 12 pages; a 6-page B section has none.
  assert.equal(count(out, 'data-action="openSpread"'), 1);
  assert.match(rowOf(out, 'A6'), /data-action="openSpread" data-arg="A6"/);
  assert.equal(count(out, 'row--pair-left'), 1);

  assert.equal(count(pagesOf(YBB, { beta: true }), 'data-action="openSpread"'), 0);
});

test('no Open Spread while either page has no file yet, or while you hold either page', () => {
  assert.match(rowOf(pagesOf(EXT, { beta: true }), 'A2'), /openSpread/);
  const noFile = pagesOf(EXT, { beta: true, files: { A3: { currentVersion: 0 } } });
  assert.doesNotMatch(rowOf(noFile, 'A2'), /openSpread/);

  const a3 = { [`${EXT.id}::A3`]: { editionId: EXT.id, folio: 'A3', fileName: `wv_${EXT.id}_A3.indd`, lock: mine() } };
  const holding = pagesOf(EXT, { beta: true, checkouts: a3 });
  assert.doesNotMatch(rowOf(holding, 'A2'), /openSpread/);
});

// ── Open All Pages ─────────────────────────────────────────────────

test('YBB offers Open All Pages once every page has a file, and only YBB', () => {
  assert.deepEqual(CONFIG.ONE_DOCUMENT_SITES, ['your-bulletin-board']);
  const out = pagesOf(YBB, { beta: true });
  assert.equal(count(out, 'data-action="openEdition"'), 1);
  assert.match(out, /title="Check out every page and open them in InDesign as one document">Open All Pages</);
  assert.equal(count(pagesOf(YBB, { beta: true, files: { A7: { currentVersion: 0 } } }), 'openEdition'), 0);
  assert.equal(count(pagesOf(EXT, { beta: true }), 'openEdition'), 0);
});

test('Open All Pages goes while the edition is open as one document', () => {
  const out = pagesOf(YBB, { beta: true, ...held(YBB, 'A1-A12', YBB.folios, 'edition') });
  assert.equal(count(out, 'openEdition'), 0);
});

// ── Checked out ────────────────────────────────────────────────────

test('a held spread is one row under Checked out, with Show and Check In for the spread', () => {
  const out = pagesOf(EXT, { beta: true, ...held(EXT, 'A2-A3', ['A2', 'A3'], 'pair'), openDocs: [`wv_${EXT.id}_A2-A3.indd`] });
  assert.match(out, /<span class="cell-folio cell-folio--wide">A2–A3<\/span>/);
  assert.match(out, /Spread · Open in InDesign · 74 min left/);
  assert.match(out, /data-action="showPage" data-arg="A2-A3"/);
  assert.match(out, /data-action="checkinSpread" data-arg="A2-A3"/);
  // Never a page of it on its own.
  assert.doesNotMatch(out, /data-action="checkin" data-arg="A[23]"/);
  // In the list, its pages show the spread and offer no Rebuild.
  for (const f of ['A2', 'A3']) {
    const row = rowOf(out, f);
    assert.match(row, /title="Open in the A2–A3 spread · 74 min left">You</, f);
    assert.match(row, /data-action="showPage" data-arg="A[23]"/, f);
    assert.doesNotMatch(row, /rebuildPage|openSpread|data-action="checkin"/, f);
  }
  // The tab counts pages: this section says 2.
  assert.match(out, /Checked out <span class="section-count">2<\/span>/);
});

test('a held spread keeps its row and its Check In with the switch off', () => {
  const out = pagesOf(EXT, { beta: false, ...held(EXT, 'A2-A3', ['A2', 'A3'], 'pair') });
  assert.match(out, /A2–A3<\/span>/);
  assert.match(out, /Spread · Window closed · 74 min left/);
  assert.match(out, /data-action="checkinSpread" data-arg="A2-A3"/);
  assert.doesNotMatch(out, /data-action="showPage" data-arg="A2-A3"/);
});

test('a whole edition held is one row: "A1–A12 · One document", beside a page held on its own', () => {
  const ed = { ...EXT, folios: EXT.folios };
  const both = held(YBB, 'A1-A12', YBB.folios, 'edition');
  const out = pagesOf(YBB, { beta: true, ...both, openDocs: [`wv_${YBB.id}_A1-A12.indd`] });
  assert.match(out, /A1–A12<\/span>/);
  assert.match(out, /One document · Open in InDesign · 74 min left/);
  assert.equal(count(out, 'data-action="checkinSpread"'), 1);
  assert.match(rowOf(out, 'A7'), /title="Open in the A1–A12 document · 74 min left"/);

  const single = { [`${ed.id}::A1`]: { editionId: ed.id, folio: 'A1', fileName: `wv_${ed.id}_A1.indd`, lock: mine() } };
  const mixed = pagesOf(EXT, { beta: true, checkouts: { ...single, ...held(EXT, 'A2-A3', ['A2', 'A3'], 'pair').checkouts }, spreads: held(EXT, 'A2-A3', ['A2', 'A3'], 'pair').spreads });
  assert.match(mixed, /data-action="checkin" data-arg="A1"/);
  assert.equal(count(mixed, 'data-action="checkinSpread"'), 1);
  assert.match(mixed, /Checked out <span class="section-count">3<\/span>/);
});

test('a spread whose record was lost is still one row, named by its pages', () => {
  const { checkouts } = held(YBB, 'A1-A12', YBB.folios, 'edition');
  const out = pagesOf(YBB, { beta: true, checkouts, spreads: {} });
  assert.match(out, /A1–A12<\/span>/);
  assert.match(out, /One document · Window closed/);
  assert.equal(count(out, 'data-action="checkinSpread" data-arg="A1-A12"'), 1);
});

// ── Check-outs that outlive InDesign ─────────────────────────

test('a page held with its window closed offers Reopen; one kept from before InDesign closed says so', () => {
  const rec = (extra) => ({ [`${EXT.id}::A3`]: { editionId: EXT.id, folio: 'A3', fileName: `wv_${EXT.id}_A3.indd`, lock: mine(), ...extra } });
  const kept = pagesOf(EXT, { checkouts: rec({ restored: true }) });
  assert.match(kept, /Kept from before InDesign closed/);
  assert.match(kept, /data-action="reopenPage" data-arg="A3"/);
  const closed = pagesOf(EXT, { checkouts: rec({}) });
  assert.match(closed, /Window closed/);
  assert.match(closed, /data-action="reopenPage" data-arg="A3"/);
  const open = pagesOf(EXT, { checkouts: rec({}), openDocs: [`wv_${EXT.id}_A3.indd`] });
  assert.doesNotMatch(open, /reopenPage/);
  assert.match(open, /data-action="showPage" data-arg="A3"/);
});

test("a held document whose window is closed offers Reopen on its row and on its pages' rows", () => {
  const both = held(YBB, 'A1-A12', YBB.folios, 'edition');
  const closed = pagesOf(YBB, { ...both, openDocs: [] });
  assert.equal(count(closed, 'data-action="reopenPage" data-arg="A1-A12"'), 1 + YBB.folios.length);
  assert.equal(count(closed, 'showPage'), 0);
  const open = pagesOf(YBB, { ...both, openDocs: [`wv_${YBB.id}_A1-A12.indd`] });
  assert.equal(count(open, 'reopenPage'), 0);
});
