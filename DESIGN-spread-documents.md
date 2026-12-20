# Design: Open facing pages as one spread document

**Status:** Agreed. The InDesign spike ran on 2026-12-17: **go** (§5). Michael accepted all eleven decisions in §2 on 2026-12-17. Steps 1–7 are done (§8); step 8 is for after launch.
§10 adds **YBB as one document**, a run of every page of the edition. Its spike is a go too, and Michael accepted its decisions 12–16 on 2026-12-17. Step 3a's code already handles a run.
On 2026-12-18 Michael narrowed which pairs a newspaper opens as a spread: only a section's centre pages (decision 17). The same day he made YBB always open whole, switch or no switch (decision 18).
**Date:** 2026-12-17
**Owner:** Michael Greathouse
**Repos touched:** `mgreathouse-workbench/wvnewsplugin` only. The server stays as it is (one optional addition in §9).
**Target:** 0.4.2, **the Dec 26 launch build** (Michael, 2026-12-18: one plugin, with everything). It replaces 0.4.1, which lacked the YBB fixes of 2026-12-19 (classified boxes below the folio, banners sized to the column, ads wrapped 0.1667 in) and the call log. Since then, `main` has also had the page-in-view fix of 2026-12-20 (§3.2), so the Dec 26 build has it. 0.4.1 replaced 0.4.0, which shipped on 2026-12-18 without decision 18 and the step 7 fixes. Open Spread for newspapers is behind a Setup switch that is off by default.

---

## 1. What it does

On the Pages tab, a section's centre pair, such as A2|A3 of a 4-page section or A6|A7 of
a 12-page one, gets **Open Spread** (decision 17). The plugin checks out both pages,
downloads both files, and opens **one** InDesign document with the left page on the left
and the right page on the right, touching at the gutter the way they do on the press. You
work across both pages in one window. The examples below use A2|A3.

**Check In** on the spread splits it back into the two single-page files and checks each
one in as a new version.

On the website nothing changes. A2 and A3 are still two pages, with two files, two locks
and two version histories. The Page Grid, PDF output and anyone who opens A3 on its own
afterwards see an ordinary single page.

---

## 2. Decisions (all accepted by Michael, 2026-12-17)

| # | Question | Proposal | Why |
|---|----------|----------|-----|
| 1 | **Which pages pair?** | The Page Grid's rule (`facingUnits`, platform #266): an even page and the next odd page in the same section. A1 and a section's back page never pair; B1 doesn't face A12. | The panel and the grid agree on what a spread is. |
| 2 | **Where does a spread exist?** | Only in the plugin, while you hold it. The server keeps per-page files, locks and versions. | No server change. Nothing else in the system has to learn about spreads. |
| 3 | **How is a spread split back?** | Each page is rebuilt inside **its own pristine downloaded file**: the spread's page for it is duplicated in and the file's original page removed. Everything document-wide (styles, swatches, parents, section, text variables, labels, zero point, ruler origin) stays the original's. | A page file must never come back changed in ways nobody edited. The spike proved this exact on five pairs (§5). |
| 4 | **An item across the gutter?** | It goes into **both** page files. Each page shows its half; the rest hangs off the page edge and is cropped at output. Check-in lists these items in Details. | That's how a double truck prints, and nothing is lost. The split has to copy these items across itself: removing a page takes its items with it (§5.2). |
| 5 | **A story threaded from one page to the other?** | **Check-in is refused**, naming the story, until it is unthreaded. The one exception is YBB's liner story, which is cut at each page edge (§10, decision 15). | A single-page file can't hold a thread to another page. Jumps already use turnlines. |
| 6 | **The partner page is locked by someone else?** | Open the free page on its own and say who has the other. Look at both locks **before** taking either. | The plugin can't release a lock without checking in a new version: breaking a lock is admin-only and plugin tokens get a 403. Taking A2 and then failing on A3 would leave A2 held for 90 minutes. |
| 7 | **Check-in order and failure** | Heartbeat both locks first. If either is gone, upload nothing: the page still held is kept as its own check-out with its split half, and the operator sends it. Then upload left, then right. | The only remaining failure is the second upload failing after the first landed. The message names which page is in, and the spread stays open with the work in it. With a lock gone the pair can't be finished, so half a spread is never published without the operator choosing to. |
| 8 | **Auto check-in on close?** | **Not in the first version.** A closed spread shows "Window closed · Check In". | Splitting means opening files in InDesign. Doing that from the 10-second background sweep is the riskiest part, so it comes later (open hidden, split, upload). |
| 9 | **Rollout** | 0.4.0 after Dec 26. Setup → "Open facing pages as spreads (beta)", off by default. **Changed 2026-12-18:** the 0.4 line is the Dec 26 build, carrying this and every fix; there is no separate 0.3.x for launch. The switch stays, off by default, and since decision 18 it governs only Open Spread in newspapers. | The Dec 26 www build stays 0.3.1 and can't be affected. With the switch off the panel is as in 0.3.2, which step 6 checked. |
| 10 | **What works inside a spread in the first version?** | Hand editing, check-in, and the placement features made page-aware in §6.3 (display ads, liners, Publish Ads, Refresh Artwork, labelled frames, the colour gate). **Paginate** and **Place snippet** say "Not available in a spread yet" until the §6.4 coordinate work is done. | Those two place at absolute coordinates and would land on the wrong page. Refusing is safe; fixing them is the biggest single piece of work. |
| 11 | **Build and Rebuild** | Never make spreads. A page is always built as its own file, as today. | The build path is untouched, and none of its `pages.item(0)` code has to change. |
| 17 | **Which pairs open as a spread?** *(Michael, 2026-12-18)* | In a newspaper, **only each section's centre pair**: A6\|A7 of 12 pages, A4\|A5 of 8, B2\|B3 of a 4-page B. A section whose middle two pages don't face (3, 6 or 10 pages) has none. A paper made as one document (YBB, decision 13) opens whole instead (decision 18). `spreadPairs.openableSpreadFor`. | The centre pages are the only pair in a newspaper that can run as a spread. Every other pair still shows as facing on the Page Grid (decision 1) but opens one page at a time. |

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

The layout window is `doc.layoutWindows.item(0)`. In UXP, InDesign's collections are not
arrays: `doc.layoutWindows[0]` is undefined, and until 2026-12-20 that made the page in
view read as the first page whatever was on screen (YBB's liners started on page 1 with
page 3 in view).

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
   leaves it alone; sending it is the operator's call (decision 7).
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
  Since decision 17 that is only a section's centre pair in a newspaper. YBB has none: it
  opens whole (decision 18).
- **Checked out:** one row per spread, "A2–A3 · Spread · Open in InDesign · 74 min left",
  with Show and Check In.
- **Pages tab badge:** still counts pages, so a spread counts 2.
- **Setup:** "Open facing pages as spreads (beta)", off by default.

Done in step 5:
- **Facing pairs** sit together with the switch on: no rule between the two rows.
- **Open Spread** goes on the left (even) page. It only shows when both pages have a file
  and you hold neither.
- **The pages of a spread you hold** show "You", with a tooltip naming the spread. They
  offer Show, which brings the spread forward, and no Rebuild or Check In of their own.
- **Checked out** keeps one row per spread with the switch off too. Turning the switch off
  only hides the Open buttons. Work that is open is never hidden.
- **The switch** is kept in UXP `localStorage`, under `wvnews-print.prefs.v1`, so it lasts
  past an InDesign restart. It is the plugin's first saved setting; tokens stay in the
  keychain.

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

**Done in step 4.** `pageContext()` in `indesign.js` returns
`{ doc, page, folio, run, fileName, item }`:
- `run` is the document's `wvnews.spread` record, or null in a page file;
- `fileName` is the page's own file (`wv_<ed>_A3.indd`), which is what placement
  records name;
- `item` is the selection.

`pageContextOf(doc, item)` gives the same for a given document and an item or a page.
InDesign has no selection in a document opened without a window, so the InDesign check
uses it. `activeDocFolio()` and the new `activePageFileName()` read from it.

### 6.2 Finding a page's window: must change, or work is lost

| Where | Today | In a spread |
|---|---|---|
| `checkinRecord` (pages.js:182) | No window found → upload the folio's temp file and forget the lock | **Would upload the untouched download and release the lock while the edits sit in the spread.** The most dangerous one: route it to Check In Spread. |
| `saveAndReadPageBytes` (:5570) | Saves the doc, then reads the folio's own file | Saves the spread but reads a stale single-page file |
| `sweep` (pages.js:476) | No window for the temp path → "closed" | Both folios look closed. Skip records that belong to a spread. |
| `findOpenDocByTempPath` (:5498), `bringPageToFront` (:5521), `closeOpenPageDoc` (:5393), `activeDocIsPage` (:5361), `refreshOpenDocs` (pages.js:79), "Open in InDesign" (views/pages.js:50) | Match the folio's file name | Miss the spread window. Add one lookup, `docForFolio(editionId, folio)`, that checks the spread record first. |
| `ensureFront` (pages.js:159), used by Paginate | Front document isn't A3 → check out and open A3 | Would download a second copy of A3 over its temp file. Must recognise the spread. |
| `closeForBuild` / `retireSuperseded` (pages.js:270-297) | Close the page's window before a build | Can't find the spread, so a rebuilt page would later be overwritten by the spread's check-in. Guarded per §3.4. |
| Placement records' `documentName` (budget.js:125, 165) | The page's file name | The spread's name, which `verifyPlacedAssets` can't find after the split. Record the page's own file name instead. **Done in step 4:** the page's file, and `verifyPlacedAssets` counts an open spread as its pages' files. |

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

  **Done in step 4** with `itemsOnPage(pc)`, which returns:
  - the page's items;
  - the pasteboard items that go with the page: those tagged for it at assembly, or else
    the ones nearest it.

  In a page file it is the whole spread, as before. Each item is listed once: InDesign lists
  a page's items on its spread as well, so Refresh Artwork used to visit every well twice.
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

**Since step 4** neither lands on the facing page:
- **`fitOrThread`** makes no continuation frame that would lie over another page of the
  spread. The block stops there, overset, and the result says so.
- **Legals** too wide together for the page are refused before any frame is drawn.

In a page file both behave as before.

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
  InDesign's page name, which should become the folio via `pageContext()`. **Step 4:** the
  placement record names the folio and the page's own file. The turnline still prints
  InDesign's page name, which a page keeps in a spread.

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
- **The page being worked on** (`tests/page-context.test.js`, step 4):
  - the selection's page, else the page in view, with its folio and own file;
  - Publish Ads and Refresh Artwork reach only that page and its pasteboard;
  - Paginate refuses a spread;
  - an open spread counts as its pages' files;
  - Place Classifieds refuses what check-in would refuse;
  - the Marketplace messages, and the folio placements are recorded under.
- **The Pages tab and Setup** (`tests/pages-view.test.js`, step 5), rendered to text:
  - with the switch off, the tab is as before;
  - Open Spread on each pair's left page, only with both files and neither page held;
  - Open All Pages for YBB only, once every page has a file, and not while it is open;
  - a held spread or document is one row with Show and Check In, the switch on or off,
    even after its record is lost;
  - the switch is saved.
- **Wiring** (`tests/structure.test.js`): every action and change a view names has a
  handler in `app.js`. A missing one only logs a warning, so a new button could otherwise
  look right and do nothing.

**InDesign:** before every release that touches spreads, run `dev/check-spread-files.mjs` on
copies of a pair and of a whole YBB edition (§8, 3b). It runs the plugin's own
`spread-files.js` inside InDesign, opens nothing in a window and closes what it opens. Both
cases must end OK: every page file identical to its original after a round trip, no liner
line moved, and every refusal leaving the page files untouched.

```
node dev/check-spread-files.mjs --case pair  --in <dir> --out <dir> --prefix <name> --folios A2,A3
node dev/check-spread-files.mjs --case run   --in <dir> --out <dir> --prefix <name> --folios A1,…,A12
node dev/check-spread-files.mjs --case place --in <dir> --out <dir> --prefix <name> --folios A1,…,A12
```

The `place` case runs the plugin's own placement code from `indesign.js` on the joined
edition (step 4):
- each page's context and items;
- classifieds placed into an unlabelled chain, too many and then enough;
- obits beside the facing page;
- legals too wide for their page.

`<in>` holds copies of the page files as `<prefix>-<folio>.indd`. The spikes
(`dev/spike-spreads.jsx`, `dev/spike-ybb.jsx`) stay as the record of how the method was found.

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
   - **3a for runs, done:** the spread record holds a list of pages, so the same code
     opens and checks in a whole edition (§10, decision 12). `openEdition` and
     `spreadPairs.editionRun` are new, and the tests cover a 12-page YBB run.
   - **3b, done:** `assembleSpread` and `splitSpread` to that interface, in a new module
     `spread-files.js` that `indesign.js` builds and re-exports. It has the gutter copy and
     pasteboard tags of §5.2 and the liner cut of §10.3, and is checked in InDesign by
     `dev/check-spread-files.mjs` (§7). Results, 2026-12-17, on copies of EXT A2|A3 and
     YBB 12-17 A1–A12:

     | Check | Result |
     |---|---|
     | Join | Layout, sides, parents, labels and every item as the originals. The run document is at spread origin, its `wvnews-folio` label is blank and `wvnews.spread` holds the record. |
     | Round trip, no edits | Every page file identical to its original: items, sections, layers, labels, zero point, ruler, style counts, page shuffling. |
     | Pair edits | The gutter box on both pages, the pasteboard box beside A3 only, each half of an unthreaded story on its own page. A story threaded across the gutter is refused. |
     | Liners | Flowed through A2–A11 (418 paragraphs, 115 featured). After the cut and split, 2,684 lines compared: none moved (0pt), 2 hyphens kept, 8 pages continue a listing. The run document on disk is untouched. |
     | Refusals | Overset (52 listings), two liner frames on A5, and a non-liner story from A1 to A12, each refused with every page file untouched. |
     | Time | Pair: about 2s to split. Whole edition: 10–35s to assemble, and about 10s to split with no liners, 35s with them, most of it duplicating each spread into its file. |

     Three things the UXP code had to do differently from the ExtendScript spikes:
     - **`close()` returns before the document is closed** when more than one document is
       open: InDesign closes it a moment later. Opening the same file in that moment hands
       back the closing document, which then vanishes. Every close waits until the document
       is gone, `closePageDoc` included.
     - **The split no longer trims a copy per page.** It duplicates the spread holding the
       page straight from the cut copy of the run document into the page file, then removes
       the facing page, that page's pasteboard items and the file's old page. Every check
       above matched as with the spike's method; it saves a copy, an open and an 11-page
       trim per page.
     - **Enums compare as text** (`String(v) === 'LEFT_JUSTIFIED'`), as §5.3 warned.
4. **Done: `pageContext()`** and the §6.3 call sites, plus the decision-10 refusals for
   Paginate and Place snippet. For YBB, placing liners into the selected frame's story,
   so a chain threaded page to page fills them in turn (§10.1).
   - **The page an action is about** is `pageContext()` (§6.1): every placement, Publish Ads,
     Refresh Artwork, jumps and the budget's placement records use it.
   - **Refusals:**
     - Paginate refuses a spread or a whole-edition document, as 3a already did from the panel.
     - Place snippet needs nothing: it only runs inside Build (decision 11).
   - **Kept off the facing page early** (part of §6.4):
     - an overflowing block stops at the gutter, overset, and the message says so;
     - legals too wide for their page are refused before anything is drawn.
   - **Place Classifieds** in a run fills the selected chain, as §10.1 describes. It also now
     sets the paid add-ons (bold, featured border, headline size, semibold body). The build
     always did, but Place Classifieds never had, even in a page file.
   - **Featured border in inches:** its 3pt insets and 6pt spacing were set as bare numbers,
     which InDesign reads in the document's units. On the YBB template that is inches. They
     now carry `pt`. The same fix is needed on `main`, where 0.3.2 has it.
   - **Tests:** `tests/page-context.test.js`, and one more check-in refusal in
     `tests/spreads.test.js`. 187 pass.
   - **InDesign check, 2026-12-18,** the new `place` case on copies of YBB 12-17 A1–A12, with
     the plugin's own placement code:

     | Check | Result |
     |---|---|
     | Page context | Every page of the joined document gave its own folio and page file, from the page or from an item on it. Its items were exactly the page's own and its pasteboard's. InDesign lists a page's items on its spread too, which is why Refresh Artwork used to visit each well twice. |
     | Classifieds, too many | 900 listings into an unlabelled chain A2–A11, selected on A5. Every frame was labelled and all 225 featured were bordered at 3pt, inset 3pt, 6pt apart. The placement said 508 did not fit, and check-in refused exactly 508, with every page file untouched. |
     | Classifieds that fit | 260 listings (65 featured) cut and split across A2–A8. Every page kept exactly its text (53,368 characters) and none was overset. 4 pages continue a listing, and the one hyphen at a cut kept. The lines moved a little, as §10.3 explains. |
     | Obits | 160 obits on A2 stopped at the gutter, overset, in 5 frames, with nothing on A3. |
     | Legals | Three 4-column notices on A3 were refused before any frame was drawn. |

     The `run` and `pair` cases still pass: 2,684 liner lines, none moved.
5. **Done: `views/pages.js`** and the Setup switch, with Open All Pages for the papers in
   `ONE_DOCUMENT_SITES` (decision 13). The panel now matches §4 and §10.4.
   - **Setup → Options:** "Open facing pages as spreads (beta)", off by default and saved
     (§4).
   - **`config.js`:** `ONE_DOCUMENT_SITES: ['your-bulletin-board']`.
   - **`app.js`:** the handlers for Open Spread, Open All Pages, Check In on a spread and
     the switch. It also tells the view which pair a folio is half of, and whether the
     paper is made as one document.
   - **Tests:** `tests/pages-view.test.js`, and the wiring check in `tests/structure.test.js`
     (§7). 199 pass.
   - **Not yet seen in InDesign.** The tests read the markup the panel renders, not the
     panel itself. Step 6 is the first time it is clicked.
6. **Staging test** on YBB as a whole edition and a broadsheet edition's pairs, then the
   0.4.0 build.
   - **Done 2026-12-18 on staging,** clicked through the panel in InDesign, on The Exponent
     Telegram's Oct 17 edition (EXT_101726) and YBB 12-17:

     | Check | Result |
     |---|---|
     | Switch off | A5 alone, as in 0.3.2: Refresh Artwork, Place Classifieds (6, all bold), Check In. |
     | Open Spread | A2: "A2–A3 is open in InDesign as one spread." One Checked out row, both pages "You", the run record with both versions. Refresh Artwork found each page's own wells (A2 two, A3 one). |
     | Pair check-in | A4–A5 with a box on each page and one across the gutter: "Checked in A4–A5: A4 → v6, A5 → v9", and Details named the gutter box. Each page file had its own box and the gutter box, and no run record. |
     | Budget tab, spread open | Fine after the fix below: InDesign at 2–5% CPU for a minute, the panel answering clicks, and A4's stories shown as not on the page, which the open spread confirmed. |
     | Classifieds in a pair | 6 into a two-frame chain on A5: all 6 category banners and the column-top banner placed. |
     | YBB, Open All Pages | 12 pages in 7 spreads, one Checked out row, every page "You". |
     | YBB liners | 249 real listings into a 5-column frame on each of A2–A11 in about 15s. They filled A2–A5, nothing overset, with all 26 category banners and their art. The six empty frames were removed before check-in. |
     | YBB check-in | All 12 pages checked in with new versions. Opened alone, A2 ends with a whole listing and A3 starts with the next, neither overset, the banners kept (12 and 6). |

   - **Found and fixed,** on `main` in `fix/doscript-hang-and-banners`, and carried here:
     - **The Budget tab hung InDesign** at 100% CPU, the panel deaf to clicks, about 5s after
       it loaded with a spread open. Its 5-second placement check ran in a `doScript`, with
       the panel's next call into InDesign made while it was still in flight. The check
       only reads, so it now runs without `doScript`, and nothing it does is awaited.
       Likely the earlier "plugin is frozen" too.
     - **Category banners failed,** "Invalid object for this request", two ways:
       - they were downloaded inside the placement's `doScript`, which left each one an empty
         frame. Everything is downloaded first now, as Update Section Headers always did;
       - they were anchored before the block was threaded, and InDesign won't anchor in
         overset text, so a category past the first column lost its banner. The block is
         threaded first now, banners and photos go in bottom-up, and one still overset is
         left for Update Section Headers. Obituary portraits had the same problem.
   - **Found here, fixed in step 7:** checkouts were kept only in memory, so after InDesign
     quit or crashed the pages stayed locked to their holder until the locks ran out, and
     Open would write over the saved work. Single pages already had this.
   - **Not covered:** paid photos and featured listings in a run (YBB 12-17 has none), and
     the Details text of the YBB check-in.
   - **Decision 17, 2026-12-18:** Open Spread in a newspaper is now only each section's
     centre pair; YBB keeps every pair. `spreadPairs.centreSpreadFor` and
     `openableSpreadFor` decide it for the panel and for `openSpread`, which refuses any
     other pair: "Only the centre pages of a section run as a spread, so A2 opens on its
     own." Tests: the new block in `tests/spread-pairs.test.js`, and centre and YBB cases in
     `tests/pages-view.test.js` and `tests/spreads.test.js`, whose 6-page EXT fixture
     became a 4-page section (centre A2|A3). 215 pass. Seen in InDesign in step 7.
7. **Fixes before launch (0.4.1), 2026-12-18:**
   - **Centre pairs seen in InDesign.** EXT 12/18 (A and B sections of 12 pages each):
     only A6 and B6 offer Open Spread.
   - **Decision 18: YBB always opens whole.** Open All Pages shows for a paper in
     `ONE_DOCUMENT_SITES` with the switch off as well as on. Every page's Open, and
     `openSpread` if called, open the whole edition; `openableSpreadFor` gives YBB no pair.
     Paginate refuses to open a YBB page on its own ("A6 opens only with the rest of the
     edition…"). A YBB page placed on its own ran its liners off the pasteboard (step 6),
     which this rules out.
   - **Placement message.** Liners placed on a single page said "into the selected frame"
     though they go in a new block. Now: "Placed 6 classifieds on A10, in a new block
     threaded across 2 columns."
   - **Check-outs outlive InDesign.** Every page and spread record is written to
     localStorage (`wvnews-print.held.v1`) as it changes. On the next start the panel
     restores them marked `restored` and goes back to the edition of the newest.
     - The page files stay in the plugin's temp folder across a restart (checked: files
       from before the 11:25 restart were still there).
     - Held rows whose window is closed offer **Reopen**, which opens the saved file and
       never downloads. A page whose file is gone downloads again under your lock.
     - The close sweep leaves a restored record alone until it is reopened, so nothing is
       checked in behind your back after a quit or a crash.
     - A lock that ran out while InDesign was closed is taken back on the first heartbeat,
       after a look: not if someone else holds the page, and not if it has been checked in
       since. Then the record goes, and the message says where your saved copy is.
   - **Jump Page is still there:** Budget → a story → Jump (Capture, Drop Jump), and Build's
     automatic jump page for a snippet with `jumpstory-N` wells.
   - **Jumps, two fixes (found testing Capture and Drop Jump on EXT Dec 18, A3 → A10):**
     - The jump line did not print. Capture cut the story at the frame's last visible
       character and then added "See SLUG, [DESTPAGE]", so all of that line sat in overset.
       Build's automatic jump added its line the same way. Now both move the cut back a
       sentence at a time, sending that text to the jump page too, until the line shows
       (`fitJumpLine`). A frame too short for even that keeps its first sentence, and
       Capture warns that the line is overset.
     - Jumps printed InDesign's page name, which in a page's own file is only the number:
       "(Continued from Page 3)", "See JUMPTEST, 10". The manual jump now prints the folio,
       "(Continued from Page A3)" and "See JUMPTEST, A10", as Build's automatic jump already
       did, and the panel's messages name folios too. This undoes a 0.4.0 choice that kept the
       page name for the printed line.
     - Drop Jump at first seemed to do nothing. InDesign's floating Contextual Task Bar, shown
       under a selected frame, sat over the panel's lower left corner and took the clicks.
       Not a plugin fault: dock the panel, or turn the bar off under Window.
   - **Seen in InDesign (0.4.1, staging):** with the switch off, YBB 12-17 offered Open All
     Pages and no Open Spread, and Open on A6 opened A1–A12 as one document. InDesign was
     quit with it checked out and started again, twice: the panel went straight back to
     YBB 12-17, showed "A1–A12 · One document · Kept from before InDesign closed" with
     Reopen and Check In, and said so in a note. Reopen opened the saved file from the
     plugin's folder, with no download. After the second restart Check In split the saved
     file and sent all 12 pages (A1 v4 … A12 v3) without the window being opened.
   - **Seen in InDesign, later the same day:** Place Classifieds on A10 said "Placed 14
     classifieds on A10, in a new one-column block." With the jump fixes, Capture on A3 left
     nothing in overset: the cut moved back from character 519 to 379 in one frame and from
     692 to 552 in a taller one, and "See JUMPTEST, [DESTPAGE]" was the frame's last visible
     line. Drop Jump on A10 wrote "(Continued from Page A3)" and patched A3's line to "See
     JUMPTEST, A10"; the text on the two pages put together was the whole story, nothing lost
     or repeated. The panel said "now jumps A3 → A10". Build's automatic jump uses the same
     fit and is covered by tests, but was not run in InDesign.
   - **Rehearsal, EXT Dec 18 on staging (0.4.1):** news on A3 and jumplanding on a jump page,
     then Rebuild All Pages, twice; 24 pages checked in each time. Build's automatic jump
     worked: both long A3 stories were cut at a sentence and ended in a styled, visible "See
     DATA CENTER, A12" / "See OCTOBER REVENUE, A12", and 4,273 and 3,660 characters went to
     the jump page under "Continued from Page A3". It also showed five things, four now fixed:
     - The jump page's continuations could not be seen, and nothing said so. On A12 the plan
       put a full-page ad whose text wrap pushed every line out of the wells; on A11 (no ads)
       both ran past their wells by 228 and 1,178 characters while two wells stayed empty.
       Build logged "filled 2 continuations" both times. The build summary now says JUMP
       HIDDEN, JUMP OVERSET (with the count) or JUMP NOT PLACED (more jumps than wells), and
       on the source page JUMP LINE HIDDEN when its "See …" line cannot be made to show.
     - Continuations were headed only "Continued from Page A3", so two jumps from one page
       read alike. Build now heads each as Drop Jump does: the slug the source line names
       (JC1 Continued Keyword), then "(Continued from Page A3)" (JC2 Continued), in
       `jumpheadlineN` grown to fit both lines, or at the top of the well without one.
     - Rebuild on one page lost the jump. Built alone, A3 had no jump page in its run, so
       its stories were cut off with no "See …" line; A11 alone came out empty. Neither was
       said. A one-page Rebuild now hands Build the whole edition and builds only that page
       (`only`), so A3 keeps "See DATA CENTER, A11" and its summary says JUMP NOT UPDATED (the
       rest is on A11, which was not rebuilt). The jump page alone says JUMP PAGE REBUILT ON
       ITS OWN; it is warned, not refused, and its earlier versions keep what it had.
     - Headlines longer than the news snippet's one-line headline frame lost their last
       words with no word of it (both on A3). The summary now says HEADLINE CUT OFF.
     - Not fixed, minor: a story with no frame to land in (B1's sports snippet) still counts
       as placed in the log.
   - **Seen in InDesign, the same afternoon:**
     - A lapsed lock taken back. A11 was left checked out and InDesign quit at 13:47; it was
       started again at 15:23, 95 minutes later. The log said "resuming for 1 held page" and
       "A11: lock had run out, taken back". The panel came back on EXT Dec 18 by itself and
       said "What you had checked out when InDesign closed is still yours: A11". Check In
       sent it as v5 "from the file you saved".
     - Rebuild All Pages with the fixes: 24 pages checked in. A11's continuations were headed
       "DATA CENTER / (Continued from Page A3)" and "OCTOBER REVENUE / (Continued from Page
       A3)" in JC1 and JC2, in `jumpheadline1` and `jumpheadline2`. The build summary said
       JUMP OVERSET for both (335 of 4,273 and 1,285 of 3,660 characters; the headers now
       take some of the well) and HEADLINE CUT OFF for both A3 headlines (53 of 81, 68 of
       88). An inspected copy of each page gave the same counts.
     - Two things that rebuild showed, since fixed:
       - In the one-column header frame, "DATA CENTER" hyphenated as "DATA CEN- / TER". A jump
         header's two paragraphs are now never hyphenated.
       - The summary's first line read only "Built 24 pages and checked them in", in green.
         The warnings were under Details, two lines at a time in a docked panel. The first
         line now counts the warnings and names their pages, and Details lists them first.
     - Both fixes seen in a second Rebuild All Pages (16:35):
       - 24 pages checked in, with the same four warnings in the log.
       - The panel's summary, orange: "Built 24 pages and checked them in. 4 warnings, on A3
         and A11: see Details."
       - A11's headers break between words: "DATA / CENTER" and "OCTOBER / REVENUE", with
         hyphenation off in both paragraphs.
   - Tests: 253 pass.
   - **YBB 12-17 in InDesign, 2026-12-19 (0.4.2).** Opened whole, it worked, with four
     things to fix. All are in §10.1 now:
     - The category banners were the broadsheet's size. They are now sized to the column
       they land in, 1.8875 in on YBB.
     - The listings ran up into the folio. Place Classifieds with nothing selected now
       draws its boxes with their tops 0.25 in below the top margin.
     - Michael asked whether it could stack boxes on top of each other. It now refuses a
       page with two classified boxes, or with a text frame where a box would go.
     - Ads had no text wrap. Every ad well and Marketplace display ad now gets a 0.1667 in
       (12 pt) bounding-box wrap, for every publication.
   - **InDesign crashed twice,** about a minute after Place Classifieds on YBB.
     - **Cause:** taking an empty threaded box out of the middle of the chain. The empty
       boxes now come off the end of the chain only, last first.
     - **Afterwards:** Michael placed the listings again and checked YBB in with no crash.
     - **Call log:** the crash reports didn't say which call it was, so 0.4.2 logs every
       call the panel makes into InDesign (`call-trace.js`). Each call writes
       `[wvnews-call] name>` going in, then `name<` with the time or `name!` with the error.
       The timers' calls are logged only for three minutes after any other call.
   - **Seen in InDesign, 2026-12-20:**
     - **Crash watch:** Place Classifieds ran four times on YBB with no crash. There have
       been no crash reports since 2026-12-19 13:39. The call log stays on.
     - **One panel freeze,** right after Place Classifieds at 01:52. Buttons didn't
       respond, and closing and reopening the panel didn't help. Restarting InDesign cleared
       it. The cause wasn't found, and it hasn't happened again.
     - **Liners start on the page in view.** Michael asked for this, and §10.1 has it. The
       first try still started on page 1. The cause was deeper: the page in view always
       read as page 1 (§3.2). That was under everything that acts on the page in view with
       nothing selected:
       - Place ad;
       - Refresh Artwork;
       - Publish Ads;
       - the colour check;
       - the budget and Marketplace folios;
       - the liners.

       Fixed, with page 3 in view, the listings started on page 3 (14.8 s, no errors).
       Cutting a thread in UXP (`nextTextFrame = NothingEnum.NOTHING`) was tried first on
       a hidden scratch document: the frame before kept all its text.
     - **The fix checked on a newspaper spread:** EXT Dec 18 A6|A7, the A section's centre
       pair, with the switch on.
       - A6 had been opened on its own first, so it was checked in before Open Spread,
         which won't take a page that's already open.
       - A7 was double-clicked in the Pages panel. InDesign then gave A7 as the page in
         view.
       - Place ad with nothing selected put order 7965 on A7, at the top left below the
         folio, where it always goes.
       - Refresh Artwork found A7's three wells: 7965 current, 7950 and 7945 with no
         approved artwork. A6 has none, so the old reading would have found nothing.
       - The folio for the colour check and the record is A7, by the code and the spread
         record.
       - Check In gave A6 and A7 one page each, with the right side, parent and no spread
         record. A7's three ads were where they had been, and 7965's artwork was linked.
       - Publish Ads wasn't run, because it changes the ads on staging. It finds the page
         the same way Refresh Artwork does.
     - **YBB 12-17 checked in whole (13:51)**
       - **Before:** a copy of the saved document was checked first.
         - The listings ran A3–A8 as one story of 32,037 characters, none overset.
         - All 26 banners were there.
         - The 12 ads had their wrap, none overlapping and none off the page.
         - Nothing was on the pasteboard.
       - **The split** took 8.4 s.
       - **After,** on copies of the 12 files:
         - each was one page, with its folio and parent;
         - every ad was in the same place and the same size;
         - all 26 banners were there;
         - no listing box was overset.
       - **Listing text:** A3, A5 and A8 matched character for character. A4, A6 and A7
         each lost only the paragraph return at their end, because those pages end at the
         end of a listing. It doesn't print.
     - **Found, and it isn't the plugin:** every inside page of YBB prints "August 31 -
       September 6, 2023 Vol. 49, Issue 35".
       - That text is typed on the YBB template's "B-Inside Pages" parent. It doesn't use
         the `editionDate` or `dateline` variables the plugin fills.
       - It can't be fixed in the one document, because the split keeps each page file's
         own parent (decision 3).
       - Michael is fixing the template, on both servers, before Dec 26.
     - **Not fixed, minor:** Check In leaves the spread's own file
       (`wv_<ed>_A6-A7.indd`) in the plugin's temp folder, though §3.3 step 6 says it is
       deleted. Page files stay there too, and it does no harm.
   - Tests: 283 pass, lint clean, panel smoke run 19/19 (2026-12-20).
8. **Later:** the §6.4 coordinate work to bring Paginate and Place snippet into spreads,
   and auto check-in for spreads (decision 8).

Steps 1–6 are several working sessions, not one. Step 3 is the largest and riskiest.

---

## 9. Open questions

- **Optional server addition:** a "release my own lock" endpoint (holder only, no new
  version) would make every fallback in decision 6 clean. It isn't needed for the first
  version.
- **Unnatural spreads:** answered by decision 17. A newspaper opens only its sections'
  centre pairs, and nothing that isn't a natural pair opens as a spread.
- **One sheet for a double truck:** does the printer want a single two-page PDF for a
  double truck? Out of scope here; page files stay single.

---

## 10. YBB: the whole edition as one document

**Status:** Agreed. The spike is a **go** (§10.3). Michael accepted decisions 12–16 on
2026-12-17.

### 10.1 What it does

Your Bulletin Board is nothing but display ads and classified liners. The liners should
run as one story from page to page around the ads, the way a designer sets them in one
document, instead of a frame per page filled in advance.

1. **Build stays per page** (decision 11). Build Pages places each page's ads, as today.
2. **Open All Pages** locks every page, downloads them all and joins them into one
   InDesign document: A1 alone, A2|A3 … A10|A11 as facing pairs, A12 alone. It's §3.1
   with more pages.
3. **The designer flows the liners** through the pages as one story, around the ads.
   Placing them is the Marketplace tab's job, made run-aware in step 4:
   - the designer draws one frame a page and threads them;
   - they select any frame of that chain and click **Place Classifieds**;
   - the listings fill the chain's story, with their banners, photos and paid add-ons;
   - every frame is labelled `classified-body`, which marks the story for the cut.

   With nothing selected (2026-12-19), Place Classifieds draws the chain itself:
   - it starts on the page in view (2026-12-20), the page number at the bottom left of the
     window. Double-clicking a page in the Pages panel makes it the page in view;
     single-clicking only highlights it;
   - it leaves the pages before that alone. A box there that is threaded into the chain
     keeps the text it shows, and the thread is cut;
   - it threads the `classified-body` boxes from the page in view on, in page order;
   - it draws one on the page in view if that has none, and one on each page after the
     last box, inside the margins, its top 0.25 in below the top margin so the listings
     clear the folio;
   - it refuses a page with two classified boxes, or with a text frame where a box would go;
   - it takes off the empty boxes it drew at the end of the chain, the last one first.
     Taking a box out of the middle of a thread crashed InDesign a moment later, so an
     empty drawn box with listings after it stays.

   Banners and photos are sized to the column they land in (1.8875 in on YBB), not the
   broadsheet column.

   The placement refuses what check-in would refuse:
   - a frame labelled for something else;
   - a frame off the pages;
   - two frames on one page.

   If listings don't fit, it says how many, because check-in refuses them. In a facing
   pair the story has to stay on one page.
4. **Check In All Pages** cuts the liner story at each page edge (§10.3), splits the
   document back into its page files and checks each one in, as §3.3 does for a pair.

On the website nothing changes: twelve pages, twelve files, twelve locks, twelve version
histories.

### 10.2 Decisions (all accepted by Michael, 2026-12-17)

| # | Question | Proposal | Why |
|---|----------|----------|-----|
| 12 | **One concept or two?** | One. The spread record becomes a **run of pages**: its folios in edition order, and which of them face each other. A facing pair is a run of two. Assembly, split, check-in order, the lost-lock rule (decision 7) and every guard in §3.4 are the same code. | The spike joined 12 pages with the same calls as a pair, and no guard cares how many pages a document holds. |
| 13 | **Which papers offer it?** | The papers listed in the plugin's config, `ONE_DOCUMENT_SITES`, starting with YBB (`your-bulletin-board`). ~~The button shows only when the Setup switch (decision 9) is on as well.~~ Since decision 18 the switch plays no part. | YBB is the only paper made this way. A setting on the website would be a server change; adding a paper here is a one-line release. |
| 14 | **Someone else has one of the pages** | Look at every lock first. If anyone else has a page, take nothing and say who has what. If a lock is lost to a race while locking, the pages already locked open on their own. | Eleven of twelve pages joined would leave a hole the liners can't flow across. A pair keeps decision 6. |
| 15 | **The liner story crosses every page edge** | **It is cut at check-in, not refused.** A story is the liner story when every frame of it is labelled `classified-body`. Any other story across a page edge is still refused (decision 5). Liner text that doesn't fit (overset) refuses check-in, naming how much is left over. | Cutting is what makes the one document worth having, and the spike showed the cut moves nothing (§10.3). Overset liners would be dropped by the cut, and those are paid ads. |
| 18 | **Does YBB ever open a page on its own?** *(Michael, 2026-12-18)* | **No.** "YBB should always open all pages in spread, one document that splits when done." Open All Pages shows whether the Setup switch is on or off, every page's Open opens the whole edition, there is no Open Spread on a YBB pair, and Paginate will not open a YBB page alone. | A YBB page on its own is the wrong place to set liners: they run off the pasteboard, and the story can't run around the ads from page to page. |
| 16 | **How many liner frames on a page?** | One per page in the first version, threaded page to page. A liner story with two frames on one page refuses check-in, naming the page. | The spike tested one frame per page. Cutting two frames threaded on one page loses that thread, which nobody has looked at yet. Try it in 3b before allowing it. |

### 10.3 The spike: done 2026-12-17, go

**Script:** `dev/spike-ybb.jsx`, run like `dev/spike-spreads.jsx`, with the image
comparison in `dev/spike-ybb-compare.py`. It worked on copies of all twelve YBB 12-17
pages, opened without windows, and closed everything it opened.

| Check | Result |
|---|---|
| **Join** | One document, laid out A1 · A2\|A3 · A4\|A5 · A6\|A7 · A8\|A9 · A10\|A11 · A12. Every page kept its side, size, margins, columns, parent, section and numbering, and every item matched (missing 0, extra 0). 0.8s. |
| **Flow** | A test liner story through one 5-column frame on each of A2–A11, wrapped around the 11 ads: 375 listings in 13 categories, 105 featured with a 3pt border, 22 photo boxes and 6 header banners, about 2,260 lines. Tried with both of InDesign's composers. |
| **Cut** | No line moved, and no line's text changed: every line's baseline and start matched to 0pt, before the cut and after the split, with either composer. Six page edges fell mid-listing, two of them in featured listings. 0.3s. |
| **Split** | Each page file matched its original page file, with the liner frame its only new item. 0.3s a page. |
| **Images** | With the fixes below, all ten liner pages matched the joined layout pixel for pixel. |

**The cut, as 3b should do it:**

1. Duplicate each page's liner frame in place. The duplicate holds exactly the text that
   frame showed. Then remove the threaded originals.
2. Remove the paragraph return each piece ends with.
3. A listing cut in two:
   - the first half's last line stays justified: a left-justified paragraph becomes fully
     justified;
   - the second half starts without its space before;
   - a featured listing's border stays open at the cut: no bottom rule on the first half,
     no top rule on the second;
   - a word hyphenated across the edge keeps its hyphen.

Without step 3 the images differ on the pages where a listing was cut: the last line goes
ragged, the border closes into a box on both pages, and "ben-" loses its hyphen.

**Found in step 4: the cut sets each page afresh.** The spike and 3b flowed their liners in
one go, and every line held. Placed by the plugin, with its edits one after another, they
did not quite. Each page kept exactly its text, but some lines moved after the cut:
- some lines at the top of a column moved up 0.18pt, from a bold line's ascent to a plain
  one;
- on one page, a blank line between listings moved into a 0.2pt sliver beside an ad,
  bringing the next listing up from the top of one column to the foot of the one before.

The cut didn't cause either. InDesign can hold more than one composition of the same long
story, depending on how it was edited:
- toggling a text preference in the joined document moved that blank line into the sliver
  there too;
- toggling a frame's column count moved it back;
- `recompose()` changed nothing.

A piece cut from the story is a new story, which InDesign sets afresh.

What this means:
- **Text never moves between pages.** The cut keeps each frame's own text.
- **Lines can move a little within a page,** as they could while the designer worked in the
  joined document.
- **A page could need more room than it showed.** If a page's set-afresh text no longer
  fits its frame, the cut reports that page and check-in is refused with nothing written.
  Before this, the page would have dropped its last lines. The panel says which page needs
  a line or two of room.

The `place` check holds this line. It requires every page's text to match exactly and no
page to be overset, and measures how far lines moved. The `run` check, flowed in one go,
still requires every line to stay where it was.

**Side finding:** the plugin set the featured border with `paragraphBorderWeight`, which
InDesign doesn't have, so featured ads printed at 1pt instead of 3pt. Fixed on `main` in
#40 and released as 0.3.2.

### 10.4 Panel

- **Pages tab:** for a paper in `ONE_DOCUMENT_SITES`, **Open All Pages**, once every page
  has a file, with the Setup switch on or off (decision 18). Each page's Open does the
  same; its tooltip says so.
  - *Step 5:* it sits at the head of the Pages list, beside Refresh. Once an edition is
    built, Build becomes "Rebuild All Pages…" at the foot of the list, which replaces hand
    edits, so the everyday button is kept away from it.
  - It goes while the edition is open as one document.
- **Checked out:** one row, "A1–A12 · One document · Open in InDesign · 74 min left", with
  Show and Check In.
- Every message a pair gives in §3.4 says "the A1–A12 document" instead of "the A2–A3
  spread".

### 10.5 Not covered yet

- **Real liners: partly.** The spike's listings were made up, and photos and banners were
  grey boxes. Step 6 placed YBB 12-17's 249 real listings with their 26 banners and
  checked them in (§8). That edition has no paid photos or featured listings, so those
  are still to be seen in a run.
- **Liners recorded as printed.** The build records them per page (`recordBuiltLiners`).
  In a run, which page a listing lands on is only known at the cut, so the cut has to
  report each page's listings. Each listing would have to carry its id in the text for
  that, which nothing does yet. Since step 4, Place Classifieds into a chain across pages
  records the listings as printed for the run with no page.
- **Two frames threaded on one page** (decision 16). 3b refuses it, naming the page; how
  to cut it has not been tried.
- **Pages added to the edition while it is open as one document.** The run keeps the
  pages it opened with; a new page is built and opened on its own.
