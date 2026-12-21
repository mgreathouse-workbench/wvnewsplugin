// A whole story in one box: headline, deck, byline and body (2026-12-21).
//
// The headline is meant to run across all the box's columns. The build set
// that first and applied the headline's style after it, and applying a style
// with its overrides cleared puts the paragraph back to one column. A 48pt
// word wider than one column then fits nowhere, and InDesign shows none of the
// story: 0 of 2,439 characters in a five-column Opinion box, and nothing said
// so. Now the style goes on first, and a story box that shows nothing is named
// in the build summary.
//
//   npm test

const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const Module = require('node:module');

const fake = {
  app: null,
  MeasurementUnits: { INCHES: 'INCHES' },
  SpanColumnTypeOptions: { SPAN_COLUMNS: 'SPAN', SINGLE_COLUMN: 'SINGLE' },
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
const { placeStoryAsset } = require('../plugin/wvnews-print/indesign.js');

// The website's style names for the group's papers.
const STYLES = { paragraph: {
  headline: 'HD HDB Head Bold', deck: 'HDS Head Subheadline', byline: 'BY1 Byline 1',
  body: 'BCJ Body Copy Justified', bodyFirst: 'BCJ Body Copy Justified Bold Leadin',
} };

const HEADLINE_CHARACTER_IN = 0.33; // about a 48pt letter's width

// A box `width` inches wide. As in InDesign, applying a style with its
// overrides cleared drops the paragraph's column span, and when a word of the
// headline is wider than the space it has, the box shows none of the story.
// Such a box has no characters, but it still reports one line, the first one
// that is hidden (seen in InDesign, 2026-12-21).
function storyBox(width, label = 'story-1') {
  const list = (a) => ({ length: a.length, item: (i) => a[i] });
  let paragraphs = [];
  const frame = { id: 7, label, geometricBounds: [8, 0, 14, width], textFramePreferences: { textColumnCount: 1 } };
  const shows = () => {
    const head = paragraphs[0];
    if (!head || head.style !== STYLES.paragraph.headline) return true;
    const columns = frame.textFramePreferences.textColumnCount;
    const space = head.spanColumnType === 'SPAN' ? width : width / columns;
    return head.contents.split(' ').every((w) => w.length * HEADLINE_CHARACTER_IN <= space);
  };
  frame.parentStory = {
    recompose() {},
    get overflows() { return !shows(); },
    get contents() { return paragraphs.map((p) => p.contents).join('\r'); },
    set contents(text) {
      paragraphs = text === '' ? [] : text.split('\r').map((contents) => ({
        contents, style: '', spanColumnType: 'SINGLE',
        applyParagraphStyle(st, clearOverrides) {
          this.style = st.name;
          if (clearOverrides) this.spanColumnType = 'SINGLE';
        },
      }));
    },
    get paragraphs() { return list(paragraphs); },
  };
  Object.defineProperty(frame, 'characters', { get: () => ({ length: shows() ? frame.parentStory.contents.length : 0 }) });
  frame.lines = { length: 1, item: () => ({ characters: { length: 13, item: () => ({ index: 12 }) } }) };
  return frame;
}

async function place(box, story = {}) {
  const doc = {
    viewPreferences: {},
    paragraphStyles: { itemByName: (name) => ({ isValid: true, name }) },
  };
  fake.app = { documents: { length: 1, item: () => doc }, activeDocument: doc };
  const diag = [];
  await placeStoryAsset({ allPageItems: [box] }, null, {
    id: 'Qi9', frameKey: 'story-1', headline: 'Commissioners postpone bridge vote', deck: 'Neighbors want to read the plan',
    byline: 'By Jamie Reed', bodyText: 'The county commission met Tuesday.\nThe vote is in January.', ...story,
  }, STYLES, { folio: 'A9', diag });
  const paras = box.parentStory.paragraphs;
  return { diag, paras: Array.from({ length: paras.length }, (_, i) => paras.item(i)) };
}

test('the headline and deck run across the columns, in their own styles', async () => {
  const { paras, diag } = await place(storyBox(8.55));
  assert.deepEqual(paras.map((p) => [p.style, p.spanColumnType]), [
    ['HD HDB Head Bold', 'SPAN'],
    ['HDS Head Subheadline', 'SPAN'],
    ['BY1 Byline 1', 'SINGLE'],
    ['BCJ Body Copy Justified Bold Leadin', 'SINGLE'],
    ['BCJ Body Copy Justified', 'SINGLE'],
  ]);
  assert.deepEqual(diag, [], 'the story shows, so there is nothing to report');
});

test('a story box that shows nothing is named in the build summary', async () => {
  const { diag } = await place(storyBox(1.646)); // one column: nothing to run across
  assert.equal(diag.length, 1);
  assert.match(diag[0], /^STORY NOT SHOWING — "Commissioners postpone bridge vote" shows none of its \d+ characters in story-1 on A9\./);
});

test('a one-column box whose headline fits says nothing', async () => {
  const { diag } = await place(storyBox(1.646), { headline: 'Vote put off' });
  assert.deepEqual(diag, []);
});
