// The frame a featured classified pays for (found 2026-12-17).
//
// The border was set with `paragraphBorderWeight`, which InDesign does not
// have. UXP kept it as a plain JS property and drew the border at its 1pt
// default, so an ad sold with a 3pt frame printed a 1pt one. The paragraphs
// here are strict: setting a property InDesign does not have throws, as it
// does in ExtendScript, so a name like that cannot come back unnoticed.
//
//   npm test

const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const Module = require('node:module');

const PLUGIN = path.join(__dirname, '..', 'plugin', 'wvnews-print');
const realLoad = Module._load;
Module._load = function load(request, parent, ...rest) {
  if (request === 'indesign') return { app: null };
  if (request === 'uxp') return { storage: { formats: {}, localFileSystem: {} } };
  if (request === './api.js' && parent && parent.filename === path.join(PLUGIN, 'indesign.js')) return {};
  if (request === './auth.js') return { getAccessToken: async () => 'token' };
  return realLoad.call(this, request, parent, ...rest);
};
const id = require('../plugin/wvnews-print/indesign.js');
const { FEATURED_FRAME_PT } = require('../plugin/wvnews-print/classified-presentation.js');

// The paragraph properties the classified code may set, as InDesign names them.
const KNOWN = new Set([
  'contents', 'characters', 'pointSize', 'fontStyle', 'applyParagraphStyle',
  'paragraphBorderOn', 'paragraphBorderColor',
  'paragraphBorderTopLineWeight', 'paragraphBorderBottomLineWeight',
  'paragraphBorderLeftLineWeight', 'paragraphBorderRightLineWeight',
  'paragraphBorderTopOffset', 'paragraphBorderBottomOffset',
  'paragraphBorderLeftOffset', 'paragraphBorderRightOffset',
  'spaceBefore', 'spaceAfter',
]);

// A paragraph that records what was set on it and refuses unknown names.
// `refuse` lists known names InDesign should refuse this time.
function paragraph(text, { refuse = [] } = {}) {
  const set = {};
  const unknown = [];
  const range = () => ({ pointSize: 8, fontStyle: 'Regular' });
  const base = {
    contents: text,
    characters: { length: text.length, itemByRange: range },
    pointSize: 8,
    applyParagraphStyle() {},
  };
  const p = new Proxy(base, {
    set(target, name, value) {
      if (!KNOWN.has(name)) { unknown.push(name); throw new Error(`Object does not support the property or method '${String(name)}'`); }
      if (refuse.includes(name)) throw new Error(`Invalid value for set property '${String(name)}'`);
      set[name] = value;
      target[name] = value;
      return true;
    },
  });
  return { p, set, unknown };
}

const doc = { colors: { item: (name) => ({ name }) }, paragraphStyles: { itemByName: () => ({ isValid: false }) } };

const border = (weight) => ({
  paragraphBorderOn: true,
  paragraphBorderTopLineWeight: weight,
  paragraphBorderBottomLineWeight: weight,
  paragraphBorderLeftLineWeight: weight,
  paragraphBorderRightLineWeight: weight,
  paragraphBorderColor: { name: 'Black' },
  // With their unit: a bare number is read in the document's ruler units,
  // inches on the YBB and EXT templates.
  paragraphBorderTopOffset: '3pt',
  paragraphBorderBottomOffset: '3pt',
  paragraphBorderLeftOffset: '3pt',
  paragraphBorderRightOffset: '3pt',
  spaceBefore: '6pt',
  spaceAfter: '6pt',
});

test('the frame is drawn at its weight on all four sides, with its insets and spacing', () => {
  const { p, set, unknown } = paragraph('FORD 2010 runs great.');
  assert.deepEqual(id.setFeaturedBorder(p, doc, 3), []);
  assert.deepEqual(set, border(3));
  assert.deepEqual(unknown, [], 'only properties InDesign has');
});

test('a setting InDesign refuses costs only that setting', () => {
  const { p, set } = paragraph('FORD 2010 runs great.', { refuse: ['paragraphBorderTopLineWeight'] });
  const brokenDoc = { colors: { item: () => { throw new Error('no Black'); } } };
  assert.deepEqual(id.setFeaturedBorder(p, brokenDoc, 3), ['paragraphBorderTopLineWeight', 'paragraphBorderColor']);
  const expected = border(3);
  delete expected.paragraphBorderTopLineWeight;
  delete expected.paragraphBorderColor;
  assert.deepEqual(set, expected);
});

test('a classifieds page frames the featured listing at the weight it was sold with, and only that one', async () => {
  const paras = [];
  const story = {
    set contents(v) {
      paras.length = 0;
      for (const line of String(v).split('\n')) paras.push(paragraph(line));
    },
    paragraphs: { get length() { return paras.length; }, item: (i) => paras[i].p },
  };
  const frame = { label: 'classified-body', parentStory: story };
  const page = { allPageItems: [frame] };
  const items = [
    { id: '1', category: 'Vehicles', headline: 'FORD 2010', text: 'FORD 2010 runs great. Call 304-555-0100.', featured: true },
    { id: '2', category: 'Vehicles', headline: 'CHEVY 2012', text: 'CHEVY 2012 new tires. Call 304-555-0101.' },
  ];

  const ids = await id.placeClassifiedSection(page, null, items, null, doc);

  assert.deepEqual(ids, ['1', '2']);
  const [header, ford, chevy] = paras;
  assert.equal(header.p.contents, 'Vehicles');
  assert.equal(FEATURED_FRAME_PT, 3);
  assert.deepEqual(ford.set, border(FEATURED_FRAME_PT));
  assert.deepEqual(chevy.set, {}, 'an ordinary listing gets no frame');
  assert.deepEqual(paras.flatMap((x) => x.unknown), []);
});
