// spread-files.js: the parts that can be checked without InDesign. The
// InDesign half is checked by dev/check-spread-files.mjs on copies of real
// pages (DESIGN-spread-documents.md §7).

const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const Module = require('node:module');
const fs = require('node:fs');

const PLUGIN = path.join(__dirname, '..', 'plugin', 'wvnews-print');
const { spreadFiles, nearestFolio, sameLayout, layoutText, excerpt } = require(path.join(PLUGIN, 'spread-files.js'));

test('an untagged pasteboard item goes with the nearest page on its spread', () => {
  const pages = [{ folio: 'A2', left: 0, right: 792 }, { folio: 'A3', left: 792, right: 1584 }];
  assert.equal(nearestFolio(pages, -300, -200), 'A2', 'left of the left page');
  assert.equal(nearestFolio(pages, 1700, 1800), 'A3', 'right of the right page');
  assert.equal(nearestFolio(pages, 700, 760), 'A2', 'just left of the spine');
  assert.equal(nearestFolio(pages, 800, 900), 'A3', 'just right of the spine');
  assert.equal(nearestFolio([{ folio: 'A1', left: 0, right: 792 }], -500, -400), 'A1', 'a page alone keeps everything');
  assert.equal(nearestFolio([], 0, 1), null);
});

test('a layout matches only when every spread holds the same pages in order', () => {
  const run = [['A1'], ['A2', 'A3'], ['A4']];
  assert.ok(sameLayout(run, [['A1'], ['A2', 'A3'], ['A4']]));
  assert.ok(!sameLayout(run, [['A1', 'A2'], ['A3', 'A4']]));
  assert.ok(!sameLayout(run, [['A1'], ['A3', 'A2'], ['A4']]));
  assert.equal(layoutText(run), 'A1 · A2|A3 · A4');
});

test('a story is named by its start, on one line', () => {
  assert.equal(excerpt('Garage sale\rSaturday\t 8am   till noon, rain or shine, early birds'), 'Garage sale Saturday 8am till noon, rain');
  assert.equal(excerpt(undefined), '');
});

test('the factory needs no InDesign until a call is made', () => {
  const made = spreadFiles({ host: () => { throw new Error('no InDesign here'); }, tempFolder: async () => null, cloudPageTempName: () => 'x' });
  assert.equal(typeof made.assembleSpread, 'function');
  assert.equal(typeof made.splitSpread, 'function');
});

test('a run needs at least two pages', async () => {
  const made = spreadFiles({ host: () => ({}), tempFolder: async () => null, cloudPageTempName: () => 'x' });
  await assert.rejects(made.assembleSpread({ editionId: 'E', key: 'A1', pages: [{ folio: 'A1' }], facings: [['A1']] }), /at least two pages/);
});

test('spread-files.js requires nothing local, so InDesign can load it on its own', () => {
  const src = fs.readFileSync(path.join(PLUGIN, 'spread-files.js'), 'utf8');
  const local = [...src.matchAll(/require\(\s*['"](\.[^'"]+)['"]\s*\)/g)].map((m) => m[1]);
  assert.deepEqual(local, []);
});

test('indesign.js exports the two calls the Pages feature makes', () => {
  const realLoad = Module._load;
  Module._load = function load(request, parent, ...rest) {
    if (request === 'indesign') return { app: null };
    if (request === 'uxp') return { storage: {} };
    if (request === './api.js' && parent && parent.filename === path.join(PLUGIN, 'indesign.js')) return {};
    return realLoad.call(this, request, parent, ...rest);
  };
  try {
    const id = require(path.join(PLUGIN, 'indesign.js'));
    assert.equal(typeof id.assembleSpread, 'function');
    assert.equal(typeof id.splitSpread, 'function');
  } finally { Module._load = realLoad; }
});
