// Check-in of a page file bigger than the website takes in one request.
//
// Every request to the website goes through Vercel, which refuses a body over
// 4.5 MB with HTTP 413: A3 of the Dec 24 YBB could not be checked in
// (2026-12-21). A page over 4 MB now goes straight to Cloud Storage with a
// signed URL from the website, and check-in names it. A smaller page goes as
// it always has; so does a big one while the website has no upload-url yet.
//
//   npm test

const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const Module = require('node:module');

const PLUGIN = path.join(__dirname, '..', 'plugin', 'wvnews-print');
const realLoad = Module._load;
Module._load = function load(request, parent, ...rest) {
  if (request === './auth.js' && parent && parent.filename === path.join(PLUGIN, 'api.js')) {
    return { getAccessToken: async () => 'token' };
  }
  return realLoad.call(this, request, parent, ...rest);
};
const { checkinPage } = require('../plugin/wvnews-print/api.js');
const { CONFIG } = require('../plugin/wvnews-print/config.js');

const MB = 1024 * 1024;
const PAGE = `/api/print/editions/YBB_122426/pages/A3`;
const SIGNED = 'https://storage.googleapis.com/bucket/pages/YBB_122426/A3/checkin-0123456789abcdef.indd?X-Goog-Signature=abc';
const PATH = 'pages/YBB_122426/A3/checkin-0123456789abcdef.indd';

// A fake fetch: `routes` answers by "METHOD path"; every call is recorded.
function fakeFetch(t, routes) {
  const calls = [];
  const was = global.fetch;
  global.fetch = async (url, init = {}) => {
    const where = url.startsWith(CONFIG.SERVER_BASE) ? url.slice(CONFIG.SERVER_BASE.length) : url;
    const key = `${init.method || 'GET'} ${where}`;
    calls.push({ key, init });
    const answer = routes[key];
    if (!answer) return new Response(JSON.stringify({ error: 'Not found' }), { status: 404 });
    const [status, body] = answer;
    return new Response(body == null ? '' : JSON.stringify(body), { status });
  };
  t.after(() => { global.fetch = was; });
  return calls;
}

const page = { page: { folio: 'A3', currentVersion: 7, lock: null } };

test('a page under 4 MB is sent in the check-in request, as before', async (t) => {
  const calls = fakeFetch(t, { [`POST ${PAGE}/checkin`]: [200, page] });
  const r = await checkinPage({ editionId: 'YBB_122426', folio: 'A3', bytes: new ArrayBuffer(3 * MB) });
  assert.deepEqual(r, page);
  assert.deepEqual(calls.map((c) => c.key), [`POST ${PAGE}/checkin`]);
  assert.ok(calls[0].init.body instanceof FormData);
});

test('a bigger page goes to storage, then check-in names it', async (t) => {
  const calls = fakeFetch(t, {
    [`POST ${PAGE}/upload-url`]: [200, { uploadUrl: SIGNED, storagePath: PATH, contentType: 'application/octet-stream' }],
    [`PUT ${SIGNED}`]: [200, null],
    [`POST ${PAGE}/checkin`]: [200, page],
  });
  const bytes = new ArrayBuffer(6 * MB);
  const r = await checkinPage({ editionId: 'YBB_122426', folio: 'A3', bytes, note: 'liners', keepLock: false });
  assert.deepEqual(r, page);
  assert.deepEqual(calls.map((c) => c.key), [`POST ${PAGE}/upload-url`, `PUT ${SIGNED}`, `POST ${PAGE}/checkin`]);
  assert.equal(calls[1].init.body, bytes, 'the file itself goes to storage');
  assert.equal(calls[1].init.headers['Content-Type'], 'application/octet-stream');
  assert.equal(calls[1].init.headers.Authorization, undefined, 'the sign-in token does not go to storage');
  assert.deepEqual(JSON.parse(calls[2].init.body), { storagePath: PATH, note: 'liners', keepLock: false });
  assert.equal(calls[2].init.headers['Content-Type'], 'application/json');
});

test('while the website has no upload-url, a big page goes the old way and says why it is refused', async (t) => {
  const was = global.fetch;
  const calls = [];
  global.fetch = async (url, init = {}) => {
    calls.push(`${init.method} ${url.slice(CONFIG.SERVER_BASE.length)}`);
    if (url.endsWith('/upload-url')) return new Response('', { status: 404 });
    return new Response('Request Entity Too Large', { status: 413 });
  };
  t.after(() => { global.fetch = was; });
  await assert.rejects(
    checkinPage({ editionId: 'YBB_122426', folio: 'A3', bytes: new ArrayBuffer(Math.round(5.2 * MB)) }),
    (err) => {
      assert.equal(err.statusCode, 413);
      assert.equal(err.message, 'A3 is 5.2 MB, more than the website takes in one request (4.5 MB). Nothing of A3 was saved.');
      return true;
    },
  );
  assert.deepEqual(calls, [`POST ${PAGE}/upload-url`, `POST ${PAGE}/checkin`]);
});

test('a failed upload to storage stops before check-in', async (t) => {
  const calls = fakeFetch(t, {
    [`POST ${PAGE}/upload-url`]: [200, { uploadUrl: SIGNED, storagePath: PATH }],
    [`PUT ${SIGNED}`]: [403, { error: 'SignatureDoesNotMatch' }],
  });
  await assert.rejects(
    checkinPage({ editionId: 'YBB_122426', folio: 'A3', bytes: new ArrayBuffer(6 * MB) }),
    /The upload of A3 to cloud storage failed: HTTP 403/,
  );
  assert.deepEqual(calls.map((c) => c.key), [`POST ${PAGE}/upload-url`, `PUT ${SIGNED}`]);
});

test('a lock lost before the upload is reported as check-in always reported it', async (t) => {
  fakeFetch(t, { [`POST ${PAGE}/upload-url`]: [423, { error: 'You do not hold this lock — re-check-out the page first.' }] });
  await assert.rejects(
    checkinPage({ editionId: 'YBB_122426', folio: 'A3', bytes: new ArrayBuffer(6 * MB) }),
    (err) => { assert.equal(err.statusCode, 423); return true; },
  );
});

test('an upload address on a host the plugin does not trust is refused, and nothing is sent', async (t) => {
  const calls = fakeFetch(t, {
    [`POST ${PAGE}/upload-url`]: [200, { uploadUrl: 'https://example.com/put', storagePath: PATH }],
  });
  await assert.rejects(
    checkinPage({ editionId: 'YBB_122426', folio: 'A3', bytes: new ArrayBuffer(6 * MB) }),
    /did not give a usable upload address/,
  );
  assert.deepEqual(calls.map((c) => c.key), [`POST ${PAGE}/upload-url`]);
});
