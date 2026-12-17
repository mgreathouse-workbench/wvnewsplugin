// Where an ad lands on a built page: the top of the live area, measured off
// the template, plus the grid's topOffsetIn.
//
//   npm test
//
// Michael 2026-12-17: on Your Bulletin Board the ads sat a quarter inch high.
// YBB2026 is a 10.438 x 11in page with 0.375in top and bottom margins, so its
// margin box is 10.25in deep, and YBB is a 5-column tab with a 10in grid. The
// margin box matched neither rule, so the plugin fell back to the top margin
// and every ad ended 0.25in above the bottom margin. A tab has no folio bar:
// the grid sits on the bottom margin.

const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const Module = require('node:module');

const PLUGIN = path.join(__dirname, '..', 'plugin', 'wvnews-print');
const realLoad = Module._load;
Module._load = function load(request, parent, ...rest) {
  if (request === 'indesign') return {};
  if (request === 'uxp') return { storage: { formats: {}, localFileSystem: {} } };
  if (request === './api.js' && parent && parent.filename === path.join(PLUGIN, 'indesign.js')) return {};
  if (request === './auth.js') return { getAccessToken: async () => 'token' };
  return realLoad.call(this, request, parent, ...rest);
};
const { liveAreaOrigin, adSlotBounds } = require('../plugin/wvnews-print/indesign.js');
Module._load = realLoad;

const pt = (inches) => inches * 72;
const inches = (points) => Math.round((points / 72) * 10000) / 10000;

// A fake InDesign page. `zero` is where the ruler's zero sits, in inches down
// from the page's top edge: YBB2026's is on the top margin, so its bounds
// start at -0.375in.
function page({ w, h, margins = {}, zero = 0 }) {
  const m = { top: 0, bottom: 0, left: 0, right: 0, ...margins };
  return {
    bounds: [pt(-zero), 0, pt(h - zero), pt(w)],
    marginPreferences: { top: pt(m.top), bottom: pt(m.bottom), left: pt(m.left), right: pt(m.right) },
  };
}

// Inches from the page's top edge, whatever the ruler says.
const fromTop = (p, y) => inches(y - p.bounds[0]);

test('YBB2026: the 10in grid sits on the bottom margin, not the top', () => {
  const ybb = page({ w: 10.438, h: 11, zero: 0.375,
    margins: { top: 0.375, bottom: 0.375, left: 0.25, right: 0.25 } });
  const o = liveAreaOrigin(ybb, 'tab-5');
  assert.equal(fromTop(ybb, o.top), 0.625, o.how);
  assert.match(o.how, /sits on the bottom margin/);

  // The ad from the build report: topOffsetIn 2, 8in deep. Its bottom is the
  // grid's bottom, so it has to be the bottom margin: 11 - 0.375.
  const b = adSlotBounds(ybb, 'tab-5', { startColumn: 1, columns: 5, topOffsetIn: 2, depthIn: 8 }, o);
  assert.equal(fromTop(ybb, b[0]), 2.625);
  assert.equal(fromTop(ybb, b[2]), 10.625);
});

test('a tab whose margin box is the live area still starts at the top margin', () => {
  const tab = page({ w: 10.437, h: 10.5, margins: { top: 0.25, bottom: 0.25, left: 0.25, right: 0.25 } });
  const o = liveAreaOrigin(tab, 'tab-5');
  assert.equal(fromTop(tab, o.top), 0.25);
  assert.match(o.how, /margin box \(10\.000in\) IS the live area/);
});

test('a tab template with no margins, page = live area, starts at the page edge', () => {
  const tab = page({ w: 9.937, h: 10 });
  const o = liveAreaOrigin(tab, 'tab-5');
  assert.equal(fromTop(tab, o.top), 0);
});

test('broadsheet: the folio bar rule is unchanged', () => {
  // Margins at the trimmed sheet, 20.86in deep: live area starts a folio bar down.
  const bs = page({ w: 11, h: 21.36, margins: { top: 0.25, bottom: 0.25, left: 0.25, right: 0.25 } });
  const o = liveAreaOrigin(bs, 'broadsheet');
  assert.equal(fromTop(bs, o.top), Math.round((0.25 + 0.3289) * 10000) / 10000);

  // Margins already at the live area.
  const live = page({ w: 11, h: 20.92, margins: { top: 0.25, bottom: 0.25, left: 0.25, right: 0.25 } });
  assert.equal(fromTop(live, liveAreaOrigin(live, 'broadsheet').top), 0.25);
});
