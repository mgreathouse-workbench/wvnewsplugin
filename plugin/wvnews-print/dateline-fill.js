// How the edition date goes into a page header's date frame.
//
// A frame styled "Dateline…" used to have ALL its text replaced by the date.
// That is right for a frame holding nothing but the date. The Weston Democrat's
// inside header is one frame reading "<date> — Page <page number>", so filling
// in the date erased the page number (found 2026-12-21).
//
// Now a frame that also carries the page number gets only its date changed:
//   1. the text variables that show a date ("Tuesday, June 13, 2023", or one
//      each for month, day and year), first through last
//   2. else a date typed out in full
//   3. else nothing: the caller reports it, because an old date in print is
//      worse than a line in the build report
//
// ZERO REQUIRES, so the tests read it without InDesign.

const WEEKDAY = '(?:Sun|Mon|Tues|Wednes|Thurs|Fri|Satur)day';
const MONTH = '(?:January|February|March|April|May|June|July|August|September|October|November|December)';
const TYPED_DATE = new RegExp(`(?:${WEEKDAY},?\\s+)?${MONTH}\\s+\\d{1,2},?\\s+\\d{4}`, 'i');
// What a date variable shows: a weekday, a month, or a bare day or year.
const DATE_PART = new RegExp(`${WEEKDAY}|\\b${MONTH}\\b|^\\s*\\d{1,4}\\s*$`, 'i');

// text:        the frame's text, one character per InDesign character
// pageNumbers: positions of the page-number markers in it
// variables:   [{ at, shows }], the text variables in it
// → { how: 'whole' } | { how: 'date', from, to } (both ends included) | { how: 'keep' }
function dateFill({ text = '', pageNumbers = [], variables = [] } = {}) {
  if (!pageNumbers.length) return { how: 'whole' };
  const clear = (from, to) => !pageNumbers.some((n) => n >= from && n <= to);
  const at = variables.filter((v) => DATE_PART.test(String(v.shows || ''))).map((v) => v.at);
  if (at.length) {
    const from = Math.min(...at);
    const to = Math.max(...at);
    if (clear(from, to)) return { how: 'date', from, to };
  }
  const typed = String(text).match(TYPED_DATE);
  if (typed) {
    const from = typed.index;
    const to = from + typed[0].length - 1;
    if (clear(from, to)) return { how: 'date', from, to };
  }
  return { how: 'keep' };
}

module.exports = { dateFill };
