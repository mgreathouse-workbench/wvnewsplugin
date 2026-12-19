// Jumps print where the reader can see them, with the page's folio
// (found in InDesign on staging, 2026-12-18).
//
//   - Capture cut the story at the frame's last visible character and then
//     added "See JUMPTEST, [DESTPAGE]" after it, so the whole jump line sat in
//     overset and would not print. Build's automatic jump did the same. Now the
//     cut moves back a sentence at a time, sending that text to the jump page
//     too, until the line shows (fitJumpLine).
//   - In a page's own file InDesign names the page "3", not "A3". The manual
//     jump printed "(Continued from Page 3)" and "See JUMPTEST, 10". It now
//     prints the folio, as Build's automatic jumps already did.
//
// And Build says so when a jump or a headline will not print (found in the
// EXT Dec 18 rehearsal on staging, the same day), with each continuation
// headed by its slug as the manual jump heads one.
//
//   npm test

const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const Module = require('node:module');

const fake = {
  app: null,
  MeasurementUnits: { POINTS: 'POINTS' },
  ScriptLanguage: { UXPSCRIPT: 'UXPSCRIPT' },
  UndoModes: { ENTIRE_SCRIPT: 'ENTIRE_SCRIPT' },
  AutoSizingReferenceEnum: { TOP_LEFT_POINT: 'TOP_LEFT_POINT' },
  AutoSizingTypeEnum: { HEIGHT_ONLY: 'HEIGHT_ONLY' },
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
const { createBudget } = require('../plugin/wvnews-print/features/budget.js');
const { createStore } = require('../plugin/wvnews-print/ui/store.js');
const { createActions } = require('../plugin/wvnews-print/ui/actions.js');

// ── Fakes ─────────────────────────────────────────────────────────────

// A story in a frame that shows its first `capacity` characters; the rest is
// overset. That is all a jump needs to know about composition: where the
// frame stops showing the story, and whether the jump line shows.
function fakeStory(text, capacity) {
  const story = {
    contents: text,
    styled: [],
    unhyphenated: [],   // paragraphs told not to hyphenate
    get overflows() { return story.contents.length > capacity; },
    recompose() {},
    characters: {
      get length() { return story.contents.length; },
      itemByRange(a, b) {
        return { remove() { story.contents = story.contents.slice(0, a) + story.contents.slice(b + 1); } };
      },
    },
    insertionPoints: {
      lastItem() { return { set contents(s) { story.contents += s; } }; },
      item(i) {
        return { set contents(s) { story.contents = story.contents.slice(0, i) + s + story.contents.slice(i); } };
      },
    },
    get paragraphs() {
      const parts = story.contents.split('\r');
      return {
        length: parts.length,
        item: (i) => ({
          contents: parts[i],
          applyParagraphStyle: (st) => story.styled.push([i, st.name]),
          set hyphenation(on) { if (!on) story.unhyphenated.push(i); },
        }),
      };
    },
  };
  return story;
}

function fakeFrame(story, capacity, pageName) {
  return {
    parentStory: story,
    parentPage: { name: pageName },
    get overflows() { return story.overflows; },
    // One line whose last character is the last one the frame shows.
    lines: {
      length: 1,
      item: () => ({ characters: { length: 1, item: () => ({ index: Math.min(capacity, story.contents.length) - 1 }) } }),
    },
    toString() { return '[object TextFrame]'; },
  };
}

// A page's own file, labelled with its folio as the panel labels every page
// it opens. InDesign's page name in it is only the number.
function fakeDoc(name, folio, stories) {
  return {
    name,
    viewPreferences: {},
    extractLabel: (key) => (key === 'wvnews-folio' ? folio : ''),
    paragraphStyles: { itemByName: (n) => ({ isValid: true, name: n }) },
    stories: { get length() { return stories.length; }, item: (i) => stories[i] },
  };
}

function fakeApp(docs, active, selection) {
  return {
    documents: { length: docs.length, item: (i) => docs[i] },
    activeDocument: active,
    selection,
    doScript(fn) { return fn(); },
  };
}

// 30 paragraphs of two sentences each, like the scratch frame used in InDesign.
const PARAS = Array.from({ length: 30 }, (_, i) =>
  `Paragraph ${i + 1} starts here. The council met Tuesday to discuss road repairs and water rates.`);
const TEXT = PARAS.join('\r');
const LINE = 'See JUMPTEST, [DESTPAGE]';

const words = (s) => s.replace(/\s+/g, ' ').trim();

// ── previousBreak ─────────────────────────────────────────────────────

test('previousBreak gives up the last sentence, keeping the one before', () => {
  const text = 'One. Two two. Three three three.';
  assert.equal(text.slice(0, id.previousBreak(text, text.length)), 'One. Two two.');
  assert.equal(text.slice(0, id.previousBreak(text, 'One. Two two.'.length)), 'One.');
  assert.equal(id.previousBreak(text, 'One.'.length), 0, 'nothing before the first sentence');
});

test('previousBreak stops at a paragraph break and leaves no space at the end', () => {
  const text = 'First paragraph.\r\rSecond has no stop';
  assert.equal(text.slice(0, id.previousBreak(text, text.length)), 'First paragraph.');
});

test('previousBreak counts a sentence that ends in a closing quote', () => {
  const text = 'He said “stop.” Then he left.';
  assert.equal(text.slice(0, id.previousBreak(text, text.length)), 'He said “stop.”');
});

// ── Capture ───────────────────────────────────────────────────────────

async function capture(capacity) {
  const story = fakeStory(TEXT, capacity);
  const frame = fakeFrame(story, capacity, '3');
  const doc = fakeDoc('wv_EXT_121826_A3.indd', 'A3', [story]);
  fake.app = fakeApp([doc], doc, [frame]);
  const c = await id.captureSourceForJump('jumptest', {});
  return { c, story, doc };
}

function bodyOf(story) {
  const at = story.contents.lastIndexOf(`\r\r${LINE}`);
  assert.ok(at > 0, `the story ends with its jump line: ${JSON.stringify(story.contents.slice(-60))}`);
  return story.contents.slice(0, at);
}

test('Capture: when the frame ends at a paragraph, the jump line still shows', async () => {
  // The case seen in InDesign: the frame shows exactly five paragraphs.
  const capacity = PARAS.slice(0, 5).join('\r').length + 1;
  const { c, story } = await capture(capacity);
  assert.equal(story.overflows, false, 'nothing is overset, the jump line included');
  assert.equal(c.turnlinePlaced, true);
  assert.equal(c.turnlineFits, true);
  const body = bodyOf(story);
  assert.match(body, /[.]$/, 'the body ends at the end of a sentence');
  assert.equal(words(`${body} ${c.overflowText}`), words(TEXT), 'no text is lost or repeated');
  assert.equal(c.overflowChars, c.overflowText.length);
});

test('Capture: when the frame ends mid-sentence, the cut is a whole sentence earlier', async () => {
  const capacity = PARAS.slice(0, 7).join('\r').length + 40;  // partway into paragraph 8
  const { c, story } = await capture(capacity);
  assert.equal(story.overflows, false);
  assert.equal(c.turnlineFits, true);
  const body = bodyOf(story);
  assert.match(body, /[.]$/);
  assert.ok(story.contents.length <= capacity);
  assert.equal(words(`${body} ${c.overflowText}`), words(TEXT));
});

test('Capture: a frame too short for the jump line says so instead of hiding it', async () => {
  // Room for the first sentence and a little more, but not for the line too:
  // there is no earlier sentence left to give up.
  const capacity = 'Paragraph 1 starts here.'.length + 5;
  const { c, story } = await capture(capacity);
  assert.equal(c.turnlinePlaced, true);
  assert.equal(c.turnlineFits, false);
  assert.equal(bodyOf(story), 'Paragraph 1 starts here.', 'the first sentence stays on the page');
  assert.equal(words(`${bodyOf(story)} ${c.overflowText}`), words(TEXT));
});

test('Capture names the page by its folio, A3, not InDesign\'s "3"', async () => {
  const { c } = await capture(PARAS.slice(0, 5).join('\r').length + 1);
  assert.equal(c.sourcePage, '3');
  assert.equal(c.sourceFolio, 'A3');
});

// ── Drop Jump ─────────────────────────────────────────────────────────

test('Drop Jump prints the folios: "(Continued from Page A3)" and "See JUMPTEST, A10"', async () => {
  const { c, story: source, doc: a3 } = await capture(PARAS.slice(0, 5).join('\r').length + 1);
  const destStory = fakeStory('', 1e6);
  const destFrame = fakeFrame(destStory, 1e6, '10');
  const a10 = fakeDoc('wv_EXT_121826_A10.indd', 'A10', [destStory]);
  fake.app = fakeApp([a3, a10], a10, [destFrame]);

  const r = await id.completeJumpToFrame({ ...c }, {});

  assert.equal(r.destFolio, 'A10');
  assert.equal(r.patchedInDoc, 'wv_EXT_121826_A3.indd');
  assert.ok(source.contents.endsWith('\r\rSee JUMPTEST, A10'), JSON.stringify(source.contents.slice(-30)));
  assert.equal(source.overflows, false, 'the patched line is shorter, so it still shows');
  const [keyword, continued, blank, ...rest] = destStory.contents.split('\r');
  assert.equal(keyword, 'JUMPTEST');
  assert.equal(continued, '(Continued from Page A3)');
  assert.equal(blank, '');
  assert.equal(words(rest.join('\r')), words(c.overflowText));
  assert.deepEqual(destStory.unhyphenated, [0, 1], 'the header breaks only between words');
});

// ── Build's automatic jump ────────────────────────────────────────────

test('Build\'s automatic jump also moves the cut back until its jump line shows', () => {
  const capacity = PARAS.slice(0, 5).join('\r').length + 1;
  const story = fakeStory(TEXT, capacity);
  const frame = fakeFrame(story, capacity, '3');
  const doc = fakeDoc('wv_EXT_121826_A3.indd', 'A3', [story]);
  const overflow = id.captureOverflow(doc, frame, {}, 'council', 'A10');
  assert.equal(story.overflows, false);
  assert.ok(story.contents.endsWith('\rSee COUNCIL, A10'));
  const body = story.contents.slice(0, story.contents.lastIndexOf('\rSee COUNCIL, A10'));
  assert.equal(words(`${body} ${overflow}`), words(TEXT));
});

test('Build\'s jump line that cannot be made to show goes in the build summary', () => {
  const story = fakeStory('No sentence ends anywhere in this story at all', 20);
  const frame = fakeFrame(story, 20, '3');
  const doc = fakeDoc('wv_EXT_121826_A3.indd', 'A3', [story]);
  const summary = [];
  id.captureOverflow(doc, frame, {}, 'council', 'A11', (line) => summary.push(line));
  assert.equal(summary.length, 1);
  assert.match(summary[0], /^JUMP LINE HIDDEN — "See COUNCIL, A11" is in overset text/);
});

// ── The jump page Build fills ─────────────────────────────────────────
//
// Found on staging, 2026-12-18 (EXT Dec 18, A3 → A12, then A3 → A11): each
// continuation was headed only "Continued from Page A3", and Build said
// "filled 2 continuations" when a full-page ad's text wrap hid both, and
// when both ran past their wells.

function labelled(story, capacity, label) {
  const frame = fakeFrame(story, capacity, '11');
  frame.label = label;
  frame.textFramePreferences = {};
  return frame;
}

// A jumplanding page: `wells` is the capacity of each jumpstoryN, in order.
function jumpPage(wells, { headlines = true } = {}) {
  const items = [];
  const frames = wells.map((capacity, i) => {
    const body = labelled(fakeStory('', capacity), capacity, `jumpstory${i + 1}`);
    const head = headlines ? labelled(fakeStory('', 1000), 1000, `jumpheadline${i + 1}`) : null;
    items.push(body);
    if (head) items.push(head);
    return { body, head };
  });
  return { page: { allPageItems: items }, frames };
}

const queued = (slug, from, text) => ({ slug, sourceFolio: from, text });
const DATA = 'Voters in North Berwick approved a prohibition. '.repeat(10).trim();
const REVENUE = 'The state enacted an income tax cut in 2023. '.repeat(10).trim();

test('Build heads each continuation with its slug, as Drop Jump does', () => {
  const { page, frames } = jumpPage([5000, 5000]);
  const doc = fakeDoc('wv_EXT_121826_A11.indd', 'A11', []);
  const summary = [];
  const queue = [queued('Data center', 'A3', DATA), queued('October revenue', 'A3', REVENUE)];
  assert.equal(id.fillJumpLanding(doc, page, null, queue, {}, { diag: summary, folio: 'A11' }), 2);
  assert.equal(frames[0].head.parentStory.contents, 'DATA CENTER\r(Continued from Page A3)');
  assert.equal(frames[1].head.parentStory.contents, 'OCTOBER REVENUE\r(Continued from Page A3)');
  assert.deepEqual(frames[0].head.parentStory.styled, [[0, 'JC1 Continued Keyword'], [1, 'JC2 Continued']]);
  // In a one-column header frame the keyword style hyphenated "DATA CEN- / TER".
  assert.deepEqual(frames[0].head.parentStory.unhyphenated, [0, 1], 'the header breaks only between words');
  assert.deepEqual(frames[0].body.parentStory.unhyphenated, [], 'the continuation is copy, and hyphenates as copy does');
  assert.equal(frames[0].head.textFramePreferences.autoSizingType, 'HEIGHT_ONLY', 'grown to show both lines');
  assert.equal(frames[0].body.parentStory.contents, DATA);
  assert.deepEqual(summary, [], 'nothing to warn about when both show');
});

test('with no jumpheadline frame, the header goes at the top of the well', () => {
  const { page, frames } = jumpPage([5000], { headlines: false });
  const doc = fakeDoc('wv_EXT_121826_A11.indd', 'A11', []);
  id.fillJumpLanding(doc, page, null, [queued('Data center', 'A3', DATA)], {}, { folio: 'A11' });
  const [keyword, continued, blank, ...rest] = frames[0].body.parentStory.contents.split('\r');
  assert.equal(keyword, 'DATA CENTER');
  assert.equal(continued, '(Continued from Page A3)');
  assert.equal(blank, '');
  assert.equal(rest.join('\r'), DATA);
  assert.deepEqual(frames[0].body.parentStory.unhyphenated, [0, 1], 'the header lines only');
});

test('the build summary says when a continuation is hidden, overset or not placed', () => {
  // Well 1 shows nothing (an ad's wrap covers it), well 2 is too short, and a
  // third story has no well left.
  const { page } = jumpPage([0, 100]);
  const doc = fakeDoc('wv_EXT_121826_A12.indd', 'A12', []);
  const summary = [];
  const queue = [queued('Data center', 'A3', DATA), queued('October revenue', 'A3', REVENUE), queued('Road work', 'A5', 'Crews began. '.repeat(20))];
  id.fillJumpLanding(doc, page, null, queue, {}, { diag: summary, folio: 'A12' });
  assert.equal(summary.length, 3);
  assert.match(summary[0], /^JUMP HIDDEN — none of "DATA CENTER" from A3 shows in jumpstory1 on A12\. .*"See DATA CENTER, A12" find nothing\.$/);
  assert.match(summary[1], new RegExp(`^JUMP OVERSET — ${(REVENUE.length - 100).toLocaleString()} of ${REVENUE.length.toLocaleString()} characters of "OCTOBER REVENUE" from A3 do not fit jumpstory2 on A12\\.`));
  assert.match(summary[2], /^JUMP NOT PLACED — no jumpstory well left on A12 for "ROAD WORK" from A5 \(260 characters\)\. A5 still says "See ROAD WORK, A12"\.$/);
});

// ── Rebuilding one page of an edition that jumps ──────────────────────
//
// Rebuilt on its own, A3 had no jump page in its run: its stories were cut
// off with no "See …" line, and nothing said so. A11 rebuilt on its own came
// out empty, also unsaid.

const EDITION = ['A1', 'A2', 'A3', 'A4', 'A11', 'A12'].map((folio) => ({ folio }));
const isJump = (p) => p.folio === 'A11';

test('a full build makes every page, the jump page last', () => {
  const run = id.planBuildRun(EDITION, isJump);
  assert.deepEqual(run.order.map((i) => run.pages[i].folio), ['A1', 'A2', 'A3', 'A4', 'A12', 'A11']);
  assert.deepEqual([run.partial, run.jumpFolio, run.jumpInRun], [false, 'A11', true]);
});

test('rebuilding A3 alone still knows its stories jump to A11', () => {
  const run = id.planBuildRun(EDITION, isJump, ['A3']);
  assert.deepEqual(run.pages.map((p) => p.folio), ['A3']);
  assert.deepEqual([run.partial, run.jumpFolio, run.jumpInRun], [true, 'A11', false]);
});

test('A3 rebuilt alone says its continuations on A11 were not updated', () => {
  const run = id.planBuildRun(EDITION, isJump, ['A3']);
  const queue = [queued('Data center', 'A3', DATA), queued('October revenue', 'A3', REVENUE)];
  const lines = id.jumpRunNotes(run, 'A3', false, queue);
  assert.deepEqual(lines, [
    `JUMP NOT UPDATED — the rest of "DATA CENTER" (${DATA.length} characters) belongs on A11, which was not rebuilt. `
      + 'Rebuild All Pages, or use Capture and Drop Jump to replace it there.',
    `JUMP NOT UPDATED — the rest of "OCTOBER REVENUE" (${REVENUE.length} characters) belongs on A11, which was not rebuilt. `
      + 'Rebuild All Pages, or use Capture and Drop Jump to replace it there.',
  ]);
  assert.equal(queue.length, 0, 'nothing in this run would pour them');
});

test('A11 rebuilt alone says it has no continuations, and where the old ones are', () => {
  const run = id.planBuildRun(EDITION, isJump, ['A11']);
  assert.deepEqual(id.jumpRunNotes(run, 'A11', true, []), [
    'JUMP PAGE REBUILT ON ITS OWN — A11 gets continuations only from pages rebuilt with it, so none are on it now. '
      + 'Rebuild All Pages to pour them all in; the ones it had are in its earlier versions on the website.',
  ]);
});

test('a full build, or an edition with no jump page, adds nothing', () => {
  const full = id.planBuildRun(EDITION, isJump);
  const queue = [queued('Data center', 'A3', DATA)];
  assert.deepEqual(id.jumpRunNotes(full, 'A3', false, queue), []);
  assert.equal(queue.length, 1, 'left for A11');
  assert.deepEqual(id.jumpRunNotes(full, 'A11', true, queue), []);
  const none = id.planBuildRun(EDITION, () => false, ['A3']);
  assert.deepEqual(id.jumpRunNotes(none, 'A3', false, []), []);
});

// ── Headlines ─────────────────────────────────────────────────────────

test('a headline longer than its frame is named in the build summary', async () => {
  const headline = 'Data center restrictions win overwhelming support in communities across 10 states';
  const head = labelled(fakeStory('', 53), 53, 'headline-1');
  const doc = fakeDoc('wv_EXT_121826_A3.indd', 'A3', []);
  fake.app = fakeApp([doc], doc, []);
  const summary = [];
  await id.placeStoryAsset({ allPageItems: [head] }, null,
    { id: 'Qi9', frameKey: 'story-1', headline }, {}, { folio: 'A3', diag: summary });
  assert.equal(head.parentStory.contents, headline);
  assert.deepEqual(summary, [`HEADLINE CUT OFF — "Data center restrictions win overwhelming support…" shows 53 of ${headline.length} characters in its frame on A3. Shorten it, or make the headline frame bigger.`]);
});

test('a headline that fits says nothing', async () => {
  const head = labelled(fakeStory('', 200), 200, 'headline-1');
  const doc = fakeDoc('wv_EXT_121826_A3.indd', 'A3', []);
  fake.app = fakeApp([doc], doc, []);
  const summary = [];
  await id.placeStoryAsset({ allPageItems: [head] }, null,
    { id: 'kXF', frameKey: 'story-1', headline: 'October revenue falls short' }, {}, { folio: 'A3', diag: summary });
  assert.deepEqual(summary, []);
});

// ── The panel's messages ──────────────────────────────────────────────

function budgetWith(idFake) {
  const store = createStore({
    user: { id: 'u' }, view: 'budget', activity: null, jumpSlug: 'JUMPTEST',
    edition: { id: 'e', siteId: 'et', editionDate: '2026-12-18' },
    budget: { styleMap: {}, assets: [{ id: 's1', headline: 'Council story' }] }, storyId: 's1',
  });
  const { run } = createActions({ store, log: { warn() {}, error() {} } });
  const budget = createBudget({
    store, run, id: idFake, fmt: {}, persist: {}, fail: (m) => Object.assign(new Error(m), { expected: true }),
    api: { recordPlacement: async () => ({}) },
  });
  return { store, budget };
}

const captured = {
  slug: 'JUMPTEST', sourcePage: '3', sourceFolio: 'A3', sourceDocName: 'a3.indd',
  overflowText: 'x'.repeat(2841), overflowChars: 2841, turnlinePlaced: true, turnlineFits: true,
};

test('the panel names the folios: "from A3", "now jumps A3 → A10"', async () => {
  const { store, budget } = budgetWith({
    captureSourceForJump: async () => captured,
    completeJumpToFrame: async () => ({ destPage: '10', destFolio: 'A10', patchedInDoc: 'a3.indd' }),
  });
  await budget.captureJump();
  assert.equal(store.state.message.kind, 'success');
  assert.match(store.state.message.text, /^Captured 2,841 characters from A3\./);
  await budget.completeJump();
  assert.equal(store.state.message.text, '“Council story” now jumps A3 → A10 as JUMPTEST.');
});

test('the panel warns when the jump line could not be made to show', async () => {
  const { store, budget } = budgetWith({ captureSourceForJump: async () => ({ ...captured, turnlineFits: false }) });
  await budget.captureJump();
  assert.equal(store.state.message.kind, 'warning');
  assert.match(store.state.message.details, /overset text on A3, so it will not print/);
});
