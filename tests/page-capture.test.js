// Previews and safety copies (page-capture.js, features/pages.js, api.js):
// what is sent and when, and that neither can cost a check-in anything.

const test = require('node:test');
const assert = require('node:assert/strict');
const Module = require('node:module');

const realLoad = Module._load;
Module._load = function load(request, ...rest) {
  if (request === 'uxp') return { storage: { formats: { binary: 'binary' } } };
  if (/\/auth\.js$/.test(request)) return { getAccessToken: async () => 'tok' };
  return realLoad.call(this, request, ...rest);
};
const { pageCapture } = require('../plugin/wvnews-print/page-capture.js');
const { sendSafetyCopy, sendPreview } = require('../plugin/wvnews-print/api.js');
test.after(() => { Module._load = realLoad; });

// ── In InDesign ────────────────────────────────────────────────────────

function fakeInDesign({ failOn = '' } = {}) {
  const log = [];
  const file = (name) => ({
    name,
    async write() { log.push(`write ${name}`); },
    async read() { return { byteLength: 10, name }; },
    async delete() { log.push(`delete ${name}`); },
    async getMetadata() { return { dateModified: new Date(5000) }; },
  });
  const jpegExportPreferences = { jpegExportRange: 'theirs', exportResolution: 300, jpegQuality: 'theirs', exportingSpread: true };
  const doc = {
    modified: false,
    async exportFile(format) {
      log.push(`export ${format} at ${jpegExportPreferences.exportResolution}, alerts ${app.scriptPreferences.userInteractionLevel}`);
      if (failOn === format) throw new Error('no');
    },
    async saveACopy(f) { log.push(`copy to ${f.name}`); },
    close() { log.push('close'); },
  };
  const app = {
    jpegExportPreferences, scriptPreferences: { userInteractionLevel: 'on' },
    pdfExportPresets: { itemByName: (n) => n },
    open(f, showing) { log.push(`open ${f.name} ${showing}`); return doc; },
  };
  const id = {
    app, ExportFormat: { JPG: 'jpg', PDF_TYPE: 'pdf' }, UserInteractionLevels: { NEVER_INTERACT: 'off' },
    ExportRangeOrAllPages: { EXPORT_ALL: 'all' }, JPEGOptionsQuality: { HIGH: 'high' }, SaveOptions: { NO: 'no' },
  };
  const folder = { createFile: async (n) => file(n), getEntry: async (n) => file(n) };
  return { log, doc, app, capture: pageCapture({ host: () => id, tempFolder: async () => folder }) };
}

test('a preview puts InDesign\'s own export settings and alerts back', async () => {
  const { app, doc, log, capture } = fakeInDesign();
  const p = await capture.previewOf(doc);
  assert.equal(p.image.name, 'wv_preview.jpg');
  assert.equal(p.pdf.name, 'wv_preview.pdf');
  assert.equal(log[0], 'export jpg at 110, alerts off');
  assert.deepEqual(app.jpegExportPreferences, { jpegExportRange: 'theirs', exportResolution: 300, jpegQuality: 'theirs', exportingSpread: true });
  assert.equal(app.scriptPreferences.userInteractionLevel, 'on');
});

test('a failed export is no preview, never an error, and still puts the settings back', async () => {
  const jpg = fakeInDesign({ failOn: 'jpg' });
  assert.equal(await jpg.capture.previewOf(jpg.doc), null);
  assert.equal(jpg.app.jpegExportPreferences.exportResolution, 300);
  assert.equal(jpg.app.scriptPreferences.userInteractionLevel, 'on');
  const pdf = fakeInDesign({ failOn: 'pdf' });
  const p = await pdf.capture.previewOf(pdf.doc);
  assert.equal(p.pdf, null);
  assert.ok(p.image);
});

test('a closed page is pictured from its bytes, unseen, and closed again', async () => {
  const { log, capture } = fakeInDesign();
  assert.ok((await capture.previewOfBytes({})).image);
  assert.ok(log.includes('open wv_preview.indd false'));
  assert.equal(log.at(-1), 'close');
});

test('a page has changed when it has unsaved work, or was saved since', async () => {
  const { doc, capture } = fakeInDesign();
  assert.equal(await capture.changedSince(doc, 'x', 6000), false);
  assert.equal(await capture.changedSince(doc, 'x', 4000), true);
  assert.equal(await capture.changedSince({ modified: true }, 'x', 6000), true);
});

// ── To the website ─────────────────────────────────────────────────────

const MB = 1024 * 1024;
const PAGE = '/api/print/editions/ED/pages/A3';
function fakeFetch(t, replies) {
  const calls = [];
  const real = globalThis.fetch;
  globalThis.fetch = async (url, init = {}) => {
    const path = String(url).replace(/^https?:\/\/(localhost:\d+|[a-z.]*wvnews\.com)/, '');
    calls.push({ key: `${init.method} ${path}`, body: init.body });
    const [status, body] = replies[path] || [200, {}];
    return new Response(JSON.stringify(body), { status });
  };
  t.after(() => { globalThis.fetch = real; });
  return calls;
}

test('a safety copy never touches check-in, whatever its size or the website\'s age', async (t) => {
  const signed = 'https://storage.googleapis.com/b/pages/ED/A3/checkin-0.indd?s=1';
  const calls = fakeFetch(t, { [`${PAGE}/upload-url`]: [200, { uploadUrl: signed, storagePath: 'p' }] });
  await sendSafetyCopy({ editionId: 'ED', folio: 'A3', bytes: new ArrayBuffer(MB), folios: ['A3'] });
  await sendSafetyCopy({ editionId: 'ED', folio: 'A3', bytes: new ArrayBuffer(6 * MB), folios: ['A3', 'A4'] });
  assert.deepEqual(calls.map((c) => c.key), [`POST ${PAGE}/safety-copy`, `POST ${PAGE}/upload-url`, `PUT ${signed}`, `POST ${PAGE}/safety-copy`]);
  assert.equal(calls[0].body.get('folios'), null);
  assert.deepEqual(JSON.parse(calls[3].body), { storagePath: 'p', folios: 'A3,A4' });

  const old = fakeFetch(t, { [`${PAGE}/upload-url`]: [404, {}], [`${PAGE}/safety-copy`]: [404, {}] });
  await assert.rejects(sendSafetyCopy({ editionId: 'ED', folio: 'A3', bytes: new ArrayBuffer(6 * MB) }), { statusCode: 404 });
  await assert.rejects(sendSafetyCopy({ editionId: 'ED', folio: 'A3', bytes: new ArrayBuffer(MB) }), { statusCode: 404 });
  assert.ok(!old.some((c) => c.key.endsWith('/checkin')));
});

test('a PDF too big to go with the picture stays behind', async (t) => {
  const calls = fakeFetch(t, {});
  const send = (image, pdf) => sendPreview({ editionId: 'ED', folio: 'A3', version: 4, image: new ArrayBuffer(image), pdf: pdf && new ArrayBuffer(pdf) });
  await send(MB, MB);
  await send(MB, 4 * MB);
  await send(5 * MB);
  assert.deepEqual(calls.map((c) => [c.key, c.body.get('version'), !!c.body.get('pdf')]),
    [[`POST ${PAGE}/preview`, '4', true], [`POST ${PAGE}/preview`, '4', false]]);
});
