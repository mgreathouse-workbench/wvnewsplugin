// Paginate's arrangements, measured from printed pages (page-layouts.js and
// assets/layouts/exponent-daily/pages.json).
//
//   npm test

const test = require('node:test');
const assert = require('node:assert/strict');
const { pageKind, openBand, planPage, matchStories } = require('../plugin/wvnews-print/page-layouts.js');
const { pages, gapPt } = require('../plugin/wvnews-print/assets/layouts/exponent-daily/pages.json');

const AREA = { top: 18, bottom: 1510, left: 18, right: 774 };
const section = (letter, n) => Array.from({ length: n }, (_, i) => `${letter}${i + 1}`);
const touching = (a, b, room = 0) => a[0] < b[2] + room && b[0] < a[2] + room && a[1] < b[3] && b[1] < a[3];
const AD = { bottom: [1100, 18, 1510, 774], quarter: [900, 400, 1510, 774], banner: [18, 18, 300, 774] };

function check(boxes, obstacles, what) {
  for (const [i, a] of boxes.entries()) {
    assert.ok(a.bounds[1] >= 17.9 && a.bounds[3] <= 774.1, `${what}: ${a.id} leaves the margins: ${a.bounds}`);
    assert.ok(a.bounds[2] - a.bounds[0] >= 100, `${what}: ${a.id} is only ${a.bounds[2] - a.bounds[0]} deep`);
    for (const b of boxes.slice(i + 1)) assert.ok(!touching(a.bounds, b.bounds), `${what}: ${a.id} overlaps ${b.id}`);
    for (const o of obstacles) assert.ok(!touching(a.bounds, o, gapPt - 0.1), `${what}: ${a.id} is on something already there: ${a.bounds} / ${o}`);
  }
}

test('no box overlaps another or anything on the page, whatever is there', () => {
  for (const [kind, page] of Object.entries(pages)) {
    for (let count = 1; count <= 8; count++) {
      for (const names of [[], ['bottom'], ['quarter'], ['banner'], ['banner', 'quarter']]) {
        const obstacles = names.map((n) => AD[n]);
        const what = `${kind}, ${count} stories, ${names.join('+') || 'empty'}`;
        const plan = planPage({ page, count, under: !!page.under, area: AREA, obstacles, gap: gapPt });
        check(plan.under ? [...plan.boxes, plan.under] : plan.boxes, obstacles, what);
        assert.equal(plan.boxes.length + plan.noRoom, count, what);
        if (!names.length) assert.equal(plan.noRoom, 0, `${what}: no room on an empty page`);
        else assert.ok(plan.boxes.length >= Math.min(count, 2), `${what}: only ${plan.boxes.length}`);
      }
    }
  }
});

test('an empty front page comes out as printed: three across, twice', () => {
  const { boxes } = planPage({ page: pages.front, count: 6, area: AREA, gap: gapPt });
  const by = Object.fromEntries(boxes.map((b) => [b.id, b]));
  assert.deepEqual(by.center.bounds.map(Math.round), [225, 209, 903, 583]);
  assert.deepEqual([by.left.bounds[1], by.left.bounds[3]].map(Math.round), [18, 200]);
  assert.deepEqual([by.right.bounds[1], by.right.bounds[3]].map(Math.round), [592, 774]);
  assert.deepEqual([by.left.columns, by.center.columns], [1, 3]);
});

test('stories fill the space above an ad, not under it', () => {
  const { boxes } = planPage({ page: pages.inside, count: 3, area: AREA, obstacles: [AD.bottom], gap: gapPt });
  assert.equal(boxes.length, 3);
  assert.equal(Math.max(...boxes.map((b) => b.bounds[2])), 1088);
  assert.equal(Math.min(...boxes.map((b) => b.bounds[0])), 41);
});

test('beside a half-page ad, the last story starts right under the one above', () => {
  const { boxes } = planPage({ page: pages.inside, count: 3, area: AREA, obstacles: [AD.quarter], gap: gapPt });
  const by = Object.fromEntries(boxes.map((b) => [b.id, b.bounds]));
  assert.equal(by.third[0], by.second[2] + gapPt);
  assert.ok(by.third[3] < 400);
});

test('with stories still to come, the other places stay open', () => {
  const three = planPage({ page: pages.front, count: 3, area: AREA, gap: gapPt }).boxes;
  const six = planPage({ page: pages.front, count: 6, area: AREA, gap: gapPt }).boxes;
  assert.deepEqual(three, six.slice(0, 3));
});

test('A2 keeps out of the staff column and Today in History', () => {
  for (const count of [1, 2, 3]) {
    for (const b of planPage({ page: pages.a2, count, area: AREA, gap: gapPt }).boxes) {
      assert.deepEqual([b.bounds[1], b.bounds[3]], [145.5, 646.5]);
    }
  }
});

test('a border round the whole page is not in the way', () => {
  const { boxes } = planPage({ page: pages.inside, count: 2, area: AREA, obstacles: [[10, 10, 1520, 782]], gap: gapPt });
  assert.equal(boxes.length, 2);
});

test('a full page has no room, and says for how many', () => {
  assert.equal(openBand({ ...AREA, obstacles: [[0, 0, 1600, 500]], gap: 12 }), null);
  const r = planPage({ page: pages.inside, count: 2, area: AREA, obstacles: [[41, 18, 1505, 760]], gap: gapPt });
  assert.deepEqual(r, { boxes: [], noRoom: 2, under: null });
});

test('Opinion and markets move with the length of the A section', () => {
  for (const n of [8, 10, 12]) {
    const f = [...section('A', n), ...section('B', 8)];
    assert.equal(pageKind(`A${n - 2}`, f), 'opinion');
    assert.equal(pageKind(`A${n - 1}`, f), 'markets');
    assert.equal(pageKind(`A${n}`, f), 'inside');
  }
  const weekend = ['A', 'B', 'C', 'D'].flatMap((l) => section(l, 10));
  assert.equal(pageKind('A8', weekend), 'inside');
  assert.equal(pageKind('A01', weekend), 'front');
  assert.equal(pageKind('A2', []), 'a2');
  assert.equal(pageKind('B1', weekend), 'sports-front');
  assert.equal(pageKind('B3', weekend), 'inside');
  assert.equal(pageKind('', []), 'inside');
});

test('the big photo box takes a leading story that has a photo', () => {
  const boxes = [{ id: 'center', photo: 'top', columns: 3 }, { id: 'right', photo: 'top', columns: 1 }];
  const pic = { url: 'https://x.test/p.jpg' };
  const ids = (s) => matchStories(s, boxes).pairs.map((p) => p.story.id);
  assert.deepEqual(ids([{ id: 1 }, { id: 2, photo: pic }, { id: 3 }]), [2, 1]);
  assert.deepEqual(ids([{ id: 1 }, { id: 2 }]), [1, 2]);
  assert.deepEqual(ids([{ id: 1 }, { id: 2 }, { id: 3 }, { id: 4, photo: pic }]), [1, 2]);
  assert.deepEqual(matchStories([{ id: 1 }, { id: 2 }, { id: 3 }], boxes).left.map((s) => s.id), [3]);
});

test('the calendar goes under A2\'s stories, across to the right margin', () => {
  const { boxes, under } = planPage({ page: pages.a2, count: 3, under: true, area: AREA, gap: gapPt });
  assert.equal(boxes.length, 3);
  assert.deepEqual([under.id, under.columns, under.bounds[1], under.bounds[3]], ['calendar', 5, 145.5, 774]);
  assert.equal(under.bounds[0], Math.max(...boxes.map((b) => b.bounds[2])) + gapPt);
  assert.equal(under.bounds[2], AREA.bottom);
  assert.ok(new RegExp(pages.a2.under.headline, 'i').test('Calendar of Events for Friday'));
  assert.ok(!new RegExp(pages.a2.under.headline, 'i').test('Council sets calendar of events'));
});

test('stories that will not stack above an ad go two across', () => {
  const ad = [420, 18, 1510, 774];
  const { boxes, noRoom } = planPage({ page: pages.inside, count: 5, area: AREA, obstacles: [ad], gap: gapPt });
  check(boxes, [ad], 'shallow page');
  assert.equal(noRoom, 0);
  assert.deepEqual(boxes.map((b) => b.columns), [6, 3, 3, 3, 3]);
});
