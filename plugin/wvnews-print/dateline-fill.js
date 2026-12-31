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
// The Exponent's Weekend edition prints both its days, "Saturday, December 12,
// 2026 - Sunday, December 13, 2026", and lost the second one (found
// 2026-12-24). A frame showing two full dates, one the day after the other,
// has each filled on its own.
//
// The State Journal prints the week it covers, "December 21-27, 2026", and its
// snippets hold "Month ##-##, 2025" for it. Seven days, first through last, or
// that placeholder, is filled as a week starting on the edition date (added
// 2026-12-31).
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

const DAY_MS = 24 * 60 * 60 * 1000;
const dayOf = (shows) => Date.parse(`${shows.replace(new RegExp(`^\\s*${WEEKDAY},?\\s+`, 'i'), '').trim()} UTC`);

// The two full dates in a frame, typed or shown by one variable each, when the
// second is the day after the first. Otherwise null: a date made of a variable
// for each part, or two dates that are not neighbors, is filled as one.
function twoDays(text, variables) {
  const dates = [...text.matchAll(new RegExp(TYPED_DATE.source, 'gi'))]
    .map((m) => ({ from: m.index, to: m.index + m[0].length - 1, shows: m[0] }));
  for (const v of variables) {
    const shows = String(v.shows || '');
    const m = shows.match(TYPED_DATE);
    if (m && m[0] === shows.trim()) dates.push({ from: v.at, to: v.at, shows });
  }
  if (dates.length !== 2) return null;
  dates.sort((a, b) => a.from - b.from);
  if (dayOf(dates[1].shows) - dayOf(dates[0].shows) !== DAY_MS) return null;
  return dates.map(({ from, to }) => ({ from, to }));
}

// A week as printed: "December 21-27, 2026", "August 31-September 6, 2026",
// "December 28, 2026-January 3, 2027", or the placeholder "Month ##-##, 2025".
const WEEK_RANGE = new RegExp(`\\b(${MONTH}|Month)\\s+(\\d{1,2}|##)(?:,?\\s+(\\d{4}))?\\s*[-\u2013\u2014]\\s*(?:(${MONTH}|Month)\\s+)?(\\d{1,2}|##),?\\s+(\\d{4}|####)(?!\\d)`, 'i');

// Where the week is in a frame's text, both ends included, or null. Dates that
// are not seven days are some other range, and are not a week.
function weekRange(text) {
  const m = String(text).match(WEEK_RANGE);
  if (!m) return null;
  const [all, month, first, firstYear, lastMonth, last, year] = m;
  const at = { from: m.index, to: m.index + all.length - 1 };
  if (first === '##' && last === '##') return at;
  const end = Date.parse(`${lastMonth || month} ${last}, ${year} UTC`);
  const start = Date.parse(`${month} ${first}, ${firstYear || year} UTC`);
  return end - start === 6 * DAY_MS ? at : null;
}

// The week starting on a day (a Date at midnight UTC), as the paper prints it.
function weekText(start) {
  const end = new Date(start.getTime() + 6 * DAY_MS);
  const month = (d) => d.toLocaleDateString('en-US', { month: 'long', timeZone: 'UTC' });
  const [y1, y2] = [start.getUTCFullYear(), end.getUTCFullYear()];
  const from = `${month(start)} ${start.getUTCDate()}${y1 === y2 ? '' : `, ${y1}`}`;
  const to = `${month(start) === month(end) ? '' : `${month(end)} `}${end.getUTCDate()}`;
  return `${from}-${to}, ${y2}`;
}

// text:        the frame's text, one character per InDesign character
// pageNumbers: positions of the page-number markers in it
// variables:   [{ at, shows }], the text variables in it
// → { how: 'week', from, to }  a week, both ends included
//   { how: 'dates', first, second }  two days in a row, each { from, to }
//   { how: 'whole' }
//   { how: 'date', from, to }  both ends included
//   { how: 'leave' }           a list of pages, right as it is
//   { how: 'keep' }            no date found, to be reported
function dateFill({ text = '', pageNumbers = [], variables = [] } = {}) {
  const week = weekRange(text);
  if (week) return { how: 'week', ...week };
  const pair = twoDays(String(text), variables);
  if (pair) return { how: 'dates', first: pair[0], second: pair[1] };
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

module.exports = { dateFill, weekRange, weekText };
