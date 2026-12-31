// Photos out for toning and back in (Sarah Gaynor and Michael Greathouse,
// 2026-12-30), the way Blox did it: pick photos on the open pages, export them
// to a folder, tone them by hand, save them in the finished folder, import.
// The website can also tone one by itself (/api/print/tone).
//
// How a finished file finds its box: an exported file's name ends in
// tone-<key>, and the box carries the same key. Rename the front of the file
// freely, save it as a TIFF, a PSD or a JPEG; only the key has to stay.
//
// A finished photo goes in at the size and crop the old one had, and is
// embedded, so it travels with the page to the website and the next designer
// instead of pointing at a folder on one Mac.
//
// indesign.js builds this with its own helpers and re-exports the calls.

const { isMissing } = require('./page-art.js');

const KEY = 'wvnews-tone-key';
const SOURCE = 'wvnews-tone-source';   // the picture the box held when it went out
const DONE = 'wvnews-toned';           // the finished file it holds now
const PHOTO = 'wvnews-photo';          // which story photo it was given: {story, url, file}

const OUT_FOLDER = 'To Tone';
const IN_FOLDER = 'Finished';
const FINISHED_EXT = /\.(tiff?|jpe?g|psd|png)$/i;

// The key in a file's name. The last one, in case the headline has one too.
function keyIn(name) {
  const all = [...String(name || '').matchAll(/tone-([a-z0-9]{6})(?![a-z0-9])/gi)];
  return all.length ? all[all.length - 1][1].toLowerCase() : '';
}

function newKey(taken) {
  for (;;) {
    const k = Array.from({ length: 6 }, () => '23456789abcdefghjkmnpqrstuvwxyz'[Math.floor(Math.random() * 31)]).join('');
    if (!taken.has(k)) { taken.add(k); return k; }
  }
}

const slugOf = (s) => String(s || '').normalize('NFKD').toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 40).replace(/-+$/, '');

// "A3_BW_bridge-vote_tone-k3f9a2.jpg"
function toneFileName({ folio, color, title, key, ext }) {
  return [folio, color === true ? 'COLOR' : color === false ? 'BW' : '', slugOf(title) || 'photo', `tone-${key}`].filter(Boolean).join('_') + `.${ext}`;
}

// One finished file per key: the one saved last.
function newestByKey(files) {
  const byKey = new Map();
  for (const f of files) {
    const key = keyIn(f.name);
    if (!key || !FINISHED_EXT.test(f.name) || f.name.startsWith('.') || f.size === 0) continue;
    const was = byKey.get(key);
    if (!was || (f.modified || 0) > (was.modified || 0)) byKey.set(key, { ...f, key });
  }
  return [...byKey.values()];
}

function photoToning({ host, classOf, folioOfPage, fetchBinary, writeTemp }) {
  const uxp = () => require('uxp').storage;
  const read = (it, key) => { try { return String(it.extractLabel(key) || ''); } catch { return ''; } };
  const docsOpen = () => { const o = []; const d = host().app.documents; for (let i = 0; i < d.length; i++) o.push(d.item(i)); return o; };
  const linkOf = (g) => { try { const l = g.itemLink; return l && l.isValid !== false ? l : null; } catch { return null; } };

  // An embedded picture still has a link, with the name of the file it was.
  const nameIn = (frame) => {
    const link = frame.graphics.length ? linkOf(frame.graphics.item(0)) : null;
    return link ? String(link.name || '') : '';
  };
  // Only what `allGraphics` gives says its colour space; `graphics` doesn't.
  const spaceIn = (frame) => {
    try { return String((frame.allGraphics[0] || {}).space || ''); } catch { return ''; }
  };

  // Where the picture sits in its box, in parts of the box, so it reads the
  // same in any ruler units and after the box is moved. Null when unreadable.
  function cropIn(frame) {
    try {
      const [t, l, b, r] = Array.from(frame.geometricBounds);
      const [gt, gl, gb, gr] = Array.from(frame.graphics.item(0).geometricBounds);
      const crop = [(gt - t) / (b - t), (gl - l) / (r - l), (gb - gt) / (b - t), (gr - gl) / (r - l)];
      return crop.every(Number.isFinite) ? crop.map((n) => Math.round(n * 1000) / 1000) : null;
    } catch { return null; }
  }
  // Whether the picture was moved, zoomed or its box reshaped since the panel
  // placed it. Null when the box does not say how it was placed.
  function croppedSince(frame, asked) {
    const now = asked && asked.crop ? cropIn(frame) : null;
    return now ? now.some((n, i) => Math.abs(n - asked.crop[i]) > 0.01) : null;
  }

  function photoAsked(frame) {
    try { return JSON.parse(read(frame, PHOTO) || 'null'); } catch { return null; }
  }

  // Say which story photo a box was just given. What it held before is gone,
  // and so is any toning of it. Called once the photo is fitted: how it sits
  // then is what tells a crop made on the page later.
  function stampPhoto(frame, story, photo) {
    try {
      frame.insertLabel(PHOTO, JSON.stringify({ story: String((story && story.id) || ''), url: String((photo && photo.url) || '').split(/[?#]/)[0], file: nameIn(frame), crop: cropIn(frame) }));
      for (const k of [KEY, SOURCE, DONE]) frame.insertLabel(k, '');
    } catch { /* takes no label */ }
  }

  // Every photo on the open pages. Ads are left out: they come in finished.
  // Reads only, and all at once: nothing awaits.
  function listPhotos() {
    const out = [];
    for (const doc of docsOpen()) {
      for (let p = 0; p < doc.pages.length; p++) {
        const page = doc.pages.item(p);
        const graphics = page.allGraphics || [];
        for (let i = 0; i < graphics.length; i++) {
          const g = graphics[i];
          if (classOf(g) !== 'Image') continue;
          const frame = g.parent;
          let label = '';
          try { label = String(frame.label || ''); } catch { /* none */ }
          if (/^(order|filler)[-:]/i.test(label)) continue;
          const link = linkOf(g);
          const linkName = link ? String(link.name || '') : '';
          const source = read(frame, SOURCE);
          // What the labels say holds only while the box has that picture. One
          // placed over it by hand is not the story's photo, and is not toned.
          const done = !linkName || linkName === source ? read(frame, DONE) : '';
          let asked = photoAsked(frame);
          if (asked && linkName && linkName !== asked.file && !done) asked = null;
          const story = (asked && asked.story) || read(frame, 'wvnews-asset-id');
          out.push({
            id: `${doc.name}#${frame.id}`, docName: doc.name, frameId: frame.id, folio: folioOfPage(doc, page) || '',
            label, storyId: story, url: (asked && asked.url) || '',
            missing: !!link && isMissing(link), cropped: croppedSince(frame, asked),
            linkName, path: link ? String(link.filePath || '') : '',
            key: read(frame, KEY), source, done,
            space: spaceIn(frame), isStory: !!story || /^(photo|mug)/i.test(label),
          });
        }
      }
    }
    return out;
  }

  const frameOf = (photo) => {
    const doc = docsOpen().find((d) => d.name === photo.docName);
    const f = doc ? doc.pageItems.itemByID(photo.frameId) : null;
    if (!f || !f.isValid) throw new Error(`${photo.folio || photo.docName}: that photo box is gone.`);
    return f;
  };

  // One undo step, with InDesign's alerts off.
  function step(name, fn) {
    const id = host();
    let result; let error;
    const prefs = id.app.scriptPreferences;
    const was = prefs.userInteractionLevel;
    prefs.userInteractionLevel = id.UserInteractionLevels.NEVER_INTERACT;
    try {
      id.app.doScript(() => { try { result = fn(id); } catch (e) { error = e; } },
        id.ScriptLanguage.UXPSCRIPT, undefined, id.UndoModes.ENTIRE_SCRIPT, `WVNews Print: ${name}`);
    } finally { prefs.userInteractionLevel = was; }
    if (error) throw error;
    return result;
  }

  // Put a picture in a photo's box, at the size and crop the old one had. A
  // picture of another shape fills the box instead. → whether it had the shape
  function putIn(id, frame, path) {
    const old = frame.graphics.length ? Array.from(frame.graphics.item(0).geometricBounds) : null;
    frame.place(path);
    const now = frame.graphics.length ? frame.graphics.item(0) : null;
    if (!now) throw new Error('InDesign could not open the finished file.');
    const shape = ([t, l, b, r]) => (r - l) / (b - t);
    const same = !!old && Math.abs(shape(Array.from(now.geometricBounds)) / shape(old) - 1) < 0.01;
    if (same) now.geometricBounds = old;
    else { try { frame.fit(id.FitOptions.FILL_PROPORTIONALLY); } catch { /* as placed */ } }
    const link = linkOf(now);
    if (link) link.unlink();   // embeds it
    return same;
  }

  // Whether the file has the shape of the picture in the box, tried in a copy
  // of the box.
  function fits(frame, path) {
    const shape = ([t, l, b, r]) => (r - l) / (b - t);
    const probe = frame.duplicate();
    try {
      const old = shape(Array.from(probe.graphics.item(0).geometricBounds));
      probe.place(path);
      return Math.abs(shape(Array.from(probe.graphics.item(0).geometricBounds)) / old - 1) < 0.01;
    } finally { probe.remove(); }
  }

  // A story's photo again: its file put back, or the story's new one.
  // `sameShape`: only if it has the shape of the one there. → whether it went in
  function replacePhoto(id, photo, path, story, want, { sameShape = false } = {}) {
    const frame = frameOf(photo);
    if (sameShape && !fits(frame, path)) return false;
    const was = photoAsked(frame);
    const same = putIn(id, frame, path);
    stampPhoto(frame, story, want);
    // A crop made on the page is still one, so the next new photo asks.
    if (same && photo.cropped !== false) {
      const now = photoAsked(frame);
      if (now) frame.insertLabel(PHOTO, JSON.stringify({ ...now, crop: (was && was.crop) || null }));
    }
    return true;
  }

  function swap(id, frame, photo, path, done) {
    const same = putIn(id, frame, path);
    frame.insertLabel(DONE, done);
    frame.insertLabel(SOURCE, nameIn(frame));
    if (!photo.url) frame.insertLabel(PHOTO, '');   // it was toned from another picture
    return { reshaped: !same, space: spaceIn(frame) };
  }

  // jobs: [{ photo, path, done }]. One that fails leaves the others.
  function placeToned(jobs) {
    return step('import toned photos', (id) => jobs.map(({ photo, path, done }) => {
      try { return { photo, ...swap(id, frameOf(photo), photo, path, done) }; }
      catch (e) { return { photo, error: (e && e.message) || String(e) }; }
    }));
  }

  // ── The folders ───────────────────────────────────────────────────

  async function chooseToningFolder() {
    const lfs = uxp().localFileSystem;
    const folder = await lfs.getFolder();
    if (!folder) return null;
    return { token: await lfs.createPersistentToken(folder), name: folder.nativePath || folder.name };
  }

  async function subfolder(token, name) {
    let root;
    try { root = await uxp().localFileSystem.getEntryForPersistentToken(token); }
    catch { throw new Error('The toning folder is gone or was renamed. Choose it again.'); }
    try { return await root.getEntry(name); } catch { /* not there yet */ }
    return await root.createFolder(name);
  }

  async function originalOf(photo, urlFor) {
    if (photo.path && !photo.done) {
      try {
        const entry = await uxp().localFileSystem.getEntryWithUrl(`file://${encodeURI(photo.path).replace(/[?#]/g, encodeURIComponent)}`);
        if (entry) return await entry.read({ format: uxp().formats.binary });
      } catch { /* it was placed on another Mac, or cleared away */ }
    }
    const url = urlFor(photo);
    if (!url) throw new Error('its original is not on this Mac or on the budget. Place the photo again, then export it');
    return await fetchBinary(url);
  }

  // Copies the originals to "To Tone" and marks their boxes.
  // urlFor(photo) → where to download it when it is not on this Mac.
  async function exportForToning(photos, { token, urlFor, titleOf, colorOf }) {
    const folder = await subfolder(token, OUT_FOLDER);
    await subfolder(token, IN_FOLDER);
    // A box copied and pasted has its twin's key. That is right while both hold
    // the same picture, and wrong once they don't.
    const all = listPhotos();
    const taken = new Set(all.map((p) => p.key).filter(Boolean));
    const sent = []; const failed = [];
    const used = new Map();
    for (const photo of photos) {
      try {
        const twin = photo.key && used.has(photo.key) && used.get(photo.key) !== photo.linkName;
        const key = photo.key && !twin ? photo.key : newKey(taken);
        used.set(key, photo.linkName);
        const bytes = await originalOf(photo, urlFor);
        const ext = (/\.([a-z0-9]{2,5})$/i.exec(photo.linkName || photo.url || '') || [])[1] || 'jpg';
        const name = toneFileName({ folio: photo.folio, color: colorOf(photo), title: titleOf(photo), key, ext: ext.toLowerCase() });
        const file = await folder.createFile(name, { overwrite: true });
        await file.write(bytes, { format: uxp().formats.binary });
        sent.push({ photo, key, name });
      } catch (e) { failed.push({ photo, error: (e && e.message) || String(e) }); }
    }
    if (sent.length) {
      step('mark photos out for toning', () => {
        for (const s of sent) {
          const f = frameOf(s.photo);
          f.insertLabel(KEY, s.key);
          f.insertLabel(SOURCE, s.photo.linkName);
        }
      });
    }
    return { sent, failed, folder: folder.nativePath || OUT_FOLDER };
  }

  // Puts what is in "Finished" on the open pages.
  async function importToned(token) {
    const folder = await subfolder(token, IN_FOLDER);
    const files = [];
    for (const e of await folder.getEntries()) {
      if (!e.isFile || !keyIn(e.name)) continue;
      const meta = await e.getMetadata().catch(() => null);
      files.push({ name: e.name, path: e.nativePath, size: meta ? meta.size : null, modified: meta && meta.dateModified ? new Date(meta.dateModified).getTime() : 0 });
    }
    const jobs = []; const already = []; const notOpen = []; const changed = [];
    const photos = listPhotos();
    for (const f of newestByKey(files)) {
      const done = `${f.name}|${f.modified}`;
      const boxes = photos.filter((p) => p.key === f.key);
      if (!boxes.length) { notOpen.push(f.name); continue; }
      for (const photo of boxes) {
        if (photo.done === done) already.push(f.name);
        // Someone put another picture in the box since: the toned one is of the old picture.
        else if (photo.linkName && photo.linkName !== photo.source) changed.push(photo);
        else jobs.push({ photo, path: f.path, done, name: f.name });
      }
    }
    const placed = jobs.length ? placeToned(jobs) : [];
    return { placed, already, notOpen, changed, folder: folder.nativePath || IN_FOLDER };
  }

  // The website's toned copy of a photo, straight into its box.
  async function placeTonedFrom(photo, buffer, mode) {
    const path = await writeTemp(`toned-${photo.frameId}-${mode}.jpg`, buffer);
    return placeToned([{ photo, path, done: `auto-${mode}` }])[0];
  }

  return { step, replacePhoto, stampPhoto, listPhotos, placeToned, chooseToningFolder, exportForToning, importToned, placeTonedFrom };
}

module.exports = { photoToning, keyIn, toneFileName, newestByKey, OUT_FOLDER, IN_FOLDER };
