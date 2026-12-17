# Design: Open facing pages as one spread document

**Status:** Proposed. The InDesign spike ran on 2026-12-17: **go** (§5). Decisions in §2 need Michael's yes.
**Date:** 2026-12-17
**Owner:** Michael Greathouse
**Repos touched:** `mgreathouse-workbench/wvnewsplugin` only. The server stays as it is (one optional addition in §9).
**Target:** 0.4.0, **after** the Dec 26 launch, behind a Setup switch that is off by default.

---

## 1. What it does

On the Pages tab, a facing pair such as A2|A3 gets **Open Spread**. The plugin checks
out both pages, downloads both files, and opens **one** InDesign document with A2 on the
left and A3 on the right, touching at the gutter the way they do on the press. You work
across both pages in one window.

**Check In** on the spread splits it back into the two single-page files and checks each
one in as a new version.

On the website nothing changes. A2 and A3 are still two pages, with two files, two locks
and two version histories. The Page Grid, PDF output and anyone who opens A3 on its own
afterwards see an ordinary single page.

---

## 2. Decisions to confirm

| # | Question | Proposal | Why |
|---|----------|----------|-----|
| 1 | **Which pages pair?** | The Page Grid's rule (`facingUnits`, platform #266): an even page and the next odd page in the same section. A1 and a section's back page never pair; B1 doesn't face A12. | The panel and the grid agree on what a spread is. |
| 2 | **Where does a spread exist?** | Only in the plugin, while you hold it. The server keeps per-page files, locks and versions. | No server change. Nothing else in the system has to learn about spreads. |
| 3 | **How is a spread split back?** | Each page is rebuilt inside **its own pristine downloaded file**: the spread's page for it is duplicated in and the file's original page removed. Everything document-wide (styles, swatches, parents, section, text variables, labels, zero point, ruler origin) stays the original's. | A page file must never come back changed in ways nobody edited. The spike proved this exact on five pairs (§5). |
| 4 | **An item across the gutter?** | It goes into **both** page files. Each page shows its half; the rest hangs off the page edge and is cropped at output. Check-in lists these items in Details. | That's how a double truck prints, and nothing is lost. The split has to copy these items across itself: removing a page takes its items with it (§5.2). |
| 5 | **A story threaded from one page to the other?** | **Check-in is refused**, naming the story, until it is unthreaded. | A single-page file can't hold a thread to another page. Jumps already use turnlines. |
| 6 | **The partner page is locked by someone else?** | Open the free page on its own and say who has the other. Look at both locks **before** taking either. | The plugin can't release a lock without checking in a new version: breaking a lock is admin-only and plugin tokens get a 403. Taking A2 and then failing on A3 would leave A2 held for 90 minutes. |
| 7 | **Check-in order and failure** | Heartbeat both locks first. If either is gone, upload nothing. Then upload left, then right. | The only remaining failure is the second upload failing after the first landed. The message names which page is in, and the spread stays open with the work in it. |
| 8 | **Auto check-in on close?** | **Not in the first version.** A closed spread shows "Window closed · Check In". | Splitting means opening files in InDesign. Doing that from the 10-second background sweep is the riskiest part, so it comes later (open hidden, split, upload). |
| 9 | **Rollout** | 0.4.0 after Dec 26. Setup → "Open facing pages as spreads (beta)", off by default. | The Dec 26 www build stays 0.3.1 and can't be affected. |
| 10 | **What works inside a spread in the first version?** | Hand editing, check-in, and the placement features made page-aware in §6.3 (display ads, liners, Publish Ads, Refresh Artwork, labelled frames, the colour gate). **Paginate** and **Place snippet** say "Not available in a spread yet" until the §6.4 coordinate work is done. | Those two place at absolute coordinates and would land on the wrong page. Refusing is safe; fixing them is the biggest single piece of work. |
| 11 | **Build and Rebuild** | Never make spreads. A page is always built as its own file, as today. | The build path is untouched, and none of its `pages.item(0)` code has to change. |

---

## 3. The flow

### 3.1 Open Spread (A2|A3)

1. **Look before locking.** Refresh both pages' lock state (`listEditionPages`). If the
   partner is open by someone else, open the free page alone: "A3 is open by Brian, so A2
   opened on its own."
2. **Lock both.** `checkoutPage(A2)`, then `checkoutPage(A3)`. If A3 loses a race (423),
   keep A2 as an ordinary single-page checkout, open it alone, and say why.
3. **Download both** to their usual temp files (`wv_<ed>_A2.indd`, `wv_<ed>_A3.indd`).
   These stay **closed and untouched**: they are the pristine originals the split builds
   from.
4. **Assemble** the spread document at `wv_<ed>_A2-A3.indd`. These are the calls the
   spike (§5) proved:
   - copy the left original to that path and open it. Working from a copy keeps every
     style, swatch, parent, text variable and the zero point, which a new document loses;
   - tag each original's pasteboard items with their folio and position (§5.2);
   - set `facingPages = true` (the page files already have it, with A2 left-hand and A3
     right-hand, so nothing is mirrored) and duplicate the right original's spread in at
     the end;
   - the pages arrive on two spreads: set `allowPageShuffle = false` on the first and move
     page 2 after page 1. Each page keeps its own section, so A2 and A3 number themselves;
   - set the ruler origin to spread origin (§6.4);
   - replace the copied `wvnews-folio` label (it says A2) with
     `insertLabel('wvnews.spread', {editionId, folios, versions, assembledAt})`, so the
     panel recognises the spread after a reload and nothing reads it as A2.
5. **Record it.** Two page checkouts as today, each with `spread: 'A2-A3'`, plus a spreads
   map keyed `<editionId>::A2-A3` → `{ left, right, tempPath, fileName, files, versions, landed }`,
   persisted like `persist.checkouts`. The heartbeat is unchanged: it already renews every
   held page.

### 3.2 Working in the spread

Anything that acts on "the page" has to find **the page in view** (the layout window's
active page, or the selection's parent page) and map it to its folio through the spread
record. Today most of it takes the document's first page, or reads the folio from the file
name. §6 lists every place that has to change.

### 3.3 Check In Spread

1. **Save** the spread document. It stays on disk until both pages are in, so no failure
   loses work.
2. **Preflight.** A story whose frames sit on both pages → refuse (decision 5). Items
   across the gutter → listed for Details (decision 4).
3. **Split.** For each page:
   - copy the saved spread and, in the copy, remove the other page, along with the
     pasteboard items tagged for it;
   - open the page's pristine original without a window, duplicate the copy's spread into
     it, and remove the original's own page;
   - duplicate in the facing page's gutter items at the same position relative to this
     page, and clear the pasteboard tags;
   - save over the page's temp file and read the bytes.
4. **Heartbeat both.** If either lock is gone, stop before uploading anything. The spread
   is given up: the page whose lock is still good becomes an ordinary check-out holding
   its split half, so Check In on it sends the changes made in the spread. The close sweep
   leaves it alone; sending it is the operator's call.
5. **Upload** A2, then A3, each with the note "Checked in from spread A2–A3". Report
   "A2 → v7, A3 → v5".
6. **Close** the spread window, forget the records, delete the spread temp file.

### 3.4 Guards elsewhere

- **Check In on A2 or A3 alone:** refused with "A2 is part of spread A2–A3. Check in
  the spread."
- **Rebuild or Build Pages touching A2 or A3** while the spread is held: refused until the
  spread is checked in, or closed without saving.
- **Open or Show on A3** while the spread holds it: brings the spread window forward.
- **Panel reload:** the spread record is persisted, and the sweep recognises the spread
  window by its temp path.

---

## 4. Panel changes

- **Pages list:** rows grouped in facing pairs. The even page of a pair gets **Open
  Spread** beside Open, shown only when the Setup switch is on and both pages have files.
- **Checked out:** one row per spread, "A2–A3 · Spread · Open in InDesign · 74 min left",
  with Show and Check In.
- **Pages tab badge:** still counts pages, so a spread counts 2.
- **Setup:** "Open facing pages as spreads (beta)", off by default.

---

## 5. The spike: done 2026-12-17, go

**Script:** `dev/spike-spreads.jsx`. It is ExtendScript, which uses the same InDesign
object model as the plugin, and runs inside InDesign through `osascript` (usage is in its
header). It opens only copies, without windows, closes everything it opened, and returns
a JSON report. Nothing was locked or uploaded.

**Pages:** copies of five facing pairs the panel had downloaded:

- YBB 12-17 A2|A3 and A6|A7: ad wells with holding captions;
- EXT 12-18 A2|A3: 52 items on A2, including a group and a pasteboard item, plus linked
  ad artwork on A3;
- EXT 12-18 A4|A5: three linked ads on A4;
- EXT 12-18 A8|A9: 29 and 11 items.

### 5.1 Results

| Check | Result |
|---|---|
| **Assemble** | Both pages sit on one spread. Every item is at its page-relative position to 0.01pt. Parents, sides, margins and columns are unchanged. The folio lines read A2 and A3, because they are page-number markers on the parent and each page keeps its own section (checked in a rendered image of the spread). |
| **Round trip, no edits** | Exact on all five pairs, by either assembly method. Matches: every item's label, position and layer; page size, margins, columns, parent and side; section; zero point; ruler origin; layers; parents; style and swatch counts; text variables; `wvnews-folio` and `wvnews-edition-date`; links (all OK). |
| **Round trip, edits** | Each change lands on its own page: a moved ad, new text on the left page, and a story threaded within the right page (still threaded). Two boxes across the gutter land on both pages. A story threaded across the gutter is detected as a story whose frames sit on two pages. |
| **Timing** | Assembling takes 0.1–0.35s, and splitting 0.13–0.41s per page. The whole spike took 2–5s per pair: three assemblies, eight splits and the edits. |

### 5.2 What the spike changed in the design

1. **Assemble from a copy of the left original, not a new document.** A new document
   loses what the page files rely on:
   - styles: it kept 2 of 121 paragraph styles, 1 of 8 character styles and 4 of 26
     object styles;
   - 10 of 15 swatches;
   - all 24 text variables;
   - one of the three parents (it adds a default "A-Parent" instead);
   - the zero point, which drops from (18,18)pt to 0.

   Plugin actions inside the spread that apply a style, swatch or parent by name, or
   place at ruler coordinates, would behave differently there than in the page file.

   The copy keeps all of it. The worry behind the old decision 3, that converting would
   mirror margins and re-side parents, doesn't arise: the page files are already
   facing-pages documents, with A2 left-hand and A3 right-hand. The calls are in §3.1.
2. **Split by spread, not by item.** The per-item method failed:
   - it removed the original's items and duplicated the spread page's items in, which
     put the ad wells and their holding captions in twice;
   - removing one item could invalidate another.

   The method that proved exact is in §3.3: trim a copy of the spread to the one page,
   then duplicate that spread into the pristine original.
3. **Gutter items need an explicit copy.** Removing a page removes the items parented to
   it, so on its own the split leaves an item across the gutter only on the page that owns
   it. After the split, each page gets a duplicate of the facing page's gutter items.
   Proven: each page file had both test boxes, hanging off its trim on the gutter side.
4. **Pasteboard items need tags.** They belong to no page, so trimming a page never
   removes them: EXT A2's pasteboard item came back in A3 as well.
   - At assembly, each is tagged with its page and position:
     `insertLabel('wvnews.spread.pb', 'A2|x|y')`.
   - At the split, each page keeps its own tagged items, plus untagged ones on its side
     of the spine. Then the tags are cleared.

   InDesign keeps pasteboard items on the outside of the spread, so a page's pasteboard
   never lands on the facing page. Proven: items left and right of both pages came back to
   their own page at the same spot, with no tags left behind.
5. **A thread across the gutter must be refused, which confirms decision 5.** If it is
   not refused, the split puts the whole story into both page files (seen in the rendered
   pages). A thread within one page survives.

### 5.3 Not covered

- **The heaviest page.** None was downloaded (the classifieds page with 249 liners). Time
  one before shipping.
- **Other templates.** Only YBB and EXT were tested, and both have equal left and right
  margins. So were these not tried:
  - asymmetric margins;
  - text-variable instances in stories (no tested page has any).
- **Gutter complications:** groups or anchored objects across the gutter.
- **Comparing enums in ExtendScript.** `===` gave a wrong answer for `rulerOrigin`.
  Reading the value with `String()` was reliable. Worth remembering when the UXP code
  compares enums.

---

## 6. One-page-per-file assumptions to fix

From a read-only audit of the plugin on 2026-12-17 (`main` at 0.3.1). Line numbers are
`indesign.js` unless a file is named.

Three facts frame everything below:

- **Nothing in the plugin makes a multi-page document.** It has no `pages.add`, no
  `spreads.add` and no cross-document `duplicate`. Assembly and split are new code.
- **The plugin never sets the ruler origin, zero point or facing pages.** All three come
  from the template. Templates already have offset zero points (ET's −0.25in bleed).
  Every page file the spike opened (YBB and EXT) is a facing-pages document with
  page-origin rulers and its zero point at the margin.
- **A page document is known only by its file name** (`wv_<edition>_<folio>.indd`,
  :5328) and one document label, `wvnews-folio` (:3076).

### 6.1 One helper most of this hangs on

Add `pageContext()` → `{ doc, page, folio, spread }`:

- **`page`:** the selection's parent page if something on a page is selected, otherwise
  the layout window's active page.
- **`folio`:** in a spread document, read from its `wvnews.spread` label by the page's
  index; otherwise today's `wvnews-folio` label.

Every caller that now uses `win.activePage || doc.pages.item(0)` or `activeDocFolio()`
switches to it. The folio it returns, not InDesign's page name ("3"), is what gets
recorded as `pageAssignment`.

### 6.2 Finding a page's window: must change, or work is lost

| Where | Today | In a spread |
|---|---|---|
| `checkinRecord` (pages.js:182) | No window found → upload the folio's temp file and forget the lock | **Would upload the untouched download and release the lock while the edits sit in the spread.** The most dangerous one: route it to Check In Spread. |
| `saveAndReadPageBytes` (:5570) | Saves the doc, then reads the folio's own file | Saves the spread but reads a stale single-page file |
| `sweep` (pages.js:476) | No window for the temp path → "closed" | Both folios look closed. Skip records that belong to a spread. |
| `findOpenDocByTempPath` (:5498), `bringPageToFront` (:5521), `closeOpenPageDoc` (:5393), `activeDocIsPage` (:5361), `refreshOpenDocs` (pages.js:79), "Open in InDesign" (views/pages.js:50) | Match the folio's file name | Miss the spread window. Add one lookup, `docForFolio(editionId, folio)`, that checks the spread record first. |
| `ensureFront` (pages.js:159), used by Paginate | Front document isn't A3 → check out and open A3 | Would download a second copy of A3 over its temp file. Must recognise the spread. |
| `closeForBuild` / `retireSuperseded` (pages.js:270-297) | Close the page's window before a build | Can't find the spread, so a rebuilt page would later be overwritten by the spread's check-in. Guarded per §3.4. |
| Placement records' `documentName` (budget.js:125, 165) | The page's file name | The spread's name, which `verifyPlacedAssets` can't find after the split. Record the page's own file name instead. |

### 6.3 Acting on the right half of the spread

- **Pick the active page, or page 1.** `placeTemplate` (:156), `placeAdSized` (:4501),
  `placeMarketplaceBlock` (:959), `placeAndBindStoryBlock` (:2351) and
  `placeSnippetIntoActiveDoc` (:3137) should use `pageContext().page`.
- **Search the page and the whole spread.** In a spread these reach the facing page:
  - `flowFullStoryIntoLabelledFrames` (:196) would fill matching labelled frames on
    **both** pages;
  - Publish Ads (`placedAdOrderIdsOnActivePage`, :4552) would publish **both** pages'
    ads;
  - Refresh Artwork (:4597) would refresh both and record every ad under one folio;
  - `frameOnSpread` (:135) and the photo-caption lookup (:1154) pick whichever matching
    label they meet first.

  In a spread document, search only the page, plus spread items whose `parentPage` is
  that page.
- **Take the folio from the document label.** The colour gate (marketplace.js:124) would
  check a colour ad on A3 against A2's colour. Classifieds' printed record
  (marketplace.js:54) and Refresh Artwork's `pageAssignment` (pages.js:385) would record
  the wrong page. All three should use `pageContext().folio`.

### 6.4 Coordinates on the right-hand page

The page files use **page-origin** rulers, and the plugin never changes that. The spike
measured what that means once two pages share a spread:

| Ruler origin in the spread | A ruler coordinate (`[72, 72]` on A3) | `page.bounds` + 72 on A3 |
|---|---|---|
| Page origin, as the files have it | Lands on A3, 72pt past the zero point, as in the page file | Lands one page width out, on the pasteboard |
| Spread origin | Lands on **A2** | Lands on A3, exactly |

Under page origin, an item's coordinates are relative to its own page, but `page.bounds`
still gives the right page's position in the spread. In a one-page file the two agree,
which is why nothing breaks today.

**Every placement path in the first version adds `page.bounds` before placing:**
`liveAreaOrigin`, `adSlotBounds`, `placeAdSized`, the legals cursors and the content-block
frames. So assembly sets the spread document to spread origin, and those paths work
unchanged. The split page files keep page origin (checked).

**The paths that place at ruler coordinates are the ones decision 10 refuses for now:**

- auto-paginate anchors from the layout JSON's `bounds_pts` (:2255);
- snippet placement x (:3507);
- the snippet "original location" mode (:3179). `recentreIfPageWidthOff` (:3283) only
  corrects in one direction;
- the margin fallback `[mp.left, mp.top]` (:3217).

When they come into spreads (step 7), each adds the page's offset in the spread to x:
`page.bounds[1] − spread.pages[0].bounds[1]`. `page.place()` of a snippet already lands on
the page it is called on, under either origin.

**Overflow frames also march across the gutter onto the facing page:** `fitOrThread`
(:906-919), and legals stacking leftwards from the right margin (:1010).

**Margins:** the page files are already facing-pages documents, each page on its own side,
so assembling flips nothing. Margins and columns matched, in the spread and after the
split, on all five pairs. Every pair has equal left and right margins, so asymmetric
margins are still untested.

### 6.5 Values that belong to the whole document

The `folio` and dateline text variables are document-wide (`stampFolio`, :3034). The
spike found **no story on any tested page that uses them**:

- the folio lines are page-number markers on the "B-Inside Pages" parent, with section
  marker "A";
- each page keeps its own section in the spread, so the spread shows A2 and A3 correctly.

The copy of the left original carries the left page's variable values. Nothing on these
templates displays them, and the split files keep their own. Keep `stampFolio` out of
spread documents, and recheck on other editions' templates (§5.3).

### 6.6 What does not change

- **Build and Rebuild stay one document per folio** (`buildEditionPages`, :5216). The build
  helpers that use `pages.item(0)` (:2950, 3062, 4972, 5240 and the label lookups at
  :3874-4955) never see a spread document.
- **The heartbeat** is already per folio.
- **Section headers and jumps** already take the page from the selection. Jumps record
  InDesign's page name, which should become the folio via `pageContext()`.

---

## 7. Tests

**Node (`npm test`), with the usual stubs for `indesign` and `uxp`:**

- **Pairing:** port `facingUnits` into `plugin/wvnews-print/spread-pairs.js`, with the
  platform's cases: A1 alone on the right, A2|A3, a 12-pager's A12 alone on the left, B1 a
  new front, a missing partner, an unreadable folio.
- **Records:** Open Spread falls back to one page when the partner is locked (look-first,
  and a 423 race). Check In refuses one page of a spread. Check-in runs heartbeat, then
  left, then right. A partial failure names the page that landed. A reload restores the
  spread record. The sweep skips spreads.
- **Structure:** the new module is required only from `app.js`, per the rule in that
  file's header.

**InDesign:** run `dev/spike-spreads.jsx` on copies of a pair before every release that
touches spreads. Every round-trip line must read missing 0 and extra 0, with nothing
different.

---

## 8. Sequencing

1. **Spike:** done 2026-12-17, **go** (§5). It settled the assembly method, the split
   method, gutter and pasteboard handling, and the ruler origin (§6.4).
2. **Pairing module** and its tests: done (`spread-pairs.js`).
3. **Open and check in.** Ships as one, because §6.2 is where work gets lost.
   - **3a, done:** `features/pages.js`: `openSpread`, `checkinSpread`, the spread record,
     and all of §6.2 and the guards in §3.4 that live in the panel, with
     `tests/spreads.test.js`. The InDesign calls are fakes there; the interface is in the
     comment above `openSpread`.
   - **3b:** `indesign.js`: `assembleSpread` and `splitSpread` to that interface, from the
     spike, with the gutter copy and pasteboard tags of §5.2.
4. **`pageContext()`** and the §6.3 call sites, plus the decision-10 refusals for
   Paginate and Place snippet.
5. **`views/pages.js`** and the Setup switch.
6. **Staging test** on YBB (a tab) and a broadsheet edition, then the 0.4.0 build.
7. **Later:** the §6.4 coordinate work to bring Paginate and Place snippet into spreads,
   and auto check-in for spreads (decision 8).

Steps 1–6 are several working sessions, not one. Step 3 is the largest and riskiest.

---

## 9. Open questions

- **Optional server addition:** a "release my own lock" endpoint (holder only, no new
  version) would make every fallback in decision 6 clean. It isn't needed for the first
  version.
- **Unnatural spreads:** does anyone need a spread that isn't a natural pair, such as a
  back page facing the next section's front? Proposed: no. A tab's centre spread (A6|A7 of
  a 12-pager) is already a natural pair.
- **One sheet for a double truck:** does the printer want a single two-page PDF for a
  double truck? Out of scope here; page files stay single.
