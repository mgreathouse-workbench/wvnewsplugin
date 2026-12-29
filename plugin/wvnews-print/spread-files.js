// Spread documents in InDesign: join a run of page files into one document,
// and split it back into the page files (DESIGN-spread-documents.md §3.1,
// §3.3, §5.2 and §10.3).
//
// A run is a facing pair (A2|A3) or every page of an edition (YBB, A1–A12).
// The page files stay the source of truth: each download is written to the
// page's usual temp file and left closed. The run document starts as a copy
// of the first page file, so it keeps every style, swatch, parent and text
// variable, and the other pages' spreads are duplicated in.
//
// The split never builds a page from scratch. It works on a copy of the
// saved run document, so the designer's window is never changed: the liner
// story is cut there (§10.3), and for each page the spread holding it is
// duplicated into the page's own file, then the facing page, its pasteboard
// items and the file's old page are removed. Everything the page file holds
// besides its page (sections, labels, styles, the zero point) stays as it
// was. Items across the gutter are copied onto the facing page as well.
//
// indesign.js builds this with its own helpers and re-exports the two calls.
// It requires nothing local itself, so dev/check-spread-files.idjs can load it
// inside InDesign and run it on copies of real pages.

const FOLIO_KEY = 'wvnews.spread.folio';   // each page of a run document: its folio
const PB_KEY = 'wvnews.spread.pb';         // pasteboard items: 'folio|x|y' from that page
const SPREAD_KEY = 'wvnews.spread';        // the run document: what it was opened as
const LINER_LABEL = 'classified-body';

const WORD_CHAR = /[A-Za-z0-9]/;

// ── Pure helpers (tested in node) ──────────────────────────────────────

// Which page an untagged pasteboard item belongs to: the page on its spread
// whose middle is nearest the item's middle. `pages` is [{ folio, left, right }]
// in spread coordinates.
function nearestFolio(pages, left, right) {
  const mid = (left + right) / 2;
  let best = null;
  for (const p of pages) {
    const d = Math.abs((p.left + p.right) / 2 - mid);
    if (!best || d < best.d) best = { folio: p.folio, d };
  }
  return best ? best.folio : null;
}

// Do two layouts match: [['A1'], ['A2', 'A3'], …]?
function sameLayout(a, b) {
  return JSON.stringify(a) === JSON.stringify(b);
}

function layoutText(layout) {
  return layout.map((s) => s.join('|')).join(' · ');
}

// The text that shows a story in a message: its start, on one line.
function excerpt(text, n = 40) {
  return String(text || '').replace(/[\r\n\t]+/g, ' ').replace(/\s+/g, ' ').trim().slice(0, n);
}

// ── The factory ────────────────────────────────────────────────────────

function spreadFiles({ host, tempFolder, cloudPageTempName, previewOf = async () => null, trace = () => {} }) {
  const binary = () => require('uxp').storage.formats.binary;
  const str = (v) => { try { return String(v); } catch { return ''; } };
  // UXP enums are objects: `===` between two reads of the same value is false.
  const isEnum = (v, e) => str(v) === str(e);

  // ── Files ──

  async function writeBytes(folder, name, bytes) {
    const f = await folder.createFile(name, { overwrite: true });
    await f.write(bytes, { format: binary() });
    return f;
  }
  async function readBytes(folder, name) {
    const e = await folder.getEntry(name);
    return e.read({ format: binary() });
  }
  async function removeFile(folder, name) {
    try { const e = await folder.getEntry(name); await e.delete(); } catch { /* not there */ }
  }
  const byteLength = (b) => (b && (b.byteLength ?? b.length)) ?? null;

  // ── Documents ──

  function openDocNamed(name) {
    const app = host().app;
    try {
      for (let i = 0; i < app.documents.length; i++) {
        const d = app.documents.item(i);
        try { if (str(d.name) === name) return d; } catch { /* skip */ }
      }
    } catch { /* none open */ }
    return null;
  }
  function openHidden(entry) {
    const id = host();
    if (openDocNamed(entry.name)) throw new Error(`${entry.name} is already open in InDesign. Close it, then try again.`);
    try { return id.app.open(entry, false); }
    catch (e1) {
      try { return id.app.open(entry.nativePath, false); }
      catch (e2) { throw new Error(`Could not open ${entry.name}: ${e2.message || e1.message}`); }
    }
  }
  const sleep = (ms) => new Promise((res) => setTimeout(res, ms));
  const isOpen = (doc) => { try { return !!doc && doc.isValid; } catch { return false; } };
  async function until(test, ms = 10000) {
    for (const end = Date.now() + ms; Date.now() < end;) {
      if (test()) return true;
      await sleep(25);
    }
    return test();
  }

  // Close without saving, and wait until it is gone. With more than one
  // document open, close() returns at once and InDesign closes the document
  // a moment later. Opening the same file in that moment hands back the
  // closing document, which then vanishes. Never throws: it runs in
  // `finally` blocks.
  async function closeNoSave(doc) {
    if (!isOpen(doc)) return;
    const id = host();
    let name = '';
    try { name = str(doc.name); } catch { /* gone */ }
    try { doc.close(id.SaveOptions.NO); }
    catch (e) { trace(`could not close ${name}: ${e.message || e}`); return; }
    if (!(await until(() => !isOpen(doc)))) trace(`${name} was still open 10s after closing`);
  }
  // Save, and wait until InDesign says it is saved.
  async function save(doc) {
    await doc.save();
    let name = '';
    try { name = str(doc.name); } catch { /* gone */ }
    if (!(await until(() => { try { return !doc.modified; } catch { return true; } }))) {
      throw new Error(`${name} was not saved`);
    }
  }
  // Time each step for dev/check-spread-files.idjs.
  function timed(name, fn) {
    const t = Date.now();
    const done = () => trace(name, Date.now() - t);
    const v = fn();
    if (v && typeof v.then === 'function') return v.then((x) => { done(); return x; });
    done();
    return v;
  }
  const list = (coll) => {
    if (!coll) return [];
    if (Array.isArray(coll)) return coll;
    const out = [];
    for (let i = 0; i < coll.length; i++) out.push(coll.item(i));
    return out;
  };

  // Points and spread origin while `fn` runs, then the document's own back.
  // Positions are compared across documents and pages, so both have to be
  // in the same units from the same origin.
  function withPoints(doc, fn) {
    const id = host();
    const vp = doc.viewPreferences;
    const was = [vp.horizontalMeasurementUnits, vp.verticalMeasurementUnits, vp.rulerOrigin];
    vp.horizontalMeasurementUnits = id.MeasurementUnits.POINTS;
    vp.verticalMeasurementUnits = id.MeasurementUnits.POINTS;
    vp.rulerOrigin = id.RulerOrigin.SPREAD_ORIGIN;
    try { return fn(); }
    finally {
      try {
        vp.horizontalMeasurementUnits = was[0];
        vp.verticalMeasurementUnits = was[1];
        vp.rulerOrigin = was[2];
      } catch { /* leave it */ }
    }
  }

  // Unlock every layer of a document; returns the call that puts them back.
  function unlockLayers(doc) {
    const layers = list(doc.layers);
    const was = layers.map((l) => { try { return l.locked; } catch { return false; } });
    for (const l of layers) { try { l.locked = false; } catch { /* skip */ } }
    return () => layers.forEach((l, i) => { try { l.locked = was[i]; } catch { /* skip */ } });
  }

  const folioOfPage = (page) => { try { return page.extractLabel(FOLIO_KEY) || ''; } catch { return ''; } };
  function pageByFolio(doc, folio) {
    for (const p of list(doc.pages)) if (folioOfPage(p) === folio) return p;
    return null;
  }
  function parentPageOf(it) {
    try { if (it.parentPage) return it.parentPage; } catch { /* a text path, or on the pasteboard */ }
    try { if (it.parent && it.parent.parentPage) return it.parent.parentPage; } catch { /* none */ }
    return null;
  }
  function pasteboardItems(spread) {
    return list(spread.pageItems).filter((it) => !parentPageOf(it));
  }
  // [top, left] of an item relative to its page's top-left.
  function relTo(page, gb) {
    const pb = page.bounds;
    return [gb[0] - pb[0], gb[1] - pb[1]];
  }
  function itemName(it) {
    let n = '';
    try { n = it.label || ''; } catch { /* none */ }
    if (!n) { try { n = it.name || ''; } catch { /* none */ } }
    if (!n) { try { n = it.constructorName || 'item'; } catch { n = 'item'; } }
    return excerpt(n, 60);
  }
  function layoutOf(doc) {
    return list(doc.spreads).map((s) => list(s.pages).map(folioOfPage));
  }

  // Tag a page document's pasteboard items with the page and where they sat,
  // so the split can give each back to its own page (§5.2 point 4).
  function tagPasteboard(doc, folio) {
    withPoints(doc, () => {
      const page = doc.pages.item(0);
      for (const s of list(doc.spreads)) {
        for (const it of pasteboardItems(s)) {
          const [y, x] = relTo(page, it.geometricBounds);
          it.insertLabel(PB_KEY, `${folio}|${x}|${y}`);
        }
      }
    });
  }

  // ── Assemble ───────────────────────────────────────────────────────

  // → { tempPath, fileName, pages: { [folio]: { tempPath, fileName, bytes } } }
  async function assembleSpread({ editionId, key, pages, facings, label, show = true }) {
    const id = host();
    if (!Array.isArray(pages) || pages.length < 2) throw new Error('a spread needs at least two pages');
    const folder = await tempFolder();
    const fileName = cloudPageTempName(editionId, key);
    const names = pages.map((p) => cloudPageTempName(editionId, p.folio));
    const busy = [fileName, ...names].filter((n) => openDocNamed(n));
    if (busy.length) {
      throw new Error(`${busy.join(', ')} ${busy.length > 1 ? 'are' : 'is'} already open in InDesign. `
        + `Close ${busy.length > 1 ? 'them' : 'it'}, then try again.`);
    }

    // Each download to its page's own temp file, closed and untouched: the
    // split builds each page back inside these.
    const made = { tempPath: null, fileName, pages: {} };
    for (let i = 0; i < pages.length; i++) {
      const f = await writeBytes(folder, names[i], pages[i].arrayBuffer);
      made.pages[pages[i].folio] = { tempPath: f.nativePath, fileName: names[i], bytes: byteLength(pages[i].arrayBuffer) };
    }

    const entry = await writeBytes(folder, fileName, pages[0].arrayBuffer);
    made.tempPath = entry.nativePath;
    let doc = null;
    let src = null;
    try {
      doc = openHidden(entry);
      doc.pages.item(0).insertLabel(FOLIO_KEY, pages[0].folio);
      tagPasteboard(doc, pages[0].folio);
      doc.documentPreferences.facingPages = true;
      for (let i = 1; i < pages.length; i++) {
        src = openHidden(await folder.getEntry(names[i]));
        src.pages.item(0).insertLabel(FOLIO_KEY, pages[i].folio);
        tagPasteboard(src, pages[i].folio);
        src.spreads.item(0).duplicate(id.LocationOptions.AT_END, doc);
        await closeNoSave(src);
        src = null;
      }
      // Each page arrives on its own spread. Put facing pages together.
      for (const group of facings) {
        if (group.length !== 2) continue;
        const L = pageByFolio(doc, group[0]);
        const R = pageByFolio(doc, group[1]);
        if (!L || !R) throw new Error(`${L ? group[1] : group[0]} did not come into the document`);
        L.parent.allowPageShuffle = false;
        R.move(id.LocationOptions.AFTER, L);
      }
      const got = layoutOf(doc);
      if (!sameLayout(got, facings)) {
        throw new Error(`the pages came together as ${layoutText(got)}, not ${layoutText(facings)}`);
      }
      // Nothing reshuffles them from here on, whatever the designer adds.
      for (const s of list(doc.spreads)) { try { s.allowPageShuffle = false; } catch { /* keep going */ } }
      // The copy says it is the first page. It is the run now.
      doc.insertLabel('wvnews-folio', '');
      doc.insertLabel(SPREAD_KEY, JSON.stringify(label || { editionId, key, folios: pages.map((p) => p.folio), facings }));
      // Placement adds page.bounds to its offsets, which lands on the right
      // page only under spread origin (§6.4).
      doc.viewPreferences.rulerOrigin = id.RulerOrigin.SPREAD_ORIGIN;
      await save(doc);
      if (show) doc.windows.add();
      else await closeNoSave(doc);
      return made;
    } catch (err) {
      await closeNoSave(src);
      await closeNoSave(doc);
      await removeFile(folder, fileName);
      throw err;
    }
  }

  // ── Check before splitting ─────────────────────────────────────────

  // Each page's folio, by page, after checking the document still holds
  // exactly the pages it opened with.
  function checkPages(doc, folios, noun) {
    const seen = {};
    for (const p of list(doc.pages)) {
      const f = folioOfPage(p);
      if (!f || !folios.includes(f)) {
        throw new Error(`Page ${str(p.name)} was not in the ${noun} when it opened, and it has no page file to go back to. `
          + 'Move anything on it onto another page, delete it, then check in again.');
      }
      if (seen[f]) throw new Error(`${f} is in the ${noun} twice. Delete the copy, then check in again.`);
      seen[f] = true;
    }
    const gone = folios.filter((f) => !seen[f]);
    if (gone.length) {
      throw new Error(`${gone.join(', ')} ${gone.length > 1 ? 'are' : 'is'} no longer in the ${noun}. `
        + 'Undo the delete, or close it without saving and open it again.');
    }
  }

  const isLinerFrame = (f) => {
    try {
      if (str(f.constructorName) !== 'TextFrame') return false;
      return f.label === LINER_LABEL || f.name === LINER_LABEL;
    } catch { return false; }
  };

  // Stories whose frames sit on more than one page (or a page and the
  // pasteboard). The liner story is cut when `cutLiners` is set; any other is
  // refused (decisions 5 and 15).
  //
  // A refused story says where it is, so the designer can find it in a
  // document of 16 pages (Krista, 2026-12-21: "A story runs across a page
  // edge in the A1–A16 document" and nothing to say which):
  //   { text: its first words, pages: its pages in thread order, '' for the
  //     pasteboard, unlabelled: when it is otherwise the liners, the pages
  //     whose liner box has no classified-body label }
  function storiesAcross(doc, cutLiners) {
    const threadsAcross = [];
    const liners = [];
    for (const story of list(doc.stories)) {
      let frames;
      try { frames = list(story.textContainers); } catch { continue; }
      if (frames.length < 2) continue;
      const places = frames.map((f) => { const p = parentPageOf(f); return p ? folioOfPage(p) : ''; });
      if (new Set(places).size < 2) continue;
      const labelled = frames.map(isLinerFrame);
      if (cutLiners && labelled.every(Boolean) && places.every(Boolean)) { liners.push({ story, frames, places }); continue; }
      const unlabelled = cutLiners && labelled.some(Boolean)
        ? [...new Set(places.filter((f, i) => !labelled[i]))]
        : [];
      threadsAcross.push({ text: excerpt(story.contents), pages: [...new Set(places)], unlabelled });
    }
    return { threadsAcross, liners };
  }

  // How many listings of a liner story do not fit: paragraphs that end past
  // the last character any frame shows.
  function oversetListings(story, frames) {
    let over = false;
    try { over = !!story.overflows; } catch { over = false; }
    if (!over) return 0;
    let lastShown = -1;
    for (const f of frames) {
      const n = f.characters.length;
      if (n) lastShown = Math.max(lastShown, f.characters.item(n - 1).index);
    }
    const paras = story.paragraphs;
    let count = 0;
    for (let i = paras.length - 1; i >= 0; i--) {
      const p = paras.item(i);
      const n = p.characters.length;
      if (!n) continue;
      if (p.characters.item(n - 1).index <= lastShown) break;
      if (excerpt(p.contents)) count++;
    }
    return count;   // only empty returns left over: nothing is lost
  }

  // Pages with more than one frame of the story (decision 16).
  function doubledPages(places) {
    const n = {};
    for (const f of places) n[f] = (n[f] || 0) + 1;
    return Object.keys(n).filter((f) => n[f] > 1);
  }

  // ── The liner cut (§10.3) ──────────────────────────────────────────

  // Cut a liner story at every page edge: duplicate each frame in place (the
  // duplicate holds exactly the text that frame showed), then remove the
  // threaded originals. A listing cut in two keeps how it looked: the first
  // half's last line stays justified, its border stays open at the cut, a
  // hyphen at the cut stays, and the second half starts where the line
  // would have.
  //
  // A piece is set afresh once it is a story of its own, and InDesign does
  // not always set a long chain the way it would set the same text afresh:
  // which composition a chain holds depends on how it was edited (found
  // 2026-12-18 with Marketplace liners on a copy of YBB; see
  // DESIGN-spread-documents.md §10.3). Lines can sit a fraction of a point
  // apart, and a blank line can move into a sliver beside an ad. So a piece
  // can need more room than its frame showed: that page is reported, so the
  // split is refused rather than dropping its last lines.
  // → { continued: folios where a listing continues onto the next page,
  //     overflowed: folios whose piece does not fit its frame }
  function cutLinerStory(story, frames) {
    const id = host();
    const chars = story.characters;
    const total = chars.length;
    // A special character reads back as its name ("DISCRETIONARY_HYPHEN"),
    // not as text, so only a one-letter string counts as part of a word.
    const at = (i) => (i >= 0 && i < total ? chars.item(i).contents : '');
    const isReturn = (i) => at(i) === '\r';
    const isWord = (i) => { const c = at(i); return typeof c === 'string' && c.length === 1 && WORD_CHAR.test(c); };
    const isSoftHyphen = (i) => typeof at(i) !== 'string' && str(at(i)) === 'DISCRETIONARY_HYPHEN';
    const plan = frames.map((f) => {
      const n = f.characters.length;
      const span = n ? [f.characters.item(0).index, f.characters.item(n - 1).index] : null;
      const startsMid = !!span && span[0] > 0 && !isReturn(span[0] - 1);
      const endsMid = !!span && span[1] < total - 1 && !isReturn(span[1]);
      const midWord = endsMid && (isWord(span[1]) || isSoftHyphen(span[1])) && isWord(span[1] + 1);
      return { frame: f, span, startsMid, endsMid, midWord };
    });
    const continued = [];
    const overflowed = [];
    for (const c of plan) {
      const d = c.frame.duplicate();
      const ds = d.parentStory;
      const n = ds.characters.length;
      // The spike's duplicates held only their own text. Were a build to give
      // a duplicate the whole story, trim it to the frame's part.
      if (!c.span) { if (n) ds.contents = ''; }
      else if (n === total && total !== c.span[1] - c.span[0] + 1) {
        if (c.span[1] < total - 1) ds.characters.itemByRange(c.span[1] + 1, total - 1).remove();
        if (c.span[0] > 0) ds.characters.itemByRange(0, c.span[0] - 1).remove();
      }
      const m = ds.characters.length;
      if (m && ds.characters.item(m - 1).contents === '\r') ds.characters.item(m - 1).remove();
      const paras = ds.paragraphs;
      if (c.endsMid && paras.length) {
        const last = paras.item(paras.length - 1);
        if (isEnum(last.justification, id.Justification.LEFT_JUSTIFIED)) last.justification = id.Justification.FULLY_JUSTIFIED;
        if (last.paragraphBorderOn) last.paragraphBorderBottomLineWeight = 0;
        try { if (last.ruleBelow) last.ruleBelow = false; } catch { /* not set */ }
        if (c.midWord) ds.insertionPoints.item(ds.insertionPoints.length - 1).contents = '-';
        const p = parentPageOf(c.frame);
        continued.push(p ? folioOfPage(p) : '');
      }
      if (c.startsMid && paras.length) {
        const first = paras.item(0);
        first.spaceBefore = 0;
        if (first.paragraphBorderOn) first.paragraphBorderTopLineWeight = 0;
        try { if (first.firstLineIndent) first.firstLineIndent = 0; } catch { /* not set */ }
        try { if (first.ruleAbove) first.ruleAbove = false; } catch { /* not set */ }
        try { if (first.dropCapLines) first.dropCapLines = 0; } catch { /* not set */ }
      }
      let over = false;
      try { over = !!d.overflows; } catch { over = false; }
      if (over) { const p = parentPageOf(c.frame); overflowed.push(p ? folioOfPage(p) : ''); }
    }
    for (let k = frames.length - 1; k >= 0; k--) frames[k].remove();
    return { continued: continued.filter(Boolean), overflowed: overflowed.map((f) => f || 'a page') };
  }

  // ── Split ──────────────────────────────────────────────────────────

  // Items on one page of a facing pair that reach across the spine onto the
  // other. → [{ item, from, to }]
  function gutterItemsOf(doc) {
    const out = [];
    for (const s of list(doc.spreads)) {
      const P = list(s.pages);
      if (P.length !== 2) continue;
      const spine = P[0].bounds[3];
      for (let k = 0; k < 2; k++) {
        for (const it of list(P[k].pageItems)) {
          const gb = it.geometricBounds;
          if (gb[1] < spine - 0.01 && gb[3] > spine + 0.01) {
            out.push({ item: it, from: folioOfPage(P[k]), to: folioOfPage(P[1 - k]) });
          }
        }
      }
    }
    return out;
  }

  // Tag the pasteboard items the designer added in the run document: each
  // goes with the page nearest it on its spread.
  function tagNewPasteboard(doc) {
    for (const s of list(doc.spreads)) {
      const pages = list(s.pages).map((p) => ({ page: p, folio: folioOfPage(p), left: p.bounds[1], right: p.bounds[3] }));
      for (const it of pasteboardItems(s)) {
        let tag = '';
        try { tag = it.extractLabel(PB_KEY); } catch { /* none */ }
        if (tag) continue;
        const gb = it.geometricBounds;
        const folio = nearestFolio(pages, gb[1], gb[3]);
        const page = pages.find((p) => p.folio === folio).page;
        const [y, x] = relTo(page, gb);
        it.insertLabel(PB_KEY, `${folio}|${x}|${y}`);
      }
    }
  }

  // Put `folio`'s page from the cut run document into the page's own file,
  // in place of its old page: duplicate the spread it is on, then remove the
  // facing page, its pasteboard items and the file's old page.
  function replacePage(work, file, folio) {
    const id = host();
    const restore = unlockLayers(file);
    try {
      const shuffle = file.spreads.item(0).allowPageShuffle;
      pageByFolio(work, folio).parent.duplicate(id.LocationOptions.AT_END, file);
      const P = list(file.pages);
      for (let i = P.length - 1; i >= 0; i--) if (folioOfPage(P[i]) !== folio) P[i].remove();
      if (file.pages.length !== 1 || file.spreads.length !== 1) {
        throw new Error(`${folio}'s file came out with ${file.pages.length} pages on ${file.spreads.length} spreads`);
      }
      for (const it of pasteboardItems(file.spreads.item(0))) {
        let tag = '';
        try { tag = it.extractLabel(PB_KEY); } catch { /* none */ }
        if (tag && tag.split('|')[0] !== folio) { try { it.locked = false; } catch { /* skip */ } it.remove(); }
      }
      try { file.spreads.item(0).allowPageShuffle = shuffle; } catch { /* leave it */ }
      putPasteboardBack(file);
    } finally { restore(); }
  }

  // Each pasteboard item back where it sat beside its page, tags cleared.
  function putPasteboardBack(file) {
    withPoints(file, () => {
      const page = file.pages.item(0);
      for (const s of list(file.spreads)) {
        for (const it of pasteboardItems(s)) {
          let tag = '';
          try { tag = it.extractLabel(PB_KEY); } catch { /* none */ }
          if (!tag) continue;
          const bits = tag.split('|');
          const [y, x] = relTo(page, it.geometricBounds);
          const dx = Number(bits[1]) - x;
          const dy = Number(bits[2]) - y;
          if (Math.abs(dx) > 0.01 || Math.abs(dy) > 0.01) {
            const was = it.locked;
            if (was) it.locked = false;
            it.move(undefined, [dx, dy]);
            if (was) it.locked = true;
          }
          it.insertLabel(PB_KEY, '');
        }
      }
      page.insertLabel(FOLIO_KEY, '');
    });
  }

  // Copy the facing page's gutter items onto this page, where they sat
  // relative to it, so they print on both (§5.2 point 3).
  function copyGutterItems(work, file, folio, gutter) {
    const mine = gutter.filter((g) => g.to === folio);
    if (!mine.length) return;
    withPoints(work, () => withPoints(file, () => {
      const restoreFile = unlockLayers(file);
      try {
        const from = pageByFolio(work, folio);
        const to = file.pages.item(0);
        for (const g of mine) {
          const gb = g.item.geometricBounds;
          const [y, x] = relTo(from, gb);
          const was = g.item.locked;
          if (was) g.item.locked = false;
          const d = g.item.duplicate(to);
          if (was) { g.item.locked = true; try { d.locked = true; } catch { /* leave it */ } }
          const [ny, nx] = relTo(to, d.geometricBounds);
          if (Math.abs(x - nx) > 0.01 || Math.abs(y - ny) > 0.01) d.move(undefined, [x - nx, y - ny]);
        }
      } finally { restoreFile(); }
    }));
  }

  // → { threadsAcross: [{ text, pages, unlabelled }] (storiesAcross), gutterItems,
  //     liners: { overset, doubled, continued, overflowed? }, pages: { [folio]: ArrayBuffer },
  //     previews: { [folio]: { image, pdf } } } (page-capture.js; a page may have none)
  async function splitSpread({ editionId, key, fileName, doc, pages, folios, cutLiners }) {
    const folder = await tempFolder();
    const all = pages.map((p) => p.folio);
    const noun = all.length > 2 ? 'document' : 'spread';
    const want = Array.isArray(folios) ? folios : all;
    const safe = String(cloudPageTempName(editionId, key)).replace(/\.indd$/, '');
    const workName = `${safe}.work.indd`;
    const refuse = (r) => ({ threadsAcross: [], gutterItems: [], liners: { overset: 0, doubled: [], continued: [] }, pages: {}, ...r });

    if (isOpen(doc)) await save(doc);
    const bytes = await readBytes(folder, fileName || cloudPageTempName(editionId, key));
    await closeNoSave(openDocNamed(workName));   // left by a crash: ours
    const workEntry = await writeBytes(folder, workName, bytes);

    let work = null;
    try {
      work = timed('open the work copy', () => openHidden(workEntry));
      unlockLayers(work);   // a copy: nothing to put back
      let liners = { overset: 0, doubled: [], continued: [] };
      let gutter = [];
      const verdict = withPoints(work, () => {
        timed('check the pages', () => checkPages(work, all, noun));
        const found = timed('find threaded stories', () => storiesAcross(work, !!cutLiners));
        if (found.threadsAcross.length) return refuse({ threadsAcross: found.threadsAcross });
        let overset = 0;
        const doubled = [];
        for (const l of found.liners) {
          overset += oversetListings(l.story, l.frames);
          doubled.push(...doubledPages(l.places));
        }
        if (overset || doubled.length) return refuse({ liners: { overset, doubled: [...new Set(doubled)], continued: [] } });
        const continued = [];
        const overflowed = [];
        for (const l of found.liners) {
          const cut = timed('cut the liners', () => cutLinerStory(l.story, l.frames));
          continued.push(...cut.continued);
          overflowed.push(...cut.overflowed);
        }
        if (overflowed.length) return refuse({ liners: { overset: 0, doubled: [], continued: [], overflowed: [...new Set(overflowed)] } });
        const left = timed('look again', () => storiesAcross(work, false).threadsAcross);
        if (left.length) return refuse({ threadsAcross: left });
        liners = { overset: 0, doubled: [], continued: all.filter((f) => continued.includes(f)) };
        timed('tag the pasteboard', () => tagNewPasteboard(work));
        gutter = timed('find gutter items', () => gutterItemsOf(work));
        return null;
      });
      if (verdict) return verdict;

      const out = {};
      const previews = {};
      for (const p of pages) {
        if (!want.includes(p.folio)) continue;
        let file = null;
        try {
          const own = await folder.getEntry(p.fileName);
          file = timed(`${p.folio}: open its file`, () => openHidden(own));
          timed(`${p.folio}: replace the page`, () => replacePage(work, file, p.folio));
          timed(`${p.folio}: gutter items`, () => copyGutterItems(work, file, p.folio, gutter));
          await timed(`${p.folio}: save`, () => save(file));
          previews[p.folio] = await timed(`${p.folio}: preview`, () => previewOf(file));
        } catch (err) {
          throw new Error(`${p.folio} did not split: ${err.message}`);
        } finally {
          await closeNoSave(file);
        }
        out[p.folio] = await readBytes(folder, p.fileName);
      }
      return {
        threadsAcross: [],
        gutterItems: gutter.map((g) => `${itemName(g.item)} (${g.from} → ${g.to})`),
        liners,
        pages: out,
        previews,
      };
    } finally {
      await closeNoSave(work);
      await removeFile(folder, workName);
    }
  }

  // storiesAcross is for the InDesign checks (dev/), which run it on a
  // document they make: the plugin itself calls it only through splitSpread.
  return { assembleSpread, splitSpread, storiesAcross };
}

module.exports = { spreadFiles, nearestFolio, sameLayout, layoutText, excerpt, FOLIO_KEY, PB_KEY, SPREAD_KEY };
