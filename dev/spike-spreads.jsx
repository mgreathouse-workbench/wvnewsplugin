// Spike for DESIGN-spread-documents.md §5: can two single-page page files become
// one facing spread, and split back without changing anything nobody edited?
//
// ExtendScript (same InDesign object model as the UXP plugin), run inside
// InDesign through AppleScript:
//
//   osascript -e 'with timeout of 900 seconds' \
//     -e 'tell application id "com.adobe.InDesign" to do script (POSIX file "<this file>") language javascript with arguments {"<spike dir>", "A2", "A3", "<snippet.idms>"}' \
//     -e 'end timeout'
//
//   <spike dir>/in/spike-<folio>.indd   copies of the two page files (never the panel's own)
//   <spike dir>/out/                    everything this writes
//
// It opens only its own copies, without windows, and closes every document it
// opened. Nothing is uploaded. Returns a JSON report.

var ARGS = (typeof arguments !== 'undefined') ? arguments : [];

(function main() {
  var DIR = String(ARGS[0] || '');
  var LF = String(ARGS[1] || 'A2');
  var RF = String(ARGS[2] || 'A3');
  var SNIPPET = ARGS[3] ? String(ARGS[3]) : '';
  var IN = DIR + '/in';
  var OUT = DIR + '/out';
  var TAG = LF + '-' + RF;

  var report = { pair: TAG, steps: [], originals: {}, verdicts: {} };
  var opened = [];

  // ── tiny JSON (ExtendScript is ES3) ──────────────────────────────────
  function q(s) {
    s = String(s);
    var o = '"';
    for (var i = 0; i < s.length; i++) {
      var c = s.charAt(i), n = s.charCodeAt(i);
      if (c === '"' || c === '\\') o += '\\' + c;
      else if (n < 32) o += '\\u' + ('0000' + n.toString(16)).slice(-4);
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
  function r(n) { return Math.round(n * 100) / 100; }
  // InDesign collections have item(); allPageItems, allGraphics and
  // textContainers are plain arrays.
  function els(coll) {
    if (coll instanceof Array) return coll.slice(0);
    var a = []; for (var i = 0; i < coll.length; i++) a.push(coll.item(i)); return a;
  }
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
  function copyFile(from, to) {
    var f = File(to); if (f.exists) f.remove();
    if (!File(from).copy(to)) throw new Error('copy failed: ' + from + ' -> ' + to);
  }
  function pageRel(page, gb) {
    var pb = page.bounds;
    return [r(gb[0] - pb[0]), r(gb[1] - pb[1]), r(gb[2] - pb[0]), r(gb[3] - pb[1])];
  }
  function isOnPasteboard(it) { try { return !it.parentPage; } catch (e) { return true; } }

  // One line per top-level item, position relative to `page`.
  function sig(page, it) {
    var s = [];
    s.push(it.constructor.name);
    try { if (it.label) s.push('lbl=' + it.label); } catch (e) {}
    try { var a = it.extractLabel('wvnews-asset-id'); if (a) s.push('asset=' + a); } catch (e) {}
    try { if (it.name && it.name !== '<' + it.id + '>') s.push('name=' + it.name); } catch (e) {}
    try { s.push('b=' + pageRel(page, it.geometricBounds).join(',')); } catch (e) {}
    try { s.push('layer=' + it.itemLayer.name); } catch (e) {}
    try { if (it.locked) s.push('locked'); } catch (e) {}
    if (it instanceof TextFrame) {
      try { s.push('chars=' + it.parentStory.contents.length); } catch (e) {}
      try { s.push('thread=' + (it.previousTextFrame ? 'p' : '-') + (it.nextTextFrame ? 'n' : '-')); } catch (e) {}
    }
    try {
      var gs = els(it.allGraphics);
      for (var i = 0; i < gs.length; i++) {
        var l = null; try { l = gs[i].itemLink; } catch (e) {}
        s.push('gfx=' + (l ? l.name : 'embedded'));
      }
    } catch (e) {}
    return s.join(' | ');
  }

  // Items of `page`: on the page, plus pasteboard items on its side of the spine.
  function itemsOf(page) {
    var spread = page.parent;
    var pages = els(spread.pages);
    var all = els(spread.pageItems);
    var out = [];
    for (var i = 0; i < all.length; i++) {
      var it = all[i];
      var pp = null; try { pp = it.parentPage; } catch (e) {}
      if (pp) { if (pp.id === page.id) out.push(it); continue; }
      if (pages.length === 1) { out.push(it); continue; }
      var gb = it.geometricBounds, cx = (gb[1] + gb[3]) / 2;
      var spine = pages[0].bounds[3];
      var leftSide = cx < spine;
      if ((page.id === pages[0].id) === leftSide) out.push(it);
    }
    return out;
  }

  function pageInfo(page) {
    var mp = page.marginPreferences, pb = page.bounds;
    var its = itemsOf(page), sigs = [], pbItems = 0, offRight = 0, offLeft = 0;
    for (var i = 0; i < its.length; i++) {
      sigs.push(sig(page, its[i]));
      if (isOnPasteboard(its[i])) {
        pbItems++;
        var gb = its[i].geometricBounds;
        if (gb[1] >= pb[3]) offRight++;
        if (gb[3] <= pb[1]) offLeft++;
      }
    }
    sigs.sort();
    var master = '(none)'; try { if (page.appliedMaster) master = page.appliedMaster.name; } catch (e) {}
    return {
      name: page.name, side: String(page.side), master: master,
      size: [r(pb[2] - pb[0]), r(pb[3] - pb[1])],
      margins: [r(mp.top), r(mp.bottom), r(mp.left), r(mp.right)], columns: mp.columnCount, gutter: r(mp.columnGutter),
      items: its.length, pasteboardItems: pbItems, pasteboardRightOfPage: offRight, pasteboardLeftOfPage: offLeft,
      sigs: sigs
    };
  }

  // Measure in spread coordinates. With the page files' own PAGE_ORIGIN, an
  // item's bounds are relative to its page but page.bounds is not, so the
  // right-hand page of a spread measures one page width out.
  function withSpreadOrigin(doc, fn) {
    var vp = doc.viewPreferences, was = vp.rulerOrigin;
    vp.rulerOrigin = RulerOrigin.SPREAD_ORIGIN;
    try { return fn(); } finally { vp.rulerOrigin = was; }
  }
  function sectionsOf(doc) {
    var out = [], S = els(doc.sections);
    for (var i = 0; i < S.length; i++) {
      var s = S[i], o = {};
      try { o.start = s.continueNumbering ? 'continue' : s.pageNumberStart; } catch (e) {}
      try { o.prefix = s.sectionPrefix; o.includePrefix = s.includeSectionPrefix; } catch (e) {}
      try { o.marker = s.marker; } catch (e) {}
      try { o.style = String(s.pageNumberStyle); } catch (e) {}
      try { o.firstPage = s.pageStart.name; } catch (e) {}
      out.push(o);
    }
    return out;
  }
  function docInfo(doc) { return withSpreadOrigin(doc, function () { return docInfoRaw(doc); }); }
  function docInfoRaw(doc) {
    var dp = doc.documentPreferences, i;
    var layers = [], masters = [], vars = [], threaded = 0, links = { total: 0, ok: 0, other: [] };
    var L = els(doc.layers); for (i = 0; i < L.length; i++) layers.push(L[i].name + (L[i].locked ? '(locked)' : '') + (L[i].visible ? '' : '(hidden)'));
    var M = els(doc.masterSpreads); for (i = 0; i < M.length; i++) masters.push(M[i].name + ':' + M[i].pages.length);
    var V = els(doc.textVariables);
    for (i = 0; i < V.length; i++) {
      try { if (V[i].variableType === VariableTypes.CUSTOM_TEXT_TYPE) vars.push(V[i].name + '=' + V[i].variableOptions.contents); } catch (e) {}
    }
    var S = els(doc.stories); for (i = 0; i < S.length; i++) { try { if (S[i].textContainers.length > 1) threaded++; } catch (e) {} }
    var K = els(doc.links);
    for (i = 0; i < K.length; i++) {
      links.total++;
      if (K[i].status === LinkStatus.NORMAL) links.ok++; else links.other.push(K[i].name + ':' + String(K[i].status));
    }
    var pages = els(doc.pages), pinfo = [];
    for (i = 0; i < pages.length; i++) pinfo.push(pageInfo(pages[i]));
    var spreads = els(doc.spreads), shape = [];
    for (i = 0; i < spreads.length; i++) shape.push(spreads[i].pages.length);
    var counts = {};
    try { counts.paragraphStyles = doc.allParagraphStyles.length; } catch (e) {}
    try { counts.characterStyles = doc.allCharacterStyles.length; } catch (e) {}
    try { counts.objectStyles = doc.allObjectStyles.length; } catch (e) {}
    try { counts.swatches = doc.swatches.length; } catch (e) {}
    var zp = doc.zeroPoint;
    return {
      name: doc.name, facingPages: dp.facingPages, pageSize: [r(dp.pageHeight), r(dp.pageWidth)],
      spreads: shape, zeroPoint: [r(zp[0]), r(zp[1])],
      folioLabel: doc.extractLabel('wvnews-folio'), dateLabel: doc.extractLabel('wvnews-edition-date'),
      sections: sectionsOf(doc), counts: counts,
      layers: layers, masters: masters, textVariables: vars, threadedStories: threaded, links: links,
      pages: pinfo
    };
  }

  // Multiset difference of two sorted signature lists.
  function compareSigs(a, b) {
    var i = 0, j = 0, same = 0, onlyA = [], onlyB = [];
    while (i < a.length || j < b.length) {
      if (i < a.length && j < b.length && a[i] === b[j]) { same++; i++; j++; }
      else if (j >= b.length || (i < a.length && a[i] < b[j])) { onlyA.push(a[i]); i++; }
      else { onlyB.push(b[j]); j++; }
    }
    return { same: same, onlyOriginal: onlyA.slice(0, 12), onlyNew: onlyB.slice(0, 12), missing: onlyA.length, extra: onlyB.length };
  }
  function comparePage(orig, now_) {
    return {
      itemsMatch: compareSigs(orig.sigs, now_.sigs),
      sizeSame: orig.size.join() === now_.size.join(),
      marginsOriginal: orig.margins, marginsNow: now_.margins, marginsSame: orig.margins.join() === now_.margins.join(),
      columnsSame: orig.columns === now_.columns && orig.gutter === now_.gutter,
      masterOriginal: orig.master, masterNow: now_.master,
      sideOriginal: orig.side, sideNow: now_.side
    };
  }
  function strip(info) { // the report keeps signatures only where they differ
    var c = {}; for (var k in info) if (info.hasOwnProperty(k) && k !== 'pages') c[k] = info[k];
    c.pages = [];
    for (var i = 0; i < info.pages.length; i++) {
      var p = {}; for (var k2 in info.pages[i]) if (info.pages[i].hasOwnProperty(k2) && k2 !== 'sigs') p[k2] = info.pages[i][k2];
      c.pages.push(p);
    }
    return c;
  }
  function unlockLayers(doc) {
    var was = [], L = els(doc.layers);
    for (var i = 0; i < L.length; i++) { was.push(L[i].locked); L[i].locked = false; }
    return function restore() { for (var j = 0; j < L.length; j++) L[j].locked = was[j]; };
  }

  // ── run ──────────────────────────────────────────────────────────────
  var prevUnits = app.scriptPreferences.measurementUnit;
  var prevUI = app.scriptPreferences.userInteractionLevel;
  app.scriptPreferences.measurementUnit = MeasurementUnits.POINTS;
  app.scriptPreferences.userInteractionLevel = UserInteractionLevels.NEVER_INTERACT;

  try {
    var leftPath = IN + '/spike-' + LF + '.indd', rightPath = IN + '/spike-' + RF + '.indd';
    var Ld = step('open originals', function () { return openHidden(leftPath); });
    var Rd = openHidden(rightPath);
    var oL = docInfo(Ld), oR = docInfo(Rd);
    report.originals[LF] = strip(oL);
    report.originals[RF] = strip(oR);
    var leftNum = parseInt(String(LF).replace(/^[A-Za-z]+/, ''), 10);

    // ── Assembly ──
    // Two pages that arrive as two spreads are put on one.
    function forceOneSpread(doc) {
      if (doc.spreads.length === 1) return false;
      doc.spreads.item(0).allowPageShuffle = false;
      doc.pages.item(1).move(LocationOptions.AFTER, doc.pages.item(0));
      return true;
    }
    // Pasteboard items belong to no page, so trimming a page never drops them:
    // each is tagged with its page (and where it sat) before assembly.
    var PB_KEY = 'wvnews.spread.pb';
    function pasteboardItems(doc) {
      var out = [], all = els(doc.spreads.item(0).pageItems);
      for (var i = 0; i < all.length; i++) { var pp = null; try { pp = all[i].parentPage; } catch (e) {} if (!pp) out.push(all[i]); }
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
    // A: a new facing document with both page spreads duplicated in.
    function assembleNew(path) {
      tagPasteboard(Ld, LF); tagPasteboard(Rd, RF);
      var sp = app.documents.add(false); opened.push(sp);
      var dp = sp.documentPreferences;
      dp.facingPages = true;
      dp.pagesPerDocument = 1;
      dp.pageHeight = Ld.documentPreferences.pageHeight;
      dp.pageWidth = Ld.documentPreferences.pageWidth;
      var sec = sp.sections.item(0);
      sec.continueNumbering = false;
      sec.pageNumberStart = leftNum;
      Ld.spreads.item(0).duplicate(LocationOptions.AT_END, sp);
      Rd.spreads.item(0).duplicate(LocationOptions.AT_END, sp);
      sp.pages.item(0).remove();
      report.verdicts.newShapeBeforeFix = docInfo(sp).spreads;
      forceOneSpread(sp);
      sp.save(File(path));
      return sp;
    }
    // B: a copy of the left page file, with the right page's spread duplicated in.
    function assembleConvert(path, lSrcPath, rDoc) {
      copyFile(lSrcPath || leftPath, path);
      var cv = openHidden(path);
      tagPasteboard(cv, LF); tagPasteboard(rDoc || Rd, RF);
      cv.documentPreferences.facingPages = true;
      (rDoc || Rd).spreads.item(0).duplicate(LocationOptions.AT_END, cv);
      if (!rDoc) report.verdicts.convertShapeBeforeFix = docInfo(cv).spreads;
      forceOneSpread(cv);
      cv.save();
      return cv;
    }
    function judgeAssembly(info) {
      return {
        oneSpread: info.spreads.length === 1 && info.spreads[0] === 2,
        left: info.pages[0] ? comparePage(oL.pages[0], info.pages[0]) : null,
        right: info.pages[1] ? comparePage(oR.pages[0], info.pages[1]) : null
      };
    }
    var pathA = OUT + '/spread-' + TAG + '-new.indd', pathB = OUT + '/spread-' + TAG + '-convert.indd';
    var spA = step('assemble A (new facing doc)', function () { return assembleNew(pathA); });
    var spB = step('assemble B (convert left copy)', function () { return assembleConvert(pathB); });
    if (spA) { var aInfo = docInfo(spA); report.assembledA = strip(aInfo); report.verdicts.assembledA = judgeAssembly(aInfo); }
    if (spB) { var bInfo = docInfo(spB); report.assembledB = strip(bInfo); report.verdicts.assembledB = judgeAssembly(bInfo); }

    // ── Split: trim a copy of the spread to one page, duplicate that spread into
    // the untouched original, drop the original's own page. Then items that cross
    // the spine from the other page are copied in, so they print on both pages. ──
    function spine(doc) { return doc.pages.item(0).bounds[3]; }
    function straddlersFrom(sp, idx) { // items parented to the OTHER page that reach onto page idx
      var out = [], other = sp.pages.item(1 - idx), x = spine(sp), all = els(sp.spreads.item(0).pageItems);
      for (var i = 0; i < all.length; i++) {
        var pp = null; try { pp = all[i].parentPage; } catch (e) {}
        if (!pp || pp.id !== other.id) continue;
        var gb = all[i].geometricBounds;
        if (gb[1] < x && gb[3] > x) out.push(all[i]);
      }
      return out;
    }
    function split(spDoc, spPath, idx, origPath, outPath, copyStraddlers) {
      var tmpPath = OUT + '/tmp-split-' + TAG + '-' + idx + '.indd';
      copyFile(spPath, tmpPath);
      var t = openHidden(tmpPath);
      var mine = idx === 0 ? LF : RF, pbDropped = [];
      withSpreadOrigin(t, function () {
        var x = spine(t), P = pasteboardItems(t);
        for (var i = 0; i < P.length; i++) {
          var tag = P[i].extractLabel(PB_KEY), keep;
          if (tag) keep = tag.split('|')[0] === mine;
          else { var gb = P[i].geometricBounds, cx = (gb[1] + gb[3]) / 2; keep = idx === 0 ? cx < x : cx >= x; }
          if (!keep) { pbDropped.push(P[i].label || tag || 'untagged'); P[i].locked = false; P[i].remove(); }
        }
      });
      t.pages.item(1 - idx).remove();
      copyFile(origPath, outPath);
      var c = openHidden(outPath);
      t.spreads.item(0).duplicate(LocationOptions.AT_END, c);
      c.pages.item(0).remove();
      t.close(SaveOptions.NO);
      File(tmpPath).remove();
      var pbRestored = [];
      withSpreadOrigin(c, function () {
        var P = pasteboardItems(c), page = c.pages.item(0);
        for (var i = 0; i < P.length; i++) {
          var tag = P[i].extractLabel(PB_KEY);
          if (!tag) continue;
          var bits = tag.split('|'), rel = pageRel(page, P[i].geometricBounds);
          var dx = Number(bits[1]) - rel[1], dy = Number(bits[2]) - rel[0];
          if (Math.abs(dx) > 0.01 || Math.abs(dy) > 0.01) { P[i].move(undefined, [dx, dy]); pbRestored.push((P[i].label || 'item') + ' moved back ' + r(dx) + ',' + r(dy)); }
          P[i].insertLabel(PB_KEY, '');
        }
      });
      var copied = [];
      if (copyStraddlers) {
        withSpreadOrigin(spDoc, function () { withSpreadOrigin(c, function () {
          var page = spDoc.pages.item(idx), pb = page.bounds, cp = c.pages.item(0), cpb = cp.bounds;
          var restore = unlockLayers(spDoc), S = straddlersFrom(spDoc, idx);
          for (var j = 0; j < S.length; j++) {
            var gb = S[j].geometricBounds;
            var d = S[j].duplicate(cp);
            var ngb = d.geometricBounds;
            d.move(undefined, [(cpb[1] + (gb[1] - pb[1])) - ngb[1], (cpb[0] + (gb[0] - pb[0])) - ngb[0]]);
            var on = 'pasteboard'; try { if (d.parentPage) on = d.parentPage.name; } catch (e) {}
            copied.push((S[j].label || S[j].constructor.name) + ' -> parentPage ' + on);
          }
          restore();
        }); });
      }
      c.save();
      return { doc: c, straddlersCopied: copied, pasteboardDropped: pbDropped, pasteboardMovedBack: pbRestored };
    }
    function judgeSplit(res, orig) {
      if (!res) return null;
      var info = docInfo(res.doc);
      return {
        facingPagesSame: info.facingPages === orig.facingPages,
        pages: info.pages.length,
        zeroPointSame: info.zeroPoint.join() === orig.zeroPoint.join(),
        sectionsSame: json(info.sections) === json(orig.sections),
        sectionsNow: info.sections,
        countsSame: json(info.counts) === json(orig.counts),
        folioLabelSame: info.folioLabel === orig.folioLabel,
        dateLabelSame: info.dateLabel === orig.dateLabel,
        layersSame: info.layers.join() === orig.layers.join(),
        mastersSame: info.masters.join() === orig.masters.join(),
        textVariablesSame: info.textVariables.join() === orig.textVariables.join(),
        threadedOriginal: orig.threadedStories, threadedNow: info.threadedStories,
        linksOriginal: orig.links, linksNow: info.links,
        page: info.pages[0] ? comparePage(orig.pages[0], info.pages[0]) : null,
        pasteboardDropped: res.pasteboardDropped, pasteboardMovedBack: res.pasteboardMovedBack
      };
    }
    // Round trip with no edits, from each assembly.
    var trips = [['A', spA, pathA], ['B', spB, pathB]];
    report.verdicts.roundTrip = {};
    for (var tI = 0; tI < trips.length; tI++) {
      if (!trips[tI][1]) continue;
      var nm = trips[tI][0], sd = trips[tI][1], sp_ = trips[tI][2];
      var sL = step('round trip ' + nm + ' left', function () { return split(sd, sp_, 0, leftPath, OUT + '/rt' + nm + '-' + LF + '.indd', true); });
      var sR = step('round trip ' + nm + ' right', function () { return split(sd, sp_, 1, rightPath, OUT + '/rt' + nm + '-' + RF + '.indd', true); });
      report.verdicts.roundTrip[nm] = { left: judgeSplit(sL, oL), right: judgeSplit(sR, oR) };
    }

    // ── Pasteboard: items beside each page, through assembly and split ──
    report.pasteboard = step('pasteboard test', function () {
      var pl = OUT + '/pb-src-' + LF + '.indd', pr = OUT + '/pb-src-' + RF + '.indd';
      copyFile(leftPath, pl); copyFile(rightPath, pr);
      var dl = openHidden(pl), dr = openHidden(pr);
      function addPb(doc, f) {
        withSpreadOrigin(doc, function () {
          var b = doc.pages.item(0).bounds, sp = doc.spreads.item(0);
          var a = sp.rectangles.add({ geometricBounds: [b[0] + 100, b[1] - 200, b[0] + 200, b[1] - 100] }); a.label = 'spike-pb-' + f + '-outside-left';
          var c = sp.rectangles.add({ geometricBounds: [b[0] + 300, b[3] + 100, b[0] + 400, b[3] + 200] }); c.label = 'spike-pb-' + f + '-outside-right';
        });
        doc.save();
      }
      addPb(dl, LF); addPb(dr, RF);
      var res = { before: { left: labelled(dl, 'spike-pb-'), right: labelled(dr, 'spike-pb-') } };
      var spPath = OUT + '/pb-spread-' + TAG + '.indd';
      var sp = assembleConvert(spPath, pl, dr);
      forceOneSpread(sp); sp.save();
      res.inSpread = labelled(sp, 'spike-pb-');
      var sL = split(sp, spPath, 0, pl, OUT + '/pb-out-' + LF + '.indd', true);
      var sR = split(sp, spPath, 1, pr, OUT + '/pb-out-' + RF + '.indd', true);
      res.after = { left: labelled(sL.doc, 'spike-pb-'), right: labelled(sR.doc, 'spike-pb-') };
      res.dropped = { left: sL.pasteboardDropped, right: sR.pasteboardDropped };
      res.movedBack = { left: sL.pasteboardMovedBack, right: sR.pasteboardMovedBack };
      var leftover = 0, docs = [sL.doc, sR.doc];
      for (var i = 0; i < docs.length; i++) { var P = pasteboardItems(docs[i]); for (var j = 0; j < P.length; j++) if (P[j].extractLabel(PB_KEY)) leftover++; }
      res.tagsLeftInPageFiles = leftover;
      return res;
    });

    // ── Coordinates on the right-hand page, under each ruler origin (on B, which
    // keeps the page file's own ruler and zero point) ──
    if (spB) {
      report.coordinates = step('coordinates', function () {
        var res = { fileRulerOrigin: String(spB.viewPreferences.rulerOrigin), zeroPoint: [r(spB.zeroPoint[0]), r(spB.zeroPoint[1])] };
        var was = spB.viewPreferences.rulerOrigin, right = spB.pages.item(1);
        var origins = [['page', RulerOrigin.PAGE_ORIGIN], ['spread', RulerOrigin.SPREAD_ORIGIN]];
        function where(it) {
          var on = 'pasteboard'; try { if (it.parentPage) on = it.parentPage.name; } catch (e) {}
          var rel = withSpreadOrigin(spB, function () { return pageRel(right, it.geometricBounds); });
          return on + ' at ' + rel[1] + ',' + rel[0] + ' (x,y from the right page top-left)';
        }
        for (var i = 0; i < origins.length; i++) {
          spB.viewPreferences.rulerOrigin = origins[i][1];
          var o = {}, b = right.bounds;
          o.rightPageBounds = [r(b[0]), r(b[1]), r(b[2]), r(b[3])];
          var lit = right.rectangles.add({ geometricBounds: [72, 72, 144, 144] });
          o.literal72 = where(lit); lit.remove();
          var rel = right.rectangles.add({ geometricBounds: [b[0] + 72, b[1] + 72, b[0] + 144, b[1] + 144] });
          o.pageBoundsPlus72 = where(rel); rel.remove();
          var mp = right.marginPreferences;
          o.marginLiteral = '[' + r(mp.left) + ',' + r(mp.top) + ']';
          if (SNIPPET && File(SNIPPET).exists) {
            try {
              var placed = right.place(File(SNIPPET), [72, 72]);
              var arr = placed instanceof Array ? placed : [placed], lands = [];
              for (var j = 0; j < arr.length; j++) { try { lands.push(where(arr[j])); } catch (e) { lands.push('?'); } try { arr[j].remove(); } catch (e) {} }
              o.snippetAt72 = lands;
            } catch (e) { o.snippetError = String(e); }
          }
          res[origins[i][0]] = o;
        }
        spB.viewPreferences.rulerOrigin = was;
        return res;
      });
    }

    // ── Edits (§5 step 3): real work in the spread, then check in ──
    function crossPageThreads(doc) {
      var out = [], S = els(doc.stories);
      for (var i = 0; i < S.length; i++) {
        var seen = {}, n = 0, T = els(S[i].textContainers);
        for (var j = 0; j < T.length; j++) {
          var k = 'pasteboard'; try { if (T[j].parentPage) k = T[j].parentPage.name; } catch (e) {}
          if (!seen[k]) { seen[k] = 1; n++; }
        }
        if (n > 1) out.push(String(S[i].contents).slice(0, 40));
      }
      return out;
    }
    function labelled(doc, prefix) {
      return withSpreadOrigin(doc, function () {
        var out = [], all = els(doc.allPageItems);
        for (var i = 0; i < all.length; i++) {
          var l = ''; try { l = all[i].label; } catch (e) {}
          if (l && l.indexOf(prefix) === 0) {
            var p = null; try { p = all[i].parentPage; } catch (e) {}
            var rel = pageRel(p || doc.pages.item(0), all[i].geometricBounds);
            var chars = null; try { if (all[i] instanceof TextFrame) chars = all[i].contents; } catch (e) {}
            out.push(l + ' @' + (p ? p.name : 'pasteboard') + ' x' + rel[1] + '..' + rel[3] + (chars !== null ? ' "' + chars + '"' : ''));
          }
        }
        out.sort();
        return out;
      });
    }
    if (spB) {
      var editPath = OUT + '/spread-' + TAG + '-edited.indd';
      report.edits = step('edit test (on B)', function () {
        copyFile(pathB, editPath);
        var E = openHidden(editPath);
        var res = {};
        withSpreadOrigin(E, function () {
          var lp = E.pages.item(0), rp = E.pages.item(1), lb = lp.bounds, rb = rp.bounds;
          var rItems = itemsOf(rp);
          if (rItems.length) { res.moved = sig(rp, rItems[0]); rItems[0].move(undefined, [36, 0]); }
          var tf = lp.textFrames.add({ geometricBounds: [lb[0] + 100, lb[1] + 100, lb[0] + 160, lb[1] + 300] });
          tf.contents = 'SPIKE EDIT on the left page'; tf.label = 'spike-edit-left';
          var s1 = lp.rectangles.add({ geometricBounds: [lb[0] + 400, lb[3] - 100, lb[0] + 460, lb[3] + 60] });
          s1.label = 'spike-straddler-mostly-left';
          var s2 = rp.rectangles.add({ geometricBounds: [rb[0] + 600, rb[1] - 60, rb[0] + 660, rb[1] + 100] });
          s2.label = 'spike-straddler-mostly-right';
          var t1 = lp.textFrames.add({ geometricBounds: [lb[0] + 500, lb[1] + 100, lb[0] + 530, lb[1] + 300] });
          t1.label = 'spike-thread-1';
          var t2 = rp.textFrames.add({ geometricBounds: [rb[0] + 500, rb[1] + 100, rb[0] + 530, rb[1] + 300] });
          t2.label = 'spike-thread-2';
          t1.nextTextFrame = t2;
          t1.parentStory.contents = 'Threaded across the gutter. This sentence is long enough to spill from the first frame into the second frame on the facing page.';
          // a story threaded within the right page only: must survive as a thread
          var r1 = rp.textFrames.add({ geometricBounds: [rb[0] + 300, rb[1] + 400, rb[0] + 330, rb[1] + 600] });
          r1.label = 'spike-rthread-1';
          var r2 = rp.textFrames.add({ geometricBounds: [rb[0] + 340, rb[1] + 400, rb[0] + 370, rb[1] + 600] });
          r2.label = 'spike-rthread-2';
          r1.nextTextFrame = r2;
          r1.parentStory.contents = 'Threaded within the right page. This sentence is long enough to run from one frame into the next one below it.';
        });
        res.crossPageThreadsDetected = crossPageThreads(E);
        res.inSpread = labelled(E, 'spike-');
        E.save();
        var sL = split(E, editPath, 0, leftPath, OUT + '/edited-' + LF + '.indd', true);
        var sR = split(E, editPath, 1, rightPath, OUT + '/edited-' + RF + '.indd', true);
        var iL = docInfo(sL.doc), iR = docInfo(sR.doc);
        res.left = { labelled: labelled(sL.doc, 'spike-'), straddlersCopied: sL.straddlersCopied, vsOriginal: compareSigs(oL.pages[0].sigs, iL.pages[0].sigs), threaded: iL.threadedStories };
        res.right = { labelled: labelled(sR.doc, 'spike-'), straddlersCopied: sR.straddlersCopied, vsOriginal: compareSigs(oR.pages[0].sigs, iR.pages[0].sigs), threaded: iR.threadedStories };
        return res;
      });
    }

    // ── Folio: page-number markers and text-variable instances ──
    function markers(doc) {
      // Leave the user's Find/Change as it was.
      var keepFind = app.findGrepPreferences.findWhat, keepMasters = app.findChangeGrepOptions.includeMasterPages;
      app.findGrepPreferences = NothingEnum.NOTHING;
      app.findChangeGrepOptions.includeMasterPages = true;
      app.findGrepPreferences.findWhat = '~#';
      var hits;
      try { hits = doc.findGrep(); } finally {
        app.findGrepPreferences = NothingEnum.NOTHING;
        app.findGrepPreferences.findWhat = keepFind;
        app.findChangeGrepOptions.includeMasterPages = keepMasters;
      }
      var where = {};
      for (var i = 0; i < hits.length; i++) {
        var k = '?';
        try { var tf = hits[i].parentTextFrames[0]; var pp = tf.parentPage; k = pp ? (pp.parent instanceof MasterSpread ? 'master ' + pp.parent.name : 'page ' + pp.name) : 'pasteboard'; } catch (e) {}
        where[k] = (where[k] || 0) + 1;
      }
      var inst = {}, S = els(doc.stories);
      for (var s = 0; s < S.length; s++) {
        var T = els(S[s].textVariableInstances);
        for (var t = 0; t < T.length; t++) {
          var n = '?'; try { n = T[t].associatedTextVariable.name; } catch (e) {}
          inst[n] = (inst[n] || 0) + 1;
        }
      }
      var shown = [], P = els(doc.pages);
      for (var p = 0; p < P.length; p++) { try { shown.push(P[p].name + '=' + P[p].appliedSection.name + '/' + P[p].documentOffset); } catch (e) {} }
      return { autoPageNumberMarkers: where, textVariableInstances: inst, pages: shown };
    }
    report.folio = step('folio check', function () {
      return { left: markers(Ld), right: markers(Rd), spreadA: spA ? markers(spA) : null, spreadB: spB ? markers(spB) : null };
    });
  } catch (e) {
    report.fatal = String(e) + (e.line ? ' @line ' + e.line : '');
  } finally {
    for (var i = opened.length - 1; i >= 0; i--) {
      try { if (opened[i].isValid) opened[i].close(SaveOptions.NO); } catch (e) {}
    }
    app.scriptPreferences.measurementUnit = prevUnits;
    app.scriptPreferences.userInteractionLevel = prevUI;
  }
  report.openDocumentsAfter = app.documents.length;
  $.global.__spikeReport = json(report);
})();

$.global.__spikeReport;
