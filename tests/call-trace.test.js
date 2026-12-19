// Every call the panel makes into indesign.js is logged (call-trace.js).
//
// Two crashes after Place Classifieds on YBB (2026-12-19) came from a call
// the panel made into InDesign, and nothing said which. The log's last
// "name>" with no "name<" after it is that call. The timers' calls are
// logged only in the minutes after any other call, so the log stays short.
//
//   npm test

const test = require('node:test');
const assert = require('node:assert/strict');
const { traceCalls, QUIET, WATCH_MS } = require('../plugin/wvnews-print/call-trace.js');

function clock() {
  let t = 1000;
  return { now: () => t, tick: (ms) => { t += ms; } };
}

test('a call is logged going in and coming out, with its arguments described, not written out', () => {
  const lines = [];
  const c = clock();
  const id = traceCalls({
    placeMarketplaceBlock: (kind, items) => { c.tick(12); return { placed: items.length }; },
    CONTENT: 7,
  }, { log: (s) => lines.push(s), now: c.now });

  const r = id.placeMarketplaceBlock('classifieds', [{ text: 'secret listing' }, {}], null, { slug: 'https://x/y.pdf?token=abc' });
  assert.deepEqual(r, { placed: 2 });
  assert.equal(id.CONTENT, 7, 'a value is copied as it is');
  assert.deepEqual(lines, [
    '[wvnews-call] placeMarketplaceBlock> "classifieds", [2], null, {…}',
    '[wvnews-call] placeMarketplaceBlock< 12ms',
  ]);
});

test('a long string is cut at 40 characters', () => {
  const lines = [];
  const id = traceCalls({ open: () => null }, { log: (s) => lines.push(s) });
  id.open('x'.repeat(60));
  assert.equal(lines[0], `[wvnews-call] open> "${'x'.repeat(40)}…"`);
});

test('a call that throws, or a promise that rejects, is logged with its message and still fails', async () => {
  const lines = [];
  const id = traceCalls({
    boom: () => { throw new Error('Open a document first.'); },
    later: async () => { throw new Error('refused'); },
    fine: async () => 3,
  }, { log: (s) => lines.push(s), now: () => 0 });

  assert.throws(() => id.boom(), /Open a document first\./);
  await assert.rejects(id.later(), /refused/);
  assert.equal(await id.fine(), 3);
  assert.deepEqual(lines, [
    '[wvnews-call] boom> ',
    '[wvnews-call] boom! Open a document first. 0ms',
    '[wvnews-call] later> ',
    '[wvnews-call] later! refused 0ms',
    '[wvnews-call] fine> ',
    '[wvnews-call] fine< 0ms',
  ]);
});

test('the timers\' calls are logged only in the minutes after any other call', () => {
  const lines = [];
  const c = clock();
  const id = traceCalls({ uiBrightness: () => 1, placeMarketplaceBlock: () => ({}) }, { log: (s) => lines.push(s), now: c.now });

  id.uiBrightness();
  assert.equal(lines.length, 0, 'quiet on its own');

  id.placeMarketplaceBlock('classifieds', []);
  c.tick(WATCH_MS - 1);
  id.uiBrightness();
  assert.deepEqual(lines.slice(2), ['[wvnews-call] uiBrightness> ', '[wvnews-call] uiBrightness< 0ms']);

  c.tick(2);
  id.uiBrightness();
  assert.equal(lines.length, 4, 'quiet again once the window has passed');
});

test('the window runs from when a slow call ends, not when it started', async () => {
  const lines = [];
  const c = clock();
  const id = traceCalls({
    openDocumentNames: () => [],
    buildPages: async () => { c.tick(WATCH_MS * 2); },
  }, { log: (s) => lines.push(s), now: c.now });

  await id.buildPages();
  c.tick(1000);
  id.openDocumentNames();
  assert.equal(lines.at(-1), '[wvnews-call] openDocumentNames< 0ms');
});

test('the quiet calls are the ones the panel\'s timers make', () => {
  assert.deepEqual([...QUIET].sort(), [
    'activeDocument', 'findOpenDocByTempPath', 'openDocumentNames', 'readPageBytes', 'uiBrightness', 'verifyPlacedAssets',
  ]);
});

test('every function indesign.js exports is still there, traced', () => {
  const Module = require('node:module');
  const path = require('node:path');
  const PLUGIN = path.join(__dirname, '..', 'plugin', 'wvnews-print');
  const realLoad = Module._load;
  Module._load = function load(request, parent, ...rest) {
    if (request === 'indesign') return { app: null };
    if (request === 'uxp') return { storage: { formats: {}, localFileSystem: {} } };
    if (request === './api.js' && parent && parent.filename === path.join(PLUGIN, 'indesign.js')) return {};
    if (request === './auth.js') return { getAccessToken: async () => 'token' };
    return realLoad.call(this, request, parent, ...rest);
  };
  try {
    const real = require('../plugin/wvnews-print/indesign.js');
    const id = traceCalls(real, { log: () => {} });
    assert.deepEqual(Object.keys(id).sort(), Object.keys(real).sort());
    for (const k of Object.keys(real)) assert.equal(typeof id[k], typeof real[k], k);
    for (const k of QUIET) assert.equal(typeof real[k], 'function', `${k} is an indesign.js export`);
  } finally {
    Module._load = realLoad;
  }
});
