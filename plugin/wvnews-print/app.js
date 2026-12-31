// WVNews Print — panel entry point and composition root.
//
// This file wires the panel together and nothing else. The work lives in:
//
//   ui/        html templating, the store, the renderer, the action runner,
//              event delegation, formatting
//   features/  what each tab does — session, editions, pages, budget,
//              marketplace, navigation
//   views/     what each tab looks like, as pure functions of state
//
// Only THIS file require()s local modules. Everything under ui/, features/ and
// views/ receives its dependencies as arguments, so module resolution happens
// from one place — the plugin root — however the UXP release resolves paths.
//
// The rules that keep the panel from freezing, each the answer to a bug that
// shipped in the version this replaced:
//
//   1. State changes go through store.set(); nothing calls render() directly.
//   2. Every user action goes through run(), which owns busy state and always
//      clears it. (A publish that succeeded once latched every button off.)
//   3. Events are delegated from #root; markup names its action. Nothing is
//      bound to an element that may not be on screen. (A null binding once
//      threw and took the whole panel down.)
//   4. Paints are batched, deferred while a mouse button is down, and keep
//      scroll position and focus. (A 4-second repaint ate clicks.)
//   5. Background work never runs during a user action and only repaints when
//      something changed.

// ── Polyfills ─────────────────────────────────────────────────────────
// UXP 8 exposes crypto.subtle but not TextEncoder/TextDecoder, which auth.js
// needs for PKCE. Defined before anything that uses them is required.
if (typeof TextEncoder === 'undefined') {
  globalThis.TextEncoder = class TextEncoder {
    encode(str) {
      const s = String(str);
      const out = [];
      for (let i = 0; i < s.length; i++) {
        let c = s.charCodeAt(i);
        if (c < 0x80) out.push(c);
        else if (c < 0x800) { out.push(0xc0 | (c >> 6), 0x80 | (c & 0x3f)); }
        else if (c < 0xd800 || c >= 0xe000) { out.push(0xe0 | (c >> 12), 0x80 | ((c >> 6) & 0x3f), 0x80 | (c & 0x3f)); }
        else {
          i++;
          const cp = 0x10000 + (((c & 0x3ff) << 10) | (s.charCodeAt(i) & 0x3ff));
          out.push(0xf0 | (cp >> 18), 0x80 | ((cp >> 12) & 0x3f), 0x80 | ((cp >> 6) & 0x3f), 0x80 | (cp & 0x3f));
        }
      }
      return new Uint8Array(out);
    }
  };
}
if (typeof TextDecoder === 'undefined') {
  globalThis.TextDecoder = class TextDecoder {
    decode(buf) {
      const a = buf instanceof Uint8Array ? buf : new Uint8Array(buf);
      let s = '';
      for (let i = 0; i < a.length;) {
        const b = a[i++];
        if (b < 0x80) s += String.fromCharCode(b);
        else if (b < 0xe0) s += String.fromCharCode(((b & 0x1f) << 6) | (a[i++] & 0x3f));
        else if (b < 0xf0) { const b2 = a[i++], b3 = a[i++]; s += String.fromCharCode(((b & 0x0f) << 12) | ((b2 & 0x3f) << 6) | (b3 & 0x3f)); }
        else {
          const b2 = a[i++], b3 = a[i++], b4 = a[i++];
          const cp = (((b & 0x07) << 18) | ((b2 & 0x3f) << 12) | ((b3 & 0x3f) << 6) | (b4 & 0x3f)) - 0x10000;
          s += String.fromCharCode(0xd800 | (cp >> 10), 0xdc00 | (cp & 0x3ff));
        }
      }
      return s;
    }
  };
}

// ── Modules ───────────────────────────────────────────────────────────
const { CONFIG } = require('./config.js');
const auth = require('./auth.js');
const api = require('./api.js');
// Every call into InDesign is logged (call-trace.js): two crashes after
// Place Classifieds named no call, and the log said nothing (2026-12-19).
const id = require('./call-trace.js').traceCalls(require('./indesign.js'));
const colorPlacement = require('./color-placement.js');
const adPiece = require('./ad-piece.js');
const spreadPairs = require('./spread-pairs.js');

const h = require('./ui/html.js');
const fmt = require('./ui/format.js');
const { createStore } = require('./ui/store.js');
const { createRenderer } = require('./ui/renderer.js');
const { createActions, fail } = require('./ui/actions.js');
const { createEvents } = require('./ui/events.js');
const { createThemeWatcher } = require('./ui/theme.js');

const { createUpdates } = require('./features/updates.js');
const { createSession } = require('./features/session.js');
const { createEditions, foliosOf, previewEditionId } = require('./features/editions.js');
const { createPages } = require('./features/pages.js');
const { createBudget, SITE_TO_PUB_PROFILE } = require('./features/budget.js');
const { createToning } = require('./features/toning.js');
const { createMarketplace } = require('./features/marketplace.js');
const { createNavigation } = require('./features/navigation.js');

const { createCommon } = require('./views/common.js');
const { createShell } = require('./views/shell.js');
const { createPagesView } = require('./views/pages.js');
const { createToningView } = require('./views/toning.js');
const { createBudgetView } = require('./views/budget.js');
const { createMarketplaceView } = require('./views/marketplace.js');
const { createSetupView } = require('./views/setup.js');
const { createOverlays } = require('./views/overlays.js');

// ── Preferences that outlive InDesign ─────────────────────────────────
// UXP keeps a plugin's localStorage on disk. Only settings go here, never
// tokens (storage.js keeps those in the keychain). If it cannot be read or
// written, a setting lasts until InDesign quits, on the global below.
const PREFS_KEY = 'wvnews-print.prefs.v1';
const prefs = {
  read() {
    try { return JSON.parse(globalThis.localStorage.getItem(PREFS_KEY) || '{}') || {}; } catch { return {}; }
  },
  write(patch) {
    try { globalThis.localStorage.setItem(PREFS_KEY, JSON.stringify({ ...prefs.read(), ...patch })); } catch { /* see above */ }
  },
};

// ── State that outlives a panel reload ────────────────────────────────
// Checkouts, the edition you were in, the pending jump and your preferences
// live on the global, so reloading the panel puts you back where you were.
const persist = (globalThis.__wvnewsPlugin = globalThis.__wvnewsPlugin || {});
if (!persist.checkouts && persist.activeCheckout) {
  // Panels from before multi-page checkout kept a single record.
  const c = persist.activeCheckout;
  persist.checkouts = { [`${c.editionId}::${c.folio}`]: c };
}
// ── Check-outs that outlive InDesign ──────────────────────────────────
// The global survives a panel reload, not InDesign quitting or crashing. The
// pages and spreads you hold are written to localStorage as well, so after a
// restart the panel still knows them: Open never downloads over the file you
// saved, and the row offers Reopen and Check In. They come back marked
// `restored`, which keeps the close sweep off them until you reopen one, and
// the panel goes back to the edition of the one you opened last.
const HELD_KEY = 'wvnews-print.held.v1';
const heldDisk = {
  read() {
    try { return JSON.parse(globalThis.localStorage.getItem(HELD_KEY) || '{}') || {}; } catch { return {}; }
  },
  write(value) {
    try { globalThis.localStorage.setItem(HELD_KEY, JSON.stringify(value)); } catch { /* see prefs */ }
  },
};
if (persist.pendingJump === undefined) persist.pendingJump = prefs.read().pendingJump || null;
if (!persist.checkouts && !persist.spreads) {
  const saved = heldDisk.read();
  const restored = (records) => Object.fromEntries(Object.entries(records || {}).map(([k, v]) => [k, { ...v, restored: true }]));
  persist.checkouts = restored(saved.checkouts);
  persist.spreads = restored(saved.spreads);
  const back = Object.values(persist.checkouts).sort((a, b) => (b.openedAt || 0) - (a.openedAt || 0));
  persist.restoredFolios = back.map((c) => `${c.editionId}::${c.folio}`);
  if (back.length && !persist.lastEditionId) persist.lastEditionId = back[0].editionId;
}

// Timers from a previous instance of this file, if the context survived.
for (const k of ['heartbeatTimer', 'sweepTimer', 'safetyTimer', 'verifyTimer', 'clockTimer', 'themeTimer', 'updateTimer']) {
  if (persist[k]) { clearInterval(persist[k]); persist[k] = null; }
}

const store = createStore({
  booting: true,
  user: null,
  update: null,          // { version, current } when the website has a newer plugin
  signInCode: '',
  sites: [],
  sitesLoading: false,
  siteId: '',

  view: persist.lastView || 'pages',
  edition: null,
  editions: [],
  editionsLoading: false,
  editionsLoadedFor: null,
  snippets: [],
  snippetsById: {},
  form: null,
  datePicker: null,

  pageFiles: {},
  pageFilesLoading: false,
  pageFilesLoaded: false,
  checkouts: persist.checkouts || {},
  spreads: persist.spreads || {},
  autoCheckin: persist.autoCheckin !== false,
  // Setup → "Open facing pages as spreads (beta)": off unless turned on.
  spreadsBeta: persist.spreadsBeta != null ? !!persist.spreadsBeta : !!prefs.read().spreadsBeta,
  confirmBuild: false,
  snippetChange: null,   // { folio, snippetId, onPage } while a page row asks to confirm
  rebuildAsk: null,      // { folio, open } while a page row asks before rebuilding
  openDocs: [],
  frontFolio: '',
  sweepWarned: null,

  budget: null,
  storyId: null,
  moveTo: null,          // the page picked in a story's Page section
  blockId: persist.blockId || '4col_story_1photo_1mug',
  toning: null,          // the Tone Photos screen: { photos, picked, mode, folder }
  jumpSlug: '',
  pendingJump: persist.pendingJump || null,
  placement: null,

  market: null,
  placedAds: {},

  activity: null,
  message: null,
  detailsOpen: false,
  copied: 0,
  now: Date.now(),
});

// ── Features ──────────────────────────────────────────────────────────
const { run } = createActions({ store });
const host = {
  openExternal: (url) => require('uxp').shell.openExternal(url),
  hostname: () => {
    try { return require('os').hostname() || ''; } catch { return ''; }
  },
};
// The manifest's version, as UXP reports it. A hard-coded fallback would go
// stale at the next release, so without one the footer shows none.
const version = (() => {
  try { return require('uxp').versions.plugin || ''; } catch { return ''; }
})();
const ctx = { version, server: CONFIG.SERVER_BASE, store, run, fail, api, auth, id, fmt, persist, prefs, heldDisk, host, colorPlacement, adPiece, spreadPairs };
ctx.updates = createUpdates(ctx);
ctx.session = createSession(ctx);
ctx.editions = createEditions(ctx);
ctx.pages = createPages(ctx);
ctx.budget = createBudget(ctx);
ctx.toning = createToning(ctx);
ctx.marketplace = createMarketplace(ctx);
ctx.nav = createNavigation(ctx);

// ── Views ─────────────────────────────────────────────────────────────
const ui = createCommon(h);
const viewDeps = { ...h, fmt, ui, foliosOf, previewEditionId, adPiece };
const views = {
  pages: createPagesView(viewDeps),
  budget: createBudgetView({ ...viewDeps, toning: createToningView(viewDeps) }),
  marketplace: createMarketplaceView(viewDeps),
  setup: createSetupView(viewDeps),
  overlays: createOverlays(viewDeps),
};
const meta = {
  server: String(CONFIG.SERVER_BASE || '').replace(/^https?:\/\//, ''),
  version,
};
const shell = createShell({ ...viewDeps, views, meta });

// What the views may ask beyond raw state. Pure reads — no InDesign calls.
function derived(s) {
  return {
    heldFor: ctx.pages.heldFor,
    spreadsFor: ctx.pages.spreadsFor,
    // The pair a folio may open as a spread with, or null: in a newspaper only
    // a section's centre spread (spread-pairs.js, decision 17).
    pairOf: (folio) => spreadPairs.openableSpreadFor(s.edition, folio),
    // This paper is made as one document (config.js, decision 13).
    oneDocument: spreadPairs.madeAsOneDocument(s.edition),
    pagesWithStories: ctx.budget.pagesWithStories,
    isPlaced: ctx.budget.isPlaced,
    canMove: ctx.budget.isStory,
    photoColor: ctx.toning.colorOf,
    photoTitle: ctx.toning.titleOf,
    profile: s.edition ? SITE_TO_PUB_PROFILE[s.edition.siteId] || null : null,
    blockIds: id.STORY_BLOCK_IDS || [],
  };
}

// ── Rendering ─────────────────────────────────────────────────────────
const root = document.getElementById('root');
const renderer = createRenderer({
  root,
  render: () => h.render(shell.render(store.state, derived(store.state))),
  onError: (err) => console.error('[wvnews-print] render failed:', err),
});
store.subscribe(() => renderer.schedule());

// ── Events ────────────────────────────────────────────────────────────
// Every action the markup can name. A name missing here logs a warning
// instead of throwing, and an element not on screen cannot send one.
const P = ctx.pages, B = ctx.budget, T = ctx.toning, M = ctx.marketplace, E = ctx.editions, N = ctx.nav, S = ctx.session;
createEvents({
  root,
  handlers: {
    click: {
      noop: () => {},
      // session
      openSignIn: () => S.openSignIn(),
      finishSignIn: () => S.finishSignIn(),
      signOut: () => S.signOut(),
      // a newer plugin
      downloadUpdate: () => ctx.updates.download(),
      recheckUpdate: () => ctx.updates.recheck(),
      // navigation and messages
      setView: (v) => N.setView(v),
      goSetup: () => N.setView('setup'),
      dismissMessage: () => N.dismissMessage(),
      toggleDetails: () => N.toggleDetails(),
      copyMessage: () => N.copyMessage(),
      // editions and the plan
      changeEdition: () => E.change(),
      selectEdition: (editionId) => E.select(editionId),
      loadEditions: () => E.load(),
      newEdition: () => E.openNew(),
      editPlan: () => E.openEdit(),
      cancelForm: () => E.cancelForm(),
      addSection: () => E.addSection(),
      removeSection: (i) => E.removeSection(i),
      submitForm: () => E.submitForm(),
      // date picker
      openDate: () => N.openDate(),
      shiftMonth: (d) => N.shiftMonth(Number(d)),
      toggleYears: () => N.toggleYears(),
      pickDay: (iso) => N.pickDay(iso),
      pickYear: (y) => N.pickYear(y),
      cancelDate: () => N.cancelDate(),
      confirmDate: () => N.confirmDate(),
      // pages
      refreshPages: () => P.refreshFiles(),
      openPage: (folio) => P.open(folio),
      showPage: (folio) => P.show(folio),
      reopenPage: (ref) => P.reopen(ref),
      checkin: (folio) => P.checkin(folio),
      checkinAll: () => P.checkinAll(),
      openSpread: (folio) => P.openSpread(folio),
      openEdition: () => P.openEdition(),
      checkinSpread: (spreadKey) => P.checkinSpread(spreadKey),
      rebuildPage: (folio) => P.rebuild(folio),
      confirmRebuild: () => P.confirmRebuild(),
      cancelRebuild: () => P.cancelRebuild(),
      updateAds: (ref) => P.updateAds(ref),
      buildPages: () => P.requestBuild(),
      confirmBuild: () => P.build(),
      cancelBuild: () => P.cancelBuild(),
      refreshPlacedAds: () => P.refreshPlacedAds(),
      confirmSnippet: () => P.changeSnippet(),
      cancelSnippet: () => P.cancelSnippet(),
      // budget
      loadBudget: () => B.load(),
      paginate: (folio) => B.paginate(folio),
      openStory: (storyId) => B.selectStory(storyId),
      closeStory: () => B.back(),
      moveStory: () => B.move(),
      placeTemplate: (templateId) => B.placeTemplate(templateId),
      placePackage: () => B.placePackage(),
      placeBlock: () => B.placeBlock(),
      flowAll: () => B.flowAll(),
      flowField: (kind) => B.flowField(kind),
      placePhoto: () => B.placePhoto(),
      captureJump: () => B.captureJump(),
      completeJump: () => B.completeJump(),
      cancelJump: () => B.cancelJump(),
      undoJump: () => B.undoJump(),
      // toning
      openToning: () => T.open(),
      closeToning: () => T.close(),
      refreshToning: () => T.refresh(),
      pickAllPhotos: () => T.pickAll(),
      chooseToningFolder: () => T.chooseFolder(),
      exportPhotos: () => T.exportPicked(),
      importPhotos: () => T.importFinished(),
      autoTone: () => T.autoTone(),
      // marketplace
      loadMarket: () => M.load(),
      placeLiners: (kind) => M.placeLiners(kind),
      updateHeaders: () => M.updateHeaders(),
      placeAd: (adKey) => M.placeAd(adKey),
      publishPage: () => M.publishPage(),
    },
    change: {
      setPublication: (value) => E.setPublication(value),
      setFormPublication: (value) => E.setFormPublication(value),
      assignSnippet: (value, folio) => E.assignSnippet(value, folio),
      commitSections: () => E.commitSections(),
      setBlock: (value) => B.setBlock(value),
      setMoveTo: (value) => B.setMoveTo(value),
      pickPhoto: (on, photoId) => T.pick(on, photoId),
      setToneMode: (value) => T.setMode(value),
      setAutoCheckin: (value) => P.setAutoCheckin(value),
      setSpreadsBeta: (value) => P.setSpreadsBeta(value),
      pickSnippet: (value, folio) => P.pickSnippet(value, folio),
    },
    input: {
      setSignInCode: (value) => S.setSignInCode(value),
      setJumpSlug: (value) => B.setJumpSlug(value),
      typeSectionLetter: (value, i) => E.typeSectionLetter(value, i),
      typeSectionCount: (value, i) => E.typeSectionCount(value, i),
    },
  },
});

// ── Boot ──────────────────────────────────────────────────────────────
persist.themeTimer = createThemeWatcher({
  root: document.documentElement,
  readBrightness: () => (id.uiBrightness ? id.uiBrightness() : null),
  matchMedia: typeof window !== 'undefined' && typeof window.matchMedia === 'function'
    ? (q) => window.matchMedia(q) : null,
  isBusy: () => !!store.state.activity,
}).start();
renderer.paintNow();
B.startVerifier();
// Minutes left on a lock tick down while the Pages tab is showing.
persist.clockTimer = setInterval(() => {
  if (store.state.view === 'pages' && store.state.edition) store.set({ now: Date.now() });
}, 60 * 1000);

S.boot().catch((err) => {
  console.error('[wvnews-print] boot failed:', err);
  store.set({ booting: false, message: { kind: 'error', text: `The panel could not start: ${err.message}` } });
});

console.log('[wvnews-print] panel ready');
