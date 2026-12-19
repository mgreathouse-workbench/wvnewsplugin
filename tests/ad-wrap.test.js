// The text wrap on an ad well (Michael, 2026-12-19).
//
// Ad wells were built with a bounding-box wrap and no standoff, so listings
// ran right up to the ads' edges: "wrap around bounding box on the ads should
// be 0.1667 in for every publication". 0.1667 in is 12 pt, and it is set in
// points whatever ruler the page is on: textWrapOffset is read in the
// document's ruler units, so 12 on an inch ruler would be a foot.
//
//   npm test

const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const Module = require('node:module');

const doc = {
  viewPreferences: { horizontalMeasurementUnits: 'INCHES', verticalMeasurementUnits: 'INCHES' },
  colors: { item: () => ({}) },
  swatches: { item: () => ({}) },
};
const fake = {
  app: { documents: { length: 1 }, activeDocument: doc },
  MeasurementUnits: { POINTS: 'POINTS', INCHES: 'INCHES' },
  TextWrapModes: { BOUNDING_BOX_TEXT_WRAP: 'BOUNDING_BOX_TEXT_WRAP', NONE: 'NONE' },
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

// Anything the holding box asks of a frame or a page, quietly.
const anything = () => new Proxy(function () {}, {
  get: (t, k) => (k === 'then' ? undefined : anything()),
  set: () => true,
  apply: () => anything(),
});

function pageWithWells() {
  const rects = [];
  const page = {
    bounds: [0, 0, 1540.8, 792],
    marginPreferences: { top: 18, left: 18, bottom: 18, right: 18, columnCount: 6, columnGutter: 9 },
    rectangles: {
      add({ geometricBounds }) {
        const wrap = { set: [] };
        const r = {
          geometricBounds,
          textWrapPreferences: {
            set textWrapMode(m) { wrap.mode = m; },
            get textWrapMode() { return wrap.mode; },
            set textWrapOffset(v) { wrap.set.push({ v, units: doc.viewPreferences.verticalMeasurementUnits }); },
          },
          wrap,
          graphics: { length: 0 },
        };
        rects.push(r);
        return r;
      },
    },
    textFrames: { add: () => anything() },
    parent: anything(),
  };
  return { page, rects };
}

test('every ad well gets a bounding-box wrap of 0.1667 in (12 pt), set in points', async () => {
  const { page, rects } = pageWithWells();
  const slots = [
    { id: 'order:8123', widthIn: 3.2, startColumn: 1, topOffsetIn: 0, depthIn: 4 },
    { id: 'order:8124', widthIn: 1.5, startColumn: 3, topOffsetIn: 5, depthIn: 2 },
  ];
  await id.placeAdSlotsForPage(doc, page, { format: 'broadsheet', slots }, {}, []);

  assert.equal(rects.length, 2);
  for (const r of rects) {
    assert.equal(r.wrap.mode, 'BOUNDING_BOX_TEXT_WRAP');
    assert.deepEqual(r.wrap.set[0], { v: [12, 12, 12, 12], units: 'POINTS' });
  }
  assert.equal(doc.viewPreferences.verticalMeasurementUnits, 'INCHES', 'the ruler is put back');
});
