// Banners and photos go where the text is set (found on staging, 2026-12-18).
//
// InDesign will not anchor a frame at an insertion point in overset text: it
// throws "Invalid object for this request". The classifieds placer anchored
// its category banners before threading the block, so every banner whose
// category started past the first column failed. Now the block is threaded
// first and anchorInlines places banners and photos bottom-up, skipping any
// whose paragraph is still overset (a designer's chain that is too short).
//
//   npm test

const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const Module = require('node:module');

const fake = {
  app: null,
  MeasurementUnits: { POINTS: 'POINTS', INCHES: 'INCHES' },
  FitOptions: { FILL_PROPORTIONALLY: 'FILL_PROPORTIONALLY' },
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

// A story whose paragraphs are set in a frame or overset, as `setAt` says.
// Anchoring in overset text throws, as InDesign does.
function story(count, setAt) {
  const anchored = [];
  const attempts = [];
  const frame = {};
  const paragraphs = Array.from({ length: count }, (_, i) => {
    const para = { isValid: true, appliedParagraphStyle: null, leading: 0, spaceBefore: 0, spaceAfter: 0 };
    const ip = {
      get parentTextFrames() { return setAt(i) ? [frame] : []; },
      rectangles: {
        add() {
          attempts.push(i);
          if (!setAt(i)) throw new Error('Invalid object for this request.');
          const rect = { place(file) { anchored.push({ para: i, file }); }, fit() {} };
          return rect;
        },
      },
    };
    para.insertionPoints = { item: () => ip };
    return para;
  });
  frame.parentStory = { paragraphs: { item: (i) => paragraphs[i] } };
  const doc = {
    viewPreferences: { horizontalMeasurementUnits: 'INCHES', verticalMeasurementUnits: 'INCHES' },
    paragraphStyles: { itemByName: () => ({ isValid: false }), add: ({ name }) => ({ name }) },
    swatches: { itemByName: () => 'None' },
  };
  return { frame, doc, anchored, attempts, paragraphs };
}

const files = {
  banners: { 'help-wanted': '/tmp/hdr-help-wanted.pdf', pets: '/tmp/hdr-pets.pdf' },
  photos: { 'https://cdn.example/kittens.jpg': '/tmp/liner-photo-0.jpg' },
};

test('banners and photos are anchored bottom-up, in one pass', () => {
  const { frame, doc, anchored } = story(8, () => true);
  const missed = id.anchorInlines(fake, doc, frame, {
    banners: [{ paraIdx: 0, slug: 'help-wanted' }, { paraIdx: 4, slug: 'pets' }],
    photos: [{ paraIdx: 6, url: 'https://cdn.example/kittens.jpg' }],
  }, files, 117.5);

  assert.equal(missed, 0);
  assert.deepEqual(anchored.map((a) => a.para), [6, 4, 0]);
  assert.deepEqual(anchored.map((a) => a.file), ['/tmp/liner-photo-0.jpg', '/tmp/hdr-pets.pdf', '/tmp/hdr-help-wanted.pdf']);
  assert.deepEqual(doc.viewPreferences, { horizontalMeasurementUnits: 'INCHES', verticalMeasurementUnits: 'INCHES' }, 'units put back');
});

test('a banner in overset text is skipped, not attempted, and keeps its header style', () => {
  const { frame, doc, anchored, attempts, paragraphs } = story(8, (i) => i < 4);
  const missed = id.anchorInlines(fake, doc, frame, {
    banners: [{ paraIdx: 0, slug: 'help-wanted' }, { paraIdx: 4, slug: 'pets' }],
    photos: [{ paraIdx: 6, url: 'https://cdn.example/kittens.jpg' }],
  }, files, 117.5);

  assert.equal(missed, 2, 'the Pets banner and the photo are past the last frame');
  assert.deepEqual(anchored.map((a) => a.para), [0]);
  assert.deepEqual(attempts, [0], 'InDesign is never asked to anchor in overset text');
  assert.equal(paragraphs[4].appliedParagraphStyle.name, 'wvnhdr-pets',
    'Update Section Headers finds it by this style and places it once the text fits');
});

test('a banner or photo that did not download is skipped', () => {
  const { frame, doc, anchored } = story(8, () => true);
  const missed = id.anchorInlines(fake, doc, frame, {
    banners: [{ paraIdx: 0, slug: 'services' }],
    photos: [{ paraIdx: 2, url: 'https://cdn.example/missing.jpg' }],
  }, files, 117.5);

  assert.equal(missed, 2);
  assert.deepEqual(anchored, []);
});
