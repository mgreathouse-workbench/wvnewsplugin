// InDesign DOM helpers. UXP exposes the InDesign scripting DOM via
// `require("indesign")`. All page-mutating operations must be wrapped
// in a doScript transaction so they can be undone as a single step.

const {
  fetchBinary,
  downloadSnippetBinary,
  getPublicationTemplate,
  downloadPublicationTemplateBinary,
  fetchAssetContent,
  getEditionPlan,
  fetchStyleMap,
  checkoutPage,
  checkinPage,
  sendPreview,
} = require('./api.js');

// Page geometry (column widths, gutters, page sizes) for every publication
// format. GENERATED from wvnews-platform/src/lib/publication-geometry.js —
// see page-geometry.js. This replaced hand-copied broadsheet-only constants
// (ET_COL_W, ET_GUTTER, LEGAL_COLUMN_WIDTHS_IN) that could drift from the
// platform's grid.
const { columnWidthIn, columnOffsetIn, PAGE_FORMATS } = require('./page-geometry.js');
const { classifiedPresentation } = require('./classified-presentation.js');
const { LINER_TYPE, LINER_PHOTO_ASPECT } = require('./liner-type-spec.js');
// Tina 2026-11-09: an order's ad frame is named by order AND piece, so a
// multi-page legal display builds one well per piece. See ad-piece.js.
const { adKey, splitAdKey, adFrameLabel, parseAdFrameLabel } = require('./ad-piece.js');
// Michael 2026-11-18: the classified section prints in category-list order,
// each category under its own banner or a text header. See the module.
const { headerSlugFor, orderCategories } = require('./classified-categories.js');
// Michael 2026-12-17: the master a page gets, by the most specific match.
const { OPENER_MASTER_NAME, INSIDE_MASTER_NAME, chooseMaster } = require('./master-pick.js');
const { dateFill } = require('./dateline-fill.js');
const { STORY_WRAP, columnsForWidth, photoHeight, pageColumns, largestOpenBox,
  MUG_PT, photosFor, halfWidthPhoto } = require('./story-boxes.js');
const { pageKind, planPage, matchStories } = require('./page-layouts.js');
const { spreadFiles, nearestFolio, FOLIO_KEY, PB_KEY, SPREAD_KEY } = require('./spread-files.js');
const { pageCapture } = require('./page-capture.js');
const { photoToning } = require('./photo-toning.js');

// The grid the plugin lays out on. Everything below was previously hardcoded
// to the Exponent Telegram broadsheet; this names that assumption so it can
// be replaced with the edition's real format (state.editionFormat) rather
// than being invisible. Tab and magazine editions currently still get
// broadsheet math here.
const PAGE_FORMAT = 'broadsheet';

let ID = null;
let UXP_FS = null;
let UXP_TEMP = null;

function host() {
  if (!ID) {
    try { ID = require('indesign'); }
    catch (e) { throw new Error('This plugin must run inside Adobe InDesign.'); }
  }
  return ID;
}

// The class of an InDesign DOM object: "TextFrame", "Group", "Page"…
// UXP does not expose constructor.name reliably; String(obj) is
// "[object ClassName]".
function classOf(it) {
  try {
    const m = /^\[object\s+([A-Za-z]+)\]/.exec(String(it));
    return m ? m[1] : '';
  } catch { return ''; }
}

function fs() {
  if (!UXP_FS) {
    const { storage } = require('uxp');
    UXP_FS = storage.localFileSystem;
  }
  return UXP_FS;
}

async function tempFolder() {
  if (UXP_TEMP) return UXP_TEMP;
  UXP_TEMP = await fs().getTemporaryFolder();
  return UXP_TEMP;
}

// Page pictures and safety copies (page-capture.js).
const capture = pageCapture({ host, tempFolder });

// Photos out for toning and back in (photo-toning.js).
const toning = photoToning({
  host, classOf, fetchBinary, writeTemp,
  folioOfPage: (doc, page) => folioOn(doc, page, runOf(doc)),
});

async function writeTemp(name, arrayBuffer) {
  const folder = await tempFolder();
  const safe = String(name).replace(/[^a-zA-Z0-9._-]/g, '_');
  const file = await folder.createFile(safe, { overwrite: true });
  await file.write(arrayBuffer, { format: require('uxp').storage.formats.binary });
  return file.nativePath;
}

// Resolve a path inside the bundled plugin assets folder to a native
// filesystem path InDesign can read with `doc.place()`.
// Example: assetPath('snippets/story-blocks/4col_story.idms')
async function assetPath(relative) {
  const folder = await fs().getPluginFolder();
  const entry = await folder.getEntry(`assets/${relative}`);
  return entry.nativePath;
}

// Read a JSON file from the bundled plugin assets and return its parsed value.
async function readAssetJson(relative) {
  const folder = await fs().getPluginFolder();
  const entry = await folder.getEntry(`assets/${relative}`);
  const text = await entry.read({ format: require('uxp').storage.formats.utf8 });
  return JSON.parse(text);
}

function activeDocument() {
  const app = host().app;
  if (!app.documents || app.documents.length === 0) {
    throw new Error('Open a document first.');
  }
  return app.activeDocument;
}

// A document's layout window, or null. InDesign's collections in UXP are
// not arrays: doc.layoutWindows[0] is undefined there, so the page in view
// read as page 1 whatever was on screen (found 2026-12-20, YBB). item(0) is
// the window.
function layoutWindowOf(doc) {
  try { return doc.layoutWindows.length ? doc.layoutWindows.item(0) : null; } catch { return null; }
}

function activePageLabel() {
  const doc = activeDocument();
  try {
    const win = layoutWindowOf(doc);
    if (win) return win.activePage.name;
  } catch { /* fall through */ }
  return null;
}

// ── The page an action is about ──────────────────────────────────────
//
// DESIGN-spread-documents.md §6.1 and §6.3. A page file holds one page. A
// spread, or a whole edition opened as one document (spread-files.js), holds
// several, so "the page" is the one being worked on: the page of the
// selection when something on a page is selected, otherwise the page in view.
//
// Its folio ("A6") is the page's own label in a run document. In a page file
// it is the document's `wvnews-folio` label (Build Pages writes it), else
// InDesign's page name. The page name ("6") is not a folio, and a colour
// check or a placement record keyed by it names the wrong page.
//
// → { doc, page, folio, run, fileName, item }
//   run      the run document's record ({ editionId, key, kind, folios, … }),
//            or null in a page file.
//   fileName the page's own file, for placement records. In a run document
//            that is the page file it goes back to, not the run's.
//   item     the selected item, or null.
//
// pageContextOf(doc, item) is the same for a given document and item (or
// page). dev/check-spread-files.idjs works that way on a copy opened without
// a window, where InDesign has no selection.

function asList(c) {
  if (!c) return [];
  if (Array.isArray(c)) return c;
  const out = [];
  try { for (let i = 0; i < c.length; i++) out.push(c.item ? c.item(i) : c[i]); } catch { /* gone */ }
  return out;
}

// The record a run document carries, or null for any other document.
function runOf(doc) {
  try {
    const v = doc.extractLabel(SPREAD_KEY);
    if (!v) return null;
    const run = JSON.parse(v);
    return run && Array.isArray(run.folios) && run.folios.length > 1 ? run : null;
  } catch { return null; }
}

// The page an item sits on, for a frame, a graphic or a text selection, or
// the page itself. null on the pasteboard.
function pageOfItem(it) {
  if (!it) return null;
  if (classOf(it) === 'Page') return it;
  try { if (it.parentPage) return it.parentPage; } catch { /* text has none */ }
  try {
    const f = it.parentTextFrames && it.parentTextFrames[0];
    if (f && f.parentPage) return f.parentPage;
  } catch { /* not text */ }
  try { if (it.parent && it.parent.parentPage) return it.parent.parentPage; } catch { /* none */ }
  return null;
}

function viewedPage(doc) {
  try {
    const win = layoutWindowOf(doc);
    if (win && win.activePage) return win.activePage;
  } catch { /* no window */ }
  return doc.pages.item(0);
}

function folioOn(doc, page, run = runOf(doc)) {
  if (run) {
    try { const f = page.extractLabel(FOLIO_KEY); if (f) return String(f); } catch { /* unlabelled */ }
    try { const f = run.folios[page.documentOffset]; if (f) return String(f); } catch { /* not a page */ }
    return '';
  }
  try { const v = doc.extractLabel('wvnews-folio'); if (v) return String(v); } catch { /* not built */ }
  try { return String(page.name || ''); } catch { return ''; }
}

function contextFor(doc, page, item = null) {
  const run = runOf(doc);
  const folio = folioOn(doc, page, run);
  let fileName = '';
  try { fileName = String(doc.name || ''); } catch { /* unsaved */ }
  if (run && run.editionId && folio) fileName = cloudPageTempName(run.editionId, folio);
  return { doc, page, folio, run, fileName, item };
}

function pageContextOf(doc, item = null) {
  return contextFor(doc, pageOfItem(item) || viewedPage(doc), item);
}

function pageContext() {
  const doc = activeDocument();
  let item = null;
  try {
    const sel = host().app.selection;
    if (sel && sel.length) item = sel[0];
  } catch { /* nothing selected, or no window */ }
  return pageContextOf(doc, item);
}

// The folio of the page being worked on ("A6"), or null with no document.
function activeDocFolio() {
  try { return pageContext().folio || null; } catch { return null; }
}

// The page file a placement on the page being worked on belongs to.
function activePageFileName() {
  try { return pageContext().fileName || ''; } catch { return ''; }
}

// Which page of its spread a pasteboard item belongs to in a run document:
// the page it came from (spread-files.js tags them), else the nearest.
function pasteboardFolio(it, pages) {
  try {
    const tag = String(it.extractLabel(PB_KEY) || '');
    const folio = tag.split('|')[0];
    if (folio && pages.some((p) => p.folio === folio)) return folio;
  } catch { /* untagged */ }
  try {
    const gb = it.geometricBounds;
    return nearestFolio(pages, gb[1], gb[3]);
  } catch { return null; }
}

// The items an action on one page may touch: the page's own, and the
// pasteboard's. In a page file that is its whole spread, as it always was.
// In a run document the facing page's items are left out, and so are the
// pasteboard items that go with it. Each item once, the page's first.
function itemsOnPage(pc) {
  const out = [];
  const seen = new Set();
  const add = (it) => {
    let k = null;
    try { k = it.id; } catch { /* no id */ }
    if (k != null) { if (seen.has(k)) return; seen.add(k); }
    out.push(it);
  };
  for (const it of asList(pc.page.allPageItems)) add(it);
  let spread = null;
  try { spread = pc.page.parent; } catch { /* none */ }
  if (!spread) return out;
  if (!pc.run) {
    for (const it of asList(spread.allPageItems)) add(it);
    return out;
  }
  const pages = asList(spread.pages).map((p) => ({ folio: folioOn(pc.doc, p, pc.run), left: p.bounds[1], right: p.bounds[3] }));
  for (const top of asList(spread.pageItems)) {
    if (pageOfItem(top)) continue;            // on a page: that page's own list has it
    if (pasteboardFolio(top, pages) !== pc.folio) continue;
    add(top);
    for (const it of asList(top.allPageItems)) add(it);
  }
  return out;
}

// The first item labelled `name`, else the first named it.
function frameNamed(items, name) {
  for (const it of items) {
    try { if (it.label && it.label === name) return it; } catch {}
  }
  for (const it of items) {
    try { if (it.name && it.name === name) return it; } catch {}
  }
  return null;
}

// Paginate places at ruler coordinates, which land on the wrong page of a
// spread (DESIGN-spread-documents.md decision 10, §6.4).
function refuseInRun(doc, what) {
  const run = runOf(doc);
  if (!run) return;
  const label = `${run.folios[0]}–${run.folios[run.folios.length - 1]}`;
  throw new Error(`${what} is not available in a spread yet. Check in ${label}, then open the page on its own.`);
}

async function placeTemplate(template, story, styleMap) {
  const id = host();
  return await new Promise((resolve, reject) => {
    id.app.doScript(
      async () => {
        try {
          const buf = await fetchBinary(template.snippetUrl);
          const tempPath = await writeTemp(`${template.id}.idms`, buf);
          const pc = pageContext();
          const { doc, page } = pc;
          const placed = doc.place(tempPath, true, { destination: page });
          const root = Array.isArray(placed) ? placed[0] : placed;
          const items = itemsOnPage(pc);
          const bound = [];
          for (const row of template.frameSchema || []) {
            const frame = frameNamed(items, row.frame);
            if (!frame) continue;
            const value = valueForBind(story, row.bind);
            if (value == null) continue;
            await flowIntoFrame(frame, row.bind, value, row.styleHint, styleMap, story);
            bound.push(row.frame);
          }
          resolve({
            documentName: pc.fileName, page: pc.folio,
            framesBound: bound, rootId: root && root.id ? root.id : null,
          });
        } catch (e) { reject(e); }
      },
      id.ScriptLanguage.UXPSCRIPT, undefined,
      id.UndoModes.ENTIRE_SCRIPT,
      `WVNews Print: place ${template.label}`,
    );
  });
}

// Walk the active spread, find every frame whose Script Label matches
// a known binding, and flow the corresponding story field in. This is
// the "no-snippet" placement path — the layout artist draws + labels
// frames once on a master page, then drops different stories into the
// same layout by clicking one button.
async function flowFullStoryIntoLabelledFrames(story, styleMap) {
  const id = host();
  console.log('[wvnews-print] flowFullStoryIntoLabelledFrames: starting');
  return await new Promise((resolve, reject) => {
    id.app.doScript(
      async () => {
        try {
          // In a spread, only the page being worked on: the facing page's
          // labelled frames are another story's (§6.3).
          const pc = pageContext();
          const items = itemsOnPage(pc);
          console.log('[wvnews-print] page items:', items.length);

          // Known frame-name → story binding map (matches the README).
          // `storyFrame` is the Blox-style combined flow: headline +
          // deck + byline + dateline + body all pour into one frame,
          // each region tagged with its matching paragraph style.
          const BINDINGS = {
            headlineFrame: 'headline',
            deckFrame:     'deck',
            bylineFrame:   'byline',
            datelineFrame: 'dateline',
            kickerFrame:   'kicker',
            pullquoteFrame:'pullquote',
            bodyFrame:     'body',
            photoFrame:    'photo',
            photo2Frame:   'photo2',
            photo3Frame:   'photo3',
            captionFrame:  'caption',
            caption2Frame: 'caption2',
            caption3Frame: 'caption3',
            creditFrame:   'credit',
          };

          const bound = [];
          const missing = [];
          for (const it of items) {
            let label = '';
            try { label = it.label || ''; } catch { /* legacy items */ }
            if (!label) continue;
            if (label === 'storyFrame') {
              await flowCombinedStoryStream(it, story, styleMap);
              bound.push(label);
              continue;
            }
            const bindKind = BINDINGS[label];
            if (!bindKind) continue;
            const val = valueForBind(story, bindKind);
            if (val == null || val === '') {
              missing.push(`${label} (no ${bindKind} on story)`);
              continue;
            }
            await flowIntoFrame(it, bindKind, val, null, styleMap, story);
            bound.push(label);
          }

          resolve({
            documentName: pc.fileName,
            page: pc.folio,
            framesBound: bound,
            missing,
          });
        } catch (e) {
          console.error('[wvnews-print] flowFullStory error:', e);
          reject(e);
        }
      },
      id.ScriptLanguage.UXPSCRIPT, undefined,
      id.UndoModes.ENTIRE_SCRIPT,
      `WVNews Print: flow full story`,
    );
  });
}

async function flowIntoSelectedFrame(story, styleMap, kind = 'body') {
  const id = host();
  console.log('[wvnews-print] flowIntoSelectedFrame: starting');
  return await new Promise((resolve, reject) => {
    id.app.doScript(
      async () => {
        try {
          const sel = id.app.selection;
          console.log('[wvnews-print] selection length:', sel?.length, 'type:', sel?.[0]?.constructor?.name);
          if (!sel || !sel.length) throw new Error('Select a frame first.');
          const frame = sel[0];
          if (groupedStoryMessage(frame, 'frame')) throw new Error(groupedStoryMessage(frame, 'frame'));
          console.log('[wvnews-print] frame has parentStory:', !!frame.parentStory);
          const val = valueForBind(story, kind);
          console.log('[wvnews-print] value length:', val ? val.length : 0);
          await flowIntoFrame(frame, kind, val, null, styleMap, story);
          console.log('[wvnews-print] flowIntoFrame returned');
          const pc = pageContext();
          resolve({
            documentName: pc.fileName,
            page: pc.folio,
            framesBound: [frame.label || frame.name || ''],
          });
        } catch (e) { reject(e); }
      },
      id.ScriptLanguage.UXPSCRIPT, undefined,
      id.UndoModes.ENTIRE_SCRIPT,
      `WVNews Print: flow into frame`,
    );
  });
}

// Build the grouped text for a marketplace block. Classifieds group by
// category (one header line each); legals/obits list one block per item.
// Returns { text, headerIdx } — headerIdx are paragraph indices to style.
function buildMarketplaceText(kind, items) {
  const lines = [];
  const headerIdx = [];
  if (kind === 'classifieds') {
    const byCat = new Map();
    for (const it of items) {
      const c = String(it.category || 'Classifieds').trim() || 'Classifieds';
      if (!byCat.has(c)) byCat.set(c, []);
      byCat.get(c).push(it);
    }
    for (const cat of orderCategories(byCat)) {
      headerIdx.push(lines.length);
      lines.push(cat);
      for (const it of byCat.get(cat)) {
        const t = String(it.text || '').trim();
        if (t) lines.push(t);
      }
    }
  } else if (kind === 'obits') {
    for (const o of items) {
      const head = [o.name, o.city].filter(Boolean).join(', ');
      const block = [head, String(o.text || '').trim(), o.funeral].filter(Boolean).join('\n');
      if (block) lines.push(block);
    }
  } else { // legals — body text only; the title is not placed
    for (const l of items) {
      const block = String(l.text || '').trim();
      if (block) lines.push(block);
    }
  }
  return { text: lines.join('\n'), headerIdx };
}

// Flatten a list of legals (each with a title + structured richText) into
// one blocks array for applyRichTextToFrame — title as its own paragraph,
// the notice's formatted paragraphs after it, and a blank paragraph between
// notices. Falls back to a plain-text paragraph if an item lacks richText.
// `banner`: start with an empty centered paragraph (index 0) for the LEGALS
// banner to be anchored into, the same placeholder a classified category gets.
function buildLegalBlocks(items, { banner = false } = {}) {
  const blocks = [];
  if (banner) blocks.push({ align: 'center', keepNext: true, runs: [{ text: '' }] });
  items.forEach((l, idx) => {
    if (idx > 0) blocks.push({ align: 'left', runs: [{ text: '' }] });
    // Title is intentionally not placed — body text only.
    if (Array.isArray(l.richText) && l.richText.length) {
      for (const b of l.richText) blocks.push(b);
    } else if (l.text) {
      blocks.push({ align: 'left', runs: [{ text: String(l.text) }] });
    }
  });
  return blocks;
}

// Build classifieds as styled blocks grouped by category. For categories
// with a header graphic available we emit an EMPTY placeholder paragraph the
// caller anchors the PDF into (replacing the text header); categories with no
// art keep a text header (headerIdx). Returns:
//   blocks        — paragraph blocks for applyRichTextToFrame
//   headerIdx     — paragraph indexes of TEXT headers (no art) for styling
//   headerAnchors — [{ paraIdx, slug }] placeholder paragraphs to fill w/ art
//   paraCat       — paraCat[i] = category name for paragraph i (for column repeat)
//   adPara        — [{ idx, headline, look }] listings with paid add-ons
// resolveHeaderSlug(category) returns a slug when art is available, else null.
function buildClassifiedBlocks(items, resolveHeaderSlug) {
  const blocks = [];
  const headerIdx = [];
  const headerAnchors = [];
  // Listings that paid for a photo. Recorded by paragraph index, the same way
  // headerAnchors and buildObitBlocks' photoAnchors are: an inline object's
  // insertion point does not exist until the paragraph does, so the photo is
  // placed after the text has flowed.
  const photoAnchors = []; // { paraIdx, url }
  // Listings with paid add-ons, for applyClassifiedAddOns: { idx, headline, look }.
  const adPara = [];
  const paraCat = [];
  const byCat = new Map();
  for (const it of items) {
    const c = String(it.category || 'Classifieds').trim() || 'Classifieds';
    if (!byCat.has(c)) byCat.set(c, []);
    byCat.get(c).push(it);
  }
  const push = (block, catName) => { paraCat[blocks.length] = catName; blocks.push(block); };
  let firstCat = true;
  for (const cat of orderCategories(byCat)) {
    const slug = resolveHeaderSlug ? resolveHeaderSlug(cat) : null;
    // Blank line before each new category (separates groups) — not at the top,
    // and not before a graphic header (the banner + its spaceBefore already
    // separate it; an extra blank line was too much air).
    if (!firstCat && !slug) push({ align: 'left', runs: [{ text: '' }] }, cat);
    firstCat = false;
    if (slug) {
      // Empty, centered paragraph the header graphic gets anchored into.
      headerAnchors.push({ paraIdx: blocks.length, slug });
      push({ align: 'center', keepNext: true, runs: [{ text: '' }] }, cat);
    } else {
      headerIdx.push(blocks.length);
      push({ align: 'left', keepNext: true, runs: [{ text: cat }] }, cat);
    }
    let firstInCat = true;
    for (const it of byCat.get(cat)) {
      const head = String(it.headline || '').trim();
      const desc = String(it.text || '').trim();
      const runs = [];
      if (head) {
        runs.push({ text: head, bold: true });
        if (desc && desc.toLowerCase() !== head.toLowerCase()) runs.push({ text: '  ' + desc });
      } else if (desc) {
        runs.push({ text: desc });
      }
      if (!runs.length) continue;
      // Hard return between listings within a category.
      if (!firstInCat) push({ align: 'left', runs: [{ text: '' }] }, cat);
      firstInCat = false;
      // A paid photo sits ABOVE its listing in its own centered paragraph —
      // the same arrangement as an obituary portrait.
      //
      // The feed sends a url ONLY for a listing billed for a photo with a
      // file attached, so the presence of one here is the decision already
      // made; the plugin does not re-litigate it.
      const photoUrl = String(it.photoUrl || '').trim();
      if (photoUrl) {
        photoAnchors.push({ paraIdx: blocks.length, url: photoUrl });
        push({ align: 'center', keepNext: true, runs: [{ text: '' }] }, cat);
      }
      const look = classifiedPresentation(it);
      if (look.headlineBold || look.frameWeightPt) adPara.push({ idx: blocks.length, headline: head, look });
      push({ align: 'left', runs }, cat);
    }
  }
  return { blocks, headerIdx, headerAnchors, photoAnchors, paraCat, adPara };
}

// Size an inline header graphic's anchored frame to the column width,
// preserving the PDF's native aspect ratio (banners are ~5:1).
function sizeClassifiedHeaderFrame(id, gframe, widthPt) {
  try {
    const gb = gframe.geometricBounds; // native [top, left, bottom, right]
    const nativeW = gb[3] - gb[1], nativeH = gb[2] - gb[0];
    const hPt = nativeW > 0 ? widthPt * (nativeH / nativeW) : widthPt * 0.2;
    gframe.geometricBounds = [gb[0], gb[1], gb[0] + hPt, gb[1] + widthPt];
    return hPt;
  } catch (e) { return widthPt * 0.2; }
}

// STEP 1 — anchor a category header PDF inline into its placeholder paragraph,
// replacing the text header. Non-fatal.
//
// Reliable inline-image pattern: create a PRE-SIZED inline frame at the
// insertion point (geometricBounds set the size up front), THEN place + fit
// into it. Placing at native size first (ip.place → resize) left the banner
// at its native column width, which oversets the line and spins fitOrThread
// into empty columns. The PDFs are ~5.06:1 (118.497 × 23.4).
const HEADER_ASPECT = 23.3998 / 118.497; // height / width

// Widows and orphans in placed liners: InDesign's Keep Options (Michael,
// 2026-12-22). They are off unless set, so listings broke across columns with
// one line left behind, and a category header could end a column with its
// listings in the next.
//
// Two lines at each end, not "keep all lines together": a listing taller than
// what is left of every column would then fit nowhere, and all the text after
// it would be overset. A listing of three lines or fewer never breaks.
//
// They act at column and frame breaks.
const KEEP_LINES = 2;

// Keep at least KEEP_LINES lines of each paragraph of `text` on both sides of
// a column break.
function keepLinesTogether(text) {
  try {
    text.keepLinesTogether = true;
    text.keepAllLinesTogether = false;
    text.keepFirstLines = KEEP_LINES;
    text.keepLastLines = KEEP_LINES;
  } catch (e) { console.warn('[wvnews-print] keep options not set:', e?.message || e); }
}

// Keep a header, photo or name with the first lines of what it heads. Set
// again after a paragraph style is applied, which can clear it.
function keepWithNextLines(para) {
  try { para.keepWithNext = KEEP_LINES; } catch (e) { console.warn('[wvnews-print] keep with next not set:', e?.message || e); }
}

// Get/create the marker paragraph style for a category. Applied to each header
// paragraph so its category survives even if the banner image is deleted — the
// empty paragraph keeps the style, letting "Update Section Headers" restore it.
function ensureHeaderStyle(id, doc, slug) {
  const name = 'wvnhdr-' + slug;
  try { const st = doc.paragraphStyles.itemByName(name); if (st && st.isValid) return st; } catch (e) {}
  try { return doc.paragraphStyles.add({ name }); } catch (e) { return null; }
}

// Sync: mark `para` with the category style and anchor a header banner inline
// into it from a prefetched temp file. Reliable pre-sized-frame pattern; forces
// POINTS (geometricBounds read in the doc's ruler units).
// Whether `text` is set in a frame. InDesign refuses to anchor a frame at an
// insertion point in overset text ("Invalid object for this request"), so
// banners and photos go in only where the text has a frame (2026-12-18).
function isSetInFrame(text) {
  try { return text.parentTextFrames.length > 0; } catch (e) { return false; }
}

// The width of one column of `frame`, in points: the frame less its left
// and right insets, shared among its columns and the gutters between them.
// The caller has set the document's units to points. null when it cannot be
// read.
//
// Banners and photos are sized to the column they land in. They were sized
// to a broadsheet column (1.6458 in) wherever they went, so in YBB, whose
// columns are 1.8875 in, every banner came out short of its column
// (2026-12-19).
function frameColumnWidthPt(frame) {
  try {
    const b = frame.geometricBounds; // [top, left, bottom, right]
    const tfp = frame.textFramePreferences;
    const n = Math.max(1, Math.round(Number(tfp.textColumnCount) || 1));
    const gutter = Number(tfp.textColumnGutter) || 0;
    const inset = tfp.insetSpacing; // [top, left, bottom, right], or one number for all four
    const left = Array.isArray(inset) ? Number(inset[1]) || 0 : Number(inset) || 0;
    const right = Array.isArray(inset) ? Number(inset[3]) || 0 : Number(inset) || 0;
    const w = ((b[3] - b[1]) - left - right - gutter * (n - 1)) / n;
    return Number.isFinite(w) && w > 0 ? w : null;
  } catch (e) { return null; }
}

// The width, in points, of the column `text` is set in, or null (see
// frameColumnWidthPt).
function columnWidthPtAt(text) {
  try {
    const frames = text.parentTextFrames;
    return frames && frames[0] ? frameColumnWidthPt(frames[0]) : null;
  } catch (e) { return null; }
}

// An inline banner or photo is a hair NARROWER than its column: an inline
// object as wide as the line oversets it. `fallbackPt` is for a column whose
// width cannot be read.
function inlineWidthPt(ip, fallbackPt) {
  const col = columnWidthPtAt(ip);
  return col ? col - 1 : fallbackPt;
}

// Returns whether the banner was placed. A paragraph in overset text keeps
// its header style, so Update Section Headers places the banner once it fits.
// The banner is sized to the paragraph's column; `widthPt` is used only when
// that cannot be read.
function _placeHeaderBannerSync(id, doc, para, tempPath, slug, widthPt) {
  if (!para || !para.isValid || !tempPath) return false;
  const vp = doc.viewPreferences;
  const sH = vp.horizontalMeasurementUnits, sV = vp.verticalMeasurementUnits;
  vp.horizontalMeasurementUnits = id.MeasurementUnits.POINTS;
  vp.verticalMeasurementUnits = id.MeasurementUnits.POINTS;
  try {
    try { const st = ensureHeaderStyle(id, doc, slug); if (st) para.appliedParagraphStyle = st; } catch (e) {}
    keepWithNextLines(para);
    const ip = para.insertionPoints.item(0);
    if (!isSetInFrame(ip)) return false;
    const wPt = inlineWidthPt(ip, widthPt);
    const hPt = wPt * HEADER_ASPECT;
    const rect = ip.rectangles.add({ geometricBounds: [0, 0, hPt, wPt] });
    try { rect.label = 'wvnhdr-start:' + slug; } catch (e) {}
    try { rect.strokeWeight = 0; } catch (e) {}
    try { rect.strokeColor = doc.swatches.itemByName('None'); } catch (e) {}
    rect.place(tempPath);
    try { rect.fit(id.FitOptions.FILL_PROPORTIONALLY); } catch (e) {}
    try { para.leading = hPt; para.spaceBefore = 2; para.spaceAfter = 1; } catch (e) {}
    return true;
  } finally {
    vp.horizontalMeasurementUnits = sH;
    vp.verticalMeasurementUnits = sV;
  }
}

// STEP 1 — anchor a category header PDF inline into its placeholder paragraph,
// replacing the text header. Non-fatal. Synchronous: the PDF was downloaded
// before the doScript (prefetchMarketplace). Awaiting the download in here
// left every banner unplaced, "Invalid object for this request", with an
// empty inline frame in its place (staging, 2026-12-18).
function placeClassifiedHeader(id, doc, frame, paraIdx, tempPath, slug, widthPt) {
  try {
    if (!tempPath) return false;
    const story = frame.parentStory;
    const para = story.paragraphs.item(paraIdx);
    if (!para || !para.isValid) return false;
    return _placeHeaderBannerSync(id, doc, para, tempPath, slug, widthPt);
  } catch (e) {
    console.warn('[wvnews-print] classified header place failed:', e?.message || e);
    return false;
  }
}

// Record each category's boundary as a STABLE story character offset, stored
// on the story's first frame. Reshaping columns changes which characters are
// visible per column, NOT their story offsets — so these boundaries stay
// valid and let _syncColumnHeaders re-place column-top banners for any layout.
// catHeads: [{ paraIdx, slug|null }] one per category header paragraph.
function recordCategoryBoundaries(frame, catHeads) {
  try {
    const st = frame.parentStory;
    const boundaries = catHeads.map(h => {
      let offset = -1;
      try { offset = st.paragraphs.item(h.paraIdx).characters.item(0).index; } catch (e) {}
      return { offset, slug: h.slug || null };
    }).filter(b => b.offset >= 0).sort((a, b) => a.offset - b.offset);
    frame.insertLabel('wvnhdr-boundaries', JSON.stringify(boundaries));
  } catch (e) { console.warn('[wvnews-print] boundary record failed:', e?.message || e); }
}

// Repeat the active category's header banner at the TOP of every column,
// derived from the CURRENT column layout — so it re-syncs after the artist
// reshapes columns. Removes previously-placed column banners first (tagged
// 'wvnhdr-col') so re-runs don't stack. The category-START banners (Step 1,
// inline, tagged 'wvnhdr-start') flow with the text and are left alone.
function _syncColumnHeaders(id, doc, frame, headerUrls) {
  const story = frame.parentStory;
  let cols;
  try { cols = story.textContainers; } catch (e) { return { placed: 0 }; }
  if (!cols || !cols.length) return { placed: 0 };

  // For a column whose width cannot be read; each banner is sized to its
  // own column (frameColumnWidthPt).
  const widthPt = CONTENT_BLOCK.widthIn * 72 - 1;

  // Header paragraphs are marked with a 'wvnhdr-<slug>' paragraph style, which
  // survives deleting the banner image — so we can both RESTORE missing start
  // banners and re-derive boundaries from the paragraphs' CURRENT offsets.
  function scanHeaderParas() {
    const out = [];
    let paras; try { paras = story.paragraphs; } catch (e) { return out; }
    const n = paras.length;
    for (let i = 0; i < n; i++) {
      const p = paras.item(i);
      let stName = '';
      try { stName = String(p.appliedParagraphStyle.name || ''); } catch (e) {}
      if (stName.indexOf('wvnhdr-') !== 0) continue;
      out.push({ para: p, slug: stName.slice('wvnhdr-'.length) });
    }
    return out;
  }
  // Story offsets that currently HAVE a start banner (labeled wvnhdr-start).
  function bannerOffsetSet() {
    const set = {};
    try {
      for (const it of (story.allPageItems || [])) {
        let lbl = ''; try { lbl = String(it.label || ''); } catch (e) {}
        if (lbl.indexOf('wvnhdr-start:') !== 0) continue;
        let off = -1; try { off = it.parent.index; } catch (e) {}
        if (off >= 0) set[off] = true;
      }
    } catch (e) {}
    return set;
  }

  const vp = doc.viewPreferences;
  const sH = vp.horizontalMeasurementUnits, sV = vp.verticalMeasurementUnits;
  vp.horizontalMeasurementUnits = id.MeasurementUnits.POINTS;
  vp.verticalMeasurementUnits = id.MeasurementUnits.POINTS;
  let placed = 0;
  try {
    // 1. RESTORE any deleted category-start banners. Reverse order — inserting
    //    an inline object shifts later offsets.
    let heads = scanHeaderParas();
    const haveBanner = bannerOffsetSet();
    for (let i = heads.length - 1; i >= 0; i--) {
      const h = heads[i];
      let off = -1; try { off = h.para.characters.item(0).index; } catch (e) {}
      if (off >= 0 && haveBanner[off]) continue;       // banner already present
      const tempPath = _sectionHeaderCache[h.slug];
      if (!tempPath) continue;
      if (_placeHeaderBannerSync(id, doc, h.para, tempPath, h.slug, widthPt)) placed++;
    }

    // 2. Re-derive boundaries from the (now-complete) header paragraphs.
    const boundaries = [];
    for (const h of scanHeaderParas()) {
      let off = -1; try { off = h.para.characters.item(0).index; } catch (e) {}
      if (off >= 0) boundaries.push({ offset: off, slug: h.slug });
    }
    boundaries.sort((a, b) => a.offset - b.offset);

    // 3. Remove old column banners from every page these columns sit on.
    const pages = [];
    for (const c of cols) { try { if (c.parentPage && pages.indexOf(c.parentPage) < 0) pages.push(c.parentPage); } catch (e) {} }
    for (const pg of pages) {
      let rects; try { rects = pg.rectangles; } catch (e) { continue; }
      for (let i = rects.length - 1; i >= 0; i--) {
        try { if (String(rects.item(i).label || '').indexOf('wvnhdr-col') === 0) rects.item(i).remove(); } catch (e) {}
      }
    }

    // 4. For each column, place the active category's banner at its top —
    //    unless the category STARTS there (start banner already present).
    for (let ci = 0; ci < cols.length; ci++) {
      const col = cols[ci];
      let colOffset;
      try { colOffset = col.characters.item(0).index; } catch (e) { continue; }
      let active = null;
      for (const b of boundaries) { if (b.offset <= colOffset) active = b; else break; }
      if (!active || !active.slug) continue;
      if (active.offset === colOffset) continue; // category starts here → start banner
      const tempPath = _sectionHeaderCache[active.slug];
      if (!tempPath) continue;
      try {
        // One column wide, over the frame's first column. A frame with
        // columns inside it (YBB) gets one banner, over its first column,
        // not one as wide as the frame.
        const b = col.geometricBounds; // [top, left, bottom, right]
        let insetLeft = 0;
        try { const s = col.textFramePreferences.insetSpacing; insetLeft = Number(Array.isArray(s) ? s[1] : s) || 0; } catch (e) {}
        const wPt = frameColumnWidthPt(col) || (b[3] - b[1]);
        const hPt = wPt * HEADER_ASPECT;
        const x = b[1] + insetLeft;
        const rect = col.parentPage
          ? col.parentPage.rectangles.add({ geometricBounds: [b[0], x, b[0] + hPt, x + wPt] })
          : null;
        if (!rect) continue;
        rect.label = 'wvnhdr-col:' + active.slug;
        try { rect.strokeWeight = 0; } catch (e) {}
        try { rect.strokeColor = doc.swatches.itemByName('None'); } catch (e) {}
        rect.place(tempPath);
        try { rect.fit(id.FitOptions.FILL_PROPORTIONALLY); } catch (e) {}
        try {
          const tfp = col.textFramePreferences;
          const inset = tfp.insetSpacing;
          if (Array.isArray(inset)) { inset[0] = hPt + 1; tfp.insetSpacing = inset; }
          else tfp.insetSpacing = [hPt + 1, 0, 0, 0];
        } catch (e) {}
        placed++;
      } catch (e) { console.warn('[wvnews-print] column header skipped:', e?.message || e); }
    }
  } finally {
    vp.horizontalMeasurementUnits = sH;
    vp.verticalMeasurementUnits = sV;
  }
  return { placed };
}

// Temp-file cache of downloaded header PDFs, keyed by slug. Populated before
// entering a doScript so _syncColumnHeaders (sync) can place without awaiting.
let _sectionHeaderCache = {};
async function prefetchSectionHeaders(headerUrls, slugs) {
  _sectionHeaderCache = {};
  for (const slug of slugs) {
    const url = headerUrls && headerUrls[slug];
    if (!url) continue;
    try {
      const buf = await fetchBinary(url);
      _sectionHeaderCache[slug] = await writeTemp(`hdrcol-${slug}.pdf`, buf);
    } catch (e) { console.warn('[wvnews-print] prefetch header failed:', slug, e?.message || e); }
  }
  return { ..._sectionHeaderCache };
}

// Everything a marketplace block needs from the network, downloaded before
// its doScript so that the doScript awaits nothing (see placeMarketplaceBlock).
//   banners  { [slug]: tempPath } for the banners this block shows. A banner
//            that will not download is left out, and its category falls back
//            to the text header a category without art has always had.
//   photos   { [url]: tempPath } for paid listing photos and obit portraits.
//            A photo that will not download is left out; its listing still
//            places as text.
async function prefetchMarketplace(kind, items, headerUrls) {
  let slugs = [];
  let anchors = [];
  if (kind === 'legals') {
    const slug = headerUrls ? headerSlugFor('Legals', headerUrls) : null;
    if (slug) slugs = [slug];
  } else if (kind === 'classifieds') {
    const built = buildClassifiedBlocks(items, (cat) => (headerUrls ? headerSlugFor(cat, headerUrls) : null));
    slugs = [...new Set(built.headerAnchors.map((a) => a.slug))];
    anchors = built.photoAnchors;
  } else {
    anchors = buildObitBlocks(items).photoAnchors;
  }
  const banners = slugs.length ? await prefetchSectionHeaders(headerUrls, slugs) : {};
  if (!slugs.length) _sectionHeaderCache = {};
  const photos = {};
  let n = 0;
  for (const anchor of anchors) {
    if (photos[anchor.url]) continue;
    try {
      const buf = await fetchBinary(anchor.url);
      const ext = (anchor.url.split('?')[0].split('.').pop() || 'jpg').slice(0, 4);
      photos[anchor.url] = await writeTemp(`liner-photo-${n++}.${ext}`, buf);
    } catch (e) { console.warn('[wvnews-print] liner photo download failed:', e?.message || e); }
  }
  return { banners, photos };
}

// Public: re-sync classified column headers to the CURRENT column layout.
// The artist selects any frame in the classified thread, reshapes columns,
// then calls this to move/repeat the banners to each column's new top.
async function updateSectionHeaders(headerUrls) {
  const id = host();
  // Prefetch every available header PDF up front (async), so the in-transaction
  // placement is synchronous.
  await prefetchSectionHeaders(headerUrls, Object.keys(headerUrls || {}));
  return await new Promise((resolve, reject) => {
    id.app.doScript(
      () => {
        try {
          const sel = id.app.selection;
          if (!sel || !sel.length) throw new Error('Select a frame in the classified section first.');
          let frame = sel[0];
          if (!frame.parentStory) throw new Error('Select a text frame in the classified section.');
          const doc = activeDocument();
          const res = _syncColumnHeaders(id, doc, frame, headerUrls);
          resolve(res);
        } catch (e) { reject(e); }
      },
      id.ScriptLanguage.UXPSCRIPT, undefined, id.UndoModes.ENTIRE_SCRIPT,
      `WVNews Print: update section headers`,
    );
  });
}

// Build obits as styled blocks that flow in ONE threaded column, with an
// empty "photo paragraph" at the top of each obit so a portrait can be
// anchored inline there (see placeLinerPhoto). Because applyRichTextToFrame
// emits exactly one paragraph per block, the block index equals the final
// paragraph index — so we record photoAnchors by block index.
function buildObitBlocks(items) {
  const blocks = [];
  const photoAnchors = []; // { paraIdx, url }
  let first = true;
  for (const it of items) {
    // Hard return between obits (matches the classifieds treatment).
    if (!first) blocks.push({ align: 'left', runs: [{ text: '' }] });
    first = false;
    const url = String(it.photoUrl || '').trim();
    if (url) {
      // Empty, centered paragraph that the photo gets anchored into.
      photoAnchors.push({ paraIdx: blocks.length, url });
      blocks.push({ align: 'center', keepNext: true, runs: [{ text: '' }] });
    }
    // Name (bold) + city on the lead line.
    const name = String(it.name || '').trim();
    const city = String(it.city || '').trim();
    const lead = [];
    if (name) lead.push({ text: name, bold: true });
    if (city) lead.push({ text: (name ? ', ' : '') + city });
    if (lead.length) blocks.push({ align: 'left', keepNext: true, runs: lead });
    // Body.
    const body = String(it.text || '').trim();
    if (body) blocks.push({ align: 'left', runs: [{ text: body }] });
    // Funeral home / arrangements.
    const funeral = String(it.funeral || '').trim();
    if (funeral) blocks.push({ align: 'left', runs: [{ text: funeral }] });
  }
  return { blocks, photoAnchors };
}

// Download a portrait and anchor it INLINE into the empty photo paragraph at
// `anchor.paraIdx`, sized to a column-wide portrait box. Non-fatal: on any
// failure the obit still places as text. Call anchors in REVERSE paragraph
// order so earlier insertion points stay valid as inline objects shift text.
// Anchor a column-wide portrait into a liner's block.
//
// Obituaries and classifieds share this: one aspect (LINER_PHOTO_ASPECT from
// the generated spec), one code path. The platform predicts the section's
// depth from that same constant, so two placement paths would mean two
// numbers and a section that does not fit.
//
// Synchronous, like placeClassifiedHeader: `tempPath` was downloaded before
// the doScript (prefetchMarketplace).
function placeLinerPhoto(id, doc, frame, anchor, tempPath) {
  try {
    if (!tempPath) return false;
    const story = frame.parentStory;
    const para = story.paragraphs.item(anchor.paraIdx);
    if (!para || !para.isValid) return false;
    const ip = para.insertionPoints.item(0);
    if (!isSetInFrame(ip)) return false;
    // Pre-size the inline frame, THEN place — same reliable pattern as the
    // classified headers (placing at native size + resizing oversets narrow
    // columns). A hair under the column width so it fits the line. Force
    // POINTS: geometricBounds read in the doc's ruler units (inches → giant).
    // Sized to the paragraph's column, as the banners are.
    const vp = doc.viewPreferences;
    const sH = vp.horizontalMeasurementUnits, sV = vp.verticalMeasurementUnits;
    vp.horizontalMeasurementUnits = id.MeasurementUnits.POINTS;
    vp.verticalMeasurementUnits = id.MeasurementUnits.POINTS;
    try {
      const wPt = inlineWidthPt(ip, CONTENT_BLOCK.widthIn * 72 - 1);
      const hPt = wPt * LINER_PHOTO_ASPECT;
      const rect = ip.rectangles.add({ geometricBounds: [0, 0, hPt, wPt] });
      try { rect.strokeWeight = 0; } catch (e) {}
      try { rect.strokeColor = doc.swatches.itemByName('None'); } catch (e) {}
      rect.place(tempPath);
      try { rect.fit(id.FitOptions.FILL_PROPORTIONALLY); } catch (e) {}
      // Make the line tall enough for the portrait + a little room below.
      try { para.leading = hPt + 4; para.spaceAfter = 5; } catch (e) {}
      return true;
    } finally {
      vp.horizontalMeasurementUnits = sH;
      vp.verticalMeasurementUnits = sV;
    }
  } catch (e) {
    // A photo that will not place must not take the block down with it: the
    // listing's text is what the customer is owed first.
    console.warn('[wvnews-print] liner photo placement failed:', e?.message || e);
    return false;
  }
}

// Anchor a block's banners and photos, after the block is threaded: each
// goes in at an insertion point that must be set in a frame (isSetInFrame).
// Bottom-up in one pass, so that each one only pushes down text that is
// already done, and every anchor still to come stays where the threading put
// it. Returns how many were not placed.
function anchorInlines(id, doc, frame, { banners = [], photos = [] }, files, bannerWidthPt) {
  const all = [
    ...banners.map((a) => ({ ...a, banner: true })),
    ...photos,
  ].sort((a, b) => b.paraIdx - a.paraIdx);
  let missed = 0;
  for (const a of all) {
    const ok = a.banner
      ? placeClassifiedHeader(id, doc, frame, a.paraIdx, files.banners[a.slug], a.slug, bannerWidthPt)
      : placeLinerPhoto(id, doc, frame, a, files.photos[a.url]);
    if (!ok) missed++;
  }
  if (missed) console.warn(`[wvnews-print] ${missed} banner(s) or photo(s) not placed: no art, or their text does not fit the frames.`);
  return missed;
}

// The last frame of the thread `frame` starts.
function lastFrameOf(frame) {
  const frames = frame.parentStory.textContainers;
  return frames[frames.length - 1] || frame;
}


// Place a marketplace block (classifieds / legals / obits) into the
// SELECTED text frame. Classifieds get one text header per category;
// graphics are a later pass. Undo-wrapped like flowIntoSelectedFrame.
// Standard 1-column content block for manually-placed marketplace content
// (legals / classifieds / obits). The plugin creates the block frame itself
// so content arrives WITH its block rather than needing a pre-drawn frame.
//   width   one newspaper column on PAGE_FORMAT's grid (1.6458 in broadsheet)
//   font    LINER_TYPE — Helvetica Neue 8pt / 8.5pt leading
//   align   left-justified (justify, last line flush left)
//
// The type comes from the generated liner-type-spec.js rather than being
// written here, because the platform now has to predict how much paper a
// liner section needs BEFORE it is laid out — the Classifieds/Legals space
// ticker in the Page Grid. An estimate computed from different numbers than
// the ones applied below is a wrong page count, so there is one copy and the
// platform owns it (wvnews-platform/src/lib/liner-type-spec.js).
const CONTENT_BLOCK = {
  widthIn: columnWidthIn(PAGE_FORMAT, 1),
  font: LINER_TYPE.font,
  pointSize: LINER_TYPE.pointSize,
  leading: LINER_TYPE.leading,
};

// A liner portrait: a column-wide, portrait-ratio box the photo is anchored
// into at the top of each obituary — and, as of 2026-10-12, each classified
// that paid for one. FILL_PROPORTIONALLY fills + crops.
//
// The ratio comes from the generated liner-type-spec.js rather than a second
// copy here, because the platform predicts the section's depth from it: a
// photo is 1.98in on a broadsheet against 0.83in of text for a typical
// listing, so a disagreement about this number is a section that will not fit.

// Content starts this far below the top of the page, leaving room for the
// folio (running header / page line).
const FOLIO_OFFSET_IN = 0.5884;

// Newspaper column widths in inches (multi-column spans the gutters). Legals
// carry a columnCount (1-4); the placed block is sized to match. Widths come
// from the shared grid — the clamp to 4 is a legals business rule, not a
// property of the page.
function legalColumnWidthIn(n) {
  return columnWidthIn(PAGE_FORMAT, Math.max(1, Math.min(4, Number(n) || 1)));
}

// Apply a solid black border of `pts` points to a frame (legal "Border" opt).
function applyFrameBorder(id, doc, frame, pts) {
  try {
    const vp = doc.viewPreferences;
    let saved = null;
    try { saved = vp.strokeMeasurementUnits; vp.strokeMeasurementUnits = id.MeasurementUnits.POINTS; } catch (e) {}
    try { frame.strokeWeight = pts; } catch (e) {}
    try { frame.strokeColor = doc.swatches.itemByName('Black'); } catch (e) {}
    // Align Stroke to Inside so the 1pt rule sits inside the frame bounds.
    try { frame.strokeAlignment = id.StrokeAlignment.INSIDE_ALIGNMENT; } catch (e) {}
    if (saved != null) { try { vp.strokeMeasurementUnits = saved; } catch (e) {} }
  } catch (e) { console.warn('[wvnews-print] border failed:', e?.message || e); }
}

// Set a text frame's inset spacing [top, left, bottom, right] in POINTS.
// insetSpacing is read in the doc's ruler units, so force points around it.
function applyFrameInset(id, doc, frame, topPt, leftPt, bottomPt, rightPt) {
  try {
    const tfp = frame.textFramePreferences;
    const vp = doc.viewPreferences;
    let sH = null, sV = null;
    try {
      sH = vp.horizontalMeasurementUnits; sV = vp.verticalMeasurementUnits;
      vp.horizontalMeasurementUnits = id.MeasurementUnits.POINTS;
      vp.verticalMeasurementUnits = id.MeasurementUnits.POINTS;
    } catch { sH = null; }
    try { tfp.insetSpacing = [topPt, leftPt, bottomPt, rightPt]; } catch (e) { console.warn('[wvnews-print] inset array rejected:', e?.message || e); }
    if (sH != null) { try { vp.horizontalMeasurementUnits = sH; vp.verticalMeasurementUnits = sV; } catch { /* ignore */ } }
  } catch (e) { console.warn('[wvnews-print] inset failed:', e?.message || e); }
}

// Create the content-block text frame at the active page's top-left margin,
// sized to one column wide × the available column height. Works in points so
// the width is exact regardless of the document's ruler units.
function createContentBlockFrame(id, doc, page, widthIn) {
  const vp = doc.viewPreferences;
  const savedH = vp.horizontalMeasurementUnits;
  const savedV = vp.verticalMeasurementUnits;
  vp.horizontalMeasurementUnits = id.MeasurementUnits.POINTS;
  vp.verticalMeasurementUnits = id.MeasurementUnits.POINTS;
  try {
    const b = page.bounds; // [y1, x1, y2, x2] in points
    const mp = page.marginPreferences;
    const mLeft = typeof mp.left === 'number' ? mp.left : 36;
    const mBottom = typeof mp.bottom === 'number' ? mp.bottom : 36;
    const top = b[0] + FOLIO_OFFSET_IN * 72; // below the folio
    const left = b[1] + mLeft;
    const widthPt = widthIn * 72;
    const colHeight = (b[2] - b[0]) - FOLIO_OFFSET_IN * 72 - mBottom;
    const heightPt = colHeight > 72 ? colHeight : 288; // full column, else 4"
    return page.textFrames.add({ geometricBounds: [top, left, top + heightPt, left + widthPt] });
  } finally {
    vp.horizontalMeasurementUnits = savedH;
    vp.verticalMeasurementUnits = savedV;
  }
}

// Shrink/grow the frame's height to fit its text, keeping the 1-column width
// fixed and the top-left corner anchored (so the block stays where it landed
// and just trims the empty space below the copy).
function fitFrameHeightToText(id, frame) {
  try {
    const tfp = frame.textFramePreferences;
    tfp.autoSizingReferencePoint = id.AutoSizingReferenceEnum.TOP_LEFT_POINT;
    tfp.autoSizingType = id.AutoSizingTypeEnum.HEIGHT_ONLY;
  } catch (e) {
    console.warn('[wvnews-print] auto-size-to-text failed:', e?.message || e);
  }
}

// A content block may not exceed this height; longer copy threads into a
// continuation box.
const MAX_BLOCK_HEIGHT_IN = 20.35;

// Cap a content block at MAX_BLOCK_HEIGHT_IN. If the copy fits, the frame
// hugs its content (auto-size). If it overflows, add continuation frames to
// the right and THREAD the text through them so the content flows onward.
// `decorate` (optional) re-applies per-frame styling (border / inset / text
// wrap) to each continuation frame so the look carries across the thread.
//
// In a spread a continuation never lands on the facing page: a story
// threaded across the gutter cannot be checked in (decision 5). It stops at
// the last frame that clears the other pages and leaves the rest overset.
// → { overset }: true when it stopped there.
function fitOrThread(id, doc, page, frame, widthIn, decorate, growLeft) {
  const vp = doc.viewPreferences;
  const sH = vp.horizontalMeasurementUnits, sV = vp.verticalMeasurementUnits;
  vp.horizontalMeasurementUnits = id.MeasurementUnits.POINTS;
  vp.verticalMeasurementUnits = id.MeasurementUnits.POINTS;
  let overset = false;
  try {
    const maxPt = MAX_BLOCK_HEIGHT_IN * 72;
    const widthPt = widthIn * 72;
    const GAP = 9;
    const others = runOf(doc) ? otherPagesAcross(page) : [];
    let current = frame;
    let nextLeft = null;
    let guard = 0;
    while (guard++ < 60) {
      const gb = current.geometricBounds; // [top, left, bottom, right] in pts
      // Next continuation grows right by default, or LEFT for right-anchored
      // (multi-column) blocks so they stay on the page.
      if (nextLeft == null) nextLeft = growLeft ? (gb[1] - GAP - widthPt) : (gb[3] + GAP);
      // Pin to the cap so any overflow becomes detectable.
      try { current.geometricBounds = [gb[0], gb[1], gb[0] + maxPt, gb[3]]; } catch (e) {}
      let over = false;
      try { over = !!current.overflows; } catch (e) { over = false; }
      if (!over) {
        // Fits within the cap → shrink to hug the content.
        fitFrameHeightToText(id, current);
        break;
      }
      // Overflows → continuation frame (threaded).
      if (landsOn(others, nextLeft, nextLeft + widthPt)) { overset = true; break; }
      const top = gb[0];
      const cont = page.textFrames.add({ geometricBounds: [top, nextLeft, top + maxPt, nextLeft + widthPt] });
      nextLeft = growLeft ? (nextLeft - GAP - widthPt) : (nextLeft + widthPt + GAP);
      if (decorate) { try { decorate(cont); } catch (e) {} }
      try { current.nextTextFrame = cont; } catch (e) { break; }
      current = cont;
    }
  } catch (e) { console.warn('[wvnews-print] cap/thread failed:', e?.message || e); }
  finally {
    vp.horizontalMeasurementUnits = sH;
    vp.verticalMeasurementUnits = sV;
  }
  return { overset };
}

// The other pages of `page`'s spread, as [left, right], in the units in force.
function otherPagesAcross(page) {
  let mine = null;
  try { mine = page.id; } catch { /* none */ }
  let spread = null;
  try { spread = page.parent; } catch { return []; }
  const out = [];
  for (const p of asList(spread && spread.pages)) {
    try { if (p.id !== mine) out.push([p.bounds[1], p.bounds[3]]); } catch { /* skip */ }
  }
  return out;
}

// Would a frame from `left` to `right` lie over any of `others`?
function landsOn(others, left, right) {
  return others.some(([l, r]) => right > l && left < r);
}

// Apply the block's base typography to a frame's whole story (font / size /
// leading / uniform justification). Used for the plain-text marketplace kinds
// (classifieds / obits); legals go through applyRichTextToFrame's baseFormat.
function applyBlockFormat(id, frame, fmt) {
  try {
    const story = frame.parentStory;
    const t = story.texts.item(0);
    if (fmt.font)      { try { t.appliedFont = fmt.font; } catch (e) { console.warn('[wvnews-print] font not found:', fmt.font); } }
    if (fmt.pointSize) { try { t.pointSize = fmt.pointSize; } catch (e) {} }
    if (fmt.leading)   { try { t.leading = fmt.leading; } catch (e) {} }
    // No indents on placed content.
    try { t.leftIndent = 0; } catch (e) {}
    try { t.rightIndent = 0; } catch (e) {}
    try { t.firstLineIndent = 0; } catch (e) {}
    if (fmt.justification != null) {
      const paras = story.paragraphs;
      for (let i = 0; i < paras.length; i++) { try { paras.item(i).justification = fmt.justification; } catch (e) {} }
    }
  } catch (e) { console.warn('[wvnews-print] applyBlockFormat skipped:', e?.message || e); }
}

// The frames of a run document's liner story are labelled this, which is how
// check-in knows the one story it may cut at each page edge (decision 15).
const LINER_FRAME_LABEL = 'classified-body';

// The liner story in a run document: the story of the selected text frame,
// threaded by the designer through the pages. It is refused here for what
// check-in would refuse later: a frame off the pages, a frame labelled for
// something else, two frames on one page of a whole edition (decision 16),
// or, in a facing pair, a story across the gutter (only a whole edition's
// liners are cut at check-in, decision 15).
// → { story, frames, folios, oneColumn }
function selectedLinerChain(pc) {
  let it = pc.item;
  if (it && classOf(it) !== 'TextFrame') {
    try { it = (it.parentTextFrames && it.parentTextFrames[0]) || null; } catch { it = null; }
  }
  if (!it || classOf(it) !== 'TextFrame') {
    throw new Error(isWholeRun(pc.run)
      ? 'Select the text frame the classifieds start in, or select nothing to have them put in the classified boxes. They flow into that frame and every frame threaded after it.'
      : 'Select the text frame the classifieds start in. In a spread or a whole-edition document they flow into that frame and every frame threaded after it.');
  }
  const story = it.parentStory;
  const frames = asList(story.textContainers);
  const folios = [];
  const doubled = [];
  let oneColumn = true;
  for (const f of frames) {
    const page = pageOfItem(f);
    if (classOf(f) !== 'TextFrame' || !page) {
      throw new Error('The selected story runs onto the pasteboard or along a path. Liners need text frames on the pages.');
    }
    const folio = folioOn(pc.doc, page, pc.run) || '?';
    let label = '';
    try { label = String(f.label || ''); } catch { /* none */ }
    if (label && label !== LINER_FRAME_LABEL) {
      throw new Error(`A frame of the selected story on ${folio} is labelled "${label}". The classifieds need a story of their own.`);
    }
    if (folios.includes(folio)) { if (!doubled.includes(folio)) doubled.push(folio); }
    else folios.push(folio);
    try { if (Number(f.textFramePreferences.textColumnCount) > 1) oneColumn = false; } catch { /* one */ }
  }
  const whole = isWholeRun(pc.run);
  if (!whole && folios.length > 1) {
    throw new Error(`The selected story runs from ${folios[0]} to ${folios[folios.length - 1]}. In a spread a story cannot cross the gutter and still be checked in: thread the classifieds within one page.`);
  }
  if (whole && doubled.length) {
    throw new Error(`The selected story has two frames on ${doubled.join(', ')}. For now the liners take one frame per page, with columns inside it: join them into one frame, then place again.`);
  }
  return { story, frames, folios, oneColumn };
}

// Whether a run document holds a whole edition (YBB), not a facing pair. A
// record without a kind (none has been written that way) goes by size, as
// the panel's spreadOf() does.
function isWholeRun(run) {
  return !!run && (run.kind ? run.kind === 'edition' : run.folios.length > 2);
}

// The liners' chain for Place Classifieds: the selected frame's story, or in
// a whole edition with nothing selected, the liner boxes (runLinerChain).
function linerChainFor(id, pc) {
  if (!pc.item && isWholeRun(pc.run)) return runLinerChain(id, pc);
  return selectedLinerChain(pc);
}

// YBB's folio runs along the top margin. The liner boxes the plugin draws
// start this far below the margin, so the listings clear it (Michael,
// 2026-12-19: "The text boxes need to be .35inch shorter to make room for
// the folio", then "It needs to be .25 inches from the top, not .35").
const LINER_FOLIO_CLEAR_IN = 0.25;

// Where a liner box goes on `page`, in points: inside the margins, its top
// LINER_FOLIO_CLEAR_IN below the top margin. With facing pages a margin's
// "left" is its inside one, which on a left-hand page is on the right.
function linerBoxBounds(id, page) {
  const n = (v) => (typeof v === 'number' && isFinite(v) ? v : 0);
  const b = page.bounds; // [top, left, bottom, right]
  const mp = page.marginPreferences || {};
  let leftM = n(mp.left), rightM = n(mp.right);
  try {
    if (id.PageSideOptions && page.side === id.PageSideOptions.LEFT_HAND) [leftM, rightM] = [rightM, leftM];
  } catch { /* one-sided */ }
  return [b[0] + n(mp.top) + LINER_FOLIO_CLEAR_IN * 72, b[1] + leftM, b[2] - n(mp.bottom), b[3] - rightM];
}

// A liner box on `page`, set on the page's own column grid and labelled as
// the liner story. The caller has set the document's units to points.
function drawLinerBox(id, page) {
  const f = page.textFrames.add({ geometricBounds: linerBoxBounds(id, page) });
  try { f.label = LINER_FRAME_LABEL; } catch { /* labelled below too */ }
  try {
    const mp = page.marginPreferences || {};
    const tfp = f.textFramePreferences;
    tfp.textColumnCount = Math.max(1, Math.round(Number(mp.columnCount) || 1));
    tfp.textColumnGutter = Number(mp.columnGutter) || 9;
  } catch (e) { console.warn('[wvnews-print] liner box columns not set:', e?.message || e); }
  return f;
}

const sameItem = (a, b) => { try { return a.id === b.id; } catch { return false; } };

// A text frame on `page` where a liner box would go, or null. It may be a
// box the designer drew for the liners that has no label yet (one gets it
// when classifieds are placed in it), which the plugin cannot tell from any
// other frame: drawing would put a second box on top of it (Michael,
// 2026-12-19). The liner boxes themselves and the ad wells' holding
// captions (`order-…`) are not in the way: the listings flow around the
// wells. The caller has set the document's units to points.
function textFrameInTheWay(id, page) {
  const box = linerBoxBounds(id, page);
  for (const f of asList(page.textFrames)) {
    let label = '';
    try { label = String(f.label || ''); } catch { /* unlabelled */ }
    if (label === LINER_FRAME_LABEL || label.indexOf('order-') === 0) continue;
    let b = null;
    try { b = f.geometricBounds; } catch { /* gone */ }
    if (!b) continue;
    if (b[0] < box[2] && b[2] > box[0] && b[1] < box[3] && b[3] > box[1]) return f;
  }
  return null;
}

// Cut the thread into `f` from the frame before it, so the listings can
// fill `f` without touching that frame. The text from `f` on is taken off
// first, so the frame before keeps exactly the text it shows, with nothing
// left overset. Tried in InDesign 2025 on a scratch document (2026-12-20).
// → true when `f` starts a story of its own.
function cutThreadBefore(id, f) {
  let prev = null;
  try { prev = f.previousTextFrame; } catch { /* none */ }
  if (!prev) return true;
  try {
    const n = f.characters.length;
    if (n) {
      const chars = f.parentStory.characters;
      chars.itemByRange(f.characters.item(0).index, chars.length - 1).remove();
    }
    prev.nextTextFrame = id.NothingEnum.NOTHING;
  } catch (e) {
    console.warn('[wvnews-print] could not cut the thread before a classified box:', e?.message || e);
  }
  try { return !f.previousTextFrame; } catch { return false; }
}

// Place Classifieds in a whole edition (YBB) with nothing selected: the
// liner boxes, threaded in page order, for the listings to fill. They start
// on the page in view (Michael, 2026-12-20: "can we make the liners start
// placing on the page you have selected at the time?").
//   - The pages before it are left alone, their boxes too. A box there that
//     is threaded into the page in view or after it keeps the text it shows
//     (cutThreadBefore).
//   - The boxes from the page in view on (labelled classified-body, one a
//     page) are emptied and threaded: a check-in cut their story at each
//     page edge. The listings replace their text anyway.
//   - A box is drawn on the page in view if it has none, and on every page
//     after the last of the boxes, so the listings have somewhere to go.
//     dropEmptyDrawn takes off the ones they did not reach. A page between
//     boxes that has none stays without one: a page of ads, most likely.
//   - Nothing is drawn if a text frame is in the way on any of those pages
//     (textFrameInTheWay): the placement stops and names them.
// → { story, frames, folios, oneColumn: false, drawn }
function runLinerChain(id, pc) {
  const { doc } = pc;
  const pages = asList(doc.pages);
  const folioOf = (page) => folioOn(doc, page, pc.run) || String(page.name || '?');
  let start = 0;
  try { start = Math.max(0, Number(pc.page.documentOffset) || 0); } catch { /* the first page */ }
  const boxAt = new Map();
  for (let i = start; i < pages.length; i++) {
    const mine = asList(pages[i].textFrames).filter((f) => {
      try { return String(f.label || '') === LINER_FRAME_LABEL; } catch { return false; }
    });
    if (mine.length > 1) {
      throw new Error(`${folioOn(doc, pages[i], pc.run) || 'A page'} has ${mine.length} classified boxes. Join them into one, or select the box the classifieds start in.`);
    }
    if (mine.length) boxAt.set(i, mine[0]);
  }
  const boxes = [...boxAt.values()];
  const last = boxes.length ? Math.max(...boxAt.keys()) : start;
  const drawOn = [];
  if (!boxAt.has(start)) drawOn.push(start);
  for (let i = last + 1; i < pages.length; i++) drawOn.push(i);
  const vp = doc.viewPreferences;
  const sH = vp.horizontalMeasurementUnits, sV = vp.verticalMeasurementUnits;
  vp.horizontalMeasurementUnits = id.MeasurementUnits.POINTS;
  vp.verticalMeasurementUnits = id.MeasurementUnits.POINTS;
  const drawnAt = new Map();
  try {
    const blocked = drawOn.filter((i) => textFrameInTheWay(id, pages[i]));
    if (blocked.length) {
      const names = blocked.map((i) => folioOf(pages[i]));
      const which = names.length === 1 ? `${names[0]} has a text frame` : `${names.slice(0, -1).join(', ')} and ${names[names.length - 1]} have text frames`;
      const elsewhere = blocked[0] === start ? ` The classifieds start on the page in view, ${names[0]}: to start on another, double-click it in the Pages panel first.` : '';
      throw new Error(`${which} where a classified box would go. If it is your classified box, select it and place again. If not, move it out of the way.${elsewhere}`);
    }
    for (const f of boxes) {
      let prev = null;
      try { prev = f.previousTextFrame; } catch { /* none */ }
      if (!prev || boxes.some((b) => sameItem(b, prev))) continue;
      if (!cutThreadBefore(id, f)) {
        let from = '';
        try { from = ` from ${folioOf(prev.parentPage)}`; } catch { /* off the pages */ }
        throw new Error(`The classified box on ${folioOf(f.parentPage)} is threaded${from}, and the thread could not be cut. Unthread it by hand, then place again.`);
      }
    }
    for (const i of drawOn) drawnAt.set(i, drawLinerBox(id, pages[i]));
  } finally {
    vp.horizontalMeasurementUnits = sH;
    vp.verticalMeasurementUnits = sV;
  }
  const frames = [];
  for (let i = start; i < pages.length; i++) {
    const f = boxAt.get(i) || drawnAt.get(i);
    if (f) frames.push(f);
  }
  const drawn = [...drawnAt.values()];
  if (!frames.length) throw new Error('There is no page left to put the classifieds on.');
  for (const f of boxes) { try { f.parentStory.contents = ''; } catch { /* empty already */ } }
  for (let k = 1; k < frames.length; k++) {
    let next = null;
    try { next = frames[k - 1].nextTextFrame; } catch { /* none */ }
    if (!next || !sameItem(next, frames[k])) frames[k - 1].nextTextFrame = frames[k];
  }
  const folios = frames.map((f) => folioOn(doc, f.parentPage, pc.run) || '?');
  return { story: frames[0].parentStory, frames, folios, oneColumn: false, drawn };
}

// Take off the boxes runLinerChain drew that no text reached after the
// listings ended: the empty boxes at the end of the chain, the last one
// first, so each box taken off is the end of the thread. Removing a box from
// the middle of a thread crashed InDesign 2025 a moment later (2026-12-19,
// YBB), so an empty drawn box with text after it (a page of ads the listings
// flowed past) stays where it is. Never the designer's own boxes, and never
// the first. → the chain, updated.
function dropEmptyDrawn(chain) {
  if (!chain.drawn || !chain.drawn.length) return { ...chain, boxesDrawn: 0 };
  const frames = chain.frames.slice();
  const folios = chain.folios.slice();
  let dropped = 0;
  while (frames.length > 1) {
    const f = frames[frames.length - 1];
    let empty = false;
    try { empty = chain.drawn.some((d) => sameItem(d, f)) && f.characters.length === 0; } catch { /* keep it */ }
    if (!empty) break;
    try { f.remove(); } catch { break; }
    frames.pop();
    folios.pop();
    dropped++;
  }
  return { ...chain, frames, folios, boxesDrawn: chain.drawn.length - dropped };
}

// How many listings run past the story's last frame: the non-empty
// paragraphs that do not show. 0 when it fits.
function oversetListings(story) {
  try { if (!story.overflows) return 0; } catch { return 0; }
  let shown = -1;
  const frames = asList(story.textContainers);
  for (let i = frames.length - 1; i >= 0 && shown < 0; i--) {
    try { const ch = frames[i].characters; if (ch.length) shown = ch.item(-1).index; } catch { /* empty */ }
  }
  let n = 0;
  try {
    const paras = story.paragraphs;
    for (let i = paras.length - 1; i >= 0; i--) {
      const p = paras.item(i);
      let start;
      try { start = p.characters.item(0).index; } catch { continue; }
      if (start <= shown) break;
      if (String(p.contents || '').trim()) n++;
    }
  } catch { /* count what was read */ }
  return n || 1;
}

async function placeMarketplaceBlock(kind, items, styleMap, headerUrls = null) {
  const id = host();
  if (!Array.isArray(items) || !items.length) throw new Error('Nothing available to place.');
  // Every banner and photo is downloaded first, and the doScript below awaits
  // nothing. Awaiting downloads inside it left every banner unplaced (staging,
  // 2026-12-18); see updateSectionHeaders, which has always worked this way.
  const pre = await prefetchMarketplace(kind, items, headerUrls);
  return await new Promise((resolve, reject) => {
    id.app.doScript(
      () => {
        try { resolve(placeMarketplaceBlockAt(pageContext(), kind, items, styleMap, headerUrls, pre)); }
        catch (e) { reject(e); }
      },
      id.ScriptLanguage.UXPSCRIPT, undefined,
      id.UndoModes.ENTIRE_SCRIPT,
      `WVNews Print: place ${kind}`,
    );
  });
}

// The placement itself, on the page `pc` names (pageContextOf). Synchronous,
// to run inside a doScript: `pre` is what prefetchMarketplace downloaded for
// these items, and without it the block places with text headers only.
function placeMarketplaceBlockAt(pc, kind, items, styleMap, headerUrls = null, pre = null) {
  const id = host();
  const banners = (pre && pre.banners) || {};
  const photos = (pre && pre.photos) || {};
  if (!Array.isArray(items) || !items.length) throw new Error('Nothing available to place.');
  const { doc, page } = pc;
  const fmt = {
    font: CONTENT_BLOCK.font,
    pointSize: CONTENT_BLOCK.pointSize,
    leading: CONTENT_BLOCK.leading,
    justification: id.Justification.LEFT_JUSTIFIED,
  };

  // ── Legals ───────────────────────────────────────────────
  // 1-column legals all flow into ONE shared block. Every legal
  // wider than 1 column gets its OWN block, sized to its column
  // width, with a 0.0625" text wrap and an optional 1pt border.
  if (kind === 'legals') {
    const oneCol = items.filter(l => (Number(l.columnCount) || 1) <= 1);
    const multi  = items.filter(l => (Number(l.columnCount) || 1) > 1);
    // The LEGALS banner (section-headers/legals.pdf) heads the section:
    // anchored at the top of the 1-column block, which the section
    // starts with at the left margin. Michael 2026-11-18. With only
    // multi-column notices on the page, that block holds just the
    // banner, so the section still gets its header. No art → no banner,
    // as before.
    const bannerSlug = headerSlugFor('Legals', banners);

    // Lay the blocks out left-to-right, computed in points.
    const vp = doc.viewPreferences;
    const sH = vp.horizontalMeasurementUnits, sV = vp.verticalMeasurementUnits;
    vp.horizontalMeasurementUnits = id.MeasurementUnits.POINTS;
    vp.verticalMeasurementUnits = id.MeasurementUnits.POINTS;
    const plan = [];
    try {
      const b = page.bounds;
      const mp = page.marginPreferences;
      const mLeft = typeof mp.left === 'number' ? mp.left : 36;
      const mRight = typeof mp.right === 'number' ? mp.right : 36;
      const mBottom = typeof mp.bottom === 'number' ? mp.bottom : 36;
      const top = b[0] + FOLIO_OFFSET_IN * 72; // below the folio
      const colH = (b[2] - b[0]) - FOLIO_OFFSET_IN * 72 - mBottom;
      const heightPt = colH > 72 ? colH : 288;
      const GAP = 9;
      // Where each block goes, worked out before any is drawn.
      const spots = [];
      // 1-column legals flow from the LEFT margin (and thread right).
      if (oneCol.length || bannerSlug) {
        spots.push({ x: b[1] + mLeft, widthIn: CONTENT_BLOCK.widthIn, legals: oneCol, multi: false, border: false, banner: bannerSlug });
      }
      // Multi-column legals anchor to the RIGHT margin, stacking
      // right-to-left, so they don't collide with the left-column flow.
      let rightCursor = b[3] - mRight;
      for (const l of multi) {
        const w = legalColumnWidthIn(l.columnCount);
        const x = rightCursor - w * 72;
        spots.push({ x, widthIn: w, legals: [l], multi: true, border: !!l.border });
        rightCursor = x - GAP;
      }
      // In a spread, a block stacked past this page would sit on the
      // facing one. Say so before drawing anything.
      const others = pc.run ? otherPagesAcross(page) : [];
      if (spots.some((sp) => landsOn(others, sp.x, sp.x + sp.widthIn * 72))) {
        throw new Error(`These legal notices are too wide together for ${pc.folio || 'this page'}: some would land on the facing page. Place them on a page with room for them.`);
      }
      for (const sp of spots) {
        const frame = page.textFrames.add({ geometricBounds: [top, sp.x, top + heightPt, sp.x + sp.widthIn * 72] });
        plan.push({ ...sp, frame });
      }
    } finally {
      vp.horizontalMeasurementUnits = sH;
      vp.verticalMeasurementUnits = sV;
    }
    if (!plan.length) throw new Error('Nothing to place.');
    let overset = false;
    for (const p of plan) {
      const blocks = buildLegalBlocks(p.legals, { banner: !!p.banner });
      if (blocks.length) applyRichTextToFrame(id, p.frame, blocks, fmt);
      // Same placer as a classified category banner: a hair under the
      // column width (a full-width inline object oversets the line).
      if (p.banner) {
        placeClassifiedHeader(id, doc, p.frame, 0, banners[p.banner], p.banner, CONTENT_BLOCK.widthIn * 72 - 1);
      }
      // Per-frame styling for multi-column notices, re-applied to any
      // continuation frames so the border/wrap carries across the thread.
      const decorate = p.multi ? (f) => {
        if (p.border) {
          applyFrameBorder(id, doc, f, 1);
          // Bordered notice: inset T0 / B0 / L0.0125" / R0.0125" (0.9pt).
          applyFrameInset(id, doc, f, 0, 0.9, 0, 0.9);
        }
        applyTextWrap(f, 4.5); // 0.0625 in standoff
      } : null;
      if (decorate) decorate(p.frame);
      // Multi-column blocks sit at the right margin, so any overflow
      // threads leftward to stay on the page.
      if (fitOrThread(id, doc, page, p.frame, p.widthIn, decorate, p.multi).overset) overset = true;
    }
    return { placed: items.length, frame: '', folio: pc.folio, overset };
  }

  // ── Classifieds / obits: a single 1-column block ─────────
  // In a spread or a whole-edition document, classifieds go into the
  // story of the selected text frame instead, which the designer has
  // threaded from page to page around the ads (§10.1).
  let chain = (kind === 'classifieds' && pc.run) ? linerChainFor(id, pc) : null;
  const frame = chain ? chain.frames[0] : createContentBlockFrame(id, doc, page, CONTENT_BLOCK.widthIn);
  if (kind === 'classifieds') {
    // A category gets a header graphic only if art is available for it:
    // its own banner, or (an old category name) the banner drawn for it.
    const resolveHeaderSlug = (cat) => headerSlugFor(cat, banners);
    const { blocks, headerIdx, headerAnchors, photoAnchors, adPara } = buildClassifiedBlocks(items, resolveHeaderSlug);
    if (!blocks.length) throw new Error('Nothing to place.');
    applyRichTextToFrame(id, frame, blocks, fmt);
    // Style the remaining TEXT category headers (categories with no art).
    try {
      const styleName = (styleMap && styleMap.paragraph && (styleMap.paragraph.classifiedHeader || styleMap.paragraph.classifiedCategory)) || 'Classified Category';
      const style = doc.paragraphStyles.itemByName(styleName);
      if (style && style.isValid) {
        const paras = frame.parentStory.paragraphs;
        for (const i of headerIdx) {
          if (i >= paras.length) continue;
          paras.item(i).applyParagraphStyle(style, true);
          keepWithNextLines(paras.item(i));
        }
      }
    } catch (e) { console.warn('[wvnews-print] classified header styling skipped:', e?.message || e); }
    // Bold and featured, as the build sets them. Paragraph indexes still
    // hold: the inline banners and photos below go into empty paragraphs.
    applyClassifiedAddOns(doc, frame.parentStory, adPara);
    // STEP 1: thread the block, so every paragraph is set in a frame,
    // then anchor each category's header graphic into its placeholder
    // and each paid photo above its listing (anchorInlines). A banner
    // anchored before threading sat in overset text past the first
    // column and failed (2026-12-18). Each is sized to the column it lands
    // in (a broadsheet column here, 1.8875 in in YBB), a hair NARROWER: an
    // inline object equal to the line width oversets and spins fitOrThread
    // into empty columns. The width passed is for a column it cannot read.
    //
    // A designer's chain is not threaded: a banner or photo whose text
    // does not fit it is left out, and Update Section Headers places
    // the banners once the designer has made room.
    //
    // The feed sends a photo url only for a listing billed for a photo
    // with a file attached, so the presence of an anchor IS the
    // decision — see the marketplace route's classifieds branch.
    if (!chain) fitOrThread(id, doc, page, frame, CONTENT_BLOCK.widthIn, null);
    anchorInlines(id, doc, frame, { banners: headerAnchors, photos: photoAnchors }, { banners, photos }, CONTENT_BLOCK.widthIn * 72 - 1);
    // Record stable category boundaries so "Update Section Headers"
    // can re-sync column banners after the artist reshapes columns.
    if (headerUrls) {
      const catHeads = [
        ...headerAnchors.map(a => ({ paraIdx: a.paraIdx, slug: a.slug })),
        ...headerIdx.map(i => ({ paraIdx: i, slug: null })),
      ];
      recordCategoryBoundaries(frame, catHeads);
    }
    // The chain is the designer's: its frames are labelled as the
    // liner story, which check-in cuts at each page edge, and what
    // does not fit is counted, because check-in refuses it.
    let overset = false;
    if (chain) {
      for (const f of chain.frames) { try { f.label = LINER_FRAME_LABEL; } catch (e) {} }
      chain = dropEmptyDrawn(chain);
    } else {
      // The banners and photos made the text longer: thread on from the
      // last frame.
      overset = fitOrThread(id, doc, page, lastFrameOf(frame), CONTENT_BLOCK.widthIn, null).overset;
    }
    // STEP 2: repeat the current category's header atop every column
    // (same engine the "Update Section Headers" button re-runs). It
    // draws a banner across the top of each frame, so only for
    // one-column frames.
    if (headerUrls && (!chain || chain.oneColumn)) {
      try {
        // From the banners prefetchMarketplace downloaded.
        _syncColumnHeaders(id, doc, frame, headerUrls);
      } catch (e) { console.warn('[wvnews-print] column header repeat skipped:', e?.message || e); }
    }
    return {
      placed: items.length, frame: frame.name || '', folio: pc.folio, overset,
      ...(chain
        ? { chain: true, folios: chain.folios, leftOver: oversetListings(frame.parentStory), boxes: chain.drawn ? { drawn: chain.boxesDrawn || 0 } : null }
        : { columns: columnCountOf(frame) }),
    };
  }
  // Obits: styled blocks in one threaded column, each with its
  // portrait anchored inline at the top of the obit.
  const { blocks, photoAnchors } = buildObitBlocks(items);
  if (!blocks.length) throw new Error('Nothing to place.');
  applyRichTextToFrame(id, frame, blocks, fmt);
  // Thread first, then the portraits, then thread on: as for the
  // classifieds' banners, a portrait can only be anchored in text
  // that is set in a frame.
  fitOrThread(id, doc, page, frame, CONTENT_BLOCK.widthIn, null);
  anchorInlines(id, doc, frame, { photos: photoAnchors }, { banners, photos }, 0);
  const { overset } = fitOrThread(id, doc, page, lastFrameOf(frame), CONTENT_BLOCK.widthIn, null);
  return { placed: items.length, frame: frame.label || frame.name || '', folio: pc.folio, overset, columns: columnCountOf(frame) };
}

// How many frames a placed block's story runs through: the columns the
// panel's message names.
function columnCountOf(frame) {
  try { return frame.parentStory.textContainers.length || 0; } catch (e) { return 0; }
}

async function placePhotoInSelection(photo, story) {
  if (!photo || !photo.url) throw new Error('Story has no photo.');
  const id = host();
  return await new Promise((resolve, reject) => {
    id.app.doScript(
      async () => {
        try {
          const sel = id.app.selection;
          if (!sel || !sel.length) throw new Error('Select an image frame first.');
          const frame = sel[0];
          if (groupedStoryMessage(frame, 'image frame')) throw new Error(groupedStoryMessage(frame, 'image frame'));
          // The caption is looked for on the photo's own page: in a spread,
          // the facing page's captionFrame belongs to another story (§6.3).
          const pc = pageContext();
          const buf = await fetchBinary(photo.url);
          const ext = (photo.url.split('?')[0].split('.').pop() || 'jpg').slice(0, 4);
          const tempPath = await writeTemp(`${story.id}-photo.${ext}`, buf);
          frame.place(tempPath);
          toning.stampPhoto(frame, story, photo);
          try { frame.fit(id.FitOptions.PROPORTIONALLY); } catch {}
          const caption = frameNamed(itemsOnPage(pc), 'captionFrame');
          if (caption) {
            caption.parentStory.contents = '';   // an earlier photo's words
            flowCaptionCredit(activeDocument(), caption, photo.caption, photo.credit, null);
          }
          resolve({
            documentName: pc.fileName,
            page: pc.folio,
            framesBound: ['photo'],
          });
        } catch (e) { reject(e); }
      },
      id.ScriptLanguage.UXPSCRIPT, undefined,
      id.UndoModes.ENTIRE_SCRIPT,
      `WVNews Print: place photo`,
    );
  });
}

// Blox-style "story package" builder: operator draws ONE bounding
// rectangle defining where the entire story should sit on the page,
// selects it, and clicks Place. The plugin computes positions for
// each region inside those bounds and creates labeled sub-frames:
//
//    ┌──────────────┐  ← bounding rect (user-drawn)
//    │  photo       │  ← photoFrame
//    │  cutline     │  ← captionFrame    (the credit in IMR, then IMU)
//    │  headline    │  ← headlineFrame   (HD HDB Head Bold)   ┐ bodyFrame starts
//    │  deck        │  ← deckFrame       (HDS)                │ at the headline's
//    │  byline      │  ← in bodyFrame    (BY1, then BY2)      │ top and flows
//    │  body...     │  ← bodyFrame       (BCJ)                ┘ around it
//    └──────────────┘
//
// Then it flows the story's content into each labeled frame and
// applies the right paragraph style. The original bounding rectangle
// is removed (it was just a placement hint).
async function placeStoryIntoSelectedFrame(story, styleMap) {
  const id = host();
  console.log('[wvnews-print] building story package from bounding box; story:', story?.id, story?.headline);
  return await new Promise((resolve, reject) => {
    id.app.doScript(
      async () => {
        try {
          const sel = id.app.selection;
          if (!sel || !sel.length) throw new Error('Draw a text frame to mark the story area, then select it.');
          let bounds = sel[0];
          // If the selection is a text cursor / insertion point / text run
          // inside a frame (common when drawing with the Type tool), walk
          // up to the parent text frame.
          if (bounds.constructor && /^(InsertionPoint|Character|Word|Line|Paragraph|Story|Text)$/.test(bounds.constructor.name)) {
            try { bounds = bounds.parentTextFrames[0] || bounds.parent; } catch { /* try parent */ }
          }
          if (!bounds) throw new Error('Could not resolve the selected frame.');
          // Force the document's ruler units to points for the duration
          // of our geometry math. Otherwise we'd be doing arithmetic on
          // values that could be inches, mm, picas, etc., and our fixed
          // gap/heights (in pt) would mean different things.
          const doc = activeDocument();
          const origVUnits = doc.viewPreferences.verticalMeasurementUnits;
          const origHUnits = doc.viewPreferences.horizontalMeasurementUnits;
          doc.viewPreferences.verticalMeasurementUnits = id.MeasurementUnits.POINTS;
          doc.viewPreferences.horizontalMeasurementUnits = id.MeasurementUnits.POINTS;

          let bb;
          try { bb = bounds.geometricBounds; }
          catch { throw new Error('Selection is not a frame. Draw a text frame with the Type tool, then switch to the Selection tool (V) and click the frame.'); }
          const [by1, bx1, by2, bx2] = bb;
          const width = bx2 - bx1;
          const height = by2 - by1;
          console.log('[wvnews-print] bounds (pt):', JSON.stringify(bb), 'w=', width.toFixed(1), 'h=', height.toFixed(1));
          if (width < 60 || height < 100) {
            doc.viewPreferences.verticalMeasurementUnits = origVUnits;
            doc.viewPreferences.horizontalMeasurementUnits = origHUnits;
            throw new Error(`Bounding box too small (${width.toFixed(0)}×${height.toFixed(0)}pt). Draw a larger frame (at least ~0.8"×1.4").`);
          }
          const page = bounds.parentPage;
          if (!page) {
            doc.viewPreferences.verticalMeasurementUnits = origVUnits;
            doc.viewPreferences.horizontalMeasurementUnits = origHUnits;
            throw new Error('Could not resolve the page containing the bounding box.');
          }
          console.log('[wvnews-print] target page:', page.name);

          const { created, warnings } = layoutStoryBoxes(doc, page, bb, story, styleMap, {
            sidePhoto: halfWidthPhoto(columnsForWidth(width)),
          });
          await placeStoryPhoto(created.photo, story, created);

          // Remove the original bounding rectangle (it was just a hint).
          try { bounds.remove(); } catch (e) {
            console.warn('[wvnews-print] could not remove bounding rectangle:', e);
          }

          const framesBound = Object.entries(created)
            .filter(([, f]) => !!f)
            .map(([k]) => k);

          // Stamp every created frame with the asset ID so we can later
          // detect whether the operator has deleted the story off the
          // page. insertLabel is a key/value scratchpad on each
          // pageItem, separate from the script label.
          if (story && story.id) {
            for (const [, f] of Object.entries(created)) {
              if (!f) continue;
              try { f.insertLabel('wvnews-asset-id', String(story.id)); }
              catch (e) { /* best-effort */ }
            }
          }

          // Restore the document's original ruler units.
          try {
            doc.viewPreferences.verticalMeasurementUnits = origVUnits;
            doc.viewPreferences.horizontalMeasurementUnits = origHUnits;
          } catch { /* best-effort */ }

          // The page the box was drawn on, not the page in view.
          const pc = contextFor(doc, page);
          resolve({
            documentName: pc.fileName,
            page: pc.folio,
            framesBound,
            warnings,
          });
        } catch (e) {
          console.error('[wvnews-print] story package build error:', e);
          reject(e);
        }
      },
      id.ScriptLanguage.UXPSCRIPT, undefined,
      id.UndoModes.ENTIRE_SCRIPT,
      `WVNews Print: build story package`,
    );
  });
}

// ── The story builder ─────────────────────────────────────────────────
//
// One story, drawn as finished boxes inside a rectangle. Drawing a box on the
// Budget tab and Build's `story-N` boxes both use it, so a story looks the
// same however it got on the page (DESIGN-story-placement.md).

const DEFAULT_STYLES = {
  headline: 'HD HDB Head Bold', deck: 'HDS Head Subheadline',
  byline: 'BY1 Byline 1', byline2: 'BY2 Byline 2', body: 'BCJ Body Copy Justified',
  caption: 'IMU Image Cutline Caption', credit: 'IMR Image Credit', jumpOut: 'JTL Jump Turnline',
  mugName: 'IMN Image Mugshot Name',
};

// The paragraph style for a part of a story, or null when the document has
// none by that name. A second byline line with no style of its own takes the
// first line's; a lead-in paragraph takes the body's.
function storyStyle(doc, styleMap, key) {
  const name = (styleMap && styleMap.paragraph && styleMap.paragraph[key]) || DEFAULT_STYLES[key];
  if (name) {
    try { const st = doc.paragraphStyles.itemByName(name); if (st && st.isValid) return st; } catch { /* none */ }
  }
  if (key === 'byline2') return storyStyle(doc, styleMap, 'byline');
  if (key === 'bodyFirst') return storyStyle(doc, styleMap, 'body');
  return null;
}

// Style a text's paragraphs, one key each, from the first one on.
function styleStoryParagraphs(doc, text, keys, styleMap) {
  const styles = {};
  const paras = text.paragraphs;
  for (let i = 0; i < keys.length && i < paras.length; i++) {
    const key = keys[i];
    if (!key) continue;
    if (!(key in styles)) styles[key] = storyStyle(doc, styleMap, key);
    if (!styles[key]) continue;
    try { paras.item(i).applyParagraphStyle(styles[key], true); } catch { /* the words still print */ }
  }
}

// A byline's paragraphs: the name (BY1), then the title and anything else (BY2).
function bylineRegions(byline) {
  return splitBylineByCommas(byline).split('\r').filter(Boolean)
    .map((text, i) => ({ text, key: i ? 'byline2' : 'byline' }));
}

// Run `fn` with the document measuring in points, then put its rulers back.
function withPoints(doc, fn) {
  const id = host();
  let vp = null, h = null, v = null;
  try {
    vp = doc.viewPreferences;
    h = vp.horizontalMeasurementUnits; v = vp.verticalMeasurementUnits;
    vp.horizontalMeasurementUnits = id.MeasurementUnits.POINTS;
    vp.verticalMeasurementUnits = id.MeasurementUnits.POINTS;
  } catch { /* measured as it is */ }
  try { return fn(); } finally {
    try { if (vp) { vp.horizontalMeasurementUnits = h; vp.verticalMeasurementUnits = v; } } catch { /* best-effort */ }
  }
}

// Make a text frame as deep as its text, and no deeper than `maxBottom`. The
// automatic sizing is switched off again, so the box can be resized by hand.
function fitTextHeight(frame, maxBottom = Infinity) {
  const id = host();
  try {
    const tfp = frame.textFramePreferences;
    tfp.autoSizingReferencePoint = id.AutoSizingReferenceEnum.TOP_CENTER_POINT;
    tfp.autoSizingType = id.AutoSizingTypeEnum.HEIGHT_ONLY;
    try { frame.parentStory.recompose(); } catch { /* composed on read */ }
    const gb = Array.from(frame.geometricBounds);
    tfp.autoSizingType = id.AutoSizingTypeEnum.OFF;
    frame.geometricBounds = [gb[0], gb[1], Math.min(gb[2], maxBottom), gb[3]];
  } catch (e) { console.warn('[wvnews-print] could not fit a box to its text:', e?.message || e); }
  return frame.geometricBounds[2];
}

// InDesign shows none of a headline whose word is wider than its box, however
// deep the box. Step the type down until the word fits. Returns the sizes in
// points, or null when the size was left alone.
function fitWidestWord(frame, maxBottom) {
  const text = frame.parentStory;
  if (!storyOverset(text) || frame.geometricBounds[2] >= maxBottom - 0.5) return null;
  const from = Number(text.pointSize);
  const set = Number(text.leading);
  const leading = set > 0 && set < 1000 ? set : 0;   // automatic leading reads as an enum
  if (!from) return null;
  for (let to = Math.ceil(from) - 1; to >= 14; to--) {
    text.pointSize = to;
    if (leading) text.leading = (leading * to) / from;
    fitTextHeight(frame, maxBottom);
    if (!storyOverset(text)) return { from, to };
  }
  text.pointSize = from;
  if (leading) text.leading = leading;
  fitTextHeight(frame, maxBottom);
  return null;
}

// A text frame's inset as [top, left, bottom, right]; one number means all four.
function insetsOf(frame) {
  let v = 0;
  try { v = frame.textFramePreferences.insetSpacing; } catch { /* none */ }
  if (typeof v === 'number') return [v, v, v, v];
  const a = Array.from(v || []);
  return a.length === 4 ? a.map((n) => Number(n) || 0) : Array(4).fill(Number(a[0]) || 0);
}

// Whether a frame prints something of its own: a border or a background.
function hasPaint(it) {
  const inked = (swatch) => { try { return !!swatch && !!swatch.name && swatch.name !== 'None'; } catch { return false; } };
  try { if (Number(it.strokeWeight) > 0 && inked(it.strokeColor)) return true; } catch { /* no stroke */ }
  try { return inked(it.fillColor); } catch { return false; }
}

// Body text flows around the boxes on top of it, and pushes nothing itself:
// with a wrap of its own it would push the headline's words out of their box.
function bodyTakesWrap(frame) {
  try { frame.textWrapPreferences.textWrapMode = host().TextWrapModes.NONE; } catch { /* none to take off */ }
  try { frame.textFramePreferences.ignoreWrap = false; } catch { /* as it was */ }
}

const PACKAGE_LABELS = {
  kicker: 'kickerFrame', headline: 'headlineFrame', deck: 'deckFrame',
  photo: 'photoFrame', caption: 'captionFrame', body: 'bodyFrame',
};
// Mugs are numbered; Build's carry their story's number as well (`mug-2-1`).
const labelFor = (labels, key) => labels[key]
  || key.replace(/^mug(Name)?(\d+)$/, (_, name, n) => (labels.mugs ? `mug${name ? 'name' : ''}-${labels.mugs}-${n}` : `mug${name || ''}Frame${n}`));

// Draw a story's boxes inside `bounds` (points) and fill in their text. The
// photo goes in after, with placeStoryPhoto: it has to be downloaded.
//   bounds          may be null with opts.bodyFrame: that frame's own
//   opts.labels     script labels by part
//   opts.bodyFrame  a frame to use as the body instead of drawing one. With a
//                   border or background it keeps its size, and the other
//                   boxes sit inside it.
//   opts.photo      false when the photo has a box of its own on the page
//   opts.sidePhoto  { columns, of }: put the photo under the headline, at the
//                   right, that many of the body's columns wide
//   opts.headSize   the headline's size in points, instead of its style's
//   opts.kicker, opts.dateline, opts.leadIn   Build's extras
//   opts.columns    (frame) => sets the body's columns
//   opts.where      the page, for the warnings
// → { created: { photo, caption, kicker, headline, deck, body }, warnings }
function layoutStoryBoxes(doc, page, bounds, story, styleMap, opts = {}) {
  return withPoints(doc, () => {
    const labels = opts.labels || PACKAGE_LABELS;
    const where = opts.where || 'this page';
    const created = {};
    const drawn = [];
    const warnings = [];
    let [top, left, bottom, right] = Array.from(bounds || opts.bodyFrame.geometricBounds);
    const boxed = !!opts.bodyFrame && hasPaint(opts.bodyFrame);
    const outer = [top, left, bottom, right];
    if (opts.bodyFrame) {
      const [it, il, ib, ir] = insetsOf(opts.bodyFrame);
      top += it; left += il; bottom -= ib; right -= ir;
    }
    const width = right - left;
    const height = bottom - top;
    let y = top;

    const place = (kind, key, box) => {
      const frame = page[kind].add({ geometricBounds: box, label: labelFor(labels, key) });
      drawn.push(frame);
      created[key] = frame;
      if (opts.bodyFrame) { try { frame.itemLayer = opts.bodyFrame.itemLayer; } catch { /* the active layer */ } }
      return frame;
    };
    // A box of type at `y`, as deep as its words. Moves `y` to its foot.
    const textBox = (key, value, insetBelow = 0, x = left) => {
      const frame = place('textFrames', key, [y, x, Math.min(bottom, y + 60), right]);
      if (insetBelow) { try { frame.textFramePreferences.insetSpacing = [0, 0, insetBelow, 0]; } catch { /* none */ } }
      if (key === 'caption') {
        flowCaptionCredit(doc, frame, story.photo.caption, story.photo.credit, styleMap);
      } else {
        frame.parentStory.contents = storyFieldText(key, value);
        styleStoryParagraphs(doc, frame.parentStory, [key], styleMap);
      }
      y = fitTextHeight(frame, bottom);
      applyTextWrap(frame, STORY_WRAP[key]);
      return frame;
    };

    try {
      const set = photosFor(story);
      const photo = opts.photo === false ? null : set.photo;
      const photoAt = (x, room) => {
        const h = photoHeight(photo, right - x, room);
        applyTextWrap(place('rectangles', 'photo', [y, x, y + h, right]), STORY_WRAP.photo);
        y += h + STORY_WRAP.photo[2];
        if (photo.caption || photo.credit) { textBox('caption', '', 0, x); y += STORY_WRAP.caption[2]; }
      };
      const side = photo && photo.url && opts.sidePhoto;
      if (photo && photo.url && !side) photoAt(left, height);
      if (opts.kicker && story.kicker) textBox('kicker', story.kicker);

      // The body starts level with the headline, whose wrap moves the text
      // down. Drawn before the headline, so the headline is on top to click.
      let body = opts.bodyFrame;
      if (!body) body = place('textFrames', 'body', [y, left, bottom, right]);
      else if (!boxed) body.geometricBounds = [Math.min(y, outer[2] - 1), outer[1], outer[2], outer[3]];
      created.body = body;
      bodyTakesWrap(body);

      if (story.headline) {
        const head = textBox('headline', story.headline, 13.5);
        if (opts.headSize) {
          const text = head.parentStory;
          const from = Number(text.pointSize);
          const leading = Number(text.leading);   // automatic leading reads as an enum
          // A long headline gives way before it crowds out the story.
          for (let to = opts.headSize; to >= 18; to -= 2) {
            text.pointSize = to;
            if (from && leading > 0 && leading < 1000) text.leading = (leading * to) / from;
            y = fitTextHeight(head, bottom);
            if (y - head.geometricBounds[0] <= height * 0.35) break;
          }
        }
        const size = fitWidestWord(head, bottom);
        if (size) {
          y = head.geometricBounds[2];
          warnings.push(`HEADLINE MADE SMALLER — "${firstWords(story.headline)}" on ${where} is ${size.to} pt, not ${size.from}, `
            + 'because its longest word is wider than the box.');
        }
        const { shown, total } = shownLength(head.parentStory, head);
        if (shown < total) {
          warnings.push(`HEADLINE CUT OFF — "${firstWords(story.headline)}" shows ${shown} of ${total} characters `
            + `in its box on ${where}. Shorten it, or make the story's box wider.`);
        }
      }
      if (story.deck && bottom - y < Math.max(30, opts.headSize ? 120 : 0)) {
        warnings.push(`SUBHEAD LEFT OFF — "${firstWords(story.headline)}" on ${where} has no room for it.`);
      } else if (story.deck) textBox('deck', story.deck, 9);
      // On top of the body, whose columns outside the photo run past it.
      if (side && bottom - y > 60) {
        const { columns, of } = opts.sidePhoto;
        photoAt(right - (columns * (width + 9)) / of + 9, bottom - y);
      }

      // The mugs sit in the text, each at the right of a column of its own from
      // the first one on, as the old Blox blocks had them. Columns under a side
      // photo are left to it.
      const placeMugs = (columns) => {
        const open = Math.max(1, columns - (side && created.photo ? opts.sidePhoto.columns : 0));
        const step = (width + 9) / columns;
        const foot = Array(open).fill(y);
        set.mugs.forEach((mug, i) => {
          const col = i % open;
          const x = left + col * step + Math.max(0, step - 9 - MUG_PT.width);
          const top0 = foot[col];
          if (top0 + MUG_PT.height > bottom) {
            warnings.push(`MUGSHOT LEFT OFF — "${firstWords(story.headline)}" on ${where} has no room for ${mug.caption || 'a mugshot'}.`);
            return;
          }
          const n = i + 1;
          const x2 = x + MUG_PT.width;
          applyTextWrap(place('rectangles', `mug${n}`, [top0, x, top0 + MUG_PT.height, x2]), STORY_WRAP.mug);
          let end = top0 + MUG_PT.height + STORY_WRAP.mug[2];
          if (mug.caption) {
            const name = place('textFrames', `mugName${n}`, [end, x, Math.min(bottom, end + 40), x2]);
            name.parentStory.contents = storyFieldText('caption', mug.caption);
            styleStoryParagraphs(doc, name.parentStory, ['mugName'], styleMap);
            end = fitTextHeight(name, bottom) + STORY_WRAP.mugName[2];
            applyTextWrap(name, STORY_WRAP.mugName);
          }
          foot[col] = end + STORY_WRAP.mug[0];
        });
      };

      if (opts.columns) opts.columns(body);
      else {
        try {
          body.textFramePreferences.textColumnCount = columnsForWidth(width);
          body.textFramePreferences.textColumnGutter = 9;
        } catch (e) { console.warn('[wvnews-print] could not set body columns:', e); }
      }
      if (set.mugs.length) {
        let columns = 1;
        try { columns = Number(body.textFramePreferences.textColumnCount) || 1; } catch { /* one column */ }
        placeMugs(columns);
      }
      // The text goes in at the back and everything else in front of it, so a
      // photo or cutline is never behind the story (Sarah Gaynor, 2026-12-30).
      for (const f of drawn) {
        if (f === body) continue;
        try { f.bringToFront(); } catch { /* in the order it was drawn */ }
      }
      const regions = bylineRegions(story.byline);
      if (opts.dateline && story.dateline) regions.push({ text: storyFieldText('dateline', story.dateline), key: 'dateline' });
      storyParagraphs(story.bodyText || story.bodyHtml || story.body).forEach((text, i) => {
        regions.push({ text, key: i === 0 && opts.leadIn ? 'bodyFirst' : 'body' });
      });
      body.parentStory.contents = '';
      body.parentStory.contents = regions.map((r) => r.text).join('\r');
      styleStoryParagraphs(doc, body.parentStory, regions.map((r) => r.key), styleMap);
      const { shown, total } = shownLength(body.parentStory, body);
      if (total && !shown) {
        warnings.push(`STORY NOT SHOWING — "${firstWords(story.headline)}" shows none of its ${total} characters `
          + `on ${where}. Its headline and photo fill the box: make the box deeper or wider.`);
      }
      return { created, warnings };
    } catch (e) {
      // Leave nothing half-built behind.
      for (const f of drawn) { try { f.remove(); } catch { /* gone */ } }
      if (opts.bodyFrame) { try { opts.bodyFrame.geometricBounds = outer; } catch { /* as it is */ } }
      throw e;
    }
  });
}

// Whether a snippet's story box can be built out into separate boxes. One too
// small for them, or threaded to another, takes the story as one run of text.
function storyFitsBoxes(doc, frame) {
  try { if (asList(frame.parentStory.textContainers).length > 1) return false; } catch { /* one frame */ }
  return withPoints(doc, () => {
    const [top, left, bottom, right] = Array.from(frame.geometricBounds);
    return right - left >= 60 && bottom - top >= 100;
  });
}

// Download a story's photo into its box, filling it edge to edge, and its
// mugs into theirs (`created` is what layoutStoryBoxes drew).
async function placeStoryPhoto(frame, story, created = {}) {
  const fill = async (box, photo, name) => {
    if (!box || !photo || !photo.url) return false;
    const ok = await placeUrlIntoFrame(box, photo.url, `${story.id || 'story'}-${name}`);
    if (ok) toning.stampPhoto(box, story, photo);
    if (ok) { try { box.fit(host().FitOptions.FILL_PROPORTIONALLY); } catch { /* as placed */ } }
    return ok;
  };
  const { photo, mugs } = photosFor(story);
  const ok = await fill(frame, photo, 'photo');
  for (let i = 0; i < mugs.length; i++) await fill(created[`mug${i + 1}`], mugs[i], `mug${i + 1}`);
  return ok;
}

// Blox-style combined flow: build the entire story into one stream
// (headline, deck, byline, dateline, body paragraphs), then walk the
// resulting paragraphs and stamp each region with its matching
// paragraph style from the style map.
async function flowCombinedStoryStream(frame, story, styleMap, opts = {}) {
  const includeHeadline = !!opts.includeHeadline;
  const includeByline = opts.includeByline !== false;   // default true
  if (!frame.parentStory) return;

  // Build the stream + remember which paragraph index gets which style.
  const regions = [];   // { text, styleKey }
  function add(text, styleKey) {
    if (text == null || text === '') return;
    for (const p of storyParagraphs(storyFieldText(styleKey, text))) regions.push({ text: p, styleKey });
  }

  // When called for a labeled `storyFrame` (multi-frame layout where
  // headline/deck/kicker live in their own frames), opts.includeHeadline
  // is false and we only pour byline + dateline + body into the
  // running-copy frame.
  //
  // When called from placeStoryIntoSelectedFrame (Blox-style one-frame
  // mode), opts.includeHeadline is true and EVERYTHING goes into the
  // single frame — kicker, headline, deck, byline, dateline, body —
  // each region tagged with its matching paragraph style.
  if (includeHeadline) {
    if (story.kicker)    add(story.kicker,    'kicker');
    if (story.headline)  add(story.headline,  'headline');
    if (story.deck)      add(story.deck,      'deck');
  }
  if (includeByline && story.byline)    for (const r of bylineRegions(story.byline)) regions.push({ text: r.text, styleKey: r.key });
  if (includeByline && story.dateline)  add(story.dateline,  'dateline');
  // Body — split paragraphs. Prefer plain text for clean line breaks;
  // `body` is the field name on edition asset-content payloads.
  const body = story.bodyText || story.bodyHtml || story.body || '';
  add(body, 'body');
  // First body paragraph gets the bodyFirst style if defined (drop-cap variant).
  // We tag it specifically so the styling loop below can use it.
  for (let i = regions.length - 1; i >= 0; i--) {
    if (regions[i].styleKey === 'body') {
      regions[i].styleKey = 'bodyFirst';
      break;
    }
  }
  // We tagged the LAST body para as bodyFirst above which is wrong;
  // we want the FIRST. Re-do: find the first body para and tag it.
  // (Easier than reasoning about the search direction.)
  let firstBodyIdx = -1;
  for (let i = 0; i < regions.length; i++) {
    if (regions[i].styleKey === 'body' || regions[i].styleKey === 'bodyFirst') {
      firstBodyIdx = i;
      break;
    }
  }
  if (firstBodyIdx >= 0) {
    for (let i = 0; i < regions.length; i++) {
      if (regions[i].styleKey === 'bodyFirst') regions[i].styleKey = 'body';
    }
    regions[firstBodyIdx].styleKey = 'bodyFirst';
  }

  const text = regions.map(r => r.text).join('\r');
  frame.parentStory.contents = '';
  frame.parentStory.contents = text;

  // Now walk the resulting paragraphs and apply each region's style.
  // After the assignment above, paragraphs map 1:1 with regions.
  const paras = frame.parentStory.paragraphs;
  const doc = activeDocument();
  const id = host();
  // In a multi-column box, the headline/deck/kicker should span all
  // columns while the byline + body flow within them — so the combined
  // box reads like the separate-frame layout.
  const SPAN_KEYS = { kicker: 1, headline: 1, deck: 1 };
  for (let i = 0; i < regions.length && i < paras.length; i++) {
    const styleKey = regions[i].styleKey;
    try {
      const style = storyStyle(doc, styleMap, styleKey);
      if (style) paras.item(i).applyParagraphStyle(style, true);
    } catch { /* style application is best-effort */ }
    // After the style: clearing overrides (the `true` above) puts the span
    // back to one column. A headline word wider than that fits nowhere, and
    // the box then shows none of the story (Opinion, 2026-12-21).
    try {
      paras.item(i).spanColumnType = SPAN_KEYS[styleKey]
        ? id.SpanColumnTypeOptions.SPAN_COLUMNS
        : id.SpanColumnTypeOptions.SINGLE_COLUMN;
    } catch {}
  }
}

// ── Cutting a story for a jump ────────────────────────────────────────
//
// "See SLUG, A10" goes in a small box of its own at the foot of the story
// (label `turnlineFrame`), so it can be moved when the last paragraph is
// tightened (Michael, 2026-12-24). Its wrap keeps the story's text above it.
// The story is then cut at a sentence, where its frame stops showing it, and
// the rest goes to the jump page. Both jumps use this: Capture on the Budget
// tab and Build's automatic jumps (captureOverflow).

const SENTENCE_CLOSERS = '"\'”’)]»';

// Where the body text should end to give up its last sentence: the end of the
// sentence or paragraph before `end` in `text`, with no space after it. 0 when
// there is none.
function previousBreak(text, end) {
  for (let i = end - 2; i > 0; i--) {
    const ch = text.charAt(i);
    let cut = -1;
    if (ch === '\r') cut = i;
    else if (ch === '.' || ch === '!' || ch === '?') {
      let j = i + 1;
      while (j < end && SENTENCE_CLOSERS.includes(text.charAt(j))) j++;
      if (j < end && /\s/.test(text.charAt(j))) cut = j;
    }
    if (cut > 0) {
      while (cut > 0 && /\s/.test(text.charAt(cut - 1))) cut--;
      if (cut > 0 && cut < end) return cut;
    }
  }
  return 0;
}

function storyOverset(story) {
  try { story.recompose(); } catch { /* reading overflows composes anyway */ }
  try { return !!story.overflows; } catch { return false; }
}

// `story` holds `fullText` up to `bodyEnd`. Cutting it can move its lines, so
// give up a sentence at a time, or a word when the sentence is a long one,
// until everything left shows. Returns where the body
// ends now (the jump page takes the rest) and whether all of it shows.
function fitJumpBody(story, fullText, bodyEnd, maxSteps = 80) {
  let end = bodyEnd;
  for (let step = 0; step < maxSteps && storyOverset(story); step++) {
    let cut = previousBreak(fullText, end);
    if (end - cut > 120) {
      const space = fullText.slice(0, end).search(/\s+\S*$/);
      if (space > 0) cut = space;
    }
    if (cut <= 0) break;
    try { story.characters.itemByRange(cut, end - 1).remove(); } catch { break; }
    end = cut;
  }
  return { end, fits: !storyOverset(story) };
}

// How many of the story's characters show in `frame`, its last one. Lines are
// asked, not characters.length, which can be 0 or the whole story for an
// overset frame. 0 when the frame shows no line.
function visibleLength(frame, total) {
  try {
    const n = frame.lines.length;
    if (!n) return 0;
    const line = frame.lines.item(n - 1);
    return Math.max(0, Math.min(total, line.characters.item(line.characters.length - 1).index + 1));
  } catch (e) {
    console.warn('[wvnews-print] could not read the last line:', e?.message || e);
    try { return Math.min(total, frame.characters.length); } catch { return total; }
  }
}

// Where to cut `text` so that no more than `visible` characters stay: after a
// paragraph or a sentence that ends at `near` or later, or failing both,
// between words. `near` keeps the cut by the foot of the column: a sentence
// that ended well above it left a hole there (Sarah Gaynor, 2026-12-30).
function sentenceCut(text, visible, near = 0) {
  if (visible >= text.length) return text.length;
  for (let i = visible - 1; i > 0 && i >= near; i--) {
    const ch = text.charAt(i);
    if (ch === '\r') return i + 1;
    if ((ch === '.' || ch === '!' || ch === '?') && /\s/.test(text.charAt(i + 1))) return i + 1;
  }
  const space = text.lastIndexOf(' ', visible);
  return space > 0 ? space : visible;
}

// Where the second-last line that shows in `frame` starts: a cut from there on
// leaves less than two lines open.
function nearFoot(frame) {
  try {
    const n = frame.lines.length;
    return n > 2 ? Math.max(0, frame.lines.item(n - 2).characters.item(0).index) : 0;
  } catch { return 0; }
}

// How far a paragraph rule above the first line reaches over the frame's top.
// The Telegram's jump line has one, 5.5 pt up: it struck through the text.
function ruleRise(frame) {
  try {
    const first = frame.parentStory.paragraphs.item(0);
    if (!first.ruleAbove) return 0;
    const line = frame.lines.item(0);
    const drop = Number(line.baseline) - frame.geometricBounds[0];
    const rise = Number(first.ruleAboveOffset) + Number(first.ruleAboveLineWeight) - drop;
    return rise > 0 ? rise : 0;
  } catch { return 0; }
}

// The jump line in a box of its own, at the foot of the last column of
// `source` that shows text. That is not always the frame's foot: an ad can
// cover the bottom of a story's frame, or its last column.
function addTurnline(doc, source, line, styleMap) {
  return withPoints(doc, () => {
    const gb = Array.from(source.geometricBounds);
    const [, il, ib, ir] = insetsOf(source);
    let cols = 1, gutter = 0;
    try { cols = source.textFramePreferences.textColumnCount || 1; gutter = Number(source.textFramePreferences.textColumnGutter) || 0; } catch { /* one column */ }
    const colW = (gb[3] - gb[1] - il - ir - gutter * (cols - 1)) / cols;
    let col = cols - 1;
    let foot = gb[2] - ib;
    try {
      if (source.overflows) {
        const last = source.lines.item(source.lines.length - 1);
        const x = Number(last.horizontalOffset);
        const base = Number(last.baseline);
        if (Number.isFinite(x)) col = Math.max(0, Math.min(cols - 1, Math.floor((x - gb[1] - il + 1) / (colW + gutter))));
        if (Number.isFinite(base)) foot = Math.min(foot, base + (Number(last.pointSize) || 9) * 0.3);
      }
    } catch { /* the frame's own foot */ }
    const left = gb[1] + il + col * (colW + gutter);
    const frame = source.parentPage.textFrames.add({ geometricBounds: [foot - 40, left, foot, left + colW], label: 'turnlineFrame' });
    try {
      try { frame.itemLayer = source.itemLayer; } catch { /* the active layer */ }
      // An ad's wrap must not hide the line that tells readers where to go.
      try { frame.textFramePreferences.ignoreWrap = true; } catch { /* wraps */ }
      frame.parentStory.contents = line;
      styleStoryParagraphs(doc, frame.parentStory, ['jumpOut'], styleMap);
      const text = frame.parentStory;
      let height = fitTextHeight(frame) - (foot - 40);
      // Keep the jump word whole, unless it is wider than the column.
      try {
        text.hyphenation = false;
        height = fitTextHeight(frame) - (foot - 40);
        if (storyOverset(text)) { text.hyphenation = true; height = fitTextHeight(frame) - (foot - 40); }
      } catch { /* as the style has it */ }
      frame.geometricBounds = [foot - height, left, foot, left + colW];
      try { source.textFramePreferences.ignoreWrap = false; } catch { /* as it was */ }
      const [above, ...sides] = STORY_WRAP.turnline;
      applyTextWrap(frame, [above + ruleRise(frame), ...sides]);
    } catch (e) {
      try { frame.remove(); } catch { /* gone */ }
      throw e;
    }
    return frame;
  });
}

// The labels that tie the two ends of a jump together, so it can be put back
// (putJumpBack). A story's text is only ever in one place: on its page, on the
// jump page, or held by the panel between Capture and Drop Jump. Leaving the
// whole story overset on the first page, as Blox did, would print the end of
// it twice as soon as someone made that box deeper (Michael, 2026-12-30).
const JUMP_OUT = 'wvnews-jump-out';     // on the story's frame: { key, joiner }
const JUMP_LINE = 'wvnews-jump-line';   // on the "See SLUG, A10" box: the key
const JUMP_IN = 'wvnews-jump-in';       // on the continuation's frame: the key
const JUMP_HEAD = 'wvnews-jump-head';   // on its header, when that is a box of its own
const setLabel = (it, name, value) => { try { it.insertLabel(name, value); } catch { /* takes no label */ } };
const labelOf = (it, name) => { try { return it.extractLabel(name) || ''; } catch { return ''; } };
const jumpOutOf = (it) => { try { return JSON.parse(labelOf(it, JUMP_OUT)) || null; } catch { return null; } };
let jumpCount = 0;

// Every text frame in the open documents that `test` accepts: [{ doc, frame }].
function openFrames(test) {
  const out = [];
  const docs = host().app.documents;
  for (let d = 0; d < docs.length; d++) {
    const doc = docs.item(d);
    for (let i = 0; i < doc.stories.length; i++) {
      let frames = [];
      try { frames = asList(doc.stories.item(i).textContainers); } catch { /* none */ }
      for (const frame of frames) if (test(frame)) out.push({ doc, frame });
    }
  }
  return out;
}

// Cut the story in `source` for a jump. Returns { overflowText, joiner, key, placed, fits }:
// the text for the jump page, the space or paragraph break taken out before it, whether the jump line went on, and whether all
// the text left on this page shows. null when the frame is too short to show
// any of the story above a jump line; then nothing has changed.
function cutForJump(doc, source, line, styleMap) {
  const story = source.parentStory;
  const fullText = story.contents;
  let tag = null;
  try { tag = addTurnline(doc, source, line, styleMap); }
  catch (e) { console.warn('[wvnews-print] could not add the jump line:', e?.message || e); }
  const over = storyOverset(story);
  const visible = over ? visibleLength(source, fullText.length) : fullText.length;
  if (!visible) { try { if (tag) tag.remove(); } catch { /* gone */ } return null; }

  // Take out characters rather than set the contents, which would strip every
  // paragraph's style.
  let end = sentenceCut(fullText, visible, over ? nearFoot(source) : 0);
  while (end > 0 && /\s/.test(fullText.charAt(end - 1))) end--;
  const length = story.contents.length;
  if (end < length) {
    try { story.characters.itemByRange(end, length - 1).remove(); }
    catch { story.contents = fullText.slice(0, end); }
  }
  const fit = fitJumpBody(story, fullText, end);
  const rest = fullText.slice(fit.end);
  const overflowText = rest.replace(/^\s+/, '');
  const joiner = rest.slice(0, rest.length - overflowText.length);
  const key = `${Date.now().toString(36)}-${++jumpCount}`;
  setLabel(source, JUMP_OUT, JSON.stringify({ key, joiner }));
  if (tag) setLabel(tag, JUMP_LINE, key);
  return { overflowText, joiner, key, placed: !!tag, fits: fit.fits };
}

// The slug as both ends of a jump print it: "See DATA CENTER, A11" on the
// source page and "DATA CENTER" over the continuation on the jump page.
// A jump header (the slug, then "(Continued from Page A3)") is a label, not
// copy: it breaks only between words. In the jump page's one-column header
// frame the keyword style hyphenated "DATA CENTER" as "DATA CEN- / TER"
// (staging, 2026-12-18). `text` is a story or a run of one; its first two
// paragraphs are the header.
function keepHeaderWhole(text) {
  try {
    const paras = text.paragraphs;
    for (let i = 0; i < 2 && i < paras.length; i++) paras.item(i).hyphenation = false;
  } catch { /* hyphenated, but printed */ }
}

function jumpSlug(slug) {
  return String(slug || 'CONTINUED').trim().toUpperCase().replace(/[^A-Z0-9 -]/g, '') || 'CONTINUED';
}

// How much of a story its frame prints: { shown, total } characters. A
// story an ad's text wrap pushes out of its frame shows 0 of all of them.
// The frame asked about is the story's last one, where overset text begins.
function shownLength(story, frame) {
  try { story.recompose(); } catch {}
  let total = 0;
  try { total = String(story.contents || '').length; } catch {}
  let over = false;
  try { over = !!story.overflows; } catch {}
  if (!over) return { shown: total, total };
  let frames = [frame];
  try { const tc = story.textContainers; if (tc && tc.length) frames = Array.from({ length: tc.length }, (_, i) => tc[i]); } catch {}
  // A frame that shows nothing has no characters, but InDesign still gives it
  // a line: the first hidden one. So go back to a frame that shows something.
  const showsNothing = (f) => { try { return f.characters.length === 0; } catch { return false; } };
  while (frames.length && showsNothing(frames[frames.length - 1])) frames.pop();
  if (!frames.length) return { shown: 0, total };
  const last = frames[frames.length - 1];
  let shown = 0;
  try {
    const lc = last.lines.length;
    if (lc > 0) {
      const line = last.lines.item(lc - 1);
      shown = line.characters.item(line.characters.length - 1).index + 1;
    }
  } catch { try { shown = last.characters.length; } catch {} }
  return { shown: Math.max(0, Math.min(shown, total)), total };
}

const firstWords = (s, n = 6) => {
  const w = String(s || '').replace(/\s+/g, ' ').trim().split(' ');
  return w.length > n ? `${w.slice(0, n).join(' ')}…` : w.join(' ');
};

// Cross-document jump, first half: capture the source.
//
// The operator selects the overflowing body frame. Its jump line goes on in
// its own box, "See SLUG, [DESTPAGE]"; the story is cut above it; and the rest
// of the text, the slug and the source page are kept for Drop Jump.
async function captureSourceForJump(slug, styleMap) {
  const id = host();
  console.log('[wvnews-print] captureSourceForJump: slug=', slug);
  return await new Promise((resolve, reject) => {
    id.app.doScript(
      async () => {
        // Force ruler units to points so our turnline frame auto-create
        // math (4pt gap, 22pt height) is interpreted correctly regardless
        // of the document's current measurement units.
        let origVUnits, origHUnits;
        const docForUnits = activeDocument();
        try {
          origVUnits = docForUnits.viewPreferences.verticalMeasurementUnits;
          origHUnits = docForUnits.viewPreferences.horizontalMeasurementUnits;
          docForUnits.viewPreferences.verticalMeasurementUnits = id.MeasurementUnits.POINTS;
          docForUnits.viewPreferences.horizontalMeasurementUnits = id.MeasurementUnits.POINTS;
        } catch { /* fall through */ }
        function restoreUnits() {
          try {
            if (origVUnits != null) docForUnits.viewPreferences.verticalMeasurementUnits = origVUnits;
            if (origHUnits != null) docForUnits.viewPreferences.horizontalMeasurementUnits = origHUnits;
          } catch { /* best-effort */ }
        }

        try {
          const sel = id.app.selection;
          if (!sel || !sel.length) { restoreUnits(); throw new Error('Select the overflowing source frame first.'); }
          const source = frameToJumpFrom(sel[0]);
          if (!source) { restoreUnits(); throw new Error('Nothing in that story overflows, so there is no jump to capture.'); }
          if (!source.parentStory) { restoreUnits(); throw new Error('Selection is not a text frame.'); }

          const sourcePage = (() => {
            try { return source.parentPage?.name || ''; } catch { return ''; }
          })();
          if (!sourcePage) { restoreUnits(); throw new Error('Could not read the source frame\'s page label.'); }

          const safeSlug = String(slug || '').trim().toUpperCase().replace(/[^A-Z0-9 -]/g, '') || 'CONTINUED';

          // [DESTPAGE] is a placeholder Drop Jump fills in with the folio.
          const cut = cutForJump(docForUnits, source, `See ${safeSlug}, [DESTPAGE]`, styleMap);
          if (!cut) { restoreUnits(); throw new Error('That frame is too short to show the story and a jump line. Make it deeper, then capture again.'); }
          const { overflowText } = cut;
          console.log('[wvnews-print] captureSourceForJump: overflowChars=', overflowText.length, 'jump line=', cut.placed, 'text fits=', cut.fits);

          // Jumps print the folio (A3), as Build's automatic jumps do. In a
          // page's own file InDesign's page name is only the number ("3").
          const src = (() => { try { return contextFor(activeDocument(), source.parentPage); } catch { return null; } })();
          const payload = {
            sourcePage,
            sourceDocName: activeDocument().name,
            sourceFolio: (src && src.folio) || sourcePage,
            sourceFile: (src && src.fileName) || activeDocument().name,
            slug: safeSlug,
            overflowText,
            joiner: cut.joiner,
            jumpKey: cut.key,
            overflowChars: overflowText.length,
            turnlinePlaced: cut.placed,
            turnlineFits: cut.fits,
          };
          restoreUnits();
          resolve(payload);
        } catch (e) {
          restoreUnits();
          console.error('[wvnews-print] captureSourceForJump error:', e);
          reject(e);
        }
      },
      id.ScriptLanguage.UXPSCRIPT, undefined,
      id.UndoModes.ENTIRE_SCRIPT,
      `WVNews Print: capture source for jump`,
    );
  });
}

// Everything on a page that a new box must keep clear of, as bounds. Boxes
// that print nothing (no text, picture, border or label) are open space.
function obstaclesOn(pc) {
  const out = [];
  let master = [];
  try { master = asList(pc.page.masterPageItems).map(concrete); } catch { /* none */ }
  for (const it of [...itemsOnPage(pc), ...master]) {
    const kind = classOf(it);
    // A group's own frames are in the list too; a picture is cropped by its frame.
    if (/^(Group|Image|PDF|EPS|SVG|WMF|PICT|ImportedPage|Graphic|Guide)$/.test(kind)) continue;
    try {
      if (it.visible === false || (it.itemLayer && it.itemLayer.visible === false)) continue;
      const chars = kind === 'TextFrame' ? it.parentStory.characters.length : 0;
      const pictures = kind === 'TextFrame' ? 0 : asList(it.allGraphics).length;
      const drawn = kind === 'GraphicLine' || hasPaint(it) || chars > 0 || pictures > 0;
      if (!drawn && (kind === 'TextFrame' || !boxLabelOf(it))) continue;
      out.push(Array.from(it.geometricBounds));
    } catch { /* an item with no bounds */ }
  }
  return out;
}

// The largest open space on a page, whole columns wide: bounds in points.
function openSpaceOn(pc) {
  const b = pc.page.bounds;
  const m = pc.page.marginPreferences;
  const columns = pageColumns({
    left: b[1] + (Number(m.left) || 0), right: b[3] - (Number(m.right) || 0),
    columnCount: Number(m.columnCount) || 1, gutter: Number(m.columnGutter) || 9,
  });
  return largestOpenBox({
    top: b[0] + (Number(m.top) || 0), bottom: b[2] - (Number(m.bottom) || 0), columns, obstacles: obstaclesOn(pc),
  });
}

// The shallowest box that still shows all its text.
function shrinkToText(frame) {
  const [top, left, bottom, right] = Array.from(frame.geometricBounds);
  if (storyOverset(frame.parentStory)) return;
  let low = top + 12, high = bottom;   // high always fits
  while (high - low > 2) {
    const mid = (low + high) / 2;
    frame.geometricBounds = [top, left, mid, right];
    if (storyOverset(frame.parentStory)) low = mid; else high = mid;
  }
  frame.geometricBounds = [top, left, high, right];
}

// Cross-document jump, second half: put the rest of the story on the page.
//
// With nothing selected it draws its own box in the page's largest open space.
// With a text frame selected it fills that one. Either way the frame gets the
// slug, "(Continued from Page A1)" and the text, and the source page's jump
// line gets this page's folio.
async function completeJumpToFrame(pending, styleMap) {
  const id = host();
  console.log('[wvnews-print] completeJumpToFrame: slug=', pending.slug);
  return await new Promise((resolve, reject) => {
    id.app.doScript(
      async () => {
        // Force the document's ruler units to points for the duration
        // of our geometry math. Otherwise our fixed gap/heights (in pt)
        // get interpreted in whatever unit the doc uses (inches, picas)
        // and the auto-created frames come out huge or misaligned.
        let origVUnits, origHUnits;
        const docForUnits = activeDocument();
        try {
          origVUnits = docForUnits.viewPreferences.verticalMeasurementUnits;
          origHUnits = docForUnits.viewPreferences.horizontalMeasurementUnits;
          docForUnits.viewPreferences.verticalMeasurementUnits = id.MeasurementUnits.POINTS;
          docForUnits.viewPreferences.horizontalMeasurementUnits = id.MeasurementUnits.POINTS;
        } catch { /* fall through */ }

        function restoreUnits() {
          try {
            if (origVUnits != null) docForUnits.viewPreferences.verticalMeasurementUnits = origVUnits;
            if (origHUnits != null) docForUnits.viewPreferences.horizontalMeasurementUnits = origHUnits;
          } catch { /* best-effort */ }
        }

        let box = null;   // the frame drawn here, taken off again if this fails
        try {
          const sel = id.app.selection;
          let dest = sel && sel.length ? sel[0] : null;
          const drawn = !dest;
          if (drawn) {
            const pc = pageContextOf(docForUnits);
            const space = openSpaceOn(pc);
            if (!space) throw new Error(`There is no open space on ${pc.folio || 'this page'} for the jump. Clear some, or draw a text frame and select it, then click Drop Jump again.`);
            dest = pc.page.textFrames.add({ geometricBounds: space, label: 'jumpFrame' });
            box = dest;
            bodyTakesWrap(dest);
            dest.textFramePreferences.textColumnGutter = 9;
            dest.textFramePreferences.textColumnCount = Math.max(1, Math.round((space[3] - space[1] + 9) / 127.5));
          }
          if (groupedStoryMessage(dest, 'destination frame')) { restoreUnits(); throw new Error(groupedStoryMessage(dest, 'destination frame')); }
          if (!dest.parentStory) { restoreUnits(); throw new Error('Selection is not a text frame.'); }
          if (!drawn && String(dest.parentStory.contents || '').trim()) {
            restoreUnits();
            throw new Error('That frame already has text in it, which the jump would replace. Select an empty frame, or select nothing to have one drawn.');
          }
          if (pending.jumpKey && openFrames((f) => labelOf(f, JUMP_IN) === pending.jumpKey).length) {
            restoreUnits();
            throw new Error('This jump is already on a page. Dropping it again would print the text twice.');
          }
          // The page it starts on has to be open: its "See …" line gets this
          // page's folio, and if it was closed without saving after Capture, the
          // whole story is still on it and dropping the rest would print it twice.
          if (pending.jumpKey && !openFrames((f) => { const o = jumpOutOf(f); return !!o && o.key === pending.jumpKey; }).length) {
            restoreUnits();
            const from = pending.sourceFolio || pending.sourcePage;
            throw new Error(`Open ${from} first, where the story starts, then come back here and click Drop Jump. If ${from} is open, its jump was undone or not saved: click Cancel and capture it again.`);
          }

          const destPage = (() => {
            try { return dest.parentPage?.name || ''; } catch { return ''; }
          })();
          if (!destPage) { restoreUnits(); throw new Error('Could not read the destination frame\'s page label.'); }

          const destDocName = activeDocument().name;
          const safeSlug = pending.slug;
          // Both lines print folios (A3, A10), as Build's automatic jumps do.
          // In a page's own file InDesign's page name is only the number.
          const dst = (() => { try { return contextFor(activeDocument(), dest.parentPage); } catch { return null; } })();
          const destFolio = (dst && dst.folio) || destPage;
          const jumpInLine = `(Continued from Page ${pending.sourceFolio || pending.sourcePage})`;

          const doc = activeDocument();

          // Compose the destination body story top-to-bottom:
          //   [keyword paragraph]             ← JC1 Continued Keyword
          //   [(Continued from Page A1)]      ← JC2 Continued
          //   [empty paragraph]               ← breathing room before body
          //   [overflow body paragraphs]      ← BCJ Body Copy Justified
          //
          // Everything lives in the destination frame's story. The empty paragraph between
          // the "(Continued from…)" line and the body keeps body copy
          // from butting against the jump header.
          const dStory = dest.parentStory;
          const overflow = pending.overflowText || '';
          const headerBlock = `${safeSlug}\r${jumpInLine}`;
          const composed = overflow ? `${headerBlock}\r\r${overflow}` : headerBlock;
          dStory.contents = composed;
          if (pending.jumpKey) {
            // The text is wherever this label is, on the first of its frames.
            let first = dest;
            try { first = asList(dStory.textContainers)[0] || dest; } catch { /* the one frame */ }
            setLabel(first, JUMP_IN, pending.jumpKey);
          }

          // Style the paragraphs in place.
          try {
            const kwStyleName = styleMap?.paragraph?.jumpInKeyword || 'JC1 Continued Keyword';
            const ctStyleName = styleMap?.paragraph?.jumpIn || 'JC2 Continued';
            const bodyStyleName = styleMap?.paragraph?.body || 'BCJ Body Copy Justified';
            const paras = dStory.paragraphs;
            const kwStyle = doc.paragraphStyles.itemByName(kwStyleName);
            const ctStyle = doc.paragraphStyles.itemByName(ctStyleName);
            const bodyStyle = doc.paragraphStyles.itemByName(bodyStyleName);
            if (kwStyle && kwStyle.isValid && paras.length > 0) {
              paras.item(0).applyParagraphStyle(kwStyle, true);
              console.log('[wvnews-print] applied', kwStyleName, 'to dest body para 0 (keyword)');
            } else if (!kwStyle?.isValid) {
              console.warn('[wvnews-print] paragraph style not found:', kwStyleName);
            }
            if (ctStyle && ctStyle.isValid && paras.length > 1) {
              paras.item(1).applyParagraphStyle(ctStyle, true);
              console.log('[wvnews-print] applied', ctStyleName, 'to dest body para 1 (continued-from)');
            } else if (!ctStyle?.isValid) {
              console.warn('[wvnews-print] paragraph style not found:', ctStyleName);
            }
            if (bodyStyle && bodyStyle.isValid) {
              for (let i = 2; i < paras.length; i++) {
                paras.item(i).applyParagraphStyle(bodyStyle, true);
              }
              console.log('[wvnews-print] applied', bodyStyleName, 'to dest body paras 2+');
            } else if (!bodyStyle?.isValid) {
              console.warn('[wvnews-print] paragraph style not found:', bodyStyleName);
            }
          } catch (e) {
            console.warn('[wvnews-print] dest body styling failed:', e);
          }
          keepHeaderWhole(dStory);
          if (drawn) {
            shrinkToText(dest);
            try { id.app.select(dest); } catch { /* no window */ }
          }
          const { shown, total } = shownLength(dStory, dest);

          // Patch the [DESTPAGE] placeholder in the source doc's
          // turnline. We look for the exact "See SLUG, [DESTPAGE]"
          // string — the slug makes it unique. Surgical character
          // replacement preserves the paragraph style on the rest of
          // the body.
          const needle = `See ${safeSlug}, [DESTPAGE]`;
          const replacement = `See ${safeSlug}, ${destFolio}`;
          let patchedInDoc = '';
          try {
            for (let d = 0; d < id.app.documents.length; d++) {
              const doc = id.app.documents.item(d);
              for (let s = 0; s < doc.stories.length; s++) {
                const st = doc.stories.item(s);
                const c = st.contents;
                if (typeof c !== 'string') continue;
                const idx = c.indexOf(needle);
                if (idx === -1) continue;
                // Replace only the placeholder substring, preserving
                // surrounding paragraph styles.
                try {
                  // The folio goes in first, so the line is never empty: an
                  // emptied box can lose its paragraph style.
                  const at = idx + needle.length - '[DESTPAGE]'.length;
                  st.insertionPoints.item(at).contents = destFolio;
                  st.characters.itemByRange(at + destFolio.length, at + destFolio.length + '[DESTPAGE]'.length - 1).remove();
                } catch {
                  // Fallback: full content rewrite.
                  st.contents = c.replace(needle, replacement);
                }
                patchedInDoc = doc.name;
                break;
              }
              if (patchedInDoc) break;
            }
          } catch (e) {
            console.warn('[wvnews-print] turnline patch failed:', e);
          }

          restoreUnits();
          resolve({
            sourceDocName: pending.sourceDocName,
            sourcePage: pending.sourcePage,
            destDocName,
            destPage,
            destFolio,
            destFile: (dst && dst.fileName) || destDocName,
            slug: pending.slug,
            patchedInDoc,
            boxDrawn: drawn,
            hiddenChars: total - shown,
            jumpPlaced: true,   // keyword + continued always inserted into dest body now
          });
        } catch (e) {
          try { if (box) box.remove(); } catch { /* gone */ }
          restoreUnits();
          console.error('[wvnews-print] completeJumpToFrame error:', e);
          reject(e);
        }
      },
      id.ScriptLanguage.UXPSCRIPT, undefined,
      id.UndoModes.ENTIRE_SCRIPT,
      `WVNews Print: complete jump`,
    );
  });
}

// Legacy single-document Dead Drop kept for backwards compatibility —
// not used by the new two-phase UI but still exported in case.
// Put a jump's text back at the end of its story, off the jump page, so it can
// be cut again. `pending` is a captured jump that was never dropped; without
// one, the selected frame says which jump: either end of it will do.
//
// Both ends must be open. The text goes back first and is checked, and only
// then comes off the jump page, so a failure loses nothing.
async function putJumpBack(pending = null) {
  const id = host();
  return await new Promise((resolve, reject) => {
    id.app.doScript(
      async () => {
        try {
          let key = pending && pending.jumpKey;
          if (pending && !key) throw new Error('This jump was captured by an older version of the panel, so it cannot be put back. Drop it on a page instead.');
          if (!key) {
            const sel = id.app.selection;
            const item = sel && sel.length ? sel[0] : null;
            const frames = [item];
            try { frames.push(...asList(item.parentTextFrames)); } catch { /* not a cursor */ }
            try { frames.push(...asList(item.parentStory.textContainers)); } catch { /* no text */ }
            for (const f of frames.filter(Boolean)) {
              const out = jumpOutOf(f);
              key = labelOf(f, JUMP_IN) || labelOf(f, JUMP_HEAD) || labelOf(f, JUMP_LINE) || (out && out.key);
              if (key) break;
            }
            if (!key) throw new Error('Select the story, its “See …” line or its continuation first. Jumps made before this version cannot be put back.');
          }
          const sources = openFrames((f) => { const o = jumpOutOf(f); return !!o && o.key === key; });
          if (!sources.length && pending) {
            // Its page is open without the jump (closed unsaved, or undone), so
            // the story there is whole and the held text is a second copy.
            const docs = id.app.documents;
            for (let d = 0; d < docs.length; d++) {
              if (docs.item(d).name === pending.sourceDocName) { resolve({ chars: 0, letGo: true, sourceDoc: pending.sourceDocName, destDoc: '' }); return; }
            }
          }
          if (!sources.length) throw new Error(`Open the page the story starts on${pending && pending.sourceFolio ? ` (${pending.sourceFolio})` : ''} first. Nothing was changed.`);
          const dests = pending ? [] : openFrames((f) => labelOf(f, JUMP_IN) === key);
          if (!pending && !dests.length) throw new Error('Open the page the story jumps to as well. Nothing was changed.');
          // A page file copied by hand carries its labels with it.
          if (sources.length > 1 || dests.length > 1) throw new Error('Two open pages hold the same jump. Close the one that is a copy. Nothing was changed.');

          let text = pending ? String(pending.overflowText || '') : '';
          const dest = dests[0] || null;
          if (dest) {
            const paras = String(dest.frame.parentStory.contents || '').split('\r');
            const header = paras.slice(0, 3).findIndex((p) => /^\(Continued from /i.test(p.trim()));
            const heads = openFrames((f) => labelOf(f, JUMP_HEAD) === key);
            if (header < 0 && !heads.length) throw new Error('The “(Continued from …)” line is gone from the jump page, so the panel cannot tell where the story starts. Put the line back, or move the text by hand.');
            const rest = paras.slice(header + 1);
            while (header >= 0 && rest.length && !rest[0].trim()) rest.shift();
            text = rest.join('\r').replace(/\s+$/, '');
          }

          const source = sources[0].frame;
          const story = source.parentStory;
          const { joiner = ' ' } = jumpOutOf(source);
          const before = String(story.contents || '').length;
          const add = text ? `${joiner}${text}` : '';
          const undo = () => {
            const now = String(story.contents || '').length;
            if (now > before) story.characters.itemByRange(before, now - 1).remove();
          };
          if (add) story.insertionPoints.lastItem().contents = add;
          if (String(story.contents || '').length !== before + add.length) {
            undo();
            throw new Error('The text could not be put back whole, so nothing was changed.');
          }
          if (dest) {
            try {
              if (dest.frame.label === 'jumpFrame') dest.frame.remove();
              else { dest.frame.parentStory.contents = ''; setLabel(dest.frame, JUMP_IN, ''); }
            } catch (e) { undo(); throw e; }
            for (const { frame } of openFrames((f) => labelOf(f, JUMP_HEAD) === key)) {
              try { frame.parentStory.contents = ''; setLabel(frame, JUMP_HEAD, ''); } catch { /* the header stays */ }
            }
          }
          for (const { frame } of openFrames((f) => labelOf(f, JUMP_LINE) === key)) {
            try { frame.remove(); } catch { /* the line stays */ }
          }
          setLabel(source, JUMP_OUT, '');
          resolve({ chars: text.length, sourceDoc: sources[0].doc.name, destDoc: dest ? dest.doc.name : '' });
        } catch (e) { reject(e); }
      },
      id.ScriptLanguage.UXPSCRIPT, undefined,
      id.UndoModes.ENTIRE_SCRIPT,
      'WVNews Print: put jump back',
    );
  });
}

async function threadAndJump(slug, styleMap) {
  const id = host();
  console.log('[wvnews-print] threadAndJump: starting slug=', slug);
  return await new Promise((resolve, reject) => {
    id.app.doScript(
      async () => {
        try {
          const sel = id.app.selection;
          if (!sel || sel.length < 2) {
            throw new Error('Select two text frames first: the overflowing source on page 1 AND an empty destination frame on the jump page.');
          }
          // Pick source = the one that overflows. If neither overflows,
          // fall back to "first selected" so the user still gets feedback.
          let source = null, dest = null;
          for (const it of sel) {
            const isTextFrame = it && it.parentStory;
            if (!isTextFrame) continue;
            const overflows = (() => {
              try { return !!it.overflows; } catch { return false; }
            })();
            if (overflows && !source) source = it;
            else if (!dest) dest = it;
            else if (!source) source = it;
          }
          if (!source || !dest) {
            // Neither overflows, or one isn't a text frame — best-effort fallback.
            const frames = sel.filter(it => it && it.parentStory);
            if (frames.length < 2) throw new Error('Both selections must be text frames.');
            source = source || frames[0];
            dest   = dest   || frames.find(f => f !== source);
          }
          if (source === dest) throw new Error('Could not distinguish source from destination.');

          // Read page labels BEFORE we modify anything so the inserted
          // labels are accurate.
          const sourcePage = (() => {
            try { return source.parentPage?.name || ''; } catch { return ''; }
          })();
          const destPage = (() => {
            try { return dest.parentPage?.name || ''; } catch { return ''; }
          })();

          if (!sourcePage || !destPage) {
            throw new Error('Could not read page labels from frame parents.');
          }

          const safeSlug = String(slug || '').trim().toUpperCase().replace(/[^A-Z0-9 -]/g, '') || 'CONTINUED';
          const jumpOutLine = `See ${safeSlug}, ${destPage}`;
          const jumpInLine  = `(Continued from Page ${sourcePage})`;

          // Insert jump-out line at end of source's visible text (its
          // own paragraph). We append after the existing contents, then
          // tag the new paragraph with the Jump Out style.
          const sStory = source.parentStory;
          const sLenBefore = sStory.contents.length;
          // Ensure a blank paragraph sits between body copy and turnline.
          // If story already ends with \r, we still need one more \r for
          // the blank line; if it doesn't, we need two.
          const sHasContent = sLenBefore > 0;
          const sEndsWithReturn = sHasContent && sStory.contents[sLenBefore - 1] === '\r';
          const sLead = sHasContent ? (sEndsWithReturn ? '\r' : '\r\r') : '';
          sStory.insertionPoints.lastItem().contents = sLead + jumpOutLine;
          applyStyleToLastParagraph(sStory, styleMap?.paragraph?.jumpOut || 'Jump Out');

          // Thread source to destination. This is the magic — InDesign
          // auto-flows everything past the source's visible region into
          // the destination's frame.
          source.nextTextFrame = dest;

          // Insert the jump-in header at the start of the destination
          // frame. Blox/Exponent convention is two stacked paragraphs:
          //   Line 1 — big bold keyword (e.g. "CENTER") tagged JC1 Continued Keyword
          //   Line 2 — "(Continued from Page A1)" tagged JC2 Continued
          // Then the body flows in below them. We insert both lines
          // before the existing dest text in a single shot, then style
          // each paragraph in place.
          const destFirstRun = dest.texts.item(0);
          if (destFirstRun && destFirstRun.insertionPoints.length > 0) {
            const headerBlock = `${safeSlug}\r${jumpInLine}\r`;
            destFirstRun.insertionPoints.item(0).contents = headerBlock;
            try {
              const doc = activeDocument();
              const keywordStyleName = styleMap?.paragraph?.jumpInKeyword || 'Jump In Keyword';
              const continuedStyleName = styleMap?.paragraph?.jumpIn || 'Jump In';
              const kwStyle = doc.paragraphStyles.itemByName(keywordStyleName);
              const ctStyle = doc.paragraphStyles.itemByName(continuedStyleName);
              if (kwStyle && kwStyle.isValid) {
                destFirstRun.paragraphs.item(0).applyParagraphStyle(kwStyle, true);
              }
              if (ctStyle && ctStyle.isValid) {
                destFirstRun.paragraphs.item(1).applyParagraphStyle(ctStyle, true);
              }
            } catch { /* best-effort */ }
            keepHeaderWhole(destFirstRun);
          }

          resolve({
            documentName: activeDocument().name,
            sourcePage,
            destPage,
            slug: safeSlug,
            jumpOutLine,
            jumpInLine,
          });
        } catch (e) {
          console.error('[wvnews-print] threadAndJump error:', e);
          reject(e);
        }
      },
      id.ScriptLanguage.UXPSCRIPT, undefined,
      id.UndoModes.ENTIRE_SCRIPT,
      `WVNews Print: thread + jump`,
    );
  });
}

// Walk every open document, collect the set of asset IDs whose
// stamped frames are still present. Used by the panel to detect when
// the operator has deleted a placed story off the page.
//
// Returns { docNames: [...], assetIds: [...] }:
//   docNames — names of every currently open document (so the panel
//              knows which placements are "in scope" of this scan;
//              placements in closed docs can't be verified)
//   assetIds — IDs found via `insertLabel('wvnews-asset-id', …)` on
//              any pageItem in any open doc
//
// Synchronous, and NOT in a doScript. It only reads, so it needs no undo
// step, and the Budget tab runs it every few seconds. Run in a doScript on
// that timer, with the next call into InDesign made while the doScript was
// still in flight, it hung InDesign at 100% CPU with the panel deaf to clicks
// (staging, 2026-12-18), which looks like the earlier "plugin is frozen".
function verifyPlacedAssets() {
  const id = host();
  const found = new Set();
  const docNames = [];
  for (let d = 0; d < id.app.documents.length; d++) {
    const doc = id.app.documents.item(d);
    docNames.push(doc.name);
    // A spread records its placements under each page's own file,
    // so it counts as having those files open.
    const run = runOf(doc);
    if (run && run.editionId) for (const f of run.folios) docNames.push(cloudPageTempName(run.editionId, f));
    for (let p = 0; p < doc.pages.length; p++) {
      const page = doc.pages.item(p);
      const items = page.allPageItems;
      for (let i = 0; i < items.length; i++) {
        try {
          const v = items[i].extractLabel('wvnews-asset-id');
          if (v) found.add(String(v));
        } catch { /* not a labelable item */ }
      }
    }
  }
  return { docNames, assetIds: Array.from(found) };
}

function applyStyleToLastParagraph(story, styleName) {
  try {
    const doc = activeDocument();
    const style = doc.paragraphStyles.itemByName(styleName);
    if (style && style.isValid) {
      const lastPara = story.paragraphs.item(story.paragraphs.length - 1);
      lastPara.applyParagraphStyle(style, true);
    }
  } catch { /* best-effort */ }
}

async function flowIntoFrame(frame, bindKind, value, styleHint, styleMap, story) {
  const id = host();
  if (value == null) return;
  if (bindKind === 'photo' || bindKind === 'photo2' || bindKind === 'photo3') {
    const photo = bindKind === 'photo' ? story.photo : story[bindKind] || story.photo;
    if (!photo || !photo.url) return;
    const buf = await fetchBinary(photo.url);
    const ext = (photo.url.split('?')[0].split('.').pop() || 'jpg').slice(0, 4);
    const tempPath = await writeTemp(`${story.id}-${bindKind}.${ext}`, buf);
    frame.place(tempPath);
    toning.stampPhoto(frame, story, photo);
    try { frame.fit(id.FitOptions.PROPORTIONALLY); } catch {}
    return;
  }
  if (frame.parentStory) {
    if (bindKind === 'byline' && !styleHint) { setBylineParagraphs(activeDocument(), frame, value, styleMap); return; }
    frame.parentStory.contents = '';
    frame.parentStory.contents = storyFieldText(bindKind, value);
    const styleName = styleHint || (styleMap && styleMap.paragraph && styleMap.paragraph[bindKind]);
    if (styleName) applyParagraphStyle(frame.parentStory, styleName);
  }
}

function applyParagraphStyle(text, name) {
  try {
    const doc = activeDocument();
    let style = null;
    try { style = doc.paragraphStyles.itemByName(name); } catch {}
    if (style && style.isValid) {
      text.applyParagraphStyle(style, true);
    }
  } catch {}
}

// Paginate: put a page's stories in the arrangement its printed pages use for
// that many stories (page-layouts.js), in the space that is still open.
//
// pubProfile — e.g. 'exponent-daily' (a folder under assets/layouts/)
// folio      — e.g. 'A3'
// stories    — the budget's stories for this page, in the budget's order
// opts.folios — every page in the edition, to tell Opinion and markets apart
// Returns { placements: [{story, position, placed, error?, warnings}...], unplaced: [{story, reason}...], ... }
const WEIGHT_ORDER = ['Top Story', 'Focal Story', 'Standard', 'Brief'];

async function autoPaginatePage(pubProfile, folio, stories, styleMap = null, opts = {}) {
  if (!stories || !stories.length) {
    throw new Error('No stories provided to paginate.');
  }
  const doc = activeDocument();
  // The panel refuses a spread's page before this (ensureFront); this
  // refuses whatever else is in front that is a spread.
  refuseInRun(doc, 'Paginate');
  const config = await readAssetJson(`layouts/${pubProfile}/pages.json`);
  const layout = config.pages[pageKind(folio, opts.folios)];
  const pc = pageContext();

  // Placing a story twice would put it on top of itself or in the last hole.
  const here = new Set();
  for (const it of itemsOnPage(pc)) {
    try { const v = it.extractLabel('wvnews-asset-id'); if (v) here.add(String(v)); } catch { /* takes no label */ }
  }
  const rank = (s) => { const i = WEIGHT_ORDER.indexOf(s.weight || 'Standard'); return i < 0 ? WEIGHT_ORDER.length : i; };
  const unplaced = stories.filter((s) => here.has(String(s.id))).map((story) => ({ story, reason: 'already on the page' }));
  const todo = stories.filter((s) => !here.has(String(s.id)))
    .map((s) => (s.photo ? s : { ...s, photo: s.image || null }))
    .sort((a, b) => rank(a) - rank(b));   // equal ones keep the budget's order

  // A2's calendar goes under the stories, not among them.
  const isUnder = (s) => !!layout.under && new RegExp(layout.under.headline, 'i').test(s.headline || '');
  const below = todo.find(isUnder);
  const main = todo.filter((s) => s !== below);

  const { boxes, noRoom, under } = withPoints(doc, () => {
    const b = pc.page.bounds;
    const m = pc.page.marginPreferences;
    return planPage({
      page: layout, count: main.length, under: !!below, pageTop: b[0], obstacles: obstaclesOn(pc), gap: config.gapPt,
      area: {
        top: b[0] + (Number(m.top) || 0), bottom: b[2] - (Number(m.bottom) || 0),
        left: b[1] + (Number(m.left) || 0), right: b[3] - (Number(m.right) || 0),
      },
    });
  });
  const { pairs, left } = matchStories(main, boxes);
  if (below && under) pairs.push({ box: under, story: below });
  else if (below) left.push(below);
  if (noRoom) console.log('[wvnews-print] paginate:', noRoom, 'stories have no open space on', folio);
  for (const story of left) unplaced.push({ story, reason: `no open space left for it on ${folio}` });

  const placements = [];
  for (const { box, story } of pairs) {
    const p = { story, position: { id: box.id, bounds: box.bounds }, placed: false, warnings: [] };
    placements.push(p);
    try {
      Object.assign(p, await placeStoryInBox(pc, box, story, styleMap), { placed: true });
    } catch (e) {
      p.error = e?.message || String(e);
      console.error('[wvnews-print] paginate could not place', story.id, e);
    }
  }
  return {
    placements,
    unplaced,
    successCount: placements.filter((p) => p.placed).length,
    totalStories: stories.length,
  };
}

// Draw one story in its box, as one undo step.
async function placeStoryInBox(pc, box, story, styleMap) {
  const id = host();
  return await new Promise((resolve, reject) => {
    id.app.doScript(
      async () => {
        try {
          const { created, warnings } = layoutStoryBoxes(pc.doc, pc.page, box.bounds, story, styleMap, {
            where: pc.folio || 'this page',
            headSize: box.head,
            sidePhoto: box.photo === 'side' && box.columns >= 3 ? { columns: 2, of: box.columns } : null,
            columns: (frame) => {
              frame.textFramePreferences.textColumnCount = box.columns;
              frame.textFramePreferences.textColumnGutter = 9;
            },
          });
          const frames = Object.values(created).filter(Boolean);
          for (const f of frames) { try { f.insertLabel('wvnews-asset-id', String(story.id)); } catch { /* takes no label */ } }
          try { await placeStoryPhoto(created.photo, story, created); } catch (e) {
            warnings.push(`PHOTO NOT PLACED: ${e?.message || e}`);
          }
          const { shown, total } = shownLength(created.body.parentStory, created.body);
          resolve({
            framesBound: Object.keys(created).filter((k) => created[k]),
            warnings, over: Math.max(0, total - shown),
          });
        } catch (e) { reject(e); }
      },
      id.ScriptLanguage.UXPSCRIPT, undefined,
      id.UndoModes.ENTIRE_SCRIPT,
      'WVNews Print: paginate story',
    );
  });
}

// Map of Story Block placeholder strings (the literal text that ships
// in the snippet's text frames) to the corresponding field on a
// budget story object. Established by TownNews TCMS and being kept
// post-migration — see assets/README.md.
const photoOf = (s) => s.photo || s.image || {};
const STORY_BLOCK_PLACEHOLDERS = {
  'print_headline':    (s) => storyFieldText('headline', s.headline),
  'print_subheadline': (s) => storyFieldText('deck', s.deck || s.subheadline),
  'nameline':          () => '',   // the name under a mug, which the budget does not carry
  'caption':           (s) => storyFieldText('caption', photoOf(s).caption || photoOf(s).credit),
  'main story':        (s) => [splitBylineByCommas(s.byline), storyFieldText('body', s.bodyText || s.bodyHtml)].filter(Boolean).join('\r'),
};

// Available Story Block sizes — keys match filenames in
// assets/snippets/story-blocks/. Used by the layout engine to resolve
// a "block" id from the layout config into a snippet path.
const STORY_BLOCK_IDS = [
  '2col_story',
  '4col_story',
  '4col_story_1mug',
  '4col_story_1photo_1mug',
  '4col_story_2photos',
  '4col_story_2photos_boxed',
  '6col_story',
];

// Place a Story Block snippet on the page and bind the story's data
// into its placeholder text. Replacement happens in-place so the
// paragraph styles already applied in the snippet (HD HDB Head Bold,
// BCJ Body Copy Justified, IMN Image Mugshot Name) are preserved.
//
// blockId   — one of STORY_BLOCK_IDS (e.g. '4col_story_1photo_1mug')
// story     — a budget asset { id, headline, deck, byline, photo, bodyText, ... }
// anchor    — { x, y } in points: where the snippet's bounding box's
//             top-left should sit on the page. If omitted, the snippet
//             is placed at its saved origin (whatever the designer set).
//
// Returns { placed: [PageItem...], framesBound: string[] }.
async function placeAndBindStoryBlock(blockId, story, anchor, styleMap = null) {
  const id = host();
  if (!STORY_BLOCK_IDS.includes(blockId)) {
    throw new Error(`Unknown story block id: ${blockId}`);
  }
  if (!story || !story.id) {
    throw new Error('story (with id) is required');
  }
  const snippetRel = `snippets/story-blocks/${blockId}.idms`;
  // Copy the bundled snippet to the InDesign temp folder. UXP plugin
  // folders are sandboxed and InDesign can't always read directly
  // from them via doc.place(); routing through temp matches the
  // existing placeTemplate flow and is known to work.
  let snippetPath;
  try {
    const folder = await fs().getPluginFolder();
    const entry = await folder.getEntry(`assets/${snippetRel}`);
    const buf = await entry.read({ format: require('uxp').storage.formats.binary });
    snippetPath = await writeTemp(`${blockId}.idms`, buf);
    console.log('[wvnews-print] copied snippet to temp:', snippetPath);
  } catch (e) {
    console.error('[wvnews-print] snippet temp-copy failed:', e?.message || e);
    throw e;
  }
  console.log('[wvnews-print] placing story block', blockId, 'for', story.id, 'from', snippetPath);

  // === Phase 1: place (no doScript — UXP's doScript holds the main
  // thread which blocks the async place pipeline; deadlocks if we
  // try to await inside it).
  const pc = pageContext();
  const { doc, page } = pc;

  // Snapshot existing item ids so we can identify new items via diff.
  const existingIds = new Set();
  try {
    const all = page.allPageItems;
    const len = (all && typeof all.length === 'number') ? all.length : 0;
    for (let i = 0; i < len; i++) {
      try { existingIds.add(all[i].id); } catch { /* skip */ }
    }
    console.log(`[wvnews-print] snapshot page: ${len} items`);
  } catch (e) {
    console.warn('[wvnews-print] snapshot failed:', e?.message || e);
  }
  const baselineCt = existingIds.size;

  // Snapshot spread items too (in case the snippet lands on the
  // pasteboard or elsewhere on the spread, not the page itself).
  const spread = (() => { try { return page.parent; } catch { return null; } })();
  const existingSpreadIds = new Set();
  if (spread) {
    try {
      const all = spread.allPageItems;
      const len = (all && typeof all.length === 'number') ? all.length : 0;
      for (let i = 0; i < len; i++) {
        try { existingSpreadIds.add(all[i].id); } catch {}
      }
      console.log(`[wvnews-print] snapshot spread: ${len} items`);
    } catch (e) {
      console.warn('[wvnews-print] spread snapshot failed:', e?.message || e);
    }
  }
  const baselineSpreadCt = existingSpreadIds.size;

  // Place ONTO THE PAGE, not onto the document.
  //
  // doc.place() does not put anything down — it loads the place cursor and
  // waits for a human to click. Auto-paginate is supposed to be automatic, so
  // what the operator got was a place gun full of story blocks: click to drop
  // one, and the block lands unbound while this code has already given up
  // waiting and moved on. (Mike 2026-10-15: "preset blocks are attached to
  // the cursor. I place them and they disappear.")
  //
  // page.place(file, placePoint) puts the snippet down at a point and returns
  // the items. Everything below — the id diff, the shift to the anchor, the
  // frame binding — was written for items that are already on the page, and
  // never ran while the content was sitting on the cursor.
  //
  // The point is the anchor when we have one, so the shift below becomes a
  // correction rather than a move across the sheet. showingOptions is false:
  // an import dialog would stall a loop that places many blocks.
  const placePoint = (anchor && Number.isFinite(anchor.x) && Number.isFinite(anchor.y))
    ? [anchor.x, anchor.y]
    : undefined;
  // ── Work in POINTS for the whole place-and-shift ──────────────────
  //
  // The anchor comes from position.bounds_pts. The name is the spec: POINTS.
  // page.place() reads its place point in the document's CURRENT ruler units,
  // and these newspaper templates are inches-native — so a y of 1469pt was
  // read as 1469 INCHES and InDesign refused the whole placement:
  //
  //   page.place threw: This value would cause one or more objects to
  //   leave the pasteboard.
  //
  // The shift below has the same mismatch, comparing anchor points against
  // geometricBounds in document units. It never showed because nothing
  // reached it while the content was going to the cursor.
  //
  // Switching the document to points makes the place point, geometricBounds
  // and the anchor one coordinate space. Restored on every exit — the
  // operator's ruler units are theirs, not ours.
  const vp = (() => { try { return doc.viewPreferences; } catch { return null; } })();
  let restoreUnits = null;
  if (vp) {
    try {
      const oH = vp.horizontalMeasurementUnits;
      const oV = vp.verticalMeasurementUnits;
      vp.horizontalMeasurementUnits = id.MeasurementUnits.POINTS;
      vp.verticalMeasurementUnits = id.MeasurementUnits.POINTS;
      restoreUnits = () => {
        try { vp.horizontalMeasurementUnits = oH; vp.verticalMeasurementUnits = oV; } catch {}
      };
      console.log('[wvnews-print] measurement units -> POINTS for placement');
    } catch (e) {
      // Place anyway; an anchor in the wrong space is better than no attempt,
      // and the error above names what went wrong if it fails.
      console.warn('[wvnews-print] could not set POINTS units:', e?.message || e);
    }
  }
  const doneWithUnits = () => { if (restoreUnits) { restoreUnits(); restoreUnits = null; } };

  // Clear anything a previous attempt left on the cursor, so this block is
  // not appended behind someone else's leftovers.
  abortPlaceGun();

  // ONE OR TWO ARGUMENTS. Not four.
  //
  // placeTemplate, which works in this build, calls page.place(path) or
  // page.place(path, point) and nothing else. Passing the full signature with
  // `undefined` for destinationLayer — page.place(path, point, undefined,
  // false) — placed nothing at all: the binding rejects the undefined object
  // parameter rather than treating it as "argument omitted". Mirror the call
  // that is known to work.
  try {
    if (placePoint) page.place(snippetPath, placePoint);
    else page.place(snippetPath);
    console.log('[wvnews-print] page.place called at',
      placePoint ? `[${placePoint[0]}, ${placePoint[1]}]` : '(page default)');
  } catch (e) {
    console.error('[wvnews-print] page.place threw:', e?.message || e);
    abortPlaceGun();
    doneWithUnits();
    throw e;
  }

  // Poll for the placement to land. Now that we're NOT inside
  // doScript, setTimeout will actually fire and the place pipeline
  // can run. Wait for items to appear on EITHER the page or the
  // surrounding spread.
  const pollStart = Date.now();
  let polledPage = baselineCt;
  let polledSpread = baselineSpreadCt;
  while (Date.now() - pollStart < 2000) {
    try { polledPage = page.allPageItems.length || 0; } catch {}
    try { polledSpread = spread ? spread.allPageItems.length || 0 : 0; } catch {}
    if (polledPage > baselineCt || polledSpread > baselineSpreadCt) break;
    await new Promise(r => setTimeout(r, 50));
  }
  console.log(`[wvnews-print] post-poll: page ${baselineCt}->${polledPage}, spread ${baselineSpreadCt}->${polledSpread} (waited ${Date.now() - pollStart}ms)`);

  if (polledPage <= baselineCt && polledSpread <= baselineSpreadCt) {
    // Nothing landed. If this build loaded the cursor instead of placing,
    // the block is sitting on it — drop it, or the operator is left holding
    // content they have to click away and the next place appends behind it.
    //
    // ONLY on this branch. Aborting unconditionally after a SUCCESSFUL place
    // threw away the very items that had just landed, which read exactly like
    // the bug it was meant to fix: nothing placed.
    abortPlaceGun();
    doneWithUnits();
    // A failure, not an empty success: auto-paginate used to count this story
    // as placed and report "4 of 4" with one block missing from the page.
    console.warn('[wvnews-print] place() did not add items within 2s for', story.id);
    throw new Error(`The ${blockId} block did not land on the page.`);
  }

  // Collect new items via id diff — check both page and spread, since
  // a snippet may land on the pasteboard rather than the page.
  const newItems = [];
  const seenIds = new Set();
  const scan = (container, baseline, label) => {
    if (!container) return;
    try {
      const all = container.allPageItems;
      const len = (all && typeof all.length === 'number') ? all.length : 0;
      for (let i = 0; i < len; i++) {
        const item = all[i];
        let itemId;
        try { itemId = item.id; } catch { continue; }
        if (baseline.has(itemId)) continue;
        if (seenIds.has(itemId)) continue;
        seenIds.add(itemId);
        newItems.push(item);
      }
      console.log(`[wvnews-print] scanned ${label}: ${len} total`);
    } catch (e) {
      console.warn(`[wvnews-print] scan ${label} failed:`, e?.message || e);
    }
  };
  scan(page, existingIds, 'page');
  scan(spread, existingSpreadIds, 'spread');
  console.log('[wvnews-print] new items found:', newItems.length);

  // The block's own items, as opposed to frames nested inside them. Only these
  // move: a nested child would be shifted twice.
  const topLevel = newItems.filter(item => {
    try {
      const pc = classOf(item.parent);
      return pc === 'Page' || pc === 'Spread';
    } catch { return false; }
  });

  // Move placed items to the requested anchor.
  if (anchor && newItems.length > 0) {
    console.log('[wvnews-print] top-level placed items:', topLevel.length);

    let minTop = Infinity, minLeft = Infinity;
    for (const item of topLevel) {
      try {
        const gb = item.geometricBounds;
        if (gb && gb.length >= 4) {
          if (gb[0] < minTop) minTop = gb[0];
          if (gb[1] < minLeft) minLeft = gb[1];
        }
      } catch { /* skip */ }
    }
    if (isFinite(minTop) && isFinite(minLeft)) {
      const dy = anchor.y - minTop;
      const dx = anchor.x - minLeft;
      console.log(`[wvnews-print] shifting placed group by [dx=${dx.toFixed(1)}, dy=${dy.toFixed(1)}] (from [${minLeft.toFixed(1)},${minTop.toFixed(1)}] to anchor [${anchor.x},${anchor.y}])`);
      for (const item of topLevel) {
        try {
          const gb = item.geometricBounds;
          item.geometricBounds = [gb[0] + dy, gb[1] + dx, gb[2] + dy, gb[3] + dx];
        } catch (e) {
          console.warn('[wvnews-print] could not shift item:', e?.message);
        }
      }
    }
  }
  // Geometry is settled; give the operator their ruler units back before the
  // binding work, which does not care what they are.
  doneWithUnits();

  // Walk every new text frame; if its contents matches a known
  // placeholder, replace it.
  const framesBound = [];
  const parts = {};   // placeholder → its frame
  for (const item of newItems) {
    const tag = classOf(item);
    let preview = '';
    try {
      if (item.parentStory) {
        preview = String(item.parentStory.contents || '').slice(0, 60).replace(/\r/g, '\\r');
      }
    } catch {}
    console.log(`[wvnews-print]   new item: ${tag || '?'} contents="${preview}"`);

    try {
      if (tag === 'TextFrame') {
        const what = bindPlaceholderInFrame(item, story, framesBound, styleMap);
        if (what && !parts[what]) parts[what] = item;
      }
      try { item.insertLabel('wvnews-asset-id', String(story.id)); }
      catch { /* best-effort */ }
    } catch (e) {
      console.warn('[wvnews-print] item bind failed:', e?.message || e);
    }
  }

  settleStoryBlock(doc, topLevel, parts['print_headline'], parts['main story']);

  // Photo: drop the story's photo into the largest rectangle in the
  // new items.
  if (story.photo?.url || story.image?.url) {
    const photoRect = findLargestRectangle(newItems, classOf);
    if (photoRect) {
      try {
        const url = story.photo?.url || story.image?.url;
        const buf = await fetchBinary(url);
        const ext = (url.split('?')[0].split('.').pop() || 'jpg').slice(0, 4);
        const tempPath = await writeTemp(`${story.id}-photo.${ext}`, buf);
        photoRect.place(tempPath);
        toning.stampPhoto(photoRect, story, { url });
        try { photoRect.fit(id.FitOptions.FILL_PROPORTIONALLY); } catch {}
        try { photoRect.insertLabel('wvnews-asset-id', String(story.id)); } catch {}
        framesBound.push('photo');
      } catch (e) {
        console.warn('[wvnews-print] photo placement failed:', e?.message || e);
      }
    } else {
      console.log('[wvnews-print] no rectangle found for photo');
    }
  }

  console.log('[wvnews-print] framesBound:', framesBound);

  // The boxes stay ungrouped, so each can be moved by itself (Michael, 2026-12-24).
  return { placed: newItems, framesBound };
}

// The frame to capture a jump from, given what is selected. A story may be a
// group (Paginate made them until 0.4.9), and the Selection tool selects it whole;
// the frame that matters is the one whose text overflows.
function frameToJumpFrom(item) {
  if (classOf(item) !== 'Group') return item;
  let items = [];
  try { items = item.allPageItems || []; } catch { return null; }
  for (let i = 0; i < items.length; i++) {
    try {
      if (classOf(items[i]) === 'TextFrame' && items[i].overflows) return items[i];
    } catch { /* keep looking */ }
  }
  return null;
}

// A tool that fills ONE frame was given a whole grouped story: say how to get
// at the frame inside, rather than doing nothing — a group has no text, so the
// text tools used to skip it silently and report success.
function groupedStoryMessage(item, what) {
  return classOf(item) === 'Group'
    ? `That is a grouped story. Double-click it to select the ${what} inside, then try again.`
    : '';
}

// For a text frame whose contents matches a known placeholder string,
// replace it with the story's corresponding field value. Records
// which fields were bound by adding the placeholder name to
// `framesBound`.
//
// Matching strategy (in order):
//   1. Exact equality after trim + case-fold — the cleanest signal.
//   2. Contents contains the placeholder as a substring — covers
//      cases where the snippet has placeholder text plus a trailing
//      paragraph break, hidden formatting marker, or instructional
//      suffix. Safe because placeholder strings (`print_headline`,
//      `nameline`, `main story`, etc.) are unique enough not to
//      appear in chrome text.
// No-op if no match (the text frame is part of the snippet chrome).
// Returns the placeholder the frame held, filled or not.
function bindPlaceholderInFrame(frame, story, framesBound, styleMap = null) {
  let raw;
  try { raw = frame.parentStory?.contents || ''; }
  catch { return ''; }
  const haystack = String(raw).trim().toLowerCase();
  if (!haystack) return '';

  for (const [placeholder, getter] of Object.entries(STORY_BLOCK_PLACEHOLDERS)) {
    const needle = placeholder.toLowerCase();
    if (haystack === needle || haystack.indexOf(needle) !== -1) {
      const value = getter(story);
      if (placeholder === 'nameline') {
        // Never print the word itself. The mug and its name are placed by hand.
        try { frame.parentStory.contents = ''; } catch { /* as it is */ }
        return placeholder;
      }
      if (value == null || value === '') {
        console.log(`[wvnews-print] placeholder "${placeholder}" matched but story has no value`);
        return placeholder;
      }
      try {
        const doc = activeDocument();
        if (placeholder === 'caption') {
          flowCaptionCredit(doc, frame, photoOf(story).caption, photoOf(story).credit, styleMap);
        } else {
          frame.parentStory.contents = String(value);
        }
        // The byline leads the body text; the rest keeps the block's style.
        if (placeholder === 'main story') {
          styleStoryParagraphs(doc, frame.parentStory, bylineRegions(story.byline).map((r) => r.key), styleMap);
        }
        framesBound.push(placeholder);
        console.log(`[wvnews-print] bound "${placeholder}" -> "${String(value).slice(0, 50)}${String(value).length > 50 ? '...' : ''}"`);
      } catch (e) {
        console.warn('[wvnews-print] could not bind', placeholder, e?.message || e);
      }
      return placeholder; // matched one, done
    }
  }
  return '';
}

// A placed block, once its words are in: the headline's box as deep as the
// headline, what sits below it moved to match, and the body level with the
// headline's top with no wrap of its own, so its text starts right under.
function settleStoryBlock(doc, topLevel, headline, body) {
  if (body) bodyTakesWrap(body);
  if (!headline) return;
  withPoints(doc, () => {
    try {
      const before = Array.from(headline.geometricBounds);
      // Measured clear of the photo under it, whose wrap would push the
      // headline's next line down past the photo.
      const tfp = headline.textFramePreferences;
      const ignored = tfp.ignoreWrap === true;
      tfp.ignoreWrap = true;
      const dy = fitTextHeight(headline) - before[2];
      tfp.ignoreWrap = ignored;
      const isPart = (a, b) => { try { return !!b && a.id === b.id; } catch { return a === b; } };
      if (Math.abs(dy) > 0.1) {
        for (const it of topLevel) {
          if (isPart(it, headline) || isPart(it, body)) continue;
          const gb = it.geometricBounds;
          if (gb[0] >= before[2] - 2) it.geometricBounds = [gb[0] + dy, gb[1], gb[2] + dy, gb[3]];
        }
      }
      if (body) {
        const gb = body.geometricBounds;
        if (gb[0] > before[0]) body.geometricBounds = [before[0], gb[1], gb[2], gb[3]];
      }
    } catch (e) { console.warn('[wvnews-print] could not settle the story block:', e?.message || e); }
  });
}

// Find the largest rectangle by area among placed items — used to
// identify the photo well in a Story Block. TextFrames are a separate
// class so they're excluded; we want plain image-holder rectangles.
// `classOf` is passed in because UXP doesn't expose constructor.name
// reliably; the caller derives it from `item.toString()`.
function findLargestRectangle(items, classOf) {
  let best = null;
  let bestArea = 0;
  for (const item of items) {
    try {
      const tag = (classOf ? classOf(item) : (item.constructor?.name || ''));
      if (tag !== 'Rectangle' && tag !== 'Oval') continue;
      const gb = item.geometricBounds; // [top, left, bottom, right]
      if (!gb || gb.length < 4) continue;
      const area = Math.max(0, (gb[2] - gb[0])) * Math.max(0, (gb[3] - gb[1]));
      if (area > bestArea) { best = item; bestArea = area; }
    } catch { /* skip */ }
  }
  return best;
}

// The standoff text keeps from an ad, in points: 0.1667 in (1/6 in) on every
// side, for every publication (Michael, 2026-12-19: "wrap around bounding
// box on the ads should be 0.1667 in for every publication"). It was 0, so
// listings ran right up to the ads' edges.
const AD_WRAP_PT = 12;

// Bounding-box text wrap. `offset` is in points: one number for every side, or
// [top, left, bottom, right].
function applyTextWrap(frame, offset) {
  if (!frame) return;
  const sides = Array.isArray(offset) ? offset : [offset, offset, offset, offset];
  try {
    const wrap = frame.textWrapPreferences;
    const idMod = host();
    wrap.textWrapMode = idMod.TextWrapModes.BOUNDING_BOX_TEXT_WRAP;
    // textWrapOffset is interpreted in the document's RULER UNITS, not
    // points — so force points around the assignment, otherwise e.g. 4.5
    // becomes 4.5 inches when the doc is in inches. Save/restore units.
    let vp = null, sH = null, sV = null;
    try {
      vp = activeDocument().viewPreferences;
      sH = vp.horizontalMeasurementUnits; sV = vp.verticalMeasurementUnits;
      vp.horizontalMeasurementUnits = idMod.MeasurementUnits.POINTS;
      vp.verticalMeasurementUnits = idMod.MeasurementUnits.POINTS;
    } catch { vp = null; }
    // The textWrapOffset property accepts either an array of 4 values
    // [top, left, bottom, right] or a single number applied to all
    // sides. Some UXP InDesign builds silently reject the array form,
    // so try array first then fall back to scalar.
    try {
      wrap.textWrapOffset = sides;
    } catch {
      try { wrap.textWrapOffset = Math.max(...sides); } catch { /* give up */ }
    }
    if (vp) { try { vp.horizontalMeasurementUnits = sH; vp.verticalMeasurementUnits = sV; } catch { /* ignore */ } }
    const lbl = (() => { try { return frame.label || frame.constructor?.name || '?'; } catch { return '?'; } })();
    console.log('[wvnews-print] text wrap applied:', lbl);
  } catch (e) {
    console.warn('[wvnews-print] could not set text wrap:', e);
  }
}

// Story text without soft returns. The website sends '\n\n' between
// paragraphs and '\n' for a <br>, and InDesign reads every '\n' as a forced
// line break (Shift+Return). Poured in raw, a whole story is one paragraph,
// and a paragraph style clicked on any part of it restyles all of it.
const LINE_BREAKS = /[\r\n\v\u2028\u2029]+/;

function storyParagraphs(text) {
  return String(text == null ? '' : text).split(LINE_BREAKS).map(p => p.trim()).filter(Boolean);
}

// Fields that are one paragraph by nature: a break in them becomes a space.
const ONE_PARAGRAPH = /^(kicker|headline|deck|dateline|section|caption\d?|credit)$/;

function storyFieldText(field, value) {
  return storyParagraphs(value).join(ONE_PARAGRAPH.test(field) ? ' ' : '\r');
}

// Normalize a byline string into multi-paragraph form, splitting on
// commas. Convention from the Exponent stylesheet: "By Jamie Reed,
// Staff Reporter" → paragraph 0 "By Jamie Reed" (BY1 Byline 1),
// paragraph 1 "Staff Reporter" (BY2 Byline 2). Also collapses any
// existing newlines into the same paragraph break style.
function splitBylineByCommas(byline) {
  if (!byline) return '';
  return String(byline)
    .split(/[,\r\n\v\u2028\u2029]+/)
    .map(s => s.trim())
    .filter(Boolean)
    .join('\r');
}

function valueForBind(story, bindKey) {
  switch (bindKey) {
    case 'headline':  return story.headline;
    case 'deck':      return story.deck;
    case 'byline':    return story.byline;
    case 'dateline':  return story.dateline;
    case 'kicker':    return story.kicker;
    case 'pullquote': return story.pullquote;
    case 'body':      return story.bodyText || story.bodyHtml || '';
    case 'caption':   return story.photo?.caption || '';
    case 'caption2':  return story.photo2?.caption || '';
    case 'caption3':  return story.photo3?.caption || '';
    case 'credit':    return story.photo?.credit || '';
    case 'section':   return story.printSection;
    case 'photo':
    case 'photo2':
    case 'photo3':
      return bindKey;
    default:
      return story[bindKey] || '';
  }
}

// ── Build Pages — the publication-creation feature's plugin half ────
//
// Given an edition plan (from /api/print/editions/[id]), create one
// InDesign document per page: open the pub's master template (so page
// geometry is right), place the page's assigned snippet (if any), stamp
// the folio, and save as `<folio>.indd` in the edition's build folder.
//
// Placement reuses the no-doScript + poll pattern proven out in
// placeAndBindStoryBlock — wrapping doc.place() in doScript holds the
// main thread and deadlocks the async place pipeline. We don't bind any
// story content here; the snippet is placed as designed (chrome).

// Fetch the publication's uploaded .indt template via the platform
// API, write it to UXP's temp folder, and return the file entry. The
// caller passes this to app.open() to spawn a fresh untitled doc per
// page. Returns null if the pub has no template uploaded — the caller
// then falls back to a blank document.
// Day-of-week → template variant. Mirrors variantForDay() in
// lib/print-publication-templates.js: the weekend product runs Sat/Sun.
function variantForEdition(edition) {
  const day = String(edition?.dayOfWeek || '').toLowerCase();
  return (day === 'saturday' || day === 'sunday') ? 'weekend' : 'weekday';
}

async function resolveTemplateEntry(edition) {
  const siteId = edition.siteId || '';
  if (!siteId) return null;
  const variant = variantForEdition(edition);
  let meta;
  try { meta = await getPublicationTemplate(siteId, variant); }
  catch (e) {
    console.warn('[wvnews-print] template lookup failed:', e?.message || e);
    return null;
  }
  if (!meta || !meta.filename) return null;
  let buf;
  try { buf = await downloadPublicationTemplateBinary(meta); }
  catch (e) {
    console.warn('[wvnews-print] template download failed:', e?.message || e);
    return null;
  }
  // Include the resolved variant in the temp name so a weekday + weekend
  // build in the same session don't clobber each other's cached file.
  const tempName = `_template_${siteId}_${meta.variant || variant}_${meta.filename}`;
  const tempPath = await writeTemp(tempName, buf);
  // writeTemp returned a native path; re-resolve the entry so app.open
  // can take either form (some UXP builds prefer entry, others path).
  const lfs = require('uxp').storage.localFileSystem;
  try {
    const entry = await lfs.getEntryWithUrl(`file://${tempPath}`);
    return entry || null;
  } catch {
    // Synthesize a minimal entry-like object that exposes nativePath —
    // openBuildDoc falls back to passing nativePath if the entry path
    // fails.
    return { nativePath: tempPath, isFile: true, isFolder: false };
  }
}

// Apply the right master spread to page 1 of a build doc based on the
// folio. Section openers (A1, B1, C1, …) get the A-Front Page master;
// every other page gets B-Inside Pages (which has the folio baked in).
// Best-effort: if the template doesn't carry these masters we leave
// the default and warn.
function masterNameForFolio(folio, snippet) {
  // Snippet-level override wins when set: editors can declare a snippet's
  // page wants opener/inside regardless of its position. Useful for
  // mid-edition section openers (e.g. Opinion lands on A3 but still
  // needs the no-folio A-Master so its own section header doesn't
  // collide with a baked-in folio).
  const role = snippet && snippet.pageRole;
  if (role === 'opener') return OPENER_MASTER_NAME;
  if (role === 'inside') return INSIDE_MASTER_NAME;
  const m = String(folio || '').match(/^[A-Z]+([0-9]+)$/);
  if (!m) return INSIDE_MASTER_NAME;
  return parseInt(m[1], 10) === 1 ? OPENER_MASTER_NAME : INSIDE_MASTER_NAME;
}

function applyMasterByFolio(doc, folio, snippet, diag) {
  const wanted = masterNameForFolio(folio, snippet);
  let chosen = null;
  try {
    const ms = doc.masterSpreads;
    const count = (ms.length !== undefined) ? ms.length : (ms.count ? ms.count() : 0);
    const names = [];
    const spreads = [];
    const found = [];
    for (let i = 0; i < count; i++) {
      const m = ms.item ? ms.item(i) : ms[i];
      let name = '', baseName = '', prefix = '';
      try { name = m.name || ''; } catch {}
      try { baseName = m.baseName || ''; } catch {}
      try { prefix = m.namePrefix || ''; } catch {}
      names.push(`${name} (prefix=${prefix}, base=${baseName})`);
      spreads.push(m);
      found.push({ name, baseName, prefix });
    }
    // Every master weighed, the most specific match wins (master-pick.js).
    // The old loop took the first master that passed ANY test, so an
    // "A-…" master listed ahead of the real front page won by its letter.
    const pick = chooseMaster(found, wanted);
    if (pick) {
      chosen = spreads[pick.index];
      if (pick.guess && diag) {
        diag.push(`MASTER GUESSED — ${folio} got "${found[pick.index].name}" by its letter: this template has no `
          + `"${wanted}". Check the page furniture. Template has: ${names.join(' | ')}`);
      }
    }
    if (!chosen) {
      // The available names go in the REPORT, not just the console. Which
      // masters a template actually contains is the one fact that decides
      // whether this is a naming mismatch or a missing master, and it cannot
      // be guessed from the outside.
      const msg = `MASTER NOT APPLIED — wanted "${wanted}" for ${folio}. `
        + `Template has: ${names.length ? names.join(' | ') : '(no masters at all)'}`;
      if (diag) diag.push(msg);
      console.warn(`[wvnews-print] ${msg}`);
      return false;
    }
    const page = doc.pages.item(0);
    let priorName = '';
    try { priorName = (page.appliedMaster && page.appliedMaster.name) || '(none)'; } catch { priorName = '(unknown)'; }
    page.appliedMaster = chosen;
    let finalName = '';
    try { finalName = (page.appliedMaster && page.appliedMaster.name) || '(none)'; } catch { finalName = '(unknown)'; }
    console.log(`[wvnews-print] folio ${folio}: master ${priorName} → ${finalName} (wanted ${wanted})`);
    // The NAME, not just success: "master: A-Inside" in the build report says
    // which furniture the page actually got, where `true` says nothing.
    return finalName || true;
  } catch (e) {
    console.warn('[wvnews-print] applyMaster failed:', e?.message || e);
    return false;
  }
}

// Open a fresh build document. Opening an .indt yields a new untitled
// doc with the template's geometry. InDesign UXP's app.open() accepts a
// UXP entry on some builds and a native-path string on others, so try
// both before falling back to a blank document.
async function openBuildDoc(templateEntry) {
  const id = host();
  if (templateEntry) {
    try { return await id.app.open(templateEntry); }
    catch (e1) {
      try { return await id.app.open(templateEntry.nativePath); }
      catch (e2) {
        console.warn('[wvnews-print] template open failed, using blank doc:', e2?.message || e1?.message);
      }
    }
  }
  return id.app.documents.add();
}

// What dateFill needs to know about a date frame: its text, where its page
// number sits, and what its text variables show. InDesign writes both the
// page number and a variable as the same character (18 hex) in `contents`;
// only character by character does it say which is which. A frame without
// that character has neither, and is not read any further.
function datelineParts(story) {
  const text = String(story.contents || '');
  const pageNumbers = [];
  const variables = [];
  if (!text.includes('\u0018')) return { text, pageNumbers, variables };
  const chars = story.characters;
  for (let i = 0; i < chars.length; i++) {
    const c = chars.item(i).contents;
    if (typeof c !== 'string' && /AUTO_PAGE_NUMBER/.test(String(c))) pageNumbers.push(i);
  }
  const vars = story.textVariableInstances;
  for (let i = 0; i < vars.length; i++) {
    const v = vars.item(i);
    variables.push({ at: v.storyOffset.index, shows: v.resultText });
  }
  return { text, pageNumbers, variables };
}

// Stamp document-level text variables that masters (and snippets) can
// reference to render per-page chrome. We create:
//
//   folio       → "A1", "B12", etc. — current page number
//   dateline    → "Thursday, June 4, 2026" — long-form edition date
//   editionDay  → "Thursday"
//   editionDate → "June 4, 2026"
//
// Designers drop these into the master via Type → Text Variables → Insert
// Variable. Best-effort: never blocks the build if any one variable
// can't be created.
function stampFolio(doc, folio, edition, diag) {
  const id = host();
  const set = (name, value) => {
    try {
      let tv = null;
      try { const t = doc.textVariables.itemByName(name); if (t && t.isValid) tv = t; } catch {}
      if (!tv) {
        tv = doc.textVariables.add();
        tv.name = name;
      }
      // Force custom-text type so our string renders even if the TCMS/Blox
      // template defined this variable as a date (or other) type — in which
      // case setting variableOptions.contents would otherwise no-op.
      try {
        if (tv.variableType !== id.VariableTypes.CUSTOM_TEXT_TYPE) {
          tv.variableType = id.VariableTypes.CUSTOM_TEXT_TYPE;
        }
      } catch {}
      try { tv.variableOptions.contents = String(value); } catch {}
    } catch (e) {
      console.warn(`[wvnews-print] text variable "${name}" failed:`, e?.message || e);
    }
  };
  // Legacy alias bridge. The TownNews/TCMS-era WV News templates
  // (e.g. ET Telegram2026.indt / Sunday2026.indt) reference their own
  // text-variable names on the master pages instead of the canonical
  // four. Set those aliases to the same values so a pre-existing master
  // frame renders live chrome without re-authoring the template. These
  // are no-ops on modern templates: set() only creates the variable, and
  // an unreferenced variable has no visible effect.
  //
  //   folio    → "ztmp folio away from spine" / "...towards spine"
  //   dateline → "DatelineLeft" / "DatelineRight"
  //
  // ("PublishedDaily" also exists in the legacy templates but its
  // semantics are ambiguous — confirm in InDesign before aliasing it.)
  const FOLIO_ALIASES = ['ztmp folio away from spine', 'ztmp folio towards spine'];
  const DATELINE_ALIASES = ['DatelineLeft', 'DatelineRight'];

  set('folio', folio);
  FOLIO_ALIASES.forEach(n => set(n, folio));
  if (edition && edition.editionDate) {
    // editionDate is ISO 'YYYY-MM-DD' — render in UTC so the calendar
    // day matches the planned edition regardless of local timezone.
    const d = new Date(`${edition.editionDate}T00:00:00Z`);
    if (!isNaN(d.getTime())) {
      const day = d.toLocaleDateString('en-US', { weekday: 'long', timeZone: 'UTC' });
      const date = d.toLocaleDateString('en-US', { month: 'long', day: 'numeric', year: 'numeric', timeZone: 'UTC' });
      const longDate = `${day}, ${date}`;
      set('dateline', longDate);
      set('editionDay', day);
      set('editionDate', date);
      DATELINE_ALIASES.forEach(n => set(n, longDate));
    } else {
      set('dateline', edition.editionDate);
      set('editionDate', edition.editionDate);
      DATELINE_ALIASES.forEach(n => set(n, edition.editionDate));
    }
  }
  // TCMS/Blox masters print the page number with InDesign's auto page-
  // number marker, which renders "1" in our single-page build docs. Set
  // the page's section so the marker shows the real folio: section start =
  // the numeric part (A3 → 3), section prefix/marker = the letter (A3 → A).
  try {
    const fm = String(folio).match(/^([A-Za-z]*)(\d+)$/);
    if (fm) {
      let sec = null;
      try { sec = doc.pages.item(0).appliedSection; } catch {}
      if (!sec) { try { sec = doc.sections.item(0); } catch {} }
      if (sec && sec.isValid) {
        try { sec.continueNumbering = false; } catch {}
        try { sec.pageNumberStart = parseInt(fm[2], 10); } catch {}
        // The master shows letter (section marker) + number (page-number
        // marker) separately, so DON'T also prefix the page number — that
        // doubled the letter (AA8). Section marker carries the letter.
        try { sec.includeSectionPrefix = false; } catch {}
        try { sec.marker = fm[1]; } catch {}
      }
    }
  } catch (e) { console.warn('[wvnews-print] folio section set failed:', e?.message || e); }

  try { doc.insertLabel('wvnews-folio', String(folio)); } catch {}
  if (edition && edition.editionDate) {
    try { doc.insertLabel('wvnews-edition-date', String(edition.editionDate)); } catch {}
  }

  // The template has NO date text variable (only InDesign's built-in
  // XRef vars), so the dateline is LITERAL text styled with a "Dateline*"
  // paragraph style. Find pure-dateline frames on the masters + page and
  // replace their text with the edition date — or only the date in it, when
  // the frame holds anything else, and nothing in a list of pages
  // (dateline-fill.js).
  if (edition && edition.editionDate) {
    const d2 = new Date(`${edition.editionDate}T00:00:00Z`);
    const longDay = (d) => `${d.toLocaleDateString('en-US', { weekday: 'long', timeZone: 'UTC' })}, ${d.toLocaleDateString('en-US', { month: 'long', day: 'numeric', year: 'numeric', timeZone: 'UTC' })}`;
    const longDate = !isNaN(d2.getTime()) ? longDay(d2) : edition.editionDate;
    const isDateStyle = (nm) => /dateline|todaysdate/i.test(nm || '');
    const containers = [];
    try { for (let i = 0; i < doc.masterSpreads.length; i++) containers.push(doc.masterSpreads.item(i)); } catch {}
    try { for (let i = 0; i < doc.pages.length; i++) containers.push(doc.pages.item(i)); } catch {}
    let replaced = 0;
    const seen = {};
    for (const c of containers) {
      let items; try { items = c.allPageItems; } catch { continue; }
      const len = (items && typeof items.length === 'number') ? items.length : 0;
      for (let i = 0; i < len; i++) {
        const it = items[i];
        try {
          const story = it.parentStory;
          if (!story) continue;
          const paras = story.paragraphs;
          const np = paras.length;
          if (!np) continue;
          let allDate = true;
          for (let p = 0; p < np; p++) {
            let sn = '';
            try { sn = paras.item(p).appliedParagraphStyle.name; } catch {}
            seen[sn] = (seen[sn] || 0) + 1;
            if (!isDateStyle(sn)) allDate = false;
          }
          if (!allDate) continue;
          const parts = datelineParts(story);
          const fill = dateFill(parts);
          if (fill.how === 'dates' && !isNaN(d2.getTime())) {
            // The second first: filling one moves everything after it.
            const nextDay = longDay(new Date(d2.getTime() + 24 * 60 * 60 * 1000));
            story.characters.itemByRange(fill.second.from, fill.second.to).contents = nextDay;
            story.characters.itemByRange(fill.first.from, fill.first.to).contents = longDate;
          } else if (fill.how === 'whole' || fill.how === 'dates') story.contents = longDate;
          else if (fill.how === 'date') story.characters.itemByRange(fill.from, fill.to).contents = longDate;
          else if (fill.how === 'leave') continue;
          else {
            const what = parts.pageNumbers.length
              ? `a header on ${folio} has the page number and no date the plugin can find.`
              : `"${firstWords(parts.text)}" on ${folio} is in a date style, and the plugin finds no date in it.`;
            const msg = `DATE NOT FILLED IN — ${what} Check the date on this page.`;
            if (diag && !diag.includes(msg)) diag.push(msg);
            console.warn(`[wvnews-print] ${msg}`);
            continue;
          }
          replaced++;
        } catch {}
      }
    }
    console.log(`[wvnews-print] DATELINE-FIX ${folio}: replaced ${replaced} frame(s) -> "${longDate}"  | para-styles seen: ${Object.keys(seen).join(', ')}`);
  }
}

// Place a snippet (.idms at tempPath) into the active document, then
// re-center the placed group on the page. UXP InDesign's
// `doc.place(file, false, { destination })` form silently loads the
// place cursor on some builds rather than dropping the snippet — so we
// try the place-point variant first (which forces auto-placement at a
// fixed coordinate) and only fall back to the destination-object form.
// After items land, we measure their combined bounding box and shift
// every new item by a single delta so the group's center matches the
// page's center.
// Convert a placement value to inches. Falls back to assuming inches
// if the unit isn't recognized — newspaper templates are inches-native.
const PLACEMENT_TO_INCHES = { in: 1, pt: 1 / 72, mm: 1 / 25.4, pc: 1 / 6 };

// `targetPage` is the page to place on; a build leaves it out and gets its
// one page. Change Snippet names a page of a spread or of YBB opened whole.
async function placeSnippetIntoActiveDoc(doc, tempPath, snippet, targetPage = null) {
  const id = host();
  const page = targetPage || doc.pages.item(0);
  const spread = (() => { try { return page.parent; } catch { return null; } })();
  // In a document of several pages the snippet may land on another spread
  // than the target's, so the new items are looked for in the whole
  // document. A page file keeps to its page and spread, as it always has.
  let manyPages = false;
  try { manyPages = doc.pages.length > 1; } catch { /* one */ }
  const containers = manyPages ? [doc] : [page, spread];

  // Snapshot existing item IDs across page + spread so we can pick out
  // the newly-placed items by id-diff after the place call lands.
  const snapshotIds = () => {
    const ids = new Set();
    for (const container of containers) {
      if (!container) continue;
      try {
        const items = container.allPageItems;
        const len = (items && typeof items.length === 'number') ? items.length : 0;
        for (let i = 0; i < len; i++) {
          try { ids.add(items[i].id); } catch {}
        }
      } catch {}
    }
    return ids;
  };
  const baselineIds = snapshotIds();
  const countNew = () => {
    const ids = snapshotIds();
    let n = 0;
    for (const x of ids) if (!baselineIds.has(x)) n++;
    return n;
  };

  const pollLanded = async (ms = 2000) => {
    const start = Date.now();
    while (Date.now() - start < ms) {
      if (countNew() > 0) return true;
      await new Promise(r => setTimeout(r, 50));
    }
    return false;
  };
  const abortLoadedGun = () => {
    try {
      const w = id.app.activeWindow;
      if (w && w.placeGun && w.placeGun.loaded) w.placeGun.abortPlaceGun();
    } catch {}
    try { if (id.app.placeGun && id.app.placeGun.loaded) id.app.placeGun.abortPlaceGun(); } catch {}
  };

  // Force "Page Snippet" placement semantics — same effect as
  // checking InDesign → Preferences → File Handling → Snippet Import
  // → "Position at original location" (which Blox's plugin relied on).
  // With it on, the snippet's encoded absolute coordinates win over the
  // place point, so a snippet authored at e.g. (0.25, 6.25) on an ET A1
  // lands at (0.25, 6.25) on every build — no per-snippet placement
  // metadata required.
  //
  // THE PLACE POINT MUST STILL BE GIVEN. Without one, and with any document
  // window open (a build always has one), InDesign ignores the setting and
  // drops the snippet at the paper's corner: A2 landed 0.25" too far left
  // and 0.31" too high (2026-12-21).
  //
  // The setting is documentPreferences.snippetImportUsesOriginalLocation.
  // This used to ask for app.snippetImportPreferences, which InDesign does
  // not have, so every snippet took the margin fallback below and landed
  // with its top edge at the margin: `news` 0.08" too high, the Weston
  // Democrat header 0.33" (found 2026-12-21).
  //
  // We set this just before the place() call and restore it after so
  // the plugin doesn't permanently change a designer's working
  // preference. The place point is the page's margin, so an InDesign that
  // hasn't the setting, or ignores it, puts the snippet's top left there.
  let restoreOriginalLocation = null;
  try {
    const prefs = id.app.documentPreferences;
    const was = prefs.snippetImportUsesOriginalLocation;
    if (typeof was === 'boolean') {
      prefs.snippetImportUsesOriginalLocation = true;
      restoreOriginalLocation = was;
      console.log('[wvnews-print] snippet placement: original location (page-snippet mode)');
    }
  } catch (e) {
    console.warn('[wvnews-print] could not turn on original-location placement; the snippet goes to the margin:', e?.message || e);
  }

  const marginPoint = (() => {
    try {
      const vp = doc.viewPreferences;
      const oH = vp.horizontalMeasurementUnits, oV = vp.verticalMeasurementUnits;
      vp.horizontalMeasurementUnits = id.MeasurementUnits.INCHES;
      vp.verticalMeasurementUnits   = id.MeasurementUnits.INCHES;
      const mp = page.marginPreferences;
      const point = [mp.left, mp.top];
      vp.horizontalMeasurementUnits = oH;
      vp.verticalMeasurementUnits   = oV;
      return point;
    } catch (e) {
      console.warn('[wvnews-print] could not read margins; falling back to no-point place:', e?.message || e);
      return null;
    }
  })();

  const attempts = [
    // page.place() proved reliable in the current UXP InDesign build;
    // try it first. doc.place(...) variants stay as fallbacks for older
    // UXP versions where page.place is unavailable.
    () => {
      if (typeof page.place !== 'function') throw new Error('page.place unavailable');
      return marginPoint ? page.place(tempPath, marginPoint) : page.place(tempPath);
    },
    () => doc.place(tempPath, true, { destination: page }),
    () => doc.place(tempPath, false),
  ];

  // Collect the items this place actually created, by id-diff against the
  // baseline snapshot taken before it ran: each one once (the page and its
  // spread both list an item that touches the page), and only the outermost
  // (what is inside a group moves with it, so moving both moves it twice).
  const newItems = () => {
    const found = new Map();
    for (const container of containers) {
      if (!container) continue;
      try {
        const items = container.allPageItems;
        const len = (items && typeof items.length === 'number') ? items.length : 0;
        for (let i = 0; i < len; i++) {
          try { if (!baselineIds.has(items[i].id)) found.set(items[i].id, items[i]); } catch {}
        }
      } catch {}
    }
    return [...found.values()].filter((it) => {
      try { return !found.has(it.parent.id); } catch { return true; }
    });
  };

  // A snippet authored on a LEFT-HAND page lands a page width off.
  //
  // We place in "original location" mode, so the coordinates encoded in the
  // .idms win — which is what makes a designer's layout come back exactly as
  // drawn. But a snippet cut from the verso of a facing-pages spread carries
  // NEGATIVE x relative to the spread origin. Dropped into the single-page
  // document each folio is built as, it lands one full page width to the left
  // of the paper.
  //
  // The correction is deliberately narrow: only a snippet starting half to one
  // and a half page widths left of the page is treated as this bug and moved
  // back (checked against 50 snippets, 2026-12-21). Anything less is a
  // designer's intentional bleed or a genuinely misplaced snippet, and
  // silently dragging that onto the page would hide a real problem.
  const recentreIfPageWidthOff = () => {
    const items = newItems();
    if (!items.length) return;
    const b = page.bounds;                          // [y1, x1, y2, x2]
    const pageW = b[3] - b[1];
    let minX = Infinity;
    for (const it of items) {
      try { const g = it.geometricBounds; if (g && g[1] < minX) minX = g[1]; } catch {}
    }
    if (!Number.isFinite(minX)) return;

    // Move by EXACTLY one page width, not to the page's left edge.
    //
    // Snapping the leftmost item flush to the edge throws away the snippet's
    // own inset — a layout drawn with a 0.25" gutter came back sitting hard
    // against the trim. The verso offset is a whole page width by
    // construction, so translating by exactly that width puts every item back
    // where the designer drew it, gutter included.
    const offBy = b[1] - minX;                       // > 0: items sit left of the page
    if (!(offBy > pageW * 0.5 && offBy < pageW * 1.5)) return;
    const dx = pageW;
    let moved = 0;
    for (const it of items) {
      try { it.move(undefined, [dx, 0]); moved++; } catch (e) {
        try {
          const g = it.geometricBounds;
          it.geometricBounds = [g[0], g[1] + dx, g[2], g[3] + dx];
          moved++;
        } catch {}
      }
    }
    console.warn(`[wvnews-print] snippet was authored on a left-hand page — moved `
      + `${moved}/${items.length} item(s) right by one page width (${(dx / 72).toFixed(3)}"); `
      + `leftmost item now ${((minX + dx - b[1]) / 72).toFixed(3)}" inside the page edge`);
  };

  let landed = false;
  let lastErr;
  try {
    for (let i = 0; i < attempts.length; i++) {
      try {
        attempts[i]();
        if (await pollLanded(1500)) {
          console.log(`[wvnews-print] placed snippet via attempt ${i + 1}`);
          // In a document of several pages moveOntoPage (below) does this:
          // there the snippet may sit on another spread than `page`, whose
          // coordinates this check would misread.
          try { if (!manyPages) recentreIfPageWidthOff(); } catch (e) {
            console.warn('[wvnews-print] snippet re-centre check failed:', e?.message || e);
          }
          landed = true;
          break;
        }
        console.warn(`[wvnews-print] attempt ${i + 1} did not land items, aborting place gun`);
        abortLoadedGun();
      } catch (e) {
        lastErr = e;
        console.warn(`[wvnews-print] attempt ${i + 1} threw:`, e?.message || e);
      }
    }
  } finally {
    // Put the designer's own setting back so the plugin doesn't change
    // their working environment. No-op if we never changed it.
    if (restoreOriginalLocation != null) {
      try {
        id.app.documentPreferences.snippetImportUsesOriginalLocation = restoreOriginalLocation;
      } catch (e) {
        console.warn('[wvnews-print] could not restore the snippet position setting:', e?.message || e);
      }
    }
  }
  if (!landed) {
    console.error('[wvnews-print] doc.place failed all attempts:', lastErr?.message || lastErr);
    return false;
  }

  // Onto the target page, if it landed on another (a page of a spread or of
  // a whole edition), and marked as this snippet's, so Change Snippet can
  // tell its pieces from everything else on the page.
  if (manyPages) {
    try { moveOntoPage(doc, newItems(), page); } catch (e) {
      console.warn('[wvnews-print] could not move the snippet onto its page:', e?.message || e);
    }
  }
  markSnippetPieces(newItems(), snippet);

  // Position the newly-placed items per the snippet's `placement`
  // metadata, if set. Collect new items via id-diff, compute their
  // combined top-left, and shift everything by a single delta so the
  // group's top-left lands at the target coordinate. If no placement
  // is configured, leave the items where the placePoint dropped them.
  const placement = snippet && snippet.placement;
  console.log(`[wvnews-print] placement-meta:`, JSON.stringify(placement || null), 'snippet=', snippet?.name || '(unnamed)');

  // Diagnostic v5 (2026-06-12): always log where the snippet's items
  // actually landed on the page after `page.place(tempPath)` — even when
  // no placement shift is configured. Tells us whether the offset is at
  // the place step (snippet's IDMS coords don't match page) or at the
  // shift step (placement target wrong).
  try {
    const vp2 = doc.viewPreferences;
    const oH = vp2.horizontalMeasurementUnits, oV = vp2.verticalMeasurementUnits;
    try {
      vp2.horizontalMeasurementUnits = id.MeasurementUnits.INCHES;
      vp2.verticalMeasurementUnits   = id.MeasurementUnits.INCHES;
    } catch {}
    const pb2 = page.bounds;  // [py1, px1, py2, px2]
    const newIds2 = new Set();
    for (const c of [page, spread]) {
      if (!c) continue;
      let it2; try { it2 = c.allPageItems; } catch { continue; }
      const ln2 = it2?.length || 0;
      for (let i = 0; i < ln2; i++) {
        try { const id2 = it2[i].id; if (!baselineIds.has(id2)) newIds2.add(id2); } catch {}
      }
    }
    let minX2 = Infinity, minY2 = Infinity, maxX2 = -Infinity, maxY2 = -Infinity, n = 0;
    for (const c of [page, spread]) {
      if (!c) continue;
      let it2; try { it2 = c.allPageItems; } catch { continue; }
      const ln2 = it2?.length || 0;
      for (let i = 0; i < ln2; i++) {
        try {
          const item = it2[i];
          if (!newIds2.has(item.id)) continue;
          const gb = item.geometricBounds; // [y1,x1,y2,x2]
          if (gb[1] < minX2) minX2 = gb[1];
          if (gb[0] < minY2) minY2 = gb[0];
          if (gb[3] > maxX2) maxX2 = gb[3];
          if (gb[2] > maxY2) maxY2 = gb[2];
          n++;
        } catch {}
      }
    }
    console.log(`[wvnews-print] DIAG-v5 post-place(${snippet?.name || '?'}): page=[${pb2[1].toFixed(2)},${pb2[0].toFixed(2)} → ${pb2[3].toFixed(2)},${pb2[2].toFixed(2)}] | snippet-bbox=[${minX2.toFixed(2)},${minY2.toFixed(2)} → ${maxX2.toFixed(2)},${maxY2.toFixed(2)}] over ${n} items`);
    try { vp2.horizontalMeasurementUnits = oH; vp2.verticalMeasurementUnits = oV; } catch {}
  } catch (e) {
    console.warn('[wvnews-print] DIAG-v5 failed:', e?.message || e);
  }

  if (!placement) return true;

  try {
    // Walk allPageItems (recursive) to find ALL new items, then keep
    // only those whose parent is the page or spread (top-level). This
    // catches snippet content regardless of where it lands, but only
    // shifts the outermost items — children move with their parents,
    // so we don't double-displace nested content.
    const allNewIds = new Set();
    const allNewItems = [];
    for (const container of [page, spread]) {
      if (!container) continue;
      let items;
      try { items = container.allPageItems; } catch { continue; }
      const len = (items && typeof items.length === 'number') ? items.length : 0;
      for (let i = 0; i < len; i++) {
        const it = items[i];
        let itemId;
        try { itemId = it.id; } catch { continue; }
        if (baselineIds.has(itemId)) continue;
        if (allNewIds.has(itemId)) continue;
        allNewIds.add(itemId);
        allNewItems.push(it);
      }
    }
    // Filter to top-level: parent must be the page, the spread, or
    // not itself a new item (so we don't shift children of new groups).
    const newItems = allNewItems.filter(it => {
      try {
        const p = it.parent;
        if (!p) return true;
        let pid;
        try { pid = p.id; } catch { return true; }
        return !allNewIds.has(pid);
      } catch { return true; }
    });
    console.log(`[wvnews-print] new items: ${allNewItems.length} total, ${newItems.length} top-level`);
    if (!newItems.length) return true;

    // Force document units to inches so geometricBounds math is
    // predictable regardless of how the template was authored. Restore
    // after we're done.
    const vp = doc.viewPreferences;
    const oldH = vp.horizontalMeasurementUnits;
    const oldV = vp.verticalMeasurementUnits;
    let unitsForced = false;
    try {
      vp.horizontalMeasurementUnits = id.MeasurementUnits.INCHES;
      vp.verticalMeasurementUnits = id.MeasurementUnits.INCHES;
      unitsForced = true;
    } catch (e) {
      console.warn('[wvnews-print] could not force inches; positioning may drift:', e?.message || e);
    }
    console.log(`[wvnews-print] units forced=${unitsForced} oldH=${oldH} oldV=${oldV}`);

    // Page bounds in inches (must re-read after switching units; the
    // earlier `b` was captured in the document's original units).
    const pb = page.bounds; // [py1, px1, py2, px2] in inches now
    const pageX = pb[1];
    const pageY = pb[0];
    const pageW = pb[3] - pb[1];
    const pageH = pb[2] - pb[0];
    console.log(`[wvnews-print] page-bounds (in): topY=${pageY.toFixed(3)} leftX=${pageX.toFixed(3)} W=${pageW.toFixed(3)} H=${pageH.toFixed(3)} newItems=${newItems.length}`);

    // Bounding box across new items. Exclude items entirely outside
    // the page area — .idms snippets can carry pasteboard markers or
    // off-page guide items that would skew minX/minY.
    let minY = Infinity, minX = Infinity;
    const considered = [];
    for (const it of newItems) {
      try {
        const gb = it.geometricBounds; // [y1, x1, y2, x2] in inches
        const offPage =
          gb[3] < pageX - 0.5 || gb[1] > pageX + pageW + 0.5 ||
          gb[2] < pageY - 0.5 || gb[0] > pageY + pageH + 0.5;
        if (offPage) continue;
        considered.push(it);
        if (gb[0] < minY) minY = gb[0];
        if (gb[1] < minX) minX = gb[1];
      } catch {}
    }
    if (!isFinite(minX) || !isFinite(minY) || considered.length === 0) {
      // Nothing on-page — fall back to shifting all new items
      // (probably the snippet placed entirely off-page).
      considered.length = 0;
      minX = Infinity; minY = Infinity;
      for (const it of newItems) {
        try {
          const gb = it.geometricBounds;
          considered.push(it);
          if (gb[0] < minY) minY = gb[0];
          if (gb[1] < minX) minX = gb[1];
        } catch {}
      }
      if (!isFinite(minX) || !isFinite(minY)) {
        try { vp.horizontalMeasurementUnits = oldH; vp.verticalMeasurementUnits = oldV; } catch {}
        return true;
      }
    }

    const u = placement.units || 'in';
    const toIn = PLACEMENT_TO_INCHES[u] != null ? PLACEMENT_TO_INCHES[u] : 1;
    // Target is ABSOLUTE ruler/document coordinates (the X/Y a designer
    // reads in the Transform panel). For a normal page the ruler zero is
    // the page top-left, so this equals page-relative; it only differs
    // when the page has a bleed/offset origin (e.g. ET's -0.25 bleed),
    // where the designer's intent is the ruler coordinate, not page+offset.
    const targetX = placement.x * toIn;
    const targetY = placement.y * toIn;
    const dx = targetX - minX;
    const dy = targetY - minY;

    if (Math.abs(dx) < 0.001 && Math.abs(dy) < 0.001) {
      try { vp.horizontalMeasurementUnits = oldH; vp.verticalMeasurementUnits = oldV; } catch {}
      return true;
    }

    // Translate each top-level item by (dx, dy) using move() rather
    // than geometricBounds. Setting bounds moves the frame but lets
    // placed images "fit" into the new frame — graphics retain their
    // pasteboard coords, so they appear to slip inside their boxes.
    // move() translates the frame + its placed content as a unit.
    for (const it of newItems) {
      try {
        const gb = it.geometricBounds;
        const target = [gb[1] + dx, gb[0] + dy]; // [x, y] new top-left
        let moved = false;
        try { it.move(target); moved = true; } catch {}
        if (!moved) { try { it.move(undefined, [dx, dy]); moved = true; } catch {} }
        if (!moved) {
          // Last resort: bounds set (text-only frames still translate
          // correctly this way).
          it.geometricBounds = [gb[0] + dy, gb[1] + dx, gb[2] + dy, gb[3] + dx];
        }
      } catch {
        // Read-only / un-movable item — skip; the rest of the snippet
        // still translates.
      }
    }
    console.log(`[wvnews-print] placement: top-left ${minX.toFixed(3)},${minY.toFixed(3)} → ${targetX.toFixed(3)},${targetY.toFixed(3)} (dx=${dx.toFixed(3)} dy=${dy.toFixed(3)})`);
    try { vp.horizontalMeasurementUnits = oldH; vp.verticalMeasurementUnits = oldV; } catch {}
  } catch (e) {
    console.warn('[wvnews-print] placement failed:', e?.message || e);
  }
  return true;
}

// ── Changing a page's snippet after it is built ──────────────────────
//
// Michael, 2026-12-21: "For something like the YBB, you have no idea which
// page Wheels will start on because of the difference in liners. It would be
// best to be able to change them once you've placed liners." Page layout on
// the website keeps assigning snippets as it does; the plugin can now change
// one on a page that is open, which page layout cannot reach.
//
// Every piece a snippet placement puts down is marked with the snippet's id
// (SNIPPET_KEY), so the pieces can be told from everything else on the page.
// Pages built by 0.4.3 and older have no marks.
const SNIPPET_KEY = 'wvnews.snippet';

function markSnippetPieces(items, snippet) {
  const v = String((snippet && snippet.id) || 'snippet');
  for (const it of items || []) {
    try { it.insertLabel(SNIPPET_KEY, v); } catch { /* an item that takes no label */ }
  }
}

// An item from a `pageItems` collection as what it is. UXP hands those out
// as a generic PageItem, whose label reads but whose text and picture do not:
// a box holding a story looked empty, and came off (InDesign 2025,
// 2026-12-21). getElements() gives the TextFrame, Rectangle or Group.
function concrete(it) {
  try { const real = it.getElements()[0]; if (real) return real; } catch { /* already itself */ }
  return it;
}

// The marked snippet pieces on `page`, outermost only (a group's pieces go
// with it).
function snippetPiecesOn(page) {
  return asList(page.pageItems).map(concrete).filter((it) => {
    try { return !!it.extractLabel(SNIPPET_KEY); } catch { return false; }
  });
}

// A box's label: where the build looks for "story1", "image1",
// "advertisement1"… The item's name is not read here, though storyFrameKeyOf
// reads it for story boxes: our YBB banners are named after themselves.
function boxLabelOf(it) {
  for (const read of [() => it.label, () => it.extractLabel('Label')]) {
    try { const v = String(read() || ''); if (v) return v; } catch { /* none */ }
  }
  return '';
}

// Whether a snippet piece has been filled since it was placed: a labelled box
// (a story, headline, photo, caption or ad box) that holds text or a picture,
// or a group with one. Every snippet in the library ships those boxes empty
// and its own art and type unlabelled (all 20 new ones checked, 2026-12-21),
// so a labelled box with something in it was filled by the build or by hand.
function holdsPlacedContent(it) {
  if (classOf(it) === 'Group') {
    let inner = [];
    try { inner = asList(it.pageItems).map(concrete); } catch { /* empty */ }
    return inner.some(holdsPlacedContent);
  }
  if (!boxLabelOf(it)) return false;
  try { if (it.parentStory && it.parentStory.characters.length > 0) return true; } catch { /* not text */ }
  try { if (it.allGraphics && it.allGraphics.length > 0) return true; } catch { /* no picture */ }
  return false;
}

// Which of a page's old snippet pieces come off: those not filled. Michael
// chose this on 2026-12-21: "Take it off, keep filled boxes". `filled` is
// holdsPlacedContent, or a stand-in in the tests. → { remove, keep }
function splitSnippetPieces(pieces, filled = holdsPlacedContent) {
  const remove = [];
  const keep = [];
  for (const it of pieces || []) (filled(it) ? keep : remove).push(it);
  return { remove, keep };
}

// The open page for a folio: a page of a run document (a spread, or a whole
// edition) that holds it, else its own page file. → { doc, page, run } or
// null. Documents are matched by name only: fullName is a Promise in some
// UXP builds.
function openPageFor(editionId, folio) {
  const id = host();
  const fileName = cloudPageTempName(editionId, folio);
  let docs = [];
  try { docs = asList(id.app.documents); } catch { /* none open */ }
  for (const d of docs) {
    const run = runOf(d);
    if (run) {
      if (run.editionId !== editionId || !run.folios.includes(folio)) continue;
      const page = asList(d.pages).find((p) => folioOn(d, p, run) === folio);
      if (page) return { doc: d, page, run };
      continue;
    }
    let name = '';
    try { name = String(d.name || ''); } catch { /* unsaved */ }
    if (name === fileName) return { doc: d, page: d.pages.item(0), run: null };
  }
  return null;
}

// [top, left, bottom, right] around `items`, in the document's units.
function itemsBox(items) {
  let t = Infinity, l = Infinity, b = -Infinity, r = -Infinity;
  for (const it of items) {
    try {
      const g = it.geometricBounds;
      t = Math.min(t, g[0]); l = Math.min(l, g[1]); b = Math.max(b, g[2]); r = Math.max(r, g[3]);
    } catch { /* gone */ }
  }
  return isFinite(t) ? [t, l, b, r] : null;
}

// Move a snippet just placed in a document of several pages onto `page`,
// keeping where it sits on the page it landed on. It lands where its file
// says, which need not be the page asked for. One on the pasteboard a page
// width left of its spread's first page was drawn on a left-hand page (see
// recentreIfPageWidthOff); one anywhere else off the pages is left alone.
// Works in spread coordinates, the ruler origin put back after.
// → whether the snippet is on `page`.
function moveOntoPage(doc, items, page) {
  if (!items || !items.length) return false;
  const id = host();
  const vp = doc.viewPreferences;
  let origin = null;
  try {
    origin = vp.rulerOrigin;
    vp.rulerOrigin = id.RulerOrigin.SPREAD_ORIGIN;
  } catch { origin = null; }
  try {
    const box = itemsBox(items);
    if (!box) return false;
    let from = null;
    for (const it of items) { from = pageOfItem(it); if (from) break; }
    let ref;
    if (from) {
      const fb = from.bounds;
      ref = [fb[0], fb[1]];
    } else {
      let first = null;
      try { first = items[0].parent.pages.item(0); } catch { /* not on a spread */ }
      if (!first) return false;
      const fb = first.bounds;
      const w = fb[3] - fb[1];
      const off = fb[1] - box[1];
      if (!(off > w * 0.5 && off < w * 1.5)) return false;
      ref = [fb[0], fb[1] - w];
    }
    if (from && sameItem(from, page)) return true;
    const rel = [box[0] - ref[0], box[1] - ref[1]];
    let otherSpread = true;
    try { otherSpread = items[0].parent.id !== page.parent.id; } catch { /* assume so */ }
    if (otherSpread) for (const it of items) it.move(page);
    const now = itemsBox(items);
    const tb = page.bounds;
    const dx = tb[1] + rel[1] - now[1];
    const dy = tb[0] + rel[0] - now[0];
    if (Math.abs(dx) > 0.01 || Math.abs(dy) > 0.01) for (const it of items) it.move(undefined, [dx, dy]);
    return true;
  } finally {
    if (origin != null) { try { vp.rulerOrigin = origin; } catch { /* left as spread */ } }
  }
}

// Whether the classifieds' story runs past its last box in `doc`.
function linersOverset(doc) {
  for (const f of asList(doc.textFrames)) {
    let label = '';
    try { label = String(f.label || ''); } catch { /* none */ }
    if (label !== LINER_FRAME_LABEL) continue;
    try { if (f.parentStory.overflows) return true; } catch { /* gone */ }
  }
  return false;
}

// Change the snippet on a page open in InDesign: a page file, a page of a
// spread, or a page of YBB opened whole. The old snippet's marked pieces come
// off, except a filled box, which stays where it is and is named; the new
// snippet goes where it was drawn, on this page. Liners, ads and anything
// else on the page are not touched. `snippet` null takes the old one off and
// puts nothing down.
// → { removed, kept: ['story1', …], unmarked, placed, overset }
//   unmarked  the page has no marked pieces: built by 0.4.3 or older, so its
//             old snippet, if it has one, is still on it.
//   overset   the classifieds now run past their last box (a banner pushes
//             the listings down).
async function changeSnippetOnPage({ editionId, folio, snippet }) {
  const found = openPageFor(editionId, folio);
  if (!found) throw new Error(`${folio} is not open in InDesign.`);
  const { doc, page } = found;

  // The download first: if it fails, nothing on the page has changed.
  let tempPath = null;
  if (snippet) {
    const buf = await downloadSnippetBinary(snippet);
    tempPath = await writeTemp(`${snippet.id}.idms`, buf);
  }

  const pieces = snippetPiecesOn(page);
  const { remove, keep } = splitSnippetPieces(pieces);
  let removed = 0;
  for (const it of remove) {
    try { it.remove(); removed++; } catch (e) {
      console.warn('[wvnews-print] change snippet: a piece would not come off:', e?.message || e);
    }
  }
  const kept = keep.map((it) => boxLabelOf(it) || 'a filled group');
  // Kept boxes are no longer the snippet's: the next change leaves them be.
  for (const it of keep) { try { it.insertLabel(SNIPPET_KEY, ''); } catch { /* unmarked */ } }

  let placed = true;
  if (tempPath) {
    abortPlaceGun();
    placed = await placeSnippetIntoActiveDoc(doc, tempPath, snippet, page);
  }
  console.log(`[wvnews-print] change snippet on ${folio}: removed ${removed}, kept ${kept.length}, `
    + `placed ${snippet ? (snippet.name || snippet.id) : '(none)'}=${placed}`);
  return { removed, kept, unmarked: !pieces.length, placed, overset: linersOverset(doc) };
}

// ── Content-asset placement ──────────────────────────────────────
//
// During Build Pages, after the snippet is on the page, each assigned
// content asset (story/order/classified) is fetched and flowed into
// matching frames. "Matching" means a frame's Script Label (preferred)
// or Name equals the canonical field key for that kind. Designers set
// labels in the Script Label panel:
//
//   Story → headline, deck, byline, dateline, kicker, body, photo,
//           caption, credit
//   Order → ad           (single image frame the ad PDF is placed into)
//   Classified → classified-body  (text frame the liner-ad text flows into)
//
// Missing frames are logged + skipped — the build still saves the
// page so the operator can finish manually.

function frameByLabelOrName(container, name) {
  if (!container || !name) return null;
  let items;
  try { items = container.allPageItems; } catch { return null; }
  const len = (items && typeof items.length === 'number') ? items.length : 0;
  for (let i = 0; i < len; i++) {
    const it = items[i];
    try { if (it.label && it.label === name) return it; } catch {}
  }
  for (let i = 0; i < len; i++) {
    const it = items[i];
    try { if (it.name && it.name === name) return it; } catch {}
  }
  return null;
}

function setFrameText(frame, value) {
  if (!frame || value == null) return false;
  try {
    if (frame.parentStory) {
      // Text frame — set its story contents (preserves applied styles).
      frame.parentStory.contents = String(value);
      return true;
    }
    if ('contents' in frame) {
      frame.contents = String(value);
      return true;
    }
  } catch (e) {
    console.warn('[wvnews-print] setFrameText failed:', e?.message || e);
  }
  return false;
}

// Place a remote URL into a graphic frame. Downloads the bytes to UXP
// temp first, then calls frame.place(tempPath) — UXP InDesign's
// PageItem.place() takes a file path string and works for rectangles
// as a "place into this frame" operation.
// Extensions we'll actually write to the UXP temp folder for a frame
// place. Anything outside this list is coerced to `.bin` so a backend
// bug serving a `photo.url = ".../foo.exe?token=..."` can't leave an
// executable file behind on the artist's disk. The list mirrors the
// formats InDesign's `frame.place()` accepts for image/PDF fills.
const PLACE_URL_EXT_ALLOWLIST = new Set([
  'jpg', 'jpeg', 'png', 'gif', 'tif', 'tiff', 'bmp',
  'svg', 'eps', 'ai', 'pdf', 'psd', 'webp', 'heic', 'heif',
]);

async function placeUrlIntoFrame(frame, url, namePrefix) {
  if (!frame || !url) return false;
  try {
    const buf = await fetchBinary(url);
    const ext = (() => {
      const m = String(url).match(/\.([a-zA-Z0-9]{2,5})(\?|$)/);
      const raw = m ? m[1].toLowerCase() : '';
      return PLACE_URL_EXT_ALLOWLIST.has(raw) ? raw : 'bin';
    })();
    const tempPath = await writeTemp(`${namePrefix}.${ext}`, buf);
    if (typeof frame.place === 'function') {
      frame.place(tempPath);
      return true;
    }
  } catch (e) {
    console.warn('[wvnews-print] placeUrlIntoFrame failed:', e?.message || e);
  }
  return false;
}

// A frame is a "story box" if its Script Label is `story-<N>` (the WV
// News convention, e.g. story-1, story-2 — seen in the production ET
// snippets) or the generic `storyFrame`. The label IS the frameKey.
const STORY_FRAME_RE = /^story-?\d+$/i;   // accepts story-1 OR story1
function isStoryFrameLabel(label) {
  return label === 'storyFrame' || STORY_FRAME_RE.test(label || '');
}
function storyFrameOrder(label) {
  const m = String(label || '').match(/(\d+)$/);
  return m ? parseInt(m[1], 10) : 0;
}

// Read a frame's story-box key (e.g. "story-2") from wherever the Script
// Label lives. Production ET .idms store it as an explicit Key="Label"
// custom label (read via extractLabel('Label')); generator-built frames
// set it via item.label; we also accept a story-N frame Name. Returns ''
// if the frame isn't a story box.
function storyFrameKeyOf(it) {
  const tryVals = [];
  try { tryVals.push(it.label); } catch {}
  try { tryVals.push(it.extractLabel('Label')); } catch {}
  try { tryVals.push(it.name); } catch {}
  for (const v of tryVals) {
    if (isStoryFrameLabel(v)) {
      // Normalize to canonical `story-N` (so "story1" and "story-1" match
      // an asset's frameKey of "story-1").
      const m = String(v).match(/(\d+)$/);
      return m ? 'story-' + parseInt(m[1], 10) : String(v);
    }
  }
  return '';
}

// Collect every story box on the page + spread as { frame, key, id },
// deduped, sorted by the key's trailing number (story-1 before story-2).
// Used to auto-distribute a page's assigned stories across its boxes.
function collectStoryFrames(containers) {
  const out = [];
  const seen = new Set();
  let scanned = 0;
  for (const c of containers) {
    if (!c) continue;
    let items;
    try { items = c.allPageItems; } catch { continue; }
    const len = (items && typeof items.length === 'number') ? items.length : 0;
    for (let i = 0; i < len; i++) {
      const it = items[i];
      scanned++;
      // ── DIAG: show what the plugin sees for each text frame ──
      try {
        let hasStory = false, lab = '', xlab = '', nm = '';
        try { hasStory = !!it.parentStory; } catch {}
        try { lab = it.label || ''; } catch {}
        try { xlab = it.extractLabel('Label') || ''; } catch {}
        try { nm = it.name || ''; } catch {}
        if (hasStory) console.log(`[wvnews-print] SBDIAG story=${hasStory} label=${JSON.stringify(lab)} xLabel=${JSON.stringify(xlab)} name=${JSON.stringify(nm)} -> key=${JSON.stringify(storyFrameKeyOf(it))}`);
      } catch {}
      try {
        if (!it.parentStory) continue;
        let itemId;
        try { itemId = it.id; } catch { continue; }
        if (seen.has(itemId)) continue;
        const key = storyFrameKeyOf(it);
        if (!key) continue;
        seen.add(itemId);
        out.push({ frame: it, key, id: itemId });
      } catch { /* skip non-text / legacy items */ }
    }
  }
  out.sort((a, b) => storyFrameOrder(a.key) - storyFrameOrder(b.key));
  console.log(`[wvnews-print] collectStoryFrames: scanned=${scanned} storyBoxes=${out.length} keys=[${out.map(b => b.key).join(',')}]`);
  return out;
}

// Editorial grid for PAGE_FORMAT, from the shared table. Broadsheet is a
// 1.6458 in column on a 0.125 in gutter (→ 6 cols = 10.5 in). Note the gutter
// is NOT the same for every format — the 5-column tab runs 0.1405 in and the
// booklet 0.1667 in — so read it off the format rather than assuming.
const ET_COL_W = columnWidthIn(PAGE_FORMAT, 1);
const ET_GUTTER = PAGE_FORMATS[PAGE_FORMAT].gutterIn;

// Set a body frame's column count to match its width on the ET grid:
// N = round((W + gutter) / (colWidth + gutter)). e.g. a 6.9583 in frame
// → 4 columns. Forces inches to measure, sets gutter to 0.125 in.
function applyAutoColumns(doc, frame) {
  if (!frame) return 1;
  const id = host();
  const vp = doc.viewPreferences;
  let oldH, oldV, forced = false;
  try {
    oldH = vp.horizontalMeasurementUnits; oldV = vp.verticalMeasurementUnits;
    vp.horizontalMeasurementUnits = id.MeasurementUnits.INCHES;
    vp.verticalMeasurementUnits = id.MeasurementUnits.INCHES;
    forced = true;
  } catch {}
  let n = 1;
  try {
    const gb = frame.geometricBounds;            // [y1, x1, y2, x2] in inches
    const w = gb[3] - gb[1];
    n = Math.max(1, Math.round((w + ET_GUTTER) / (ET_COL_W + ET_GUTTER)));
  } catch {}
  try {
    const tfp = frame.textFramePreferences;
    try { tfp.useFixedColumnWidth = false; } catch {}
    try { tfp.textColumnGutter = ET_GUTTER + 'in'; } catch {}
    tfp.textColumnCount = n;
  } catch {}
  if (forced) { try { vp.horizontalMeasurementUnits = oldH; vp.verticalMeasurementUnits = oldV; } catch {} }
  return n;
}

// Write a byline into its own frame, splitting on commas and applying
// BY1 Byline 1 to paragraph 0, BY2 Byline 2 to every paragraph after.
// "By Jamie Reed, Staff Reporter" → "By Jamie Reed" (BY1) / "Staff
// Reporter" (BY2). Falls back to BY1 across all paragraphs if BY2 isn't
// a valid style in the doc.
function setBylineParagraphs(doc, frame, bylineRaw, styleMap) {
  if (!frame || !frame.parentStory || !bylineRaw) return false;
  const regions = bylineRegions(bylineRaw);
  if (!regions.length || !setFrameText(frame, regions.map((r) => r.text).join('\r'))) return false;
  styleStoryParagraphs(doc, frame.parentStory, regions.map((r) => r.key), styleMap);
  return true;
}

// Fill a frame's text while preserving the box's OWN (designer-chosen)
// paragraph style — capture it first, then re-apply it to every flowed
// paragraph (setting contents can otherwise reset styling).
function setFieldText(doc, frame, value) {
  if (!frame || value == null || value === '') return false;
  let styleName = '';
  try { styleName = frame.parentStory.paragraphs.item(0).appliedParagraphStyle.name; } catch {}
  const ok = setFrameText(frame, value);
  if (ok && styleName) {
    try {
      const st = doc.paragraphStyles.itemByName(styleName);
      if (st && st.isValid) {
        const ps = frame.parentStory.paragraphs;
        for (let i = 0; i < ps.length; i++) ps.item(i).applyParagraphStyle(st, true);
      }
    } catch {}
  }
  return ok;
}

// The credit and cutline in one box: the credit first (IMR style), on the line
// right under the photo, then the cutline (IMU style).
function flowCaptionCredit(doc, frame, caption, credit, styleMap) {
  if (!frame || !frame.parentStory) return;
  const parts = [];
  if (credit)  parts.push({ text: storyFieldText('credit', credit),  key: 'credit' });
  if (caption) parts.push({ text: storyFieldText('caption', caption), key: 'caption' });
  if (!parts.length) return;
  try {
    frame.parentStory.contents = '';
    frame.parentStory.contents = parts.map(p => p.text).join('\r');
    styleStoryParagraphs(doc, frame.parentStory, parts.map(p => p.key), styleMap);
  } catch (e) { console.warn('[wvnews-print] caption+credit failed:', e?.message || e); }
}

// Apply a styleMap paragraph style to every paragraph of a frame's story.
function applyParaStyleByKey(doc, frame, styleKey, styleMap) {
  const name = styleMap && styleMap.paragraph && styleMap.paragraph[styleKey];
  if (!name || !frame || !frame.parentStory) return;
  try {
    const st = doc.paragraphStyles.itemByName(name);
    if (!st || !st.isValid) return;
    const paras = frame.parentStory.paragraphs;
    for (let i = 0; i < paras.length; i++) paras.item(i).applyParagraphStyle(st, true);
  } catch { /* best-effort */ }
}

// Build's automatic jump: when a body frame overflows, cut it as Capture does
// and return the text for the jump page, '' when nothing overflows. `warn`
// gets a line for the build summary when text is left where nobody can see it.
function captureOverflow(doc, frame, styleMap, slug, destFolio, warn = null) {
  let overflows = false;
  try { overflows = frame.overflows; } catch {}
  if (!overflows) return '';
  const line = `See ${jumpSlug(slug)}, ${destFolio}`;
  const say = (what) => { console.warn(`[wvnews-print] jump: ${what}`); if (warn) warn(what); };
  const cut = cutForJump(doc, frame, line, styleMap);
  if (!cut) {
    say(`JUMP NOT MADE — the story's frame is too short to show any of it above "${line}". Make the frame deeper, then rebuild.`);
    return '';
  }
  if (!cut.placed) say(`JUMP LINE MISSING — "${line}" could not be added. Add it by hand.`);
  if (!cut.fits) say(`JUMP TEXT HIDDEN — some of the story above "${line}" is in overset text, so it will not print. Make the story's frame deeper.`);
  return cut.overflowText;
}

// Fill a jumplanding page's `jumpstoryN` / `jumpheadlineN` slots from the
// queue of captured overflows.
//
// Each continuation is headed as the manual Drop Jump heads one: the slug
// the source page's "See DATA CENTER, A11" names (JC1 Continued Keyword),
// then "(Continued from Page A3)" (JC2 Continued). Two jumps from one page
// read alike without the slug. The header goes in `jumpheadlineN`, grown to
// fit both lines, or at the top of the well when the snippet has none.
//
// Then it checks that each continuation prints, and says so in the build
// summary when it does not (found on staging, 2026-12-18): a full-page ad's
// text wrap had pushed every line out of the wells, and stories longer than
// their wells ran into overset, while Build reported them "filled".
function fillJumpLanding(doc, page, spread, jumpQueue, styleMap, { diag = null, folio = '' } = {}) {
  const containers = [page, spread];
  const find = (name) => { for (const c of containers) { const f = frameByLabelOrName(c, name); if (f) return f; } return null; };
  const say = (line) => { console.log(`[wvnews-print] ${line}`); if (diag) diag.push(line); };
  const here = folio || 'the jump page';
  const sp = (styleMap && styleMap.paragraph) || {};
  const styleParas = (story, names) => {
    try {
      const paras = story.paragraphs;
      for (let i = 0; i < names.length && i < paras.length; i++) {
        if (!names[i]) continue;
        const st = doc.paragraphStyles.itemByName(names[i]);
        if (st && st.isValid) paras.item(i).applyParagraphStyle(st, true);
      }
    } catch { /* the words still print, unstyled */ }
  };
  const kwStyle = sp.jumpInKeyword || 'JC1 Continued Keyword';
  const ctStyle = sp.jumpIn || 'JC2 Continued';
  let filled = 0;
  for (let n = 1; jumpQueue.length && n <= 20; n++) {
    const bodyBox = find('jumpstory' + n) || find('jumpstory-' + n);
    if (!bodyBox) continue;
    const item = jumpQueue.shift();
    const slug = jumpSlug(item.slug);
    const from = item.sourceFolio || '?';
    const header = [slug, `(Continued from Page ${from})`];
    const headBox = find('jumpheadline' + n) || find('jumpheadline-' + n);
    try {
      applyAutoColumns(doc, bodyBox);
      if (headBox) {
        setFieldText(doc, bodyBox, item.text);
      } else {
        let own = '';
        try { own = bodyBox.parentStory.paragraphs.item(0).appliedParagraphStyle.name; } catch {}
        const bodyStyle = own || sp.body || 'BCJ Body Copy Justified';
        setFrameText(bodyBox, `${header.join('\r')}\r\r${item.text}`);
        styleParas(bodyBox.parentStory, [kwStyle, ctStyle, bodyStyle, ...String(item.text).split('\r').map(() => bodyStyle)]);
        keepHeaderWhole(bodyBox.parentStory);
      }
    } catch {}
    if (headBox) {
      try {
        setFrameText(headBox, header.join('\r'));
        styleParas(headBox.parentStory, [kwStyle, ctStyle]);
        keepHeaderWhole(headBox.parentStory);
        // One line deep in the snippet; the slug makes it two. Grown
        // downward, its text wrap moves the continuation down with it.
        const id = host();
        const tfp = headBox.textFramePreferences;
        tfp.autoSizingReferencePoint = id.AutoSizingReferenceEnum.TOP_LEFT_POINT;
        tfp.autoSizingType = id.AutoSizingTypeEnum.HEIGHT_ONLY;
      } catch {}
    }
    if (item.key) {
      setLabel(bodyBox, JUMP_IN, item.key);
      if (headBox) setLabel(headBox, JUMP_HEAD, item.key);
    }
    filled++;
    const { shown, total } = shownLength(bodyBox.parentStory, bodyBox);
    const what = `"${slug}" from ${from}`;
    if (total && shown === 0) {
      say(`JUMP HIDDEN — none of ${what} shows in jumpstory${n} on ${here}. Something covers the `
        + `well (an ad's text wrap?), so readers sent here by "See ${slug}, ${here}" find nothing.`);
    } else if (shown < total) {
      say(`JUMP OVERSET — ${(total - shown).toLocaleString()} of ${total.toLocaleString()} characters of ${what} `
        + `do not fit jumpstory${n} on ${here}. Make the well deeper, or cut the story.`);
    }
  }
  for (const item of jumpQueue) {
    say(`JUMP NOT PLACED — no jumpstory well left on ${here} for "${jumpSlug(item.slug)}" from `
      + `${item.sourceFolio || '?'} (${String(item.text || '').length.toLocaleString()} characters). `
      + `${item.sourceFolio || 'Its page'} still says "See ${jumpSlug(item.slug)}, ${here}".`);
  }
  console.log(`[wvnews-print] jumplanding: filled ${filled} continuation(s), ${jumpQueue.length} left over`);
  return filled;
}

// Story placement. Two layouts, chosen by what frames the snippet carries:
//
//  A) Separate-frame (news): a `headline` and/or `body` frame present.
//     headline / deck / kicker each go in their OWN styled frame; the
//     `body` frame (set to N columns in the snippet) receives the
//     byline + dateline + body as one styled stream (byline first line).
//     This lets the headline span full width while body runs in columns.
//     Multi-story pages number the frames headline-1/body-1, … keyed by
//     the asset's frameKey (story-2 → suffix "-2"); plain names also work.
//
//  B) One box per story: a `story-N` box present and no separate frames.
//     The story is built out inside it (layoutStoryBoxes): the box becomes
//     the body, with the photo, cutline, headline and deck as boxes on it.
//     Too small a box takes the whole story as one run of text instead.
//     Multiple stories auto-distribute across the boxes.
//
// Photo + cutline always live in their own frames either way.
async function placeStoryAsset(page, spread, asset, styleMap, opts = {}) {
  const containers = [page, spread];
  const doc = activeDocument();
  const slot = asset.frameKey ? ((String(asset.frameKey).match(/\d+$/) || [''])[0]) : '';

  // Field → label aliases. Boxes may be numbered per story slot, with or
  // without a hyphen (headline1 / headline-1). The ET opinion scheme uses
  // `story` for the body box and `columnsig` for the byline.
  const FIELD_ALIASES = {
    kicker:       ['kicker'],
    headline:     ['headline'],
    deck:         ['deck', 'subhead'],
    byline:       ['byline', 'columnsig'],
    body:         ['body', 'story'],
    pullquote:    ['pullquote'],
    photo:        ['photo', 'image'],
    caption:      ['caption'],
    credit:       ['credit'],
    imagecaption: ['imagecaption'],   // combined cutline + credit box
  };
  const findField = (field) => {
    for (const a of (FIELD_ALIASES[field] || [field])) {
      const names = slot ? [a + '-' + slot, a + slot, a] : [a];
      for (const nm of names) {
        for (const c of containers) {
          const f = frameByLabelOrName(c, nm);
          if (f) return f;
        }
      }
    }
    return null;
  };
  // Fill a field's box, keeping the box's own paragraph style. Returns the
  // box (if present) so callers can tell whether the box exists.
  const setField = (field, value) => {
    const f = findField(field);
    if (f) setFieldText(doc, f, storyFieldText(field, value));
    return f;
  };
  const placePhoto = async () => {
    if (!asset.photo) return;
    if (asset.photo.url) {
      const f = findField('photo');
      if (f && await placeUrlIntoFrame(f, asset.photo.url, `story-${asset.id}-photo`)) toning.stampPhoto(f, asset, asset.photo);
    }
    // The cutline and credit share a box: `imagecaptionN`, or `captionN` when
    // the snippet gives the credit no box of its own.
    const creditBox = findField('credit');
    const capBox = findField('imagecaption') || (creditBox ? null : findField('caption'));
    if (capBox && capBox.parentStory) {
      flowCaptionCredit(doc, capBox, asset.photo.caption, asset.photo.credit, styleMap);
    } else {
      setField('caption', asset.photo.caption);
      setField('credit',  asset.photo.credit);
    }
  };

  // Auto-jump: when the body overflows and the edition has a jump page, cut it
  // here and queue the rest for that page.
  const queueJump = (frame) => {
    if (!opts.jumpQueue || !opts.jumpFolio) return;
    const slug = String(asset.slug || asset.headline || '').split(/\s+/).slice(0, 2).join(' ');
    const overflow = captureOverflow(doc, frame, styleMap, slug, opts.jumpFolio,
      (line) => { if (opts.diag) opts.diag.push(line); });
    if (overflow) {
      const out = jumpOutOf(frame);
      opts.jumpQueue.push({ slug, text: overflow, sourceFolio: opts.folio || '', key: (out && out.key) || '' });
      console.log(`[wvnews-print] jump: ${asset.id} overflows -> "See ${slug}, ${opts.jumpFolio}" (${overflow.length} chars queued)`);
    }
  };

  // A) Separate-element model: this slot has its own headline box, so each
  // element goes in its own labeled box (headline, deck, byline/columnsig,
  // pullquote, body/story), keeping each box's chosen paragraph style. The
  // body box auto-fits its columns.
  const headlineBox = findField('headline');
  const bodyBox = findField('body');
  const deckBox = findField('deck');
  // Diagnostic v4 (2026-06-12): which frames did findField actually
  // resolve given asset.frameKey/slot? If you see headlineBox=null with a
  // slot derived from frameKey but the snippet has a `headline<slot>`
  // Script Label, the script-label lookup is missing the frame (likely
  // pasteboard / nested-group container issue).
  try {
    const dumpLabels = () => {
      const out = [];
      for (const c of containers) {
        if (!c) continue;
        let items; try { items = c.allPageItems; } catch { continue; }
        const n = items?.length || 0;
        for (let i = 0; i < n; i++) {
          try {
            const lab = items[i].label || '';
            if (lab) out.push(lab);
          } catch {}
        }
      }
      return out;
    };
    const lbls = dumpLabels();
    console.log(`[wvnews-print] DIAG-v4 placeStory id=${asset.id} frameKey=${asset.frameKey} slot=${slot || '(empty)'} -> headlineBox=${!!headlineBox} bodyBox=${!!bodyBox} deckBox=${!!deckBox} | container labels: [${lbls.join(',')}]`);
  } catch {}
  if (headlineBox) {
    setField('kicker',    asset.kicker);
    setField('headline',  asset.headline);
    // A headline longer than its frame loses its last words to overset, and
    // nothing on the page shows it (two on A3 on staging, 2026-12-18).
    if (asset.headline && headlineBox.parentStory) {
      const { shown, total } = shownLength(headlineBox.parentStory, headlineBox);
      if (shown < total) {
        const line = `HEADLINE CUT OFF — "${firstWords(asset.headline)}" shows ${shown} of ${total} characters `
          + `in its frame on ${opts.folio || 'this page'}. Shorten it, or make the headline frame bigger.`;
        console.warn(`[wvnews-print] ${line}`);
        if (opts.diag) opts.diag.push(line);
      }
    }
    setField('deck',      asset.deck);
    setField('pullquote', asset.pullquote);
    // Byline: split on commas → BY1 Byline 1 (first paragraph) + BY2
    // Byline 2 (remaining paragraphs). If no separate `byline` box,
    // fall through and the body path prepends the SPLIT byline to the
    // body, styling those leading paragraphs BY1/BY2 and the rest BCJ.
    const bylineBox = findField('byline');
    if (bylineBox && asset.byline) setBylineParagraphs(doc, bylineBox, asset.byline, styleMap);
    if (bodyBox && bodyBox.parentStory) {
      const ncol = applyAutoColumns(doc, bodyBox);
      // Build the flowed paragraphs: optionally [byline paras…] then body.
      const bodyParas = storyParagraphs(asset.bodyText || asset.body);
      let bylineParaCount = 0;
      let flowed = bodyParas;
      if (!bylineBox && asset.byline) {
        const bylineParas = splitBylineByCommas(asset.byline).split('\r').filter(Boolean);
        bylineParaCount = bylineParas.length;
        flowed = [...bylineParas, ...bodyParas];
      }
      console.log(`[wvnews-print] slot ${slot || '?'} body box -> ${ncol} cols (byline ${bylineBox ? 'own box' : `in body (${bylineParaCount} paras)`})`);
      setFieldText(doc, bodyBox, flowed.join('\r'));
      // Per-section paragraph styling on the body box:
      //   paragraphs [0..bylineParaCount-1] → BY1 then BY2…
      //   paragraphs [bylineParaCount..end] → BCJ Body Copy Justified
      // This is the explicit override over setFieldText's frame-style
      // preservation, because the snippet's `story-N` frame often
      // ships with [No paragraph style] and the WV News stylesheet
      // REQUIRES BCJ to win on body and BY1/BY2 on the byline lines.
      styleStoryParagraphs(doc, bodyBox.parentStory,
        flowed.map((_, n) => (n >= bylineParaCount ? 'body' : (n ? 'byline2' : 'byline'))), styleMap);
      queueJump(bodyBox);
    }
    await placePhoto();
    return;
  }

  // B) Combined box (story-N) model.
  const boxes = opts.storyBoxes || collectStoryFrames(containers);
  const used = opts.used || new Set();
  let box = null;
  if (asset.frameKey) box = boxes.find(b => b.key === asset.frameKey && !used.has(b.id)) || null;
  if (!box) box = boxes.find(b => !used.has(b.id)) || null;
  console.log(`[wvnews-print] placeStory ${asset.id} frameKey=${asset.frameKey} pathA(headline=${!!headlineBox},body=${!!bodyBox}) boxes=[${boxes.map(b => b.key).join(',')}] -> ${box ? 'box ' + box.key : 'NO TARGET'}`);
  if (box) {
    used.add(box.id);
    if (storyFitsBoxes(doc, box.frame)) {
      // The photo's own box on the page, if the snippet drew one: this
      // story's by number, or one with no number that nothing has filled.
      const photoBox = findField('photo');
      const numbered = !!photoBox && !!slot && boxLabelOf(photoBox).endsWith(slot);
      const ownPhoto = !!photoBox && (numbered || !holdsPlacedContent(photoBox));
      const n = slot || String(storyFrameOrder(box.key) || 1);
      try {
        const { created, warnings } = layoutStoryBoxes(doc, page, null, asset, styleMap, {
          bodyFrame: box.frame,
          labels: { kicker: `kicker-${n}`, headline: `headline-${n}`, deck: `deck-${n}`, photo: `photo-${n}`, caption: `imagecaption-${n}`, mugs: n },
          photo: !ownPhoto, kicker: true, dateline: true, leadIn: true,
          columns: (frame) => applyAutoColumns(doc, frame),
          where: opts.folio || 'this page',
        });
        // Marked as the snippet's box was, so changing the page's snippet
        // treats them alike: filled boxes stay, and are named as kept.
        let mark = '';
        try { mark = box.frame.extractLabel(SNIPPET_KEY); } catch { /* unmarked */ }
        for (const [key, frame] of Object.entries(created)) {
          if (key === 'body' || !mark) continue;
          try { frame.insertLabel(SNIPPET_KEY, mark); } catch { /* unmarked */ }
        }
        for (const line of warnings) { console.warn(`[wvnews-print] ${line}`); if (opts.diag) opts.diag.push(line); }
        queueJump(box.frame);
        if (ownPhoto && photosFor(asset).photo) await placePhoto();
        await placeStoryPhoto(ownPhoto ? null : created.photo, asset, created);
        return;
      } catch (e) {
        console.warn('[wvnews-print] story boxes failed; the story goes in as one box:', e?.message || e);
      }
    }
    // Auto-fit the box's columns to its width (headline/deck span them).
    const ncol = applyAutoColumns(doc, box.frame);
    console.log(`[wvnews-print] story box ${box.key} -> ${ncol} columns`);
    await flowCombinedStoryStream(box.frame, asset, styleMap, { includeHeadline: true });
    // A first word too wide for its column hides the whole story, and the page
    // just looks empty there.
    const { shown, total } = shownLength(box.frame.parentStory, box.frame);
    if (total && !shown) {
      const line = `STORY NOT SHOWING — "${firstWords(asset.headline)}" shows none of its ${total} characters `
        + `in ${box.key} on ${opts.folio || 'this page'}. Its headline is probably too big for the box: `
        + 'make the headline smaller, or the box wider.';
      console.warn(`[wvnews-print] ${line}`);
      if (opts.diag) opts.diag.push(line);
    }
    await placePhoto();
    return;
  }

  // C) Last resort: drop each field into any matching frame, styled.
  setField('kicker', asset.kicker, 'kicker');
  setField('headline', asset.headline, 'headline');
  setField('deck', asset.deck, 'deck');
  setField('byline', asset.byline, 'byline');
  setField('body', asset.body, 'body');
  await placePhoto();
}

// Order: place ad file into 'ad' frame.
async function placeOrderAsset(page, spread, asset) {
  if (!asset.fileUrl) return;
  for (const c of [page, spread]) {
    const f = frameByLabelOrName(c, 'ad');
    if (f) {
      // Tina 2026-11-09: the payload carries pieceKey when the build fetched
      // one piece; naming the temp file by piece keeps two pieces' artwork
      // from overwriting each other in the temp folder.
      if (await placeUrlIntoFrame(f, asset.fileUrl, adFrameLabel(asset))) stampArtVersion(f, asset.artVersion);
      return;
    }
  }
  console.warn('[wvnews-print] no frame labeled "ad" for order', asset.id);
}

// ── Ad wells from the page plan ──────────────────────────────────────
//
// This is the layout artist's page, made real. Every slot they placed on the
// web grid becomes ONE rectangle at exactly its geometry, labelled
// `order-<orderId>`, with the approved artwork placed into it.
//
// Why the frames are built here rather than authored in the template snippet:
// a snippet carries one generic frame labelled `ad`, so a page could hold
// exactly one ad and always at the same spot. The plan carries as many slots
// as were sold, each with its own column, width and depth.
//
// Label convention is `order-<orderId>` — NOT the `block:ad:<orderId>` the
// design note proposed. placedAdOrderIdsOnActivePage() already parses
// `order-<id>` to decide what Publish Page commits, so a new convention would
// silently orphan every built frame from the publish step.
//
// The live area's origin is the page's MARGIN box: the template is authored
// with its margins set to the live area, which is the same rectangle
// topOffsetIn is measured from on the platform side. Reading it off the
// template rather than hardcoding an inset means a publication whose
// furniture differs still lands correctly.

// Bounds in POINTS for one plan slot: [top, left, bottom, right], InDesign's
// geometricBounds order. Caller must already be in point units.
// Where the LIVE AREA starts on this InDesign page, in points from the page's
// top-left. Returns { top, left, how } — `how` names the rule that decided it,
// because when an ad lands in the wrong place this is the first thing to know.
//
// Margins used to be trusted outright, and that was the bug: a template whose
// margins are ZERO is indistinguishable, by margins alone, from one whose
// margins ARE the live area. Both report mTop = 0, so every ad on a full-sheet
// template sat one folio bar (0.3289") too high, and the slack showed up as a
// third of an inch of white above the grey colour bar at the foot.
//
// So measure the page instead. The sheet is a known object: 20.86" deep for a
// broadsheet, of which the top 0.3289" is folio bar. If the page is that deep,
// the live area starts below the bar. If the page is already the live area,
// it starts at the page edge. Only when the page is neither do we fall back
// to the template's margins, and say so.
function liveAreaOrigin(pageObj, format) {
  const b = pageObj.bounds;                       // [y1, x1, y2, x2], POINTS
  const f = (typeof PAGE_FORMATS !== 'undefined' && PAGE_FORMATS[format]) || null;
  const mp = pageObj.marginPreferences;
  const n = (v) => (typeof v === 'number' && isFinite(v) ? v : 0);
  const mTop = n(mp && mp.top), mLeft = n(mp && mp.left);
  const mBottom = n(mp && mp.bottom), mRight = n(mp && mp.right);

  const pageTop = b[0], pageLeft = b[1];
  const pageH = b[2] - b[0], pageW = b[3] - b[1];

  if (!f) return { top: pageTop + mTop, left: pageLeft + mLeft, how: 'margins (no grid for format)' };

  // Two candidate rectangles, best first.
  //
  // The MARGIN BOX comes first because a press template is normally drawn
  // with bleed or slug outside the trim and its margins set to the trim. A
  // real WV News broadsheet template is an 11 x 21.4in page with 0.25in
  // margins — so the margin box is 10.5 x 20.9in, which IS the trimmed sheet,
  // while the page box is half an inch bigger in both directions. Measuring
  // the page box there puts every ad a quarter inch high and a quarter inch
  // left.
  //
  // The PAGE BOX is the fallback, for a template with no margins set, where
  // the two boxes are the same rectangle anyway.
  const boxes = [
    { name: 'margin box', top: pageTop + mTop, left: pageLeft + mLeft,
      h: pageH - mTop - mBottom, w: pageW - mLeft - mRight },
    { name: 'page box', top: pageTop, left: pageLeft, h: pageH, w: pageW },
  ];

  const folioIn = f.folioBarIn || 0;

  // Vertical: does this box hold the live area, and is the furniture above it?
  let top = null, howTop = '';
  for (const box of boxes) {
    if (!(box.h > 0)) continue;
    const hIn = box.h / 72;
    const extraIn = hIn - f.pageDepthIn;
    if (Math.abs(extraIn) < 0.05) {
      top = box.top;
      howTop = `${box.name} (${hIn.toFixed(3)}in) IS the live area`;
      break;
    }
    if (folioIn > 0 && extraIn >= folioIn - 0.05) {
      top = box.top + folioIn * 72;
      howTop = `${box.name} is ${hIn.toFixed(3)}in, ${extraIn.toFixed(3)}in over the live area`
        + ` — live starts ${folioIn}in below its top edge`;
      break;
    }
    // A tab has no folio bar, and its template's margins can hold a little
    // more than the grid's live area: YBB2026 is a 10.438 x 11in page with a
    // 10.25in margin box, for a 10in grid. Ads are laid out from the bottom
    // up, so the live area sits on the BOTTOM margin and the spare depth stays
    // at the top, with the folio line and the editorial. Pinning the grid to
    // the top margin instead left that spare quarter inch as a white strip
    // under every ad (Michael 2026-12-17: YBB's ads sat too high). Only the
    // margin box: a template's page box takes in the trim outside its
    // margins, so it says nothing about where the live area ends.
    if (folioIn === 0 && box.name === 'margin box' && extraIn > 0) {
      top = box.top + extraIn * 72;
      howTop = `margin box is ${hIn.toFixed(3)}in, ${extraIn.toFixed(3)}in over the live area`
        + ' — live area sits on the bottom margin';
      break;
    }
  }
  if (top == null) {
    top = pageTop + mTop;
    howTop = `margins — neither the margin box (${(boxes[0].h / 72).toFixed(3)}in) nor the page`
      + ` (${(pageH / 72).toFixed(3)}in) can be reconciled with a ${f.pageDepthIn}in live area`;
  }

  // Horizontal: no side furniture is documented, so a box that is already the
  // live width starts at its own left edge; a wider one is centred on it.
  let left = null, howLeft = '';
  for (const box of boxes) {
    if (!(box.w > 0)) continue;
    const wIn = box.w / 72;
    if (Math.abs(wIn - f.pageWidthIn) < 0.05) {
      left = box.left;
      howLeft = `${box.name} (${wIn.toFixed(3)}in) IS the live width`;
      break;
    }
  }
  if (left == null) {
    const wIn = pageW / 72;
    if (wIn > f.pageWidthIn) {
      left = pageLeft + ((wIn - f.pageWidthIn) / 2) * 72;
      howLeft = `centred on a ${wIn.toFixed(3)}in page`;
    } else {
      left = pageLeft + mLeft;
      howLeft = 'margins';
    }
  }

  return { top, left, how: `${howTop}; ${howLeft}` };
}

function adSlotBounds(pageObj, format, slot, origin) {
  const o = origin || liveAreaOrigin(pageObj, format);

  // Width comes off the slot when the platform resolved it (it always does
  // for a placed ad); columnOffsetIn/columnWidthIn are the fallback so a slot
  // from an older plan still builds.
  const widthIn = Number.isFinite(Number(slot.widthIn))
    ? Number(slot.widthIn)
    : columnWidthIn(format, slot.columns);
  const offsetIn = columnOffsetIn(format, slot.startColumn);
  if (!Number.isFinite(widthIn) || !Number.isFinite(offsetIn)) {
    throw new Error(`slot for order ${slot.orderId || slot.id} has no resolvable width on the ${format} grid`);
  }
  const top = o.top + Number(slot.topOffsetIn || 0) * 72;
  const left = o.left + offsetIn * 72;
  return [top, left, top + Number(slot.depthIn) * 72, left + widthIn * 72];
}

// A grey holding box, for a slot whose ad has no approved artwork yet.
//
// The ad is on the page because it is SOLD — the artwork follows, sometimes
// by weeks. An empty unlabelled rectangle is indistinguishable from a mistake,
// so the box is filled grey and carries its AD NUMBER: the number the ad
// staff chase the art with, and the same thing the web grid shows.
//
// That is the ORDER NUMBER, which is the order's document id — the number the
// CRM shows as Order # (Alfred Construction is #1, Joe R. Pyle is #100), and
// the number the layout tool searches by. A designer reading the box can type
// it straight back into the Page Grid or look it up in the CRM.
//
// `adNum` — the 6-7 digit Newzware number that also travels on the order — is
// the fallback, for a house ad or anything without an order number. It is not
// what staff quote, so it is not what the box leads with.
//
// The caption is a separate text frame labelled `order-<id>-holding` so that
// re-running Build Pages, or a later pass that drops real artwork in, can find
// and delete it without disturbing the ad frame itself.
//
// Tina 2026-11-09: a piece's box says which piece it is ("8123 · Page 2 of 4").
// Four grey boxes all reading 8123 would leave the art chaser guessing which
// file each one is waiting for.
function drawHoldingBox(id, doc, pageObj, rect, slot) {
  const { id: orderId, pieceKey, frameLabel } = slotIdentity(slot);
  const shown = (orderId || (slot.adNum ? String(slot.adNum) : ''))
    + (pieceKey ? ` · ${slot.pieceLabel || pieceKey}` : '');
  try {
    rect.fillColor = doc.colors.item('Black');
    rect.fillTint = 12;
  } catch (e) { /* a swatch-less doc still gets the labelled frame */ }
  try {
    rect.strokeColor = doc.colors.item('Black');
    rect.strokeTint = 45;
    rect.strokeWeight = 0.5;
  } catch (e) {}

  const gb = rect.geometricBounds;
  try {
    const caption = pageObj.textFrames.add({ geometricBounds: gb });
    caption.label = `${frameLabel}-holding`;
    caption.contents = `${shown}\r${slot.label || slot.advertiser || ''}`.trim();
    try {
      caption.textFramePreferences.verticalJustification = id.VerticalJustification.CENTER_ALIGN;
      caption.textFramePreferences.insetSpacing = 4;
    } catch (e) {}
    try {
      caption.texts.item(0).justification = id.Justification.CENTER_ALIGN;
      caption.texts.item(0).pointSize = 10;
    } catch (e) {}
    // The caption must never intercept a click meant for the ad frame, and
    // must never push body copy around — it is annotation, not content.
    try { caption.textFramePreferences.ignoreWrap = true; } catch (e) {}
  } catch (e) {
    console.warn('[wvnews-print] holding caption failed for ad', shown, e?.message || e);
  }
}

// Split a plan slot's id ("order:7930", "filler:abc") into its parts.
//
// The kind matters twice over: it decides which asset endpoint carries the
// artwork, and a house ad must never be labelled `order-<id>` — Publish Page
// parses those to decide what to commit against real insertions, and a filler
// has none.
//
// Tina 2026-11-09: a piece of a multi-piece order comes as "order:8123#p2"
// (the platform's asset-key.js), with pieceKey on the slot as well. `id` is
// the ORDER id alone — it is what the asset endpoint, the CRM and Publish Page
// know — and `pieceKey` travels beside it; read whole, "8123#p2" went to
// /asset/order/8123%23p2 and came back 404, a grey box with no art. `key`
// ("8123#p2") is what tells two pieces of one order apart, and the frame label
// is built from it so their wells never collide. A slot with no piece gets
// the id and label it always had.
function slotIdentity(slot) {
  const raw = String(slot.orderId || slot.id || '');
  const m = String(slot.id || '').match(/^(order|filler):(.+)$/);
  const kind = m ? m[1] : (slot.kind || 'order');
  const whole = m ? m[2] : raw.replace(/^(order|filler):/, '');
  if (kind === 'filler') {
    return { kind, id: whole, pieceKey: null, key: whole, frameLabel: `filler-${whole}` };
  }
  const split = splitAdKey(whole);
  const id = split.id;
  const pieceKey = split.pieceKey || (slot.pieceKey ? String(slot.pieceKey) : null);
  const key = pieceKey ? `${id}#${pieceKey}` : id;
  return { kind, id, pieceKey, key, frameLabel: adFrameLabel({ id, pieceKey }) };
}

// Build every ad well the plan puts on this folio. Returns { placed, missed }.
//
// `content` per slot (advertiser, fileUrl) is fetched by the caller, because
// the plan is pure geometry — it deliberately knows nothing about artwork.
// It is keyed by slotIdentity().key — the order id, plus `#piece` for one
// piece of a multi-piece order (Tina 2026-11-09), whose pieces each have
// their own artwork.
async function placeAdSlotsForPage(doc, pageObj, planPage, contentByKey, diag) {
  const id = host();
  // Geometry facts go into `diag` as well as the console. Reading them should
  // not depend on getting UXP Developer Tool's per-row Debug window open —
  // the panel shows them after a build, where they cannot be missed.
  const say = (line) => { console.log(`[wvnews-print] ${line}`); if (diag) diag.push(line); };
  const slots = Array.isArray(planPage && planPage.slots) ? planPage.slots : [];

  const format = planPage.format;
  // Units FIRST, before anything reads pageObj.bounds.
  //
  // InDesign returns geometry in the document's current ruler units. This
  // document had them set to inches, so bounds came back as inches while
  // every calculation here assumes points — a 21.4in page measured as 0.297,
  // which matches no known sheet, so the rule fell through to margins and
  // returned 0.25 INCHES where the caller then used it as 0.25 POINTS. The
  // live area started 0.0035in down instead of 0.3289in, and every ad on the
  // page sat a folio bar high.
  let placed = 0, missed = 0;
  const vp = doc.viewPreferences;
  const sH = vp.horizontalMeasurementUnits, sV = vp.verticalMeasurementUnits;
  vp.horizontalMeasurementUnits = id.MeasurementUnits.POINTS;
  vp.verticalMeasurementUnits = id.MeasurementUnits.POINTS;
  try {
  if (!slots.length) {
    // Still report the page we measured. A silent return here is what made
    // "the ads are too high" indistinguishable from "this code never ran".
    const o = liveAreaOrigin(pageObj, format);
    const b0 = pageObj.bounds;
    say(`page ${((b0[3] - b0[1]) / 72).toFixed(3)}x${((b0[2] - b0[0]) / 72).toFixed(3)}in`
      + `, live area starts ${((o.top - b0[0]) / 72).toFixed(4)}in down — ${o.how}`);
    return { placed: 0, missed: 0 };
  }
  // Once per page, not per ad: the answer is a property of the page, and
  // logging it once gives a single line to read when an ad lands wrong.
  const origin = liveAreaOrigin(pageObj, format);
  // The measured page, every time — not only when the rule falls through.
  // Without the actual numbers, "the ads are still too high" cannot be told
  // apart from "the plugin was never reloaded".
  const pb = pageObj.bounds;
  say(`page ${((pb[3] - pb[1]) / 72).toFixed(3)}x${((pb[2] - pb[0]) / 72).toFixed(3)}in`
    + `, live area starts ${((origin.top - pb[0]) / 72).toFixed(4)}in down / `
    + `${((origin.left - pb[1]) / 72).toFixed(4)}in in — ${origin.how}`);
    for (const slot of slots) {
      const { key, frameLabel } = slotIdentity(slot);
      try {
        const bounds = adSlotBounds(pageObj, format, slot, origin);
        if (placed === 0) {
          // The first well on the page, in inches from the page's top edge.
          // Page size + live-area rule + this line together pin down exactly
          // where an ad went and why, with no guessing from a screenshot.
          say(`first ad: top ${((bounds[0] - pb[0]) / 72).toFixed(4)}in, `
            + `bottom ${((bounds[2] - pb[0]) / 72).toFixed(4)}in from page top`
            + ` (grid asked for topOffsetIn=${slot.topOffsetIn}, depthIn=${slot.depthIn});`
            // Page bottom minus ad bottom, both on the same ruler. The page
            // height minus the ad's raw bottom read 1in on YBB, where the
            // gap was 0.625in, whenever the ruler's zero wasn't the page top.
            + ` ${((pb[2] - bounds[2]) / 72).toFixed(4)}in to the page's bottom edge`);
        }
        const rect = pageObj.rectangles.add({ geometricBounds: bounds });
        try { rect.label = frameLabel; } catch (e) {}
        try { rect.strokeWeight = 0; } catch (e) {}
        // An ad is opaque paper: text must flow around it, not under it.
        try { applyTextWrap(rect, AD_WRAP_PT); } catch (e) {}

        const content = contentByKey[key] || null;
        if (content && content.fileUrl) {
          const buf = await fetchBinary(content.fileUrl);
          const ext = (String(content.fileUrl).split('?')[0].split('.').pop() || 'pdf').slice(0, 4);
          const tempPath = await writeTemp(`${frameLabel}.${ext}`, buf);
          // Fit content to frame, set BOTH ways round.
          //
          // The frame is the SOLD SIZE — that is the thing the advertiser
          // paid for and the thing the page was built around — so the
          // artwork is fitted to the frame, never the frame to the artwork.
          // FILL_PROPORTIONALLY would crop an ad that is a hair off its
          // nominal size, and FRAME_TO_CONTENT would resize the sold space.
          //
          // The fitting option is set BEFORE the place so it applies as the
          // graphic lands, and fit() is called after as well, because a frame
          // that already held content ignores fittingOnEmptyFrame. Failures
          // are logged rather than swallowed: silently un-fitted artwork is
          // exactly the bug that is hard to see on a 75-point thumbnail.
          try {
            rect.frameFittingOptions.fittingOnEmptyFrame = id.EmptyFrameFittingOptions.CONTENT_TO_FRAME;
          } catch (e) {
            console.warn('[wvnews-print] could not preset fitting for', frameLabel, e?.message || e);
          }
          rect.place(tempPath);
          stampArtVersion(rect, content.artVersion);
          try {
            rect.fit(id.FitOptions.CONTENT_TO_FRAME);
          } catch (e) {
            console.warn('[wvnews-print] fit content-to-frame failed for', frameLabel, e?.message || e);
          }
        } else {
          drawHoldingBox(id, doc, pageObj, rect, slot);
        }
        placed++;
      } catch (e) {
        missed++;
        console.warn('[wvnews-print] ad well failed for order', key, e?.message || e);
      }
    }
  } finally {
    vp.horizontalMeasurementUnits = sH;
    vp.verticalMeasurementUnits = sV;
  }
  return { placed, missed };
}

// ── Which artwork is in an ad frame ──────────────────────────────────
//
// Michael 2026-12-17: artwork can change mid-run (a new proof approved to
// start on a later date), and Refresh Artwork never swapped it in: a frame
// that already held a graphic was skipped as done. The System now sends the
// approved proof's version with the file (artVersion); every frame the plugin
// fills is stamped with it, so Refresh can tell old art from current art.
const ART_VERSION_LABEL = 'wvnews-art-version';

function stampArtVersion(frame, version) {
  if (!frame || version == null || version === '') return;
  try { frame.insertLabel(ART_VERSION_LABEL, String(version)); } catch (e) { /* the art is placed either way */ }
}

function artVersionOn(frame) {
  try { return String(frame.extractLabel(ART_VERSION_LABEL) || ''); } catch (e) { return ''; }
}

// ── Marketplace display-ad placement ─────────────────────────────────
// The marketplace flow drops a STANDALONE display ad (unlike placeOrderAsset,
// which fills a pre-labeled 'ad' frame in a template snippet). Create a new
// rectangle sized to the ad's real widthIn×heightIn, place the print-ready
// artwork, label it `order-<id>` so Publish Page can find it later, and return
// the coordinates for the placement record.
//
// Tina 2026-11-09: a feed item for one piece of a multi-piece order carries
// pieceKey and that piece's own size and file; its frame is `order-<id>#<piece>`
// so placing page 2 of a legal display beside page 1 does not reuse a label.
async function placeAdSized(asset) {
  if (!asset || !asset.fileUrl) throw new Error('This ad has no print-ready artwork to place.');
  const id = host();
  return await new Promise((resolve, reject) => {
    id.app.doScript(
      async () => {
        try {
          const pc = pageContext();
          const { doc, page } = pc;
          const wPt = (Number(asset.widthIn) || 5) * 72;
          const hPt = (Number(asset.heightIn) || 5) * 72;
          const buf = await fetchBinary(asset.fileUrl);
          const ext = (String(asset.fileUrl).split('?')[0].split('.').pop() || 'png').slice(0, 4);
          const frameLabel = adFrameLabel(asset);
          const tempPath = await writeTemp(`${frameLabel}.${ext}`, buf);
          const vp = doc.viewPreferences;
          const sH = vp.horizontalMeasurementUnits, sV = vp.verticalMeasurementUnits;
          vp.horizontalMeasurementUnits = id.MeasurementUnits.POINTS;
          vp.verticalMeasurementUnits = id.MeasurementUnits.POINTS;
          try {
            const b = page.bounds; // [y1, x1, y2, x2] in points
            const mp = page.marginPreferences;
            const mLeft = typeof mp.left === 'number' ? mp.left : 36;
            const top = b[0] + FOLIO_OFFSET_IN * 72; // below the folio
            const left = b[1] + mLeft;
            const rect = page.rectangles.add({ geometricBounds: [top, left, top + hPt, left + wPt] });
            try { rect.label = frameLabel; } catch (e) {}
            try { rect.strokeWeight = 0; } catch (e) {}
            try { applyTextWrap(rect, AD_WRAP_PT); } catch (e) {}
            rect.place(tempPath);
            stampArtVersion(rect, asset.artVersion);
            try { rect.fit(id.FitOptions.FILL_PROPORTIONALLY); } catch (e) {}
          } finally {
            vp.horizontalMeasurementUnits = sH;
            vp.verticalMeasurementUnits = sV;
          }
          resolve({ placed: 1, page: pc.folio, frameLabel });
        } catch (e) { reject(e); }
      },
      id.ScriptLanguage.UXPSCRIPT, undefined,
      id.UndoModes.ENTIRE_SCRIPT, 'Place display ad',
    );
  });
}

// Order ids of the ad frames (label `order-<id>`) on the active page + its
// spread — the set that Publish Page commits.
//
// Tina 2026-11-09: a piece's frame is `order-<id>#<piece>`, but an insertion
// belongs to the ORDER, so the piece is split off and each order is sent
// once however many of its pieces are on the page. A holding box's caption
// (`order-<id>-holding`) is skipped: it is annotation, not an ad, and read as
// an order it sent "<id>-holding" to the server, which failed as not found.
function placedAdOrderIdsOnActivePage() {
  const out = [];
  const seen = new Set();
  try {
    // In a spread, only this page's: the facing page is published on its own.
    for (const it of itemsOnPage(pageContext())) {
      try {
        const ad = parseAdFrameLabel(it.label);
        if (ad && ad.kind === 'order' && !ad.holding && !seen.has(ad.id)) { seen.add(ad.id); out.push(ad.id); }
      } catch (e) {}
    }
  } catch (e) {}
  return out;
}

// ── Refresh the ads already on this page ─────────────────────────────
//
// An ad's artwork is placed ONCE, while Build Pages runs. A proof approved
// afterwards changes nothing about the page already built: it still holds the
// grey holding box. Rebuilding the whole page would fix it and throw away
// every manual change the designer has made since, which is too high a price
// for one late approval.
//
// This re-places only the wells whose artwork has arrived, in the document
// that is open, and leaves everything else exactly as it is.
//
// It works off the frame LABELS the build wrote — `order-<id>` and
// `filler-<id>` — so it operates on the artist's real page rather than on a
// plan, and a frame they moved or resized keeps its new geometry. The frame
// is still the sold size as far as this is concerned; only its contents
// change.
//
// Tina 2026-11-09: a piece's well is `order-<id>#<piece>`. Its artwork is that
// piece's approved proof, so the refetch asks for the order id WITH ?piece=;
// the label read whole would ask for an order called "<id>#<piece>" and 404.
//
// Michael 2026-12-17: a well that already holds art is swapped too when newer
// artwork is approved for this run — the version stamped on the frame (or,
// for a frame placed before stamping, the one the System recorded) differs
// from the version that prints now. `swapped` lists the order wells that
// changed, for the caller to record, which clears the System's "On the page
// with older artwork" flag.
async function refreshPlacedAdsOnActivePage(editionId) {
  const id = host();
  const pc = pageContext();
  const { doc } = pc;
  if (!editionId) throw new Error('No edition selected.');
  // The page's own file and folio, for the placement records: in a spread,
  // not the spread's name, and not every ad on it under one folio (§6.3).
  const where = { folio: pc.folio, fileName: pc.fileName };

  // Every labelled ad well on this page, with its holding caption if it has
  // one. The caption is a separate frame the build labelled
  // `<frameLabel>-holding`, and it must go when real artwork lands or the
  // order number prints over the ad.
  const wells = [];
  const captions = {};
  for (const it of itemsOnPage(pc)) {
    try {
      const label = String(it.label || '');
      const ad = parseAdFrameLabel(label);
      if (!ad) continue;
      // Keyed by the well's label exactly as written, as `w.frameLabel` is.
      if (ad.holding) { captions[label.slice(0, -'-holding'.length)] = it; continue; }
      wells.push({ frame: it, kind: ad.kind, assetId: ad.id, pieceKey: ad.pieceKey, frameLabel: label });
    } catch (e) { /* skip an item we cannot read */ }
  }
  if (!wells.length) return { checked: 0, replaced: 0, unchanged: 0, failed: 0, details: [], swapped: [], ...where };

  let replaced = 0, unchanged = 0, failed = 0;
  const details = [];
  const swapped = [];
  for (const w of wells) {
    try {
      const content = await fetchAssetContent(editionId, w.kind, w.assetId, w.pieceKey);
      if (!content || !content.fileUrl) {
        unchanged++;
        details.push(`${w.frameLabel}: still no approved artwork`);
        continue;
      }
      // Already holding a graphic? Then it stays, unless newer artwork is
      // approved for this run. Re-placing current art would be slow and
      // would reset any crop the designer applied.
      let hasGraphic = false;
      try { hasGraphic = (w.frame.graphics && w.frame.graphics.length > 0); } catch (e) {}
      const now = content.artVersion != null && content.artVersion !== '' ? String(content.artVersion) : '';
      let was = '';
      if (hasGraphic) {
        was = artVersionOn(w.frame) || (content.placedVersion != null ? String(content.placedVersion) : '');
        if (!now || !was || was === now) {
          unchanged++;
          details.push(`${w.frameLabel}: artwork already placed${now && was === now ? ` (v${now}, current)` : ''}`);
          continue;
        }
      }

      const buf = await fetchBinary(content.fileUrl);
      const ext = (String(content.fileUrl).split('?')[0].split('.').pop() || 'pdf').slice(0, 4);
      // The version in the name: InDesign links the file at this path, and a
      // second swap into the same frame must not reuse the first one's file.
      const tempPath = await writeTemp(`${w.frameLabel}-refresh${now ? `-v${now}` : ''}.${ext}`, buf);
      try {
        w.frame.frameFittingOptions.fittingOnEmptyFrame = id.EmptyFrameFittingOptions.CONTENT_TO_FRAME;
      } catch (e) {}
      w.frame.place(tempPath);
      stampArtVersion(w.frame, now);
      try { w.frame.fit(id.FitOptions.CONTENT_TO_FRAME); } catch (e) {
        console.warn('[wvnews-print] refresh: fit failed for', w.frameLabel, e?.message || e);
      }
      // The grey holding fill and its caption are now wrong.
      try { w.frame.fillColor = doc.swatches.item('None'); } catch (e) {}
      try { w.frame.strokeWeight = 0; } catch (e) {}
      const cap = captions[w.frameLabel];
      if (cap) { try { cap.remove(); } catch (e) {} }
      replaced++;
      if (w.kind === 'order') swapped.push({ assetId: w.assetId, pieceKey: w.pieceKey || null, frameLabel: w.frameLabel });
      details.push(`${w.frameLabel}: ${was ? `newer artwork placed (v${was} → v${now})` : 'artwork placed'}`
        + `${content.advertiser ? ` — ${content.advertiser}` : ''}`);
    } catch (e) {
      failed++;
      details.push(`${w.frameLabel}: FAILED — ${e?.message || e}`);
      console.warn('[wvnews-print] refresh failed for', w.frameLabel, e?.message || e);
    }
  }
  return { checked: wells.length, replaced, unchanged, failed, details, swapped, ...where };
}

// Page count of the active document (for Full-Color page gating).
function activeDocPageCount() {
  try { return activeDocument().pages.length; } catch (e) { return 0; }
}

// Classified: text-only into 'classified-body'.
async function placeClassifiedAsset(page, spread, asset) {
  for (const c of [page, spread]) {
    const f = frameByLabelOrName(c, 'classified-body');
    if (f) {
      setFrameText(f, `${asset.category}\n${asset.text}`);
      return;
    }
  }
  console.warn('[wvnews-print] no frame labeled "classified-body" for', asset.id);
}

// Classifieds section: all of a page's classifieds grouped by category,
// flowed into the page's `classified-body` frame with one TEXT header per
// category (e.g. "Vehicles", "Real Estate — For Sale"). Category graphics
// (the WHEELS-style art) are a later pass — text headers for now. Header
// paragraphs get a paragraph style if the template defines one
// (styleMap.paragraph.classifiedHeader, else "Classified Category");
// otherwise they render as plain header lines.
// Returns the ids of the listings it put on the page ([] when there is no
// `classified-body` frame), so the build can record them as printed.
async function placeClassifiedSection(page, spread, items, styleMap, doc) {
  let frame = null;
  for (const c of [page, spread]) frame = frame || frameByLabelOrName(c, 'classified-body');
  if (!frame) { console.warn('[wvnews-print] no frame labeled "classified-body" for classifieds'); return []; }
  const placedIds = [];

  // Group by category, in the category list's order (see classified-categories.js).
  const byCat = new Map();
  for (const it of items) {
    const cat = String(it.category || 'Classifieds').trim() || 'Classifieds';
    if (!byCat.has(cat)) byCat.set(cat, []);
    byCat.get(cat).push(it);
  }
  const cats = orderCategories(byCat);

  // One paragraph per line; track which paragraph indices are headers, and
  // which carry paid add-ons.
  const lines = [];
  const headerIdx = [];
  const adPara = [];          // { idx, headline, look }
  for (const cat of cats) {
    headerIdx.push(lines.length);
    lines.push(cat);
    for (const it of byCat.get(cat)) {
      const t = String(it.text || '').trim();
      if (!t) continue;
      const look = classifiedPresentation(it);
      if (look.headlineBold || look.frameWeightPt) {
        adPara.push({ idx: lines.length, headline: String(it.headline || '').trim(), look });
      }
      lines.push(t);
      if (it.id) placedIds.push(String(it.id));
    }
  }
  if (!lines.length) return [];
  setFrameText(frame, lines.join('\n'));

  // Best-effort header styling (no-op if the style isn't in the template).
  try {
    const headerStyleName =
      (styleMap && styleMap.paragraph && (styleMap.paragraph.classifiedHeader || styleMap.paragraph.classifiedCategory))
      || 'Classified Category';
    const style = doc && doc.paragraphStyles.itemByName(headerStyleName);
    if (style && style.isValid) {
      const paras = frame.parentStory.paragraphs;
      for (const i of headerIdx) {
        if (i < paras.length) paras.item(i).applyParagraphStyle(style, true);
      }
    }
  } catch (e) {
    console.warn('[wvnews-print] classified header styling skipped:', e?.message || e);
  }

  // Widows and orphans, after the header style (keepWithNextLines).
  try {
    const story = frame.parentStory;
    keepLinesTogether(story.texts.item(0));
    for (const i of headerIdx) if (i < story.paragraphs.length) keepWithNextLines(story.paragraphs.item(i));
  } catch (e) { console.warn('[wvnews-print] classified keep options skipped:', e?.message || e); }

  // Paid add-ons (applyClassifiedAddOns).
  applyClassifiedAddOns(doc, frame.parentStory, adPara);
  return placedIds;
}

// ── Paid add-ons ───────────────────────────────────────────────────
//
// Bold and featured are sold on every classified and printed nothing: the
// flags were priced and stored but never reached the page, so a customer
// paid $3 for a headline that came out identical to its neighbour's.
//
// A classified prints as one paragraph in a flowing column, so "a 3pt
// frame" is a PARAGRAPH BORDER rather than a drawn rectangle — a rectangle
// would have to be positioned against text that reflows every time the
// column does. The bold and the size apply to the HEADLINE's characters,
// not the whole line, because that is what was sold.
//
// `adPara`: [{ idx, headline, look }], each a listing's paragraph index in
// `story`, its headline and classifiedPresentation() of it. Build Pages and
// Place Classifieds both use this, so listings placed from the Marketplace
// tab print what was paid for too: a whole edition opened as one document
// gets its liners that way (DESIGN-spread-documents.md §10.1).
function applyClassifiedAddOns(doc, story, adPara) {
  if (!adPara || !adPara.length) return;
  try {
    const paras = story.paragraphs;
    for (const { idx, headline, look } of adPara) {
      if (idx >= paras.length) continue;
      const para = paras.item(idx);

      // The headline's characters, when the line starts with it. Otherwise
      // the whole paragraph — better to bold a little too much than to
      // charge for bold and print none.
      let range = para;
      try {
        const contents = String(para.contents || '');
        if (headline && contents.indexOf(headline) === 0) {
          range = para.characters.itemByRange(0, headline.length - 1);
        }
      } catch (e) { /* fall back to the paragraph */ }

      if (look.headlineBold) {
        // fontStyle is the reliable lever here: applying a character style
        // would need one to exist in every publication's template. Bold
        // first, then whatever heavier weight the family actually has.
        try { range.fontStyle = 'Bold'; } catch (e) {
          try { range.fontStyle = 'Semibold'; } catch (e2) {
            console.warn('[wvnews-print] classified bold unavailable in this font');
          }
        }
      }
      if (look.headlineScale > 1) {
        try {
          const base = Number(range.pointSize) || Number(para.pointSize) || 0;
          if (base > 0) range.pointSize = Number((base * look.headlineScale).toFixed(2));
        } catch (e) { /* size is a nicety; the frame is the signal */ }
      }
      // The rest of the line — the body — goes semibold on an upgraded ad.
      // This is what buys the bold add-on its visibility without touching
      // the ads that did not pay for it: an ordinary classified keeps
      // exactly the setting it has always had.
      if (look.bodyEmphasis && range !== para) {
        try {
          const total = para.characters.length;
          if (headline && total > headline.length) {
            const body = para.characters.itemByRange(headline.length, total - 1);
            try { body.fontStyle = 'Semibold'; } catch (e) {
              // Many newsprint faces ship Regular/Bold and nothing between.
              // Leaving the body alone is better than jumping it to Bold,
              // which would flatten the headline's own emphasis.
              console.warn('[wvnews-print] no Semibold in this font — classified body left as set');
            }
          }
        } catch (e) { /* body emphasis is secondary to the headline */ }
      }
      if (look.frameWeightPt) {
        const refused = setFeaturedBorder(para, doc, look.frameWeightPt);
        if (refused.length) console.warn('[wvnews-print] featured border: InDesign refused', refused.join(', '));
      }
    }
    console.log(`[wvnews-print] classifieds: styled ${adPara.length} paid add-on(s)`);
  } catch (e) {
    console.warn('[wvnews-print] classified add-on styling skipped:', e?.message || e);
  }
}

// The frame a featured classified paid for, as a paragraph border.
//
// The weight is set on each of the four sides. This used to assign
// `paragraphBorderWeight`, which InDesign does not have: UXP took it as a
// plain JS property and drew the border at InDesign's 1pt default, so an ad
// sold with a 3pt frame printed a 1pt one (found 2026-12-17 by running the
// old lines as UXP on a scratch document). ExtendScript throws on the same
// line instead, which would skip everything after it.
//
// Each setting goes on by itself, so one InDesign refuses cannot cost the
// rest. → the names of any it refused.
//
// The insets and spacing carry their unit. InDesign reads a bare number in
// the document's ruler units, and the YBB and EXT templates are in inches:
// 3 and 6 came out as 3in insets and 6in above and below each featured ad
// (found 2026-12-18 on a copy of a YBB page). Line weights are always points.
function setFeaturedBorder(para, doc, weightPt) {
  const refused = [];
  const set = (name, value) => {
    try { para[name] = typeof value === 'function' ? value() : value; } catch { refused.push(name); }
  };
  set('paragraphBorderOn', true);
  set('paragraphBorderTopLineWeight', weightPt);
  set('paragraphBorderBottomLineWeight', weightPt);
  set('paragraphBorderLeftLineWeight', weightPt);
  set('paragraphBorderRightLineWeight', weightPt);
  set('paragraphBorderColor', () => doc.colors.item('Black'));
  // Without insets the border sits on the type; without space the borders
  // of two adjacent featured ads collide into one box.
  set('paragraphBorderTopOffset', '3pt');
  set('paragraphBorderBottomOffset', '3pt');
  set('paragraphBorderLeftOffset', '3pt');
  set('paragraphBorderRightOffset', '3pt');
  set('spaceBefore', '6pt');
  set('spaceAfter', '6pt');
  return refused;
}

// Obituary: text-only into 'obituary-body' (falls back to 'classified-body').
async function placeObituaryAsset(page, spread, asset) {
  const body = [asset.name, asset.city, asset.text, asset.funeral].filter(Boolean).join('\n');
  for (const c of [page, spread]) {
    const f = frameByLabelOrName(c, 'obituary-body') || frameByLabelOrName(c, 'classified-body');
    if (f) { setFrameText(f, body); return; }
  }
  console.warn('[wvnews-print] no frame labeled "obituary-body" for', asset.id);
}

// Map emphasis flags to an InDesign font-style name. Returns null when the
// run is plain so we leave the base paragraph style's typeface untouched.
function fontStyleName(bold, italic) {
  if (bold && italic) return 'Bold Italic';
  if (bold) return 'Bold';
  if (italic) return 'Italic';
  return null;
}

// Apply the platform's structured rich-text model (blocks of styled runs)
// to a text frame, PRESERVING the frame's existing paragraph style as the
// base and layering bold/italic/underline + L/C/R alignment on top. This
// is how website formatting survives into InDesign — see lib/legal-richtext
// on the platform for the source shape:
//   blocks: [ { align: 'left'|'center'|'right'|'justify',
//               runs: [ { text, bold, italic, underline }, ... ] }, ... ]
function applyRichTextToFrame(id, frame, blocks, baseFormat = null) {
  const story = frame && frame.parentStory;
  if (!story || !Array.isArray(blocks) || !blocks.length) return false;

  // Build the full string once, recording each styled run's character range
  // and keeping paragraph boundaries. In InDesign DOM contents, '\r' starts
  // a new paragraph; '\n' is a forced line break WITHIN a paragraph (what a
  // <br> in the source should become). Both count as one character, so
  // offsets into `full` line up with story character indices after we set
  // contents.
  let full = '';
  const runRanges = [];
  for (let bi = 0; bi < blocks.length; bi++) {
    const runs = (blocks[bi].runs && blocks[bi].runs.length) ? blocks[bi].runs : [{ text: '' }];
    for (const r of runs) {
      const t = String(r.text == null ? '' : r.text).replace(/\r/g, '');
      const start = full.length;
      full += t;
      if (t && (r.bold || r.italic || r.underline)) {
        runRanges.push({ start, end: full.length - 1, bold: !!r.bold, italic: !!r.italic, underline: !!r.underline });
      }
    }
    if (bi < blocks.length - 1) full += '\r';
  }

  // Without a baseFormat we deliberately do NOT set appliedParagraphStyle —
  // the target frame's base style stays intact; we only override alignment +
  // inline emphasis. With a baseFormat (manual content block) we stamp the
  // block's font/size/leading on the whole story FIRST, so the per-run
  // bold/italic below combines with that family (e.g. Helvetica Neue Bold).
  story.contents = full;

  if (baseFormat) {
    const t = story.texts.item(0);
    if (baseFormat.font)      { try { t.appliedFont = baseFormat.font; } catch (e) { console.warn('[wvnews-print] font not found:', baseFormat.font); } }
    if (baseFormat.pointSize) { try { t.pointSize = baseFormat.pointSize; } catch (e) {} }
    if (baseFormat.leading)   { try { t.leading = baseFormat.leading; } catch (e) {} }
    // No indents on placed content.
    try { t.leftIndent = 0; } catch (e) {}
    try { t.rightIndent = 0; } catch (e) {}
    try { t.firstLineIndent = 0; } catch (e) {}
    keepLinesTogether(t);
  }

  const JUST = {
    left:    id.Justification.LEFT_ALIGN,
    center:  id.Justification.CENTER_ALIGN,
    right:   id.Justification.RIGHT_ALIGN,
    justify: id.Justification.LEFT_JUSTIFIED,
  };
  const paras = story.paragraphs;
  if (baseFormat && baseFormat.justification != null) {
    // Default every paragraph to the block justification, but CARRY OVER
    // center alignment from the source (centered is the only alignment we
    // preserve; left/right/justify all fall back to the block default).
    for (let i = 0; i < paras.length; i++) {
      const centered = blocks[i] && blocks[i].align === 'center';
      const j = centered ? id.Justification.CENTER_ALIGN : baseFormat.justification;
      try { paras.item(i).justification = j; } catch (e) {}
    }
  } else {
    for (let bi = 0; bi < blocks.length && bi < paras.length; bi++) {
      const j = JUST[blocks[bi].align];
      if (j != null) { try { paras.item(bi).justification = j; } catch (e) { /* keep base */ } }
    }
  }

  // Headers, photos and names stay with what they head (see KEEP_LINES).
  for (let bi = 0; bi < blocks.length && bi < paras.length; bi++) {
    if (blocks[bi].keepNext) keepWithNextLines(paras.item(bi));
  }

  // Inline character formatting. Each range is wrapped so one missing font
  // style (e.g. a face with no 'Bold Italic') never aborts the rest.
  for (const r of runRanges) {
    let chars;
    try { chars = story.characters.itemByRange(r.start, r.end); } catch (e) { continue; }
    const fs = fontStyleName(r.bold, r.italic);
    if (fs) { try { chars.fontStyle = fs; } catch (e) { /* font lacks this style */ } }
    if (r.underline) { try { chars.underline = true; } catch (e) {} }
  }
  return true;
}

// Legal notice into 'legal-body' (falls back to 'classified-body'). Prefers
// the website's formatting via asset.richText; falls back to plain text for
// older platform builds that don't send it.
async function placeLegalAsset(page, spread, asset) {
  const id = host();
  for (const c of [page, spread]) {
    const f = frameByLabelOrName(c, 'legal-body') || frameByLabelOrName(c, 'classified-body');
    if (!f) continue;
    if (Array.isArray(asset.richText) && asset.richText.length) {
      // Title is intentionally not placed — body text only.
      const blocks = asset.richText.slice();
      if (applyRichTextToFrame(id, f, blocks)) return;
    }
    setFrameText(f, String(asset.text || ''));
    return;
  }
  console.warn('[wvnews-print] no frame labeled "legal-body" for', asset.id);
}

async function placeAssetsForPage(edition, page, doc, styleMap, jumpCtx = {}, planPage = null) {
  const list = Array.isArray(page.assets) ? page.assets : [];
  if (!list.length) return { placed: 0, missed: 0 };
  const pageObj = doc.pages.item(0);
  const spread = (() => { try { return pageObj.parent; } catch { return null; } })();
  // Collect the page's story boxes once and track which are filled, so
  // multiple assigned stories auto-distribute across them in order.
  const storyBoxes = collectStoryFrames([pageObj, spread]);
  const usedBoxes = new Set();
  // Auto-slot counter for story-kind assets without an explicit
  // frameKey. We hand each successive story a `story-N` key so the
  // plugin's slot-suffixed label lookup (headline-N, body-N, photo)
  // routes it to the matching frames in Path A. Without this, slot
  // is empty and findField only matches unsuffixed labels — pages
  // with numbered labels (the WV News convention) fall through to
  // Path B and lose headline-in-its-own-box.
  let autoStoryIdx = 0;
  let placed = 0, missed = 0;

  // Ads the PLAN positions. These are built as real wells at the artist's
  // geometry, so they bypass the per-asset loop below entirely — that path
  // only knows how to fill a single generic `ad` frame in a snippet.
  //
  // An order still in the loop is one the plan did not position: it is in
  // plan.unplaced (assigned to the folio but never dropped on the grid), or
  // the stacker refused it and it is in plan.errors. Those keep the old
  // behaviour rather than silently vanishing from the page.
  //
  // Tina 2026-11-09: "planned" is per PIECE of a multi-piece order (key
  // "8123#p2"), not per order. By order id alone, one positioned piece hid
  // every other piece of that order on the folio from the loop, and two
  // pieces' artwork landed in one adContent entry.
  const plannedSlots = (planPage && Array.isArray(planPage.slots) ? planPage.slots : [])
    .map(sl => slotIdentity(sl));
  const plannedOrderKeys = new Set(plannedSlots.filter(x => x.kind === 'order').map(x => x.key));
  const plannedFillerIds = new Set(plannedSlots.filter(x => x.kind === 'filler').map(x => x.id));
  // Classifieds are placed together as a grouped section (one header per
  // category) after the loop, not one-frame-each — so collect them here.
  const classifiedItems = [];
  // Artwork for the planned ads, fetched before the wells are built. The
  // plan is pure geometry and carries no file, so this is the join between
  // "where it goes" and "what goes in it".
  const adContent = {};
  for (const { kind, id, pieceKey, key } of plannedSlots) {
    try { adContent[key] = await fetchAssetContent(edition.id, kind, id, pieceKey); }
    catch (e) {
      // A missing payload is not fatal — the well is still built, as a
      // holding box. The space is spoken for either way.
      console.warn(`[wvnews-print] artwork fetch failed for ${kind}`, key, e?.message || e);
      adContent[key] = null;
    }
  }
  const diag = (jumpCtx && jumpCtx.diag) || null;
  const say = (line) => { console.log(`[wvnews-print] ${line}`); if (diag) diag.push(line); };

  // Called unconditionally: with no slots it reports the page it measured and
  // returns. Guarding the call is what left a page silent, which made "the ads
  // are too high" indistinguishable from "this code never ran".
  if (planPage) {
    const adStats = await placeAdSlotsForPage(doc, pageObj, planPage, adContent, diag);
    placed += adStats.placed;
    missed += adStats.missed;
    if (adStats.placed) console.log(`[wvnews-print] built ${adStats.placed} ad well(s) from the plan on ${page.folio}`);
  } else {
    say('NO PAGE PLAN for this folio — the platform returned no plan entry, so every '
      + 'ad here falls back to the template frame and ignores the grid geometry.');
  }
  if (planPage && !plannedSlots.length) {
    // No slots means the artist never POSITIONED these ads on the web grid.
    // They are assigned to the folio, so they still get placed — but by the
    // old path, into the template snippet's single generic `ad` frame, at
    // whatever position the template puts it. None of the grid geometry
    // applies to them, which is why an ad can sit in the wrong place no
    // matter what the live-area rule computes. Say so plainly: it is a
    // layout problem, not a plugin one, and the fix is to drag the ads onto
    // the grid.
    const orderAssets = list.filter(a => a.kind === 'order' || a.kind === 'filler').length;
    if (orderAssets) {
      say(`NO AD WELLS BUILT — the plan has 0 positioned ads for this page, so `
        + `${orderAssets} ad(s) fall back to the template's generic 'ad' frame and ignore the `
        + `grid geometry. Position them on the Page Grid to place them by their real size.`);
    } else {
      say('no ads on this page');
    }
  }

  for (const a of list) {
    // Already built from the plan, at the geometry the artist chose.
    if (a.kind === 'order' && plannedOrderKeys.has(adKey(a))) continue;
    if (a.kind === 'filler') continue;   // fillers exist only as plan slots
    try {
      // A piece's own size and artwork (?piece=); null for everything else.
      const content = await fetchAssetContent(edition.id, a.kind, a.id, a.pieceKey || null);
      if (!content) { missed++; console.warn(`[wvnews-print] asset content missing for ${a.kind}/${adKey(a)}`); continue; }
      // Carry the asset's frameKey (explicit box target) OR auto-assign
      // the next story-N slot in label order so frame-suffix lookups fire.
      if (a.frameKey != null) {
        content.frameKey = a.frameKey;
      } else if (a.kind === 'story') {
        content.frameKey = `story-${++autoStoryIdx}`;
      }
      if (a.kind === 'story')       await placeStoryAsset(pageObj, spread, content, styleMap, { storyBoxes, used: usedBoxes, jumpQueue: jumpCtx.jumpQueue, jumpFolio: jumpCtx.jumpFolio, folio: page.folio, diag: jumpCtx.diag || null });
      else if (a.kind === 'order')  await placeOrderAsset(pageObj, spread, content);
      else if (a.kind === 'classified') { classifiedItems.push(content); }
      else if (a.kind === 'obituary') await placeObituaryAsset(pageObj, spread, content);
      else if (a.kind === 'legal') await placeLegalAsset(pageObj, spread, content);
      else { console.warn(`[wvnews-print] kind not yet wired: ${a.kind}`); missed++; continue; }
      placed++;
    } catch (e) {
      missed++;
      console.warn(`[wvnews-print] asset placement failed for ${a.kind}/${adKey(a)}:`, e?.message || e);
    }
  }
  // Classifieds: grouped into the `classified-body` frame with one text
  // header per category (graphics come later — text headers for now).
  // classifiedIds — the listings that went on the page — let the caller
  // record them as printed for this run (Michael 2026-12-17).
  let classifiedIds = [];
  if (classifiedItems.length) {
    try { classifiedIds = (await placeClassifiedSection(pageObj, spread, classifiedItems, styleMap, doc)) || []; }
    catch (e) { console.warn('[wvnews-print] classified section failed:', e?.message || e); }
  }
  return { placed, missed, classifiedIds };
}

// Which pages a build run makes, in what order, and where their jumps land.
// `only` (folios) builds just those pages; the rest of the edition is still
// read, to find its jump page. Rebuilt on its own, a page that jumps used to
// lose its jump: with no jump page in the run, its stories were cut off with
// no "See …" line and no word of it (staging, 2026-12-18). Order: every
// non-jump page first, in document order, then the jump page(s), so the
// captured overflows are queued before they are poured in.
function planBuildRun(allPages, isJumpPage, only = null) {
  const pages = Array.isArray(only) && only.length ? allPages.filter((p) => only.includes(p.folio)) : allPages;
  const jumpPg = allPages.find(isJumpPage);
  const order = [];
  for (let i = 0; i < pages.length; i++) if (!isJumpPage(pages[i])) order.push(i);
  for (let i = 0; i < pages.length; i++) if (isJumpPage(pages[i])) order.push(i);
  return {
    pages, order,
    partial: pages.length < allPages.length,
    jumpFolio: jumpPg ? jumpPg.folio : '',
    jumpInRun: !!jumpPg && pages.includes(jumpPg),
  };
}

// Build-summary lines for a page whose jump this run builds only one end of.
//  - A page that jumps, built without its jump page: its stories end in
//    "See SLUG, A11" as in a full build, and A11 keeps what it had. Takes
//    that page's continuations off the queue; nothing in this run pours them.
//  - The jump page, built without the pages that jump to it: it gets none of
//    their continuations. Said rather than refused: a broken jump page can
//    still be rebuilt, and its earlier versions keep what it had.
function jumpRunNotes(run, folio, isJump, queue) {
  const lines = [];
  if (!run.jumpFolio) return lines;
  if (!isJump && !run.jumpInRun) {
    for (const item of queue.splice(0)) {
      lines.push(`JUMP NOT UPDATED — the rest of "${jumpSlug(item.slug)}" `
        + `(${String(item.text || '').length.toLocaleString()} characters) belongs on ${run.jumpFolio}, which was not rebuilt. `
        + 'Rebuild All Pages, or use Capture and Drop Jump to replace it there.');
    }
  }
  if (isJump && run.partial) {
    lines.push(`JUMP PAGE REBUILT ON ITS OWN — ${folio} gets continuations only from pages rebuilt with it, `
      + `so ${queue.length ? 'only theirs are' : 'none are'} on it now. Rebuild All Pages to pour them all in; `
      + 'the ones it had are in its earlier versions on the website.');
  }
  return lines;
}

// Build every page in an edition and check each one in to the website
// (Firebase Storage) as a new version — no local TCMS folder. onProgress
// ({ folio, index, total, phase }) fires as each page moves through
// checkout→create→place→save(check-in). Returns
// { results:[{folio, placed, saved, version?, error?}], built, failed }.
// `only` (folios) builds just those pages, as the panel's one-page Rebuild
// does. The rest of the edition is still read, to find its jump page.
async function buildEditionPages(edition, snippetsById, onProgress, { only = null } = {}) {
  const id = host();
  console.log('[wvnews-print] ===== BUILD DIAG v3 — story-box diagnostics ACTIVE =====');
  if (!edition || !Array.isArray(edition.pages)) {
    throw new Error('Edition has no pages to build.');
  }
  // Built pages are saved back to the website (Firebase Storage) via the
  // per-page check-out → check-in flow — NOT to a local TCMS volume.
  const templateEntry = await resolveTemplateEntry(edition);
  // Effective style map for this pub — maps story field keys to the
  // InDesign paragraph styles applied when a story flows into a single
  // `storyFrame` box. Best-effort: build still runs (unstyled) if absent.
  let styleMap = null;
  try { styleMap = await fetchStyleMap(edition.siteId); }
  catch (e) { console.warn('[wvnews-print] style map fetch failed:', e?.message || e); }

  // The derived page plan — where every ad sits, in inches, as the layout
  // artist left it. Fetched once for the whole edition rather than per page.
  //
  // Best-effort on purpose: if the platform cannot produce a plan (no
  // pageFormat on the publication, for instance) the build still runs and
  // ads fall back to the old single `ad` frame path. A page with no ads
  // should not be blocked by an ad-geometry failure.
  let planByFolio = {};
  try {
    const planRes = await getEditionPlan(edition.id);
    for (const pp of (planRes && planRes.plan && planRes.plan.pages) || []) {
      if (pp && pp.folio) planByFolio[pp.folio] = pp;
    }
    const slotCount = Object.values(planByFolio).reduce((a, pp) => a + ((pp.slots || []).length), 0);
    console.log(`[wvnews-print] build: page plan loaded — ${slotCount} ad slot(s) across ${Object.keys(planByFolio).length} page(s)`);
  } catch (e) {
    console.warn('[wvnews-print] page plan fetch failed, ads fall back to the template frame:', e?.message || e);
  }
  console.log('[wvnews-print] build: target=website (check-in)',
    'template=', (templateEntry && templateEntry.nativePath) || '(blank docs)',
    'styleMap=', styleMap ? (styleMap.id || 'loaded') : '(none)');

  // Auto-jump wiring: the jump-landing page is the one whose snippet carries
  // `jumpstory-N` wells (jumpSlots on the record). Source stories that
  // overflow push their tails into a shared queue with a "See SLUG, <jumpFolio>"
  // turnline; the jump page is built LAST so the queue is full when
  // fillJumpLanding pours the continuations in. See planBuildRun.
  const isJumpPage = (pg) => {
    const sn = pg.snippetId && snippetsById ? snippetsById[pg.snippetId] : null;
    return !!(sn && Number(sn.jumpSlots) > 0);
  };
  const run = planBuildRun(edition.pages, isJumpPage, only);
  const { pages, order, jumpFolio } = run;
  const results = [];
  const notify = (folio, index, phase) => {
    try { onProgress && onProgress({ folio, index, total: pages.length, phase }); } catch {}
  };
  const jumpQueue = [];
  if (jumpFolio) console.log(`[wvnews-print] auto-jump: continuations land on page ${jumpFolio}${run.jumpInRun ? '' : ' (not rebuilt in this run)'}`);

  for (const i of order) {
    const pg = pages[i];
    const pgIsJump = isJumpPage(pg);
    // Geometry notes for THIS page, surfaced in the panel's build summary.
    // The panel is the only place a layout artist reliably looks; UXP
    // Developer Tool's per-row Debug window is easy to miss and easy to
    // confuse with its unrelated "Debug Script" button.
    const diag = [];
    let doc = null;
    try {
      // Acquire the page lock on the website before building, so the
      // check-in upload is accepted. We build fresh from the template +
      // snippet, so we ignore whatever version checkout returns — we only
      // need the lock. Throws 423 here if someone else holds the page.
      notify(pg.folio, i, 'checkout');
      await checkoutPage({ editionId: edition.id, folio: pg.folio, host: 'Build Pages' });

      notify(pg.folio, i, 'create');
      // Open the template (.indt opens as a new untitled doc) or, if no
      // template is uploaded for this pub, create a blank document.
      doc = await openBuildDoc(templateEntry);

      // Resolve the assigned snippet up-front so we can use its
      // pageRole to drive the master choice (e.g. Opinion lands on
      // A3 but wants A-Master regardless of position).
      const snip = pg.snippetId && snippetsById ? snippetsById[pg.snippetId] : null;
      if (pg.snippetId && !snip) {
        throw new Error(`assigned snippet ${pg.snippetId} not in library`);
      }

      // Apply the right master to page 1. Snippet pageRole wins if set;
      // otherwise fall back to position (A1/B1/C1 = opener, else inside).
      const masterApplied = applyMasterByFolio(doc, pg.folio, snip, diag);

      // Place the assigned snippet, if any.
      let placed = false;
      if (pg.snippetId) {
        notify(pg.folio, i, 'download');
        const buf = await downloadSnippetBinary(snip);
        const tempPath = await writeTemp(`${pg.snippetId}.idms`, buf);
        notify(pg.folio, i, 'place');
        placed = await placeSnippetIntoActiveDoc(doc, tempPath, snip);
        if (!placed) {
          diag.push(`SNIPPET FAILED TO LAND — "${snip && snip.name ? snip.name : pg.snippetId}" `
            + `downloaded but nothing appeared on the page.`);
          console.warn('[wvnews-print] build: snippet did not land for', pg.folio);
        }
      } else {
        // NOT the same as a snippet that failed. A new edition's pages are
        // created with snippetId: null and the wizard fills them in one page
        // at a time, so an unassigned folio is the ordinary state of a page
        // nobody has set up yet — and the page builds with masters only, no
        // editorial wells. Reported by name so it is not read as a fault in
        // the plugin.
        diag.push('NO SNIPPET ASSIGNED to this folio — page built from masters only, '
          + 'so it has no editorial frames. Assign one in the edition editor.');
      }
      // On failure applyMasterByFolio has already pushed the specific reason,
      // including what the template actually contains.
      if (masterApplied) diag.push(`master: ${masterApplied}`);

      // Place any content assets (stories/ads/classifieds) the editor
      // assigned to this folio. Each asset's payload is fetched on
      // demand and flowed into frames that match its canonical labels.
      let assetStats = { placed: 0, missed: 0 };
      if (Array.isArray(pg.assets) && pg.assets.length) {
        notify(pg.folio, i, 'assets');
        // Don't queue jumps off the jump page itself; only source pages
        // capture overflow (and only when a jump landing exists).
        const jumpCtx = (jumpFolio && !pgIsJump) ? { jumpQueue, jumpFolio, diag } : { diag };
        assetStats = await placeAssetsForPage(edition, pg, doc, styleMap, jumpCtx, planByFolio[pg.folio] || null);
        if (assetStats.placed) console.log(`[wvnews-print] placed ${assetStats.placed} asset(s) on ${pg.folio}, ${assetStats.missed} missed`);
      }

      // A jump whose two ends this run does not build together.
      diag.push(...jumpRunNotes(run, pg.folio, pgIsJump, jumpQueue));

      // Jump landing: pour any captured story tails into the page's
      // jumpstory-N / jumpheadline-N wells. Built last, so the queue holds
      // every overflow from the source pages.
      if (pgIsJump && jumpQueue.length) {
        const pageObj2 = doc.pages.item(0);
        const spread2 = (() => { try { return pageObj2.parent; } catch { return null; } })();
        fillJumpLanding(doc, pageObj2, spread2, jumpQueue, styleMap, { diag, folio: pg.folio });
      }

      stampFolio(doc, pg.folio, edition, diag);

      // Save the built page to a temp file, read its bytes, and check it
      // in to the website (Firebase Storage) as a new version. keepLock
      // false releases the lock we took above.
      notify(pg.folio, i, 'save');
      const fileName = cloudPageTempName(edition.id, pg.folio);
      const tFolder = await tempFolder();
      let entry;
      try {
        entry = await tFolder.createFile(fileName, { overwrite: true });
        await doc.save(entry);
      } catch {
        await doc.save(`${tFolder.nativePath}/${fileName}`);
        entry = await tFolder.getEntry(fileName);
      }
      const bytes = await entry.read({ format: require('uxp').storage.formats.binary });
      const checkin = await checkinPage({
        editionId: edition.id, folio: pg.folio, bytes,
        note: 'Built by plugin', keepLock: false,
      });
      const version = checkin?.page?.currentVersion ?? checkin?.currentVersion ?? null;
      const path = `website v${version ?? '?'}`;

      // Abort any place gun that page.place() may have left loaded.
      // doc.close() will throw "User canceled this action." if the
      // place gun still carries items at close time.
      try {
        const w = id.app.activeWindow;
        if (w && w.placeGun && w.placeGun.loaded) w.placeGun.abortPlaceGun();
      } catch {}
      try { if (id.app.placeGun && id.app.placeGun.loaded) id.app.placeGun.abortPlaceGun(); } catch {}

      // Its picture for PageHound, sent while the next page builds.
      const preview = version ? await capture.previewOf(doc) : null;
      if (preview) {
        sendPreview({ editionId: edition.id, folio: pg.folio, version, ...preview })
          .catch((e) => console.warn(`[wvnews-print] ${pg.folio}: preview not sent:`, e.message));
      }

      // Close the doc. The first form throws "User canceled this
      // action." on some UXP InDesign builds when the place gun has
      // residual state, so we try several close forms before giving
      // up. The file is already on disk either way.
      let closeOk = false;
      const closeAttempts = [
        () => doc.close(id.SaveOptions.NO),
        () => doc.close(),
        () => { if (id.SaveOptions && id.SaveOptions.no !== undefined) return doc.close(id.SaveOptions.no); throw new Error('no SaveOptions.no'); },
        // Last resort: close every doc that isn't the one we plan to
        // touch next. Heavy-handed but avoids the lock-file pileup.
        () => { try { id.app.documents.everyItem(); } catch {} doc.close(id.SaveOptions.NO); },
      ];
      for (const fn of closeAttempts) {
        try { fn(); closeOk = true; break; }
        catch (e) { /* try next form */ }
      }
      if (!closeOk) {
        console.warn('[wvnews-print] build: all close forms threw; doc + .idlk lock may linger for', pg.folio);
      }
      doc = null;
      results.push({ folio: pg.folio, placed, saved: true, version, path, closed: closeOk, assets: assetStats, diag });
      console.log('[wvnews-print] build: checked in', pg.folio, '->', path, closeOk ? '' : '(close failed)');
    } catch (e) {
      const msg = e?.message || String(e);
      console.error('[wvnews-print] build: failed for', pg.folio, msg);
      // Try not to leave a half-built doc open.
      if (doc) { try { doc.close(id.SaveOptions.NO); } catch {} }
      results.push({ folio: pg.folio, placed: false, saved: false, error: msg, diag });
    }
  }

  const built = results.filter(r => r.saved).length;
  const failed = results.length - built;
  return { results, built, failed };
}

// ── Cloud check-out / check-in ─────────────────────────────────────
//
// A cloud-stored page binary arrives as an ArrayBuffer from the API.
// We write it to a stable per-page filename in the UXP temp folder
// (so a subsequent Cmd-S saves back to the same file we can read),
// then open it in InDesign. The returned object holds everything the
// caller needs to drive heartbeats + check-in.
//
// The temp filename is keyed by `<editionId>_<folio>.indd` so two
// pages checked out from the same edition don't collide, and a
// re-check-out (e.g. after an InDesign crash) lands on the same path
// rather than leaving an orphan.

function cloudPageTempName(editionId, folio) {
  const safeEdition = String(editionId).replace(/[^a-zA-Z0-9_-]/g, '_');
  const safeFolio = String(folio).replace(/[^a-zA-Z0-9_-]/g, '_');
  return `wv_${safeEdition}_${safeFolio}.indd`;
}

// Drop whatever the place cursor is carrying.
//
// A loaded place gun is sticky: it survives the call that created it, carries
// into the next placement, and makes doc.close() throw "User canceled this
// action." The build already does this before closing a page; placement needs
// it too, so one stray gun cannot poison the rest of a run.
function abortPlaceGun() {
  const id = host();
  try {
    const w = id.app.activeWindow;
    if (w && w.placeGun && w.placeGun.loaded) w.placeGun.abortPlaceGun();
  } catch { /* no window, or no gun */ }
  try {
    if (id.app.placeGun && id.app.placeGun.loaded) id.app.placeGun.abortPlaceGun();
  } catch { /* older builds expose it only on the window */ }
}

// Is the FRONT document the one for this folio?
//
// autoPaginatePage places into activeDocument(), whatever that happens to be.
// Nothing checked it was the page the operator clicked, so the failure modes
// were: no document open at all, which throws a bare "Open a document first",
// and — worse, because it is silent — another folio in front, which quietly
// paginates A5's stories onto B1.
//
// Returns { ok, expected, actual } so the caller can say which page to open
// rather than reporting Adobe's wording.
function activeDocIsPage(editionId, folio) {
  const expected = cloudPageTempName(editionId, folio);
  let actual = null;
  try {
    const id = host();
    const doc = id.app.documents.length ? id.app.activeDocument : null;
    if (doc) actual = String(doc.name || '');
  } catch { /* no document open */ }
  const ok = !!actual && (actual === expected || actual.indexOf(expected) !== -1);
  return { ok, expected, actual };
}

// Close any document already open at a page's temp path.
//
// MUST RUN BEFORE A BUILD. The build saves to wv_<edition>_<folio>.indd, and
// InDesign refuses with "Cannot save to the file ... because it is already
// open" if the operator still has that page open from an earlier check-out.
// The build then fails the page outright:
//
//   B1 failed — Cannot save to the file "wv_EXT_101726_B1.indd",
//   because it is already open.
//
// Closing afterwards, which is what the first attempt at this did, is too
// late — the save has already failed. (Mike 2026-10-15.)
//
// Matched BY PATH rather than by what the panel thinks it has checked out:
// a document left open by a crash, a reload or a previous session is exactly
// the one that blocks the save, and the panel has no record of it.
//
// SaveOptions.NO is deliberate. The build is about to replace this page from
// the grid, so unsaved changes in the open copy are already superseded —
// keeping them would put the pre-rebuild layout back.
function closeOpenPageDoc(editionId, folio) {
  const id = host();
  const name = cloudPageTempName(editionId, folio);
  let found = 0;
  let closed = 0;
  try {
    // Backwards: closing removes an item and shifts the ones after it.
    for (let i = id.app.documents.length - 1; i >= 0; i--) {
      let d;
      try { d = id.app.documents.item(i); } catch { continue; }
      try {
        const n = String(d.name || '');
        const full = String(d.fullName || '');
        if (n !== name && full.indexOf(name) === -1) continue;
        found++;
        try { d.close(id.SaveOptions.NO); closed++; }
        catch { /* reported to the caller via found > closed */ }
      } catch { /* unreadable document — skip it */ }
    }
  } catch { /* no documents open */ }
  return { found, closed };
}

// Download → write to temp → open. `arrayBuffer` is the .indd bytes,
// `editionId`/`folio` name the temp file. Returns the opened doc
// reference plus the temp path so heartbeats / check-in know where to
// read the bytes back from.
async function openDownloadedPage({ editionId, folio, arrayBuffer }) {
  const tempPath = await writeTemp(
    cloudPageTempName(editionId, folio),
    arrayBuffer
  );
  // Get the file entry back as a token InDesign.app.open() will accept.
  const folder = await tempFolder();
  const entry = await folder.getEntry(cloudPageTempName(editionId, folio));
  const id = host();
  let doc;
  try { doc = await id.app.open(entry); }
  catch (e1) {
    // Some UXP/InDesign versions only accept a string path here.
    try { doc = await id.app.open(tempPath); }
    catch (e2) {
      throw new Error(`Could not open ${folio}.indd: ${e2.message || e1.message}`);
    }
  }
  // `bytes` is how long the file is as we just wrote it. The panel keeps it
  // so a page that is opened, looked at and closed can be told from one that
  // was actually saved over — the first should not produce a new version.
  return {
    doc, tempPath, fileName: cloudPageTempName(editionId, folio),
    bytes: (arrayBuffer && (arrayBuffer.byteLength ?? arrayBuffer.length)) ?? null,
  };
}

// Open a page or spread file the panel wrote earlier, as it is on disk: what
// the designer last saved. Throws an Error with code 'gone' when the file is
// no longer in the plugin's folder.
async function reopenPageFile(fileName) {
  const folder = await tempFolder();
  let entry;
  try { entry = await folder.getEntry(fileName); }
  catch (e) { throw Object.assign(new Error(`${fileName} is not in the plugin's folder`), { code: 'gone' }); }
  const id = host();
  try { return await id.app.open(entry); }
  catch (e1) {
    try { return await id.app.open(entry.nativePath); }
    catch (e2) { throw new Error(`Could not open ${fileName}: ${e2.message || e1.message}`); }
  }
}

// Create a new blank InDesign document and save it to the same temp
// path scheme `openDownloadedPage` uses. Same return shape, so the
// caller can treat both paths identically.
//
// Used when checking out a page whose record has currentVersion=0 —
// the publication has no .indt template yet, so there's no v1 binary
// to download. Designer gets a fresh blank doc; first check-in writes
// v1 to cloud storage. From that point on every check-out downloads
// the saved v1 like a normal page.
async function createBlankPage({ editionId, folio }) {
  const id = host();
  const fileName = cloudPageTempName(editionId, folio);
  const doc = id.app.documents.add();
  const folder = await tempFolder();
  let tempPath;
  try {
    const entry = await folder.createFile(fileName, { overwrite: true });
    await doc.save(entry);
    tempPath = entry.nativePath;
  } catch (e1) {
    // Some UXP builds want a native string path on initial save.
    try {
      tempPath = `${folder.nativePath}/${fileName}`;
      await doc.save(tempPath);
    } catch (e2) {
      try { doc.close(id.SaveOptions.NO); } catch { /* best effort */ }
      throw new Error(`Could not save blank ${folio}: ${e2.message || e1.message}`);
    }
  }
  // No downloaded bytes for a blank page — anything saved over it is new
  // work by definition, so leave this null and let the sweep upload it.
  return { doc, tempPath, fileName, bytes: null };
}

// Find the open document for one checked-out page, by its FILE NAME. Check-in
// and the close sweep use it so they never act on whatever happens to be in
// front.
//
// This used to have a second test:
//
//   if (d.filePath && String(d.filePath).indexOf(<the temp FOLDER>) !== -1) return d;
//
// which matches ANY document in the plugin's temp folder — and every page the
// panel checks out lives in that folder. With A1 open, it reported A6 as "still
// open", so the close sweep never checked A6 in, and Check In on a closed A6
// saved, read and then CLOSED A1's window. (Mike 2026-10-15: "A6 did not
// check in.")
//
// The name is the identity: wv_<edition>_<folio>.indd, unique per page, and the
// same test activeDocIsPage and closeOpenPageDoc already rely on. fullName is
// kept as an exact-path check for builds where it stringifies to a path.
function findOpenDocByTempPath(tempPath) {
  if (!tempPath) return null;
  const want = String(tempPath).split(/[\\/]/).pop();
  const id = host();
  try {
    for (let i = 0; i < id.app.documents.length; i++) {
      const d = id.app.documents.item(i);
      try {
        if (String(d.name || '') === want) return d;
        if (d.fullName && String(d.fullName) === String(tempPath)) return d;
      } catch { /* keep looking */ }
    }
  } catch { /* no docs */ }
  return null;
}

// Make a checked-out page the front document.
//
// Auto-paginate places into the front document, so paginating A5 with A6 in
// front would either refuse or — before #28 — quietly put A5's stories on A6.
// Returns true only when the page is verifiably in front afterwards: some
// InDesign builds refuse the activeDocument assignment, and then the page's
// layout window is brought forward instead.
function bringPageToFront(editionId, folio) {
  const id = host();
  const name = cloudPageTempName(editionId, folio);
  let doc = null;
  try {
    for (let i = 0; i < id.app.documents.length; i++) {
      const d = id.app.documents.item(i);
      try { if (String(d.name || '') === name) { doc = d; break; } } catch { /* skip */ }
    }
  } catch { return false; }
  if (!doc) return false;
  if (activeDocIsPage(editionId, folio).ok) return true;
  try { id.app.activeDocument = doc; } catch { /* read-only on some builds */ }
  if (activeDocIsPage(editionId, folio).ok) return true;
  try {
    const w = layoutWindowOf(doc);
    if (w && typeof w.bringToFront === 'function') w.bringToFront();
  } catch { /* fall through to the check */ }
  return activeDocIsPage(editionId, folio).ok;
}

// InDesign's interface brightness, 0 (Dark) to 1 (Light), or null when this
// build does not expose it. The panel's theme fallback reads it (ui/theme.js).
function uiBrightness() {
  try {
    const b = host().app.generalPreferences.uiBrightnessPreference;
    return typeof b === 'number' ? b : null;
  } catch { return null; }
}

// Names of every open document — for the panel to show which pages are open.
function openDocumentNames() {
  const out = [];
  try {
    const id = host();
    for (let i = 0; i < id.app.documents.length; i++) {
      try { out.push(String(id.app.documents.item(i).name || '')); } catch { /* skip */ }
    }
  } catch { /* none open */ }
  return out;
}

// Save the active document in place (back to the temp path it was opened
// from) and read the bytes back. Returns the ArrayBuffer the caller
// uploads via api.checkinPage.
//
// Caller can pass a specific doc reference; otherwise we use the
// activeDocument. We DO NOT close the doc here — the caller decides
// (e.g. close on check-in, keep open on "save without checking in").
async function saveAndReadPageBytes({ doc, fileName }) {
  const target = doc || activeDocument();
  try { await target.save(); }
  catch (e) {
    // Some InDesign builds require an explicit destination on the
    // first save-back even for an already-on-disk doc.
    try {
      const folder = await tempFolder();
      const entry = await folder.getEntry(fileName);
      await target.save(entry);
    } catch (e2) {
      throw new Error(`Save failed: ${e2.message || e.message}`);
    }
  }
  const folder = await tempFolder();
  const entry = await folder.getEntry(fileName);
  return await entry.read({ format: require('uxp').storage.formats.binary });
}

// Read a checked-out page's bytes straight off disk, without a document.
//
// Check-in used to require the document to still be OPEN. Close it and save
// it first — which is what a person does when they have finished with a page
// — and check-in refused, uploaded nothing, and the work sat in the temp
// file while the website kept the old version. (Mike 2026-10-15: "I closed
// it and saved it. Checked it in." A1 stayed at v4.)
//
// Reading the folio's own temp path is unambiguous: it is that page's file
// and no other. That is what made the old activeDocument() fallback unsafe
// and this safe — the fallback guessed from whatever was in front, this
// names the file.
//
// Throws if there is nothing there, so the caller can tell the difference
// between "saved and closed" and "never opened".
async function readPageBytes(fileName) {
  const folder = await tempFolder();
  const entry = await folder.getEntry(fileName);   // throws when absent
  return await entry.read({ format: require('uxp').storage.formats.binary });
}

// Close without saving, and wait until it is gone: with more than one
// document open, InDesign closes it a moment after close() returns, and a
// spread opened again in that moment would find its old window still there.
async function closePageDoc(doc) {
  if (!doc) return;
  const id = host();
  try { doc.close(id.SaveOptions.NO); } catch { return; /* already closed */ }
  for (let i = 0; i < 400; i++) {
    try { if (!doc.isValid) return; } catch { return; }
    await new Promise((res) => setTimeout(res, 25));
  }
}

// Join a run of page files into one document and split it back
// (spread-files.js; DESIGN-spread-documents.md §3 and §10). The run document
// and the page files are named like every checked-out page, so
// findOpenDocByTempPath and bringPageToFront find the run's window.
const { assembleSpread, splitSpread } = spreadFiles({
  host, tempFolder, cloudPageTempName, previewOf: (doc) => capture.previewOf(doc),
});

module.exports = {
  placeTemplate, flowIntoSelectedFrame, placePhotoInSelection, placeMarketplaceBlock,
  updateSectionHeaders,
  flowFullStoryIntoLabelledFrames, threadAndJump,
  captureSourceForJump, completeJumpToFrame, putJumpBack, sentenceCut,
  placeStoryIntoSelectedFrame,
  placeAndBindStoryBlock,
  autoPaginatePage,
  STORY_BLOCK_IDS,
  verifyPlacedAssets,
  buildEditionPages,
  activeDocument, activePageLabel, activeDocFolio, activePageFileName, pageContext, pageContextOf,
  itemsOnPage, placeMarketplaceBlockAt,
  placeAdSized, placedAdOrderIdsOnActivePage, activeDocPageCount,
  refreshPlacedAdsOnActivePage, slotIdentity,
  openDownloadedPage, reopenPageFile, createBlankPage, findOpenDocByTempPath, saveAndReadPageBytes, readPageBytes, closePageDoc,
  assembleSpread, splitSpread,
  previewOf: capture.previewOf, previewOfBytes: capture.previewOfBytes,
  copyOf: capture.copyOf, changedSince: capture.changedSince,
  listPhotos: toning.listPhotos, placeToned: toning.placeToned, chooseToningFolder: toning.chooseToningFolder,
  exportForToning: toning.exportForToning, importToned: toning.importToned, placeTonedFrom: toning.placeTonedFrom,
  closeOpenPageDoc, abortPlaceGun, activeDocIsPage, bringPageToFront, openDocumentNames,
  changeSnippetOnPage, openPageFor,
  uiBrightness, frameToJumpFrom,
  liveAreaOrigin, adSlotBounds, placeAdSlotsForPage,
  placeClassifiedSection, setFeaturedBorder,
  buildClassifiedBlocks, buildLegalBlocks, buildObitBlocks, applyRichTextToFrame,
  layoutStoryBoxes, bindPlaceholderInFrame, settleStoryBlock,
  anchorInlines, frameColumnWidthPt, runLinerChain, dropEmptyDrawn, linerBoxBounds, captureOverflow, previousBreak, fillJumpLanding, jumpSlug, placeStoryAsset, planBuildRun, jumpRunNotes, placeSnippetIntoActiveDoc, stampFolio, splitSnippetPieces, holdsPlacedContent, markSnippetPieces, SNIPPET_KEY, // for their tests
};
