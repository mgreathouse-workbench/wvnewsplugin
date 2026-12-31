// Pages: checking out, checking in, building, and keeping locks alive.
//
// Everything here that changed the old controller's behaviour has a reason in
// the version history; the short form:
//
//   * check-in reads the saved file when the window is already closed (#29)
//   * closing a page's window checks it in by itself, if enabled (#30)
//   * held pages keep their heartbeat across a panel reload (#31)
//   * a build re-reads the edition first — the Page Grid is a separate app (#12)
//   * a build closes the page's window BEFORE it saves over the file (#19)
//   * a build retires the operator's superseded copy afterwards (#16)
//
// New here: the background work (heartbeat, close sweep) never runs while a
// user action is running, and never repaints unless something changed.
//
// Spreads (DESIGN-spread-documents.md): a facing pair such as A2|A3 can be
// open as ONE InDesign document, and so can a whole edition of a paper made
// as one document, such as YBB (§10). Here both are a "spread": a run of
// pages open together, a pair being a run of two. On the website they stay
// separate pages, each with its own lock, file and versions; only this panel
// knows they are open together. Each page keeps an ordinary check-out record,
// marked with the spread it belongs to, and the spread has a record of its
// own. The page records' files are the untouched downloads the split rebuilds
// from, so nothing here may upload one of them or download over it while the
// spread holds it: every single-page path below refuses a spread's page, or
// hands it to the spread.

const PHASE = {
  checkout: 'locking the page',
  create: 'opening the template',
  download: 'downloading the snippet',
  place: 'placing content',
  save: 'checking in',
};
// Build's Details lines that say something on the page will not print as
// meant: text cut off or hidden, a jump with one end missing, ads off the
// grid. Not MASTER GUESSED or NO SNIPPET ASSIGNED, which are the record.
const PRINT_WARNING = /^(JUMP [A-Z ]+|HEADLINE CUT OFF|HEADLINE MADE SMALLER|SNIPPET FAILED TO LAND|NO AD WELLS BUILT) — /;
const HEARTBEAT_MS = 5 * 60 * 1000;   // server lock TTL is 90 minutes
const SWEEP_MS = 10 * 1000;
const SAFETY_COPY_MS = 10 * 60 * 1000;
// Looked at every minute, so a copy put off (the panel busy, a dialog open)
// is a minute late and not ten.
const SAFETY_CHECK_MS = 60 * 1000;

function createPages(ctx) {
  const { store, run, api, id, fmt, persist, fail, host, spreadPairs, prefs, heldDisk } = ctx;

  // ── Check-out records ─────────────────────────────────────────────
  //
  // Kept on the global so a panel reload does not forget which pages are open,
  // and on disk (app.js heldDisk) so InDesign quitting or crashing does not
  // either. Keyed `<editionId>::<folio>`. `version` is the version opened, so
  // a lock that ran out is only taken back if the page has not moved on.

  const key = (editionId, folio) => `${editionId}::${folio}`;
  const held = () => Object.values(store.state.checkouts || {});
  const heldFor = (editionId) => held().filter((c) => c.editionId === editionId);
  const recordFor = (editionId, folio) => (store.state.checkouts || {})[key(editionId, folio)] || null;

  function save() {
    if (heldDisk) heldDisk.write({ checkouts: store.state.checkouts || {}, spreads: store.state.spreads || {} });
  }
  function keep(co) {
    const checkouts = { ...store.state.checkouts, [key(co.editionId, co.folio)]: co };
    persist.checkouts = checkouts;
    store.set({ checkouts });
    save();
  }
  function forget(editionId, folio) {
    const checkouts = { ...store.state.checkouts };
    delete checkouts[key(editionId, folio)];
    persist.checkouts = checkouts;
    store.set({ checkouts });
    save();
    if (!Object.keys(checkouts).length) stopTimers();
  }
  function setPageFile(folio, page) {
    if (!page) return;
    store.set({ pageFiles: { ...store.state.pageFiles, [folio]: page } });
  }

  // ── Spread records ────────────────────────────────────────────────
  //
  // Kept on the global beside the check-outs, keyed `<editionId>::A2-A3`:
  //   { editionId, key: 'A2-A3', kind: 'pair', folios: ['A2', 'A3'],
  //     facings: [['A2', 'A3']], tempPath, fileName,
  //     files: { A2: 'wv_…_A2.indd', A3: … }, versions: { A2: 6, A3: 4 },
  //     landed: { A2: 7 }, openedAt }
  // A whole edition is kind 'edition', key 'A1-A12', with every folio in
  // edition order and `facings` [['A1'], ['A2', 'A3'], …, ['A12']].
  // `files` are the pages' own temp files, which the split rebuilds. `landed`
  // holds the pages already checked in from it, so after a failed upload,
  // Check In again sends only the pages that are not in yet.

  const allSpreads = () => store.state.spreads || {};
  const spreadsFor = (editionId) => Object.values(allSpreads()).filter((sp) => sp.editionId === editionId);
  const spreadRecord = (editionId, spreadKey) => allSpreads()[key(editionId, spreadKey)] || null;
  const spreadLabel = (sp) => `${sp.folios[0]}–${sp.folios[sp.folios.length - 1]}`;
  // How messages name it: "the A2–A3 spread", "the A1–A12 document".
  const spreadNoun = (sp) => (sp.kind === 'edition' ? 'document' : 'spread');
  const spreadName = (sp) => `the ${spreadLabel(sp)} ${spreadNoun(sp)}`;

  // The spread a page record belongs to. A page marked for a spread whose
  // record is missing still counts as in it: the guards below must fail safe,
  // because that page's file is the untouched download. Its pages are the
  // ones still marked for it.
  function spreadOf(co) {
    if (!co || !co.spread) return null;
    const sp = spreadRecord(co.editionId, co.spread);
    if (sp) return sp;
    const marked = heldFor(co.editionId).filter((c) => c.spread === co.spread).map((c) => c.folio);
    const folios = marked.length > 1 ? marked.sort(fmt.compareFolio) : String(co.spread).split('-');
    return { editionId: co.editionId, key: co.spread, kind: folios.length > 2 ? 'edition' : 'pair', folios, missing: true };
  }

  // A spread named by its key ('A2-A3') or by any of its pages.
  function findSpread(editionId, ref) {
    return spreadRecord(editionId, ref)
      || spreadsFor(editionId).find((sp) => sp.folios.includes(ref))
      || null;
  }

  function keepSpread(sp) {
    const spreads = { ...allSpreads(), [key(sp.editionId, sp.key)]: sp };
    persist.spreads = spreads;
    store.set({ spreads });
    save();
  }
  function forgetSpread(editionId, spreadKey) {
    const spreads = { ...allSpreads() };
    delete spreads[key(editionId, spreadKey)];
    persist.spreads = spreads;
    store.set({ spreads });
    save();
  }

  // Give up on a spread that can no longer be checked in (a lock is gone),
  // after it has been split. Any page still held becomes an ordinary
  // check-out whose file is its half of the spread, with the changes made
  // there, so Check In on it sends them. `splitFrom` keeps the close sweep
  // off it: whether to send it is the operator's call. → the folios still held.
  function releaseSpread(sp) {
    forgetSpread(sp.editionId, sp.key);
    const still = [];
    for (const folio of sp.folios) {
      const co = recordFor(sp.editionId, folio);
      if (!co) continue;
      const single = { ...co, splitFrom: sp.key };
      delete single.spread;
      keep(single);
      still.push(folio);
    }
    return still;
  }

  // A build, a rebuild or Paginate on a spread's page would act on the
  // untouched download, so they wait until the spread is checked in.
  function refuseSpreadPages(editionId, folios, what, why = '') {
    const hit = [];
    for (const f of folios) {
      const sp = spreadOf(recordFor(editionId, f));
      if (sp && !hit.some((h) => h.key === sp.key)) hit.push(sp);
    }
    if (!hit.length) return;
    const names = listOf(hit.map(spreadLabel));
    const many = hit.length > 1;
    const as = hit.every((h) => h.kind === 'edition') ? 'one document' : (many ? 'spreads' : 'a spread');
    throw fail(`${names} ${many ? 'are' : 'is'} open as ${as}${why}. Check ${many ? 'them' : 'it'} in first, then ${what}.`);
  }

  // 'A2', 'A2 and A3', 'A2, A3 and A4'.
  function listOf(items) {
    const list = items.map(String);
    return list.length < 2 ? (list[0] || '') : `${list.slice(0, -1).join(', ')} and ${list[list.length - 1]}`;
  }

  function currentEdition() {
    const ed = store.state.edition;
    if (!ed) throw fail('Choose an edition first.');
    return ed;
  }

  async function refreshFiles() {
    const ed = store.state.edition;
    if (!ed) return;
    store.set({ pageFilesLoading: true });
    try {
      const rows = await api.listEditionPages(ed.id);
      store.set({ pageFiles: Object.fromEntries((rows || []).map((r) => [r.folio, r])), pageFilesLoaded: true });
      refreshOpenDocs();
    } catch (err) {
      store.set({ pageFilesLoaded: false, message: { kind: 'error', text: `Could not load page status: ${err.message}` } });
    } finally {
      store.set({ pageFilesLoading: false });
    }
  }

  // Which page windows are open, for the "Open in InDesign / Window closed"
  // line. Asked of InDesign here, never from inside a render.
  function refreshOpenDocs() {
    let names = [];
    try { names = id.openDocumentNames(); } catch { return; }
    let front = '';
    const ed = store.state.edition;
    if (ed && names.length) {
      try {
        const name = String(id.activeDocument().name || '');
        const prefix = fmt.pageFileName(ed.id, '').replace(/\.indd$/, '');
        if (name.indexOf(prefix) === 0 && /\.indd$/.test(name)) front = name.slice(prefix.length, -'.indd'.length);
      } catch { /* nothing in front */ }
    }
    const prev = store.state.openDocs || [];
    const same = prev.length === names.length && prev.every((n) => names.includes(n));
    if (!same || front !== (store.state.frontFolio || '')) store.set({ openDocs: names, frontFolio: front });
  }

  // Nothing new is opened or built on an old plugin (features/updates.js).
  function requireCurrent() { if (ctx.updates) ctx.updates.requireCurrent(); }

  // ── The latest artwork, when a page opens ─────────────────────────
  //
  // Michael, 2026-12-31: opening a page from the panel brings in the ads and
  // photos that changed since (page-art.js has the rules). It never stops a
  // page from opening: what goes wrong is said, and the page is as it was.

  // A page someone signed off on in PageHound is not changed. An approval is
  // of the version that was looked at; what went to press has gone.
  function signedOff(page) {
    const s = page && page.signoff;
    if (!s) return false;
    return s.status === 'press' || (s.status === 'approved' && s.version === page.currentVersion);
  }

  const artSources = (ed) => ({
    stories: async () => {
      const budget = await api.fetchBudget(ed.siteId, ed.editionDate);
      return Object.fromEntries(((budget && budget.assets) || []).map((a) => [a.id, a]));
    },
    headers: async () => {
      const sh = await api.fetchSectionHeaders();
      return Object.fromEntries(((sh && sh.headers) || []).map((h) => [h.slug, h.url]));
    },
  });

  // `rec`: the check-out or spread record of a document just opened.
  // `pageOf`: { [folio]: the website's record of the page }.
  // → null, or { kind, text, details }
  async function freshen(ed, rec, folios, pageOf, progress = () => {}) {
    const name = folios.length > 1 ? 'these pages' : folios[0];
    try {
      const doc = id.findOpenDocByTempPath(rec.tempPath);
      if (!doc) return null;
      progress('checking for newer ads and photos');
      const holds = folios.filter((f) => signedOff(pageOf[f]));
      const r = await id.refreshOpenedDoc(doc, { editionId: ed.id, holds, ...artSources(ed) });
      // The System is told what is on the page once it is checked in: until
      // then the change is only in this window, and may be closed unsaved.
      // artBytes: the file's size before that, so a file later sent from disk
      // shows whether it was ever saved with the change in it.
      const artBytes = r.swapped.length ? await sizeOnDisk(rec.fileName) : null;
      for (const f of folios) {
        const co = recordFor(ed.id, f);
        const mine = r.swapped.filter((s) => folios.length < 2 || s.folio === f);
        if (co && mine.length) {
          keep({ ...co, artBytes, art: [...(co.art || []), ...mine.map((s) => ({
            assetId: s.assetId, pieceKey: s.pieceKey, frameLabel: s.frameLabel, siteId: ed.siteId, editionDate: ed.editionDate,
          }))] });
        }
      }
      const did = artDone(r);
      const text = [];
      if (did) text.push(`Brought in ${did}. Check in to save ${folios.length > 1 ? 'them' : 'it'}.`);
      if (r.waiting.length) {
        text.push(holds.length
          ? `${listOf(holds)} ${holds.length > 1 ? 'are' : 'is'} signed off, so newer artwork was left out: see Details. Refresh Artwork brings it in.`
          : `${fmt.plural(r.waiting.length, 'thing')} to check: see Details.`);
      }
      if (r.failed) text.push(`${fmt.plural(r.failed, 'picture')} could not be updated: see Details.`);
      if (!text.length) return null;
      const shown = r.details.filter((d) => !/: (still no approved artwork|artwork already placed)/.test(d));
      return {
        kind: r.waiting.length || r.failed ? 'warning' : 'success',
        text: text.join(' '),
        details: [...r.waiting.map((w) => `! ${w}`), ...shown].join('\n'),
      };
    } catch (err) {
      console.warn('[wvnews-print] artwork check failed:', err.message);
      return { kind: 'warning', text: `Could not check ${name} for newer ads and photos: ${err.message}`, details: '' };
    }
  }

  // "2 ads, 1 photo and 1 banner"; '' for nothing.
  function artDone(r) {
    return listOf([[r.replaced, 'ad'], [r.photos, 'photo'], [r.headers, 'banner']]
      .filter(([n]) => n).map(([n, what]) => fmt.plural(n, what)));
  }

  // A message with what `arts` have to say added to it.
  function withArt(result, arts) {
    const said = (arts || []).filter(Boolean);
    if (!said.length) return result;
    const base = typeof result === 'string' ? { kind: 'success', text: result } : result;
    return {
      ...base,
      kind: said.some((a) => a.kind === 'warning') ? 'warning' : base.kind,
      text: [base.text, ...said.map((a) => a.text)].join(' '),
      details: [base.details, ...said.map((a) => a.details)].filter(Boolean).join('\n'),
    };
  }

  async function sizeOnDisk(fileName) {
    try { return (await id.readPageBytes(fileName)).byteLength; } catch { return null; }
  }

  // Tell the System which orders' artwork went in with a page. → how many it
  // could not be told. `diskBytes`: the size of the file sent, when it was sent
  // from disk; one never saved since the artwork went in does not have it.
  async function recordArt(co, diskBytes = null) {
    if (diskBytes != null && diskBytes === co.artBytes) return 0;
    const seen = new Set();
    let untold = 0;
    for (const a of co.art || []) {
      if (seen.has(a.assetId)) continue;   // the insertion is the order's, not the piece's
      seen.add(a.assetId);
      try {
        await api.recordPlacement({
          assetId: a.assetId, siteId: a.siteId, editionDate: a.editionDate,
          pageAssignment: co.folio, documentName: fmt.pageFileName(co.editionId, co.folio), frameLabel: a.frameLabel, status: 'placed',
          ...(a.pieceKey ? { pieceKey: a.pieceKey } : {}),
        });
      } catch (err) {
        untold++;
        console.warn(`[wvnews-print] ${a.frameLabel}: checked in, but the System was not told: ${err.message}`);
      }
    }
    return untold;
  }

  // ── Open (check out) ──────────────────────────────────────────────

  const holderOf = (lock) => (lock && (lock.displayName || lock.email)) || 'someone else';

  // Lock, download, open. Used by the Open button and by auto-paginate.
  // → { blank, art }: `art` is freshen's.
  async function openPage(folio, progress = () => {}) {
    const ed = currentEdition();
    // Downloading would write over the file the spread is split from.
    const sp = spreadOf(recordFor(ed.id, folio));
    if (sp) throw fail(`${folio} is open in ${spreadName(sp)}.`);
    requireCurrent();
    progress('locking the page');
    let co;
    try {
      co = await api.checkoutPage({ editionId: ed.id, folio, host: host.hostname() });
    } catch (err) {
      if (err.statusCode === 423 && err.lock) {
        throw fail(`${folio} is open by ${holderOf(err.lock)}`
          + ` for another ${fmt.minutesLeft(err.lock.expiresAt)} min.`);
      }
      throw err;
    }
    return openWithCheckout(ed, folio, co, progress);
  }

  // The rest of opening one page, once its lock is held. Open Spread also
  // lands here when a spread cannot be made, with the bytes it already has.
  async function openWithCheckout(ed, folio, co, progress = () => {}, downloaded = null) {
    let opened;
    let blank = false;
    if (downloaded || co.downloadUrl) {
      let bytes = downloaded;
      if (!bytes) {
        progress('downloading the page');
        bytes = await api.fetchPageBinary(co.downloadUrl);
      }
      progress('opening it in InDesign');
      opened = await id.openDownloadedPage({ editionId: ed.id, folio, arrayBuffer: bytes });
    } else {
      opened = await id.createBlankPage({ editionId: ed.id, folio });
      blank = true;
    }
    keep({
      editionId: ed.id,
      folio,
      tempPath: opened.tempPath,
      fileName: opened.fileName,
      lock: co.page && co.page.lock,
      version: co.page ? co.page.currentVersion : null,
      openedAt: Date.now(),
      // Length of the file as downloaded. If it is unchanged when the window
      // closes, nothing was saved, and auto check-in adds no version.
      openedBytes: opened.bytes == null ? null : opened.bytes,
    });
    setPageFile(folio, co.page);
    startTimers();
    refreshOpenDocs();
    const art = blank ? null : await freshen(ed, recordFor(ed.id, folio), [folio], { [folio]: co.page }, progress);
    return { blank, art };
  }

  // A page of a paper made as one document opens with all the others
  // (decision 18): placed on its own, its liners run off the pasteboard.
  function open(folio) {
    const ed = store.state.edition;
    if (ed && spreadOf(recordFor(ed.id, folio))) { show(folio); return undefined; }
    if (spreadPairs.madeAsOneDocument(ed)) return openEdition();
    return run(`Opening ${folio}`, async ({ progress }) => {
      const { blank, art } = await openPage(folio, progress);
      return blank
        ? `${folio} opened as a blank page — this publication has no template yet, so your first check-in becomes v1.`
        : withArt(`${folio} is open in InDesign.`, [art]);
    });
  }

  // Bring an already-open page's window to the front. A page in a spread, or
  // the spread itself, brings the spread's window: its file is named for the
  // spread (wv_<edition>_A2-A3.indd), which is what bringPageToFront finds.
  function show(ref) {
    const ed = store.state.edition;
    if (!ed) return;
    const sp = spreadOf(recordFor(ed.id, ref)) || spreadRecord(ed.id, ref);
    if (sp) {
      if (!id.bringPageToFront(ed.id, sp.key)) {
        store.set({ message: { kind: 'error', text: `The ${spreadLabel(sp)} ${spreadNoun(sp)}'s window is closed. Use Reopen to open it again, or Check In to send what you saved.` } });
      }
      return;
    }
    if (!id.bringPageToFront(ed.id, ref)) {
      store.set({ message: { kind: 'error', text: `${ref}'s window is not open. Use Reopen to open the file you saved.` } });
    }
  }

  // Open the file you saved for a page or spread you still hold, once its
  // window has closed: InDesign quit or crashed, or you closed it with
  // automatic check-in off. Never a download, which would write over it. A
  // page whose file is gone from this Mac downloads again, under your lock.
  function reopen(ref) {
    const ed = store.state.edition;
    if (!ed) return undefined;
    const co = recordFor(ed.id, ref);
    const sp = spreadOf(co) || spreadRecord(ed.id, ref);
    if (!co && !sp) {
      store.set({ message: { kind: 'error', text: `${ref} is not checked out in this panel.` } });
      return undefined;
    }
    const name = sp ? spreadName(sp) : ref;
    return run(`Reopening ${sp ? spreadLabel(sp) : ref}`, async ({ progress }) => {
      if (sp && sp.missing) {
        throw fail(`This panel lost its record of ${name}, so it cannot reopen it. The locks run out by themselves.`);
      }
      const rec = sp || co;
      if (id.findOpenDocByTempPath(rec.tempPath)) {
        show(sp ? sp.key : ref);
        return { kind: 'info', text: `${sp ? name[0].toUpperCase() + name.slice(1) : ref} is already open.` };
      }
      try {
        await id.reopenPageFile(rec.fileName);
      } catch (err) {
        if (err.code !== 'gone') throw err;
        if (sp) {
          throw fail(`The file for ${name} is gone from this Mac, so it cannot reopen and Check In has nothing to send. `
            + 'Its locks run out by themselves.');
        }
        progress('the saved file is gone: downloading the page again');
        const again = await api.checkoutPage({ editionId: ed.id, folio: ref, host: host.hostname() });
        const { art } = await openWithCheckout(ed, ref, again, progress);
        return withArt({ kind: 'warning', text: `${ref}'s saved file is gone from this Mac, so v${again.page && again.page.currentVersion} opened from the website.` }, [art]);
      }
      if (sp) {
        keepSpread({ ...sp, restored: false });
        for (const f of sp.folios) { const c = recordFor(ed.id, f); if (c) keep({ ...c, restored: false }); }
      } else {
        keep({ ...co, restored: false });
      }
      refreshOpenDocs();
      const art = await freshen(ed, rec, sp ? sp.folios : [ref], store.state.pageFiles || {}, progress);
      return withArt(`${sp ? name[0].toUpperCase() + name.slice(1) : ref} is open again, from the file you saved.`, [art]);
    });
  }

  // Make `folio` the front document, opening it if it is not checked out.
  // Auto-paginate places into whatever is in front, so this runs first.
  // → what opening it changed (freshen), or null
  async function ensureFront(folio, progress = () => {}) {
    const ed = currentEdition();
    // Paginate places at ruler coordinates, which land on the wrong page in a
    // spread (DESIGN-spread-documents.md, decision 10).
    refuseSpreadPages(ed.id, [folio], `paginate ${folio}`, ', and Paginate is not available in a spread yet');
    if (id.activeDocIsPage(ed.id, folio).ok) return null;
    const co = recordFor(ed.id, folio);
    if (co) {
      if (id.findOpenDocByTempPath(co.tempPath)) {
        if (id.bringPageToFront(ed.id, folio)) return null;
        throw fail(`${folio} is open but InDesign would not bring it to the front. Click its window, then try again.`);
      }
      throw fail(`${folio} is checked out but its window is closed. Check it in from the Pages tab, then try again.`);
    }
    if (spreadPairs.madeAsOneDocument(ed)) {
      throw fail(`${folio} opens only with the rest of the edition, as one document, and Paginate is not available in one yet.`);
    }
    progress(`opening ${folio}`);
    const { art } = await openPage(folio, progress);
    if (!id.activeDocIsPage(ed.id, folio).ok && !id.bringPageToFront(ed.id, folio)) {
      throw fail(`${folio} opened, but it is not the front document. Click its window, then try again.`);
    }
    return art;
  }

  // ── Previews and safety copies ────────────────────────────────────
  //
  // Both are for PageHound on the website, and neither may get in the way of
  // the page itself: a preview goes after its version is in, and is not
  // waited for.

  function sendPreview(editionId, folio, version, preview) {
    if (!preview || !version) return;
    api.sendPreview({ editionId, folio, version, ...preview })
      .catch((err) => console.warn(`[wvnews-print] ${folio}: preview not sent: ${err.message}`));
  }

  // Send a copy of every page open in InDesign that has changed in the last
  // ten minutes, saved or not. A spread or a whole edition is one document,
  // so one copy, sent under its first page still held.
  let copying = false;
  let copyAgainAt = 0;
  async function safetyCopies() {
    if (copying || Date.now() < copyAgainAt) return;
    copying = true;
    try {
      const units = [
        ...held().filter((co) => !co.spread).map((co) => ({ rec: co, ref: co.folio, on: co.folio, folios: [co.folio] })),
        ...Object.values(allSpreads()).map((sp) => ({
          rec: sp, ref: sp.key, folios: sp.folios, on: sp.folios.find((f) => recordFor(sp.editionId, f)),
        })),
      ];
      for (const { rec, ref, on, folios } of units) {
        if (store.state.activity) return;                     // a user action is running
        const k = key(rec.editionId, ref);
        const since = Math.max(rec.openedAt || 0, (store.state.copiedAt || {})[k] || 0);
        if (!on || Date.now() - since < SAFETY_COPY_MS) continue;
        const doc = id.findOpenDocByTempPath(rec.tempPath);
        if (!doc) continue;
        try {
          if (!(await id.changedSince(doc, rec.fileName, since))) continue;
          const at = Date.now();
          const bytes = await id.copyOf(doc);
          await api.sendSafetyCopy({ editionId: rec.editionId, folio: on, bytes, folios });
          store.set({ copiedAt: { ...store.state.copiedAt, [k]: at } });
        } catch (err) {
          // A website that does not take them yet: ask again in an hour.
          // Anything else (a dialog open, no network, a lock the heartbeat
          // will report) is tried again in a minute.
          if (err.statusCode === 404) { copyAgainAt = Date.now() + 60 * 60 * 1000; return; }
          console.warn(`[wvnews-print] ${ref}: safety copy not sent: ${err.message}`);
        }
      }
    } finally { copying = false; }
  }

  // ── Check in ──────────────────────────────────────────────────────

  // Upload one held page. The window may be open (save it, then read it) or
  // already closed (read the file that was saved). Reading the folio's own
  // file is unambiguous, which the old activeDocument() fallback never was.
  async function checkinRecord(co, note = '') {
    // A spread's page record points at the untouched download. Uploading it
    // would publish the page without the edits sitting in the spread window,
    // and release the lock (DESIGN-spread-documents.md §6.2).
    const sp = spreadOf(co);
    if (sp) throw fail(`${co.folio} is part of ${spreadName(sp)}. Check in the ${spreadNoun(sp)}.`);
    const doc = id.findOpenDocByTempPath(co.tempPath);
    let bytes;
    let fromDisk = false;
    if (doc) {
      bytes = await id.saveAndReadPageBytes({ doc, fileName: co.fileName });
    } else {
      try {
        bytes = await id.readPageBytes(co.fileName);
        fromDisk = true;
      } catch {
        forget(co.editionId, co.folio);
        refreshFiles().catch(() => {});
        throw fail(`${co.folio} is not open and has no saved file, so there was nothing to upload. `
          + 'It has been released — use Open to download it again.');
      }
    }
    let result;
    try {
      result = await api.checkinPage({ editionId: co.editionId, folio: co.folio, bytes, note });
    } catch (err) {
      if (err.statusCode === 423) {
        forget(co.editionId, co.folio);
        // Do NOT tell them to reopen the page: opening downloads the server's
        // copy over this same temp file, which would destroy the work this
        // message is about. Save As first, then reopen.
        throw fail(`Your lock on ${co.folio} had expired or was taken, so the page was NOT uploaded. `
          + 'Your work is safe in the InDesign window. Use File → Save As to keep a copy BEFORE '
          + `opening ${co.folio} again — opening it downloads the website's version over the file.`);
      }
      throw err;
    }
    setPageFile(co.folio, result.page);
    const version = result.page && result.page.currentVersion;
    const untold = await recordArt(co, fromDisk ? bytes.byteLength : null);
    const preview = doc ? await id.previewOf(doc) : await id.previewOfBytes(bytes);
    if (doc) await id.closePageDoc(doc);
    forget(co.editionId, co.folio);
    refreshOpenDocs();
    sendPreview(co.editionId, co.folio, version, preview);
    return { version, fromDisk, untold };
  }

  function checkin(folio) {
    const ed = store.state.edition;
    const co = ed && recordFor(ed.id, folio);
    if (!co) {
      store.set({ message: { kind: 'error', text: `${folio} is not checked out in this panel.` } });
      return undefined;
    }
    const sp = spreadOf(co);
    if (sp) {
      store.set({ message: { kind: 'error', text: `${folio} is part of ${spreadName(sp)}. Check in the ${spreadNoun(sp)}.` } });
      return undefined;
    }
    return run(`Checking in ${folio}`, async () => {
      const r = await checkinRecord(co);
      const text = `${folio} checked in as v${r.version}${r.fromDisk ? ' from the file you saved' : ''}.`;
      return r.untold
        ? { kind: 'warning', text: `${text} The System could not be told about ${fmt.plural(r.untold, 'updated ad')}, so Page Grid may still call the artwork old.` }
        : text;
    });
  }

  // Sequential on purpose: each check-in saves and closes a window, and two of
  // those racing inside InDesign is how a modal ends up owned by the wrong one.
  //
  // A spread goes in once, as a spread, when its left page comes up.
  function checkinAll() {
    const ed = store.state.edition;
    const list = ed ? heldFor(ed.id).sort((a, b) => fmt.compareFolio(a.folio, b.folio)) : [];
    if (!list.length) return undefined;
    return run(`Checking in ${fmt.plural(list.length, 'page')}`, async ({ progress }) => {
      const done = [];
      const seen = new Set();
      let n = 0;
      for (const co of list) {
        const sp = spreadOf(co);
        if (sp && seen.has(sp.key)) continue;
        const name = sp ? spreadLabel(sp) : co.folio;
        n += sp ? sp.folios.filter((f) => recordFor(ed.id, f)).length : 1;
        progress(`${name} (${n} of ${list.length})`);
        try {
          if (sp) {
            seen.add(sp.key);
            const r = await checkinSpreadRecord(sp, progress);
            for (const f of sp.folios) if (r.checkedIn[f]) done.push(`${f} → v${r.checkedIn[f]}`);
          } else {
            const r = await checkinRecord(co);
            done.push(`${co.folio} → v${r.version}`);
          }
        } catch (err) {
          throw fail(`Stopped at ${name}: ${err.message}`,
            [...done.map((d) => `✓ ${d}`), `✗ ${name}: ${err.message}`]);
        }
      }
      return { text: `Checked in ${fmt.plural(done.length, 'page')}.`, details: done.join('\n') };
    });
  }

  // ── Spreads: open and check in ────────────────────────────────────
  //
  // The InDesign half is two calls in indesign.js:
  //
  //   id.assembleSpread({ editionId, key, pages: [{ folio, arrayBuffer }],
  //                       facings: [['A1'], ['A2', 'A3'], …], label })
  //     Writes each download to its page's usual temp file, closed and
  //     untouched, builds wv_<edition>_<key>.indd from them with the pages in
  //     `pages` order, each group in `facings` on one spread, stamps it with
  //     `label` and opens it in a window.
  //     → { tempPath, fileName, pages: { [folio]: { tempPath, fileName, bytes } } }
  //
  //   id.splitSpread({ editionId, key, fileName, doc, pages: [{ folio, fileName }],
  //                    facings, folios, cutLiners })
  //     Saves the spread (or opens it from disk when `doc` is null, its window
  //     closed). A story whose frames sit on two pages is refused, unless
  //     `cutLiners` is set and it is the liner story (every frame labelled
  //     `classified-body`): that one is cut at each page edge, in the copies
  //     the split works on, never in the open document (§10.3). Otherwise it
  //     rebuilds each page named in `folios` inside its own file, saves over
  //     that file and returns the bytes. A retry splits into a file an earlier
  //     split already wrote, so the page is replaced whole each time.
  //     → { threadsAcross: [{ text, pages, unlabelled }], gutterItems: [name],
  //         liners: { overset: listings, doubled: [folio], continued: [folio],
  //                   overflowed: [folio] },
  //         pages: { [folio]: ArrayBuffer } }
  //     No pages when it refuses: threadsAcross, overset, doubled or
  //     overflowed (a page's liners need more room once cut than the
  //     document showed).
  //
  // Both files are named with cloudPageTempName(editionId, key), so
  // bringPageToFront(editionId, 'A2-A3') finds the spread's window.

  const lockIsLive = (lock) => !!lock && !lock.expired && fmt.minutesLeft(lock.expiresAt) > 0;

  // Open a facing pair as one document. `folio` is either half. In a
  // newspaper only a section's centre spread opens this way (decision 17); a
  // paper made as one document opens whole (decision 18).
  function openSpread(folio) {
    const ed = store.state.edition;
    if (spreadPairs.madeAsOneDocument(ed)) return openEdition();
    const pair = ed && spreadPairs.openableSpreadFor(ed, folio);
    const label = pair ? `${pair.left}–${pair.right}` : folio;
    return run(`Opening ${label}`, async ({ progress }) => {
      currentEdition();
      if (!pair) {
        throw fail(spreadPairs.spreadFor(ed.pages, folio)
          ? `Only the centre pages of a section run as a spread, so ${folio} opens on its own.`
          : `${folio} has no facing page, so it opens on its own.`);
      }
      const folios = [pair.left, pair.right];
      return openRun(ed, { key: pair.key, kind: 'pair', folios, facings: [folios] }, progress);
    });
  }

  // Open every page of the edition as one document, for a paper made that
  // way (YBB, DESIGN-spread-documents.md §10).
  function openEdition() {
    const ed = store.state.edition;
    const whole = ed && spreadPairs.editionRun(ed.pages);
    const label = whole ? `${whole.folios[0]}–${whole.folios[whole.folios.length - 1]}` : 'the edition';
    return run(`Opening ${label}`, async ({ progress }) => {
      currentEdition();
      if (!whole) throw fail(`${ed.id} has fewer than two pages, so there is nothing to open as one document.`);
      return openRun(ed, { ...whole, kind: 'edition' }, progress);
    });
  }

  // Lock, download and join a run of pages.
  //
  // The plugin cannot give a lock back without checking in a new version
  // (breaking one is admin-only), so it looks at every lock before taking
  // any. A pair whose partner is not free opens the free page on its own, as
  // an ordinary check-out (decision 6). A whole edition opens only whole: if
  // anyone has a page, nothing is taken (decision 14). Whoever wins a race
  // while the locks are taken, the pages already locked still open, on their
  // own.
  async function openRun(ed, unit, progress) {
    const label = spreadLabel(unit);
    const folios = unit.folios;
    const pair = unit.kind === 'pair';
    const as = pair ? 'as a spread' : 'as one document';
    if (spreadRecord(ed.id, unit.key)) {
      show(unit.key);
      return { kind: 'info', text: `${label} is already open.` };
    }
    requireCurrent();
    const already = folios.filter((f) => recordFor(ed.id, f));
    if (already.length === 1) {
      const sp = spreadOf(recordFor(ed.id, already[0]));
      throw fail(`${already[0]} is already open ${sp ? `in ${spreadName(sp)}` : 'on its own'}. Check it in, then open ${label} ${as}.`);
    }
    if (already.length) throw fail(`${listOf(already)} are already open. Check them in, then open ${label} ${as}.`);

    progress('checking who has the pages');
    const rows = await api.listEditionPages(ed.id);
    const byFolio = Object.fromEntries((rows || []).map((r) => [r.folio, r]));
    store.set({ pageFiles: byFolio, pageFilesLoaded: true });
    const noFile = folios.filter((f) => !(byFolio[f] && Number(byFolio[f].currentVersion) > 0));
    if (noFile.length) {
      throw fail(`${listOf(noFile)} ${noFile.length > 1 ? 'have' : 'has'} no file yet, so ${label} cannot open ${as}.`
        + (pair ? '' : ' Build the pages first.'));
    }
    const busy = folios.filter((f) => lockIsLive(byFolio[f].lock));
    if (pair && busy.length === 2) {
      throw fail(`${folios[0]} is open by ${holderOf(byFolio[folios[0]].lock)} and ${folios[1]} by ${holderOf(byFolio[folios[1]].lock)}.`);
    }
    if (pair && busy.length === 1) {
      const free = folios.find((f) => f !== busy[0]);
      const { art } = await openPage(free, progress);
      return withArt({ kind: 'warning', text: `${busy[0]} is open by ${holderOf(byFolio[busy[0]].lock)}, so ${free} opened on its own.` }, [art]);
    }
    if (busy.length) {
      throw fail(`${label} cannot open as one document while anyone else has a page. Nothing was locked.`,
        busy.map((f) => `${f} is open by ${holderOf(byFolio[f].lock)}`));
    }

    // Every page was free a moment ago. Lock them in order.
    const cos = {};
    for (let i = 0; i < folios.length; i++) {
      const f = folios[i];
      progress(`locking ${f}`);
      try {
        cos[f] = await api.checkoutPage({ editionId: ed.id, folio: f, host: host.hostname() });
      } catch (err) {
        const why = err.statusCode === 423 ? `was just opened by ${holderOf(err.lock)}` : `could not be locked (${err.message})`;
        if (i === 0 && err.statusCode !== 423) throw err;     // nothing is locked yet
        if (pair && i === 0) {
          const { art } = await openPage(folios[1], progress);
          return withArt({ kind: 'warning', text: `${f} ${why}, so ${folios[1]} opened on its own.` }, [art]);
        }
        if (i === 0) throw fail(`${f} ${why}, so ${label} did not open. Nothing was locked.`);
        const got = folios.slice(0, i);
        const arts = [];
        for (const g of got) arts.push((await openWithCheckout(ed, g, cos[g], progress)).art);
        return withArt({ kind: 'warning', text: `${f} ${why}, so ${listOf(got)} opened on ${got.length > 1 ? 'their' : 'its'} own.` }, arts);
      }
    }

    const versions = Object.fromEntries(folios.map((f) => [f, cos[f].page ? cos[f].page.currentVersion : null]));
    const bytes = {};
    let made;
    try {
      for (const f of folios) {
        if (!cos[f].downloadUrl) throw new Error(`the website sent no file for ${f}`);
        progress(`downloading ${f}`);
        bytes[f] = await api.fetchPageBinary(cos[f].downloadUrl);
      }
      progress(pair ? 'putting the spread together' : 'putting the pages together');
      made = await id.assembleSpread({
        editionId: ed.id,
        key: unit.key,
        pages: folios.map((f) => ({ folio: f, arrayBuffer: bytes[f] })),
        facings: unit.facings,
        label: { editionId: ed.id, key: unit.key, kind: unit.kind, folios, facings: unit.facings, versions, assembledAt: new Date().toISOString() },
      });
    } catch (err) {
      // Every lock is held. Open each page on its own rather than leave them
      // locked with nothing open.
      const arts = [];
      for (const f of folios) arts.push((await openWithCheckout(ed, f, cos[f], progress, bytes[f] || null)).art);
      return withArt({ kind: 'warning', text: `Could not put ${label} together (${err.message}), so ${listOf(folios)} opened on their own.` }, arts);
    }
    for (const f of folios) {
      const file = made.pages[f];
      keep({
        editionId: ed.id,
        folio: f,
        tempPath: file.tempPath,
        fileName: file.fileName,
        lock: cos[f].page && cos[f].page.lock,
        version: versions[f],
        openedAt: Date.now(),
        openedBytes: file.bytes == null ? null : file.bytes,
        spread: unit.key,
      });
      setPageFile(f, cos[f].page);
    }
    keepSpread({
      editionId: ed.id, key: unit.key, kind: unit.kind, folios, facings: unit.facings,
      tempPath: made.tempPath, fileName: made.fileName,
      files: Object.fromEntries(folios.map((f) => [f, made.pages[f].fileName])),
      versions, landed: {}, openedAt: Date.now(),
    });
    startTimers();
    refreshOpenDocs();
    const art = await freshen(ed, made, folios, Object.fromEntries(folios.map((f) => [f, cos[f].page])), progress);
    return withArt(`${label} is open in InDesign as one ${pair ? 'spread' : 'document'}.`, [art]);
  }

  function checkinSpread(ref) {
    const ed = store.state.edition;
    const sp = ed && findSpread(ed.id, ref);
    if (!sp) {
      store.set({ message: { kind: 'error', text: `${ref} is not open as a spread in this panel.` } });
      return undefined;
    }
    return run(`Checking in ${spreadLabel(sp)}`, async ({ progress }) => {
      const r = await checkinSpreadRecord(sp, progress);
      const lines = sp.folios.filter((f) => r.checkedIn[f]).map((f) => `${f} → v${r.checkedIn[f]}`);
      const details = [];
      if ((r.gutterItems || []).length) {
        details.push('Across the gutter, so on both pages:', ...r.gutterItems.map((g) => `  ${g}`));
      }
      if (r.continued.length) {
        details.push(`Liners cut at each page edge. A listing continues onto the next page from ${listOf(r.continued)}.`);
      }
      return { text: `Checked in ${spreadLabel(sp)}: ${lines.join(', ')}.`, details: details.join('\n') };
    });
  }

  // Save, split, heartbeat every page, then upload them in order
  // (DESIGN-spread-documents.md §3.3 and decision 7). Nothing is uploaded
  // unless every page still to go has its lock. After a failed upload the
  // spread stays open, and checking it in again sends only what is not in.
  // → { checkedIn: { [folio]: version }, gutterItems, continued }
  async function checkinSpreadRecord(sp, progress = () => {}) {
    if (sp.missing) {
      throw fail(`This panel lost its record of ${spreadName(sp)}, so it cannot split it. `
        + 'Use File → Save As to keep your work; the locks run out by themselves.');
    }
    const label = spreadLabel(sp);
    const noun = spreadNoun(sp);
    const pair = sp.kind !== 'edition';
    const landed = { ...(sp.landed || {}) };
    const pending = sp.folios.filter((f) => !landed[f]);
    const inAlready = () => Object.keys(landed).map((f) => `${f} is in as v${landed[f]}.`).join(' ');
    const fileOf = (f) => (sp.files && sp.files[f]) || (recordFor(sp.editionId, f) || {}).fileName || fmt.pageFileName(sp.editionId, f);
    const unsent = () => pending.filter((f) => !landed[f]);
    const nothingSent = 'Nothing was uploaded.';

    const doc = id.findOpenDocByTempPath(sp.tempPath);
    const diskBytes = doc ? null : await sizeOnDisk(sp.fileName);
    progress(`saving and splitting the ${noun}`);
    const split = await id.splitSpread({
      editionId: sp.editionId, key: sp.key, fileName: sp.fileName, doc,
      pages: sp.folios.map((f) => ({ folio: f, fileName: fileOf(f) })),
      facings: sp.facings,
      folios: pending,
      cutLiners: !pair,
    });
    const liners = split.liners || {};
    if ((split.threadsAcross || []).length) {
      throw fail(pair
        ? `A story runs across the gutter between ${sp.folios[0]} and ${sp.folios[1]}, and a page file cannot hold that. `
          + `Unthread it, then check in again. ${nothingSent}`
        : `${threadedAcrossSaid(split.threadsAcross, spreadName(sp))} ${nothingSent}`,
      split.threadsAcross.map(threadedStoryLine));
    }
    if (liners.overset) {
      throw fail(`${fmt.plural(liners.overset, 'liner listing')} ${liners.overset > 1 ? 'do' : 'does'} not fit in the liner frames, `
        + `and splitting the ${noun} would drop ${liners.overset > 1 ? 'them' : 'it'}. Make room, then check in again. ${nothingSent}`);
    }
    if ((liners.doubled || []).length) {
      const d = liners.doubled;
      throw fail(`${listOf(d)} ${d.length > 1 ? 'have' : 'has'} two liner frames threaded on the page. `
        + `For now a page takes one liner frame, threaded to the next page's. ${nothingSent}`);
    }
    if ((liners.overflowed || []).length) {
      const o = liners.overflowed;
      const many = o.length > 1;
      throw fail(`The liners on ${listOf(o)} need more room on ${many ? 'pages' : 'a page'} of their own than the ${noun} showed: `
        + `InDesign sets a cut page's lines afresh, a fraction of a point apart, and splitting now would drop the last of them. `
        + `Make a line or two of room on ${listOf(o)}, then check in again. ${nothingSent}`);
    }

    // A lock that is gone, found before anything was sent or by the upload
    // itself. The page cannot go in. The spread is given up: what is left
    // becomes an ordinary check-out holding its split part.
    const lostLock = (lost) => {
      forget(sp.editionId, lost);
      const still = releaseSpread(sp);
      refreshFiles().catch(() => {});
      const sent = Object.keys(landed).length;
      const many = still.length > 1;
      return fail(`Your lock on ${lost} is gone, so ${sent ? `${lost} was NOT uploaded. ${inAlready()}` : 'nothing was uploaded.'}`
        + ` ${lost}'s changes are only in the ${noun} window: use File → Save As to keep a copy.`
        + (still.length
          ? ` ${listOf(still)} ${many ? 'are' : 'is'} still checked out to you, ${many ? 'each' : 'now'} on its own`
            + ` with your changes from the ${noun}: Check In sends ${many ? 'them' : 'it'}.`
          : ''));
    };

    for (const f of pending) {
      if (!recordFor(sp.editionId, f)) throw lostLock(f);   // the heartbeat already lost it
      progress(`checking your lock on ${f}`);
      try {
        const r = await api.heartbeatPage({ editionId: sp.editionId, folio: f });
        if (r && r.page && r.page.lock) keep({ ...recordFor(sp.editionId, f), lock: r.page.lock });
      } catch (err) {
        if (err.statusCode === 423) throw lostLock(f);
        throw fail(`Could not check your locks, so nothing was uploaded: ${err.message}`);
      }
    }

    const note = pair ? `Checked in from spread ${label}` : `Checked in from ${label} as one document`;
    let current = sp;
    for (const f of pending) {
      const bytes = split.pages && split.pages[f];
      if (!bytes) throw fail(`The split gave nothing for ${f}, so it was not uploaded. ${inAlready()}`);
      progress(`uploading ${f}`);
      let result;
      try {
        result = await api.checkinPage({ editionId: sp.editionId, folio: f, bytes, note });
      } catch (err) {
        if (err.statusCode === 423) throw lostLock(f);
        throw fail(`${f} did not check in: ${err.message}. ${inAlready() || nothingSent}`
          + ` The ${noun} is still open; check it in again to send ${listOf(unsent())}.`);
      }
      landed[f] = result.page && result.page.currentVersion;
      current = { ...current, landed: { ...landed } };
      keepSpread(current);
      if (store.state.edition && store.state.edition.id === sp.editionId) setPageFile(f, result.page);
      await recordArt(recordFor(sp.editionId, f) || {}, diskBytes);
      forget(sp.editionId, f);
      sendPreview(sp.editionId, f, landed[f], split.previews && split.previews[f]);
    }

    if (doc) await id.closePageDoc(doc);
    forgetSpread(sp.editionId, sp.key);
    refreshOpenDocs();
    return { checkedIn: landed, gutterItems: split.gutterItems || [], continued: liners.continued || [] };
  }

  // ── Build ─────────────────────────────────────────────────────────

  function resultLine(r) {
    if (!r.saved) return `✗ ${r.folio} — ${r.error || 'failed'}`;
    const bits = [`✓ ${r.folio}${r.version ? ` v${r.version}` : ''}`];
    if (!r.placed) bits.push('no snippet placed');
    if (r.assets && r.assets.placed) bits.push(`+${fmt.plural(r.assets.placed, 'asset')}`);
    if (r.assets && r.assets.missed) bits.push(`${r.assets.missed} missing`);
    return bits.join(' · ');
  }

  // Warnings lead a build's summary. A green "Built 24 pages" with the warnings
  // under Details hid both overset continuations and two cut-off headlines:
  // docked, the panel shows Details two lines at a time (staging, 2026-12-18).
  // So the first line counts them and names their pages, and Details opens
  // with them, each with its page; the page-by-page record follows.
  //
  // pageNotes: a page's other Details lines, indented under it. Its warnings
  // go to `warnings`.
  function pageNotes(r, warnings) {
    const notes = [];
    for (const d of r.diag || []) {
      if (PRINT_WARNING.test(d)) warnings.push({ folio: r.folio, line: `! ${r.folio}: ${d}` });
      else notes.push(`   ${d}`);
    }
    return notes;
  }
  function withWarnings(warnings, lines) {
    return warnings.length ? [...warnings.map((w) => w.line), '', ...lines] : lines;
  }
  // " 4 warnings, on A3 and A11: see Details." Pages named only when the run
  // built more than one.
  function warningsSaid(warnings, named = true) {
    if (!warnings.length) return '';
    const folios = [...new Set(warnings.map((w) => w.folio))];
    return ` ${fmt.plural(warnings.length, 'warning')}${named ? `, on ${listOf(folios)}` : ''}: see Details.`;
  }

  // A build checks the page out, writes it and checks it in by itself. A copy
  // the operator still had open is now superseded — saving it would put the
  // old layout back — so close it and forget its check-out record.
  function retireSuperseded(editionId, folio) {
    const co = recordFor(editionId, folio);
    if (!co) return null;
    let note = null;
    try {
      const stale = id.findOpenDocByTempPath(co.tempPath);
      if (stale) {
        id.closePageDoc(stale);
        if (id.findOpenDocByTempPath(co.tempPath)) {
          note = `${folio}: your older copy would not close — close it WITHOUT saving.`;
        }
      }
    } catch { note = `${folio}: close your older copy without saving.`; }
    forget(editionId, folio);
    return note;
  }

  function closeForBuild(editionId, folios) {
    const stuck = [];
    for (const folio of folios) {
      const shut = id.closeOpenPageDoc(editionId, folio);
      if (shut.found > shut.closed) stuck.push(folio);
    }
    if (stuck.length) {
      throw fail(`Close ${stuck.join(', ')} in InDesign WITHOUT saving, then build again — `
        + 'the build saves over those files and InDesign will not while they are open.');
    }
  }

  // Rebuild makes a page over and drops what was done on it by hand, so it
  // asks first unless the page is just as a build left it (Betsy Brigner,
  // 2026-12-31, lost the editorial on three pages this way). `sure`: asked.
  function rebuild(folio, { sure = false } = {}) {
    return run(`Rebuilding ${folio}`, async ({ progress }) => {
      requireCurrent();
      store.set({ rebuildAsk: null });
      const ed = await ctx.editions.refreshCurrent();
      if (!ed) throw fail('Choose an edition first.');
      const page = (ed.pages || []).find((p) => p.folio === folio);
      if (!page) throw fail(`${folio} is not a page of ${ed.id}.`);
      refuseSpreadPages(ed.id, [folio], `rebuild ${folio}`);
      if (!sure) {
        // Asked of the website now: someone may have checked it in since.
        await refreshFiles();
        const open = isOpenHere(ed.id, folio);
        const file = store.state.pageFilesLoaded ? (store.state.pageFiles || {})[folio] : null;
        if (open || recordFor(ed.id, folio) || !asBuilt(file)) {
          store.set({ rebuildAsk: { folio, open } });
          return undefined;
        }
      }
      closeForBuild(ed.id, [folio]);
      // The whole edition, building only this page: Build still finds the
      // jump page, so a page that jumps keeps its "See SLUG, A11" lines.
      const result = await id.buildEditionPages(ed, store.state.snippetsById,
        (p) => progress(PHASE[p.phase] || p.phase), { only: [folio] });
      const r = (result.results || [])[0];
      if (!r) throw fail('The build reported nothing for this page.');
      const note = r.saved ? retireSuperseded(ed.id, folio) : null;
      const liners = r.saved ? await recordBuiltLiners(ed, r) : '';
      setPageFile(folio, r.page || null);
      await refreshFiles();
      const warnings = [];
      const details = withWarnings(warnings, [resultLine(r), ...pageNotes(r, warnings), ...(note ? [note] : []), ...(liners ? [`   ! ${liners}`] : [])]);
      if (!r.saved) throw fail(`${folio} did not build: ${r.error || 'unknown error'}`, details);
      return {
        kind: warnings.length ? 'warning' : 'success',
        text: `Rebuilt ${folio}${r.version ? ` as v${r.version}` : ''}.${warningsSaid(warnings, false)}`,
        details: details.join('\n'),
      };
    });
  }

  function confirmRebuild() {
    const ask = store.state.rebuildAsk;
    store.set({ rebuildAsk: null });
    return ask ? rebuild(ask.folio, { sure: true }) : undefined;
  }
  function cancelRebuild() { store.set({ rebuildAsk: null }); }

  function isOpenHere(editionId, folio) {
    try { return !!id.openPageFor(editionId, folio); } catch { return false; }
  }

  // ── Update Ads ────────────────────────────────────────────────────
  //
  // The grid's ad moves on a page you hold, with everything else on it left
  // alone (ad-moves.js). `ref` is a folio, or a spread's or document's key for
  // all its pages. Changes the open window only: check in to publish.
  function updateAds(ref) {
    return run(`Updating the ads on ${String(ref).replace('-', '–')}`, async ({ progress }) => {
      store.set({ rebuildAsk: null });
      const ed = currentEdition();
      const co = recordFor(ed.id, ref);
      const sp = spreadOf(co) || spreadRecord(ed.id, ref);
      if (!co && !sp) throw fail(`Open ${ref} first, then click Update Ads.`);
      const folios = co ? [ref] : sp.folios;
      if (!folios.every((f) => isOpenHere(ed.id, f))) {
        throw fail(`${sp ? spreadLabel(sp) : ref} is checked out but its window is closed. Reopen it, then click Update Ads.`);
      }
      progress('reading the latest grid');
      const res = await api.getEditionPlan(ed.id);
      const plan = (res && res.plan && res.plan.pages) || [];

      const all = { moved: 0, added: 0, failed: 0, waiting: [], details: [] };
      for (const folio of folios) {
        if (folios.length > 1) progress(folio);
        const at = folios.length > 1 ? `${folio}: ` : '';
        let r;
        try { r = await id.updateAdsOnPage({ editionId: ed.id, folio, plan }); }
        catch (err) {
          if (folios.length < 2) throw err;
          all.failed++;
          all.waiting.push(`${at}${err.message}`);
          continue;
        }
        for (const k of ['moved', 'added', 'failed']) all[k] += r[k];
        all.waiting.push(...r.waiting.map((w) => at + w));
        all.details.push(...r.details.map((d) => at + d));
        // As when a page opens (freshen): the System is told at check-in.
        const held = recordFor(ed.id, folio);
        if (held && r.placed.length) {
          keep({ ...held, artBytes: await sizeOnDisk((sp || held).fileName), art: [...(held.art || []), ...r.placed.map((a) => ({
            assetId: a.assetId, pieceKey: a.pieceKey, frameLabel: a.frameLabel, siteId: ed.siteId, editionDate: ed.editionDate,
          }))] });
        }
      }
      const did = [[all.moved, 'moved'], [all.added, 'added']].filter(([n]) => n).map(([n, what]) => `${fmt.plural(n, 'ad')} ${what}`);
      const name = sp && !co ? spreadLabel(sp) : ref;
      const look = all.waiting.length ? ` ${fmt.plural(all.waiting.length, 'thing')} to check: see Details.` : '';
      return {
        kind: all.waiting.length || all.failed ? 'warning' : did.length ? 'success' : 'info',
        text: did.length
          ? `${name}: ${listOf(did)}. Nothing else was moved, but text beside the ads may have rewrapped. Check in to save it.${look}`
          : `${name}: no ads needed to move.${look}`,
        details: [...all.waiting.map((w) => `! ${w}`), ...all.details].join('\n'),
      };
    });
  }

  // ── Changing a page's snippet ─────────────────────────────────────
  //
  // Michael, 2026-12-21: "once someone starts building, pages may need to be
  // changed". In YBB which page Wheels starts on depends on the liners. Page
  // layout on the website still assigns snippets as it always has; this
  // changes the same page plan from a page's row in the panel.
  //
  // Picking a snippet asks first (snippetChange, which the row's callout
  // shows). Then, when the page is open here and yours, the old snippet comes
  // off the page and the new one goes on (indesign.js changeSnippetOnPage);
  // either way the page plan on the website is saved. The page goes first: if
  // the save fails, picking the same snippet again changes the page again,
  // which comes to the same thing, and saves.

  // Whether `folio` is held by this panel and open in InDesign, alone or in
  // a spread or a whole-edition document.
  function openHere(editionId, folio) {
    if (!recordFor(editionId, folio)) return false;
    try { return !!id.openPageFor(editionId, folio); } catch { return false; }
  }

  function pickSnippet(snippetId, folio) {
    const ed = store.state.edition;
    if (!ed) return;
    const page = (ed.pages || []).find((p) => p.folio === folio);
    if (!page) return;
    const to = snippetId || '';
    if (to === (page.snippetId || '')) { store.set({ snippetChange: null }); return; }
    store.set({ snippetChange: { folio, snippetId: to, onPage: openHere(ed.id, folio) } });
  }
  function cancelSnippet() { store.set({ snippetChange: null }); }

  function changeSnippet() {
    const pending = store.state.snippetChange;
    store.set({ snippetChange: null });
    if (!pending) return undefined;
    const { folio } = pending;
    const to = pending.snippetId || null;
    return run(`Changing ${folio}'s snippet`, async ({ progress }) => {
      const ed = await ctx.editions.refreshCurrent();
      if (!ed) throw fail('Choose an edition first.');
      const page = (ed.pages || []).find((p) => p.folio === folio);
      if (!page) throw fail(`${folio} is not a page of ${ed.id}.`);
      const byId = store.state.snippetsById || {};
      const snip = to ? byId[to] : null;
      if (to && !snip) throw fail('That snippet is no longer in the library. Refresh and pick again.');
      const nameOf = (sid) => (!sid ? 'no snippet' : (byId[sid] ? byId[sid].name : 'a snippet missing from the library'));
      const was = nameOf(page.snippetId);
      const now = nameOf(to);

      const lines = [];
      const warnings = [];
      let changed = null;
      if (openHere(ed.id, folio)) {
        progress(snip ? `placing ${snip.name} on ${folio}` : `taking the snippet off ${folio}`);
        changed = await id.changeSnippetOnPage({ editionId: ed.id, folio, snippet: snip });
        lines.push(...snippetChangeLines(folio, was, now, changed, warnings));
      }

      progress('saving the page plan');
      try {
        await api.updateEdition(ed.id, { pages: planPagesWith(ed.pages, folio, to) });
      } catch (err) {
        throw fail(changed
          ? `${folio} has ${now} in InDesign, but the page plan on the website still says ${was}: ${err.message} Pick ${now} again to save it.`
          : `${folio}'s snippet was not changed: ${err.message}`, lines.join('\n'));
      }
      await ctx.editions.refreshCurrent();
      lines.push('Saved to the page plan, so page layout on the website shows it too.');

      if (!changed) {
        const file = (store.state.pageFiles || {})[folio];
        const built = !!(file && Number(file.currentVersion) > 0);
        const text = built
          ? `${folio}'s snippet is now ${now} in the page plan. ${folio} is not open here, so the page itself still has ${was}: open ${folio} and change it there, or Rebuild ${folio}, which replaces anything done on it by hand.`
          : `${folio}'s snippet is now ${now}. It builds with it.`;
        return { kind: built ? 'warning' : 'success', text, details: lines.join('\n') };
      }
      const said = warnings.length ? ` ${fmt.plural(warnings.length, 'thing')} to check: see Details.` : '';
      return {
        kind: warnings.length ? 'warning' : 'success',
        text: `${folio} now has ${now}.${said}`,
        details: lines.join('\n'),
      };
    });
  }

  // Rebuilding an edition that is already built replaces every page on the
  // website and discards manual edits, so it asks first.
  function requestBuild() {
    const ed = store.state.edition;
    if (!ed) return undefined;
    if (ed.status === 'built' && !store.state.confirmBuild) {
      store.set({ confirmBuild: true });
      return undefined;
    }
    return build();
  }
  function cancelBuild() { store.set({ confirmBuild: false }); }

  function build() {
    store.set({ confirmBuild: false });
    return run('Building pages', async ({ progress }) => {
      requireCurrent();
      progress('reading the latest page plan');
      const ed = await ctx.editions.refreshCurrent();
      if (!ed) throw fail('Choose an edition first.');
      const pages = ed.pages || [];
      if (!pages.length) throw fail(`${ed.id} has no pages to build.`);
      refuseSpreadPages(ed.id, pages.map((p) => p.folio), 'build the pages');
      closeForBuild(ed.id, pages.map((p) => p.folio));
      const result = await id.buildEditionPages(ed, store.state.snippetsById,
        (p) => progress(`${p.index + 1} of ${p.total} · ${p.folio} · ${PHASE[p.phase] || p.phase}`));
      const lines = [];
      const warnings = [];
      for (const r of result.results || []) {
        lines.push(resultLine(r));
        lines.push(...pageNotes(r, warnings));
        if (r.saved) {
          const note = retireSuperseded(ed.id, r.folio);
          if (note) lines.push(`   ! ${note}`);
          const liners = await recordBuiltLiners(ed, r);
          if (liners) lines.push(`   ! ${liners}`);
        }
      }
      if (!result.failed) {
        try {
          await api.updateEditionStatus(ed.id, 'built');
          store.set({ edition: { ...store.state.edition, status: 'built' } });
        } catch (err) {
          lines.push(`(Pages built, but the edition could not be marked built: ${err.message})`);
        }
      }
      await refreshFiles();
      const n = (result.results || []).length;
      if (result.failed) {
        throw fail(`${result.failed} of ${n} pages did not build.${warningsSaid(warnings)}`, withWarnings(warnings, lines));
      }
      return {
        kind: warnings.length ? 'warning' : 'success',
        text: `Built ${fmt.plural(n, 'page')} and checked them in.${warningsSaid(warnings)}`,
        details: withWarnings(warnings, lines).join('\n'),
      };
    });
  }

  // Swap real artwork into ad wells on the active page, for proofs approved
  // after it was built, and newer artwork approved mid-run (Michael
  // 2026-12-17). Changes the open window only — check in to publish.
  //
  // Each ORDER whose art changed is placed again on the System, which records
  // the version now on the page and clears its "On the page with older
  // artwork" flag. A failure there is said; the page is right either way.
  function refreshPlacedAds() {
    return run('Refreshing ad artwork', async () => {
      const ed = currentEdition();
      const r = await id.refreshPlacedAdsOnActivePage(ed.id, artSources(ed));
      const waiting = r.waiting || [];
      const others = listOf([[r.photos, 'photo'], [r.headers, 'banner']].filter(([n]) => n).map(([n, what]) => fmt.plural(n, what)));
      if (!r.checked && !others && !waiting.length && !r.failed) {
        return { kind: 'info', text: 'Nothing on the active page needs new artwork.' };
      }
      const details = [...waiting.map((w) => `! ${w}`), ...(r.details || [])];
      // The page's own folio and file: in a spread, not the spread's name,
      // and not every ad on it under one folio (§6.3).
      const folio = r.folio || safeRead(() => (id.activeDocFolio ? id.activeDocFolio() : id.activePageLabel()));
      const docName = r.fileName || safeRead(() => id.activeDocument().name);
      const seen = new Set();
      let unrecorded = 0;
      for (const s of r.swapped || []) {
        if (seen.has(s.assetId)) continue; // the insertion is the order's, not the piece's
        seen.add(s.assetId);
        try {
          await api.recordPlacement({
            assetId: s.assetId, siteId: ed.siteId, editionDate: ed.editionDate,
            pageAssignment: folio || 'A1', documentName: docName, frameLabel: s.frameLabel, status: 'placed',
            ...(s.pieceKey ? { pieceKey: s.pieceKey } : {}),
          });
        } catch (err) {
          unrecorded++;
          details.push(`${s.frameLabel}: placed, but the System was not told (${err.message})`);
        }
      }
      return {
        kind: (r.failed || unrecorded || waiting.length) ? 'warning' : 'success',
        text: `${r.replaced} of ${fmt.plural(r.checked, 'ad well')} updated${others ? `, and ${others}` : ''}${r.failed ? `, ${r.failed} failed` : ''}.`
          + (waiting.length ? ` ${fmt.plural(waiting.length, 'thing')} to check: see Details.` : '')
          + (r.replaced || others ? ' Check the page in to publish the change.' : ''),
        details: details.join('\n'),
      };
    });
  }

  // The classified listings a build put on a page, recorded as printed for
  // this run (Michael 2026-12-17). → '' or a sentence for the build report.
  async function recordBuiltLiners(ed, r) {
    const ids = (r && r.assets && r.assets.classifiedIds) || [];
    if (!ids.length || !ctx.marketplace) return '';
    return await ctx.marketplace.recordPrinted(ed, ids, r.folio);
  }

  function safeRead(fn) {
    try { return fn() || ''; } catch { return ''; }
  }

  function setAutoCheckin(on) {
    persist.autoCheckin = !!on;
    store.set({ autoCheckin: !!on });
  }

  // Setup → "Open facing pages as spreads (beta)" (decision 9). It only
  // shows or hides Open Spread and Open All Pages: a spread already open
  // stays on the Pages tab with its Check In either way.
  function setSpreadsBeta(on) {
    persist.spreadsBeta = !!on;
    if (prefs) prefs.write({ spreadsBeta: !!on });
    store.set({ spreadsBeta: !!on });
  }

  // ── Background: lock heartbeat and the close sweep ────────────────
  //
  // Timers live on the global and are cleared before new ones start, so a
  // panel reload in a surviving context can never stack two of each.

  function stopTimers() {
    for (const k of ['heartbeatTimer', 'sweepTimer', 'safetyTimer']) {
      if (persist[k]) { clearInterval(persist[k]); persist[k] = null; }
    }
  }

  function startTimers() {
    stopTimers();
    persist.sweepTimer = setInterval(() => { sweep().catch(() => {}); }, SWEEP_MS);
    persist.heartbeatTimer = setInterval(() => { heartbeat().catch(() => {}); }, HEARTBEAT_MS);
    persist.safetyTimer = setInterval(() => { safetyCopies().catch(() => {}); }, SAFETY_CHECK_MS);
  }

  // After a reload: resume the timers for pages still held, sweep once
  // straight away — a page closed before the reload is already waiting — and
  // renew the locks, which may have run out while InDesign was closed.
  function resume() {
    if (held().length) {
      console.log(`[wvnews-print] resuming for ${fmt.plural(held().length, 'held page')}`);
      startTimers();
      sweep().catch(() => {});
      heartbeat().catch(() => {});
    }
    // Named as the Checked out list names them: a spread or a document once,
    // by its pages ("A1–A12"), and pages in folio order.
    const back = (persist.restoredFolios || []).map((k) => (store.state.checkouts || {})[k]).filter(Boolean);
    persist.restoredFolios = [];
    if (back.length) {
      const names = [];
      for (const co of back.slice().sort((a, b) => fmt.compareFolio(a.folio, b.folio))) {
        const name = co.spread ? String(co.spread).replace('-', '–') : co.folio;
        if (!names.includes(name)) names.push(name);
      }
      store.set({ message: { kind: 'info', text: `What you had checked out when InDesign closed is still yours: ${listOf(names)}. `
        + 'Reopen to keep working, or Check In to send what you saved.' } });
    }
  }

  async function heartbeat() {
    const list = held();
    if (!list.length) { stopTimers(); return; }
    for (const co of list) {
      try {
        const r = await api.heartbeatPage({ editionId: co.editionId, folio: co.folio });
        if (r && r.page && r.page.lock) {
          keep({ ...(recordFor(co.editionId, co.folio) || co), lock: r.page.lock });
          if (store.state.edition && store.state.edition.id === co.editionId) setPageFile(co.folio, r.page);
        }
      } catch (err) {
        if (err.statusCode !== 423) continue;
        // Ran out (InDesign was closed, or the Mac slept) and nobody has the
        // page now: take it back, unless it has moved on without you.
        const theirs = err.lock && lockIsLive(err.lock) && !sameHolder(err.lock, co.lock);
        const back = theirs ? { taken: err.lock } : await retake(co);
        if (back.held) continue;
        const sp = spreadOf(co);
        forget(co.editionId, co.folio);
        const why = back.taken ? `was taken by ${holderOf(back.taken)}`
          : back.moved ? `ran out, and ${co.folio} has been checked in as v${back.moved} since`
            : 'ran out and could not be renewed';
        const keepIt = id.findOpenDocByTempPath(co.tempPath) || sp
          ? (sp ? ` Use File → Save As to keep ${spreadName(sp)}, then Check In on it to keep the other ${sp.folios.length > 2 ? 'pages' : 'page'}.`
            : ' Your work is still in its window: use File → Save As to keep a copy.')
          : ` What you saved is still on this Mac: ${co.tempPath}`;
        store.set({ message: { kind: 'error', text: `Your lock on ${co.folio} ${why}. Your copy has NOT been uploaded.${keepIt}` } });
      }
    }
  }

  const sameHolder = (a, b) => !!a && !!b && ((a.uid && a.uid === b.uid) || (a.email && a.email === b.email));

  // Take back a page whose lock ran out. Looks before locking, because a lock
  // cannot be given back without a new version: a page someone has checked in
  // since, or holds now, is left alone. → { held } | { moved: version } |
  // { taken: lock } | {}
  async function retake(co) {
    try {
      const rows = await api.listEditionPages(co.editionId);
      const row = (rows || []).find((r) => r.folio === co.folio);
      if (!row) return {};
      if (lockIsLive(row.lock) && !sameHolder(row.lock, co.lock)) return { taken: row.lock };
      if (co.version != null && Number(row.currentVersion) !== Number(co.version)) return { moved: row.currentVersion };
      const r = await api.checkoutPage({ editionId: co.editionId, folio: co.folio, host: host.hostname() });
      keep({ ...(recordFor(co.editionId, co.folio) || co), lock: r.page && r.page.lock });
      if (store.state.edition && store.state.edition.id === co.editionId) setPageFile(co.folio, r.page);
      console.log(`[wvnews-print] ${co.folio}: lock had run out, taken back`);
      return { held: true };
    } catch (err) {
      return err.statusCode === 423 && err.lock ? { taken: err.lock } : {};
    }
  }

  // Check in pages whose window the operator has closed.
  async function sweep() {
    if (store.state.activity) return;
    refreshOpenDocs();
    if (!store.state.autoCheckin) return;
    for (const co of held()) {
      if (store.state.activity) return;                       // a user action started
      if (co.spread || co.splitFrom) continue;                // spreads: Check In only (decision 8)
      if (co.restored) continue;                              // from before a restart: yours to send
      if (id.findOpenDocByTempPath(co.tempPath)) continue;    // still open
      let bytes;
      try { bytes = await id.readPageBytes(co.fileName); }
      catch { continue; }                                     // closed, nothing saved
      if (co.openedBytes != null && bytes.byteLength === co.openedBytes) continue;  // looked at, not edited
      try {
        const r = await api.checkinPage({
          editionId: co.editionId, folio: co.folio, bytes,
          note: 'Checked in automatically when the page was closed',
        });
        if (store.state.edition && store.state.edition.id === co.editionId) setPageFile(co.folio, r.page);
        await recordArt(co, bytes.byteLength);
        forget(co.editionId, co.folio);
        store.set({ message: { kind: 'success', text: `${co.folio} checked in as v${r.page && r.page.currentVersion} when you closed it.` } });
        sendPreview(co.editionId, co.folio, r.page && r.page.currentVersion, await id.previewOfBytes(bytes));
      } catch (err) {
        // Once per page, not every ten seconds.
        if (store.state.sweepWarned !== co.folio) {
          store.set({
            sweepWarned: co.folio,
            message: { kind: 'error', text: `${co.folio} was closed but could not be checked in: ${err.message}` },
          });
        }
      }
    }
  }

  return {
    held, heldFor, recordFor, spreadsFor, refreshFiles, refreshOpenDocs,
    open, show, reopen, ensureFront, checkin, checkinAll, openSpread, openEdition, checkinSpread,
    rebuild, confirmRebuild, cancelRebuild, updateAds, requestBuild, cancelBuild, build, refreshPlacedAds,
    pickSnippet, cancelSnippet, changeSnippet,
    setAutoCheckin, setSpreadsBeta, resume, stopTimers, sweep, heartbeat, safetyCopies,
  };
}

// Whether the website's current version of a page is just as a build, or the
// template, left it. One that cannot be told counts as worked on.
function asBuilt(file) {
  if (!file) return false;
  if (!(Number(file.currentVersion) > 0)) return true;
  const v = (file.versions || []).find((x) => x && x.version === file.currentVersion);
  return !!v && (v.savedBy === 'system' || v.note === 'Built by plugin');
}

// The pages as the plan saves them, with `folio` given `snippetId`. Every
// page goes: the website gives a page left out of a snippet-only save no
// snippet at all (api/print/editions/[id] PATCH).
function planPagesWith(pages, folio, snippetId) {
  return (pages || []).map((p) => ({
    folio: p.folio,
    snippetId: p.folio === folio ? (snippetId || null) : (p.snippetId || null),
  }));
}

// What Details says after a snippet changed on a page, the lines that need a
// look pushed to `warnings` too. `r` is changeSnippetOnPage's result.
function snippetChangeLines(folio, was, now, r, warnings) {
  const lines = [];
  const warn = (line) => { warnings.push(line); lines.push(`   ! ${line}`); };
  if (r.removed) lines.push(`Took ${r.removed === 1 ? '1 piece' : `${r.removed} pieces`} of ${was} off ${folio}.`);
  if (r.kept.length) {
    warn(`Left ${r.kept.join(', ')} on ${folio}: ${r.kept.length === 1 ? 'it holds' : 'they hold'} a story, photo or ad. Move or delete ${r.kept.length === 1 ? 'it' : 'them'} by hand.`);
  }
  if (r.unmarked && was !== 'no snippet') {
    warn(`${folio} was built before the plugin marked snippet pieces, so ${was} is still on it. Delete it by hand.`);
  }
  if (now !== 'no snippet') {
    if (r.placed) lines.push(`Placed ${now} on ${folio}, where it was drawn.`);
    else warn(`SNIPPET FAILED TO LAND — ${now} downloaded but nothing appeared on ${folio}.`);
  }
  if (r.overset) warn('The classifieds now run past their last box. Add a box on a later page, then place them again.');
  return lines;
}

// ── Stories threaded across a page edge (check-in of a run document) ──
//
// splitSpread refuses a story threaded from one page to another, except the
// liners, and says where each one is: { text, pages, unlabelled }. Krista,
// 2026-12-21, in a 16-page YBB: the message named no page, and the story was
// the liners themselves, run through boxes without the classified-body label.

const LINER_LABEL = 'classified-body';

function listOfPlaces(folios) {
  const named = (folios || []).map((f) => (f ? String(f) : 'the pasteboard'));
  return named.length < 2 ? (named[0] || '') : `${named.slice(0, -1).join(', ')} and ${named[named.length - 1]}`;
}

// An entry from a splitSpread older than the pages it names: just its text.
const asThreadedStory = (s) => (typeof s === 'string' ? { text: s, pages: [], unlabelled: [] } : (s || {}));

// The refusal, for the run document named `docName`, without "Nothing was
// uploaded".
function threadedAcrossSaid(stories, docName) {
  const all = (stories || []).map(asThreadedStory);
  const liners = all.filter((s) => (s.unlabelled || []).length);
  const others = all.filter((s) => !(s.unlabelled || []).length);
  const said = [];
  if (liners.length) {
    const where = [...new Set(liners.flatMap((s) => s.unlabelled))];
    const many = where.length > 1;
    said.push(`The liners run through ${many ? 'boxes' : 'a box'} on ${listOfPlaces(where)} with no ${LINER_LABEL} label, `
      + `so they cannot be cut at ${many ? 'those pages' : 'that page'}. Select ${many ? 'each' : 'it'}, `
      + `type ${LINER_LABEL} in Window → Utilities → Script Label, then check in again.`);
  }
  if (others.length === 1 && (others[0].pages || []).length) {
    said.push(`A story is threaded across ${listOfPlaces(others[0].pages)} in ${docName}, and only the liners can be cut at a page edge. `
      + 'Unthread it, then check in again.');
  } else if (others.length) {
    const where = [...new Set(others.flatMap((s) => s.pages || []))];
    said.push(`${others.length > 1 ? `${others.length} stories are` : 'A story is'} threaded across page edges in ${docName}`
      + `${where.length ? ` (on ${listOfPlaces(where)})` : ''}, and only the liners can be cut there. `
      + `Unthread ${others.length > 1 ? 'them' : 'it'}, then check in again.`);
  }
  return said.join(' ');
}

// One line of the details for a refused story: its first words and where.
function threadedStoryLine(s) {
  const story = asThreadedStory(s);
  const notes = [];
  if ((story.pages || []).length) notes.push(listOfPlaces(story.pages));
  if ((story.unlabelled || []).length) notes.push(`no ${LINER_LABEL} label on ${listOfPlaces(story.unlabelled)}`);
  return `“${story.text || ''}…”${notes.length ? ` (${notes.join('; ')})` : ''}`;
}

module.exports = { createPages, planPagesWith, snippetChangeLines, threadedAcrossSaid, threadedStoryLine };
