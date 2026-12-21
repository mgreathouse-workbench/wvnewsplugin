// Where a snippet lands on a built page (2026-12-21).
//
// The build means to put a snippet where the designer drew it. It asked for a
// setting InDesign does not have, so every snippet landed with its top edge at
// the margin instead: `news` 0.08 in too high, the Weston Democrat header
// 0.33 in. The real setting is documentPreferences.snippetImportUsesOriginalLocation.
// With it on, a snippet drawn on a left-hand page lands one page width off to
// the left, and the step that brings it back must move each item once.
//
// InDesign honours that setting only when the place call is given a point too.
// Without one it drops the snippet at the paper's corner, which is where the
// first fix put A2 in a real build.
//
//   npm test

const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const Module = require('node:module');

const fake = { app: { documentPreferences: {} }, MeasurementUnits: { INCHES: 'INCHES' } };
const PLUGIN = path.join(__dirname, '..', 'plugin', 'wvnews-print');
const realLoad = Module._load;
Module._load = function load(request, parent, ...rest) {
  if (request === 'indesign') return fake;
  if (request === 'uxp') return { storage: { formats: {}, localFileSystem: {} } };
  if (request === './api.js' && parent && parent.filename === path.join(PLUGIN, 'indesign.js')) return {};
  if (request === './auth.js') return { getAccessToken: async () => 'token' };
  return realLoad.call(this, request, parent, ...rest);
};
const { placeSnippetIntoActiveDoc } = require('../plugin/wvnews-print/indesign.js');

// An 11 x 21.36 page. `drawn` is what the snippet holds, page-relative inches.
// A group's children are listed by allPageItems too, and follow it when it moves.
function setUp(drawn, { setting = false, ignored = false } = {}) {
  const prefs = setting === null ? {} : { snippetImportUsesOriginalLocation: setting };
  fake.app.documentPreferences = prefs;
  const spread = { id: 'spread' };
  const page = { id: 'page', parent: spread, bounds: [0, 0, 21.36, 11], marginPreferences: { top: 0.25, left: 0.25 } };
  let all = [];
  const calls = [];
  const make = (spec, parent) => {
    const it = { id: spec.id, parent, geometricBounds: [...spec.at], moves: 0 };
    it.kids = (spec.kids || []).map((k) => make(k, it));
    it.shift = (dx) => { it.geometricBounds[1] += dx; it.geometricBounds[3] += dx; it.kids.forEach((k) => k.shift(dx)); };
    it.drop = (dy) => { it.geometricBounds[0] += dy; it.geometricBounds[2] += dy; it.kids.forEach((k) => k.drop(dy)); };
    it.move = (_to, [dx]) => { it.moves++; it.shift(dx); };
    return it;
  };
  const flat = (its) => its.flatMap((it) => [it, ...flat(it.kids)]);
  page.place = (file, point) => {
    calls.push({ point, original: prefs.snippetImportUsesOriginalLocation });
    all = drawn.map((s) => make(s, spread));
    // As InDesign 2025 does with a document window open: the drawn position
    // needs the setting AND a point; a point alone takes the top left corner
    // there; no point is the paper's corner.
    if (prefs.snippetImportUsesOriginalLocation && point && !ignored) return;
    const [x, y] = point || [0, 0];
    const dx = x - Math.min(...all.map((it) => it.geometricBounds[1]));
    const dy = y - Math.min(...all.map((it) => it.geometricBounds[0]));
    all.forEach((it) => { it.shift(dx); it.drop(dy); });
  };
  // The spread lists everything; the page lists what touches it.
  Object.defineProperty(spread, 'allPageItems', { get: () => flat(all) });
  Object.defineProperty(page, 'allPageItems', {
    get: () => flat(all).filter((it) => it.geometricBounds[3] > 0 && it.geometricBounds[1] < 11),
  });
  const doc = { pages: { item: () => page }, viewPreferences: {} };
  return { doc, calls, prefs, item: (id) => flat(all).find((it) => it.id === id) };
}

const near = (a, b) => a.forEach((n, i) => assert.ok(Math.abs(n - b[i]) < 1e-9, `${a} is not ${b}`));

test('a snippet is placed where it was drawn, and the place call has a point', async () => {
  const s = setUp([{ id: 'head', at: [0.583, 0.25, 2, 10.75] }]);
  assert.equal(await placeSnippetIntoActiveDoc(s.doc, '/x.idms', { name: 'weston_democrat' }), true);
  assert.deepEqual(s.calls, [{ point: [0.25, 0.25], original: true }]);
  near(s.item('head').geometricBounds, [0.583, 0.25, 2, 10.75]);
  assert.equal(s.item('head').moves, 0);
});

test("the designer's own setting is put back, on or off", async () => {
  for (const setting of [true, false]) {
    const s = setUp([{ id: 'a', at: [1, 1, 2, 2] }], { setting });
    await placeSnippetIntoActiveDoc(s.doc, '/x.idms', {});
    assert.equal(s.prefs.snippetImportUsesOriginalLocation, setting);
  }
});

test('the setting is put back when nothing could be placed', async () => {
  const s = setUp([]);
  s.doc.pages.item().place = () => { throw new Error('no'); };
  assert.equal(await placeSnippetIntoActiveDoc(s.doc, '/x.idms', {}), false);
  assert.equal(s.prefs.snippetImportUsesOriginalLocation, false);
});

test('an InDesign without the setting still gets the snippet, at the margin', async () => {
  const s = setUp([{ id: 'a', at: [0.58, -10.75, 2, -8] }], { setting: null });
  assert.equal(await placeSnippetIntoActiveDoc(s.doc, '/x.idms', {}), true);
  near(s.item('a').geometricBounds, [0.25, 0.25, 1.67, 3]);
  assert.equal('snippetImportUsesOriginalLocation' in s.prefs, false);
});

test('an InDesign that ignores the setting puts the snippet at the margin, never the corner', async () => {
  const s = setUp([{ id: 'a', at: [0.307, -10.75, 3, -0.25] }], { ignored: true });
  await placeSnippetIntoActiveDoc(s.doc, '/x.idms', {});
  near(s.item('a').geometricBounds, [0.25, 0.25, 2.943, 10.75]);
});

test('a snippet drawn on a left-hand page comes back onto the page, its inset kept', async () => {
  const s = setUp([{ id: 'a', at: [0.57, -10.75, 3, -0.25] }]);
  await placeSnippetIntoActiveDoc(s.doc, '/x.idms', {});
  near(s.item('a').geometricBounds, [0.57, 0.25, 3, 10.75]);
});

test('what is inside a group moves with it, once', async () => {
  const s = setUp([{ id: 'group', at: [1, -10.75, 3, -6], kids: [{ id: 'kid', at: [1.5, -10, 2, -9] }] }]);
  await placeSnippetIntoActiveDoc(s.doc, '/x.idms', {});
  near(s.item('group').geometricBounds, [1, 0.25, 3, 5]);
  near(s.item('kid').geometricBounds, [1.5, 1, 2, 2]);
  assert.equal(s.item('kid').moves, 0);
});

test('an item touching the page is listed by page and spread, and still moves once', async () => {
  // stocks_daily: most of it on the left-hand page, one item across the edge.
  const s = setUp([{ id: 'main', at: [1, -11.84, 9, -1] }, { id: 'edge', at: [1, -0.5, 2, 2.87] }]);
  await placeSnippetIntoActiveDoc(s.doc, '/x.idms', {});
  assert.equal(s.item('edge').moves, 1);
  near(s.item('edge').geometricBounds, [1, 10.5, 2, 13.87]);
});

test('a small bleed off the left edge is left alone', async () => {
  const s = setUp([{ id: 'a', at: [0, -0.4, 3, 11.1] }]); // ncwv_life
  await placeSnippetIntoActiveDoc(s.doc, '/x.idms', {});
  assert.equal(s.item('a').moves, 0);
});
