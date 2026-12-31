// Story boxes: the headline, body, photo and cutline a story is built from
// (DESIGN-story-placement.md, 2026-12-24). How the text really wraps is
// checked in InDesign, with dev/check-story-boxes.mjs.
//
//   npm test

const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const Module = require('node:module');

const fake = {
  app: null,
  MeasurementUnits: { POINTS: 'POINTS', INCHES: 'INCHES' },
  TextWrapModes: { NONE: 'NONE', BOUNDING_BOX_TEXT_WRAP: 'BOX' },
  AutoSizingReferenceEnum: { TOP_CENTER_POINT: 'TOP' },
  AutoSizingTypeEnum: { HEIGHT_ONLY: 'HEIGHT', OFF: 'OFF' },
  FitOptions: { FILL_PROPORTIONALLY: 'FILL' },
  SpanColumnTypeOptions: { SPAN_COLUMNS: 'SPAN', SINGLE_COLUMN: 'SINGLE' },
};
const PLUGIN = path.join(__dirname, '..', 'plugin', 'wvnews-print');
const realLoad = Module._load;
Module._load = function load(request, parent, ...rest) {
  if (request === 'indesign') return fake;
  if (request === 'uxp') return { storage: { formats: {}, localFileSystem: {} } };
  if (request === './api.js' && parent && parent.filename === path.join(PLUGIN, 'indesign.js')) return {};
  if (request === './auth.js') return { getAccessToken: async () => 'token' };
  return realLoad.call(this, request, parent, ...rest);
};
const id = require('../plugin/wvnews-print/indesign.js');
const { largestOpenBox, pageColumns, photoHeight, STORY_WRAP, halfWidthPhoto } = require('../plugin/wvnews-print/story-boxes.js');

// ── A page that draws frames ──────────────────────────────────────────

// Text runs 20 pt to a line of 40 characters, when a frame sizes itself.
function makeFrame(kind, { geometricBounds, label }, page) {
  let paras = [];
  const f = {
    label, geometricBounds, labels: {}, textWrapPreferences: {}, removed: false,
    insertLabel(k, v) { f.labels[k] = v; }, extractLabel: (k) => f.labels[k] || '',
    bringToFront() { page.items.splice(page.items.indexOf(f), 1); page.items.push(f); },
    remove() { f.removed = true; page.items.splice(page.items.indexOf(f), 1); },
    toString: () => `[object ${kind}]`,
  };
  if (kind !== 'TextFrame') return f;
  const tfp = { insetSpacing: 0 };
  Object.defineProperty(tfp, 'autoSizingType', {
    set(v) {
      if (v !== 'HEIGHT') return;
      const inset = Array.isArray(tfp.insetSpacing) ? tfp.insetSpacing[2] : 0;
      const lines = paras.reduce((n, p) => n + Math.max(1, Math.ceil(p.contents.length / 40)), 0);
      const [t, l, , r] = f.geometricBounds;
      f.geometricBounds = [t, l, t + lines * 20 + inset, r];
    },
  });
  f.textFramePreferences = tfp;
  f.parentStory = {
    overflows: false, recompose() {},
    get contents() { return paras.map((p) => p.contents).join('\r'); },
    set contents(t) {
      paras = t === '' ? [] : String(t).split('\r').map((contents) => ({
        contents, style: '', applyParagraphStyle(st) { this.style = st.name; },
      }));
    },
    get characters() { return { length: f.parentStory.contents.length }; },
    get paragraphs() { return { length: paras.length, item: (i) => paras[i] }; },
  };
  return f;
}

function setUp() {
  const page = { items: [], get allPageItems() { return page.items; } };
  const adder = (kind) => ({ add(o) { const f = makeFrame(kind, o, page); page.items.push(f); return f; } });
  page.textFrames = adder('TextFrame');
  page.rectangles = adder('Rectangle');
  const doc = {
    viewPreferences: { horizontalMeasurementUnits: 'INCHES', verticalMeasurementUnits: 'INCHES' },
    paragraphStyles: { itemByName: (name) => ({ isValid: true, name }) },
  };
  fake.app = { documents: { length: 1, item: () => doc }, activeDocument: doc };
  return { page, doc };
}

const STORY = {
  id: 's1', headline: 'Commissioners postpone bridge vote', deck: 'Neighbors want to read the plan',
  byline: 'By Jamie Reed, Staff Reporter', bodyText: 'The commission met Tuesday.\n\nThe vote is in January.',
};
const PHOTO = { url: 'https://x.test/a.jpg', width: 1200, height: 800, caption: 'The bridge.', credit: 'Staff photo' };
const styles = (f) => Array.from({ length: f.parentStory.paragraphs.length }, (_, i) => f.parentStory.paragraphs.item(i).style);
const wrap = (f) => f.textWrapPreferences.textWrapOffset;

test('the body starts level with the headline, and has no wrap of its own', () => {
  const { page, doc } = setUp();
  const { created } = id.layoutStoryBoxes(doc, page, [100, 0, 900, 501], STORY, null);
  assert.equal(created.body.geometricBounds[0], created.headline.geometricBounds[0]);
  assert.equal(created.body.geometricBounds[2], 900);
  assert.equal(created.body.textWrapPreferences.textWrapMode, 'NONE');
  assert.equal(created.headline.textWrapPreferences.textWrapMode, 'BOX');
  assert.equal(created.deck.geometricBounds[0], created.headline.geometricBounds[2], 'the deck is right under it');
  assert.equal(doc.viewPreferences.verticalMeasurementUnits, 'INCHES', 'the ruler is put back');
});

test('the headline box is as deep as its headline', () => {
  const { page, doc } = setUp();
  const depth = (headline) => {
    const [t, , b] = id.layoutStoryBoxes(doc, page, [100, 0, 900, 501], { ...STORY, headline }, null).created.headline.geometricBounds;
    return b - t;
  };
  assert.equal(depth('x'.repeat(30)), 20 + 13.5);
  assert.equal(depth('x'.repeat(110)), 60 + 13.5);
});

test('a headline word wider than its box brings the type down until it fits, and says so', () => {
  const { page, doc } = setUp();
  const add = page.textFrames.add;
  page.textFrames.add = (o) => {
    const f = add(o);
    if (o.label === 'headlineFrame') {
      Object.assign(f.parentStory, { pointSize: 48, leading: 48 });
      Object.defineProperty(f.parentStory, 'overflows', { get() { return this.pointSize > 35; } });
    }
    return f;
  };
  const { created, warnings } = id.layoutStoryBoxes(doc, page, [100, 0, 900, 246], STORY, null);
  assert.deepEqual([created.headline.parentStory.pointSize, created.headline.parentStory.leading], [35, 35]);
  assert.equal(warnings.length, 1);
  assert.match(warnings[0], /^HEADLINE MADE SMALLER — .* is 35 pt, not 48/);
});

test('byline styles need no style map: the name in BY1, the title in BY2', () => {
  const { page, doc } = setUp();
  const { created } = id.layoutStoryBoxes(doc, page, [100, 0, 900, 501], STORY, null);
  assert.deepEqual(styles(created.body), ['BY1 Byline 1', 'BY2 Byline 2', 'BCJ Body Copy Justified', 'BCJ Body Copy Justified']);
});

test('the credit tops the cutline in one box, with old Blox\'s wraps and none at the sides', () => {
  const { page, doc } = setUp();
  const { created } = id.layoutStoryBoxes(doc, page, [100, 0, 900, 501], { ...STORY, photo: PHOTO }, null);
  assert.equal(created.caption.parentStory.contents, 'Staff photo\rThe bridge.');
  assert.deepEqual(styles(created.caption), ['IMR Image Credit', 'IMU Image Cutline Caption']);
  assert.equal(page.items.some((f) => f.label === 'creditFrame'), false);
  assert.deepEqual([wrap(created.photo), wrap(created.caption), wrap(created.headline)], [[0, 0, 3, 0], [0, 0, 12, 0], [0, 0, 0, 0]]);
  assert.deepEqual(STORY_WRAP.photo, [0, 0, 3, 0]);
  // Clear of each other's wraps, so none pushes the next one's text.
  assert.equal(created.caption.geometricBounds[0], created.photo.geometricBounds[2] + 3);
  assert.equal(created.headline.geometricBounds[0], created.caption.geometricBounds[2] + 12);
});

test('a credit with no cutline still gets the box', () => {
  const { page, doc } = setUp();
  const { created } = id.layoutStoryBoxes(doc, page, [100, 0, 900, 501], { ...STORY, photo: { ...PHOTO, caption: '' } }, null);
  assert.equal(created.caption.parentStory.contents, 'Staff photo');
  assert.deepEqual(styles(created.caption), ['IMR Image Credit']);
});

test('when a box cannot be drawn, nothing half-built is left', () => {
  const { page, doc } = setUp();
  const add = page.textFrames.add;
  page.textFrames.add = (o) => { if (o.label === 'headlineFrame') throw new Error('locked layer'); return add(o); };
  assert.throws(() => id.layoutStoryBoxes(doc, page, [100, 0, 900, 501], { ...STORY, photo: PHOTO }, null), /locked layer/);
  assert.equal(page.items.length, 0);
});

// ── One box per story in a snippet ────────────────────────────────────

function snippetBox(page, n, bounds, extra = {}) {
  const f = page.textFrames.add({ geometricBounds: bounds, label: `story-${n}` });
  f.id = n;
  f.labels['wvnews.snippet'] = 'snip';
  return Object.assign(f, extra);
}
const place = (page, story, diag = [], opts = {}) => id.placeStoryAsset(page, null, story, null, { folio: 'A9', diag, ...opts });

test('Build builds each story out inside its own snippet box', async () => {
  const { page } = setUp();
  const one = snippetBox(page, 1, [100, 0, 700, 501]);
  const two = snippetBox(page, 2, [720, 0, 1300, 246]);
  const diag = [];
  await place(page, { ...STORY, frameKey: 'story-1' }, diag);
  await place(page, { ...STORY, id: 's2', headline: 'Second story', byline: 'By Pat Lee', frameKey: 'story-2' }, diag);
  assert.deepEqual(page.items.map((f) => f.label), ['story-1', 'story-2', 'headline-1', 'deck-1', 'headline-2', 'deck-2']);
  assert.equal(page.items[2].parentStory.contents, STORY.headline, 'the second story does not land in the first one\'s boxes');
  assert.equal(page.items[4].parentStory.contents, 'Second story');
  assert.match(one.parentStory.contents, /^By Jamie Reed\rStaff Reporter\rThe commission/);
  assert.match(two.parentStory.contents, /^By Pat Lee\rThe commission/);
  assert.equal(page.items[2].labels['wvnews.snippet'], 'snip', 'marked as the box was, so a snippet change keeps it');
  assert.deepEqual(diag, []);
});

test('a snippet box with a border keeps its size, and its boxes sit inside it', async () => {
  const { page, doc } = setUp();
  const box = snippetBox(page, 1, [100, 0, 700, 501], { strokeWeight: 1, strokeColor: { name: 'Black' } });
  box.textFramePreferences.insetSpacing = [9, 9, 9, 9];
  const { created } = id.layoutStoryBoxes(doc, page, null, { ...STORY, photo: PHOTO }, null, { bodyFrame: box });
  assert.deepEqual(box.geometricBounds, [100, 0, 700, 501]);
  assert.deepEqual(created.photo.geometricBounds.slice(0, 2), [109, 9]);
  assert.equal(created.photo.geometricBounds[3], 492);
});

test('a snippet box without a border starts at the headline, under the photo', () => {
  const { page, doc } = setUp();
  const box = snippetBox(page, 1, [100, 0, 900, 501]);
  const { created } = id.layoutStoryBoxes(doc, page, null, { ...STORY, photo: PHOTO }, null, { bodyFrame: box });
  assert.equal(created.body, box);
  assert.equal(box.geometricBounds[0], created.headline.geometricBounds[0]);
});

test('a photo box the snippet drew is used, not a second one', async () => {
  const { page } = setUp();
  snippetBox(page, 1, [100, 0, 700, 501]);
  const pic = page.rectangles.add({ geometricBounds: [0, 0, 90, 501], label: 'image1' });
  await place(page, { ...STORY, photo: PHOTO, frameKey: 'story-1' });
  assert.deepEqual(page.items.filter((f) => /photo|image/.test(f.label)), [pic]);
});

// ── Auto-paginate's old Blox blocks ───────────────────────────────────

test('in a block, the byline leads the body and is not the name under the mug', () => {
  const { page } = setUp();
  const frame = (text) => { const f = page.textFrames.add({ geometricBounds: [0, 0, 10, 10] }); f.parentStory.contents = text; return f; };
  const body = frame('main story'), name = frame('nameline'), cap = frame('caption');
  for (const f of [body, name, cap]) id.bindPlaceholderInFrame(f, { ...STORY, photo: PHOTO }, [], null);
  assert.match(body.parentStory.contents, /^By Jamie Reed\rStaff Reporter\rThe commission met Tuesday\.\r/);
  assert.deepEqual(styles(body).slice(0, 2), ['BY1 Byline 1', 'BY2 Byline 2']);
  assert.equal(name.parentStory.contents, '');
  assert.equal(cap.parentStory.contents, 'Staff photo\rThe bridge.');
});

test('a block\'s headline box fits its headline, and what is under it follows', () => {
  const { page, doc } = setUp();
  const frame = (text, bounds) => { const f = page.textFrames.add({ geometricBounds: bounds }); f.id = page.items.length; f.parentStory.contents = text; return f; };
  const head = frame('x'.repeat(110), [100, 0, 157, 501]);
  const body = frame('Text.', [160, 0, 700, 501]);
  const photo = frame('', [157, 200, 400, 501]);
  const above = frame('', [0, 0, 90, 501]);
  id.settleStoryBlock(doc, page.items.slice(), head, body);
  assert.deepEqual(head.geometricBounds, [100, 0, 160, 501]);
  assert.deepEqual(body.geometricBounds, [100, 0, 700, 501]);
  assert.deepEqual(photo.geometricBounds, [160, 200, 403, 501]);
  assert.deepEqual(above.geometricBounds, [0, 0, 90, 501]);
});

// ── Geometry ──────────────────────────────────────────────────────────

test('a photo keeps its shape, up to half the box', () => {
  assert.equal(photoHeight({ width: 1200, height: 800 }, 300, 1000), 200);
  assert.equal(photoHeight({ width: 800, height: 1600 }, 300, 1000), 500);
  assert.equal(photoHeight({}, 100, 1000), 66);
});

test('page columns come from the margins, or the broadsheet column without any', () => {
  const six = pageColumns({ left: 18, right: 774, columnCount: 6, gutter: 9 });
  assert.deepEqual([six.length, six[0], six[5][1]], [6, [18, 136.5], 774]);
  assert.equal(pageColumns({ left: 18, right: 774 }).length, 6);
});

test('the largest open space is whole columns wide and clear of everything', () => {
  const columns = pageColumns({ left: 0, right: 756, columnCount: 6, gutter: 9 });
  const area = { top: 0, bottom: 1000, columns };
  assert.deepEqual(largestOpenBox({ ...area, obstacles: [] }), [0, 0, 1000, 756]);
  assert.deepEqual(largestOpenBox({ ...area, obstacles: [[0, 0, 1000, 246]] }), [0, 255, 1000, 756]);
  assert.deepEqual(largestOpenBox({ ...area, obstacles: [[0, 0, 500, 756], [900, 0, 1000, 756]] }), [512, 0, 888, 756]);
  assert.equal(largestOpenBox({ ...area, obstacles: [[0, 0, 950, 756]] }), null, 'a sliver is not worth a jump');
});

// ── Photos in front, half as wide, and mugs (Sarah Gaynor, 2026-12-30) ──

test('everything a story brings is in front of its text', () => {
  const { page, doc } = setUp();
  const { created } = id.layoutStoryBoxes(doc, page, [100, 0, 900, 501], { ...STORY, photo: PHOTO }, null);
  assert.equal(page.items[0], created.body);
  assert.equal(page.items.length, Object.values(created).length);
});

test('a photo beside the text takes half the columns', () => {
  assert.deepEqual(halfWidthPhoto(6), { columns: 3, of: 6 });
  assert.equal(halfWidthPhoto(1), null);
  const { page, doc } = setUp();
  const { created } = id.layoutStoryBoxes(doc, page, [100, 0, 1000, 756], { ...STORY, photo: PHOTO }, null, { sidePhoto: halfWidthPhoto(6) });
  const [top, left, , right] = created.photo.geometricBounds;
  assert.deepEqual([left, right], [382.5, 756]);
  assert.ok(top >= created.headline.geometricBounds[2], 'under the headline');
});

test('a mugshot goes in at mug size, with its name and the wraps asked for', () => {
  const { page, doc } = setUp();
  const mug = { url: 'https://x.test/m.jpg', presentation: 'mugshot', caption: 'Reed' };
  const { created } = id.layoutStoryBoxes(doc, page, [100, 0, 900, 501], { ...STORY, photo: PHOTO, mugs: [mug] }, null, { sidePhoto: halfWidthPhoto(4) });
  const [t, l, b, r] = created.mug1.geometricBounds;
  assert.deepEqual([r - l, b - t], [65.5, 87.5]);
  assert.deepEqual(wrap(created.mug1), [3, 9, 2, 9]);
  assert.deepEqual(wrap(created.mugName1), [0, 9, 9, 9]);
  assert.deepEqual(styles(created.mugName1), ['IMN Image Mugshot Name']);
  assert.ok(r <= created.photo.geometricBounds[1], 'clear of the large photo');
});

test('a lead photo marked as a mugshot does not run large', () => {
  const { page, doc } = setUp();
  const { created } = id.layoutStoryBoxes(doc, page, [100, 0, 900, 501], { ...STORY, photo: { ...PHOTO, presentation: 'mugshot' } }, null);
  assert.equal(created.photo, undefined);
  assert.ok(created.mug1);
});

test('mugs that do not fit are left off, and said so', () => {
  const { page, doc } = setUp();
  const mugs = Array.from({ length: 9 }, (_, i) => ({ url: `https://x.test/${i}.jpg`, caption: 'Reed' }));
  const { created, warnings } = id.layoutStoryBoxes(doc, page, [100, 0, 400, 246], { ...STORY, mugs }, null);
  const drawn = Object.keys(created).filter((k) => /^mug\d/.test(k)).length;
  assert.equal(drawn + warnings.filter((w) => /^MUGSHOT LEFT OFF/.test(w)).length, 9);
});
