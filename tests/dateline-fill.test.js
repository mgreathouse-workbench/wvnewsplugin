// Filling the edition date into a page header (2026-12-21).
//
// The build replaced all the text of any frame styled "Dateline…". The Weston
// Democrat's inside header is one such frame reading "<date> — Page <number>",
// so its page number was erased. Now a frame with a page number in it gets
// only its date changed.
//
// The Exponent's front page has INSIDE boxes ("OPINION / Page A6") in the date
// style TodaysDateWeather, and the date was typed over them. Now a frame is
// filled only when what it holds is a date, or nothing.
//
//   npm test

const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const Module = require('node:module');

const { dateFill } = require('../plugin/wvnews-print/dateline-fill.js');

const OLD = 'Tuesday, June 13, 2023';

test('a frame holding only a date, or nothing, is replaced whole', () => {
  // The date frames in the papers' templates and snippets.
  const variables = ['Tuesday', 'June', '13', '2023'].map((shows, i) => ({ at: i, shows }));
  for (const text of ['\u0018', '\u0018, \u0018 \u0018, \u0018', '\u0018 - \u0018', '', ' ', ',  , ']) {
    assert.deepEqual(dateFill({ text }), { how: 'whole' }, JSON.stringify(text));
    assert.deepEqual(dateFill({ text, variables }), { how: 'whole' }, JSON.stringify(text));
  }
  for (const text of [OLD, 'TUESDAY, JUNE 13, 2023', 'June 13', 'Sat., Dec. 26, 2026', 'December 26th - 27th, 2026', 'Saturday\rDecember 26']) {
    assert.deepEqual(dateFill({ text }), { how: 'whole' }, text);
  }
});

test('a list of pages in a date style is left alone', () => {
  // Every one in the Exponent's front page and Sports snippets.
  for (const text of ['OPINION\rPage A6', 'COURT\rPage A3', 'NATION & WORLD\rPages A4, A7', 'TODAY IN HISTORY\rPage A2',
    'BON APPETIT!\rPage A4', ' ON TV, Page A2', ' LOCAL GAMES, Page A4', ' SCOREBOARD, Page A5']) {
    assert.deepEqual(dateFill({ text }), { how: 'leave' }, text);
  }
});

test('a date among other words is replaced on its own', () => {
  assert.deepEqual(dateFill({ text: `$2.00 | ${OLD}` }), { how: 'date', from: 8, to: 7 + OLD.length });
  assert.deepEqual(dateFill({ text: 'Clarksburg \u0018', variables: [{ at: 11, shows: OLD }] }), { how: 'date', from: 11, to: 11 });
});

test('other words and no date: left alone, for the report to name', () => {
  assert.deepEqual(dateFill({ text: 'DATE GOES HERE' }), { how: 'keep' });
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

function stamp(frames, editionDate = '2026-12-30') {
  const none = { length: 0, item: () => null };
  const doc = {
    textVariables: { itemByName: () => ({ isValid: false }), add: () => ({ variableOptions: {} }) },
    masterSpreads: { length: 1, item: () => ({ allPageItems: frames }) },
    pages: { length: 0, item: () => ({}) },
    sections: none,
    insertLabel() {},
  };
  const diag = [];
  stampFolio(doc, 'A3', { editionDate }, diag);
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

test("the Exponent's front page: the date is filled in and the page list stays", () => {
  const date = header([{ variable: 'Tuesday' }, ', ', { variable: 'June' }, ' ', { variable: '13' }, ', ', { variable: '2023' }]);
  const inside = ['OPINION\rPage A6', 'COURT\rPage A3', 'NATION & WORLD\rPages A4, A7'];
  const boxes = inside.map((text) => header([text], 'TodaysDateWeather'));
  assert.deepEqual(stamp([date, ...boxes]), []);
  assert.equal(date.reads(), 'Wednesday, December 30, 2026');
  assert.deepEqual(boxes.map((b) => b.reads()), inside);
});

test('words with no date in a date style: kept, and the report quotes them', () => {
  const frame = header(['DATE GOES HERE']);
  const diag = stamp([frame]);
  assert.equal(frame.reads(), 'DATE GOES HERE');
  assert.deepEqual(diag, ['DATE NOT FILLED IN — "DATE GOES HERE" on A3 is in a date style, and the plugin finds no date in it. Check the date on this page.']);
});

const SAT = 'Saturday, December 12, 2026';
const SUN = 'Sunday, December 13, 2026';

test('Weekend: both days are filled in, from variables or typed out', () => {
  const frames = [
    header([{ variable: SAT }, ' - ', { variable: SUN }]),
    header([`${SAT} - ${SUN}`]),
    header([{ variable: SAT }, ' - ', SUN]),
  ];
  assert.deepEqual(stamp(frames, '2026-12-26'), []);
  for (const f of frames) assert.equal(f.reads(), 'Saturday, December 26, 2026 - Sunday, December 27, 2026');
  stamp(frames, '2027-01-02'); // a second build finds both typed out
  for (const f of frames) assert.equal(f.reads(), 'Saturday, January 2, 2027 - Sunday, January 3, 2027');
});

test('Weekend: the second day runs over the end of a month or a year', () => {
  for (const [day, reads] of [
    ['2026-10-31', 'Saturday, October 31, 2026 - Sunday, November 1, 2026'],
    ['2022-12-31', 'Saturday, December 31, 2022 - Sunday, January 1, 2023'],
    ['2028-02-28', 'Monday, February 28, 2028 - Tuesday, February 29, 2028'],
  ]) {
    const frame = header([{ variable: SAT }, ' - ', { variable: SUN }]);
    stamp([frame], day);
    assert.equal(frame.reads(), reads);
  }
  // The old dates in the frame may straddle a year too.
  const old = header([{ variable: 'Saturday, December 31, 2022' }, ' - ', { variable: 'Sunday, January 1, 2023' }]);
  stamp([old], '2026-12-26');
  assert.equal(old.reads(), 'Saturday, December 26, 2026 - Sunday, December 27, 2026');
});

test('Weekend: a page number beside the two days is kept', () => {
  const frame = header(['Page ', { pageNumber: true }, ' — ', { variable: SAT }, ' - ', { variable: SUN }]);
  assert.deepEqual(stamp([frame], '2026-12-26'), []);
  assert.equal(frame.reads(), 'Page <n> — Saturday, December 26, 2026 - Sunday, December 27, 2026');
});

test('two dates that are not neighboring days are still filled as one', () => {
  for (const second of [SAT, 'Sunday, December 20, 2026']) {
    assert.deepEqual(dateFill({ text: '\u0018 - \u0018', variables: [{ at: 0, shows: SAT }, { at: 4, shows: second }] }), { how: 'whole' });
  }
});

test('State Journal: the week is filled in, and the rest of the header stays', () => {
  const front = header(['Month ##-##, 2025'], 'FOLIO');
  const inside = header(['www.statejournal.com\nMonth ##-##, 2026 • Page\u2008', { pageNumber: true }], 'THEME PAGE FOLIO');
  const others = ['Online', 'PRICE: $4.99', 'Page #'].map((t) => header([t], 'FOLIO'));
  assert.deepEqual(stamp([front, inside, ...others], '2026-12-21'), []);
  assert.equal(front.reads(), 'December 21-27, 2026');
  assert.equal(inside.reads(), 'www.statejournal.com\nDecember 21-27, 2026 • Page\u2008<n>');
  assert.deepEqual(others.map((f) => f.reads()), ['Online', 'PRICE: $4.99', 'Page #']);
  stamp([front, inside], '2027-01-11'); // a second build finds last issue's week
  assert.equal(front.reads(), 'January 11-17, 2027');
  assert.equal(inside.reads(), 'www.statejournal.com\nJanuary 11-17, 2027 • Page\u2008<n>');
});

test('State Journal: a week over the end of a month or a year, there and back', () => {
  const frame = header(['Month ##-##, 2025'], 'FOLIO');
  for (const [day, reads] of [
    ['2026-08-31', 'August 31-September 6, 2026'],
    ['2026-12-28', 'December 28, 2026-January 3, 2027'],
    ['2027-02-22', 'February 22-28, 2027'],
  ]) {
    stamp([frame], day);
    assert.equal(frame.reads(), reads);
  }
});

test('a week in a date style stays a week; other ranges are not one', () => {
  const frame = header(['DECEMBER 7-13, 2026']);
  stamp([frame], '2026-12-21');
  assert.equal(frame.reads(), 'December 21-27, 2026');
  for (const text of ['December 7-9, 2026', 'Pages 7-13, 2026', OLD]) {
    const folio = header([text], 'FOLIO');
    assert.deepEqual(stamp([folio]), []);
    assert.equal(folio.reads(), text);
  }
});

test('a week too long for its box is filled in, and the report says so', () => {
  const frame = header(['Month ##-##, 2025'], 'FOLIO');
  frame.parentStory.overflows = true;
  assert.deepEqual(stamp([frame], '2026-12-28'), ['DATE DOES NOT FIT — "December 28, 2026-January 3, 2027" on A3 is too long for its box. Make the box wider or shorten the date.']);
  assert.equal(frame.reads(), 'December 28, 2026-January 3, 2027');
});
