// Facing pages: which two pages make a spread.
//
// The same rule as the website's Page Grid (wvnews-platform
// src/lib/page-spreads.js, #266), so the panel and the grid agree on what a
// spread is. A reader opening a section sees an even page on the left and the
// odd page after it on the right: A2|A3, A4|A5 … The front (A1) is a
// right-hand page with nothing facing it, and the back (A12 of a 12-pager) is a
// left-hand page with nothing facing it. Each section folds on its own, so B1
// is a new front rather than the page facing A12.
//
// facingUnits() is a straight port and must stay one: change the rule in both
// places or neither. tests/spread-pairs.test.js carries the platform's cases.
//
// Required only by app.js, which hands it to the Pages feature and view (see
// the rule in app.js's header). It requires nothing but color-placement.js,
// which sits beside it at the plugin root.

const { parseFolio } = require('./color-placement.js');

// pages: [{ folio, … }] in edition order.
// → [{ key, left: page|null, right: page|null }]
function facingUnits(pages) {
  const list = Array.isArray(pages) ? pages : [];
  const units = [];
  for (let i = 0; i < list.length; i++) {
    const page = list[i];
    const f = parseFolio(page && page.folio);
    if (!f) {
      // A folio we cannot read has no known side; show it on its own.
      units.push({ key: `u${i}`, left: page, right: null });
      continue;
    }
    if (f.num % 2 === 0) {
      const next = list[i + 1];
      const n = parseFolio(next && next.folio);
      if (n && n.section === f.section && n.num === f.num + 1) {
        units.push({ key: `${page.folio}-${next.folio}`, left: page, right: next });
        i++;
        continue;
      }
      units.push({ key: String(page.folio), left: page, right: null });
    } else {
      units.push({ key: String(page.folio), left: null, right: page });
    }
  }
  return units;
}

// Section, then page number. Pages never pair across sections, so the order
// sections come in does not change any pair. Unreadable folios go last.
function inEditionOrder(pages) {
  return pages
    .map((page, i) => ({ page, i, f: parseFolio(page && page.folio) }))
    .sort((a, b) => {
      if (!a.f || !b.f) return (a.f ? 0 : 1) - (b.f ? 0 : 1) || a.i - b.i;
      if (a.f.section !== b.f.section) return a.f.section < b.f.section ? -1 : 1;
      return a.f.num - b.f.num || a.i - b.i;
    })
    .map((x) => x.page);
}

// The spread a folio belongs to, or null if it stands alone: a front, a back
// page, a page whose partner is not in the edition, or a folio that cannot be
// read. Either half finds the same spread.
//
// pages: the edition's pages, [{ folio, … }], in any order.
// → { key: 'A2-A3', left: 'A2', right: 'A3' } | null, the folios as the
//   edition spells them.
function spreadFor(pages, folio) {
  const want = parseFolio(folio);
  if (!want || !Array.isArray(pages)) return null;
  const same = (page) => {
    const f = parseFolio(page && page.folio);
    return !!f && f.section === want.section && f.num === want.num;
  };
  for (const u of facingUnits(inEditionOrder(pages))) {
    if (u.left && u.right && (same(u.left) || same(u.right))) {
      return { key: u.key, left: u.left.folio, right: u.right.folio };
    }
  }
  return null;
}

// The whole edition as one run of pages, for a paper made as one document
// (DESIGN-spread-documents.md §10): every page in edition order, and which of
// them face each other in it. Null for fewer than two pages.
//
// pages: the edition's pages, [{ folio, … }], in any order.
// → { key: 'A1-A12', folios: ['A1', …, 'A12'],
//     facings: [['A1'], ['A2', 'A3'], …, ['A12']] }
function editionRun(pages) {
  const list = inEditionOrder((Array.isArray(pages) ? pages : []).filter((p) => p && p.folio));
  if (list.length < 2) return null;
  const facings = facingUnits(list).map((u) => [u.left, u.right].filter(Boolean).map((p) => String(p.folio)));
  const folios = facings.flat();
  return { key: `${folios[0]}-${folios[folios.length - 1]}`, folios, facings };
}

module.exports = { facingUnits, spreadFor, editionRun };
