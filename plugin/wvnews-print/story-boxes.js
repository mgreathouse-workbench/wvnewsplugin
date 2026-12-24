// Numbers and geometry for the boxes a story is built from. No InDesign in
// here, so it can be tested on its own; indesign.js does the drawing.
// Everything is in points; bounds are InDesign's [top, left, bottom, right].

// How far text keeps from each kind of box: [top, left, bottom, right]. These
// are old Blox's numbers, read off its story blocks (assets/snippets/
// story-blocks). A photo holds nothing off at its sides, a mug does
// (Michael, 2026-12-24).
const STORY_WRAP = {
  kicker:   [0, 0, 0, 0],
  headline: [0, 0, 0, 0],
  deck:     [0, 0, 0, 0],
  photo:    [0, 0, 3, 0],
  caption:  [0, 0, 12, 0],   // the cutline and credit box
  turnline: [4, 0, 0, 0],    // "See COUNCIL, A4": ours, Blox had it in the text
};

const GUTTER_PT = 9;
const COLUMN_PT = 118.5;     // one broadsheet column

// Columns for a body box drawn by hand, from its width.
function columnsForWidth(widthPt) {
  return Math.max(1, Math.floor(widthPt / 130) + 1);
}

// A photo's height in a box: its own shape at full width, but never more than
// half the box. 2:3 when its size is not known.
function photoHeight(photo, width, height) {
  const w = Number(photo && photo.width) || 0;
  const h = Number(photo && photo.height) || 0;
  return Math.min(width * (w > 0 && h > 0 ? h / w : 0.66), height * 0.5);
}

// The columns inside a page's margins: [[left, right], …].
function pageColumns({ left, right, columnCount = 1, gutter = GUTTER_PT }) {
  const width = right - left;
  let n = columnCount;
  let g = gutter;
  if (!(n > 1)) { g = GUTTER_PT; n = Math.max(1, Math.round((width + g) / (COLUMN_PT + g))); }
  const w = (width - g * (n - 1)) / n;
  return Array.from({ length: n }, (_, i) => [left + i * (w + g), left + i * (w + g) + w]);
}

// The largest empty box on a page that is whole columns wide, or null.
//   area       { top, bottom } of the space inside the margins
//   columns    from pageColumns
//   obstacles  bounds of everything already there
//   pad        space to leave above and below an obstacle
//   minHeight  shorter gaps are not worth a jump
function largestOpenBox({ top, bottom, columns, obstacles, pad = 12, minHeight = 72 }) {
  let best = null;
  let bestSize = 0;
  for (let a = 0; a < columns.length; a++) {
    for (let b = a; b < columns.length; b++) {
      const left = columns[a][0];
      const right = columns[b][1];
      const inWay = obstacles
        .filter((o) => o[1] < right - 2 && o[3] > left + 2 && o[2] + pad > top && o[0] - pad < bottom)
        .sort((p, q) => p[0] - q[0]);
      let y = top;
      const consider = (end) => {
        const size = (end - y) * (right - left);
        if (end - y >= minHeight && size > bestSize + 0.01) { best = [y, left, end, right]; bestSize = size; }
      };
      for (const o of inWay) {
        consider(Math.min(bottom, o[0] - pad));
        y = Math.max(y, o[2] + pad);
      }
      consider(bottom);
    }
  }
  return best;
}

module.exports = { STORY_WRAP, columnsForWidth, photoHeight, pageColumns, largestOpenBox };
