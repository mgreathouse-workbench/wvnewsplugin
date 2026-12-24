// Where Paginate puts a page's stories. No InDesign in here, so it can be
// tested on its own; indesign.js does the drawing. Bounds are InDesign's
// [top, left, bottom, right], in points.
//
// The arrangements are in assets/layouts/<paper>/pages.json. They were measured
// from printed pages (the file says which). They give shares of the open space,
// so a page with a deep ad gets the same arrangement in less room.
const { largestOpenBox } = require('./story-boxes.js');

const UNIT_PT = 127.5;    // one broadsheet column and its gutter
const GUTTER_PT = 9;
const MIN_HEIGHT_PT = 100;

const splitFolio = (folio) => {
  const m = /^([A-Z]+)0*(\d+)$/.exec(String(folio || '').trim().toUpperCase());
  return m ? { letter: m[1], n: Number(m[2]) } : null;
};

// Which arrangement a page uses. `folios` is every page in the edition: on a
// weekday the A section ends Opinion, markets, weather, whatever its length.
// The weekend paper has C and D sections and does not.
function pageKind(folio, folios = []) {
  const f = splitFolio(folio);
  if (!f) return 'inside';
  if (f.letter === 'B' && f.n === 1) return 'sports-front';
  if (f.letter !== 'A') return 'inside';
  if (f.n === 1) return 'front';
  if (f.n === 2) return 'a2';
  const all = folios.map(splitFolio).filter(Boolean);
  const last = Math.max(0, ...all.filter((p) => p.letter === 'A').map((p) => p.n));
  if (last >= 8 && !all.some((p) => p.letter === 'C')) {
    if (f.n === last - 2) return 'opinion';
    if (f.n === last - 1) return 'markets';
  }
  return 'inside';
}

// The arrangement for `count` stories: that one, else the next bigger, else
// the biggest there is.
function arrangementFor(page, count) {
  const sizes = Object.keys(page.stories).map(Number).sort((a, b) => a - b);
  const size = sizes.find((n) => n >= count) || sizes[sizes.length - 1];
  return { size, boxes: page.stories[size].boxes };
}

// The deepest stretch of a page where at least half of left..right is open.
function openBand({ top, bottom, left, right, obstacles, gap }) {
  const inWay = obstacles.filter((o) => o[3] > left + 2 && o[1] < right - 2 && o[2] > top && o[0] < bottom);
  const cuts = [...new Set([top, bottom, ...inWay.flatMap((o) => [o[0], o[2]])])]
    .filter((y) => y >= top && y <= bottom).sort((a, b) => a - b);
  const openAt = (y) => {
    let covered = 0, reach = left;
    for (const o of inWay.filter((b) => b[0] < y && b[2] > y).sort((a, b) => a[1] - b[1])) {
      const from = Math.max(reach, o[1]);
      const to = Math.min(right, o[3]);
      if (to > from) { covered += to - from; reach = to; }
    }
    return covered <= (right - left) / 2;
  };
  let best = null, start = null;
  for (let i = 0; i + 1 < cuts.length; i++) {
    if (!openAt((cuts[i] + cuts[i + 1]) / 2)) { start = null; continue; }
    if (start === null) start = cuts[i];
    if (!best || cuts[i + 1] - start > best[1] - best[0]) best = [start, cuts[i + 1]];
  }
  if (!best) return null;
  return [best[0] > top ? best[0] + gap : top, best[1] < bottom ? best[1] - gap : bottom];
}

// The boxes for `count` stories, most important first, each clear of
// everything already on the page and of the other boxes.
//   page       one entry of pages.json's `pages`
//   area       { top, bottom, left, right } inside the page's margins
//   pageTop    the page's top edge, which `usual` is measured from
//   obstacles  bounds of what is on the page
// → { boxes: [{ id, bounds, columns, photo, head }], noRoom: [id] }
function planPage({ page, count, area, pageTop = 0, obstacles = [], gap = 12 }) {
  const { size, boxes } = arrangementFor(page, count);
  const wanted = boxes.slice(0, count);
  const end = (page.usualBottom && page.usualBottom[size]) || page.usual[1];
  const top = Math.max(area.top, pageTop + page.usual[0]);
  const bottom = Math.min(area.bottom, pageTop + end);
  // A frame or background as big as the page is behind the stories, not in their way.
  const inWay = obstacles.filter((o) => !(o[0] <= top && o[2] >= bottom && o[1] <= area.left + 2 && o[3] >= area.right - 2));
  const x = (c) => area.left + c * UNIT_PT;
  const band = openBand({
    top, bottom, obstacles: inWay, gap,
    left: x(Math.min(...boxes.map((b) => b.cols[0]))),
    right: x(Math.max(...boxes.map((b) => b.cols[1]))) - GUTTER_PT,
  });
  const out = { boxes: [], noRoom: [] };
  for (const b of wanted) {
    const left = x(b.cols[0]);
    const right = x(b.cols[1]) - GUTTER_PT;
    const width = (right - left - GUTTER_PT * (b.text - 1)) / b.text;
    const bounds = band && largestOpenBox({
      top: band[0] + b.y[0] * (band[1] - band[0]) + (b.y[0] > 0 ? gap / 2 : 0),
      bottom: band[0] + b.y[1] * (band[1] - band[0]) - (b.y[1] < 1 ? gap / 2 : 0),
      columns: Array.from({ length: b.text }, (_, i) => [left + i * (width + GUTTER_PT), left + i * (width + GUTTER_PT) + width]),
      obstacles: inWay, pad: gap, minHeight: MIN_HEIGHT_PT,
    });
    if (!bounds) { out.noRoom.push(b.id); continue; }
    out.boxes.push({
      id: b.id, bounds, photo: b.photo || 'top', head: b.head,
      columns: Math.max(1, Math.round((bounds[3] - bounds[1] + GUTTER_PT) / (width + GUTTER_PT))),
    });
  }
  // An ad beside a box can leave a gap over or under its neighbour: close it.
  // Not on a page with stories still to come, whose places stay open.
  if (wanted.length === boxes.length) {
    for (const b of out.boxes) {
      const [top0, left, bottom0, right] = b.bounds;
      const beside = [...inWay, ...out.boxes.filter((o) => o !== b).map((o) => o.bounds)]
        .filter((o) => o[1] < right - 2 && o[3] > left + 2);
      b.bounds = [
        Math.min(top0, Math.max(band[0], ...beside.filter((o) => o[2] <= top0).map((o) => o[2] + gap))), left,
        Math.max(bottom0, Math.min(band[1], ...beside.filter((o) => o[0] >= bottom0).map((o) => o[0] - gap))), right,
      ];
    }
  }
  return out;
}

// Match stories (most important first) to boxes. A box made for a big photo
// takes the first of the top three stories that has one.
function matchStories(stories, boxes) {
  const left = stories.slice();
  const pairs = [];
  for (const box of boxes) {
    if (!left.length) break;
    const i = box.photo === 'top' && box.columns >= 2 ? left.slice(0, 3).findIndex((s) => s.photo && s.photo.url) : 0;
    pairs.push({ box, story: left.splice(Math.max(0, i), 1)[0] });
  }
  return { pairs, left };
}

module.exports = { pageKind, arrangementFor, openBand, planPage, matchStories };
