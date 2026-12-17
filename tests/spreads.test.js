// Spreads in the Pages feature: opening a facing pair as one document, checking
// it back in as two pages, and every single-page path refusing a spread's page
// (DESIGN-spread-documents.md §3 and §7). InDesign is faked: assembleSpread and
// splitSpread are the interface indesign.js has to provide.
//
//   npm test

const test = require('node:test');
const assert = require('node:assert/strict');

const { createPages } = require('../plugin/wvnews-print/features/pages.js');
const { fail } = require('../plugin/wvnews-print/ui/actions.js');
const fmt = require('../plugin/wvnews-print/ui/format.js');
const spreadPairs = require('../plugin/wvnews-print/spread-pairs.js');

const ED = 'EXT_121826';
const FOLIOS = ['A1', 'A2', 'A3', 'A4', 'A5', 'A6'];
const later = () => new Date(Date.now() + 60 * 60000).toISOString();
const brian = () => ({ displayName: 'Brian', expiresAt: later() });
const bytesOf = (n) => ({ byteLength: n });

// One panel with fakes for the API and InDesign. `calls` records what reached
// either, in order, so the tests can say what happened and what did not.
function world(t, opts = {}) {
  const calls = [];
  const locks = { ...(opts.locks || {}) };        // folio → someone else's lock
  const versions = { A1: 3, A2: 6, A3: 4, A4: 2, A5: 2, A6: 5 };
  const open = new Set(opts.openDocs || []);      // file names with a window
  const persist = opts.persist || {};
  const store = {
    state: {
      edition: { id: ED, siteId: 'exponent-telegram', pages: FOLIOS.map((folio) => ({ folio })) },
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
        page: { folio, currentVersion: versions[folio], lock: { email: 'me', expiresAt: later() } },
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
      return { tempPath: `/tmp/${fileName}`, fileName, pages: { [args.left.folio]: page(args.left), [args.right.folio]: page(args.right) } };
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
    async readPageBytes(fileName) { calls.push(`read ${fileName}`); return bytesOf(7777); },
    async saveAndReadPageBytes({ fileName }) { calls.push(`save ${fileName}`); return bytesOf(8888); },
    closeOpenPageDoc: () => ({ found: 0, closed: 0 }),
    async buildEditionPages() { calls.push('build'); return { results: [] }; },
  };

  const ctx = {
    store,
    run: (label, fn) => fn({ progress() {} }),
    api, id, fmt, persist, fail, spreadPairs,
    host: { hostname: () => 'mac' },
    editions: { refreshCurrent: async () => store.state.edition },
  };
  const pages = createPages(ctx);
  t.after(() => pages.stopTimers());
  return { pages, calls, store, persist, locks, open };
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
  assert.deepEqual([sp.left, sp.right, sp.fileName], ['A2', 'A3', `wv_${ED}_A2-A3.indd`]);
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
  assert.deepEqual([seen.left.fileName, seen.right.fileName], [`wv_${ED}_A2.indd`, `wv_${ED}_A3.indd`]);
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
  await pages.open('A5');
  calls.length = 0;
  const r = await pages.checkinAll();
  assert.deepEqual(calls.filter((c) => /^(split|checkin|save)/.test(c)), [
    'split A2-A3 A2+A3', 'checkin A2', 'checkin A3', `save wv_${ED}_A5.indd`, 'checkin A5',
  ]);
  assert.equal(r.text, 'Checked in 3 pages.');
  assert.equal(r.details, 'A2 → v7\nA3 → v5\nA5 → v3');
});

test('a lock broken while the spread is open says what to do with the spread', async (t) => {
  const { pages, store } = await withSpread(t, {
    hooks: { heartbeat: (f) => { if (f === 'A3') throw Object.assign(new Error('gone'), { statusCode: 423 }); } },
  });
  await pages.heartbeat();
  assert.match(store.state.message.text, /Your lock on A3 was broken by someone else\. Your copy has NOT been uploaded\. Use File → Save As to keep the A2–A3 spread/);
  assert.equal(pages.recordFor(ED, 'A3'), null);
  assert.equal(pages.recordFor(ED, 'A2').spread, 'A2-A3', 'the spread stays until Check In gives it up');
});
