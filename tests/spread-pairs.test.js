// Facing pages: which two pages make a spread.
//
//   npm test
//
// The first block is the website's own cases for the Page Grid
// (wvnews-platform src/lib/__tests__/page-spreads.test.js), carried over
// unchanged: the panel and the grid must agree on what a spread is. The second
// block pins spreadFor(), which finds a page's partner (DESIGN-spread-documents.md,
// decision 1). The third pins which pairs may open as a spread: in a newspaper
// only a section's centre pages (decision 17).

const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');

const { facingUnits, spreadFor, centreSpreadFor, madeAsOneDocument, openableSpreadFor, editionRun } = require(path.join(__dirname, '..', 'plugin', 'wvnews-print', 'spread-pairs.js'));

const pages = (...folios) => folios.map((folio) => ({ folio }));
const shape = (units) => units.map((u) => `${u.left?.folio ?? '_'}|${u.right?.folio ?? '_'}`);

// ── facingUnits: the Page Grid's cases ───────────────────────────────

test('a section opens on a right-hand front and closes on a left-hand back', () => {
  assert.deepEqual(
    shape(facingUnits(pages('A1', 'A2', 'A3', 'A4', 'A5', 'A6'))),
    ['_|A1', 'A2|A3', 'A4|A5', 'A6|_'],
  );
});

test('each section folds on its own, so B1 does not face the back of A', () => {
  assert.deepEqual(
    shape(facingUnits(pages('A1', 'A2', 'A3', 'A4', 'B1', 'B2', 'B3', 'B4'))),
    ['_|A1', 'A2|A3', 'A4|_', '_|B1', 'B2|B3', 'B4|_'],
  );
});

test('an odd page count still pairs even with the odd after it', () => {
  // EXT_062326 runs A=8, B=3.
  assert.deepEqual(
    shape(facingUnits(pages('B1', 'B2', 'B3'))),
    ['_|B1', 'B2|B3'],
  );
});

test('a gap in the folios leaves each side on its own', () => {
  assert.deepEqual(
    shape(facingUnits(pages('A1', 'A2', 'A5', 'A6'))),
    ['_|A1', 'A2|_', '_|A5', 'A6|_'],
  );
});

test('an unreadable folio stands alone and does not break the pairs after it', () => {
  const odd = { folio: null };
  const units = facingUnits([odd, ...pages('A2', 'A3')]);
  assert.equal(units.length, 2);
  assert.equal(units[0].left, odd);
  assert.equal(units[0].right, null);
  assert.deepEqual(shape(units.slice(1)), ['A2|A3']);
});

test('keys are unique and stable', () => {
  const units = facingUnits(pages('A1', 'A2', 'A3', 'A4'));
  assert.deepEqual(units.map((u) => u.key), ['A1', 'A2-A3', 'A4']);
});

test('empty and missing input give no units', () => {
  assert.deepEqual(facingUnits([]), []);
  assert.deepEqual(facingUnits(undefined), []);
});

// Not one of the platform's cases. Without it, dropping the section check from
// the rule went unnoticed: no case above puts a page whose number runs on
// beside a page from another section.
test('pages from different sections never pair, even when the numbers run on', () => {
  assert.deepEqual(
    shape(facingUnits(pages('A1', 'A2', 'B3'))),
    ['_|A1', 'A2|_', '_|B3'],
  );
  assert.equal(spreadFor(pages('A1', 'A2', 'B3'), 'A2'), null);
});

// ── spreadFor: a page's partner, for Open Spread and the guards ───────

// A 12-page A section and a 3-page B section, like EXT_062326's B.
const edition = pages(
  'A1', 'A2', 'A3', 'A4', 'A5', 'A6', 'A7', 'A8', 'A9', 'A10', 'A11', 'A12',
  'B1', 'B2', 'B3',
);

test('either half of a pair finds the same spread', () => {
  const spread = { key: 'A2-A3', left: 'A2', right: 'A3' };
  assert.deepEqual(spreadFor(edition, 'A2'), spread);
  assert.deepEqual(spreadFor(edition, 'A3'), spread);
});

test("a 12-pager's centre spread is a natural pair", () => {
  assert.deepEqual(spreadFor(edition, 'A7'), { key: 'A6-A7', left: 'A6', right: 'A7' });
});

test('the front and the back page of a section never pair', () => {
  assert.equal(spreadFor(edition, 'A1'), null);
  assert.equal(spreadFor(edition, 'A12'), null);
  assert.equal(spreadFor(edition, 'B1'), null);
});

test('the last page of an odd-sized section pairs with the even page before it', () => {
  assert.deepEqual(spreadFor(edition, 'B3'), { key: 'B2-B3', left: 'B2', right: 'B3' });
});

test('a page whose partner is missing stands alone, from either side', () => {
  const gap = pages('A1', 'A2', 'A5', 'A6');
  assert.equal(spreadFor(gap, 'A2'), null);
  assert.equal(spreadFor(gap, 'A5'), null);
});

test('a folio that is unreadable or not in the edition has no spread', () => {
  assert.equal(spreadFor(edition, ''), null);
  assert.equal(spreadFor(edition, null), null);
  assert.equal(spreadFor(edition, 'front page'), null);
  assert.equal(spreadFor(edition, 'C2'), null);
  assert.equal(spreadFor(undefined, 'A2'), null);
});

test('the order the pages come in does not matter', () => {
  const shuffled = [...edition].reverse();
  for (const { folio } of edition) {
    assert.deepEqual(spreadFor(shuffled, folio), spreadFor(edition, folio), folio);
  }
});

test('a folio written as A-3 or a3 finds the spread, named as the edition spells it', () => {
  assert.deepEqual(spreadFor(edition, 'A-3'), { key: 'A2-A3', left: 'A2', right: 'A3' });
  assert.deepEqual(spreadFor(edition, 'a3'), { key: 'A2-A3', left: 'A2', right: 'A3' });
});

test('spreadFor agrees with the Page Grid on every page of the edition', () => {
  const paired = new Map();
  for (const u of facingUnits(edition)) {
    if (u.left && u.right) {
      const spread = { key: u.key, left: u.left.folio, right: u.right.folio };
      paired.set(u.left.folio, spread);
      paired.set(u.right.folio, spread);
    }
  }
  for (const { folio } of edition) {
    assert.deepEqual(spreadFor(edition, folio), paired.get(folio) || null, folio);
  }
});

// ── Which pairs open as a spread (decision 17) ───────────────────────

test("a newspaper section's centre pages are its only spread, from either half", () => {
  const centre = { key: 'A6-A7', left: 'A6', right: 'A7' };
  assert.deepEqual(centreSpreadFor(edition, 'A6'), centre);
  assert.deepEqual(centreSpreadFor(edition, 'A7'), centre);
  for (const f of ['A2', 'A3', 'A4', 'A5', 'A8', 'A9', 'A10', 'A11']) assert.equal(centreSpreadFor(edition, f), null, f);
});

test('each section has its own centre: A4|A5 of 8 pages, B2|B3 of 4', () => {
  const ed = pages('A1', 'A2', 'A3', 'A4', 'A5', 'A6', 'A7', 'A8', 'B1', 'B2', 'B3', 'B4');
  assert.deepEqual(centreSpreadFor(ed, 'A5'), { key: 'A4-A5', left: 'A4', right: 'A5' });
  assert.deepEqual(centreSpreadFor(ed, 'B2'), { key: 'B2-B3', left: 'B2', right: 'B3' });
  assert.equal(centreSpreadFor(ed, 'A2'), null);
  assert.equal(centreSpreadFor(ed, 'A6'), null);
});

test('a section of 3, 6 or 10 pages has no centre spread: its middle pages do not face', () => {
  assert.equal(centreSpreadFor(edition, 'B2'), null);
  assert.equal(centreSpreadFor(edition, 'B3'), null);
  for (const n of [6, 10]) {
    const ed = pages(...Array.from({ length: n }, (_, i) => `A${i + 1}`));
    for (const { folio } of ed) assert.equal(centreSpreadFor(ed, folio), null, `${folio} of ${n}`);
  }
});

test('the order the pages come in does not change the centre', () => {
  assert.deepEqual(centreSpreadFor([...edition].reverse(), 'A7'), { key: 'A6-A7', left: 'A6', right: 'A7' });
});

test('YBB, made as one document, may open any facing pair; a newspaper only its centre', () => {
  const ybb = { siteId: 'your-bulletin-board', pages: edition };
  const ext = { siteId: 'exponent-telegram', pages: edition };
  assert.equal(madeAsOneDocument(ybb), true);
  assert.equal(madeAsOneDocument(ext), false);
  assert.equal(madeAsOneDocument(null), false);
  assert.deepEqual(openableSpreadFor(ybb, 'A2'), { key: 'A2-A3', left: 'A2', right: 'A3' });
  assert.deepEqual(openableSpreadFor(ybb, 'A7'), { key: 'A6-A7', left: 'A6', right: 'A7' });
  assert.equal(openableSpreadFor(ext, 'A2'), null);
  assert.deepEqual(openableSpreadFor(ext, 'A7'), { key: 'A6-A7', left: 'A6', right: 'A7' });
  assert.equal(openableSpreadFor(ext, 'A1'), null);
  assert.equal(openableSpreadFor(null, 'A6'), null);
});

// ── editionRun: a whole edition as one document (§10) ───────────────

test('a whole edition runs in edition order, whatever order it is listed in', () => {
  const run = editionRun(pages('A1', 'A10', 'A11', 'A12', 'A2', 'A3', 'A4', 'A5', 'A6', 'A7', 'A8', 'A9'));
  assert.equal(run.key, 'A1-A12');
  assert.deepEqual(run.folios, ['A1', 'A2', 'A3', 'A4', 'A5', 'A6', 'A7', 'A8', 'A9', 'A10', 'A11', 'A12']);
  assert.deepEqual(run.facings, [['A1'], ['A2', 'A3'], ['A4', 'A5'], ['A6', 'A7'], ['A8', 'A9'], ['A10', 'A11'], ['A12']]);
});

test('each section of a whole edition folds on its own', () => {
  const run = editionRun(pages('B2', 'A1', 'A2', 'B1', 'A3', 'A4'));
  assert.equal(run.key, 'A1-B2');
  assert.deepEqual(run.facings, [['A1'], ['A2', 'A3'], ['A4'], ['B1'], ['B2']]);
});

test('an edition of one page, or none, is not a run', () => {
  assert.equal(editionRun(pages('A1')), null);
  assert.equal(editionRun([]), null);
  assert.equal(editionRun(null), null);
});
