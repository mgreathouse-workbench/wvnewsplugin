// Tone Photos: choose photos on the open pages, export them, bring the
// finished ones back, or have the website tone them (photo-toning.js).

function createToning(ctx) {
  const { store, run, api, id, fmt, prefs, colorPlacement, fail } = ctx;

  const state = () => store.state.toning;
  const patch = (p) => store.set({ toning: { ...state(), ...p } });

  // true for a colour page, false for black and white, null when the paper's
  // press pattern does not say.
  function colorOf(photo) {
    const { edition, sites } = store.state;
    const site = edition && (sites || []).find((x) => x.id === edition.siteId);
    if (!site || !photo.folio) return null;
    return colorPlacement.colorForEditionPage(edition, site, photo.folio).color;
  }

  // What the photo will be toned for: the choice on the screen, or its page's.
  function modeOf(photo) {
    const pick = state().mode;
    if (pick !== 'page') return pick;
    const color = colorOf(photo);
    return color == null ? null : color ? 'cmyk' : 'gray';
  }

  const storyOf = (photo) => {
    const b = store.state.budget;
    return (b && b.assets.find((a) => a.id === photo.storyId)) || null;
  };
  const titleOf = (photo) => {
    const s = storyOf(photo);
    return (s && s.headline) || String(photo.linkName || '').replace(/\.[a-z0-9]+$/i, '') || photo.label || 'photo';
  };
  // The photo's address today: links are signed and run out, so the one on the
  // budget is used, matched without its signature.
  function urlFor(photo) {
    const s = storyOf(photo);
    if (!s || !photo.url) return '';
    const plain = (u) => String(u || '').split(/[?#]/)[0];
    const hit = [s.photo, ...(s.mugs || [])].find((p) => p && p.url && plain(p.url) === photo.url);
    return hit ? hit.url : '';
  }

  function read(keep = null) {
    const photos = id.listPhotos().sort((a, b) => fmt.compareFolio(a.folio, b.folio));
    const here = new Set(photos.map((p) => p.id));
    // First time: the stories' photos, not the logos and other art.
    const picked = keep ? keep.filter((x) => here.has(x)) : photos.filter((p) => p.isStory && !p.done).map((p) => p.id);
    patch({ photos, picked });
    return photos;
  }

  function open() {
    store.set({ toning: { photos: [], picked: [], mode: 'page', folder: prefs.read().toningFolder || null } });
    return run('Finding photos', async () => { read(); });
  }
  function close() { store.set({ toning: null }); }
  function refresh() { return run('Finding photos', async () => { read(state().picked); }); }

  function pick(on, photoId) {
    const rest = state().picked.filter((x) => x !== photoId);
    patch({ picked: on ? [...rest, photoId] : rest });
  }
  function pickAll() {
    const { photos, picked } = state();
    patch({ picked: picked.length === photos.length ? [] : photos.map((p) => p.id) });
  }
  function setMode(mode) { patch({ mode }); }

  const chosen = () => {
    const { photos, picked } = state();
    const out = photos.filter((p) => picked.includes(p.id));
    if (!out.length) throw fail('Tick at least one photo first.');
    return out;
  };

  async function folderToken() {
    if (state().folder) return state().folder.token;
    const folder = await id.chooseToningFolder();
    if (!folder) throw fail('Choose a folder for toning first.');
    prefs.write({ toningFolder: folder });
    patch({ folder });
    return folder.token;
  }
  function chooseFolder() {
    return run('Choosing the toning folder', async () => {
      const folder = await id.chooseToningFolder();
      if (!folder) return;
      prefs.write({ toningFolder: folder });
      patch({ folder });
    });
  }

  const where = (p) => `${p.folio || p.docName}: ${titleOf(p)}`;

  function exportPicked() {
    return run('Exporting photos', async () => {
      const photos = chosen();
      const token = await folderToken();
      const r = await id.exportForToning(photos, {
        token, urlFor, titleOf, colorOf: (p) => { const m = modeOf(p); return m == null ? null : m === 'cmyk'; },
      });
      read(state().picked);
      return {
        kind: r.failed.length ? 'warning' : 'success',
        text: `Exported ${fmt.plural(r.sent.length, 'photo')} to “To Tone”.${r.failed.length ? ` ${fmt.plural(r.failed.length, 'photo')} did not go.` : ''} Save the toned ones in “Finished”, then click Import Finished.`,
        details: [r.folder, ...r.sent.map((x) => `✓ ${x.name}`), ...r.failed.map((x) => `✗ ${where(x.photo)}: ${x.error}`)].join('\n'),
      };
    });
  }

  // Said only when it matters: colour left on a black-and-white page, or RGB
  // going to press.
  function spaceNote(p, space) {
    if (/rgb/i.test(space)) return `! ${where(p)}: the file is still RGB`;
    if (/cmyk/i.test(space) && colorOf(p) === false) return `! ${where(p)}: the file is in colour, and ${p.folio} is a black-and-white page`;
    return '';
  }

  function importFinished() {
    return run('Importing toned photos', async () => {
      const r = await id.importToned(await folderToken());
      read(state().picked);
      const ok = r.placed.filter((x) => !x.error);
      const bad = r.placed.filter((x) => x.error);
      const notes = [
        ...bad.map((x) => `✗ ${where(x.photo)}: ${x.error}`),
        ...r.changed.map((p) => `✗ ${where(p)}: the box holds a different photo now, so the toned one was left out`),
        ...ok.filter((x) => x.reshaped).map((x) => `! ${where(x.photo)}: the toned file is another shape. Check its crop`),
        ...ok.map((x) => spaceNote(x.photo, x.space)).filter(Boolean),
        ...r.notOpen.map((n) => `· ${n}: its page is not open`),
      ];
      const warn = bad.length || r.changed.length || notes.some((n) => n.startsWith('!'));
      const text = ok.length ? `Imported ${fmt.plural(ok.length, 'toned photo')}.`
        : r.already.length ? 'Nothing new in “Finished”: those photos are already on the pages.'
          : r.notOpen.length ? 'The photos in “Finished” belong to pages that are not open. Open those pages, then import again.'
            : warn ? 'No photos were imported.' : 'No toned photos in “Finished” yet.';
      return { kind: warn ? 'warning' : ok.length ? 'success' : 'info', text: warn && ok.length ? `${text} Check the details.` : text, details: [r.folder, ...ok.map((x) => `✓ ${where(x.photo)}`), ...notes].join('\n') };
    });
  }

  function autoTone() {
    return run('Toning photos', async ({ progress }) => {
      const photos = chosen();
      if (photos.some((p) => modeOf(p) == null)) {
        throw fail('This paper’s colour pages are not on file. Under “Tone for”, choose Color or Black and white.');
      }
      const done = []; const bad = [];
      for (const p of photos) {
        progress(`${done.length + bad.length + 1} of ${photos.length}`);
        try {
          if (!p.storyId || !p.url) throw new Error('not placed from the budget, so the website does not have it. Export it instead');
          const mode = modeOf(p);
          const { url } = await api.tonePhoto({ storyId: p.storyId, url: p.url, mode });
          const r = await id.placeTonedFrom(p, await api.fetchBinary(url), mode);
          if (r.error) throw new Error(r.error);
          done.push({ p, mode, reshaped: r.reshaped });
        } catch (e) { bad.push(`✗ ${where(p)}: ${(e && e.message) || e}`); }
      }
      read(state().picked);
      return {
        kind: bad.length ? 'warning' : 'success',
        text: `Toned ${done.length} of ${fmt.plural(photos.length, 'photo')}. Look them over before the page goes; Undo puts the old one back.`,
        details: [...done.map((d) => `✓ ${where(d.p)} — ${d.mode === 'gray' ? 'black and white' : 'CMYK'}${d.reshaped ? ' — check its crop' : ''}`), ...bad].join('\n'),
      };
    });
  }

  return { open, close, refresh, pick, pickAll, setMode, chooseFolder, exportPicked, importFinished, autoTone, colorOf, titleOf };
}

module.exports = { createToning };
