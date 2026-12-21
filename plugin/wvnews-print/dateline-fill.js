// How the edition date goes into a page header's date frame.
//
// A frame styled "Dateline…" used to have ALL its text replaced by the date.
// That is right for a frame holding nothing but the date. The Weston Democrat's
// inside header is one frame reading "<date> — Page <page number>", so filling
// in the date erased the page number (found 2026-12-21).
//
// The Exponent's front page has INSIDE boxes ("OPINION / Page A6") in a date
// style too, and the date was typed over them (found the same day).
//
// Now a frame that holds nothing but a date, or nothing at all, is replaced
// whole. In any other frame only the date is changed:
//   1. the text variables that show a date ("Tuesday, June 13, 2023", or one
//      each for month, day and year), first through last
//   2. else a date typed out in full
//   3. else nothing. A list of pages is meant to have no date. Any other frame
//      the caller reports, because an old date in print is worse than a line
//      in the build report
//
// ZERO REQUIRES, so the tests read it without InDesign.

const WEEKDAY = '(?:Sun|Mon|Tues|Wednes|Thurs|Fri|Satur)day';
const MONTH = '(?:January|February|March|April|May|June|July|August|September|October|November|December)';
const TYPED_DATE = new RegExp(`(?:${WEEKDAY},?\\s+)?${MONTH}\\s+\\d{1,2},?\\s+\\d{4}`, 'i');
// What a date variable shows: a weekday, a month, or a bare day or year.
const DATE_PART = new RegExp(`${WEEKDAY}|\\b${MONTH}\\b|^\\s*\\d{1,4}\\s*$`, 'i');
// The words a date is made of, short forms and numbers included.
const SHORT = 'Sun|Mon|Tues?|Wed|Thu(?:rs?)?|Fri|Sat|Jan|Feb|Mar|Apr|Jun|Jul|Aug|Sept?|Oct|Nov|Dec';
const DATE_WORD = new RegExp(`\\b(?:${WEEKDAY}|${MONTH}|${SHORT}|\\d{1,4}(?:st|nd|rd|th)?)\\b`, 'gi');
const PAGE_LIST = /\bpages?\s+[A-Z]?\d/i;

// Nothing in it but dates, punctuation and InDesign's markers. A price counts
// as something else.
const onlyDate = (text) => !/[\p{L}\p{N}\p{Sc}]/u.test(text.replace(DATE_WORD, ''));

// text:        the frame's text, one character per InDesign character
// pageNumbers: positions of the page-number markers in it
// variables:   [{ at, shows }], the text variables in it
// → { how: 'whole' }
//   { how: 'date', from, to }  both ends included
//   { how: 'leave' }           a list of pages, right as it is
//   { how: 'keep' }            no date found, to be reported
function dateFill({ text = '', pageNumbers = [], variables = [] } = {}) {
  if (!pageNumbers.length && onlyDate(String(text))) return { how: 'whole' };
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
  return { how: PAGE_LIST.test(text) ? 'leave' : 'keep' };
}

module.exports = { dateFill };
