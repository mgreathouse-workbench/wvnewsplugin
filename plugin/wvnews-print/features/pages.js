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
// open as ONE InDesign document. On the website they stay two pages, with two
// locks, two files and two versions; only this panel knows they are open
// together. Each page keeps an ordinary check-out record, marked with the
// spread it belongs to, and the spread has a record of its own. The page
// records' files are the untouched downloads the split rebuilds from, so
// nothing here may upload one of them or download over it while the spread
// holds it: every single-page path below refuses a spread's page, or hands it
// to the spread.

const PHASE = {
  checkout: 'locking the page',
  create: 'opening the template',
  download: 'downloading the snippet',
  place: 'placing content',
  save: 'checking in',
};
const HEARTBEAT_MS = 5 * 60 * 1000;   // server lock TTL is 90 minutes
const SWEEP_MS = 10 * 1000;

function createPages(ctx) {
  const { store, run, api, id, fmt, persist, fail, host, spreadPairs } = ctx;

  // ── Check-out records ─────────────────────────────────────────────
  //
  // Kept on the global so a panel reload does not forget which pages are open.
  // Keyed `<editionId>::<folio>`.

  const key = (editionId, folio) => `${editionId}::${folio}`;
  const held = () => Object.values(store.state.checkouts || {});
  const heldFor = (editionId) => held().filter((c) => c.editionId === editionId);
  const recordFor = (editionId, folio) => (store.state.checkouts || {})[key(editionId, folio)] || null;

  function keep(co) {
    const checkouts = { ...store.state.checkouts, [key(co.editionId, co.folio)]: co };
    persist.checkouts = checkouts;
    store.set({ checkouts });
  }
  function forget(editionId, folio) {
    const checkouts = { ...store.state.checkouts };
    delete checkouts[key(editionId, folio)];
    persist.checkouts = checkouts;
    store.set({ checkouts });
    if (!Object.keys(checkouts).length) stopTimers();
  }
  function setPageFile(folio, page) {
    if (!page) return;
    store.set({ pageFiles: { ...store.state.pageFiles, [folio]: page } });
  }

  // ── Spread records ────────────────────────────────────────────────
  //
  // Kept on the global beside the check-outs, keyed `<editionId>::A2-A3`:
  //   { editionId, key: 'A2-A3', left: 'A2', right: 'A3', tempPath, fileName,
  //     files: { A2: 'wv_…_A2.indd', A3: … }, versions: { A2: 6, A3: 4 },
  //     landed: { A2: 7 }, openedAt }
  // `files` are the pages' own temp files, which the split rebuilds. `landed`
  // holds the pages already checked in from it, so after a failed second
  // upload, Check In again sends only the page that is not in yet.

  const allSpreads = () => store.state.spreads || {};
  const spreadsFor = (editionId) => Object.values(allSpreads()).filter((sp) => sp.editionId === editionId);
  const spreadRecord = (editionId, spreadKey) => allSpreads()[key(editionId, spreadKey)] || null;
  const spreadLabel = (sp) => `${sp.left}–${sp.right}`;

  // The spread a page record belongs to. A page marked for a spread whose
  // record is missing still counts as in it: the guards below must fail safe,
  // because that page's file is the untouched download.
  function spreadOf(co) {
    if (!co || !co.spread) return null;
    const sp = spreadRecord(co.editionId, co.spread);
    if (sp) return sp;
    const [left, right] = String(co.spread).split('-');
    return { editionId: co.editionId, key: co.spread, left, right, missing: true };
  }

  // A spread named by its key ('A2-A3') or by either of its pages.
  function findSpread(editionId, ref) {
    return spreadRecord(editionId, ref)
      || spreadsFor(editionId).find((sp) => sp.left === ref || sp.right === ref)
      || null;
  }

  function keepSpread(sp) {
    const spreads = { ...allSpreads(), [key(sp.editionId, sp.key)]: sp };
    persist.spreads = spreads;
    store.set({ spreads });
  }
  function forgetSpread(editionId, spreadKey) {
    const spreads = { ...allSpreads() };
    delete spreads[key(editionId, spreadKey)];
    persist.spreads = spreads;
    store.set({ spreads });
  }

  // Give up on a spread that can no longer be checked in (a lock is gone),
  // after it has been split. Any page still held becomes an ordinary
  // check-out whose file is its half of the spread, with the changes made
  // there, so Check In on it sends them. `splitFrom` keeps the close sweep
  // off it: whether to send it is the operator's call. → the folios still held.
  function releaseSpread(sp) {
    forgetSpread(sp.editionId, sp.key);
    const still = [];
    for (const folio of [sp.left, sp.right]) {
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
    const names = hit.map(spreadLabel).join(', ');
    const many = hit.length > 1;
    throw fail(`${names} ${many ? 'are' : 'is'} open as a spread${why}. Check ${many ? 'them' : 'it'} in first, then ${what}.`);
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

  // ── Open (check out) ──────────────────────────────────────────────

  const holderOf = (lock) => (lock && (lock.displayName || lock.email)) || 'someone else';

  // Lock, download, open. Used by the Open button and by auto-paginate.
  async function openPage(folio, progress = () => {}) {
    const ed = currentEdition();
    // Downloading would write over the file the spread is split from.
    const sp = spreadOf(recordFor(ed.id, folio));
    if (sp) throw fail(`${folio} is open in the ${spreadLabel(sp)} spread.`);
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
      // Length of the file as downloaded. If it is unchanged when the window
      // closes, nothing was saved, and auto check-in adds no version.
      openedBytes: opened.bytes == null ? null : opened.bytes,
    });
    setPageFile(folio, co.page);
    startTimers();
    refreshOpenDocs();
    return blank;
  }

  function open(folio) {
    const ed = store.state.edition;
    if (ed && spreadOf(recordFor(ed.id, folio))) { show(folio); return undefined; }
    return run(`Opening ${folio}`, async ({ progress }) => {
      const blank = await openPage(folio, progress);
      return blank
        ? `${folio} opened as a blank page — this publication has no template yet, so your first check-in becomes v1.`
        : `${folio} is open in InDesign.`;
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
        store.set({ message: { kind: 'error', text: `The ${spreadLabel(sp)} spread's window is closed. Check it in to send what you saved.` } });
      }
      return;
    }
    if (!id.bringPageToFront(ed.id, ref)) {
      store.set({ message: { kind: 'error', text: `${ref}'s window is not open. Use Open to download it again.` } });
    }
  }

  // Make `folio` the front document, opening it if it is not checked out.
  // Auto-paginate places into whatever is in front, so this runs first.
  async function ensureFront(folio, progress = () => {}) {
    const ed = currentEdition();
    // Paginate places at ruler coordinates, which land on the wrong page in a
    // spread (DESIGN-spread-documents.md, decision 10).
    refuseSpreadPages(ed.id, [folio], `paginate ${folio}`, ', and Paginate is not available in a spread yet');
    if (id.activeDocIsPage(ed.id, folio).ok) return;
    const co = recordFor(ed.id, folio);
    if (co) {
      if (id.findOpenDocByTempPath(co.tempPath)) {
        if (id.bringPageToFront(ed.id, folio)) return;
        throw fail(`${folio} is open but InDesign would not bring it to the front. Click its window, then try again.`);
      }
      throw fail(`${folio} is checked out but its window is closed. Check it in from the Pages tab, then try again.`);
    }
    progress(`opening ${folio}`);
    await openPage(folio, progress);
    if (!id.activeDocIsPage(ed.id, folio).ok && !id.bringPageToFront(ed.id, folio)) {
      throw fail(`${folio} opened, but it is not the front document. Click its window, then try again.`);
    }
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
    if (sp) throw fail(`${co.folio} is part of the ${spreadLabel(sp)} spread. Check in the spread.`);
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
    if (doc) await id.closePageDoc(doc);
    forget(co.editionId, co.folio);
    refreshOpenDocs();
    return { version: result.page && result.page.currentVersion, fromDisk };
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
      store.set({ message: { kind: 'error', text: `${folio} is part of the ${spreadLabel(sp)} spread. Check in the spread.` } });
      return undefined;
    }
    return run(`Checking in ${folio}`, async () => {
      const r = await checkinRecord(co);
      return `${folio} checked in as v${r.version}${r.fromDisk ? ' from the file you saved' : ''}.`;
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
        n += sp ? [sp.left, sp.right].filter((f) => recordFor(ed.id, f)).length : 1;
        progress(`${name} (${n} of ${list.length})`);
        try {
          if (sp) {
            seen.add(sp.key);
            const r = await checkinSpreadRecord(sp, progress);
            for (const f of [sp.left, sp.right]) if (r.checkedIn[f]) done.push(`${f} → v${r.checkedIn[f]}`);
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
  //   id.assembleSpread({ editionId, key, left: { folio, arrayBuffer },
  //                       right: { folio, arrayBuffer }, label })
  //     Writes each download to its page's usual temp file, closed and
  //     untouched, builds wv_<edition>_<key>.indd from them, stamps it with
  //     `label` and opens it in a window.
  //     → { tempPath, fileName, pages: { [folio]: { tempPath, fileName, bytes } } }
  //
  //   id.splitSpread({ editionId, key, fileName, doc, left: { folio, fileName },
  //                    right: { folio, fileName }, folios })
  //     Saves the spread (or opens it from disk when `doc` is null, its window
  //     closed) and refuses a story threaded across the gutter. Otherwise it
  //     rebuilds each page named in `folios` inside its own file, saves over
  //     that file and returns the bytes. A retry splits into a file an earlier
  //     split already wrote, so the page is replaced whole each time.
  //     → { threadsAcross: [excerpt], gutterItems: [name],
  //         pages: { [folio]: ArrayBuffer } }  (no pages when threadsAcross has any)
  //
  // Both files are named with cloudPageTempName(editionId, key), so
  // bringPageToFront(editionId, 'A2-A3') finds the spread's window.

  const lockIsLive = (lock) => !!lock && !lock.expired && fmt.minutesLeft(lock.expiresAt) > 0;

  // Open a facing pair as one document. `folio` is either half.
  //
  // The plugin cannot give a lock back without checking in a new version
  // (breaking one is admin-only), so it looks at both locks before taking
  // either: taking A2 and then failing on A3 would leave A2 held for 90
  // minutes with nothing open. When the partner is not free, the free page
  // opens on its own, as an ordinary check-out, and the message says why.
  function openSpread(folio) {
    const ed = store.state.edition;
    const pair = ed && spreadPairs.spreadFor(ed.pages, folio);
    const label = pair ? `${pair.left}–${pair.right}` : folio;
    return run(`Opening ${label}`, async ({ progress }) => {
      currentEdition();
      if (!pair) throw fail(`${folio} has no facing page, so it opens on its own.`);
      if (spreadRecord(ed.id, pair.key)) {
        show(pair.key);
        return { kind: 'info', text: `${label} is already open.` };
      }
      const folios = [pair.left, pair.right];
      const alone = folios.find((f) => recordFor(ed.id, f));
      if (alone) throw fail(`${alone} is already open on its own. Check it in, then open ${label} as a spread.`);

      progress('checking who has the pages');
      const rows = await api.listEditionPages(ed.id);
      const byFolio = Object.fromEntries((rows || []).map((r) => [r.folio, r]));
      store.set({ pageFiles: byFolio, pageFilesLoaded: true });
      const noFile = folios.filter((f) => !(byFolio[f] && Number(byFolio[f].currentVersion) > 0));
      if (noFile.length) {
        throw fail(`${noFile.join(' and ')} ${noFile.length > 1 ? 'have' : 'has'} no file yet, so ${label} cannot open as a spread.`);
      }
      const busy = folios.filter((f) => lockIsLive(byFolio[f].lock));
      if (busy.length === 2) {
        throw fail(`${pair.left} is open by ${holderOf(byFolio[pair.left].lock)} and ${pair.right} by ${holderOf(byFolio[pair.right].lock)}.`);
      }
      if (busy.length === 1) {
        const free = folios.find((f) => f !== busy[0]);
        await openPage(free, progress);
        return { kind: 'warning', text: `${busy[0]} is open by ${holderOf(byFolio[busy[0]].lock)}, so ${free} opened on its own.` };
      }

      // Both free a moment ago. Lock left, then right; whoever wins a race
      // for either, the page already locked still opens.
      progress(`locking ${pair.left}`);
      let coL;
      try {
        coL = await api.checkoutPage({ editionId: ed.id, folio: pair.left, host: host.hostname() });
      } catch (err) {
        if (err.statusCode !== 423) throw err;
        await openPage(pair.right, progress);
        return { kind: 'warning', text: `${pair.left} was just opened by ${holderOf(err.lock)}, so ${pair.right} opened on its own.` };
      }
      progress(`locking ${pair.right}`);
      let coR;
      try {
        coR = await api.checkoutPage({ editionId: ed.id, folio: pair.right, host: host.hostname() });
      } catch (err) {
        await openWithCheckout(ed, pair.left, coL, progress);
        const why = err.statusCode === 423 ? `was just opened by ${holderOf(err.lock)}` : `could not be locked (${err.message})`;
        return { kind: 'warning', text: `${pair.right} ${why}, so ${pair.left} opened on its own.` };
      }

      const cos = { [pair.left]: coL, [pair.right]: coR };
      const versions = Object.fromEntries(folios.map((f) => [f, cos[f].page ? cos[f].page.currentVersion : null]));
      const bytes = {};
      let made;
      try {
        for (const f of folios) {
          if (!cos[f].downloadUrl) throw new Error(`the website sent no file for ${f}`);
          progress(`downloading ${f}`);
          bytes[f] = await api.fetchPageBinary(cos[f].downloadUrl);
        }
        progress('putting the spread together');
        made = await id.assembleSpread({
          editionId: ed.id,
          key: pair.key,
          left: { folio: pair.left, arrayBuffer: bytes[pair.left] },
          right: { folio: pair.right, arrayBuffer: bytes[pair.right] },
          label: { editionId: ed.id, key: pair.key, folios, versions, assembledAt: new Date().toISOString() },
        });
      } catch (err) {
        // Both locks are held. Open each page on its own rather than leave
        // them locked with nothing open.
        for (const f of folios) await openWithCheckout(ed, f, cos[f], progress, bytes[f] || null);
        return { kind: 'warning', text: `Could not put ${label} together (${err.message}), so ${pair.left} and ${pair.right} opened on their own.` };
      }
      for (const f of folios) {
        const file = made.pages[f];
        keep({
          editionId: ed.id,
          folio: f,
          tempPath: file.tempPath,
          fileName: file.fileName,
          lock: cos[f].page && cos[f].page.lock,
          openedBytes: file.bytes == null ? null : file.bytes,
          spread: pair.key,
        });
        setPageFile(f, cos[f].page);
      }
      keepSpread({
        editionId: ed.id, key: pair.key, left: pair.left, right: pair.right,
        tempPath: made.tempPath, fileName: made.fileName,
        files: Object.fromEntries(folios.map((f) => [f, made.pages[f].fileName])),
        versions, landed: {}, openedAt: Date.now(),
      });
      startTimers();
      refreshOpenDocs();
      return `${label} is open in InDesign as one spread.`;
    });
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
      const lines = [sp.left, sp.right].filter((f) => r.checkedIn[f]).map((f) => `${f} → v${r.checkedIn[f]}`);
      return {
        text: `Checked in ${spreadLabel(sp)}: ${lines.join(', ')}.`,
        details: (r.gutterItems || []).length
          ? `Across the gutter, so on both pages:\n${r.gutterItems.map((g) => `  ${g}`).join('\n')}` : '',
      };
    });
  }

  // Save, split, heartbeat both, then upload left, then right
  // (DESIGN-spread-documents.md §3.3 and decision 7). Nothing is uploaded
  // unless every page still to go has its lock. After a failed upload the
  // spread stays open, and checking it in again sends only what is not in.
  // → { checkedIn: { [folio]: version }, gutterItems }
  async function checkinSpreadRecord(sp, progress = () => {}) {
    if (sp.missing) {
      throw fail(`This panel lost its record of the ${spreadLabel(sp)} spread, so it cannot split it. `
        + 'Use File → Save As to keep your work; the locks run out by themselves.');
    }
    const label = spreadLabel(sp);
    const landed = { ...(sp.landed || {}) };
    const pending = [sp.left, sp.right].filter((f) => !landed[f]);
    const inAlready = () => Object.keys(landed).map((f) => `${f} is in as v${landed[f]}.`).join(' ');
    const fileOf = (f) => (sp.files && sp.files[f]) || (recordFor(sp.editionId, f) || {}).fileName || fmt.pageFileName(sp.editionId, f);

    const doc = id.findOpenDocByTempPath(sp.tempPath);
    progress('saving and splitting the spread');
    const split = await id.splitSpread({
      editionId: sp.editionId, key: sp.key, fileName: sp.fileName, doc,
      left: { folio: sp.left, fileName: fileOf(sp.left) },
      right: { folio: sp.right, fileName: fileOf(sp.right) },
      folios: pending,
    });
    if ((split.threadsAcross || []).length) {
      throw fail(`A story runs across the gutter between ${sp.left} and ${sp.right}, and a page file cannot hold that. `
        + 'Unthread it, then check in again. Nothing was uploaded.',
      split.threadsAcross.map((t) => `“${t}…”`));
    }

    // A lock that is gone, found before anything was sent or by the upload
    // itself. The page cannot go in. The spread is given up: what is left
    // becomes an ordinary check-out holding its split half.
    const lostLock = (lost) => {
      forget(sp.editionId, lost);
      const still = releaseSpread(sp);
      refreshFiles().catch(() => {});
      const sent = Object.keys(landed).length;
      return fail(`Your lock on ${lost} is gone, so ${sent ? `${lost} was NOT uploaded. ${inAlready()}` : 'nothing was uploaded.'}`
        + ` ${lost}'s changes are only in the spread window: use File → Save As to keep a copy.`
        + (still.length ? ` ${still.join(' and ')} is still checked out to you, now on its own with your changes from the spread: Check In sends it.` : ''));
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

    let current = sp;
    for (const f of pending) {
      const bytes = split.pages && split.pages[f];
      if (!bytes) throw fail(`The split gave nothing for ${f}, so it was not uploaded. ${inAlready()}`);
      progress(`uploading ${f}`);
      let result;
      try {
        result = await api.checkinPage({ editionId: sp.editionId, folio: f, bytes, note: `Checked in from spread ${label}` });
      } catch (err) {
        if (err.statusCode === 423) throw lostLock(f);
        throw fail(`${f} did not check in: ${err.message}. ${inAlready() || 'Nothing was uploaded.'}`
          + ` The spread is still open; check it in again to send ${f}.`);
      }
      landed[f] = result.page && result.page.currentVersion;
      current = { ...current, landed: { ...landed } };
      keepSpread(current);
      if (store.state.edition && store.state.edition.id === sp.editionId) setPageFile(f, result.page);
      forget(sp.editionId, f);
    }

    if (doc) await id.closePageDoc(doc);
    forgetSpread(sp.editionId, sp.key);
    refreshOpenDocs();
    return { checkedIn: landed, gutterItems: split.gutterItems || [] };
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

  function rebuild(folio) {
    return run(`Rebuilding ${folio}`, async ({ progress }) => {
      const ed = await ctx.editions.refreshCurrent();
      if (!ed) throw fail('Choose an edition first.');
      const page = (ed.pages || []).find((p) => p.folio === folio);
      if (!page) throw fail(`${folio} is not a page of ${ed.id}.`);
      refuseSpreadPages(ed.id, [folio], `rebuild ${folio}`);
      closeForBuild(ed.id, [folio]);
      const result = await id.buildEditionPages({ ...ed, pages: [page] }, store.state.snippetsById,
        (p) => progress(PHASE[p.phase] || p.phase));
      const r = (result.results || [])[0];
      if (!r) throw fail('The build reported nothing for this page.');
      const note = r.saved ? retireSuperseded(ed.id, folio) : null;
      const liners = r.saved ? await recordBuiltLiners(ed, r) : '';
      setPageFile(folio, r.page || null);
      await refreshFiles();
      const details = [resultLine(r), ...(r.diag || []).map((d) => `   ${d}`), ...(note ? [note] : []), ...(liners ? [`   ! ${liners}`] : [])];
      if (!r.saved) throw fail(`${folio} did not build: ${r.error || 'unknown error'}`, details);
      return { text: `Rebuilt ${folio}${r.version ? ` as v${r.version}` : ''}.`, details: details.join('\n') };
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
      for (const r of result.results || []) {
        lines.push(resultLine(r));
        for (const d of r.diag || []) lines.push(`   ${d}`);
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
        throw fail(`${result.failed} of ${n} pages did not build.`, lines);
      }
      return { text: `Built ${fmt.plural(n, 'page')} and checked them in.`, details: lines.join('\n') };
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
      const r = await id.refreshPlacedAdsOnActivePage(ed.id);
      if (!r.checked) return { kind: 'info', text: 'The active page has no labelled ad wells.' };
      const details = [...(r.details || [])];
      const folio = safeRead(() => (id.activeDocFolio ? id.activeDocFolio() : id.activePageLabel()));
      const docName = safeRead(() => id.activeDocument().name);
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
        kind: (r.failed || unrecorded) ? 'warning' : 'success',
        text: `${r.replaced} of ${fmt.plural(r.checked, 'ad well')} updated${r.failed ? `, ${r.failed} failed` : ''}.`
          + (r.replaced ? ' Check the page in to publish the change.' : ''),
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

  // ── Background: lock heartbeat and the close sweep ────────────────
  //
  // Timers live on the global and are cleared before new ones start, so a
  // panel reload in a surviving context can never stack two of each.

  function stopTimers() {
    for (const k of ['heartbeatTimer', 'sweepTimer']) {
      if (persist[k]) { clearInterval(persist[k]); persist[k] = null; }
    }
  }

  function startTimers() {
    stopTimers();
    persist.sweepTimer = setInterval(() => { sweep().catch(() => {}); }, SWEEP_MS);
    persist.heartbeatTimer = setInterval(() => { heartbeat().catch(() => {}); }, HEARTBEAT_MS);
  }

  // After a reload: resume the timers for pages still held, and sweep once
  // straight away — a page closed before the reload is already waiting.
  function resume() {
    if (held().length) {
      console.log(`[wvnews-print] resuming for ${fmt.plural(held().length, 'held page')}`);
      startTimers();
      sweep().catch(() => {});
    }
  }

  async function heartbeat() {
    const list = held();
    if (!list.length) { stopTimers(); return; }
    for (const co of list) {
      try {
        const r = await api.heartbeatPage({ editionId: co.editionId, folio: co.folio });
        if (r && r.page && r.page.lock) {
          keep({ ...co, lock: r.page.lock });
          if (store.state.edition && store.state.edition.id === co.editionId) setPageFile(co.folio, r.page);
        }
      } catch (err) {
        if (err.statusCode === 423) {
          const sp = spreadOf(co);
          forget(co.editionId, co.folio);
          store.set({ message: { kind: 'error', text: `Your lock on ${co.folio} was broken by someone else. Your copy has NOT been uploaded.`
            + (sp ? ` Use File → Save As to keep the ${spreadLabel(sp)} spread, then Check In on it to keep the other page.` : '') } });
        }
      }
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
        forget(co.editionId, co.folio);
        store.set({ message: { kind: 'success', text: `${co.folio} checked in as v${r.page && r.page.currentVersion} when you closed it.` } });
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
    open, show, ensureFront, checkin, checkinAll, openSpread, checkinSpread,
    rebuild, requestBuild, cancelBuild, build, refreshPlacedAds,
    setAutoCheckin, resume, stopTimers, sweep, heartbeat,
  };
}

module.exports = { createPages };
