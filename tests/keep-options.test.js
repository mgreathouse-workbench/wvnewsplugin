// Placed liners carry InDesign's Keep Options, so a listing does not leave one
// line behind at a column break and a header stays with its first listing
// (Michael, 2026-12-22).
//
//   npm test

const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const Module = require('node:module');

const fake = {
  app: null,
  Justification: { LEFT_ALIGN: 'L', CENTER_ALIGN: 'C', RIGHT_ALIGN: 'R', LEFT_JUSTIFIED: 'LJ' },
  MeasurementUnits: { POINTS: 'POINTS' },
  FitOptions: {},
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

// A frame whose story splits its contents into paragraphs, as InDesign does.
// Applying a style with its overrides cleared takes keepWithNext off.
function textFrame() {
  let contents = '';
  let paras = [];
  const text = {};
  const story = {
    get contents() { return contents; },
    set contents(v) {
      contents = v;
      paras = v.split(/[\r\n]/).map((c) => ({
        contents: c, applyParagraphStyle() { delete this.keepWithNext; },
      }));
    },
    texts: { item: () => text },
    characters: { itemByRange: () => ({}) },
    paragraphs: { get length() { return paras.length; }, item: (i) => paras[i] },
  };
  const frame = { label: 'classified-body', name: '', parentStory: story, texts: { item: () => text } };
  Object.defineProperty(frame, 'contents', { get: () => contents, set: (v) => { story.contents = v; } });
  return { frame, text, kept: () => paras.map((p) => p.keepWithNext || 0) };
}
const TWO_LINES = { keepLinesTogether: true, keepAllLinesTogether: false, keepFirstLines: 2, keepLastLines: 2 };
const keeps = (t) => Object.fromEntries(Object.keys(TWO_LINES).map((k) => [k, t[k]]));
const items = [
  { id: '1', category: 'Pets', text: 'Kittens, free.', photoUrl: 'https://cdn.example/k.jpg' },
  { id: '2', category: 'Pets', text: 'Beagle pup.' },
];

test('Place Classifieds: two lines at each end, header and photo kept with the listing', () => {
  for (const slug of ['pets', null]) {
    const { frame, text, kept } = textFrame();
    const { blocks } = id.buildClassifiedBlocks(items, () => slug);
    id.applyRichTextToFrame(fake, frame, blocks, { justification: 'LJ' });
    assert.deepEqual(keeps(text), TWO_LINES);
    // header, photo, listing, blank, listing
    assert.deepEqual(kept(), [2, 2, 0, 0, 0]);
  }
});

test('the legals banner and an obituary name stay with their text', () => {
  const legal = id.buildLegalBlocks([{ text: 'Notice.' }], { banner: true });
  assert.deepEqual(legal.map((b) => !!b.keepNext), [true, false]);
  const obit = id.buildObitBlocks([{ name: 'A. Person', text: 'Body.', photoUrl: 'https://cdn.example/p.jpg' }]).blocks;
  assert.deepEqual(obit.map((b) => !!b.keepNext), [true, true, false]);
});

test('text placed in the template\'s own style keeps the style\'s options', () => {
  const { frame, text } = textFrame();
  id.applyRichTextToFrame(fake, frame, [{ align: 'left', runs: [{ text: 'Notice.' }] }]);
  assert.equal(text.keepLinesTogether, undefined);
});

test('Build Pages: the same, set after the header style', async () => {
  const { frame, text, kept } = textFrame();
  const list = [frame];
  const page = { textFrames: list, allPageItems: list, pageItems: list };
  const doc = { paragraphStyles: { itemByName: () => ({ isValid: true }) } };
  const placed = await id.placeClassifiedSection(page, null, items, null, doc);
  assert.deepEqual(placed, ['1', '2']);
  assert.deepEqual(keeps(text), TWO_LINES);
  assert.deepEqual(kept(), [2, 0, 0]);
});
