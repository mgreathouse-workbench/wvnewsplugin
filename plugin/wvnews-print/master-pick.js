// Which master spread a built page gets.
//
// A section opener (A1, B1 …) wants the template's "A-Front Page" master and
// every other page its "B-Inside Pages" master. Most templates name them that
// way. Some do not — YBB2026 and WD_Factbook2026 have no "B-Inside Pages", and
// Modular_Standard2026 serves dozens of special publications — and the old
// match took the FIRST master that passed ANY test, so an "A-…" master listed
// before a real "Front Page" won by its letter alone (Michael 2026-12-17).
//
// Now every master is weighed and the most specific match wins:
//   1. the exact name ("A-Front Page")
//   2. the same name under another letter ("C-Front Page")
//   3. a name that says what it is: "Front"/"Cover"/"Opener" for an opener,
//      "Inside"/"Interior" for the rest
//   4. the letter alone: A- for an opener, B- for the rest — a guess, which
//      the build report says out loud so a wrong master is caught on the
//      first page, not at the press.
//
// ZERO REQUIRES, so the tests read it without InDesign.

const OPENER_MASTER_NAME = 'A-Front Page';
const INSIDE_MASTER_NAME = 'B-Inside Pages';

const OPENER_WORDS = /\b(front|cover|opener)\b/i;
const INSIDE_WORDS = /\b(inside|interior)\b/i;

// The base name InDesign shows after the letter: "Front Page" of "A-Front Page".
function baseOf(name) {
  return String(name || '').replace(/^[A-Za-z0-9]{1,4}-/, '');
}

// masters: [{ name, baseName?, prefix? }] in the template's order.
// wanted:  OPENER_MASTER_NAME or INSIDE_MASTER_NAME.
// → { index, how: 'exact'|'name'|'words'|'letter', guess } or null.
function chooseMaster(masters, wanted) {
  const list = (Array.isArray(masters) ? masters : []).map((m, index) => ({
    index,
    name: String((m && m.name) || ''),
    base: String((m && m.baseName) || baseOf(m && m.name)),
    prefix: String((m && m.prefix) || (String((m && m.name) || '').match(/^([A-Za-z0-9]{1,4})-/) || [])[1] || ''),
  }));
  const opener = wanted === OPENER_MASTER_NAME;
  const wantedBase = baseOf(wanted);
  const pick = (how, test) => {
    const m = list.find(test);
    return m ? { index: m.index, how, guess: how === 'letter' } : null;
  };
  return pick('exact', (m) => m.name === wanted)
    || pick('name', (m) => m.base === wantedBase || m.base === wanted)
    || pick('words', (m) => (opener
      ? OPENER_WORDS.test(m.base)
      : INSIDE_WORDS.test(m.base) && !OPENER_WORDS.test(m.base)))
    || pick('letter', (m) => m.prefix.toUpperCase() === (opener ? 'A' : 'B'));
}

module.exports = { OPENER_MASTER_NAME, INSIDE_MASTER_NAME, chooseMaster, baseOf };
