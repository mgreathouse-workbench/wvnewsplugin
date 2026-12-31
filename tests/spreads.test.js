// Spreads in the Pages feature: opening a facing pair as one document, checking
// it back in as two pages, and every single-page path refusing a spread's page
// (DESIGN-spread-documents.md §3 and §7). Then the same for a whole YBB edition
// as one document (§10), and check-outs that outlive InDesign quitting or
// crashing. InDesign is faked: assembleSpread and splitSpread are the
// interface indesign.js has to provide.
//
//   npm test

const test = require('node:test');
const assert = require('node:assert/strict');

const { createPages } = require('../plugin/wvnews-print/features/pages.js');
const { fail } = require('../plugin/wvnews-print/ui/actions.js');
const fmt = require('../plugin/wvnews-print/ui/format.js');
const spreadPairs = require('../plugin/wvnews-print/spread-pairs.js');

const ED = 'EXT_121826';
const ED_EXT = ED;
// A 4-page section: A2|A3 is its centre spread, the one a newspaper opens.
const FOLIOS_EXT = ['A1', 'A2', 'A3', 'A4'];
const later = () => new Date(Date.now() + 60 * 60000).toISOString();
const brian = () => ({ displayName: 'Brian', expiresAt: later() });
const bytesOf = (n) => ({ byteLength: n });

// One panel with fakes for the API and InDesign. `calls` records what reached
// either, in order, so the tests can say what happened and what did not.
function world(t, opts = {}) {
  const calls = [];
  const locks = { ...(opts.locks || {}) };        // folio → someone else's lock
  const ED = opts.editionId || ED_EXT;
  const FOLIOS = opts.folios || FOLIOS_EXT;
  const versions = { ...(opts.versions || { A1: 3, A2: 6, A3: 4, A4: 2, A5: 2, A6: 5 }) };
  const open = new Set(opts.openDocs || []);      // file names with a window
  const persist = opts.persist || {};
  const disk = [];                                // what heldDisk.write was given
  const store = {
    state: {
      edition: { id: ED, siteId: opts.siteId || 'exponent-telegram', pages: FOLIOS.map((folio) => ({ folio })) },
      checkouts: persist.checkouts || {},
      spreads: persist.spreads || {},
      pageFiles: {},
      autoCheckin: true,
    },
    set(patch) { Object.assign(this.state, patch); },
  };
  const err = (status, msg, lock) => Object.assign(new Error(msg), { statusCode: status, lock: lock || null });
  const hooks = opts.hooks || {};

  const api = {
    async listEditionPages() {
      calls.push('list');
      return FOLIOS.map((folio) => ({ folio, currentVersion: versions[folio], lock: locks[folio] || null }));
    },
    async checkoutPage({ folio }) {
      calls.push(`checkout ${folio}`);
      if (hooks.checkout) hooks.checkout(folio, locks);
      if (locks[folio]) throw err(423, 'Page is checked out', locks[folio]);
      return {
        downloadUrl: `https://x/${folio}`,
        page: { folio, currentVersion: versions[folio], signoff: (opts.signoffs || {})[folio] || null, lock: { email: 'me', expiresAt: later() } },
      };
    },
    async fetchPageBinary(url) {
      const folio = url.split('/').pop();
      calls.push(`download ${folio}`);
      return bytesOf(1000 + versions[folio]);
    },
    async heartbeatPage({ folio }) {
      calls.push(`heartbeat ${folio}`);
      if (hooks.heartbeat) hooks.heartbeat(folio);
      return { page: { folio, lock: { email: 'me', expiresAt: later() } } };
    },
    async recordPlacement(p) {
      if (hooks.record) hooks.record(p);
      calls.push(`record ${p.assetId} on ${p.pageAssignment}`);
    },
    async sendPreview({ folio, version, image }) {
      calls.push(`preview ${folio} v${version} ${image}`);
      if (hooks.preview) hooks.preview(folio);
    },
    async sendSafetyCopy({ folio, folios, bytes }) {
      calls.push(`copy ${folio} (${folios.join('+')}) ${bytes.byteLength}`);
      if (hooks.copy) hooks.copy(folio);
    },
    async updateEditionStatus(editionId, status) { calls.push(`status ${status}`); },
    async checkinPage({ folio, bytes, note }) {
      calls.push(`checkin ${folio}`);
      if (hooks.checkin) hooks.checkin(folio, { bytes, note });
      versions[folio] += 1;
      return { page: { folio, currentVersion: versions[folio], lock: null } };
    },
  };

  const id = {
    async openDownloadedPage({ folio, arrayBuffer }) {
      calls.push(`open ${folio}`);
      const fileName = fmt.pageFileName(ED, folio);
      open.add(fileName);
      return { doc: { name: fileName }, tempPath: `/tmp/${fileName}`, fileName, bytes: arrayBuffer.byteLength };
    },
    async createBlankPage({ folio }) {
      calls.push(`blank ${folio}`);
      const fileName = fmt.pageFileName(ED, folio);
      return { doc: {}, tempPath: `/tmp/${fileName}`, fileName, bytes: null };
    },
    async assembleSpread(args) {
      calls.push(`assemble ${args.key}`);
      if (hooks.assemble) hooks.assemble(args);
      const fileName = fmt.pageFileName(ED, args.key);
      open.add(fileName);
      const page = (p) => {
        const name = fmt.pageFileName(ED, p.folio);
        return { tempPath: `/tmp/${name}`, fileName: name, bytes: p.arrayBuffer.byteLength };
      };
      return { tempPath: `/tmp/${fileName}`, fileName, pages: Object.fromEntries(args.pages.map((p) => [p.folio, page(p)])) };
    },
    async splitSpread(args) {
      calls.push(`split ${args.key} ${args.folios.join('+')}`);
      if (hooks.split) return hooks.split(args);
      return {
        threadsAcross: [],
        gutterItems: ['Rectangle “double truck photo”'],
        pages: Object.fromEntries(args.folios.map((f) => [f, bytesOf(5000)])),
      };
    },
    findOpenDocByTempPath(tempPath) {
      const name = String(tempPath || '').split('/').pop();
      return open.has(name) ? { name } : null;
    },
    bringPageToFront(editionId, ref) {
      calls.push(`front ${ref}`);
      return open.has(fmt.pageFileName(editionId, ref));
    },
    async closePageDoc(doc) { calls.push(`close ${doc.name}`); open.delete(doc.name); },
    openDocumentNames: () => [...open],
    activeDocument: () => ({ name: [...open][0] || '' }),
    activeDocIsPage: () => ({ ok: false }),
    async readPageBytes(fileName) { calls.push(`read ${fileName}`); return bytesOf(opts.diskBytes ? opts.diskBytes() : 7777); },
    async reopenPageFile(fileName) {
      calls.push(`reopen ${fileName}`);
      if (hooks.reopen) hooks.reopen(fileName);
      open.add(fileName);
      return { name: fileName };
    },
    async previewOf() { return opts.pictures ? { image: 'open', pdf: null } : null; },
    async previewOfBytes() { return opts.pictures ? { image: 'file', pdf: null } : null; },
    async copyOf() { return bytesOf(4321); },
    async changedSince(doc) { return !(opts.untouched || []).includes(doc.name); },
    async saveAndReadPageBytes({ fileName }) { calls.push(`save ${fileName}`); return bytesOf(8888); },
    closeOpenPageDoc: () => ({ found: 0, closed: 0 }),
    async refreshOpenedDoc(doc, args) {
      const none = { checked: 0, replaced: 0, photos: 0, headers: 0, failed: 0, details: [], waiting: [], swapped: [] };
      return hooks.art ? { ...none, ...hooks.art(doc, args) } : none;
    },
    async buildEditionPages(...args) { calls.push('build'); return hooks.build ? hooks.build(...args) : { results: [] }; },
  };

  const ctx = {
    store,
    run: (label, fn) => fn({ progress() {} }),
    api, id, fmt, persist, fail, spreadPairs,
    heldDisk: { write: (v) => disk.push(JSON.parse(JSON.stringify(v))) },
    host: { hostname: () => 'mac' },
    editions: { refreshCurrent: async () => store.state.edition },
  };
  const pages = createPages(ctx);
  t.after(() => pages.stopTimers());
  return { pages, calls, store, persist, locks, open, versions, disk };
}

// A2–A3 opened as a spread, with the calls that took cleared.
async function withSpread(t, opts) {
  const w = world(t, opts);
  await w.pages.openSpread('A2');
  w.calls.length = 0;
  return w;
}

// ── Open Spread ────────────────────────────────────────────────────────

test('Open Spread looks first, locks left then right, and records both pages and the spread', async (t) => {
  const { pages, calls, store, persist } = world(t);
  const r = await pages.openSpread('A2');
  assert.equal(r, 'A2–A3 is open in InDesign as one spread.');
  assert.deepEqual(calls, ['list', 'checkout A2', 'checkout A3', 'download A2', 'download A3', 'assemble A2-A3']);
  for (const f of ['A2', 'A3']) {
    const co = pages.recordFor(ED, f);
    assert.equal(co.spread, 'A2-A3');
    assert.equal(co.fileName, `wv_${ED}_${f}.indd`);
  }
  const sp = store.state.spreads[`${ED}::A2-A3`];
  assert.deepEqual([sp.kind, sp.folios, sp.facings, sp.fileName], ['pair', ['A2', 'A3'], [['A2', 'A3']], `wv_${ED}_A2-A3.indd`]);
  assert.deepEqual(sp.versions, { A2: 6, A3: 4 });
  assert.deepEqual(sp.files, { A2: `wv_${ED}_A2.indd`, A3: `wv_${ED}_A3.indd` });
  assert.equal(persist.spreads, store.state.spreads, 'kept on the global, like the check-outs');
  assert.equal(persist.checkouts, store.state.checkouts);
});

test('Open Spread from the right-hand page opens the same pair', async (t) => {
  const { pages, calls } = world(t);
  await pages.openSpread('A3');
  assert.ok(calls.includes('assemble A2-A3'));
});

test('Open Spread on a page with no partner says so and touches nothing', async (t) => {
  const { pages, calls } = world(t);
  await assert.rejects(pages.openSpread('A1'), /A1 has no facing page/);
  assert.deepEqual(calls, []);
});

test('a newspaper opens only the centre spread: any other pair is refused, touching nothing', async (t) => {
  const twelve = Array.from({ length: 12 }, (_, i) => `A${i + 1}`);
  const { pages, calls } = world(t, { folios: twelve, versions: Object.fromEntries(twelve.map((f) => [f, 2])) });
  await assert.rejects(pages.openSpread('A2'), /Only the centre pages of a section run as a spread, so A2 opens on its own\./);
  await assert.rejects(pages.openSpread('A9'), /so A9 opens on its own/);
  assert.deepEqual(calls, []);
  assert.equal(await pages.openSpread('A7'), 'A6–A7 is open in InDesign as one spread.');
  assert.ok(calls.includes('assemble A6-A7'));
});

test('YBB, made as one document, opens whole from Open Spread and from any page\'s Open (decision 18)', async (t) => {
  const a = ybb(t);
  assert.equal(await a.pages.openSpread('A2'), 'A1–A12 is open in InDesign as one document.');
  assert.ok(a.calls.includes('assemble A1-A12'));
  assert.ok(!a.calls.includes('assemble A2-A3'));
  const b = ybb(t);
  assert.equal(await b.pages.open('A6'), 'A1–A12 is open in InDesign as one document.');
  assert.ok(b.calls.includes('assemble A1-A12'));
  for (const f of IN_ORDER) assert.equal(b.pages.recordFor(YBB, f).spread, 'A1-A12');
});

test('Paginate will not open a YBB page on its own', async (t) => {
  const { pages, calls } = ybb(t);
  await assert.rejects(pages.ensureFront('A6'), /A6 opens only with the rest of the edition, as one document, and Paginate is not available in one yet\./);
  assert.deepEqual(calls, []);
});

test('the partner is locked: the free page opens alone, and the locked one is never asked for', async (t) => {
  const { pages, calls, store } = world(t, { locks: { A3: brian() } });
  const r = await pages.openSpread('A2');
  assert.equal(r.kind, 'warning');
  assert.equal(r.text, 'A3 is open by Brian, so A2 opened on its own.');
  assert.ok(!calls.includes('checkout A3'));
  assert.deepEqual(calls, ['list', 'checkout A2', 'download A2', 'open A2']);
  assert.equal(pages.recordFor(ED, 'A2').spread, undefined);
  assert.deepEqual(store.state.spreads, {});
});

test('both pages are locked: nothing is taken', async (t) => {
  const { pages, calls } = world(t, { locks: { A2: brian(), A3: { email: 'kim@x', expiresAt: later() } } });
  await assert.rejects(pages.openSpread('A2'), /A2 is open by Brian and A3 by kim@x/);
  assert.deepEqual(calls, ['list']);
});

test('a lock taken between the look and the lock (right page): the left page still opens', async (t) => {
  const { pages, calls, store } = world(t, {
    hooks: { checkout: (folio, locks) => { if (folio === 'A3') locks.A3 = brian(); } },
  });
  const r = await pages.openSpread('A2');
  assert.equal(r.text, 'A3 was just opened by Brian, so A2 opened on its own.');
  assert.deepEqual(calls, ['list', 'checkout A2', 'checkout A3', 'download A2', 'open A2']);
  assert.ok(pages.recordFor(ED, 'A2'));
  assert.equal(pages.recordFor(ED, 'A3'), null);
  assert.deepEqual(store.state.spreads, {});
});

test('a lock taken between the look and the lock (left page): the right page opens instead', async (t) => {
  const { pages, calls } = world(t, {
    hooks: { checkout: (folio, locks) => { if (folio === 'A2' && !locks.A2) locks.A2 = brian(); } },
  });
  const r = await pages.openSpread('A2');
  assert.equal(r.text, 'A2 was just opened by Brian, so A3 opened on its own.');
  assert.deepEqual(calls, ['list', 'checkout A2', 'checkout A3', 'download A3', 'open A3']);
  assert.ok(pages.recordFor(ED, 'A3'));
});

test('a spread that cannot be put together opens as two pages, so no lock is left with nothing open', async (t) => {
  const { pages, calls, store } = world(t, { hooks: { assemble: () => { throw new Error('duplicate failed'); } } });
  const r = await pages.openSpread('A2');
  assert.equal(r.text, 'Could not put A2–A3 together (duplicate failed), so A2 and A3 opened on their own.');
  assert.deepEqual(calls.slice(-2), ['open A2', 'open A3']);
  assert.equal(calls.filter((c) => c.startsWith('download')).length, 2, 'the downloads are reused, not fetched again');
  assert.equal(pages.recordFor(ED, 'A2').spread, undefined);
  assert.equal(pages.recordFor(ED, 'A3').spread, undefined);
  assert.deepEqual(store.state.spreads, {});
});

test('a page already open on its own is not pulled into a spread', async (t) => {
  const { pages, calls } = world(t);
  await pages.open('A3');
  calls.length = 0;
  await assert.rejects(pages.openSpread('A2'), /A3 is already open on its own/);
  assert.deepEqual(calls, []);
});

// ── Guards on the single-page paths ────────────────────────────────────

test('Check In on one page of a spread is refused and touches nothing', async (t) => {
  const { pages, calls, store } = await withSpread(t);
  assert.equal(pages.checkin('A3'), undefined);
  assert.equal(store.state.message.text, 'A3 is part of the A2–A3 spread. Check in the spread.');
  assert.deepEqual(calls, []);
  assert.ok(pages.recordFor(ED, 'A3'));
});

test('Open and Show on a spread page bring the spread window forward instead of downloading', async (t) => {
  const { pages, calls } = await withSpread(t);
  pages.open('A3');
  pages.show('A2');
  assert.deepEqual(calls, ['front A2-A3', 'front A2-A3']);
});

test('Rebuild, Build Pages and Paginate wait until the spread is checked in', async (t) => {
  const { pages, calls } = await withSpread(t);
  await assert.rejects(pages.rebuild('A3'), /A2–A3 is open as a spread\. Check it in first, then rebuild A3\./);
  await assert.rejects(pages.build(), /A2–A3 is open as a spread\. Check it in first, then build the pages\./);
  await assert.rejects(pages.ensureFront('A2'), /A2–A3 is open as a spread, and Paginate is not available in a spread yet/);
  assert.ok(!calls.includes('build'));
});

test('the close sweep never checks in a spread page, even with its window closed and its file changed', async (t) => {
  const { pages, calls, open } = await withSpread(t);
  open.clear();
  await pages.sweep();
  assert.ok(!calls.some((c) => c.startsWith('checkin') || c.startsWith('read')), calls.join(', '));
});

test('a page marked for a spread whose record is missing is still refused, not uploaded', async (t) => {
  const { pages, calls, store } = await withSpread(t);
  store.state.spreads = {};
  assert.equal(pages.checkin('A2'), undefined);
  assert.match(store.state.message.text, /A2 is part of the A2–A3 spread/);
  await assert.rejects(pages.checkinAll(), /lost its record of the A2–A3 spread/);
  assert.ok(!calls.some((c) => c.startsWith('checkin')));
});

// ── Reload ─────────────────────────────────────────────────────────────

test('a panel reload restores the spread from the global, guards and all', async (t) => {
  const first = await withSpread(t);
  // What app.js does on load: the store starts from the global.
  const again = world(t, { persist: first.persist, openDocs: [`wv_${ED}_A2-A3.indd`] });
  assert.equal(again.pages.recordFor(ED, 'A2').spread, 'A2-A3');
  assert.equal(again.pages.spreadsFor(ED).length, 1);
  assert.equal(again.pages.checkin('A2'), undefined);
  assert.match(again.store.state.message.text, /Check in the spread/);
  again.pages.show('A3');
  assert.deepEqual(again.calls, ['front A2-A3']);
});

// ── Check In Spread ────────────────────────────────────────────────────

test('Check In Spread splits, checks both locks, then uploads left and then right', async (t) => {
  const notes = [];
  const { pages, calls, store, open } = await withSpread(t, { hooks: { checkin: (f, { note }) => notes.push(note) } });
  const r = await pages.checkinSpread('A3');
  assert.deepEqual(calls, [
    'split A2-A3 A2+A3', 'heartbeat A2', 'heartbeat A3', 'checkin A2', 'checkin A3', `close wv_${ED}_A2-A3.indd`,
  ]);
  assert.equal(r.text, 'Checked in A2–A3: A2 → v7, A3 → v5.');
  assert.match(r.details, /double truck photo/);
  assert.deepEqual(notes, ['Checked in from spread A2–A3', 'Checked in from spread A2–A3']);
  assert.equal(pages.recordFor(ED, 'A2'), null);
  assert.equal(pages.recordFor(ED, 'A3'), null);
  assert.deepEqual(store.state.spreads, {});
  assert.ok(!open.has(`wv_${ED}_A2-A3.indd`));
  assert.equal(store.state.pageFiles.A3.currentVersion, 5);
});

test('Check In Spread with the window closed splits the saved file', async (t) => {
  let seen;
  const { pages, open } = await withSpread(t, { hooks: { split: (a) => { seen = a; return { threadsAcross: [], pages: { A2: bytesOf(1), A3: bytesOf(1) } }; } } });
  open.clear();
  await pages.checkinSpread('A2');
  assert.equal(seen.doc, null);
  assert.equal(seen.fileName, `wv_${ED}_A2-A3.indd`);
  assert.deepEqual(seen.pages, [{ folio: 'A2', fileName: `wv_${ED}_A2.indd` }, { folio: 'A3', fileName: `wv_${ED}_A3.indd` }]);
  assert.equal(seen.cutLiners, false, 'a pair never cuts a story');
});

test('a story threaded across the gutter refuses check-in before any lock is touched', async (t) => {
  const { pages, calls } = await withSpread(t, {
    hooks: { split: () => ({ threadsAcross: ['Council votes to'], pages: {} }) },
  });
  await assert.rejects(pages.checkinSpread('A2'), (e) => {
    assert.match(e.message, /A story runs across the gutter between A2 and A3.*Nothing was uploaded/);
    assert.match(e.details, /Council votes to/);
    return true;
  });
  assert.deepEqual(calls, ['split A2-A3 A2+A3']);
  assert.equal(pages.recordFor(ED, 'A2').spread, 'A2-A3');
});

test('a lock found gone before uploading: nothing is uploaded, and the other page is kept with its half', async (t) => {
  const { pages, calls, store } = await withSpread(t, {
    hooks: { heartbeat: (f) => { if (f === 'A3') throw Object.assign(new Error('gone'), { statusCode: 423 }); } },
  });
  await assert.rejects(pages.checkinSpread('A2'), (e) => {
    assert.match(e.message, /^Your lock on A3 is gone, so nothing was uploaded\./);
    assert.match(e.message, /A2 is still checked out to you, now on its own with your changes from the spread: Check In sends it\./);
    return true;
  });
  assert.ok(!calls.some((c) => c.startsWith('checkin')));
  assert.equal(pages.recordFor(ED, 'A3'), null);
  const a2 = pages.recordFor(ED, 'A2');
  assert.equal(a2.spread, undefined);
  assert.equal(a2.splitFrom, 'A2-A3');
  assert.deepEqual(store.state.spreads, {});

  // A2 is now an ordinary check-out, which the sweep still leaves alone.
  calls.length = 0;
  await pages.sweep();
  assert.ok(!calls.some((c) => c.startsWith('checkin')));
  await pages.checkin('A2');
  assert.deepEqual(calls.filter((c) => c.startsWith('checkin')), ['checkin A2']);
});

test('the first upload loses its lock: nothing is in, and the right page is kept with its half', async (t) => {
  const { pages, calls } = await withSpread(t, {
    hooks: { checkin: (f) => { if (f === 'A2') throw Object.assign(new Error('locked'), { statusCode: 423 }); } },
  });
  await assert.rejects(pages.checkinSpread('A2'), /Your lock on A2 is gone, so nothing was uploaded\..*A3 is still checked out to you/);
  assert.deepEqual(calls.filter((c) => c.startsWith('checkin')), ['checkin A2']);
  assert.equal(pages.recordFor(ED, 'A3').splitFrom, 'A2-A3');
});

test('the second upload fails: the message names the page that landed, and Check In again sends only the other', async (t) => {
  let failA3 = true;
  const { pages, calls, store } = await withSpread(t, {
    hooks: { checkin: (f) => { if (f === 'A3' && failA3) throw Object.assign(new Error('HTTP 502'), { statusCode: 502 }); } },
  });
  await assert.rejects(pages.checkinSpread('A2'),
    /A3 did not check in: HTTP 502\. A2 is in as v7\. The spread is still open; check it in again to send A3\.$/);
  assert.equal(pages.recordFor(ED, 'A2'), null, 'A2 is in, so its lock is gone');
  assert.equal(pages.recordFor(ED, 'A3').spread, 'A2-A3');
  assert.deepEqual(store.state.spreads[`${ED}::A2-A3`].landed, { A2: 7 });

  failA3 = false;
  calls.length = 0;
  const r = await pages.checkinSpread('A3');
  assert.deepEqual(calls, ['split A2-A3 A3', 'heartbeat A3', 'checkin A3', `close wv_${ED}_A2-A3.indd`]);
  assert.equal(r.text, 'Checked in A2–A3: A2 → v7, A3 → v5.');
  assert.deepEqual(store.state.spreads, {});
});

test('the second upload loses its lock: the first page is in, and the message says so', async (t) => {
  const { pages, store } = await withSpread(t, {
    hooks: { checkin: (f) => { if (f === 'A3') throw Object.assign(new Error('locked'), { statusCode: 423 }); } },
  });
  await assert.rejects(pages.checkinSpread('A2'), /Your lock on A3 is gone, so A3 was NOT uploaded\. A2 is in as v7\. A3's changes are only in the spread window/);
  assert.deepEqual(store.state.checkouts, {});
  assert.deepEqual(store.state.spreads, {});
});

test('Check In All sends a spread once, as a spread, alongside single pages', async (t) => {
  const { pages, calls } = await withSpread(t);
  await pages.open('A4');
  calls.length = 0;
  const r = await pages.checkinAll();
  assert.deepEqual(calls.filter((c) => /^(split|checkin|save)/.test(c)), [
    'split A2-A3 A2+A3', 'checkin A2', 'checkin A3', `save wv_${ED}_A4.indd`, 'checkin A4',
  ]);
  assert.equal(r.text, 'Checked in 3 pages.');
  assert.equal(r.details, 'A2 → v7\nA3 → v5\nA4 → v3');
});

test('a lock broken while the spread is open says what to do with the spread', async (t) => {
  const { pages, store } = await withSpread(t, {
    hooks: { heartbeat: (f) => { if (f === 'A3') throw Object.assign(new Error('gone'), { statusCode: 423, lock: brian() }); } },
  });
  await pages.heartbeat();
  assert.match(store.state.message.text, /Your lock on A3 was taken by Brian\. Your copy has NOT been uploaded\. Use File → Save As to keep the A2–A3 spread/);
  assert.equal(pages.recordFor(ED, 'A3'), null);
  assert.equal(pages.recordFor(ED, 'A2').spread, 'A2-A3', 'the spread stays until Check In gives it up');
});

// ── A whole edition as one document (YBB, §10) ─────────────────────────

const YBB = 'YBB_121726';
// The order Firestore lists them in, by folio as text.
const YBB_FOLIOS = ['A1', 'A10', 'A11', 'A12', 'A2', 'A3', 'A4', 'A5', 'A6', 'A7', 'A8', 'A9'];
const IN_ORDER = ['A1', 'A2', 'A3', 'A4', 'A5', 'A6', 'A7', 'A8', 'A9', 'A10', 'A11', 'A12'];
const ybb = (t, opts = {}) => world(t, {
  editionId: YBB, folios: YBB_FOLIOS, siteId: 'your-bulletin-board',
  versions: Object.fromEntries(YBB_FOLIOS.map((f) => [f, 2])), ...opts,
});
async function withEdition(t, opts) {
  const w = ybb(t, opts);
  await w.pages.openEdition();
  w.calls.length = 0;
  return w;
}
const gone = () => Object.assign(new Error('gone'), { statusCode: 423 });

test('Open All Pages locks every page in edition order and joins them, facing pages together', async (t) => {
  let made;
  const { pages, calls, store } = ybb(t, { hooks: { assemble: (a) => { made = a; } } });
  const r = await pages.openEdition();
  assert.equal(r, 'A1–A12 is open in InDesign as one document.');
  assert.deepEqual(calls, [
    'list', ...IN_ORDER.map((f) => `checkout ${f}`), ...IN_ORDER.map((f) => `download ${f}`), 'assemble A1-A12',
  ]);
  assert.deepEqual(made.pages.map((p) => p.folio), IN_ORDER);
  assert.deepEqual(made.facings, [['A1'], ['A2', 'A3'], ['A4', 'A5'], ['A6', 'A7'], ['A8', 'A9'], ['A10', 'A11'], ['A12']]);
  assert.equal(made.label.kind, 'edition');
  for (const f of IN_ORDER) assert.equal(pages.recordFor(YBB, f).spread, 'A1-A12');
  const sp = store.state.spreads[`${YBB}::A1-A12`];
  assert.deepEqual([sp.kind, sp.folios, sp.fileName], ['edition', IN_ORDER, `wv_${YBB}_A1-A12.indd`]);
});

test('Open All Pages takes nothing while anyone else has a page, and says who', async (t) => {
  const { pages, calls } = ybb(t, { locks: { A7: brian() } });
  await assert.rejects(pages.openEdition(), (e) => {
    assert.match(e.message, /^A1–A12 cannot open as one document while anyone else has a page\. Nothing was locked\.$/);
    assert.match(e.details, /A7 is open by Brian/);
    return true;
  });
  assert.deepEqual(calls, ['list']);
});

test('Open All Pages waits for every page to have a file', async (t) => {
  const { pages, calls } = ybb(t, { versions: { ...Object.fromEntries(YBB_FOLIOS.map((f) => [f, 2])), A5: 0 } });
  await assert.rejects(pages.openEdition(), /A5 has no file yet, so A1–A12 cannot open as one document\. Build the pages first\./);
  assert.deepEqual(calls, ['list']);
});

test('a race lost partway: the pages already locked open on their own, and nothing is joined', async (t) => {
  const { pages, calls, store } = ybb(t, {
    hooks: { checkout: (folio, locks) => { if (folio === 'A4') locks.A4 = brian(); } },
  });
  const r = await pages.openEdition();
  assert.equal(r.kind, 'warning');
  assert.equal(r.text, 'A4 was just opened by Brian, so A1, A2 and A3 opened on their own.');
  assert.ok(!calls.some((c) => c.startsWith('assemble') || c === 'checkout A5'));
  for (const f of ['A1', 'A2', 'A3']) assert.equal(pages.recordFor(YBB, f).spread, undefined);
  assert.deepEqual(store.state.spreads, {});
});

test('a race lost on the first page: nothing is locked', async (t) => {
  const { pages, calls } = ybb(t, {
    hooks: { checkout: (folio, locks) => { if (folio === 'A1') locks.A1 = brian(); } },
  });
  await assert.rejects(pages.openEdition(), /^Error: A1 was just opened by Brian, so A1–A12 did not open\. Nothing was locked\.$/);
  assert.deepEqual(calls, ['list', 'checkout A1']);
});

test('a page of the document refuses Check In, Rebuild and Build on its own, naming the document', async (t) => {
  const { pages, calls, store } = await withEdition(t);
  assert.equal(pages.checkin('A5'), undefined);
  assert.equal(store.state.message.text, 'A5 is part of the A1–A12 document. Check in the document.');
  await assert.rejects(pages.rebuild('A5'), /A1–A12 is open as one document\. Check it in first, then rebuild A5\./);
  await assert.rejects(pages.build(), /A1–A12 is open as one document\. Check it in first, then build the pages\./);
  pages.open('A9');
  assert.deepEqual(calls, ['front A1-A12']);
});

test('pages already open on their own keep the whole edition from opening', async (t) => {
  // Held before YBB opened only whole, or by a fallback that opened them alone.
  const mine = (folio) => ({ editionId: YBB, folio, tempPath: `/t/${folio}`, fileName: `wv_${YBB}_${folio}.indd`, lock: { expiresAt: later() } });
  const checkouts = { [`${YBB}::A2`]: mine('A2'), [`${YBB}::A3`]: mine('A3') };
  const { pages, calls } = ybb(t, { persist: { checkouts } });
  await assert.rejects(pages.openEdition(), /A2 and A3 are already open\. Check them in, then open A1–A12 as one document\./);
  assert.deepEqual(calls, []);
});

test('Check In cuts the liners, checks every lock, then uploads every page in order', async (t) => {
  let seen;
  const notes = [];
  const { pages, calls, store } = await withEdition(t, {
    hooks: {
      checkin: (f, { note }) => notes.push(note),
      split: (a) => {
        seen = a;
        return { threadsAcross: [], liners: { continued: ['A3', 'A7'] }, pages: Object.fromEntries(a.folios.map((f) => [f, bytesOf(9)])) };
      },
    },
  });
  const r = await pages.checkinSpread('A6');
  assert.equal(seen.cutLiners, true);
  assert.deepEqual(seen.folios, IN_ORDER);
  assert.deepEqual(seen.pages.map((p) => p.folio), IN_ORDER);
  assert.deepEqual(calls, [
    `split A1-A12 ${IN_ORDER.join('+')}`, ...IN_ORDER.map((f) => `heartbeat ${f}`), ...IN_ORDER.map((f) => `checkin ${f}`),
    `close wv_${YBB}_A1-A12.indd`,
  ]);
  assert.equal(r.text, `Checked in A1–A12: ${IN_ORDER.map((f) => `${f} → v3`).join(', ')}.`);
  assert.match(r.details, /A listing continues onto the next page from A3 and A7\./);
  assert.ok(notes.every((n) => n === 'Checked in from A1–A12 as one document'));
  assert.deepEqual(store.state.checkouts, {});
  assert.deepEqual(store.state.spreads, {});
});

test('liners that do not fit refuse check-in before any lock is touched', async (t) => {
  const { pages, calls } = await withEdition(t, { hooks: { split: () => ({ threadsAcross: [], liners: { overset: 3 }, pages: {} }) } });
  await assert.rejects(pages.checkinSpread('A1'),
    /3 liner listings do not fit in the liner frames, and splitting the document would drop them\. Make room, then check in again\. Nothing was uploaded\./);
  assert.deepEqual(calls, [`split A1-A12 ${IN_ORDER.join('+')}`]);
  assert.equal(pages.recordFor(YBB, 'A1').spread, 'A1-A12');
});

test('two liner frames threaded on one page refuse check-in', async (t) => {
  const { pages, calls } = await withEdition(t, { hooks: { split: () => ({ threadsAcross: [], liners: { doubled: ['A5'] }, pages: {} }) } });
  await assert.rejects(pages.checkinSpread('A1'), /A5 has two liner frames threaded on the page\..*Nothing was uploaded\./);
  assert.equal(calls.length, 1);
});

test('liners that need more room once cut refuse check-in, naming the page', async (t) => {
  const { pages, calls } = await withEdition(t, { hooks: { split: () => ({ threadsAcross: [], liners: { overflowed: ['A6'] }, pages: {} }) } });
  await assert.rejects(pages.checkinSpread('A1'),
    /The liners on A6 need more room on a page of their own than the document showed: .*Make a line or two of room on A6, then check in again\. Nothing was uploaded\./);
  assert.equal(calls.length, 1);
  assert.equal(pages.recordFor(YBB, 'A1').spread, 'A1-A12');
});

test('any other story across a page edge is still refused, naming its pages', async (t) => {
  const { pages, calls } = await withEdition(t, {
    hooks: { split: () => ({ threadsAcross: [{ text: 'Garage sale Saturday', pages: ['A1', 'A12'], unlabelled: [] }], pages: {} }) },
  });
  await assert.rejects(pages.checkinSpread('A1'), (e) => {
    assert.equal(e.message, 'A story is threaded across A1 and A12 in the A1–A12 document, and only the liners can be cut at a page edge. '
      + 'Unthread it, then check in again. Nothing was uploaded.');
    assert.equal(e.details, '“Garage sale Saturday…” (A1 and A12)');
    return true;
  });
  assert.equal(calls.length, 1, 'nothing was uploaded');
});

// Krista, 2026-12-21, 16-page YBB: liners run through boxes she had not
// labelled, and the message named no page.
test('liners through a box without the liner label name that page and say how to label it', async (t) => {
  const { pages } = await withEdition(t, {
    hooks: { split: () => ({ threadsAcross: [{ text: 'AUTOS FOR SALE', pages: ['A2', 'A3', 'A4', 'A5'], unlabelled: ['A3', 'A5'] }], pages: {} }) },
  });
  await assert.rejects(pages.checkinSpread('A1'), (e) => {
    assert.equal(e.message, 'The liners run through boxes on A3 and A5 with no classified-body label, so they cannot be cut at those pages. '
      + 'Select each, type classified-body in Window → Utilities → Script Label, then check in again. Nothing was uploaded.');
    assert.equal(e.details, '“AUTOS FOR SALE…” (A2, A3, A4 and A5; no classified-body label on A3 and A5)');
    return true;
  });
});

test('a lock lost before uploading: nothing goes up, and every other page is kept with its part', async (t) => {
  const { pages, calls, store } = await withEdition(t, { hooks: { heartbeat: (f) => { if (f === 'A7') throw gone(); } } });
  await assert.rejects(pages.checkinSpread('A1'), (e) => {
    assert.match(e.message, /^Your lock on A7 is gone, so nothing was uploaded\. A7's changes are only in the document window/);
    assert.match(e.message, /A1, A2, A3, A4, A5, A6, A8, A9, A10, A11 and A12 are still checked out to you, each on its own with your changes from the document: Check In sends them\.$/);
    return true;
  });
  assert.ok(!calls.some((c) => c.startsWith('checkin')));
  assert.equal(pages.recordFor(YBB, 'A7'), null);
  for (const f of IN_ORDER.filter((x) => x !== 'A7')) assert.equal(pages.recordFor(YBB, f).splitFrom, 'A1-A12');
  assert.deepEqual(store.state.spreads, {});
});

test('an upload fails partway: Check In again sends only the pages not in yet', async (t) => {
  let failA6 = true;
  const { pages, calls, store } = await withEdition(t, {
    hooks: { checkin: (f) => { if (f === 'A6' && failA6) throw Object.assign(new Error('HTTP 502'), { statusCode: 502 }); } },
  });
  await assert.rejects(pages.checkinSpread('A1'),
    /A6 did not check in: HTTP 502\. A1 is in as v3\. A2 is in as v3\. A3 is in as v3\. A4 is in as v3\. A5 is in as v3\. The document is still open; check it in again to send A6, A7, A8, A9, A10, A11 and A12\.$/);
  assert.deepEqual(Object.keys(store.state.spreads[`${YBB}::A1-A12`].landed), ['A1', 'A2', 'A3', 'A4', 'A5']);
  assert.equal(pages.recordFor(YBB, 'A5'), null);

  failA6 = false;
  calls.length = 0;
  const rest = IN_ORDER.slice(5);
  await pages.checkinSpread('A9');
  assert.deepEqual(calls, [
    `split A1-A12 ${rest.join('+')}`, ...rest.map((f) => `heartbeat ${f}`), ...rest.map((f) => `checkin ${f}`), `close wv_${YBB}_A1-A12.indd`,
  ]);
  assert.deepEqual(store.state.spreads, {});
});

test('a lock broken while the document is open says what to do with it', async (t) => {
  const { pages, store } = await withEdition(t, { hooks: { heartbeat: (f) => { if (f === 'A4') throw Object.assign(gone(), { lock: brian() }); } } });
  await pages.heartbeat();
  assert.match(store.state.message.text, /Use File → Save As to keep the A1–A12 document, then Check In on it to keep the other pages\./);
});

// ── Check-outs that outlive InDesign ───────────────────────────────────

// A2 held on its own, as app.js restores it after InDesign quit: window
// closed, marked restored, the version it was opened at.
const keptA2 = (extra = {}) => ({
  checkouts: {
    [`${ED}::A2`]: {
      editionId: ED, folio: 'A2', tempPath: `/tmp/wv_${ED}_A2.indd`, fileName: `wv_${ED}_A2.indd`,
      lock: { email: 'me', expiresAt: later() }, version: 6, openedBytes: 1006, restored: true, ...extra,
    },
  },
});

test('every check-out and spread is written to disk as it changes, and cleared when it goes in', async (t) => {
  const { pages, disk } = world(t);
  await pages.openSpread('A2');
  const last = disk[disk.length - 1];
  assert.deepEqual(Object.keys(last.checkouts).sort(), [`${ED}::A2`, `${ED}::A3`]);
  assert.deepEqual(Object.keys(last.spreads), [`${ED}::A2-A3`]);
  assert.equal(last.checkouts[`${ED}::A2`].version, 6, 'the version opened, for taking a lapsed lock back');
  await pages.checkinSpread('A2-A3');
  assert.deepEqual(disk[disk.length - 1], { checkouts: {}, spreads: {} });
});

test('a page kept from before InDesign closed is left to you: the close sweep does not send it', async (t) => {
  const { pages, calls } = world(t, { persist: keptA2() });
  await pages.sweep();
  assert.ok(!calls.some((c) => c.startsWith('read ') || c.startsWith('checkin ')), calls.join(', '));
  assert.ok(pages.recordFor(ED, 'A2'));
});

test('Reopen opens the file you saved, never a download, and hands the page back to the sweep', async (t) => {
  const { pages, calls, store } = world(t, { persist: keptA2() });
  const r = await pages.reopen('A2');
  assert.equal(r, 'A2 is open again, from the file you saved.');
  assert.deepEqual(calls, [`reopen wv_${ED}_A2.indd`]);
  assert.equal(pages.recordFor(ED, 'A2').restored, false);
  assert.equal(store.state.checkouts[`${ED}::A2`].version, 6);
});

test("Reopen with the saved file gone downloads the page again, under your lock", async (t) => {
  const goneFile = () => { throw Object.assign(new Error('not there'), { code: 'gone' }); };
  const { pages, calls } = world(t, { persist: keptA2(), hooks: { reopen: goneFile } });
  const r = await pages.reopen('A2');
  assert.equal(r.kind, 'warning');
  assert.equal(r.text, "A2's saved file is gone from this Mac, so v6 opened from the website.");
  assert.deepEqual(calls, [`reopen wv_${ED}_A2.indd`, 'checkout A2', 'download A2', 'open A2']);
});

test('a lock that ran out with nobody on the page is taken back, quietly', async (t) => {
  const ranOut = (f) => { if (f === 'A2') throw Object.assign(new Error('gone'), { statusCode: 423, lock: { email: 'me', expiresAt: new Date(Date.now() - 60000).toISOString() } }); };
  const { pages, calls, store } = world(t, { persist: keptA2(), hooks: { heartbeat: ranOut } });
  await pages.heartbeat();
  assert.deepEqual(calls, ['heartbeat A2', 'list', 'checkout A2']);
  assert.ok(pages.recordFor(ED, 'A2'), 'still yours');
  assert.equal(store.state.message, undefined);
});

test('a lock that ran out on a page checked in since is let go, and says where your copy is', async (t) => {
  const ranOut = (f) => { if (f === 'A2') throw Object.assign(new Error('gone'), { statusCode: 423 }); };
  const w = world(t, { persist: keptA2(), hooks: { heartbeat: ranOut } });
  w.versions.A2 = 9;
  await w.pages.heartbeat();
  assert.ok(!w.calls.includes('checkout A2'), 'never locked: a lock cannot be given back without a version');
  assert.equal(w.pages.recordFor(ED, 'A2'), null);
  assert.equal(w.store.state.message.text, 'Your lock on A2 ran out, and A2 has been checked in as v9 since. '
    + `Your copy has NOT been uploaded. What you saved is still on this Mac: /tmp/wv_${ED}_A2.indd`);
});

test('after a restart the panel says what is still yours, naming a document once', async (t) => {
  const { pages, store, persist } = await withEdition(t);
  persist.restoredFolios = Object.keys(store.state.checkouts).reverse();
  pages.resume();
  assert.equal(store.state.message.text, 'What you had checked out when InDesign closed is still yours: A1–A12. '
    + 'Reopen to keep working, or Check In to send what you saved.');
  assert.deepEqual(persist.restoredFolios, [], 'said once');
});

// ── Rebuild one page ───────────────────────────────────────────────────

test('Rebuild on one page builds only it, from the whole edition, so Build still finds the jump page', async (t) => {
  let seen = null;
  const build = (ed, _snips, _progress, opts) => {
    seen = { folios: ed.pages.map((p) => p.folio), opts };
    return { results: [{ folio: 'A3', saved: true, placed: true, version: 5, diag: ['JUMP NOT UPDATED — the rest of "DATA CENTER" …'] }] };
  };
  const { pages } = world(t, { hooks: { build } });
  const r = await pages.rebuild('A3', { sure: true });
  assert.deepEqual(seen, { folios: FOLIOS_EXT, opts: { only: ['A3'] } });
  assert.equal(r.kind, 'warning');
  assert.equal(r.text, 'Rebuilt A3 as v5. 1 warning: see Details.');
  assert.deepEqual(r.details.split('\n'), ['! A3: JUMP NOT UPDATED — the rest of "DATA CENTER" …', '', '✓ A3 v5']);
});

// ── The build summary ──────────────────────────────────────────────────
//
// A green "Built 24 pages and checked them in" hid both overset continuations
// and two cut-off headlines under Details, which a docked panel shows two
// lines at a time (staging, 2026-12-18).

const built = (folio, version, diag = []) => ({ folio, saved: true, placed: true, version, diag });
const HEAD = 'HEADLINE CUT OFF — "Data center restrictions win…" shows 53 of 81 characters in its frame on A3. Shorten it, or make the headline frame bigger.';
const OVER = 'JUMP OVERSET — 335 of 4,273 characters of "DATA CENTER" from A3 do not fit jumpstory1 on A4. Make the well deeper, or cut the story.';
const GUESS = 'MASTER GUESSED — A1 got "A-Master" by its letter: this template has no "A-Front Page".';

test('Build counts its warnings in the first line, names their pages, and lists them first', async (t) => {
  const build = () => ({ built: 4, failed: 0, results: [
    built('A1', 4, [GUESS]), built('A2', 5), built('A3', 6, [HEAD, 'master: A-Master']), built('A4', 6, [OVER]),
  ] });
  const { pages, calls } = world(t, { hooks: { build } });
  const r = await pages.build();
  assert.equal(r.kind, 'warning', 'an orange dot, not a green one');
  assert.equal(r.text, 'Built 4 pages and checked them in. 2 warnings, on A3 and A4: see Details.');
  assert.deepEqual(r.details.split('\n'), [
    `! A3: ${HEAD}`,
    `! A4: ${OVER}`,
    '',
    '✓ A1 v4', `   ${GUESS}`,
    '✓ A2 v5',
    '✓ A3 v6', '   master: A-Master',
    '✓ A4 v6',
  ]);
  assert.ok(calls.includes('status built'));
});

test('a build with nothing that will not print says so in green, record and all', async (t) => {
  const build = () => ({ built: 2, failed: 0, results: [built('A1', 4, [GUESS]), built('A2', 5)] });
  const { pages } = world(t, { hooks: { build } });
  const r = await pages.build();
  assert.equal(r.kind, 'success');
  assert.equal(r.text, 'Built 2 pages and checked them in.');
  assert.deepEqual(r.details.split('\n'), ['✓ A1 v4', `   ${GUESS}`, '✓ A2 v5']);
});

test('a build with failures still leads with the warnings', async (t) => {
  const build = () => ({ built: 1, failed: 1, results: [
    built('A3', 6, [HEAD]), { folio: 'A4', saved: false, error: 'locked by Brian', diag: [] },
  ] });
  const { pages } = world(t, { hooks: { build } });
  await assert.rejects(pages.build(), (err) => {
    assert.equal(err.message, '1 of 2 pages did not build. 1 warning, on A3: see Details.');
    assert.deepEqual(err.details.split('\n'), [`! A3: ${HEAD}`, '', '✓ A3 v6', '✗ A4 — locked by Brian']);
    return true;
  });
});

test('the page-edge refusal: several stories, the pasteboard, and an older split', () => {
  const { threadedAcrossSaid, threadedStoryLine } = require('../plugin/wvnews-print/features/pages.js');
  const doc = 'the A1–A16 document';
  assert.equal(threadedAcrossSaid([
    { text: 'Garage sale', pages: ['A1', ''], unlabelled: [] },
    { text: 'Council', pages: ['A7', 'A8'], unlabelled: [] },
  ], doc), '2 stories are threaded across page edges in the A1–A16 document (on A1, the pasteboard, A7 and A8), '
    + 'and only the liners can be cut there. Unthread them, then check in again.');
  assert.equal(threadedAcrossSaid([
    { text: 'AUTOS', pages: ['A2', 'A3'], unlabelled: ['A3'] },
    { text: 'Garage sale', pages: ['A1', ''], unlabelled: [] },
  ], doc), 'The liners run through a box on A3 with no classified-body label, so they cannot be cut at that page. '
    + 'Select it, type classified-body in Window → Utilities → Script Label, then check in again. '
    + 'A story is threaded across A1 and the pasteboard in the A1–A16 document, and only the liners can be cut at a page edge. '
    + 'Unthread it, then check in again.');
  // A split that gives only the text still refuses, in general words.
  assert.equal(threadedAcrossSaid(['Garage sale'], doc),
    'A story is threaded across page edges in the A1–A16 document, and only the liners can be cut there. Unthread it, then check in again.');
  assert.equal(threadedStoryLine('Garage sale'), '“Garage sale…”');
  assert.equal(threadedStoryLine({ text: 'Garage sale', pages: ['A1', ''], unlabelled: [] }), '“Garage sale…” (A1 and the pasteboard)');
});

// ── Previews and safety copies ─────────────────────────────────────────

const TEN = 10 * 60 * 1000;
const age = (store, ms) => {
  for (const group of ['checkouts', 'spreads']) for (const r of Object.values(store.state[group] || {})) r.openedAt -= ms;
};

test('the picture follows the check-in, and a picture that fails costs nothing', async (t) => {
  const { pages, calls } = world(t, { pictures: true, hooks: { preview: () => { throw new Error('offline'); } } });
  await pages.open('A1');
  calls.length = 0;
  assert.equal(await pages.checkin('A1'), 'A1 checked in as v4.');
  assert.deepEqual(calls, [`save wv_${ED}_A1.indd`, 'checkin A1', `close wv_${ED}_A1.indd`, 'preview A1 v4 open']);
});

test('a page checked in when its window closes is pictured from the file', async (t) => {
  const { pages, calls, open } = world(t, { pictures: true });
  await pages.open('A1');
  open.clear();
  calls.length = 0;
  await pages.sweep();
  assert.deepEqual(calls, [`read wv_${ED}_A1.indd`, 'checkin A1', 'preview A1 v4 file']);
});

test('a page of a spread is pictured by the split', async (t) => {
  const { pages, calls } = await withSpread(t, { hooks: { split: (a) => ({
    threadsAcross: [], pages: Object.fromEntries(a.folios.map((f) => [f, bytesOf(1)])), previews: { A3: { image: 'split' } },
  }) } });
  await pages.checkinSpread('A2');
  assert.deepEqual(calls.filter((c) => c.startsWith('preview')), ['preview A3 v5 split']);
});

test('an open, changed page is copied every ten minutes, and never checked in', async (t) => {
  const { pages, calls, store } = world(t);
  await pages.open('A1');
  calls.length = 0;
  await pages.safetyCopies();
  assert.deepEqual(calls, [], 'not in the first ten minutes');
  age(store, TEN);
  await pages.safetyCopies();
  await pages.safetyCopies();
  assert.deepEqual(calls, ['copy A1 (A1) 4321'], 'once, then ten minutes more');
  assert.ok(store.state.copiedAt[`${ED}::A1`]);
  assert.ok(pages.recordFor(ED, 'A1'), 'still checked out');
});

test('nothing is copied while the panel works, for a closed window, or with no change', async (t) => {
  const { pages, calls, store, open } = world(t, { untouched: [`wv_${ED}_A4.indd`] });
  await pages.open('A1');
  await pages.open('A4');
  age(store, TEN);
  calls.length = 0;
  store.state.activity = { label: 'Checking in' };
  await pages.safetyCopies();
  store.state.activity = null;
  open.delete(`wv_${ED}_A1.indd`);
  await pages.safetyCopies();
  assert.deepEqual(calls, []);
});

test('a spread is one copy, under its first page still held', async (t) => {
  const { pages, calls, store } = await withSpread(t);
  age(store, TEN);
  await pages.safetyCopies();
  assert.deepEqual(calls, ['copy A2 (A2+A3) 4321']);
});

test('a failed copy is tried again; a website that takes none is left alone', async (t) => {
  let status = 500;
  const { pages, calls, store } = world(t, { hooks: { copy: () => { if (status) throw Object.assign(new Error('no'), { statusCode: status }); } } });
  await pages.open('A1');
  age(store, TEN);
  calls.length = 0;
  await pages.safetyCopies();
  status = 404;
  await pages.safetyCopies();
  assert.equal(calls.length, 2);
  await pages.safetyCopies();
  assert.equal(calls.length, 2);
  assert.equal(store.state.message, undefined, 'the designer is not bothered with it');
});

// ── The latest artwork, when a page opens (page-art.js) ────────────────

const swap = (assetId, folio) => ({ assetId, pieceKey: null, frameLabel: `order-${assetId}`, folio });

test('Open brings in newer ads and says so; the System is told at check-in, not before', async (t) => {
  const { pages, calls } = world(t, { hooks: { art: () => ({ checked: 2, replaced: 1, photos: 1, details: ['order-7: artwork placed'], swapped: [swap('7', 'A1')] }) } });
  const r = await pages.open('A1');
  assert.equal(r.kind, 'success');
  assert.match(r.text, /^A1 is open in InDesign\. Brought in 1 ad and 1 photo\. Check in to save it\.$/);
  assert.ok(!calls.some((c) => c.startsWith('record')));
  await pages.checkin('A1');
  assert.ok(calls.indexOf('record 7 on A1') > calls.indexOf('checkin A1'));
});

test('a signed-off page is held; one saved again since it was approved is not', async (t) => {
  let holds;
  const hooks = { art: (doc, a) => { holds = a.holds; return a.holds.length ? { waiting: ['order-7: v2 is approved, v1 is on the page'] } : {}; } };
  const w = world(t, { hooks, versions: { A1: 3, A2: 6, A3: 4, A4: 2 }, signoffs: { A1: { status: 'approved', version: 3 }, A2: { status: 'approved', version: 5 }, A4: { status: 'press', version: 1 } } });
  const r = await w.pages.open('A1');
  assert.deepEqual(holds, ['A1']);
  assert.equal(r.kind, 'warning');
  assert.match(r.text, /A1 is signed off, so newer artwork was left out/);
  assert.match(r.details, /v2 is approved/);
  assert.equal(await w.pages.open('A2'), 'A2 is open in InDesign.');
  assert.deepEqual(holds, []);
  await w.pages.open('A4');
  assert.deepEqual(holds, ['A4']);
});

test('a check that fails never stops the page from opening', async (t) => {
  const { pages, store } = world(t, { hooks: { art: () => { throw new Error('HTTP 503'); } } });
  const r = await pages.open('A1');
  assert.match(r.text, /A1 is open in InDesign\. Could not check A1 for newer ads and photos: HTTP 503/);
  assert.equal(Object.keys(store.state.checkouts).length, 1);
});

test('a spread is checked once, and each page\'s ads are recorded under that page', async (t) => {
  let n = 0;
  const { pages, calls } = world(t, { hooks: { art: () => { n++; return { replaced: 2, swapped: [swap('7', 'A2'), swap('8', 'A3')] }; } } });
  const r = await pages.openSpread('A2');
  assert.equal(n, 1);
  assert.match(r.text, /Brought in 2 ads\. Check in to save them\./);
  await pages.checkinSpread('A2');
  assert.deepEqual(calls.filter((c) => c.startsWith('record')), ['record 7 on A2', 'record 8 on A3']);
});

test('the System being down does not undo a check-in', async (t) => {
  const { pages } = world(t, { hooks: { art: () => ({ replaced: 1, swapped: [swap('7', 'A1')] }), record: () => { throw new Error('HTTP 500'); } } });
  await pages.open('A1');
  const r = await pages.checkin('A1');
  assert.equal(r.kind, 'warning');
  assert.match(r.text, /A1 checked in as v4\. The System could not be told about 1 updated ad/);
});

test('closed after saving, the ads are recorded; closed without saving them, they are not', async (t) => {
  for (const [saved, sent] of [[9000, ['record 7 on A1']], [5000, []]]) {
    let size = 5000;
    const { pages, calls, open } = world(t, { diskBytes: () => size, hooks: { art: () => ({ replaced: 1, swapped: [swap('7', 'A1')] }) } });
    await pages.open('A1');
    size = saved;
    open.clear();
    await pages.sweep();
    assert.ok(calls.includes('checkin A1'));
    assert.deepEqual(calls.filter((c) => c.startsWith('record')), sent);
  }
});
