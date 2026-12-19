// Marketplace: classifieds, legals, obituaries and display ads for the edition.

function createMarketplace(ctx) {
  const { store, run, api, id, fmt, fail, adPiece } = ctx;

  const edition = () => {
    const ed = store.state.edition;
    if (!ed) throw fail('Choose an edition first.');
    return ed;
  };

  function load() {
    return run('Loading the marketplace', async () => {
      const ed = edition();
      const get = (kind) => api.fetchMarketplace(ed.siteId, kind, ed.editionDate);
      const [classifieds, legals, obits, ads] = await Promise.all([
        get('classifieds'), get('legals'), get('obits'),
        // The ads feed needs the date and is the one most likely to be down;
        // it must never take the rest of the marketplace with it.
        get('ads').catch(() => ({ count: 0, items: [], unavailable: true })),
      ]);
      store.set({
        market: { classifieds, legals, obits, ads, editionId: ((ads.items || [])[0] || {}).editionId || ed.id },
      });
      // A load that works says nothing: the counts are on screen.
      return ads.unavailable
        ? { kind: 'warning', text: 'Liners loaded, but the display-ad feed did not respond. Refresh to try again.' }
        : null;
    });
  }

  async function sectionHeaderUrls() {
    const out = {};
    try {
      const sh = await api.fetchSectionHeaders();
      for (const h of (sh && sh.headers) || []) out[h.slug] = h.url;
    } catch (err) {
      console.warn('[wvnews-print] section headers unavailable:', err.message);
    }
    return out;
  }

  const LABEL = { classifieds: 'classifieds', legals: 'legal notices', obits: 'obituaries' };

  function placeLiners(kind) {
    return run(`Placing ${LABEL[kind] || kind}`, async () => {
      const items = (store.state.market && store.state.market[kind] && store.state.market[kind].items) || [];
      if (!items.length) throw fail(`There are no ${LABEL[kind] || kind} to place.`);
      // Classifieds get a banner per category; legals one LEGALS banner.
      const headers = (kind === 'classifieds' || kind === 'legals') ? await sectionHeaderUrls() : null;
      const r = await id.placeMarketplaceBlock(kind, items, null, headers);
      // In a spread or a whole-edition document, classifieds fill the
      // selected frame's story, which can run across pages (§10.1). In a
      // whole edition with nothing selected they fill the classified boxes,
      // some drawn by the plugin (r.boxes). On a single page they go in a
      // new block the plugin draws, so the message names the page and the
      // block, never a selected frame.
      const folios = r.chain ? (r.folios || []) : null;
      const pages = folios && (folios.length > 1 ? `${folios[0]} to ${folios[folios.length - 1]}` : (folios[0] || 'this page'));
      const where = !folios
        ? `on ${r.folio || activeFolio() || 'this page'}${newBlock(r.columns)}`
        : r.boxes
          ? `in the classified boxes, ${pages}${r.boxes.drawn ? `, ${fmt.plural(r.boxes.drawn, 'new box', 'new boxes')} below the folio` : ''}`
          : `into the selected story${folios.length > 1 ? `, ${pages}` : ` on ${pages}`}`;
      const text = `Placed ${r.placed} ${LABEL[kind] || kind} ${where}.`;
      const short = shortfall(r);
      if (kind !== 'classifieds') return short ? { kind: 'warning', text: `${text} ${short}` } : text;
      // A story across pages has no one page until check-in cuts it, so its
      // listings are recorded for the run without one.
      const folio = folios ? (folios.length === 1 ? folios[0] : '') : activeFolio();
      const note = await recordPrinted(edition(), items.map((it) => it.id), folio);
      const extra = [short, note].filter(Boolean).join(' ');
      return extra ? { kind: 'warning', text: `${text} ${extra}` } : text;
    });
  }

  // ", in a new block threaded across 3 columns".
  function newBlock(columns) {
    if (!(columns > 0)) return '';
    return columns === 1 ? ', in a new one-column block' : `, in a new block threaded across ${columns} columns`;
  }

  // What did not fit, said so the designer can act before check-in.
  function shortfall(r) {
    if (r.leftOver) {
      return `${fmt.plural(r.leftOver, 'listing')} did not fit. Add frames to the chain: check-in refuses liners that run over.`;
    }
    if (r.overset) {
      return `The text ran out of room on ${r.folio || 'the page'} without crossing to the facing page. Thread the rest on by hand.`;
    }
    return '';
  }

  // Michael 2026-12-17: tell the System which classified listings went on a
  // page for this run, so each one is recorded as printed (nothing did, so
  // none ever was). Build Pages calls this too. A failure is said, never
  // undone: the page is right either way. → '' or a sentence for the result.
  const PRINTED_BATCH = 500;
  async function recordPrinted(ed, ids, folio) {
    const list = [...new Set((ids || []).filter(Boolean).map(String))];
    if (!list.length || !ed) return '';
    let recorded = 0;
    try {
      for (let i = 0; i < list.length; i += PRINTED_BATCH) {
        const r = await api.recordLinersPrinted(ed.siteId, {
          ids: list.slice(i, i + PRINTED_BATCH), date: ed.editionDate, pageAssignment: folio || '',
        });
        recorded += Number(r && r.recorded) || 0;
      }
    } catch (err) {
      return `The listings were not recorded as printed (${err.message}).`;
    }
    const missed = list.length - recorded;
    return missed > 0 ? `${missed} of ${list.length} listings could not be recorded as printed.` : '';
  }

  // The newspaper folio of the open page ("A6"), not InDesign's page name.
  function activeFolio() {
    return safe(() => (id.activeDocFolio ? id.activeDocFolio() : id.activePageLabel()), '') || '';
  }

  // Whether the page being placed on prints colour, from the System's page
  // plan: per folio, from the publication's real format and the edition's
  // sections — the answer the Page Grid shows. This used to assume a
  // broadsheet and count the open document's pages, so a tab or special
  // publication's page got the broadsheet pattern (Michael 2026-12-17).
  // A folio the plan does not have is unknown (null), never a guess.
  async function pageColor(ed, folio) {
    let pages;
    try {
      const res = await api.getEditionPlan(ed.id);
      pages = (res && res.plan && res.plan.pages) || [];
    } catch (err) {
      return { color: null, reason: `page plan unavailable (${err.message})` };
    }
    const page = planPageFor(pages, folio);
    return (page && page.color) || { color: null, reason: folio ? `${folio} is not in the page plan` : 'no folio' };
  }

  function updateHeaders() {
    return run('Updating section headers', async () => {
      const r = await id.updateSectionHeaders(await sectionHeaderUrls());
      return `Moved ${fmt.plural(r.placed, 'column header')} to the current layout.`;
    });
  }

  // Place one display ad at its real size on the active page, refuse a colour ad
  // on a black-and-white page, and record it (which marks it placed on the site).
  //
  // Tina 2026-11-09: the feed lists each piece of a multi-piece order as its
  // own item under the same order id, so an item is named by adPiece.adKey()
  // ("8123#p2"). By id alone every piece's Place button placed piece 1.
  function placeAd(adKey) {
    return run('Placing the ad', async () => {
      const ed = edition();
      const ads = (store.state.market && store.state.market.ads && store.state.market.ads.items) || [];
      const ad = ads.find((a) => adPiece.adKey(a) === String(adKey));
      if (!ad) throw fail('That ad is no longer in the feed. Reload the marketplace.');
      const folio = activeFolio();
      const verdict = ad.colorRequired ? await pageColor(ed, folio) : null;
      if (ad.colorRequired && verdict && verdict.color === false) {
        throw fail(`${ad.advertiser || 'This ad'} needs colour, but ${folio || 'this page'} prints black and white.`);
      }
      const r = await id.placeAdSized(ad);
      await api.recordPlacement({
        assetId: ad.id,
        siteId: ed.siteId,
        editionDate: ed.editionDate,
        // The order's newspaper folio first: InDesign's page NAME ("1") is not one.
        pageAssignment: ad.pageAssignment || r.page || folio || 'A1',
        documentName: '',
        frameLabel: r.frameLabel,
        status: 'placed',
        // The insertion is the order's, so assetId stays the order id. The
        // placements route does not store pieceKey yet; the frame label it
        // does store names the piece as well.
        ...(ad.pieceKey ? { pieceKey: ad.pieceKey } : {}),
      });
      store.set({ placedAds: { ...store.state.placedAds, [adPiece.adKey(ad)]: r.page || folio || '' } });
      const unsure = ad.colorRequired && verdict && verdict.color === null;
      const piece = adPiece.pieceText(ad);
      return {
        kind: unsure ? 'warning' : 'success',
        text: `Placed ${ad.advertiser || 'the ad'}${piece ? ` (${piece})` : ''} on ${r.page || folio || 'the page'}.`
          + (unsure ? ` Could not confirm this is a colour page${verdict.reason ? ` (${verdict.reason})` : ''}.` : ''),
      };
    });
  }

  // Mark every placed ad on the active page published for this edition.
  function publishPage() {
    return run('Publishing placed ads', async () => {
      const market = store.state.market;
      const editionId = (market && market.editionId) || edition().id;
      const orderIds = id.placedAdOrderIdsOnActivePage();
      if (!orderIds.length) throw fail('The active page has no placed ads to publish.');
      const r = await api.publishAds({ editionId, orderIds });
      const pub = ((r && r.published) || []).length;
      const skip = ((r && r.skipped) || []).length;
      const errs = ((r && r.errors) || []).length;
      try {
        const ed = edition();
        const ads = await api.fetchMarketplace(ed.siteId, 'ads', ed.editionDate);
        store.set({ market: { ...store.state.market, ads } });
      } catch { /* the publish stands; the list refreshes on the next load */ }
      return {
        kind: errs ? 'warning' : 'success',
        text: `Published ${fmt.plural(pub, 'ad')}${skip ? `, ${skip} already published` : ''}${errs ? `, ${errs} failed` : ''}.`,
      };
    });
  }

  return { load, placeLiners, updateHeaders, placeAd, publishPage, recordPrinted };
}

function safe(fn, fallback) {
  try { return fn(); } catch { return fallback; }
}

// "A6", "a-06", "A 6" are one folio. A bare "6" (a page not built by the
// plugin carries only InDesign's page name) matches only when exactly one
// page of the plan has that number.
function folioKey(f) {
  const m = String(f || '').trim().toUpperCase().replace(/[-\s]/g, '').match(/^([A-Z]*)0*(\d+)$/);
  return m ? { section: m[1], num: Number(m[2]) } : null;
}
function planPageFor(pages, folio) {
  const want = folioKey(folio);
  if (!want) return null;
  const keyed = (pages || []).map((p) => ({ p, k: folioKey(p && p.folio) })).filter((x) => x.k);
  const exact = keyed.find((x) => x.k.section === want.section && x.k.num === want.num);
  if (exact) return exact.p;
  if (want.section) return null;
  const byNum = keyed.filter((x) => x.k.num === want.num);
  return byNum.length === 1 ? byNum[0].p : null;
}

module.exports = { createMarketplace, planPageFor };
