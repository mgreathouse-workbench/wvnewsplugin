// Spike: can a whole YBB edition be one InDesign document while the liners are
// laid out, and come back as one file per page? (DESIGN-spread-documents.md,
// the YBB question, 2026-12-17.)
//
//   1. Join: every page file into one facing document, in natural pairs.
//   2. Flow: a test liner story threaded through A2–A11, around the ads, as
//      the designer would (one 5-column frame per page, ads with text wrap).
//   3. Cut: break the thread at every page edge so each page holds its own
//      text, nothing moving. Four variants: paragraph or single-line
//      composer, with and without fixes for the paragraph cut in two.
//   4. Split: each page rebuilt inside its own original file (the spreads
//      spike's method), and checked against the original.
//
// Every line of liner text is measured before and after each stage, and each
// page is exported as a PNG for a pixel comparison (dev/spike-ybb-compare.py).
//
// ExtendScript, run inside InDesign through AppleScript:
//
//   osascript -e 'with timeout of 1800 seconds' \
//     -e 'tell application id "com.adobe.InDesign" to do script (POSIX file "<this file>") language javascript with arguments {"<spike dir>", "<variants|all>"}' \
//     -e 'end timeout'
//
//   <spike dir>/in/ybb-A1.indd … ybb-A12.indd   copies of the page files
//   <spike dir>/out/                             everything this writes
//
// It opens only its own copies, without windows, and closes every document it
// opened. It restores the PNG export preferences it changes. Nothing is
// uploaded. Returns a JSON report.

var ARGS = (typeof arguments !== 'undefined') ? arguments : [];

(function main() {
  var DIR = String(ARGS[0] || '');
  var ONLY = String(ARGS[1] || 'all');
  var IN = DIR + '/in', OUT = DIR + '/out', PNG = OUT + '/png';
  var F = [];
  for (var fi = 1; fi <= 12; fi++) F.push('A' + fi);
  var LINER_PAGES = ['A2', 'A3', 'A4', 'A5', 'A6', 'A7', 'A8', 'A9', 'A10', 'A11'];
  var FOLIO_KEY = 'ybb.folio', PB_KEY = 'wvnews.spread.pb', LINER_LABEL = 'spike-liners';

  var report = { steps: [], join: {}, variants: {}, notes: [] };
  var opened = [];

  // ── tiny JSON (ExtendScript is ES3) ──────────────────────────────────
  function q(s) {
    s = String(s);
    var o = '"';
    for (var i = 0; i < s.length; i++) {
      var c = s.charAt(i), n = s.charCodeAt(i);
      if (c === '"' || c === '\\') o += '\\' + c;
      else if (n < 32 || n > 126) o += '\\u' + ('0000' + n.toString(16)).slice(-4);
      else o += c;
    }
    return o + '"';
  }
  function json(v) {
    if (v === null || v === undefined) return 'null';
    var t = typeof v;
    if (t === 'number') return isFinite(v) ? String(v) : 'null';
    if (t === 'boolean') return String(v);
    if (t === 'string') return q(v);
    var parts = [], i;
    if (v instanceof Array) { for (i = 0; i < v.length; i++) parts.push(json(v[i])); return '[' + parts.join(',') + ']'; }
    for (var k in v) if (v.hasOwnProperty(k)) parts.push(q(k) + ':' + json(v[k]));
    return '{' + parts.join(',') + '}';
  }

  // ── helpers ──────────────────────────────────────────────────────────
  function r(n) { return Math.round(n * 1000) / 1000; }
  function els(coll) {
    if (coll instanceof Array) return coll.slice(0);
    var a = []; for (var i = 0; i < coll.length; i++) a.push(coll.item(i)); return a;
  }
  function arr(v) { return (v instanceof Array) ? v : [v]; }
  function now() { return new Date().getTime(); }
  function step(name, fn) {
    var t0 = now();
    try {
      var res = fn();
      report.steps.push({ step: name, ok: true, ms: now() - t0 });
      return res;
    } catch (e) {
      report.steps.push({ step: name, ok: false, ms: now() - t0, error: String(e) + (e.line ? ' @line ' + e.line : '') });
      return null;
    }
  }
  function openHidden(path) { var d = app.open(File(path), false); opened.push(d); return d; }
  function closeDoc(d) { try { if (d && d.isValid) d.close(SaveOptions.NO); } catch (e) {} }
  function copyFile(from, to) {
    var f = File(to); if (f.exists) f.remove();
    if (!File(from).copy(to)) throw new Error('copy failed: ' + from + ' -> ' + to);
  }
  function pageRel(page, gb) {
    var pb = page.bounds;
    return [r(gb[0] - pb[0]), r(gb[1] - pb[1]), r(gb[2] - pb[0]), r(gb[3] - pb[1])];
  }
  function withSpreadOrigin(doc, fn) {
    var vp = doc.viewPreferences, was = vp.rulerOrigin;
    vp.rulerOrigin = RulerOrigin.SPREAD_ORIGIN;
    try { return fn(); } finally { vp.rulerOrigin = was; }
  }
  function folioOf(page) { try { return page.extractLabel(FOLIO_KEY) || ''; } catch (e) { return ''; } }
  function pageFor(doc, folio) {
    var P = els(doc.pages);
    for (var i = 0; i < P.length; i++) if (folioOf(P[i]) === folio) return P[i];
    return null;
  }
  function isOnPasteboard(it) { try { return !it.parentPage; } catch (e) { return true; } }

  // One line per top-level item on a page, position relative to the page.
  function sig(page, it) {
    var s = [];
    s.push(it.constructor.name);
    try { if (it.label) s.push('lbl=' + it.label); } catch (e) {}
    try { if (it.name && it.name !== '<' + it.id + '>') s.push('name=' + it.name); } catch (e) {}
    try { s.push('b=' + pageRel(page, it.geometricBounds).join(',')); } catch (e) {}
    try { s.push('layer=' + it.itemLayer.name); } catch (e) {}
    try { if (it.textWrapPreferences.textWrapMode !== TextWrapModes.NONE) s.push('wrap'); } catch (e) {}
    if (it instanceof TextFrame) {
      try { s.push('chars=' + it.parentStory.contents.length); } catch (e) {}
      try { s.push('thread=' + (it.previousTextFrame ? 'p' : '-') + (it.nextTextFrame ? 'n' : '-')); } catch (e) {}
    }
    return s.join(' | ');
  }
  function sigsOf(page) {
    var out = [], all = els(page.pageItems);
    for (var i = 0; i < all.length; i++) out.push(sig(page, all[i]));
    out.sort();
    return out;
  }
  function pageInfo(page) {
    var mp = page.marginPreferences, pb = page.bounds;
    var master = '(none)'; try { if (page.appliedMaster) master = page.appliedMaster.name; } catch (e) {}
    return {
      name: page.name, side: String(page.side), master: master,
      size: [r(pb[2] - pb[0]), r(pb[3] - pb[1])],
      margins: [r(mp.top), r(mp.bottom), r(mp.left), r(mp.right)], columns: mp.columnCount,
      sigs: sigsOf(page)
    };
  }
  function sectionsOf(doc) {
    var out = [], S = els(doc.sections);
    for (var i = 0; i < S.length; i++) {
      var s = S[i], o = {};
      try { o.start = s.continueNumbering ? 'continue' : s.pageNumberStart; } catch (e) {}
      try { o.prefix = s.sectionPrefix; o.marker = s.marker; } catch (e) {}
      try { o.firstPage = s.pageStart.name; } catch (e) {}
      out.push(o);
    }
    return out;
  }
  function docInfo(doc) {
    return withSpreadOrigin(doc, function () {
      var i, layers = [], masters = [], vars = [];
      var L = els(doc.layers); for (i = 0; i < L.length; i++) layers.push(L[i].name);
      var M = els(doc.masterSpreads); for (i = 0; i < M.length; i++) masters.push(M[i].name + ':' + M[i].pages.length);
      var V = els(doc.textVariables);
      for (i = 0; i < V.length; i++) { try { if (V[i].variableType === VariableTypes.CUSTOM_TEXT_TYPE) vars.push(V[i].name + '=' + V[i].variableOptions.contents); } catch (e) {} }
      var counts = {};
      try { counts.paragraphStyles = doc.allParagraphStyles.length; } catch (e) {}
      try { counts.characterStyles = doc.allCharacterStyles.length; } catch (e) {}
      try { counts.objectStyles = doc.allObjectStyles.length; } catch (e) {}
      try { counts.swatches = doc.swatches.length; } catch (e) {}
      var pages = els(doc.pages), pinfo = [];
      for (i = 0; i < pages.length; i++) pinfo.push(pageInfo(pages[i]));
      var spreads = els(doc.spreads), shape = [];
      for (i = 0; i < spreads.length; i++) shape.push(spreads[i].pages.length);
      var zp = doc.zeroPoint;
      return {
        facingPages: doc.documentPreferences.facingPages, spreads: shape, zeroPoint: [r(zp[0]), r(zp[1])],
        rulerOrigin: String(doc.viewPreferences.rulerOrigin),
        folioLabel: doc.extractLabel('wvnews-folio'), sections: sectionsOf(doc), counts: counts,
        layers: layers, masters: masters, textVariables: vars, pages: pinfo
      };
    });
  }
  function compareSigs(a, b) {
    var i = 0, j = 0, same = 0, onlyA = [], onlyB = [];
    while (i < a.length || j < b.length) {
      if (i < a.length && j < b.length && a[i] === b[j]) { same++; i++; j++; }
      else if (j >= b.length || (i < a.length && a[i] < b[j])) { onlyA.push(a[i]); i++; }
      else { onlyB.push(b[j]); j++; }
    }
    return { same: same, onlyOriginal: onlyA.slice(0, 8), onlyNew: onlyB.slice(0, 8), missing: onlyA.length, extra: onlyB.length };
  }
  function comparePage(o, n) {
    return {
      items: compareSigs(o.sigs, n.sigs),
      sizeSame: o.size.join() === n.size.join(), marginsSame: o.margins.join() === n.margins.join(),
      columnsSame: o.columns === n.columns, masterSame: o.master === n.master,
      sideOriginal: o.side, sideNow: n.side
    };
  }
  function pasteboardItems(doc) {
    var out = [], S = els(doc.spreads);
    for (var s = 0; s < S.length; s++) {
      var all = els(S[s].pageItems);
      for (var i = 0; i < all.length; i++) if (isOnPasteboard(all[i])) out.push(all[i]);
    }
    return out;
  }
  function tagPasteboard(doc, folio) {
    return withSpreadOrigin(doc, function () {
      var P = pasteboardItems(doc), page = doc.pages.item(0);
      for (var i = 0; i < P.length; i++) {
        var rel = pageRel(page, P[i].geometricBounds);
        P[i].insertLabel(PB_KEY, folio + '|' + rel[1] + '|' + rel[0]);
      }
      return P.length;
    });
  }

  // ── PNG export, with the operator's preferences put back ─────────────
  var PNG_PREFS = ['exportResolution', 'pngExportRange', 'pageString', 'antiAlias', 'transparentBackground',
    'pngQuality', 'exportingSpread', 'pngColorSpace', 'useDocumentBleeds', 'simulateOverprint'];
  var savedPng = {};
  function savePngPrefs() {
    var p = app.pngExportPreferences;
    for (var i = 0; i < PNG_PREFS.length; i++) { try { savedPng[PNG_PREFS[i]] = p[PNG_PREFS[i]]; } catch (e) {} }
    p.exportResolution = 100; p.antiAlias = true; p.transparentBackground = false;
    p.pngQuality = PNGQualityEnum.HIGH; p.exportingSpread = false; p.useDocumentBleeds = false;
    try { p.pngColorSpace = PNGColorSpaceEnum.RGB; } catch (e) {}
    p.pngExportRange = PNGExportRangeEnum.EXPORT_RANGE;
  }
  function restorePngPrefs() {
    var p = app.pngExportPreferences;
    for (var k in savedPng) if (savedPng.hasOwnProperty(k)) { try { p[k] = savedPng[k]; } catch (e) {} }
  }
  function exportPage(doc, page, name) {
    app.pngExportPreferences.pageString = '+' + (page.documentOffset + 1);
    doc.exportFile(ExportFormat.PNG_FORMAT, File(PNG + '/' + name + '.png'), false);
  }

  // ── Test liners ──────────────────────────────────────────────────────
  var seed = 20261217;
  function rnd() { seed = (seed * 16807) % 2147483647; return seed / 2147483647; }
  function pick(a) { return a[Math.floor(rnd() * a.length)]; }
  var WORDS = ('call for details clean quiet spacious updated kitchen bath bedroom garage yard fenced deposit ' +
    'references required no pets smoking utilities included available immediately monthly lease county road ' +
    'miles from town excellent condition runs great new tires low mileage asking firm best offer must sell ' +
    'moving sale furniture appliances tools antiques household items rain or shine early birds welcome cash ' +
    'only experienced drivers wanted full time part time benefits competitive pay apply in person weekdays ' +
    'between hours licensed insured free estimates senior discount roofing siding gutters painting hauling ' +
    'tree removal stump grinding lawn care snow plowing firewood seasoned split delivered stacked cord half ' +
    'puppies shots wormed vet checked parents on site ready now acres wooded creek frontage mineral rights ' +
    'city water sewer public road frontage financing possible owner will consider trades motivated seller').split(' ');
  var CATS = ['Announcements', 'Help Wanted', 'Real Estate For Sale', 'Apartments For Rent', 'Houses For Rent',
    'Vehicles', 'Trucks and SUVs', 'Merchandise', 'Firewood', 'Pets', 'Services', 'Yard Sales', 'Farm Equipment'];
  function sentence() {
    var n = 4 + Math.floor(rnd() * 9), w = [];
    for (var i = 0; i < n; i++) w.push(pick(WORDS));
    var s = w.join(' ');
    return s.charAt(0).toUpperCase() + s.slice(1) + (rnd() < 0.2 ? '!' : '.');
  }
  function phone() { return '304-' + (200 + Math.floor(rnd() * 700)) + '-' + (1000 + Math.floor(rnd() * 8999)); }
  // → { text, paras: [{ kind: 'header'|'listing'|'photo', headline, featured, banner }] }
  function makeLiners(count) {
    var lines = [], paras = [], perCat = Math.ceil(count / CATS.length), made = 0;
    for (var c = 0; c < CATS.length && made < count; c++) {
      lines.push(CATS[c]); paras.push({ kind: 'header', banner: c % 2 === 0 });
      for (var k = 0; k < perCat && made < count; k++, made++) {
        if (made % 17 === 5) { lines.push('\u00A0'); paras.push({ kind: 'photo' }); }
        var head = (pick(WORDS) + ' ' + pick(WORDS) + (rnd() < 0.5 ? ' ' + pick(WORDS) : '')).toUpperCase();
        var body = [], ns = 1 + Math.floor(rnd() * 5);
        for (var s = 0; s < ns; s++) body.push(sentence());
        body.push((rnd() < 0.6 ? '$' + (5 + Math.floor(rnd() * 400)) * 25 + '. ' : '') + 'Call ' + phone() + '.');
        lines.push(head + ' ' + body.join(' '));
        paras.push({ kind: 'listing', headline: head, featured: made % 4 === 2 });
      }
    }
    return { text: lines.join('\r'), paras: paras };
  }

  // The designer's setup: one 5-column frame per liner page, threaded A2 → A11,
  // and text wrap on every ad well so the liners run around them.
  function flow(doc, composer) {
    return withSpreadOrigin(doc, function () {
      var frames = [], info = { wrapped: [], composer: composer };
      for (var i = 0; i < LINER_PAGES.length; i++) {
        var page = pageFor(doc, LINER_PAGES[i]), pb = page.bounds, mp = page.marginPreferences;
        var items = els(page.pageItems);
        for (var j = 0; j < items.length; j++) {
          if (/^order-\d+$/.test(String(items[j].label))) {
            var tw = items[j].textWrapPreferences;
            tw.textWrapMode = TextWrapModes.BOUNDING_BOX_TEXT_WRAP;
            tw.textWrapOffset = [9, 0, 0, 0];
            info.wrapped.push(LINER_PAGES[i] + ' ' + items[j].label);
          }
        }
        var tf = page.textFrames.add({ geometricBounds: [pb[0] + mp.top, pb[1] + mp.left, pb[2] - mp.bottom, pb[3] - mp.right] });
        tf.label = LINER_LABEL;
        tf.textFramePreferences.textColumnCount = 5;
        tf.textFramePreferences.textColumnGutter = 9;
        if (frames.length) frames[frames.length - 1].nextTextFrame = tf;
        frames.push(tf);
      }
      var colW = (frames[0].geometricBounds[3] - frames[0].geometricBounds[1] - 4 * 9) / 5;
      var L = makeLiners(420);
      var story = frames[0].parentStory;
      story.contents = L.text;
      var all = story.texts.item(0);
      try { all.appliedFont = app.fonts.itemByName('Helvetica Neue\tRegular'); } catch (e) { report.notes.push('font: ' + e); }
      all.pointSize = 8; all.leading = 8.5; all.composer = composer;
      all.leftIndent = 0; all.rightIndent = 0; all.firstLineIndent = 0;
      all.spaceBefore = 0; all.spaceAfter = 0; all.hyphenation = true;
      all.justification = Justification.LEFT_JUSTIFIED;
      var P = story.paragraphs, featured = 0, photos = 0, banners = 0;
      for (var p = 0; p < L.paras.length && p < P.length; p++) {
        var spec = L.paras[p], para = P.item(p);
        if (spec.kind === 'header') {
          para.justification = Justification.LEFT_ALIGN;
          para.pointSize = 11; para.leading = 13; para.spaceBefore = 4;
          try { para.fontStyle = 'Bold'; } catch (e) { info.boldError = String(e); }
          if (spec.banner) {
            var b;
            try { b = story.insertionPoints.item(para.index).rectangles.add({ geometricBounds: [0, 0, 18, colW - 1] }); }
            catch (e) { info.bannersInOverset = (info.bannersInOverset || 0) + 1; continue; }
            b.fillColor = doc.swatches.itemByName('Black'); b.fillTint = 25; b.strokeWeight = 0;
            banners++;
          }
        } else if (spec.kind === 'photo') {
          var h = (colW - 1) * 1.2;
          var ph;
          // Overset text (past the last frame) takes no anchored objects; it is trimmed below.
          try { ph = story.insertionPoints.item(para.index).rectangles.add({ geometricBounds: [0, 0, h, colW - 1] }); }
          catch (e) { info.photosInOverset = (info.photosInOverset || 0) + 1; continue; }
          ph.fillColor = doc.swatches.itemByName('Black'); ph.fillTint = 40; ph.strokeWeight = 0;
          para.leading = h + 4; para.spaceAfter = 5;
          photos++;
        } else {
          try { para.characters.itemByRange(0, spec.headline.length - 1).fontStyle = 'Bold'; } catch (e) {}
          if (spec.featured) try {
            para.paragraphBorderOn = true;
            try { para.paragraphBorderWeight = 3; info.paragraphBorderWeightWorks = true; }
            catch (e) { info.paragraphBorderWeightWorks = String(e); }
            para.paragraphBorderTopLineWeight = 3; para.paragraphBorderBottomLineWeight = 3;
            para.paragraphBorderLeftLineWeight = 3; para.paragraphBorderRightLineWeight = 3;
            para.paragraphBorderColor = doc.swatches.itemByName('Black');
            para.paragraphBorderTopOffset = 3; para.paragraphBorderBottomOffset = 3;
            para.paragraphBorderLeftOffset = 3; para.paragraphBorderRightOffset = 3;
            para.spaceBefore = 6; para.spaceAfter = 6;
            featured++;
          } catch (e) { info.borderError = String(e); }
        }
      }
      try { info.displayIfSplits = P.item(3).paragraphBorderDisplayIfSplits; } catch (e) { info.displayIfSplits = 'n/a'; }
      story.recompose();
      // Fill A2–A10 and about half of A11, with nothing overset.
      var last = frames[frames.length - 1];
      info.oversetBeforeTrim = last.overflows;
      if (last.characters.length) {
        var endIdx = last.characters.item(-1).index;
        if (story.characters.length - 1 > endIdx) story.characters.itemByRange(endIdx + 1, story.characters.length - 1).remove();
        var lt = last.texts.item(0), mid = last.characters.item(Math.floor(last.characters.length / 2)).index;
        var cutAt = story.characters.item(mid).paragraphs.item(0).characters.item(0).index;
        story.characters.itemByRange(cutAt, story.characters.length - 1).remove();
        if (story.characters.length && story.characters.item(-1).contents === '\r') story.characters.item(-1).remove();
      } else {
        info.note = 'the text did not reach A11';
      }
      story.recompose();
      info.overset = last.overflows;
      info.paragraphs = story.paragraphs.length;
      info.featured = featured; info.photos = photos; info.banners = banners;
      info.characters = story.characters.length;
      return { frames: frames, story: story, info: info };
    });
  }

  // Every liner line on every page, relative to its page.
  function linerFramesOn(page) {
    var out = [], T = els(page.textFrames);
    for (var i = 0; i < T.length; i++) if (String(T[i].label) === LINER_LABEL) out.push(T[i]);
    return out;
  }
  function measure(doc) {
    return withSpreadOrigin(doc, function () {
      var out = {}, P = els(doc.pages);
      for (var i = 0; i < P.length; i++) {
        var folio = folioOf(P[i]) || P[i].name, pb = P[i].bounds, lines = [], anchored = [];
        var T = linerFramesOn(P[i]);
        for (var t = 0; t < T.length; t++) {
          var L = T[t].lines;
          if (L.length) {
            var e = L.everyItem();
            var ys = arr(e.baseline), xs = arr(e.horizontalOffset), x2 = arr(e.endHorizontalOffset), cs = arr(e.contents);
            for (var j = 0; j < ys.length; j++) lines.push([r(ys[j] - pb[0]), r(xs[j] - pb[1]), r(x2[j] - pb[1]), String(cs[j])]);
          }
          var A = els(T[t].allPageItems);
          for (var a = 0; a < A.length; a++) anchored.push(pageRel(P[i], A[a].geometricBounds).join(','));
        }
        if (T.length) out[folio] = { lines: lines, anchored: anchored, overset: T[T.length - 1].overflows };
      }
      return out;
    });
  }
  function compareMeasures(before, after) {
    var res = { pages: {}, linesCompared: 0, linesDiffer: 0, maxDy: 0, maxDx: 0, maxDx2: 0 };
    for (var f in before) {
      if (!before.hasOwnProperty(f)) continue;
      var b = before[f], a = after[f], pr = { lines: b.lines.length };
      if (!a) { pr.missing = true; res.pages[f] = pr; res.linesDiffer += b.lines.length; continue; }
      pr.linesAfter = a.lines.length;
      pr.overset = a.overset;
      var n = Math.min(b.lines.length, a.lines.length), diffs = [];
      for (var i = 0; i < n; i++) {
        var B = b.lines[i], C = a.lines[i];
        var dy = Math.abs(B[0] - C[0]), dx = Math.abs(B[1] - C[1]), dx2 = Math.abs(B[2] - C[2]);
        res.maxDy = Math.max(res.maxDy, dy); res.maxDx = Math.max(res.maxDx, dx); res.maxDx2 = Math.max(res.maxDx2, dx2);
        res.linesCompared++;
        if (dy > 0.01 || dx > 0.01 || dx2 > 0.05 || B[3] !== C[3]) {
          res.linesDiffer++;
          if (diffs.length < 6) diffs.push({ line: i, before: B, after: C });
        }
      }
      if (b.lines.length !== a.lines.length) res.linesDiffer += Math.abs(b.lines.length - a.lines.length);
      pr.differ = diffs;
      pr.anchoredSame = b.anchored.join(';') === a.anchored.join(';');
      if (!pr.anchoredSame) { pr.anchoredBefore = b.anchored.slice(0, 4); pr.anchoredAfter = a.anchored.slice(0, 4); }
      res.pages[f] = pr;
    }
    return res;
  }

  // Break the thread at every page edge. Each frame is duplicated in place
  // (the copy holds that frame's text, or the whole story trimmed to it), then
  // the threaded originals are removed. `fix` patches the paragraph that was
  // cut in two. 1: its first half keeps a justified last line, its second
  // half starts without the space before. 2: also a border stays open at the
  // cut, and a word hyphenated across the page keeps its hyphen.
  function cut(doc, fix) {
    return withSpreadOrigin(doc, function () {
      var frames = [], P = els(doc.pages);
      for (var i = 0; i < P.length; i++) frames = frames.concat(linerFramesOn(P[i]));
      var story = frames[0].parentStory, total = story.characters.length, boundaries = [], dups = [], wholeStoryCopies = 0;
      var spans = [];
      for (var k = 0; k < frames.length; k++) {
        var n = frames[k].characters.length;
        spans.push(n ? [frames[k].characters.item(0).index, frames[k].characters.item(-1).index] : null);
      }
      for (k = 0; k < frames.length; k++) {
        var sp = spans[k];
        var startsMid = !!sp && sp[0] > 0 && story.characters.item(sp[0] - 1).contents !== '\r';
        var endsMid = !!sp && sp[1] < total - 1 && story.characters.item(sp[1]).contents !== '\r';
        var cutPara = null;
        if (endsMid) {
          var para = story.characters.item(sp[1]).paragraphs.item(0);
          var wordChar = /[A-Za-z0-9]/;
          cutPara = {
            folio: folioOf(frames[k].parentPage), bordered: !!para.paragraphBorderOn, justification: String(para.justification),
            midWord: wordChar.test(String(story.characters.item(sp[1]).contents)) && wordChar.test(String(story.characters.item(sp[1] + 1).contents)),
            text: String(para.contents).substr(0, 40)
          };
          boundaries.push(cutPara);
        }
        var d = frames[k].duplicate();
        d.label = LINER_LABEL;
        var ds = d.parentStory;
        if (sp && ds.characters.length === total && total !== (sp[1] - sp[0] + 1)) {
          wholeStoryCopies++;
          if (sp[1] < total - 1) ds.characters.itemByRange(sp[1] + 1, total - 1).remove();
          if (sp[0] > 0) ds.characters.itemByRange(0, sp[0] - 1).remove();
        }
        if (ds.characters.length && ds.characters.item(-1).contents === '\r') ds.characters.item(-1).remove();
        if (fix >= 1) {
          var ps = ds.paragraphs;
          if (endsMid && ps.length) {
            var lp = ps.item(-1);
            if (lp.justification === Justification.LEFT_JUSTIFIED) lp.justification = Justification.FULLY_JUSTIFIED;
            if (fix >= 2) {
              if (lp.paragraphBorderOn) lp.paragraphBorderBottomLineWeight = 0;
              if (cutPara.midWord) ds.insertionPoints.item(-1).contents = '-';
            }
          }
          if (startsMid && ps.length) {
            ps.item(0).spaceBefore = 0;
            if (fix >= 2 && ps.item(0).paragraphBorderOn) ps.item(0).paragraphBorderTopLineWeight = 0;
          }
        }
        dups.push(d);
      }
      for (k = frames.length - 1; k >= 0; k--) frames[k].remove();
      var threaded = 0;
      for (k = 0; k < dups.length; k++) { ds = dups[k].parentStory; ds.recompose(); if (ds.textContainers.length > 1) threaded++; }
      return { frames: dups.length, cutParagraphs: boundaries, wholeStoryCopies: wholeStoryCopies, stillThreaded: threaded };
    });
  }

  // Rebuild one page inside its own original file (the spreads spike's split).
  function splitPage(srcPath, folio, outPath) {
    var tmpPath = OUT + '/tmp-split.indd';
    copyFile(srcPath, tmpPath);
    var t = openHidden(tmpPath), res = { pasteboardDropped: 0, pasteboardMovedBack: [], crossingEdges: [] };
    withSpreadOrigin(t, function () {
      var Pb = pasteboardItems(t);
      for (var i = 0; i < Pb.length; i++) {
        var tag = Pb[i].extractLabel(PB_KEY);
        if (!tag || tag.split('|')[0] !== folio) { Pb[i].locked = false; Pb[i].remove(); res.pasteboardDropped++; }
      }
      var P = els(t.pages);
      for (var j = P.length - 1; j >= 0; j--) if (folioOf(P[j]) !== folio) P[j].remove();
      // Anything left reaching past this page's edges would be cut off.
      var page = t.pages.item(0), pb = page.bounds, items = els(page.pageItems);
      for (var k = 0; k < items.length; k++) {
        var gb = items[k].geometricBounds;
        if (gb[1] < pb[1] - 0.5 || gb[3] > pb[3] + 0.5) res.crossingEdges.push(String(items[k].label || items[k].constructor.name));
      }
    });
    copyFile(IN + '/ybb-' + folio + '.indd', outPath);
    var c = openHidden(outPath);
    t.spreads.item(0).duplicate(LocationOptions.AT_END, c);
    c.pages.item(0).remove();
    closeDoc(t);
    File(tmpPath).remove();
    withSpreadOrigin(c, function () {
      var P = pasteboardItems(c), page = c.pages.item(0);
      for (var i = 0; i < P.length; i++) {
        var tag = P[i].extractLabel(PB_KEY);
        if (!tag) continue;
        var bits = tag.split('|'), rel = pageRel(page, P[i].geometricBounds);
        var dx = Number(bits[1]) - rel[1], dy = Number(bits[2]) - rel[0];
        if (Math.abs(dx) > 0.01 || Math.abs(dy) > 0.01) { P[i].move(undefined, [dx, dy]); res.pasteboardMovedBack.push(r(dx) + ',' + r(dy)); }
        P[i].insertLabel(PB_KEY, '');
      }
    });
    c.pages.item(0).insertLabel(FOLIO_KEY, folio);
    c.save();
    res.doc = c;
    return res;
  }
  function judgeSplit(info, orig) {
    var p = info.pages[0] ? comparePage(orig.pages[0], info.pages[0]) : null;
    return {
      pages: info.pages.length, facingPagesSame: info.facingPages === orig.facingPages,
      zeroPointSame: info.zeroPoint.join() === orig.zeroPoint.join(), rulerOriginSame: info.rulerOrigin === orig.rulerOrigin,
      sectionsSame: json(info.sections) === json(orig.sections), sectionsNow: info.sections,
      countsSame: json(info.counts) === json(orig.counts), folioLabelSame: info.folioLabel === orig.folioLabel,
      layersSame: info.layers.join() === orig.layers.join(), mastersSame: info.masters.join() === orig.masters.join(),
      textVariablesSame: info.textVariables.join() === orig.textVariables.join(),
      page: p
    };
  }

  // ── run ──────────────────────────────────────────────────────────────
  var prevUnits = app.scriptPreferences.measurementUnit;
  var prevUI = app.scriptPreferences.userInteractionLevel;
  app.scriptPreferences.measurementUnit = MeasurementUnits.POINTS;
  app.scriptPreferences.userInteractionLevel = UserInteractionLevels.NEVER_INTERACT;
  Folder(OUT).create(); Folder(PNG).create();
  savePngPrefs();

  try {
    // ── 1. Join ──
    var orig = {}, joinedPath = OUT + '/joined.indd';
    var J = step('join: copy A1 and add A2–A12', function () {
      copyFile(IN + '/ybb-A1.indd', joinedPath);
      var j = openHidden(joinedPath);
      orig.A1 = docInfo(j);
      j.pages.item(0).insertLabel(FOLIO_KEY, 'A1');
      tagPasteboard(j, 'A1');
      j.documentPreferences.facingPages = true;
      for (var i = 1; i < F.length; i++) {
        var d = openHidden(IN + '/ybb-' + F[i] + '.indd');
        orig[F[i]] = docInfo(d);
        d.pages.item(0).insertLabel(FOLIO_KEY, F[i]);
        tagPasteboard(d, F[i]);
        d.spreads.item(0).duplicate(LocationOptions.AT_END, j);
        closeDoc(d);
      }
      return j;
    });
    if (!J) throw new Error('join failed');
    report.join.shapeBeforePairing = docInfo(J).spreads;
    step('join: pair the facing pages', function () {
      for (var k = 1; k + 1 < F.length; k += 2) {
        var L = pageFor(J, F[k]), R = pageFor(J, F[k + 1]);
        L.parent.allowPageShuffle = false;
        R.move(LocationOptions.AFTER, L);
      }
    });
    step('join: save', function () { J.save(); });
    var jInfo = docInfo(J);
    report.join.shape = jInfo.spreads;
    report.join.pages = {};
    for (var pi = 0; pi < jInfo.pages.length; pi++) {
      var pf = folioOf(J.pages.item(pi));
      report.join.pages[pf] = comparePage(orig[pf].pages[0], jInfo.pages[pi]);
    }
    report.join.sections = jInfo.sections;
    closeDoc(J);

    // ── 2–4. Each variant: flow, cut, split ──
    var VARIANTS = [
      ['paragraph-raw', 'Adobe Paragraph Composer', 0],
      ['paragraph-fix', 'Adobe Paragraph Composer', 1],
      ['paragraph-fix2', 'Adobe Paragraph Composer', 2],
      ['single-raw', 'Adobe Single-line Composer', 0],
      ['single-fix', 'Adobe Single-line Composer', 1],
      ['single-fix2', 'Adobe Single-line Composer', 2]
    ];
    var wanted = ONLY === 'all' ? null : ONLY.split(',');
    for (var vi = 0; vi < VARIANTS.length; vi++) {
      var V = VARIANTS[vi], name = V[0];
      if (wanted) { var want = false; for (var wi = 0; wi < wanted.length; wi++) if (wanted[wi] === name) want = true; if (!want) continue; }
      var rep = report.variants[name] = {};
      var vPath = OUT + '/' + name + '.indd';
      copyFile(joinedPath, vPath);
      var D = openHidden(vPath);
      seed = 20261217;
      var fl = step(name + ': flow liners', function () { return flow(D, V[1]); });
      if (!fl) { closeDoc(D); continue; }
      rep.flow = fl.info;
      D.save();
      var flowedPath = OUT + '/' + name + '-flowed.indd';
      copyFile(vPath, flowedPath);
      var before = step(name + ': measure before', function () { return measure(D); });
      step(name + ': export before', function () {
        for (var i = 0; i < LINER_PAGES.length; i++) exportPage(D, pageFor(D, LINER_PAGES[i]), name + '-before-' + LINER_PAGES[i]);
      });
      rep.linesBefore = 0;
      for (var bf in before) if (before.hasOwnProperty(bf)) rep.linesBefore += before[bf].lines.length;
      var c = step(name + ': cut at page edges', function () { return cut(D, V[2]); });
      rep.cut = c;
      var afterCut = step(name + ': measure after cut', function () { return measure(D); });
      if (before && afterCut) rep.afterCut = compareMeasures(before, afterCut);
      step(name + ': export after cut', function () {
        for (var i = 0; i < LINER_PAGES.length; i++) exportPage(D, pageFor(D, LINER_PAGES[i]), name + '-cut-' + LINER_PAGES[i]);
      });
      var cutPath = OUT + '/' + name + '-cut.indd';
      D.save(File(cutPath));
      closeDoc(D);

      rep.split = {};
      var splitMeasures = {};
      for (var si = 0; si < F.length; si++) {
        var folio = F[si];
        var sres = step(name + ': split ' + folio, function () { return splitPage(cutPath, folio, OUT + '/' + name + '-split-' + folio + '.indd'); });
        if (!sres) continue;
        var sInfo = docInfo(sres.doc);
        rep.split[folio] = judgeSplit(sInfo, orig[folio]);
        rep.split[folio].pasteboardDropped = sres.pasteboardDropped;
        rep.split[folio].crossingEdges = sres.crossingEdges;
        var m = measure(sres.doc);
        for (var mf in m) if (m.hasOwnProperty(mf)) splitMeasures[mf] = m[mf];
        if (before && before[folio]) exportPage(sres.doc, sres.doc.pages.item(0), name + '-split-' + folio);
        closeDoc(sres.doc);
      }
      if (before) rep.afterSplit = compareMeasures(before, splitMeasures);
    }
  } catch (e) {
    report.error = String(e) + (e.line ? ' @line ' + e.line : '');
  } finally {
    for (var oi = 0; oi < opened.length; oi++) closeDoc(opened[oi]);
    restorePngPrefs();
    app.scriptPreferences.measurementUnit = prevUnits;
    app.scriptPreferences.userInteractionLevel = prevUI;
  }
  report.openDocsAfter = app.documents.length;
  var f = File(OUT + '/report.json'); f.encoding = 'UTF-8'; f.open('w'); f.write(json(report)); f.close();
  $.global.__ybb = 'ok';
})();
$.global.__ybb;
