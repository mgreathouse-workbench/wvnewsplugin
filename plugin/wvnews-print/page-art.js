// The artwork on a page: kept inside the page file, and up to date.
//
// Embedded (Michael Greathouse, 2026-12-31): the plugin placed ads, photos and
// banners from its own temp folder and left them linked there, so on every
// other Mac the page opened with red question marks and would have printed its
// low-resolution previews. Everything the plugin places is now embedded.
//
// Up to date: opening a page from the panel brings in what changed since.
//   - An ad: the artwork approved for this run, at the size sold. Never a
//     proof still waiting for approval; the website sends only approved ones.
//   - A story photo: only while nobody has cropped or toned it on the page.
//   - A page approved or sent to press in PageHound: nothing is changed. What
//     is waiting is listed, and Refresh Artwork brings it in.
// A house ad's file cannot be replaced on the website, so there is never a
// newer one; one whose file is missing is put back.
//
// Everything is downloaded first. InDesign is then changed in one step that
// awaits nothing (see placeMarketplaceBlock in indesign.js for why).

const { photosFor } = require('./story-boxes.js');

const PLUGIN_FOLDER = /com\.wvnews\.print[/:].*PluginData[/:]/;
const HEADER_LABEL = /^wvnhdr-(?:start|col):(.+)$/;

const plain = (u) => String(u || '').split(/[?#]/)[0];
const errorOf = (e) => (e && e.message) || String(e);

function linkOf(graphic) {
  try { const l = graphic.itemLink; return l && l.isValid !== false ? l : null; } catch { return null; }
}
function graphicIn(frame) {
  try { return frame.graphics && frame.graphics.length ? frame.graphics.item(0) : null; } catch { return null; }
}
function isMissing(link) {
  try { return /MISSING/.test(String(link.status)); } catch { return false; }
}
function isLinked(link) {
  try { return !/EMBEDDED|MISSING|INACCESSIBLE/.test(String(link.status)); } catch { return false; }
}

// Put a file in a frame and keep it inside the document.
function placeArt(frame, path) {
  const out = frame.place(path);
  const link = linkOf(graphicIn(frame));
  if (link) {
    try { link.unlink(); }   // embeds it
    catch (e) { console.warn('[wvnews-print] artwork placed but not embedded:', errorOf(e)); }
  }
  return out;
}

// Embed what an earlier version of the plugin left linked to its temp folder,
// while this Mac still has the files. → how many
function embedLocal(doc) {
  const links = [];
  try { for (let i = 0; i < doc.links.length; i++) links.push(doc.links.item(i)); } catch { return 0; }
  let n = 0;
  for (const link of links) {
    try {
      if (!isLinked(link) || !PLUGIN_FOLDER.test(String(link.filePath || ''))) continue;
      link.unlink();
      n++;
    } catch (e) { console.warn('[wvnews-print] could not embed a picture:', errorOf(e)); }
  }
  return n;
}

// What a photo box needs, given its story as the budget has it now.
//   photo  from listPhotos (photo-toning.js)
//   → null, or { want, missing, crop: keep the crop, sure } or { flag: why }
// `sure` is false when the page does not say which photo the box was given,
// so the file only goes back if it has the shape of the one that is missing.
function photoNeeds(photo, story) {
  const { photo: lead, mugs } = photosFor(story);
  const all = [lead, ...mugs, story && story.photo2, story && story.photo3].filter((p) => p && p.url);
  const same = photo.url ? all.find((p) => plain(p.url) === photo.url) : null;
  if (same) return photo.missing ? { want: same, missing: true, sure: true } : null;
  const mug = /^mug/i.test(photo.label) || /-mug\d+\./i.test(photo.linkName);
  if (mug) return photo.missing ? { flag: 'its file is missing. Place it again from the Budget tab' } : null;
  if (!lead || !lead.url) {
    return photo.missing ? { flag: 'its file is missing and the story has no photo now' } : null;
  }
  if (!photo.url) return photo.missing ? { want: lead, missing: true, sure: false } : null;
  if (photo.done) return { flag: 'the story has a new photo, and this one was toned' };
  if (photo.cropped !== false) return { flag: 'the story has a new photo, and this one was cropped on the page' };
  return { want: lead, missing: photo.missing, sure: true };
}

// The story a photo's temp file was named for, for a box that does not say.
function storyIdIn(linkName) {
  const m = /^(?:story-)?(.+?)-(?:photo\d?|mug\d+)\.\w+$/.exec(String(linkName || ''));
  return m ? m[1] : '';
}

function pageArt({ host, toning, itemsOnPage, parseAdFrameLabel, fetchAssetContent, fetchBinary, writeTemp, artVersionOn, stampArtVersion }) {
  const extOf = (url, other) => (plain(url).split('.').pop() || other).slice(0, 4);

  // pages    [page context], from contextFor
  // holds    folios whose pages must not be changed
  // stories  async () → { [id]: story }     asked for only when needed
  // headers  async () → { [slug]: url }     the same
  // → { checked, replaced, unchanged, failed, photos, headers, embedded,
  //     details, waiting, swapped }
  // `waiting` is what a person has to decide or do; `swapped` the orders whose
  // artwork changed, to record on the System.
  async function updateArt(doc, pages, { editionId, holds = [], stories = null, headers = null }) {
    const r = { checked: 0, replaced: 0, unchanged: 0, failed: 0, photos: 0, headers: 0, embedded: 0, details: [], waiting: [], swapped: [] };
    const jobs = [];
    const say = (line) => { r.details.push(line); };
    const wait = (line) => { r.waiting.push(line); };

    // ── Read the pages, all at once ──
    const wells = [];
    const banners = [];
    const lost = [];
    const photos = [];
    const listed = stories ? toning.listPhotos().filter((p) => p.docName === doc.name) : [];
    for (const pc of pages) {
      const at = pages.length > 1 ? `${pc.folio}: ` : '';
      const mine = listed.filter((p) => p.folio === pc.folio);
      const captions = {};
      const ads = [];
      for (const it of itemsOnPage(pc)) {
        try {
          const label = String(it.label || '');
          const ad = parseAdFrameLabel(label);
          // Keyed by the well's label exactly as written, as frameLabel is.
          if (ad && ad.holding) { captions[label.slice(0, -'-holding'.length)] = it; continue; }
          const graphic = graphicIn(it);
          const link = linkOf(graphic);
          const missing = !!link && isMissing(link);
          if (ad) {
            let has = !!graphic;
            try { has = has || it.graphics.length > 0; } catch { /* takes none */ }
            ads.push({ pc, at, frame: it, kind: ad.kind, assetId: ad.id, pieceKey: ad.pieceKey, frameLabel: label, has, missing, stamped: artVersionOn(it) });
            continue;
          }
          if (!missing) continue;
          const slug = (HEADER_LABEL.exec(label) || [])[1];
          if (slug) banners.push({ pc, at, frame: it, slug });
          else if (PLUGIN_FOLDER.test(String(link.filePath || ''))) lost.push({ pc, at, frameId: it.id, name: String(link.name || '') });
        } catch (e) { /* skip an item we cannot read */ }
      }
      for (const w of ads) wells.push({ ...w, caption: captions[w.frameLabel] || null });
      for (const p of mine) {
        const storyId = p.storyId || (p.missing ? storyIdIn(p.linkName) : '');
        if (storyId && (p.url || p.missing)) photos.push({ ...p, storyId, pc, at });
      }
    }
    r.checked = wells.length;

    // ── Find out what is newer, and download it ──
    const held = (pc) => holds.includes(pc.folio);
    const get = async (job, url, name) => { job.path = await writeTemp(name, await fetchBinary(url)); jobs.push(job); };

    for (const w of wells) {
      const name = `${w.at}${w.frameLabel}`;
      try {
        const content = await fetchAssetContent(editionId, w.kind, w.assetId, w.pieceKey);
        if (!content || !content.fileUrl) {
          r.unchanged++;
          say(`${name}: still no approved artwork`);
          if (w.missing) wait(`${name}: its file is missing and nothing is approved to put back`);
          continue;
        }
        const now = content.artVersion != null && content.artVersion !== '' ? String(content.artVersion) : '';
        const was = w.has ? (w.stamped || (content.placedVersion != null ? String(content.placedVersion) : '')) : '';
        // Already holding artwork? It stays, unless newer artwork is approved
        // for this run or its file is missing. Placing current art again would
        // be slow and would reset any crop the designer applied.
        if (w.has && !w.missing && (!now || !was || was === now)) {
          r.unchanged++;
          say(`${name}: artwork already placed${now && was === now ? ` (v${now}, current)` : ''}`);
          continue;
        }
        const what = was && now && was !== now ? `newer artwork placed (v${was} → v${now})`
          : w.missing ? 'missing artwork put back' : 'artwork placed';
        if (held(w.pc)) {
          r.unchanged++;
          wait(`${name}: ${was && now && was !== now ? `v${now} is approved, v${was} is on the page` : w.missing ? 'its file is missing' : 'artwork is approved now'}`);
          continue;
        }
        // The version in the name: a second swap into the same frame must not
        // reuse the first one's file.
        await get({ ...w, type: 'ad', name, now, tell: w.kind === 'order' && !(w.missing && now && was === now),
          said: `${what}${content.advertiser ? ` — ${content.advertiser}` : ''}` },
        content.fileUrl, `${w.frameLabel}-refresh${now ? `-v${now}` : ''}.${extOf(content.fileUrl, 'pdf')}`);
      } catch (e) {
        r.failed++;
        say(`${name}: FAILED — ${errorOf(e)}`);
        console.warn('[wvnews-print] refresh failed for', w.frameLabel, errorOf(e));
      }
    }

    if (photos.length) {
      let byId = null;
      try { byId = await stories(); }
      catch (e) { wait(`The photos could not be checked: ${errorOf(e)}`); }
      for (const p of byId ? photos : []) {
        const story = byId[p.storyId];
        const name = `${p.at}photo for “${(story && story.headline) || p.linkName || p.label}”`;
        if (!story) { if (p.missing) wait(`${name}: its file is missing and its story is not on this budget`); continue; }
        const needs = photoNeeds(p, story);
        if (!needs) continue;
        if (needs.flag) { wait(`${name}: ${needs.flag}`); continue; }
        if (held(p.pc)) { wait(`${name}: ${needs.missing ? 'its file is missing' : 'the story has a new photo'}`); continue; }
        try {
          await get({ type: 'photo', name, photo: p, story, ...needs }, needs.want.url, `${p.storyId}-photo-${p.frameId}.${extOf(needs.want.url, 'jpg')}`);
        } catch (e) { r.failed++; say(`${name}: FAILED — ${errorOf(e)}`); }
      }
    }

    if (banners.length && headers) {
      let urls = {};
      try { urls = await headers(); } catch { /* each is named below */ }
      const paths = {};
      for (const b of banners) {
        const name = `${b.at}${b.slug} banner`;
        if (held(b.pc) || !urls[b.slug]) { wait(`${name}: its file is missing`); continue; }
        try {
          if (!paths[b.slug]) paths[b.slug] = await writeTemp(`hdrcol-${b.slug}.pdf`, await fetchBinary(urls[b.slug]));
          jobs.push({ ...b, type: 'banner', name, path: paths[b.slug] });
        } catch (e) { r.failed++; say(`${name}: FAILED — ${errorOf(e)}`); }
      }
    }
    const handled = new Set(photos.map((p) => p.frameId));
    for (const l of lost) {
      if (!handled.has(l.frameId)) wait(`${l.at}${l.name}: its file is missing. Place it again`);
    }

    // ── Change the pages, in one step ──
    const free = pages.length > 0 && pages.every((pc) => !held(pc));
    if (jobs.length || free) {
      toning.step('bring in the latest artwork', (id) => {
        for (const job of jobs) {
          try { apply(id, job); } catch (e) {
            r.failed++;
            say(`${job.name}: FAILED — ${errorOf(e)}`);
            console.warn('[wvnews-print] refresh failed for', job.name, errorOf(e));
          }
        }
        if (free) r.embedded = embedLocal(doc);
      });
    }
    return r;

    function apply(id, job) {
      if (job.type === 'photo') {
        const done = toning.replacePhoto(id, job.photo, job.path, job.story, job.want, { sameShape: !job.sure });
        if (!done) { wait(`${job.name}: its file is missing, and the story's photo now is a different one. Place it from the Budget tab`); return; }
        r.photos++;
        say(`${job.name}: ${job.missing ? 'missing file put back' : 'new photo placed'}`);
        return;
      }
      const { frame } = job;
      if (job.type === 'banner') {
        placeArt(frame, job.path);
        try { frame.fit(id.FitOptions.FILL_PROPORTIONALLY); } catch { /* as placed */ }
        r.headers++;
        say(`${job.name}: missing file put back`);
        return;
      }
      try { frame.frameFittingOptions.fittingOnEmptyFrame = id.EmptyFrameFittingOptions.CONTENT_TO_FRAME; } catch { /* fitted below */ }
      placeArt(frame, job.path);
      stampArtVersion(frame, job.now);
      try { frame.fit(id.FitOptions.CONTENT_TO_FRAME); }
      catch (e) { console.warn('[wvnews-print] refresh: fit failed for', job.frameLabel, errorOf(e)); }
      // The grey holding fill and its caption are now wrong.
      try { frame.fillColor = doc.swatches.item('None'); } catch { /* no fill */ }
      try { frame.strokeWeight = 0; } catch { /* no stroke */ }
      if (job.caption) { try { job.caption.remove(); } catch { /* gone */ } }
      r.replaced++;
      if (job.tell) r.swapped.push({ assetId: job.assetId, pieceKey: job.pieceKey || null, frameLabel: job.frameLabel, folio: job.pc.folio });
      say(`${job.name}: ${job.said}`);
    }
  }

  return { updateArt };
}

module.exports = { pageArt, placeArt, embedLocal, photoNeeds, storyIdIn, isMissing };
