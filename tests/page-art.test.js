// Artwork embedded and kept up to date (page-art.js), on a fake InDesign.

const test = require('node:test');
const assert = require('node:assert/strict');
const { pageArt, placeArt, embedLocal, photoNeeds, storyIdIn } = require('../plugin/wvnews-print/page-art.js');
const { photoToning } = require('../plugin/wvnews-print/photo-toning.js');
const { parseAdFrameLabel } = require('../plugin/wvnews-print/ad-piece.js');

const TEMP = '/var/folders/bp/x/T/Adobe/UXP/PluginsStorage/IDSN/20/External/com.wvnews.print/PluginData';
const VERSION = 'wvnews-art-version';

// A page of frames. frame(label, { file, status, tags }) puts one on it.
function world({ content = {}, stories = {}, headers = {}, square = [] } = {}) {
  const frames = []; const log = { fetched: [], asked: [], stories: 0, inStep: 0, outside: 0 };
  let n = 0;
  const picture = (f, path, status) => {
    const link = {
      isValid: true, name: path.split('/').pop(), filePath: path, status,
      unlink() { if (link.status !== 'NORMAL') throw new Error('cannot embed'); link.status = 'LINK_EMBEDDED'; },
    };
    return { parent: f, itemLink: link, geometricBounds: [0, 0, 100, square.some((s) => path.includes(s)) ? 100 : 150], toString: () => '[object Image]' };
  };
  const make = (label) => {
    const kept = {};
    const f = {
      id: ++n, isValid: true, label, kept, geometricBounds: [0, 0, 100, 150], frameFittingOptions: {},
      insertLabel(k, v) { kept[k] = v; }, extractLabel: (k) => kept[k] || '',
      place(path) { if (!log.inStep) log.outside++; f.pic = picture(f, path, 'NORMAL'); },
      fit() { f.pic.geometricBounds = [0, 0, 100, 150]; },
      remove() { f.gone = true; },
      duplicate() { const d = make(label); d.pic = picture(d, f.pic.itemLink.filePath, 'NORMAL'); d.pic.geometricBounds = f.pic.geometricBounds; return d; },
      get graphics() { return { length: f.pic ? 1 : 0, item: () => f.pic }; },
      get allGraphics() { return f.pic ? [f.pic] : []; },
    };
    return f;
  };
  const frame = (label, { file, status = 'LINK_EMBEDDED', tags = {} } = {}) => {
    const f = make(label);
    if (file) f.pic = picture(f, `${TEMP}/${file}`, status);
    Object.assign(f.kept, tags);
    frames.push(f);
    return f;
  };
  const page = { get allGraphics() { return frames.filter((f) => f.pic).map((f) => f.pic); } };
  const doc = {
    name: 'A3.indd', pages: { length: 1, item: () => page }, swatches: { item: () => 'None' },
    pageItems: { itemByID: (x) => frames.find((f) => f.id === x) },
    get links() { const l = frames.filter((f) => f.pic).map((f) => f.pic.itemLink); return { length: l.length, item: (i) => l[i] }; },
  };
  const app = { documents: { length: 1, item: () => doc }, scriptPreferences: {}, doScript(fn) { log.inStep++; fn(); log.inStep--; } };
  const host = () => ({ app, ScriptLanguage: {}, UndoModes: {}, UserInteractionLevels: {}, FitOptions: {}, EmptyFrameFittingOptions: {} });
  const fetchBinary = async (u) => { log.fetched.push(u); if (/broken/.test(u)) throw new Error('HTTP 500'); return u; };
  const writeTemp = async (name) => `${TEMP}/${name}`;
  const toning = photoToning({ host, classOf: () => 'Image', folioOfPage: () => 'A3', fetchBinary, writeTemp });
  const { updateArt } = pageArt({
    host, toning, itemsOnPage: () => frames, parseAdFrameLabel, fetchBinary, writeTemp,
    fetchAssetContent: async (ed, kind, id) => { log.asked.push(id); return content[id] || null; },
    artVersionOn: (f) => f.extractLabel(VERSION), stampArtVersion: (f, v) => f.insertLabel(VERSION, String(v)),
  });
  const run = (over = {}) => updateArt(doc, [{ folio: 'A3', fileName: 'A3.indd' }], {
    editionId: 'E', stories: async () => { log.stories++; return stories; }, headers: async () => headers, ...over,
  });
  // A story photo as the panel places it.
  const photo = (label, story, url, status) => {
    const f = frame(label, { file: `${story}-photo.jpg`, status });
    toning.stampPhoto(f, { id: story }, { url });
    return f;
  };
  return { run, frame, photo, doc, log, toning };
}
const art = (v, over) => ({ fileUrl: `https://x.test/ad-v${v}.pdf?sig=1`, artVersion: String(v), advertiser: 'Acme', ...over });

test('what the plugin places is embedded', () => {
  const w = world();
  const f = w.frame('order-1');
  placeArt(f, `${TEMP}/order-1.pdf`);
  assert.equal(f.pic.itemLink.status, 'LINK_EMBEDDED');
  const text = { place() { return 'x'; } };
  assert.equal(placeArt(text, 'a.pdf'), 'x', 'a frame that gives no graphic is not an error');
});

test('check-in embeds what is still linked to the plugin folder, and nothing else', () => {
  const w = world();
  const ours = w.frame('order-1', { file: 'order-1.pdf', status: 'NORMAL' });
  const gone = w.frame('order-2', { file: 'order-2.pdf', status: 'LINK_MISSING' });
  const theirs = w.frame('', { file: 'logo.pdf', status: 'NORMAL' });
  theirs.pic.itemLink.filePath = '/Volumes/Art/logo.pdf';
  assert.equal(embedLocal(w.doc), 1);
  assert.deepEqual([ours, gone, theirs].map((f) => f.pic.itemLink.status), ['LINK_EMBEDDED', 'LINK_MISSING', 'NORMAL']);
});

test('ads: late art, newer art and a missing file go in; current art is left alone', async () => {
  const w = world({ content: { 1: art(1), 2: art(2), 3: art(1), 4: art(1), 5: { fileUrl: '' } } });
  const grey = w.frame('order-1');
  const caption = w.frame('order-1-holding');
  const older = w.frame('order-2', { file: 'order-2.pdf', tags: { [VERSION]: '1' } });
  const red = w.frame('order-3', { file: 'order-3.pdf', status: 'LINK_MISSING', tags: { [VERSION]: '1' } });
  const current = w.frame('order-4', { file: 'order-4.pdf', tags: { [VERSION]: '1' } });
  const waiting = w.frame('order-5');
  const r = await w.run();
  assert.deepEqual([r.checked, r.replaced, r.unchanged, r.failed], [5, 3, 2, 0]);
  for (const f of [grey, older, red]) assert.equal(f.pic.itemLink.status, 'LINK_EMBEDDED');
  assert.equal(caption.gone, true);
  assert.equal(older.kept[VERSION], '2');
  assert.equal(current.pic.itemLink.name, 'order-4.pdf');
  assert.equal(waiting.pic, undefined, 'a proof not approved yet is never placed');
  assert.deepEqual(r.swapped.map((s) => s.assetId), ['1', '2'], 'the same version put back is not news to the System');
  assert.equal(w.log.outside, 0, 'InDesign is changed only inside the one step');
  assert.equal(w.log.stories, 0, 'no photos to check, so the budget is not asked for');
});

test('a house ad with a missing file is put back and never reported', async () => {
  const w = world({ content: { abc: { fileUrl: 'https://x.test/f.pdf' } } });
  const f = w.frame('filler-abc', { file: 'filler-abc.pdf', status: 'LINK_MISSING' });
  const r = await w.run();
  assert.deepEqual([r.replaced, r.swapped.length, f.pic.itemLink.status], [1, 0, 'LINK_EMBEDDED']);
});

test('a signed-off page is not touched, and what waits is listed', async () => {
  const w = world({ content: { 1: art(2), 2: art(1) }, stories: { s1: { id: 's1', headline: 'Vote', photo: { url: 'https://x.test/new.jpg' } } } });
  const a = w.frame('order-1', { file: 'order-1.pdf', tags: { [VERSION]: '1' } });
  w.frame('order-2', { file: 'order-2.pdf', status: 'LINK_MISSING', tags: { [VERSION]: '1' } });
  const linked = w.frame('order-9', { file: 'order-9.pdf', status: 'NORMAL' });
  w.photo('photoFrame', 's1', 'https://x.test/old.jpg');
  const r = await w.run({ holds: ['A3'] });
  assert.deepEqual([r.replaced, r.photos, r.embedded, w.log.fetched.length], [0, 0, 0, 0]);
  assert.equal(a.kept[VERSION], '1');
  assert.equal(linked.pic.itemLink.status, 'NORMAL');
  assert.deepEqual(r.waiting, [
    'order-1: v2 is approved, v1 is on the page', 'order-2: its file is missing', 'photo for “Vote”: the story has a new photo',
  ]);
});

test('one download that fails leaves the others', async () => {
  const w = world({ content: { 1: art(1, { fileUrl: 'https://x.test/broken.pdf' }), 2: art(1) } });
  w.frame('order-1'); w.frame('order-2');
  const r = await w.run();
  assert.deepEqual([r.replaced, r.failed], [1, 1]);
  assert.match(r.details.join('\n'), /order-1: FAILED — HTTP 500/);
});

const NEW = { s1: { id: 's1', headline: 'Vote', photo: { url: 'https://x.test/new.jpg?sig=2' } } };

test('a new story photo goes in once; one cropped on the page, or toned, is only named', async () => {
  const w = world({ stories: NEW });
  const f = w.photo('photoFrame', 's1', 'https://x.test/old.jpg');
  assert.equal((await w.run()).photos, 1);
  assert.equal(f.pic.itemLink.status, 'LINK_EMBEDDED');
  const again = await w.run();
  assert.deepEqual([again.photos, again.waiting.length], [0, 0]);

  const c = world({ stories: NEW });
  const cropped = c.photo('photoFrame', 's1', 'https://x.test/old.jpg');
  cropped.pic.geometricBounds = [-20, -30, 130, 195];
  const r = await c.run();
  assert.equal(r.photos, 0);
  assert.match(r.waiting[0], /photo for “Vote”: .*cropped on the page/);
  assert.equal(cropped.pic.itemLink.name, 's1-photo.jpg');

  const t = world({ stories: NEW });
  t.photo('photoFrame', 's1', 'https://x.test/old.jpg');
  t.toning.placeToned([{ photo: t.toning.listPhotos()[0], path: `${TEMP}/toned.jpg`, done: 'auto-gray' }]);
  assert.match((await t.run()).waiting[0], /was toned/);
});

test('a box moved on the page is not a crop', async () => {
  const w = world({ stories: NEW });
  const f = w.photo('photoFrame', 's1', 'https://x.test/old.jpg');
  f.geometricBounds = [200, 50, 300, 200];
  f.pic.geometricBounds = [200, 50, 300, 200];
  assert.equal((await w.run()).photos, 1);
});

test('a missing photo file is put back with its crop, and still counts as cropped', async () => {
  const w = world({ stories: { s1: { id: 's1', photo: { url: 'https://x.test/same.jpg' } } } });
  const f = w.photo('photoFrame', 's1', 'https://x.test/same.jpg', 'LINK_MISSING');
  const crop = [-20, -30, 130, 195];
  f.pic.geometricBounds = crop;
  assert.equal((await w.run()).photos, 1);
  assert.deepEqual(f.pic.geometricBounds, crop);
  assert.equal(w.toning.listPhotos()[0].cropped, true);
});

test('a missing photo on an older page goes back only if the story\'s photo has its shape', async () => {
  for (const [square, photos, waiting] of [[[], 1, 0], [['s1-photo-'], 0, 1]]) {
    const w = world({ square, stories: NEW });
    const f = w.frame('photo-1', { file: 's1-photo.jpg', status: 'LINK_MISSING' });
    const r = await w.run();
    assert.deepEqual([r.photos, r.waiting.length], [photos, waiting]);
    assert.equal(f.pic.itemLink.status, photos ? 'LINK_EMBEDDED' : 'LINK_MISSING');
  }
});

test('a missing banner is put back; a missing listing photo is named', async () => {
  const w = world({ headers: { legals: 'https://x.test/h/legals' } });
  const b = w.frame('wvnhdr-col:legals', { file: 'hdrcol-legals.pdf', status: 'LINK_MISSING' });
  w.frame('', { file: 'liner-photo-0.jpg', status: 'LINK_MISSING' });
  const r = await w.run();
  assert.deepEqual([r.headers, b.pic.itemLink.status], [1, 'LINK_EMBEDDED']);
  assert.deepEqual(r.waiting, ['liner-photo-0.jpg: its file is missing. Place it again']);
});

test('the budget being down stops nothing else', async () => {
  const w = world({ content: { 1: art(1) } });
  w.frame('order-1');
  w.photo('photoFrame', 's1', 'https://x.test/old.jpg');
  const r = await w.run({ stories: async () => { throw new Error('HTTP 503'); } });
  assert.equal(r.replaced, 1);
  assert.match(r.waiting[0], /could not be checked: HTTP 503/);
});

test('a second photo the designer chose is not swapped for the lead', () => {
  const story = { photo: { url: 'https://x.test/a.jpg' }, photo2: { url: 'https://x.test/b.jpg' }, mugs: [{ url: 'https://x.test/m.jpg' }] };
  const p = { url: 'https://x.test/b.jpg', label: 'photoFrame', linkName: '', cropped: false };
  assert.equal(photoNeeds(p, story), null);
  assert.equal(photoNeeds({ ...p, url: 'https://x.test/old-mug.jpg', label: 'mug1Frame' }, story), null, 'a mug is never given the lead photo');
  assert.equal(storyIdIn('story-Ycn34reyusgbLDOTC1Vg-photo.jpg'), 'Ycn34reyusgbLDOTC1Vg');
  assert.equal(storyIdIn('HoH7hgyDwwWJwhQUf1AD-mug1.jpeg'), 'HoH7hgyDwwWJwhQUf1AD');
  assert.equal(storyIdIn('logo.pdf'), '');
});
