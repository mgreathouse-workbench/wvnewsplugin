// Copies of a page made without disturbing it: the picture and PDF the
// website's PageHound shows, and the safety copy sent while it is open.
//
// Nothing here may cost anyone their work. Exports and saveACopy leave the
// document as it was: same file, same unsaved changes, same undo history
// (checked in InDesign 2025, 2026-12-29: 0.1 to 0.4 s each on real pages).
// Pictures are a nicety, so a failure there is logged and returns null; a
// page's check-in never waits on one.
//
// indesign.js builds this with its own helpers and re-exports the calls.

// 110 pixels an inch: a broadsheet page comes out 1210 × 2350, enough to read
// body type on screen.
const PICTURE_PPI = 110;
const PDF_PRESET = '[Smallest File Size]';

function pageCapture({ host, tempFolder }) {
  const binary = () => require('uxp').storage.formats.binary;

  async function readAndRemove(entry) {
    try { return await entry.read({ format: binary() }); }
    finally { try { await entry.delete(); } catch { /* the next one writes over it */ } }
  }

  // Run `fn` with InDesign's alerts off (missing fonts and links would stop
  // an export on a dialog nobody asked for), then as they were.
  async function quietly(fn) {
    const id = host();
    const prefs = id.app.scriptPreferences;
    const was = prefs.userInteractionLevel;
    prefs.userInteractionLevel = id.UserInteractionLevels.NEVER_INTERACT;
    try { return await fn(id); }
    finally { prefs.userInteractionLevel = was; }
  }

  async function exportPicture(id, doc, folder) {
    const prefs = id.app.jpegExportPreferences;
    const mine = {
      jpegExportRange: id.ExportRangeOrAllPages.EXPORT_ALL,
      exportResolution: PICTURE_PPI,
      jpegQuality: id.JPEGOptionsQuality.HIGH,
      exportingSpread: false,
    };
    // InDesign remembers these for File → Export, so put the user's back.
    const was = {};
    for (const k of Object.keys(mine)) was[k] = prefs[k];
    try {
      Object.assign(prefs, mine);
      const file = await folder.createFile('wv_preview.jpg', { overwrite: true });
      await doc.exportFile(id.ExportFormat.JPG, file, false);
      return await readAndRemove(file);
    } finally {
      for (const k of Object.keys(was)) { try { prefs[k] = was[k]; } catch { /* leave it */ } }
    }
  }

  async function exportPdf(id, doc, folder) {
    const file = await folder.createFile('wv_preview.pdf', { overwrite: true });
    await doc.exportFile(id.ExportFormat.PDF_TYPE, file, false, id.app.pdfExportPresets.itemByName(PDF_PRESET));
    return await readAndRemove(file);
  }

  // One at a time: they share file names and InDesign's export settings.
  let last = Promise.resolve();
  function inTurn(fn) {
    const mine = last.then(fn);
    last = mine.catch(() => {});
    return mine;
  }

  // The picture and PDF of an open one-page document.
  // → { image, pdf } as ArrayBuffers, pdf null if only it failed; or null.
  function previewOf(doc) {
    return inTurn(() => quietly(async (id) => {
      const folder = await tempFolder();
      const image = await exportPicture(id, doc, folder);
      if (!image || !image.byteLength) return null;
      const pdf = await exportPdf(id, doc, folder).catch((e) => {
        console.warn('[wvnews-print] no PDF preview:', e.message || e);
        return null;
      });
      return { image, pdf };
    })).catch((e) => {
      console.warn('[wvnews-print] no page preview:', (e && e.message) || e);
      return null;
    });
  }

  // The same for a page whose window is closed, from the file's bytes. They
  // are opened under a name of their own, so the page's file stays free for
  // someone opening the page meanwhile.
  function previewOfBytes(bytes) {
    return inTurn(async () => {
      const folder = await tempFolder();
      const file = await folder.createFile('wv_preview.indd', { overwrite: true });
      await file.write(bytes, { format: binary() });
      return file;
    }).then(async (file) => {
      let doc = null;
      try {
        doc = await quietly((id) => id.app.open(file, false));
        return await previewOf(doc);
      } finally {
        try { if (doc) doc.close(host().SaveOptions.NO); } catch { /* already closed */ }
      }
    }).catch((e) => {
      console.warn('[wvnews-print] no page preview:', (e && e.message) || e);
      return null;
    });
  }

  // The bytes of an open document as it is this moment, saved or not.
  async function copyOf(doc) {
    const folder = await tempFolder();
    const file = await folder.createFile('wv_safety_copy.indd', { overwrite: true });
    await doc.saveACopy(file);
    return await readAndRemove(file);
  }

  // Has this open document changed since `since` (ms)? Unsaved changes, or a
  // save after it.
  async function changedSince(doc, fileName, since) {
    if (doc.modified) return true;
    try {
      const entry = await (await tempFolder()).getEntry(fileName);
      const { dateModified } = await entry.getMetadata();
      return new Date(dateModified).getTime() > since;
    } catch { return true; }
  }

  return { previewOf, previewOfBytes, copyOf, changedSince };
}

module.exports = { pageCapture };
