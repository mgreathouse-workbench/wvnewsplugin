// Filling the edition date into a page header (2026-12-21).
//
// The build replaced all the text of any frame styled "Dateline…". The Weston
// Democrat's inside header is one such frame reading "<date> — Page <number>",
// so its page number was erased. Now a frame with a page number in it gets
// only its date changed.
//
//   npm test

const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const Module = require('node:module');

const { dateFill } = require('../plugin/wvnews-print/dateline-fill.js');

const OLD = 'Tuesday, June 13, 2023';

test('a frame with no page number is replaced whole, as before', () => {
  assert.deepEqual(dateFill({ text: '\u0018' }), { how: 'whole' });
  assert.deepEqual(dateFill({ text: 'Any old words' }), { how: 'whole' });
});

test('the date variable beside a page number is replaced on its own', () => {
  assert.deepEqual(dateFill({ text: '\u0018 — Page \u0018 ', pageNumbers: [9], variables: [{ at: 0, shows: OLD }] }), { how: 'date', from: 0, to: 0 });
  assert.deepEqual(dateFill({ text: 'Page \u0018  — \u0018', pageNumbers: [5], variables: [{ at: 10, shows: OLD }] }), { how: 'date', from: 10, to: 10 });
});

test('month, day and year variables are replaced as one date', () => {
  const variables = [{ at: 7, shows: 'January' }, { at: 9, shows: '8' }, { at: 12, shows: '2015' }];
  assert.deepEqual(dateFill({ text: 'Page \u0018 \u0018 \u0018, \u0018', pageNumbers: [5], variables }), { how: 'date', from: 7, to: 12 });
});

test("a variable showing the paper's name is not taken for a date", () => {
  const variables = [{ at: 0, shows: 'The Mountain Statesman' }, { at: 2, shows: OLD }];
  assert.deepEqual(dateFill({ text: '\u0018 \u0018 \u0018', pageNumbers: [4], variables }), { how: 'date', from: 2, to: 2 });
});

test('a typed date beside a page number is replaced on its own', () => {
  const text = `Page \u0018 — ${OLD}`;
  assert.deepEqual(dateFill({ text, pageNumbers: [5] }), { how: 'date', from: 9, to: text.length - 1 });
});

test('no date to find, or a page number in the middle of it: left alone', () => {
  assert.deepEqual(dateFill({ text: 'Page \u0018', pageNumbers: [5] }), { how: 'keep' });
  const variables = [{ at: 0, shows: 'June' }, { at: 4, shows: '2023' }];
  assert.deepEqual(dateFill({ text: '\u0018 \u0018 \u0018', pageNumbers: [2], variables }), { how: 'keep' });
});

// The same, through the build step that stamps a page.
const fake = { app: {}, VariableTypes: { CUSTOM_TEXT_TYPE: 'CUSTOM' } };
const PLUGIN = path.join(__dirname, '..', 'plugin', 'wvnews-print');
const realLoad = Module._load;
Module._load = function load(request, parent, ...rest) {
  if (request === 'indesign') return fake;
  if (request === 'uxp') return { storage: { formats: {}, localFileSystem: {} } };
  if (request === './api.js' && parent && parent.filename === path.join(PLUGIN, 'indesign.js')) return {};
  if (request === './auth.js') return { getAccessToken: async () => 'token' };
  return realLoad.call(this, request, parent, ...rest);
};
const { stampFolio } = require('../plugin/wvnews-print/indesign.js');

// A header frame. `parts` are strings, { variable: 'what it shows' } or
// { pageNumber: true }; the last two are one character each, as in InDesign.
function header(parts, style = 'DatelineLeft') {
  let cells = parts.flatMap((p) => (typeof p === 'string' ? [...p] : [p]));
  const code = (c) => (typeof c === 'string' ? c : '\u0018');
  const list = (a) => ({ length: a.length, item: (i) => a[i] });
  const story = {
    paragraphs: list([{ appliedParagraphStyle: { name: style } }]),
    get contents() { return cells.map(code).join(''); },
    set contents(v) { cells = [...v]; },
    get characters() {
      return {
        ...list(cells.map((c) => ({
          contents: typeof c === 'string' ? c : { toString: () => (c.pageNumber ? 'AUTO_PAGE_NUMBER' : 'TEXT_VARIABLE') },
        }))),
        itemByRange: (from, to) => ({ set contents(v) { cells.splice(from, to - from + 1, ...v); } }),
      };
    },
    get textVariableInstances() {
      return list(cells.map((c, at) => ({ c, at })).filter(({ c }) => c.variable)
        .map(({ c, at }) => ({ resultText: c.variable, storyOffset: { index: at } })));
    },
  };
  return { parentStory: story, reads: () => cells.map((c) => (typeof c === 'string' ? c : c.pageNumber ? '<n>' : `{${c.variable}}`)).join('') };
}

function stamp(frames) {
  const none = { length: 0, item: () => null };
  const doc = {
    textVariables: { itemByName: () => ({ isValid: false }), add: () => ({ variableOptions: {} }) },
    masterSpreads: { length: 1, item: () => ({ allPageItems: frames }) },
    pages: { length: 0, item: () => ({}) },
    sections: none,
    insertLabel() {},
  };
  const diag = [];
  stampFolio(doc, 'A3', { editionDate: '2026-12-30' }, diag);
  return diag;
}

test('Weston Democrat: both inside headers keep "Page" and its number', () => {
  const left = header([{ variable: OLD }, ' — Page ', { pageNumber: true }, ' ']);
  const right = header(['Page ', { pageNumber: true }, '  — ', { variable: OLD }]);
  assert.deepEqual(stamp([left, right]), []);
  assert.equal(left.reads(), 'Wednesday, December 30, 2026 — Page <n> ');
  assert.equal(right.reads(), 'Page <n>  — Wednesday, December 30, 2026');
  stamp([left, right]); // a second build finds the date typed out
  assert.equal(right.reads(), 'Page <n>  — Wednesday, December 30, 2026');
});

test('every other paper: a date-only frame is filled as before, other frames untouched', () => {
  const date = header([{ variable: OLD }]);
  const typed = header([OLD]);
  const folio = header(['A', { pageNumber: true }], 'PageNumber');
  assert.deepEqual(stamp([date, typed, folio]), []);
  assert.equal(date.reads(), 'Wednesday, December 30, 2026');
  assert.equal(typed.reads(), 'Wednesday, December 30, 2026');
  assert.equal(folio.reads(), 'A<n>');
});

test('a page number and no date: nothing is erased, and the report says so once', () => {
  const a = header(['Page ', { pageNumber: true }]);
  const b = header(['Page ', { pageNumber: true }]);
  const diag = stamp([a, b]);
  assert.equal(a.reads(), 'Page <n>');
  assert.equal(diag.length, 1);
  assert.match(diag[0], /DATE NOT FILLED IN/);
});
