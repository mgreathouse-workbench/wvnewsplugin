// Pages tab: the folio list for the chosen edition. The screen that is open
// all day, so it leads with what you are holding and keeps every row to one
// line: folio, snippet, state, actions.
//
// Spreads (DESIGN-spread-documents.md §4 and §10.4). With Setup's "Open
// facing pages as spreads (beta)" on, a section's centre pages sit together
// and the left one offers Open Spread. A paper made as one document (YBB)
// always opens whole, switch or no switch (decision 18): Open All Pages, and
// every page's Open, open every page as one document. A spread or document
// you hold is one row under Checked out, with Show and Check In, whether the
// switch is on or not: work that is open is never hidden.

function createPagesView({ html, cx, fmt, ui }) {
  function render(s, d) {
    const ed = s.edition;
    const pages = (ed.pages || []).slice().sort((a, b) => fmt.compareFolio(a.folio, b.folio));
    const busy = !!s.activity;
    const mine = d.heldFor(ed.id).sort((a, b) => fmt.compareFolio(a.folio, b.folio));
    const spreads = (d.spreadsFor ? d.spreadsFor(ed.id) : []);
    const noSnippet = pages.filter((p) => !p.snippetId).length;
    const built = ed.status === 'built';
    const beta = !!s.spreadsBeta;

    return html`
      ${!built && pages.length ? buildPrompt(pages.length, busy) : ''}
      ${mine.length ? checkedOut(s, mine, spreads, busy) : ''}
      ${ui.section({
        title: 'Pages',
        count: pages.length,
        actions: s.pageFilesLoading ? html`<span class="muted">Updating…</span>`
          : html`${d.oneDocument ? openAll(s, ed, pages, spreads, busy) : ''}${ui.action({ label: 'Refresh', action: 'refreshPages', disabled: busy, title: 'Reload locks and versions from the website' })}`,
        body: html`<div class="list">${pages.map((p) => pageRow(s, d, ed, p, spreads, busy))}</div>`,
      })}
      ${noSnippet ? html`<div class="callout callout--notice">
          <div class="callout-text"><b>${fmt.plural(noSnippet, 'page')} without a snippet</b> will build from the master only, with no frames for stories or ads.</div>
          ${!built ? ui.action({ label: 'Assign Snippets', action: 'editPlan', disabled: busy }) : ''}
        </div>` : ''}
      ${built ? rebuildAll(s, ed, busy) : ''}`;
  }

  function buildPrompt(count, busy) {
    return html`<div class="callout callout--info">
      <div class="callout-text">These pages have not been built yet. Building creates all ${count} pages from the template and their snippets, and checks them in.</div>
      <div class="callout-actions">
        ${ui.button({ label: 'Build Pages', action: 'buildPages', variant: 'cta', disabled: busy })}
        ${ui.action({ label: 'Edit Plan', action: 'editPlan', disabled: busy })}
      </div>
    </div>`;
  }

  // Open All Pages: every page joined into one document, for a paper made
  // that way. Only once every page has a file, and not while it is open.
  function openAll(s, ed, pages, spreads, busy) {
    if (!pages.length || spreads.some((sp) => sp.kind === 'edition')) return '';
    const ready = s.pageFilesLoaded && pages.every((p) => {
      const file = s.pageFiles[p.folio];
      return file && Number(file.currentVersion) > 0;
    });
    if (!ready) return '';
    return ui.action({
      label: 'Open All Pages', action: 'openEdition', disabled: busy, emphasis: true,
      title: 'Check out every page and open them in InDesign as one document',
    });
  }

  // One row a page, except that the pages of a spread are one row: the
  // spread is what you show and check in.
  function checkedOut(s, mine, spreads, busy) {
    const openNames = s.openDocs || [];
    const rows = [];
    const done = new Set();
    for (const co of mine) {
      if (!co.spread) { rows.push(pageHeld(s, co, openNames, busy)); continue; }
      if (done.has(co.spread)) continue;
      done.add(co.spread);
      const theirs = mine.filter((c) => c.spread === co.spread);
      // A record lost on a reload: its pages are still marked for it.
      const sp = spreads.find((x) => x.key === co.spread)
        || { key: co.spread, kind: theirs.length > 2 ? 'edition' : 'pair', fileName: '' };
      rows.push(spreadHeld(s, sp, theirs, openNames, busy));
    }
    return ui.section({
      title: 'Checked out',
      count: mine.length,
      actions: mine.length > 1 ? ui.action({ label: 'Check In All', action: 'checkinAll', disabled: busy, emphasis: true }) : null,
      body: html`
        <div class="list">${rows}</div>
        <div class="row-tools">
          <sp-checkbox size="s" data-change="setAutoCheckin"${s.autoCheckin ? html` checked` : ''}>Check in automatically when I close a page</sp-checkbox>
        </div>`,
    });
  }

  // Where a held page is. "Kept from before InDesign closed" until it is
  // reopened: the panel restored it after a quit or a crash.
  function whereHeld(rec, isOpen) {
    if (isOpen) return 'Open in InDesign';
    return rec.restored ? 'Kept from before InDesign closed' : 'Window closed';
  }

  // " · copied 5:31 PM": when the website last got a safety copy of it.
  function copied(s, editionId, ref) {
    const at = (s.copiedAt || {})[`${editionId}::${ref}`];
    return at ? ` · copied ${fmt.clock(at)}` : '';
  }

  // Reopen, for a held page or spread whose window is closed: it opens the
  // file you saved, where Open would download over it.
  function reopenAction(ref, what, busy) {
    return ui.action({ label: 'Reopen', action: 'reopenPage', arg: ref, disabled: busy, title: `Open the ${what} you saved again in InDesign` });
  }

  // The grid's ad moves, without a rebuild.
  function updateAdsAction(ref, what, busy) {
    return ui.action({ label: 'Update Ads', action: 'updateAds', arg: ref, disabled: busy,
      title: `Move the ads on this ${what} to where the grid has them now. Stories and photos stay where they are.` });
  }

  function pageHeld(s, co, openNames, busy) {
    const isOpen = openNames.includes(co.fileName);
    const mins = fmt.minutesLeft(co.lock && co.lock.expiresAt, s.now);
    return html`<div class="row">
      <span class="cell-folio">${co.folio}</span>
      <span class="cell-main">
        <span class="row-meta">${isOpen ? `${mins} min left · ${whereHeld(co, isOpen)}` : `${whereHeld(co, isOpen)} · ${mins} min left`}${copied(s, co.editionId, co.folio)}</span>
      </span>
      <span class="cell-actions">
        ${isOpen ? updateAdsAction(co.folio, 'page', busy) : ''}
        ${isOpen ? ui.action({ label: 'Show', action: 'showPage', arg: co.folio, disabled: busy, title: 'Bring this page to the front' }) : reopenAction(co.folio, 'page', busy)}
        ${ui.action({ label: 'Check In', action: 'checkin', arg: co.folio, disabled: busy, emphasis: true })}
      </span>
    </div>`;
  }

  // "A2–A3 · Spread · Open in InDesign · 74 min left". The minutes are the
  // shortest lock of its pages: the spread goes in only with all of them.
  function spreadHeld(s, sp, cos, openNames, busy) {
    const label = String(sp.key).replace('-', '–');
    const isOpen = !!sp.fileName && openNames.includes(sp.fileName);
    const mins = Math.min(...cos.map((c) => fmt.minutesLeft(c.lock && c.lock.expiresAt, s.now)));
    const noun = sp.kind === 'edition' ? 'One document' : 'Spread';
    const what = sp.kind === 'edition' ? 'document' : 'spread';
    return html`<div class="row">
      <span class="cell-folio cell-folio--wide">${label}</span>
      <span class="cell-main">
        <span class="row-meta">${noun} · ${whereHeld(sp, isOpen)} · ${mins} min left${copied(s, cos[0].editionId, sp.key)}</span>
      </span>
      <span class="cell-actions">
        ${isOpen ? updateAdsAction(sp.key, what, busy) : ''}
        ${isOpen ? ui.action({ label: 'Show', action: 'showPage', arg: sp.key, disabled: busy, title: `Bring the ${what} to the front` })
          : sp.fileName ? reopenAction(sp.key, what, busy) : ''}
        ${ui.action({ label: 'Check In', action: 'checkinSpread', arg: sp.key, disabled: busy, emphasis: true, title: `Split the ${what} into its pages and check each one in` })}
      </span>
    </div>`;
  }

  function pageRow(s, d, ed, p, spreads, busy) {
    const file = s.pageFiles[p.folio];
    const lock = file && file.lock;
    const co = (s.checkouts || {})[`${ed.id}::${p.folio}`];
    const lockLive = lock && !lock.expired && fmt.minutesLeft(lock.expiresAt, s.now) > 0;
    const mineHeld = !!co;
    const theirs = lockLive && !mineHeld;
    // Held as part of a spread: Show brings the spread forward, and the
    // spread is checked in from its row above, never this page alone.
    const inSpread = mineHeld && co.spread ? String(co.spread).replace('-', '–') : '';
    const inNoun = inSpread ? spreadNounOf(s, ed, spreads, co.spread) : '';

    // The pair this row may open as a spread with, when the switch is on: in
    // a newspaper only a section's centre spread (decision 17). The pages sit
    // together, and the left one offers Open Spread.
    const pair = s.spreadsBeta && d.pairOf ? d.pairOf(p.folio) : null;
    const isLeft = !!pair && pair.left === p.folio;

    let state;
    // "No file" only once the list has actually loaded — a failed or pending
    // load is not evidence that 38 pages are missing their files.
    if (!file && s.pageFilesLoaded) state = ui.badge('No file', 'negative', 'This page has no file on the website, so it cannot be opened or built. Re-save the plan in Setup.');
    else if (!file) state = ui.badge('…', 'neutral', 'Loading page status');
    else if (inSpread) state = ui.badge('You', 'accent', `Open in the ${inSpread} ${inNoun} · ${fmt.minutesLeft(co.lock && co.lock.expiresAt, s.now)} min left`);
    else if (mineHeld) state = ui.badge('You', 'accent', `Checked out to you · ${fmt.minutesLeft(co.lock && co.lock.expiresAt, s.now)} min left`);
    else if (theirs) state = ui.light((lock.displayName || lock.email || 'Locked').split(' ')[0], 'notice', `Open by ${lock.displayName || lock.email || 'someone else'} · ${fmt.minutesLeft(lock.expiresAt, s.now)} min left`);
    else if (lock && !lockLive) state = ui.badge(`v${file.currentVersion || 0}`, 'neutral', 'An expired lock is still recorded; opening the page clears it.');
    else state = file.currentVersion ? ui.badge(`v${file.currentVersion}`, 'neutral', `Version ${file.currentVersion} on the website`) : ui.badge('Empty', 'neutral', 'No version yet');

    const pending = s.snippetChange && s.snippetChange.folio === p.folio ? s.snippetChange : null;
    const openTitle = theirs
      ? `${lock.displayName || 'Someone'} has this page. If the lock is yours from another session, it will open.`
      : d.oneDocument ? 'Check out every page and open them in InDesign as one document' : 'Check out and open in InDesign';

    // A spread whose window is closed (after a restart, say) reopens instead.
    const spreadOpen = inSpread && spreadWindowOpen(s, spreads, co.spread);
    const primary = inSpread
      ? (spreadOpen
        ? ui.action({ label: 'Show', action: 'showPage', arg: p.folio, disabled: busy, title: `Bring the ${inSpread} ${inNoun} to the front` })
        : reopenAction(co.spread, inNoun, busy))
      : mineHeld
        ? ui.action({ label: 'Check In', action: 'checkin', arg: p.folio, disabled: busy, emphasis: true })
        : ui.action({
          label: 'Open', action: 'openPage', arg: p.folio, disabled: busy || !file, title: openTitle,
        });

    return html`<div class="${cx('row', mineHeld && 'is-mine', isLeft && 'row--pair-left')}">
      <span class="cell-folio">${p.folio}</span>
      <span class="cell-main">${snippetPicker(s, ed, p, pending, busy || theirs)}</span>
      <span class="cell-state">${state}</span>
      <span class="cell-actions">
        ${theirs || inSpread ? '' : ui.action({ label: 'Rebuild', action: 'rebuildPage', arg: p.folio, disabled: busy || !file, secondary: true, title: 'Make this page over from the latest grid. To move only its ads, open it and click Update Ads.' })}
        ${isLeft ? openSpreadAction(s, ed, pair, busy) : ''}
        ${primary}
      </span>
    </div>${pending ? snippetConfirm(s, p, pending, busy) : ''}${s.rebuildAsk && s.rebuildAsk.folio === p.folio ? rebuildConfirm(s, p, mineHeld, busy) : ''}`;
  }

  // The page's snippet, as a menu: picking one asks first (snippetConfirm).
  // The publication's snippets and the shared ones, as Setup lists them; a
  // snippet gone from the library is kept as a choice so the menu can show it.
  // Someone else's page has the menu off: their copy would not change.
  function snippetPicker(s, ed, p, pending, disabled) {
    const eligible = (s.snippets || []).filter((x) => !x.siteId || x.siteId === ed.siteId);
    const options = [
      { value: '', label: 'No snippet' },
      ...eligible.map((x) => ({ value: x.id, label: x.category ? `${x.name} · ${x.category}` : x.name })),
    ];
    if (p.snippetId && !eligible.some((x) => x.id === p.snippetId)) {
      options.push({ value: p.snippetId, label: (s.snippetsById[p.snippetId] || {}).name || 'Snippet missing from library' });
    }
    return ui.picker({
      id: `page-snip-${p.folio}`, change: 'pickSnippet', arg: p.folio, placeholder: 'No snippet',
      value: pending ? pending.snippetId : (p.snippetId || ''), options, disabled,
    });
  }

  // Asks before a page's snippet changes, saying what will happen to it.
  function snippetConfirm(s, p, pending, busy) {
    const nameOf = (sid) => (!sid ? 'no snippet' : ((s.snippetsById[sid] || {}).name || 'a snippet missing from the library'));
    const was = nameOf(p.snippetId);
    const now = nameOf(pending.snippetId);
    const file = s.pageFiles[p.folio];
    const built = !!(file && Number(file.currentVersion) > 0);
    let text;
    let label = 'Change Snippet';
    if (pending.onPage) {
      text = html`<b>Change ${p.folio} from ${was} to ${now}?</b> ${p.folio} is open here: the old snippet comes off the page, except any of its boxes holding a story, photo or ad, and ${pending.snippetId ? 'the new one goes where it was drawn' : 'nothing takes its place'}. Liners and everything else on the page stay. The page plan on the website changes too.`;
    } else if (built) {
      label = 'Save to Plan';
      text = html`<b>Change ${p.folio} from ${was} to ${now} in the page plan?</b> ${p.folio} is not open here, so only the plan changes: the page keeps ${was} until it is rebuilt. To change it on the page, cancel, open ${p.folio}, and pick it again.`;
    } else {
      text = html`<b>Change ${p.folio} from ${was} to ${now}?</b> ${p.folio} is not built yet, so it builds with ${now}.`;
    }
    return html`<div class="callout callout--notice">
      <div class="callout-text">${text}</div>
      <div class="callout-actions">
        ${ui.button({ label: 'Cancel', action: 'cancelSnippet', variant: 'secondary', quiet: true })}
        ${ui.button({ label, action: 'confirmSnippet', variant: 'cta', disabled: busy })}
      </div>
    </div>`;
  }

  // Asks before a page with work on it is made over, and offers what usually
  // was wanted: the ads moved.
  function rebuildConfirm(s, p, mineHeld, busy) {
    const { open } = s.rebuildAsk;
    const update = open && mineHeld;
    return html`<div class="callout callout--negative">
      <div class="callout-text"><b>Rebuild ${p.folio} and lose the work on it?</b> The page is made over from the grid. Stories, photos and changes placed by hand come off${open ? ', and the open window closes without saving' : ''}. ${update ? 'If only the ads moved, use Update Ads: it leaves the rest of the page alone.' : `If only the ads moved, cancel, open ${p.folio} and click Update Ads: it leaves the rest of the page alone.`}</div>
      <div class="callout-actions">
        ${ui.button({ label: 'Cancel', action: 'cancelRebuild', variant: 'secondary', quiet: true })}
        ${ui.button({ label: 'Rebuild', action: 'confirmRebuild', variant: 'warning', disabled: busy })}
        ${update ? ui.button({ label: 'Update Ads', action: 'updateAds', arg: p.folio, variant: 'cta', disabled: busy }) : ''}
      </div>
    </div>`;
  }

  // Open Spread, on the left page of a pair whose pages both have a file
  // and neither of which you already hold.
  function openSpreadAction(s, ed, pair, busy) {
    const files = [pair.left, pair.right].map((f) => s.pageFiles[f]);
    if (!files.every((f) => f && Number(f.currentVersion) > 0)) return '';
    if ([pair.left, pair.right].some((f) => (s.checkouts || {})[`${ed.id}::${f}`])) return '';
    return ui.action({
      label: 'Open Spread', action: 'openSpread', arg: pair.left, disabled: busy,
      title: `Check out ${pair.left} and ${pair.right} and open them in InDesign as one spread`,
    });
  }

  // Whether a held spread's window is open. A spread whose record was lost
  // counts as open, so its pages keep Show, which explains what happened.
  function spreadWindowOpen(s, spreads, spreadKey) {
    const sp = spreads.find((x) => x.key === spreadKey);
    return !sp || !sp.fileName || (s.openDocs || []).includes(sp.fileName);
  }

  // "spread" or "document", as the panel's messages name them.
  function spreadNounOf(s, ed, spreads, spreadKey) {
    const sp = spreads.find((x) => x.key === spreadKey);
    const marked = Object.values(s.checkouts || {}).filter((c) => c.editionId === ed.id && c.spread === spreadKey).length;
    const kind = sp ? sp.kind : (marked > 2 ? 'edition' : 'pair');
    return kind === 'edition' ? 'document' : 'spread';
  }

  function rebuildAll(s, ed, busy) {
    if (s.confirmBuild) {
      return html`<div class="callout callout--negative">
        <div class="callout-text"><b>Rebuild all ${(ed.pages || []).length} pages?</b> Every page is rebuilt from the grid and checked in as a new version. Changes made by hand in InDesign are replaced. If only ads moved, open the page and click Update Ads instead.</div>
        <div class="callout-actions">
          ${ui.button({ label: 'Cancel', action: 'cancelBuild', variant: 'secondary', quiet: true })}
          ${ui.button({ label: 'Rebuild All Pages', action: 'confirmBuild', variant: 'warning', disabled: busy })}
        </div>
      </div>`;
    }
    return html`<div class="section-foot">
      ${ui.action({ label: 'Rebuild All Pages…', action: 'buildPages', disabled: busy, title: 'Rebuild every page from the latest grid' })}
    </div>`;
  }

  return { render };
}

module.exports = { createPagesView };
