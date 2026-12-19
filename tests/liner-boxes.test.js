// YBB's liner boxes (Michael, 2026-12-19).
//
// The liner boxes on YBB 12-17 ran from margin to margin, so the listings
// started at the top of the page, over the folio: "The text boxes need to be
// .35inch shorter to make room for the folio". The boxes were drawn by hand.
// Now Place Classifieds in a whole edition with nothing selected threads the
// boxes there, draws the rest 0.25 in below the top margin (it was 0.35 at
// first: "It needs to be .25 inches from the top, not .35"), and takes off
// the empty drawn ones at the end.
//
//   npm test

const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const Module = require('node:module');

const fake = {
  app: null,
  MeasurementUnits: { POINTS: 'POINTS', INCHES: 'INCHES' },
  PageSideOptions: { LEFT_HAND: 'LEFT_HAND', RIGHT_HAND: 'RIGHT_HAND', SINGLE_SIDED: 'SINGLE_SIDED' },
};
const PLUGIN = path.join(__dirname, '..', 'plugin', 'wvnews-print');
const realLoad = Module._load;
Module._load = function load(request, parent, ...rest) {
  if (request === 'indesign') return fake;
  if (request === 'uxp') return { storage: { formats: {}, localFileSystem: {} } };
  if (request === './api.js' && parent && parent.filename === path.join(PLUGIN, 'indesign.js')) return {};
  if (request === './auth.js') return { getAccessToken: async () => 'token' };
  return realLoad.call(this, request, parent, ...rest);
};
const id = require('../plugin/wvnews-print/indesign.js');

// YBB's page, in points: 10.4375 x 11 in with its bleed, margins 0.375 in
// top and bottom and 0.25 in at the sides, five columns on 9 pt gutters.
const MARGINS = { top: 27, bottom: 27, left: 18, right: 18, columnCount: 5, columnGutter: 9 };

let nextId = 1;
function frame(page, { label = 'classified-body', text = '', shown = text.length } = {}) {
  const f = {
    id: nextId++,
    label,
    parentPage: page,
    geometricBounds: null,
    textFramePreferences: {},
    parentStory: { contents: text },
    characters: { length: shown },
    _next: null,
    get nextTextFrame() { return f._next; },
    set nextTextFrame(to) { f._next = to; to.parentStory = f.parentStory; },
    remove() { f.removed = true; const i = page.frames.indexOf(f); if (i >= 0) page.frames.splice(i, 1); },
  };
  page.frames.push(f);
  return f;
}

function edition(folios, { margins = MARGINS } = {}) {
  const pages = folios.map((folio, i) => {
    const left = i % 2 ? 0 : 751.5;
    const page = {
      id: 500 + i, name: String(i + 1), documentOffset: i, frames: [],
      side: i === 0 ? fake.PageSideOptions.RIGHT_HAND : (i % 2 ? fake.PageSideOptions.LEFT_HAND : fake.PageSideOptions.RIGHT_HAND),
      bounds: [-27, left - 18, 765, left + 733.5],
      marginPreferences: { ...margins },
      extractLabel: () => '',
    };
    page.textFrames = {
      get length() { return page.frames.length; },
      item: (k) => page.frames[k],
      add: ({ geometricBounds }) => { const f = frame(page, { label: '' }); f.geometricBounds = geometricBounds; return f; },
    };
    return page;
  });
  const doc = {
    pages: { length: pages.length, item: (i) => pages[i] },
    viewPreferences: { horizontalMeasurementUnits: 'INCHES', verticalMeasurementUnits: 'INCHES' },
  };
  const run = { editionId: 'YBB_121726', kind: 'edition', folios };
  return { doc, pages, pc: (page) => ({ doc, page, run, item: null }) };
}

const FOLIOS = ['A1', 'A2', 'A3', 'A4', 'A5', 'A6'];

test('a box sits inside the margins, its top 0.25 in below the top margin', () => {
  const { pages } = edition(FOLIOS);
  const b = id.linerBoxBounds(fake, pages[1]);
  assert.deepEqual(b, [-27 + 27 + 18, -18 + 18, 765 - 27, 733.5 - 18]);
});

test('on a left-hand page the inside margin is on the right', () => {
  const { pages } = edition(FOLIOS, { margins: { ...MARGINS, left: 30, right: 18 } });
  const verso = id.linerBoxBounds(fake, pages[1]);
  assert.equal(verso[1], pages[1].bounds[1] + 18, 'outside margin on the left');
  assert.equal(verso[3], pages[1].bounds[3] - 30, 'inside margin on the right');
  const recto = id.linerBoxBounds(fake, pages[2]);
  assert.equal(recto[1], pages[2].bounds[1] + 30, 'inside margin on the left');
});

test('with no boxes, one is drawn on each page from the page in view, threaded in order', () => {
  const { doc, pages, pc } = edition(FOLIOS);
  const chain = id.runLinerChain(fake, pc(pages[2]));

  assert.deepEqual(chain.folios, ['A3', 'A4', 'A5', 'A6']);
  assert.equal(chain.drawn.length, 4);
  assert.deepEqual(pages.map((p) => p.frames.length), [0, 0, 1, 1, 1, 1]);
  for (const f of chain.frames) {
    assert.equal(f.label, 'classified-body');
    assert.equal(f.textFramePreferences.textColumnCount, 5);
    assert.equal(f.textFramePreferences.textColumnGutter, 9);
    assert.equal(f.geometricBounds[0], f.parentPage.bounds[0] + 27 + 18);
  }
  for (let k = 1; k < chain.frames.length; k++) assert.equal(chain.frames[k - 1].nextTextFrame, chain.frames[k]);
  assert.equal(chain.story, chain.frames[0].parentStory);
  assert.deepEqual(doc.viewPreferences, { horizontalMeasurementUnits: 'INCHES', verticalMeasurementUnits: 'INCHES' }, 'units put back');
});

test('the boxes already there are emptied and threaded, and boxes are drawn only after the last', () => {
  const { pages, pc } = edition(FOLIOS);
  const a2 = frame(pages[1], { text: 'Multi-family sale' });
  const a3 = frame(pages[2], { text: 'Weatherby Vanguard' });
  frame(pages[2], { label: 'order-7935-holding', text: '7935' });
  const chain = id.runLinerChain(fake, pc(pages[0]));

  assert.deepEqual(chain.folios, ['A2', 'A3', 'A4', 'A5', 'A6']);
  assert.equal(chain.frames[0], a2);
  assert.equal(chain.frames[1], a3);
  assert.equal(a2.nextTextFrame, a3, 'the story a check-in cut at the page edge is joined again');
  assert.equal(chain.story.contents, '', 'their old text goes: the listings replace it');
  assert.equal(chain.drawn.length, 3);
  assert.equal(pages[0].frames.length, 0, 'nothing drawn before the boxes, not even on the page in view');
});

test('two boxes on one page are refused', () => {
  const { pages, pc } = edition(FOLIOS);
  frame(pages[3]);
  frame(pages[3]);
  assert.throws(() => id.runLinerChain(fake, pc(pages[0])), /A4 has 2 classified boxes\. Join them into one, or select the box the classifieds start in\./);
});

test('the drawn boxes after the listings end are taken off, the last first; the designer\'s boxes stay', () => {
  const { pages } = edition(FOLIOS);
  const mine = frame(pages[1], { shown: 0 });
  const filled = frame(pages[2], { shown: 900 });
  const end = frame(pages[3], { shown: 120 });
  const after = frame(pages[4], { shown: 0 });
  const last = frame(pages[5], { shown: 0 });
  const order = [];
  for (const [f, name] of [[after, 'A5'], [last, 'A6']]) {
    const remove = f.remove;
    f.remove = () => { order.push(name); remove(); };
  }
  const chain = id.dropEmptyDrawn({
    frames: [mine, filled, end, after, last],
    folios: ['A2', 'A3', 'A4', 'A5', 'A6'],
    drawn: [filled, end, after, last],
  });

  assert.deepEqual(chain.folios, ['A2', 'A3', 'A4']);
  assert.deepEqual(chain.frames, [mine, filled, end]);
  assert.deepEqual(order, ['A6', 'A5'], 'each box taken off is the end of the thread');
  assert.equal(mine.removed, undefined);
  assert.equal(chain.boxesDrawn, 2);
});

test('an empty drawn box with listings after it stays: taking a box out of the middle of a thread crashed InDesign', () => {
  const { pages } = edition(FOLIOS);
  const mine = frame(pages[1], { shown: 300 });
  const passed = frame(pages[2], { shown: 0 });
  const end = frame(pages[3], { shown: 120 });
  const after = frame(pages[4], { shown: 0 });
  const chain = id.dropEmptyDrawn({
    frames: [mine, passed, end, after],
    folios: ['A2', 'A3', 'A4', 'A5'],
    drawn: [passed, end, after],
  });

  assert.deepEqual(chain.folios, ['A2', 'A3', 'A4']);
  assert.equal(passed.removed, undefined, 'a page of ads the listings flowed past');
  assert.equal(after.removed, true);
  assert.equal(chain.boxesDrawn, 2);
});

test('the designer\'s own empty box at the end stays', () => {
  const { pages } = edition(FOLIOS);
  const drawnBox = frame(pages[1], { shown: 300 });
  const mine = frame(pages[2], { shown: 0 });
  const chain = id.dropEmptyDrawn({ frames: [drawnBox, mine], folios: ['A2', 'A3'], drawn: [drawnBox] });
  assert.deepEqual(chain.frames, [drawnBox, mine]);
  assert.equal(mine.removed, undefined);
  assert.equal(chain.boxesDrawn, 1);
});

test('the first box stays, even drawn and empty', () => {
  const { pages } = edition(FOLIOS);
  const first = frame(pages[1], { shown: 0 });
  const chain = id.dropEmptyDrawn({ frames: [first], folios: ['A2'], drawn: [first] });
  assert.deepEqual(chain.frames, [first]);
  assert.equal(chain.boxesDrawn, 1);
});

// A box drawn by hand has no label until classifieds are placed in it, so
// the plugin cannot see it as a liner box: with nothing selected it would
// draw a second box over it. It stops instead (Michael, 2026-12-19).
test('a text frame where a box would go stops the placement, and nothing is drawn', () => {
  const { pages, pc } = edition(FOLIOS);
  const mine = frame(pages[3], { label: '' });
  mine.geometricBounds = [100, 0, 700, 715.5];
  const before = pages.map((p) => p.frames.length);

  assert.throws(() => id.runLinerChain(fake, pc(pages[1])),
    /^Error: A4 has a text frame where a classified box would go\. If it is your classified box, select it and place again\. If not, move it out of the way\.$/);
  assert.deepEqual(pages.map((p) => p.frames.length), before, 'no box drawn on any page');
});

test('every page with a frame in the way is named', () => {
  const { pages, pc } = edition(FOLIOS);
  for (const i of [2, 3, 5]) {
    const x = pages[i].bounds[1];
    frame(pages[i], { label: 'storyFrame' }).geometricBounds = [200, x + 100, 300, x + 400];
  }
  assert.throws(() => id.runLinerChain(fake, pc(pages[1])), /^Error: A3, A4 and A6 have text frames where a classified box would go\./);
});

test('an ad well\'s caption, and a frame clear of the box, are not in the way', () => {
  const { pages, pc } = edition(FOLIOS);
  const x2 = pages[2].bounds[1];
  frame(pages[2], { label: 'order-7935-holding', text: '7935' }).geometricBounds = [450, x2 + 400, 738, x2 + 715.5];
  const x3 = pages[3].bounds[1];
  frame(pages[3], { label: '' }).geometricBounds = [-27, x3 + 18, 9, x3 + 200]; // in the folio band, above the box
  const chain = id.runLinerChain(fake, pc(pages[1]));
  assert.deepEqual(chain.folios, ['A2', 'A3', 'A4', 'A5', 'A6']);
});
