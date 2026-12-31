// Budget: the edition's stories, auto-pagination, and placing story content.

// siteId → layout-config folder under assets/layouts/. Only the ET is wired so
// far; tabloids and the State Journal join when their layout configs land.
// The canonical id is `exponent-telegram`; the legacy slugs still resolve.
// (The weekend ET should eventually use 'exponent-weekend' by day of week.)
const SITE_TO_PUB_PROFILE = {
  'exponent-telegram': 'exponent-daily',
  exponent: 'exponent-daily',
  theet: 'exponent-daily',
};

const VERIFY_MS = 5000;

function createBudget(ctx) {
  const { store, run, api, id, fmt, persist, fail } = ctx;

  const edition = () => {
    const ed = store.state.edition;
    if (!ed) throw fail('Choose an edition first.');
    return ed;
  };
  const story = () => {
    const s = store.state;
    const a = s.budget && s.budget.assets.find((x) => x.id === s.storyId);
    if (!a) throw fail('Choose a story first.');
    return a;
  };
  // The page being worked on: its folio ("A6", not InDesign's page name "6")
  // and its own file, which in a spread is not the spread's.
  const activeFolio = () => (id.activeDocFolio ? id.activeDocFolio() : id.activePageLabel());
  const activeFile = () => (id.activePageFileName ? id.activePageFileName() : id.activeDocument().name);

  async function fetchInto() {
    const ed = edition();
    const budget = await api.fetchBudget(ed.siteId, ed.editionDate);
    const keepStory = budget.assets.some((a) => a.id === store.state.storyId);
    store.set({ budget, ...(keepStory ? {} : { storyId: null }) });
    verifyPlacements();
    return budget;
  }

  // A load that works says nothing: the list it fills is the result.
  function load() {
    return run('Loading the budget', async () => { await fetchInto(); });
  }

  // ── Which stories are really on a page ────────────────────────────
  //
  // A placement recorded on the server can be deleted in InDesign. When the
  // document it was recorded in is open, look for the stamped frames and trust
  // what is actually there.
  //
  // Synchronous from start to finish: the check reads InDesign directly (no
  // doScript) and nothing in here awaits, so no other call into InDesign can
  // start while it runs. The timer's doScript, overlapped by the next call,
  // hung InDesign (staging, 2026-12-18; see verifyPlacedAssets).

  function verifyPlacements() {
    let result;
    try { result = id.verifyPlacedAssets(); }
    catch { return; }                                  // InDesign busy: try next time
    const docs = (result && result.docNames) || [];
    const ids = (result && result.assetIds) || [];
    const prev = store.state.placement;
    const same = prev && prev.checked
      && sameSet(prev.docs, docs) && sameSet(prev.ids, ids);
    // Repaint only when something changed. The old panel repainted the whole
    // panel every four seconds regardless, and a repaint mid-click eats the click.
    if (!same) store.set({ placement: { checked: true, docs, ids } });
  }

  function isPlaced(a) {
    if (!a || !a.placement) return false;
    const p = store.state.placement;
    if (!p || !p.checked) return true;               // not verified yet: trust the server
    const doc = a.placement.documentName || '';
    if (doc && p.docs.includes(doc)) return p.ids.includes(a.id);
    return true;                                      // its document is not open: cannot check
  }

  function startVerifier() {
    if (persist.verifyTimer) clearInterval(persist.verifyTimer);
    persist.verifyTimer = setInterval(() => {
      const s = store.state;
      if (!s.user || s.view !== 'budget' || !s.budget || s.activity) return;
      if (isEditing()) return;
      verifyPlacements();
      ctx.pages.refreshOpenDocs();
    }, VERIFY_MS);
  }

  function isEditing() {
    try {
      const tag = String((document.activeElement && document.activeElement.tagName) || '').toLowerCase();
      return tag === 'input' || tag === 'textarea' || tag === 'sp-textfield' || tag === 'sp-picker';
    } catch { return false; }
  }

  // ── Navigation ────────────────────────────────────────────────────

  function selectStory(storyId) { store.set({ storyId, moveTo: null }); }
  function back() { store.set({ storyId: null }); }

  function pagesWithStories() {
    const b = store.state.budget;
    const byPage = {};
    for (const a of (b && b.assets) || []) {
      const f = fmt.normalizeFolio(a.pageAssignment);
      if (f) (byPage[f] = byPage[f] || []).push(a);
    }
    return byPage;
  }

  // ── Moving a story to another page ────────────────────────────────
  //
  // Saved on the website's print budget with who moved it (Sarah Gaynor,
  // Michael Greathouse 2026-12-30). It changes where the story is budgeted;
  // boxes already on a page are the designer's to delete.

  const isStory = (a) => !!a && (!a.assetType || /^(story|column|photo|headshot|logo)$/.test(a.assetType)) && !String(a.id).includes(':');

  function setMoveTo(page) { store.set({ moveTo: page }); }

  function move() {
    return run('Moving the story', async () => {
      const ed = edition();
      const a = story();
      const to = fmt.normalizeFolio(store.state.moveTo);
      const from = fmt.normalizeFolio(a.pageAssignment);
      if (!to || to === from) throw fail('Choose the page to move it to first.');
      const onPage = isPlaced(a) ? (a.placement.pageAssignment || from) : '';
      let r;
      try {
        r = await api.moveStory(ed.siteId, ed.editionDate, a.id, { page: to, from: a.pageAssignment || '' });
      } catch (e) {
        // Someone else moved it first: show where it is now.
        if (e && e.statusCode === 409) { try { await fetchInto(); } catch { /* the message still says it */ } }
        throw e;
      }
      const budget = store.state.budget;
      store.set({
        moveTo: null,
        budget: { ...budget, assets: budget.assets.map((x) => (x.id === a.id ? { ...x, pageAssignment: r.pageAssignment, pageMove: r.pageMove } : x)) },
      });
      const text = `Moved to ${to}. The print budget shows it.`;
      if (onPage && fmt.normalizeFolio(onPage) !== to) {
        return { kind: 'warning', text: `${text} Its boxes are still on ${fmt.normalizeFolio(onPage)}: delete them there so it does not print twice.` };
      }
      return text;
    });
  }

  // ── Auto-paginate ─────────────────────────────────────────────────
  //
  // It places into the FRONT document, so it now makes the page the front
  // document first — opening (checking out) the page if it is not already
  // open. That was three steps across two tabs, and getting the order wrong
  // either refused or, before #28, paginated onto the wrong page.

  function paginate(folio) {
    return run(`Paginating ${folio}`, async ({ progress }) => {
      const ed = edition();
      const profile = SITE_TO_PUB_PROFILE[ed.siteId];
      if (!profile) throw fail(`${ed.siteId} has no layout profile yet, so it cannot be auto-paginated.`);
      const stories = pagesWithStories()[folio] || [];
      if (!stories.length) throw fail(`No stories are assigned to ${folio}.`);

      const art = await ctx.pages.ensureFront(folio, progress);
      progress(`placing ${fmt.plural(stories.length, 'story', 'stories')}`);
      const result = await id.autoPaginatePage(profile, folio, stories, store.state.budget.styleMap, {
        folios: (ed.pages || []).map((p) => p.folio),
      });

      const docName = safe(() => id.activeDocument().name, '');
      for (const p of result.placements) {
        if (!p.placed) continue;
        await api.recordPlacement({
          assetId: p.story.id,
          siteId: ed.siteId,
          editionDate: ed.editionDate,
          pageAssignment: folio,
          documentName: docName,
          frameLabel: `paginate:${p.position.id}:${(p.framesBound || []).join(',')}`,
          status: 'placed',
        }).catch(() => { /* the page is right; the tracker catches up on the next load */ });
      }

      const lines = result.placements.map((p) =>
        `${p.placed ? '✓' : '✗'} ${p.position.id} — ${p.story.headline}`
        + `${p.over ? ` — ${p.over} characters do not fit: jump or trim it` : ''}`
        + `${p.error ? ` — ${p.error}` : ''}`);
      for (const u of result.unplaced || []) lines.push(`· skipped “${u.story.headline}” — ${u.reason}`);
      for (const p of result.placements) for (const w of p.warnings || []) lines.push(`! ${w}`);

      try { await fetchInto(); } catch { /* the placement stands; badges refresh next load */ }
      const text = `Placed ${result.successCount} of ${fmt.plural(result.totalStories, 'story', 'stories')} on ${folio}.`;
      const complete = result.successCount === result.totalStories;
      if (art && art.details) lines.push(...art.details.split('\n'));
      return {
        kind: complete && !(art && art.kind === 'warning') ? 'success' : 'warning',
        text: art ? `${text} ${art.text}` : text, details: lines.join('\n'),
      };
    });
  }

  // ── Placing one story ─────────────────────────────────────────────

  async function record(a, result, frameLabel, extra = {}) {
    const ed = edition();
    await api.recordPlacement({
      assetId: a.id,
      siteId: ed.siteId,
      editionDate: ed.editionDate,
      // The folio and file of the page placed on, which in a spread are the
      // page's own, not the spread's (DESIGN-spread-documents.md §6.2).
      pageAssignment: (result && result.page) || safe(() => activeFolio(), '') || a.pageAssignment || 'A-1',
      documentName: (result && result.documentName) || safe(() => activeFile(), ''),
      frameLabel,
      status: 'placed',
      ...extra,
    });
  }

  function placeTemplate(templateId) {
    return run('Placing from template', async () => {
      const a = story();
      const t = (store.state.budget.templates || []).find((x) => x.id === templateId);
      if (!t) throw fail('That template is no longer available. Reload the budget.');
      const result = await id.placeTemplate(t, a, store.state.budget.styleMap);
      await record(a, result, (result.framesBound || []).join(','), { templateId: t.id });
      await fetchInto();
      return `Placed “${a.headline}” using ${t.label}.`;
    });
  }

  function placePackage() {
    return run('Building the story package', async () => {
      const a = story();
      const result = await id.placeStoryIntoSelectedFrame(a, store.state.budget.styleMap);
      const bound = result.framesBound || [];
      await record(a, result, `story:${bound.join(',')}`);
      await fetchInto();
      const warnings = result.warnings || [];
      return {
        kind: warnings.length ? 'warning' : 'success',
        text: `Built “${a.headline}” in ${fmt.plural(bound.length, 'frame')}.`,
        details: warnings.length ? warnings.join('\n') : bound.join(', '),
      };
    });
  }

  function setBlock(blockId) {
    persist.blockId = blockId;
    store.set({ blockId });
  }

  function placeBlock() {
    return run('Placing the story block', async () => {
      const a = story();
      const blockId = store.state.blockId;
      const result = await id.placeAndBindStoryBlock(blockId, a);
      await record(a, null, `block:${blockId}:${(result.framesBound || []).join(',')}`);
      await fetchInto();
      const bound = result.framesBound || [];
      return bound.length
        ? { kind: 'success', text: `Placed ${blockId} for “${a.headline}”.`, details: `Filled: ${bound.join(', ')}` }
        : { kind: 'warning', text: `Placed ${blockId}, but none of its placeholders matched this story.` };
    });
  }

  function flowAll() {
    return run('Filling labelled frames', async () => {
      const a = story();
      const result = await id.flowFullStoryIntoLabelledFrames(a, store.state.budget.styleMap);
      const bound = result.framesBound || [];
      const missing = result.missing || [];
      if (!bound.length) {
        throw fail('No labelled frames on this page. Label frames in Window → Utilities → Script Label.');
      }
      await record(a, result, bound.join(','));
      await fetchInto();
      return {
        text: `Placed “${a.headline}” into ${fmt.plural(bound.length, 'frame')}.`,
        details: [`Filled: ${bound.join(', ')}`, ...(missing.length ? [`Skipped: ${missing.join('; ')}`] : [])].join('\n'),
      };
    });
  }

  function flowField(kind) {
    return run(`Placing the ${kind}`, async () => {
      const a = story();
      const result = await id.flowIntoSelectedFrame(a, store.state.budget.styleMap, kind);
      await record(a, result, `${kind}:${(result.framesBound || []).join(',')}`);
      await fetchInto();
      return `Placed the ${kind} of “${a.headline}” in the selected frame.`;
    });
  }

  function placePhoto() {
    return run('Placing the photo', async () => {
      const a = story();
      if (!a.photo) throw fail('This story has no photo.');
      const result = await id.placePhotoInSelection(a.photo, a);
      await record(a, result, 'photo');
      return `Placed the photo for “${a.headline}”.`;
    });
  }

  // ── Jumps (Dead Drop) ─────────────────────────────────────────────
  //
  // Capture on the source page, drop on the destination page. The pending jump
  // lives on the global so it survives a reload between the two halves.

  function setJumpSlug(value) {
    store.state.jumpSlug = String(value || '').toUpperCase();  // typing does not need a repaint
  }

  // The held text is the only copy of that part of the story until it is
  // dropped, so it is kept on disk too: quitting InDesign must not lose it.
  function holdJump(pending) {
    persist.pendingJump = pending;
    if (ctx.prefs) ctx.prefs.write({ pendingJump: pending });
    store.set({ pendingJump: pending });
  }

  function captureJump() {
    const slug = String(store.state.jumpSlug || '').trim().toUpperCase();
    if (!slug) {
      store.set({ message: { kind: 'error', text: 'Type the jump word first, e.g. COUNCIL.' } });
      return undefined;
    }
    return run('Capturing the jump', async () => {
      const a = story();
      const c = await id.captureSourceForJump(slug, store.state.budget.styleMap);
      holdJump({
        slug: c.slug, sourceDocName: c.sourceDocName, sourcePage: c.sourcePage,
        sourceFolio: c.sourceFolio || c.sourcePage, sourceFile: c.sourceFile || c.sourceDocName,
        overflowText: c.overflowText, overflowChars: c.overflowChars,
        joiner: c.joiner, jumpKey: c.jumpKey,
        assetId: a.id, headline: a.headline, capturedAt: Date.now(),
      });
      const from = c.sourceFolio || c.sourcePage;
      // turnlineFits is false only when the jump line went on but is still
      // overset after giving up every sentence it could (a very short frame).
      const shows = c.turnlinePlaced && c.turnlineFits !== false;
      let details = '';
      if (!c.turnlinePlaced) details = 'The jump line could not be added to the page. Add it by hand.';
      else if (!shows) details = `Some of the story above the jump line on ${from} is in overset text, so it will not print. Make the frame taller.`;
      return {
        kind: shows ? 'success' : 'warning',
        text: `Captured ${Number(c.overflowChars).toLocaleString()} characters from ${from}. Open the destination page and click Drop Jump.`,
        details,
      };
    });
  }

  function completeJump() {
    const pending = persist.pendingJump;
    if (!pending) return undefined;
    return run('Dropping the jump', async () => {
      const r = await id.completeJumpToFrame(pending, store.state.budget && store.state.budget.styleMap);
      // It is on the page now. Let go of it before anything else can fail, or a
      // second click would print it twice.
      holdJump(null);
      const ed = edition();
      const recorded = await api.recordPlacement({
        assetId: pending.assetId, siteId: ed.siteId, editionDate: ed.editionDate,
        pageAssignment: pending.sourceFolio || pending.sourcePage,
        documentName: pending.sourceFile || pending.sourceDocName,
        frameLabel: `jump:${pending.slug} → ${r.destFile || r.destDocName}/${r.destFolio || r.destPage}`, status: 'placed',
      }).then(() => true, () => false);
      const notes = [];
      if (!recorded) notes.push('The website could not be told about the jump. The pages are right.');
      if (r.hiddenChars > 0) notes.push(`${Number(r.hiddenChars).toLocaleString()} characters do not fit in the box. Make it bigger, or cut the story.`);
      if (!r.patchedInDoc) notes.push('The source turnline still reads [DESTPAGE] — its document was not open.');
      return {
        kind: notes.length ? 'warning' : 'success',
        text: `“${pending.headline}” now jumps ${pending.sourceFolio || pending.sourcePage} → ${r.destFolio || r.destPage} as ${pending.slug}.`,
        details: notes.join('\n'),
      };
    });
  }

  function cancelJump() {
    const pending = persist.pendingJump;
    if (!pending) return undefined;
    return run('Putting the text back', async () => {
      const r = await id.putJumpBack(pending);
      holdJump(null);
      if (r.letGo) return `Jump cancelled. ${pending.sourceFolio || pending.sourcePage} no longer had it, so nothing on the page was changed.`;
      return `Jump cancelled. The text is back in “${pending.headline}” on ${pending.sourceFolio || pending.sourcePage}.`;
    });
  }

  function undoJump() {
    return run('Putting the jump back', async () => {
      const r = await id.putJumpBack();
      return `Put ${r.chars.toLocaleString()} characters back in the story and took them off the jump page. Capture it again when the box is the size you want.`;
    });
  }

  return {
    SITE_TO_PUB_PROFILE, load, verifyPlacements, isPlaced, startVerifier,
    selectStory, back, pagesWithStories, isStory, setMoveTo, move, paginate,
    placeTemplate, placePackage, setBlock, placeBlock, flowAll, flowField, placePhoto,
    setJumpSlug, captureJump, completeJump, cancelJump, undoJump,
  };
}

function sameSet(a, b) {
  if (!a || !b || a.length !== b.length) return false;
  const s = new Set(a);
  return b.every((x) => s.has(x));
}

function safe(fn, fallback) {
  try { return fn(); } catch { return fallback; }
}

module.exports = { createBudget, SITE_TO_PUB_PROFILE };
