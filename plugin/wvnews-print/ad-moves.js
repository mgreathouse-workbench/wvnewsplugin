// Update Ads: put the ads on an open page where the page grid has them now,
// and touch nothing else.
//
// Betsy Brigner, 2026-12-31: she moved an ad on the grid after Jackson's pages
// were built and clicked Rebuild. The ad moved, and the editorial she had
// placed by hand was gone, because Rebuild makes the page over. Refresh
// Artwork never moves a frame, so nothing did what she needed.
//
// Ads are matched to the grid by the frame labels the build wrote
// (`order-8123`, `order-8123#p2`, `filler-abc`).
//   - Moved or resized on the grid: the frame moves. Its artwork and crop go
//     with it; a new size fits the artwork to the frame again, as a build does.
//   - New on the page: a frame is added with its artwork, or a holding box.
//   - Not on this page's grid any more: named, never deleted.
//   - Moved by hand while its place on the grid stayed the same: left alone.
//
// That last one needs to know where the grid had the ad when its frame was put
// there, so each frame carries it (GRID_KEY). A frame from 0.6.1 or older does
// not, and goes to the grid's place; the panel says which those were.
//
// Artwork is downloaded first. InDesign is then changed in one undo step that
// awaits nothing.

const GRID_KEY = 'wvnews-ad-grid';
const SAME_PT = 0.5;

const errorOf = (e) => (e && e.message) || String(e);
const sameBox = (a, b) => a.every((n, i) => Math.abs(n - b[i]) <= SAME_PT);
const relTo = (page, b) => [b[0] - page[0], b[1] - page[1], b[2] - page[0], b[3] - page[1]];
const overlaps = (a, b) => Math.min(a[2], b[2]) - Math.max(a[0], b[0]) > 2 && Math.min(a[3], b[3]) - Math.max(a[1], b[1]) > 2;
const ask = (it, fn) => { try { return fn(it); } catch { return null; } };

// Where the grid has a frame, in points from the page's top left corner.
// `pageBounds` and `bounds` on the same ruler.
function stampGrid(frame, pageBounds, bounds) {
  try { frame.insertLabel(GRID_KEY, JSON.stringify(relTo(pageBounds, bounds).map((n) => Math.round(n * 1000) / 1000))); }
  catch { /* takes no label */ }
}
function gridOn(frame) {
  try {
    const v = JSON.parse(frame.extractLabel(GRID_KEY) || 'null');
    return Array.isArray(v) && v.length === 4 && v.every(Number.isFinite) ? v : null;
  } catch { return null; }
}

// What to do with a frame. All three in points from the page's corner.
//   now   where it is        want  where the grid has it
//   was   where the grid had it when it was put there, or null if not known
//   → 'same' | 'move' | 'hand' (moved by hand, and the grid has not changed)
function decide(now, want, was) {
  if (sameBox(now, want)) return 'same';
  if (was && sameBox(was, want)) return 'hand';
  return 'move';
}

// How a slot is named to a person: "8123 Acme".
const nameOf = (key, slot) => [key, slot && (slot.label || slot.advertiser)].filter(Boolean).join(' ');

function adMoves({ step, withPoints, itemsOnPage, parseAdFrameLabel, slotIdentity, liveAreaOrigin, adSlotBounds,
  drawAdWell, fillAdWell, fitAdWell, drawHoldingBox, fetchAssetContent, fetchBinary, writeTemp }) {
  // The ad frames on a page, their holding captions, and everything else.
  function read(pc) {
    const wells = new Map(); const captions = {}; const twice = new Set(); const others = [];
    for (const it of itemsOnPage(pc)) {
      const label = String(ask(it, (x) => x.label) || '');
      const ad = parseAdFrameLabel(label);
      if (!ad) { others.push(it); continue; }
      if (ad.holding) { captions[ad.frameLabel] = it; continue; }
      if (wells.has(ad.frameLabel)) twice.add(ad.frameLabel);
      else wells.set(ad.frameLabel, { frame: it, ad });
    }
    return { wells, captions, twice, others };
  }

  // The stories on the page that do not fit their boxes, by id.
  function overset(items) {
    const out = new Set();
    for (const it of items) {
      const story = ask(it, (x) => x.parentStory);
      if (story && ask(story, (x) => x.overflows) === true) out.add(story.id);
    }
    return out;
  }

  // pc     the page, from contextFor
  // plan   every page of the edition's plan (GET /plan)
  // → { folio, moved, added, same, failed, details, waiting, placed }
  //   waiting  what a person has to look at
  //   placed   the orders whose artwork went in, to record at check-in
  async function updateAds(pc, plan, { editionId }) {
    const { folio } = pc;
    const page = (plan || []).find((p) => p && p.folio === folio);
    if (!page || !page.columnCount) {
      throw new Error(`The website has no ad grid for ${folio}, so nothing on the page was changed.`);
    }
    const r = { folio, moved: 0, added: 0, same: 0, failed: 0, details: [], waiting: [], placed: [] };
    const say = (line) => { r.details.push(line); };
    const wait = (line) => { r.waiting.push(line); };
    const slots = (page.slots || []).map((slot) => ({ slot, ...slotIdentity(slot) }));

    // ── Artwork for the ads that are not on the page yet ──
    const art = {};
    const here = read(pc).wells;
    for (const s of slots) {
      if (here.has(s.frameLabel)) continue;
      try {
        const content = await fetchAssetContent(editionId, s.kind, s.id, s.pieceKey);
        let file = null;
        if (content && content.fileUrl) {
          const ext = (String(content.fileUrl).split(/[?#]/)[0].split('.').pop() || 'pdf').slice(0, 4);
          file = await writeTemp(`${s.frameLabel}.${ext}`, await fetchBinary(content.fileUrl));
        }
        art[s.frameLabel] = { version: content && content.artVersion, path: file };
      } catch (e) {
        r.failed++;
        wait(`${nameOf(s.key, s.slot)}: not added, its artwork could not be downloaded (${errorOf(e)})`);
      }
    }

    // ── Change the page, in one step ──
    step(`update the ads on ${folio}`, (id) => withPoints(pc.doc, () => {
      const vp = pc.doc.viewPreferences;
      let ruler = null;
      try { ruler = vp.rulerOrigin; vp.rulerOrigin = id.RulerOrigin.SPREAD_ORIGIN; } catch { ruler = null; }
      try { change(id); } finally {
        if (ruler != null) { try { vp.rulerOrigin = ruler; } catch { /* left as spread */ } }
      }
    }));
    return r;

    function change(id) {
      const { doc, page: pageObj } = pc;
      const { wells, captions, twice, others } = read(pc);
      const corner = Array.from(pageObj.bounds);
      const origin = liveAreaOrigin(pageObj, page.format);
      const wasOverset = overset(others);
      const landed = [];

      for (const s of slots) {
        const name = nameOf(s.key, s.slot);
        try {
          const bounds = adSlotBounds(pageObj, page.format, s.slot, origin);
          const want = relTo(corner, bounds);
          if (twice.has(s.frameLabel)) { wait(`${name}: is on the page more than once, so it was left alone. Delete the extra one`); continue; }
          const well = wells.get(s.frameLabel);
          if (!well) { add(id, s, name, bounds); continue; }

          const now = Array.from(well.frame.geometricBounds);
          const was = gridOn(well.frame);
          const what = decide(relTo(corner, now), want, was);
          if (what === 'same') { stampGrid(well.frame, corner, bounds); r.same++; continue; }
          if (what === 'hand') {
            r.same++;
            const off = !overlaps(now, corner);
            (off ? wait : say)(`${name}: ${off ? 'is off the page' : 'was moved by hand'}, and its place on the grid has not changed, so it was left alone`);
            continue;
          }
          const resized = place(well.frame, now, bounds);
          if (resized) fitAdWell(id, well.frame, s.frameLabel);
          const caption = captions[s.frameLabel];
          if (caption) { try { caption.geometricBounds = bounds; } catch { /* only a note on the grey box */ } }
          stampGrid(well.frame, corner, bounds);
          r.moved++;
          landed.push({ name, bounds });
          say(`${name}: ${resized ? 'moved and resized' : 'moved'} to its place on the grid${was ? '' : ' (if it had been moved by hand, that is undone)'}`);
        } catch (e) {
          r.failed++;
          wait(`${name}: could not be moved (${errorOf(e)}). Check that it is not locked`);
        }
      }

      gone(wells, corner);

      // ── What the ads landed on ──
      for (const { name, bounds } of landed) {
        const under = others.find((it) => {
          const graphics = ask(it, (x) => x.graphics);
          const box = graphics && graphics.length ? ask(it, (x) => x.geometricBounds) : null;
          return !!box && overlaps(Array.from(box), bounds);
        });
        if (under) wait(`${name}: is now over a picture on the page. Move one of them`);
      }
      const cut = [...overset(others)].filter((x) => !wasOverset.has(x)).length;
      if (cut) wait(`${cut === 1 ? 'A story no longer fits its box' : `${cut} stories no longer fit their boxes`} beside the ads. Look for the red plus sign`);

      function add(idm, s, name, bounds) {
        const a = art[s.frameLabel];
        if (!a) return;                       // its download failed, and was said
        const rect = drawAdWell(pageObj, bounds, s.frameLabel);
        stampGrid(rect, corner, bounds);
        if (a.path) {
          fillAdWell(idm, rect, a.path, s.frameLabel, a.version);
          if (s.kind === 'order') r.placed.push({ assetId: s.id, pieceKey: s.pieceKey || null, frameLabel: s.frameLabel, folio });
        } else drawHoldingBox(idm, doc, pageObj, rect, s.slot);
        r.added++;
        landed.push({ name, bounds });
        say(`${name}: added${a.path ? '' : ' as a grey box, with no approved artwork yet'}`);
        // A build pours an ad with no place on the grid into the snippet's own
        // `ad` box, which does not say whose it is.
        if (others.some((it) => ask(it, (x) => x.label) === 'ad' && ask(it, (x) => x.graphics.length) > 0)) {
          wait(`${name}: check that it is not also in the snippet's own ad box`);
        }
      }
    }

    // Ads on the page that this page's grid does not have.
    function gone(wells, corner) {
      const mine = new Set(slots.map((s) => s.frameLabel));
      const unplaced = new Set((page.unplaced || []).filter((a) => a && (a.kind === 'order' || a.kind === 'filler'))
        .map((a) => slotIdentity(a.kind === 'filler' ? { id: `filler:${a.id}` } : { id: `order:${a.id}`, pieceKey: a.pieceKey }).frameLabel));
      const where = {};
      for (const p of plan) for (const slot of (p && p.slots) || []) where[slotIdentity(slot).frameLabel] = p.folio;
      for (const [label, { frame, ad }] of wells) {
        if (mine.has(label)) continue;
        if (where[label]) { wait(`${ad.key}: is on ${where[label]} in the grid now. Delete it from ${folio}`); continue; }
        if (unplaced.has(label)) { say(`${ad.key}: has no place on the grid yet, so it was left alone`); continue; }
        if (gridOn(frame)) { wait(`${ad.key}: is not on the grid any more. Delete it if it was pulled`); continue; }
        const off = !overlaps(Array.from(frame.geometricBounds), corner);
        if (!off) wait(`${ad.key}: is not on the grid. Leave it if you placed it by hand, or delete it if it was pulled`);
      }
    }
  }

  // Put a frame at `to`. Moved, not redrawn, so its artwork and crop go along.
  // → whether its size changed
  function place(frame, now, to) {
    const resized = Math.abs((to[2] - to[0]) - (now[2] - now[0])) > SAME_PT || Math.abs((to[3] - to[1]) - (now[3] - now[1])) > SAME_PT;
    frame.move(undefined, [to[1] - now[1], to[0] - now[0]]);
    if (resized) frame.geometricBounds = to;
    return resized;
  }

  return { updateAds };
}

module.exports = { adMoves, decide, stampGrid, gridOn, GRID_KEY };
