// Photos out for toning and back in (photo-toning.js), on a fake InDesign.

const test = require('node:test');
const assert = require('node:assert/strict');
const { photoToning, keyIn, toneFileName, newestByKey } = require('../plugin/wvnews-print/photo-toning.js');

test('a file finds its box by the key, whatever else was renamed', () => {
  const name = toneFileName({ folio: 'A3', color: false, title: 'Board’s vote: “no”', key: 'k3f9a2', ext: 'jpg' });
  assert.equal(name, 'A3_BW_board-s-vote-no_tone-k3f9a2.jpg');
  for (const n of [name, 'bridge FINAL tone-K3F9A2 copy.tif', 'tone-policy_tone-k3f9a2.psd', 'A3_tone-abcdef_tone-k3f9a2.jpg']) assert.equal(keyIn(n), 'k3f9a2', n);
  for (const n of ['bridge.jpg', 'ringtone-k3f9a2x.jpg', '']) assert.equal(keyIn(n), '', n);
});

test('of two finished files for one photo, the one saved last is used', () => {
  const got = newestByKey([
    { name: 'a_tone-k3f9a2.jpg', modified: 1, size: 9 }, { name: 'a_tone-k3f9a2.tif', modified: 2, size: 9 },
    { name: '._a_tone-k3f9a2.tif', modified: 3, size: 9 }, { name: 'b_tone-aaaaaa.txt', modified: 3, size: 9 }, { name: 'c_tone-bbbbbb.jpg', modified: 3, size: 0 },
  ]);
  assert.deepEqual(got.map((f) => f.name), ['a_tone-k3f9a2.tif']);
});

// ── A page of photos, and folders ─────────────────────────────────────

function world() {
  const disk = { 'To Tone': {}, Finished: {}, src: {} };
  const frames = [];
  let n = 0;
  const frame = (label, file) => {
    const kept = {};
    const f = {
      id: ++n, isValid: true, label, kept,
      insertLabel(k, v) { kept[k] = v; }, extractLabel: (k) => kept[k] || '',
      fit() { f.pic.geometricBounds = [0, 0, 100, 100]; },
      place(path) {
        if (/broken/.test(path)) throw new Error('cannot open');
        const wide = /square/.test(path) ? 100 : 150;
        const link = { isValid: true, name: path.split('/').pop(), filePath: path, unlink() { link.embedded = true; } };
        const pic = { parent: f, geometricBounds: [0, 0, 100, wide], itemLink: link, space: /gray/.test(path) ? 'Gray' : 'RGB', toString: () => '[object Image]' };
        f.pic = pic;
      },
      get allGraphics() { return f.pic ? [f.pic] : []; },
      get graphics() { return { length: f.pic ? 1 : 0, item: () => f.pic }; },
    };
    f.place(`/src/${file}`);
    f.pic.geometricBounds = [-10, -20, 190, 280];   // zoomed and moved
    disk.src[file] = `bytes of ${file}`;
    frames.push(f);
    return f;
  };
  const page = { get allGraphics() { return frames.map((f) => f.pic); } };
  const doc = { name: 'A3.indd', pages: { length: 1, item: () => page }, pageItems: { itemByID: (x) => frames.find((f) => f.id === x) } };
  const app = { documents: { get length() { return app.closed ? 0 : 1; }, item: () => doc }, scriptPreferences: {}, doScript: (fn) => fn() };
  const folder = (name) => ({
    nativePath: `/tone/${name}`,
    getEntries: async () => Object.keys(disk[name]).map((f) => ({ isFile: true, name: f, nativePath: `/tone/${name}/${f}`, getMetadata: async () => ({ size: 5, dateModified: new Date(disk[name][f]) }) })),
    createFile: async (f) => ({ write: async (b) => { disk[name][f] = b; } }),
  });
  const root = { getEntry: async (name) => folder(name) };
  const Module = require('node:module');
  const load = Module._load;
  Module._load = function fake(request, ...rest) {
    if (request !== 'uxp') return load.call(this, request, ...rest);
    return { storage: { formats: { binary: 'b' }, localFileSystem: {
      getEntryForPersistentToken: async () => root,
      getEntryWithUrl: async (u) => { const f = decodeURI(u).split('/').pop(); if (!disk.src[f]) throw new Error('none'); return { read: async () => disk.src[f] }; },
    } } };
  };
  const t = photoToning({
    host: () => ({ app, ScriptLanguage: {}, UndoModes: {}, UserInteractionLevels: {}, FitOptions: {} }),
    classOf: () => 'Image', folioOfPage: () => 'A3', fetchBinary: async (u) => `web ${u}`, writeTemp: async (name) => `/tmp/${name}`,
  });
  return { t, frame, disk, app, doc, restore: () => { Module._load = load; } };
}
const OPTS = { token: 't', urlFor: () => '', titleOf: () => 'Bridge', colorOf: () => false };

test('out and back: same crop, same box, embedded, and once only', async () => {
  const w = world();
  try {
    const f = w.frame('photoFrame', 'bridge.jpg');
    w.frame('order-22', 'ad.jpg');
    assert.equal(w.t.listPhotos().length, 1, 'an ad is not a photo to tone');
    const out = await w.t.exportForToning(w.t.listPhotos(), OPTS);
    const [name] = Object.keys(w.disk['To Tone']);
    assert.equal(w.disk['To Tone'][name], 'bytes of bridge.jpg');
    assert.equal(out.failed.length, 0);

    w.disk.Finished[name.replace('.jpg', ' gray.tif')] = 1000;
    const back = await w.t.importToned('t');
    assert.equal(back.placed.length, 1);
    assert.equal(back.placed[0].error, undefined);
    assert.equal(back.placed[0].reshaped, false);
    assert.deepEqual(f.pic.geometricBounds, [-10, -20, 190, 280]);
    assert.equal(f.pic.itemLink.embedded, true);
    assert.equal(back.placed[0].space, 'Gray');
    assert.equal((await w.t.importToned('t')).already.length, 1);

    w.disk.Finished[name.replace('.jpg', ' gray.tif')] = 2000;   // saved again
    assert.equal((await w.t.importToned('t')).placed.length, 1);
  } finally { w.restore(); }
});

test('a box given another photo since is left alone', async () => {
  const w = world();
  try {
    const f = w.frame('photoFrame', 'bridge.jpg');
    await w.t.exportForToning(w.t.listPhotos(), OPTS);
    const [name] = Object.keys(w.disk['To Tone']);
    w.disk.Finished[name] = 1;
    f.place('/src/council.jpg');
    const back = await w.t.importToned('t');
    assert.deepEqual([back.placed.length, back.changed.length], [0, 1]);
    assert.equal(f.pic.itemLink.name, 'council.jpg');
    // Placed by the panel: the box forgets the old photo entirely.
    w.t.stampPhoto(f, { id: 's1' }, { url: 'https://x.test/c.jpg?sig=1' });
    assert.equal((await w.t.importToned('t')).notOpen.length, 1);
    assert.equal(w.t.listPhotos()[0].url, 'https://x.test/c.jpg');
  } finally { w.restore(); }
});

test('a picture placed by hand over a story photo is not taken for the story\'s', async () => {
  const w = world();
  try {
    const f = w.frame('photoFrame', 'bridge.jpg');
    w.t.stampPhoto(f, { id: 's1' }, { url: 'https://x.test/b.jpg' });
    w.t.placeToned([{ photo: w.t.listPhotos()[0], path: '/x/toned-gray.jpg', done: 'auto-gray' }]);
    assert.deepEqual([w.t.listPhotos()[0].done, w.t.listPhotos()[0].url], ['auto-gray', 'https://x.test/b.jpg']);
    f.place('/src/council.jpg');
    assert.deepEqual([w.t.listPhotos()[0].done, w.t.listPhotos()[0].url], ['', '']);
    // Toned from the hand-placed picture, it still isn't the story's.
    w.t.placeToned([{ photo: w.t.listPhotos()[0], path: '/x/council-gray.jpg', done: 'd' }]);
    assert.deepEqual([w.t.listPhotos()[0].done, w.t.listPhotos()[0].url], ['d', '']);
  } finally { w.restore(); }
});

test('one bad file does not stop the rest; a new shape is reported; a closed page is named', async () => {
  const w = world();
  try {
    const a = w.frame('photoFrame', 'a.jpg');
    const b = w.frame('photoFrame', 'b.jpg');
    const photos = w.t.listPhotos();
    const r = w.t.placeToned([{ photo: photos[0], path: '/x/broken.tif', done: 'd' }, { photo: photos[1], path: '/x/square.tif', done: 'd' }]);
    assert.match(r[0].error, /cannot open/);
    assert.equal(a.pic.itemLink.name, 'a.jpg');
    assert.equal(r[1].reshaped, true);
    assert.equal(b.kept['wvnews-toned'], 'd');
    await w.t.exportForToning(w.t.listPhotos().slice(0, 1), OPTS);
    w.disk.Finished[Object.keys(w.disk['To Tone'])[0]] = 1;
    w.app.closed = true;
    assert.equal((await w.t.importToned('t')).notOpen.length, 1);
  } finally { w.restore(); }
});

test('an original not on this Mac comes from the budget, or is said to be missing', async () => {
  const w = world();
  try {
    w.frame('photoFrame', 'gone.jpg');
    delete w.disk.src['gone.jpg'];
    const missing = await w.t.exportForToning(w.t.listPhotos(), OPTS);
    assert.match(missing.failed[0].error, /not on this Mac/);
    const got = await w.t.exportForToning(w.t.listPhotos(), { ...OPTS, urlFor: () => 'https://x.test/g.jpg' });
    assert.equal(got.sent.length, 1);
    assert.equal(Object.values(w.disk['To Tone'])[0], 'web https://x.test/g.jpg');
  } finally { w.restore(); }
});
