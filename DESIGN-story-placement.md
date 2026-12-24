# Build plan: story boxes, jumps and page layouts

**Status:** Phases 1 to 3 built on `feat/story-boxes-and-jumps`, not released. Phases 4 and 5 not started.
**Date:** 2026-12-24
**Owner:** Michael Greathouse
**Repos touched:** `wvnewsplugin` (all phases), `wvnews-platform` (phase 4, local editorial flag)

Section 2 describes the code at 0.4.7, before this work.

`dev/check-story-boxes.mjs` checks phases 1 to 3 in InDesign 2025, on the Exponent Telegram
template. Still to do by hand on staging: a real Build, a rebuild, and changing a built page's
snippet.

## 1. Decisions

Michael agreed to these on 2026-12-24.

| # | Question | Decision |
|---|---|---|
| 1 | Do mugs lose their side wrap too? | No. Mugs keep 9 pt on the sides. Only regular photos have none. |
| 2 | Where does Drop Jump draw its box? | In the largest open space on the page. The artist resizes it from there. |
| 3 | How does the plugin know a local editorial? | Someone marks the story as one. |
| 4 | Which papers do we study first? | The Exponent Telegram, then the others. |

## 2. How stories get on a page today

There are three separate routes, and they do not agree with each other:

| Route | Code (`plugin/wvnews-print/indesign.js`) | Byline | Credit | Headline and body |
|---|---|---|---|---|
| **Draw a box** and place a story | `placeStoryIntoSelectedFrame` | In the body; unstyled if the style map has no byline entry | Own box | Body starts below the headline |
| **Auto-paginate** | `placeAndBindStoryBlock` | Only on blocks with a mug, in the mug's name line | Dropped | Comes from the old Blox block |
| **Build Pages** | `placeStoryAsset` | Own box, or in the body | Combined if the snippet has `imagecaption` | Separate boxes, or everything in one `story-N` box |

The main idea of this plan is **one shared story builder** that all three routes use, so a fix is
made once.

## 3. Phases

Each phase is its own pull request and release.

### Phase 1: Story boxes

**1a. Shared builder.** New function `layoutStoryBoxes`: takes a
rectangle and a story, and draws the finished boxes. Move the drawing code out of
`placeStoryIntoSelectedFrame` into it, and have that function call it.

**1b. Headline and body.** The body box starts at the top of the headline box, and the headline's
wrap pushes the body text below it.
- Take the wrap **off** the body box. Today it has one, and once the boxes overlap it would push
  the headline's own text away.
- Fit the headline box to its text, so the body starts right under the last headline line.
- The subhead works the same way.
- A photo stays above the headline for now. Phase 5 decides other photo positions.

**1c. Wrap sizes.** Replace the 6 pt on every side with the old Blox numbers, kept in one table.
`applyTextWrap` needs to take four sides. Ads keep their 12 pt.

| Box (pt) | Top | Left | Bottom | Right |
|---|---|---|---|---|
| Headline, subhead | 0 | 0 | 0 | 0 |
| Photo | 0 | 0 | 3 | 0 |
| Cutline and credit | 0 | 0 | 12 | 0 |
| Mug photo | 3 | 9 | 2 | 9 |
| Mug name | 0 | 9 | 9 | 9 |

Source: the old Blox blocks in `assets/snippets/story-blocks/`.

**1d. Cutline and credit in one box.** Use `flowCaptionCredit`, which Build already uses, in the
other two routes. A story with only a credit still gets the box. The credit is the top line,
above the cutline (Michael, 2026-12-24).

**1e. Byline.** One helper for all routes: first line `BY1 Byline 1`, the rest `BY2 Byline 2`,
using those names when the style map has none. In auto-paginate the byline goes at the top of the
body, and `nameline` stops being filled with it: that is the name under a mug, not the byline.

**Done when,** on one test page per route:
- the byline has the right styles, with and without a title
- body text starts under the headline in every column, for one- and three-line headlines
- cutline and credit share a box
- Text Wrap in InDesign shows the numbers above
- no story loses text

### Phase 2: Jumps

**2a. Jump tag in its own box.** "See SLUG, A4" goes in a small box labelled `turnlineFrame` at
the bottom of the story's last column, styled `JTL Jump Turnline`.
- Give the tag box a wrap so body text stops above it.
- Move the cut only as far as needed to make room. This replaces most of `fitJumpLine`.
- Change both the Budget tab's Capture (`captureSourceForJump`) and Build (`captureOverflow`).
- Drop Jump finds the tag by its text, so it should still fill in the page number. Confirm that,
  and that it still finds tags on pages captured before this change.
- Keep the tag **out** of the story's group so it can be moved on its own.

**2b. Drop Jump draws its own box.** With nothing selected:
- find the largest open rectangle on the page grid, avoiding ads, stories and page furniture
- draw a box there, whole columns wide, only as deep as the text needs
- fill it as Drop Jump does now: keyword, "Continued from", then the text
- if the text does not all fit, say how many characters are left over
- if there is no open space, say so and leave the captured jump waiting

Selecting a box first still works as it does today.

**Done when** a story jumps A3 to A10 without drawing a box, the tag moves by itself, the two
pieces add up to the whole story, and a Build with an automatic jump gives the same result.

### Phase 3: One box per story in snippets

A snippet carries one box per story, labelled `story-1`, `story-2` and so on. Build replaces each
with the finished boxes from the phase 1 builder.
- `story-N` boxes work today, but the whole story goes in as one text box (path B in
  `placeStoryAsset`). Change that path to call the builder.
- Snippets with separate `headline-1` / `body-1` boxes keep working, so nothing in the library has
  to change at once.
- New boxes are labelled by story number, so changing a page's snippet still keeps filled boxes
  (`holdsPlacedContent`) and jumps still find the body.
- Rebuilding a page must not leave doubled boxes.

**Done when** a test snippet with two `story-N` boxes builds two complete stories, one with a
photo and one without, and rebuilding and changing the snippet both come out clean.

### Phase 4: A2 and Opinion

**4a. A2.** Remove the photo block at the top. The repo's `a2.idms` has no picture box at the top,
only an empty one at the bottom left, so first download the A2 snippet Build really uses from the
website library. Then replace it there and update the repo copy.

**4b. Opinion.**
- *Website:* add a "Local editorial" checkbox to the story and send it with the story's print
  content. This has to be live before the plugin change is useful.
- *Plugin, with a local editorial:* its box goes top left, and the other stories fill the columns
  to its right.
- *Plugin, without one:* the story box runs all 6 columns.
- The old Blox page used a one-column editorial (about 128 pt wide). Start there.
- Leave room for the fixed pieces: masthead, letters policy and "Dear Congressman".

**Done when** Opinion builds correctly with and without a local editorial, and no story covers a
fixed piece.

### Phase 5: Paper review, then page layouts

**5a. Review past papers.** The Drive archive has one PDF per page: Exponent Telegram June 16 to
November 13, 2026, and Weston Democrat June 17 to November 11, 2026. Other papers' sources still
have to be found.
- Write a script that reads each page's text positions and finds headlines, columns, photos and
  ads. It only reads from Drive.
- Test it by hand on about 20 pages before trusting it on the rest.
- Group pages by story count (1 to 5) and page type: front, inside, opinion, sports.
- Report the most common layout for each group, with sample pages. Use the **most common** layout,
  not a mathematical average, which would match no real page.

**Done for the Exponent Telegram (2026-12-24):** 780 pages from 64 issues. Paginate uses the result, in
`assets/layouts/exponent-daily/pages.json`. Photos: inside pages run them 2 columns wide under the
headline at the right; only the front page's center story runs one on top. Still to do: the other
papers, and the same layouts as snippets for Build (5b).

**Michael picks the layouts from that report before any snippets are made.**

**5b. Make the snippets.** One each for 1, 2, 3, 4 and 5 stories, using the single boxes from
phase 3. Ads change the space on every page, so the boxes must shrink to what the ads leave.

**Done when** all five build on a page with ads and a page without.

## 4. Order

1 → 2 → 3 → 4 → 5. Phase 3 needs phase 1, and 5b needs phase 3.

These can start at any time, because they do not wait on the plugin work:
- 5a, the paper review
- 4a, the A2 fix
- the website checkbox in 4b

## 5. Checking each phase

- `npm test`, `npm run lint` and `npm run test:ui` pass.
- New unit tests for the wrap table, byline split, box positions and open-space finder.
- A real page in InDesign on the Mac, since the tests cannot check text wrap.
- One staging edition built, and built again.

## 6. Still to settle

- **Photo position:** above the headline (now) or beside the text (old Blox four-column block).
  Phase 5a should answer it.
- **Opinion editorial depth:** full column, or stop above "Dear Congressman" as the old page did.
- **Other papers:** where their past pages are stored.
