// Stories go on the page without soft returns (2026-12-24).
//
// The website sends '\n\n' between paragraphs and '\n' for a <br>. InDesign
// reads every '\n' as a forced line break, so a body poured in raw was one
// long paragraph, and clicking a paragraph style on part of it restyled all
// of it. Every way of placing a story now ends its paragraphs with '\r'.
//
//   npm test

const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const Module = require('node:module');

const fake = {
  app: null,
  MeasurementUnits: { INCHES: 'INCHES', POINTS: 'POINTS' },
  SpanColumnTypeOptions: { SPAN_COLUMNS: 'SPAN', SINGLE_COLUMN: 'SINGLE' },
  ScriptLanguage: { UXPSCRIPT: 'UXP' },
  UndoModes: { ENTIRE_SCRIPT: 'ENTIRE' },
  TextWrapModes: {}, FitOptions: {}, AutoSizingReferenceEnum: {}, AutoSizingTypeEnum: {},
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
const {
  placeStoryAsset, flowIntoSelectedFrame, flowFullStoryIntoLabelledFrames, placeStoryIntoSelectedFrame,
} = require('../plugin/wvnews-print/indesign.js');

const STYLES = { paragraph: { headline: 'HD', deck: 'HDS', byline: 'BY1', byline2: 'BY2', body: 'BCJ', caption: 'IMU', credit: 'IMR' } };
const STORY = {
  id: 'Qi9', headline: 'Commissioners postpone\nbridge vote', deck: 'Neighbors want\u2028to read the plan',
  byline: 'By Jamie Reed, Staff Reporter',
  bodyText: 'The commission met Tuesday.\n\nThe vote is in January.\nNo date is set. \u2028Call the clerk.',
};
const BODY = 'The commission met Tuesday.\rThe vote is in January.\rNo date is set.\rCall the clerk.';
const HEADLINE = 'Commissioners postpone bridge vote';
const DECK = 'Neighbors want to read the plan';

let page;
function textFrame(label, bounds = [0, 0, 400, 300]) {
  let paragraphs = [];
  const list = () => ({ length: paragraphs.length, item: (i) => paragraphs[i] });
  const story = {
    recompose() {},
    get contents() { return paragraphs.map((p) => p.contents).join('\r'); },
    set contents(text) {
      paragraphs = text === '' ? [] : text.split('\r').map((contents) => ({
        contents, style: '', applyParagraphStyle(st) { this.style = st.name; },
      }));
    },
    get paragraphs() { return list(); },
    applyParagraphStyle(st) { for (const p of paragraphs) p.style = st.name; },
  };
  return {
    id: label, label, geometricBounds: bounds, parentStory: story, parentPage: page,
    textFramePreferences: {}, textWrapPreferences: {}, remove() {},
    get characters() { return { length: story.contents.length }; },
    lines: { length: 1, item: () => ({ characters: { length: 1, item: () => ({ index: 0 }) } }) },
  };
}

function setUp(labels, bounds) {
  page = { name: 'A9', bounds: [0, 0, 1500, 800], allPageItems: [], pageItems: [], appliedSection: {} };
  const made = {};
  page.textFrames = {
    add: ({ label, geometricBounds }) => (made[label] = textFrame(label, geometricBounds)),
  };
  const frames = labels.map((l) => textFrame(l, bounds));
  page.allPageItems = frames;
  page.pageItems = frames;
  const spread = { pages: { length: 1, item: () => page }, pageItems: [], allPageItems: frames };
  page.parent = spread;
  const doc = {
    name: 'A9.indd', viewPreferences: {}, extractLabel: () => '',
    pages: { length: 1, item: () => page }, spreads: { length: 1, item: () => spread },
    paragraphStyles: { itemByName: (name) => ({ isValid: true, name }) },
  };
  fake.app = {
    documents: { length: 1, item: () => doc }, activeDocument: doc, selection: [frames[0]],
    activeWindow: { activePage: page, activeSpread: spread },
    doScript: (fn) => fn(),
  };
  return { frames, made };
}
const text = (frame) => frame.parentStory.contents;

test('one field into the selected frame', async () => {
  for (const [kind, want] of [['body', BODY], ['headline', HEADLINE], ['deck', DECK]]) {
    const { frames: [frame] } = setUp(['box']);
    await flowIntoSelectedFrame(STORY, STYLES, kind);
    assert.equal(text(frame), want, kind);
  }
});

test('a story into labelled frames', async () => {
  const { frames } = setUp(['headlineFrame', 'deckFrame', 'bodyFrame', 'storyFrame']);
  await flowFullStoryIntoLabelledFrames(STORY, STYLES);
  assert.deepEqual(frames.map(text), [HEADLINE, DECK, BODY, `By Jamie Reed\rStaff Reporter\r${BODY}`]);
});

test('a story package in a drawn box: each paragraph is its own, in its own style', async () => {
  const { made } = setUp(['box'], [0, 0, 600, 400]);
  await placeStoryIntoSelectedFrame(STORY, STYLES);
  assert.equal(text(made.headlineFrame), HEADLINE);
  assert.equal(text(made.deckFrame), DECK);
  assert.equal(text(made.bodyFrame), `By Jamie Reed\rStaff Reporter\r${BODY}`);
  const paras = made.bodyFrame.parentStory.paragraphs;
  assert.deepEqual(Array.from({ length: paras.length }, (_, i) => paras.item(i).style),
    ['BY1', 'BY2', 'BCJ', 'BCJ', 'BCJ', 'BCJ']);
});

test('Build Pages: separate frames, and a cutline with its credit', async () => {
  const { frames } = setUp(['headline', 'deck', 'body', 'imagecaption']);
  await placeStoryAsset(page, null, {
    ...STORY, byline: '', photo: { caption: 'The bridge\nin 2024.', credit: 'Staff\nphoto' },
  }, STYLES, { folio: 'A9', diag: [] });
  assert.deepEqual(frames.map(text), [HEADLINE, DECK, BODY, 'The bridge in 2024.\rStaff photo']);
  assert.deepEqual([0, 1].map((i) => frames[3].parentStory.paragraphs.item(i).style), ['IMU', 'IMR']);
});
