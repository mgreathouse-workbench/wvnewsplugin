# WVNews Print — InDesign UXP Plugin

The WVNews replacement for Blox Digital's InDesign plugin. Runs inside Adobe InDesign 2023+ (UXP v6+, tested on InDesign 2025 / UXP 8) and lets layout artists pull editorial stories from the WVNews platform onto template frames in their page layouts.

For a complete progress + status snapshot of where this build is, see [PRINT-LAYOUT-SESSION.md](../../PRINT-LAYOUT-SESSION.md) at the repo root.

## What's in here

```
plugin/wvnews-print/
├── manifest.json        # UXP manifest v5, host "ID", min v18
├── index.html           # Panel root document: <div id="root"> and app.js
├── icons/               # 48px + 96px light + dark icons (placeholder art)
├── app.js               # Composition root — wires everything below, nothing else
├── ui/                  # The panel's machinery
│   ├── html.js          #   tagged template that escapes every value by default
│   ├── store.js         #   one state object; set() is the only way to change it
│   ├── renderer.js      #   batched paints that never land mid-click, keep scroll
│   ├── actions.js       #   run(): every user action, its busy state and outcome
│   ├── events.js        #   one delegated listener per event type (data-action=…)
│   ├── theme.js         #   colour-theme fallback (InDesign has no host colours)
│   └── format.js        #   dates, folio order, plurals
├── features/            # What each tab does: session, editions, pages, budget,
│                        #   marketplace, navigation
├── views/               # What each tab looks like: pure functions of state
├── auth.js              # PKCE OAuth — pure-JS SHA-256 (UXP 8 has no crypto.subtle)
├── api.js               # /api/print/* + /api/plugin/oauth/* fetch wrappers
├── page-capture.js      # Page pictures for PageHound, and safety copies
├── indesign.js          # The InDesign DOM — placement, flow, build, documents
├── config.js            # SERVER_BASE + client_id
├── storage.js           # Tokens via UXP secureStorage / localStorage fallback
├── styles.css           # Theme-aware styles for all four InDesign colour themes
└── README.md            # This file
```

**No bundler, no `npm install` in the plugin folder.** Plain CommonJS, loaded by UXP directly.

Only `app.js` requires local modules. Everything in `ui/`, `features/` and
`views/` receives what it needs as arguments, because UXP resolves `require()`
relative to `index.html` rather than to the requiring file (see quirks below);
`tests/structure.test.js` enforces it. The header of `app.js` lists the five
rules that keep the panel from freezing, each the answer to a bug that shipped.

The panel can run outside InDesign: `npm run preview` and `npm run test:ui`
at the repo root load this folder unchanged in Chrome against fakes.

## Architecture

```
┌──────────────────────┐   PKCE auth (browser leg)   ┌──────────────────────────┐
│  UXP panel           │ ─────────────────────────▶  │  /api/plugin/oauth/      │
│  in InDesign 2023+   │ ◀── access + refresh JWT ── │   authorize + token      │
└────────┬─────────────┘                             └──────────────────────────┘
         │ fetch with Bearer <jwt>
         ▼
┌──────────────────────────────────────────────────┐
│  /api/print/sites                                │
│  /api/print/budget/{site}/{date}                 │
│  /api/print/templates  /templates/{id}           │
│  /api/print/placements (PUT)                     │
└──────────────────────────────────────────────────┘
```

## Three placement modes

Pick whichever matches the page design. The plugin reads each frame's **Script Label** (Window → Utilities → Script Label) to know what each frame is for.

### 1. Per-field flow into the currently selected frame

Click the **Headline / Deck / Byline / Dateline / Body** buttons in the panel — the selected field flows into whatever frame you have selected in InDesign. Used for ad-hoc flow into existing frames.

### 2. Place full story into labelled frames

Click **Place full story into labelled frames**. The plugin walks every frame on the active spread, reads its Script Label, and flows the matching story field in. Each labelled frame populates in one click.

### 3. Combined Blox-style `storyFrame`

Label a single text frame `storyFrame`. The plugin pours **byline + dateline + body** into it as a continuous story and stamps each region with its paragraph style from your style map. Used for the typical Blox model where one big text frame contains the running copy. Headline / deck / kicker still go in their own labelled frames.

## Script Label conventions

| Label | What flows in |
|---|---|
| `headlineFrame` | Headline |
| `deckFrame` | Deck/subhead |
| `kickerFrame` | Kicker / eyebrow |
| `storyFrame` | **Combined** byline + dateline + body, with paragraph styles per region |
| `bylineFrame` | Byline (if not using storyFrame) |
| `datelineFrame` | Dateline (if not using storyFrame) |
| `bodyFrame` | Story body (if not using storyFrame) |
| `pullquoteFrame` | Pull quote |
| `photoFrame` / `photo2Frame` / `photo3Frame` | Image |
| `captionFrame` / `caption2Frame` / `caption3Frame` | Caption |
| `creditFrame` | Photo credit |
| `story-1`, `story-2`, … | One box per story, in a snippet. Build puts the headline, photo, cutline and body boxes inside it |

The plugin also labels two boxes it draws itself: `turnlineFrame` ("See SLUG, A4") and `jumpFrame` (a continuation).

Unlabeled frames are left untouched — useful for static furniture like rule lines, page numbers, mastheads.

## Develop / install

### 1. Install Adobe UXP Developer Tool

Open Creative Cloud Desktop → **Apps** tab → install **UXP Developer Tool**. Tested with v2.2.1.

### 2. Run the platform locally

```bash
cd /path/to/wvnews-platform-main
npm run dev
```

`.env.local` has `WVNEWS_DEV_DEMO=1` baked in for local testing — that bypasses Firebase entirely and serves canned demo stories. To test with real data, see "Production cutover" below.

### 3. Sideload the plugin

1. Launch **InDesign 2023+** (any document or just the start screen)
2. Open **UXP Developer Tool** (must launch InDesign first so UXP DT detects it)
3. Click **Add Plugin…** → pick `plugin/wvnews-print/manifest.json`
4. Click **Load** on the row that appears
5. In InDesign: **Window → Extensions → WVNews Print**

The panel reloads automatically when you edit any file. No build step.

### 4. Sign in

1. Click **Open Sign-In Page**
2. Your default browser opens with a one-time code on a styled page
3. Copy the code, paste it into the panel, click **Sign In**

Tokens are persisted in the OS keychain via UXP's `secureStorage`. They survive InDesign restarts. **Sign out** in the panel clears them.

## Package for distribution

```bash
npm run build
# → dist/wvnews-print-<version>.ccx
```

The script zips this folder into a `.ccx`, the package for Adobe Exchange and Creative Cloud, which Adobe must sign before it can be installed anywhere. **A `.ccx` is not how you sideload — UXP builds one, it does not open one.** To install on a machine, load `manifest.json` as in step 3 above; see the repo root README.

## Production cutover (TODO)

When you're done testing in demo mode:

1. **Firebase credentials**:
   - Generate a service-account key in Firebase Console → wvnews-crm → ⚙️ → Service Accounts
   - Set `GOOGLE_APPLICATION_CREDENTIALS=/path/to/key.json` locally, or `FIREBASE_SERVICE_ACCOUNT_KEY=<json>` on Vercel
2. **Remove `WVNEWS_DEV_DEMO=1`** from `.env.local`
3. **Set `PLUGIN_TOKEN_SECRET`** to a strong random string in Vercel env vars
4. **Update [config.js](config.js)** — change `SERVER_BASE` from `http://localhost:3000` to your production origin (e.g. `https://wvnews-platform-lgg2.vercel.app`)
5. **Update [manifest.json](manifest.json)**:
   - Replace `http://localhost:3000` in `requiredPermissions.network.domains` with your production origin
   - Add `https://storage.googleapis.com` to allow Firebase Storage signed URLs (for photo + snippet binaries)
6. **Re-pack the CCX** (`npm run plugin:pack`) and distribute to layout-desk machines

## UXP 8 / InDesign 2025 quirks encountered

- `host.app` in manifest must be the literal short code `"ID"` — not `"InDesign"` or `"indesign"`
- Plugin needs the `launchProcess` permission to call `shell.openExternal` (for the OAuth browser leg)
- `crypto.subtle` is **not** a global — the plugin includes a pure-JS SHA-256
- `TextEncoder` / `TextDecoder` are **not** globals — the plugin polyfills them at the top of `app.js`
- `require()` resolves relative to `index.html`, not the requiring file — that's why only `app.js` requires local modules
- InDesign does not set the `--uxp-host-*` theme variables other hosts provide; theme with `@media (prefers-color-scheme: darkest | dark | light | lightest)` instead (InDesign 2026 reports Light as `light`)
- Network domains in `requiredPermissions.network.domains` are enforced **after** HTTP redirects — list both pre- and post-redirect hosts if applicable
- UXP Developer Tool's per-row **Debug** action opens DevTools for the panel; the top-level "Debug Script" button is for legacy `.idjs` files only

## Dead Drop (cross-document jump)

Newspaper layouts routinely run a story across two pages — start on A1, continue on A4 with a "See CANVASS, A4" line on the front page and "(Continued from Page A1)" on the jump page. WV News structures each section as a separate `.indd` file, so the plugin uses a **two-phase capture-and-drop** workflow instead of InDesign's frame threading (which doesn't work across files).

No Script Labels are needed.

**On the source page:** select the overflowing story, type the jump word (e.g. `CANVASS`) and click **Capture**. The plugin cuts the story at a sentence and puts "See CANVASS, [DESTPAGE]" (`JTL Jump Turnline`) in a small box of its own at the foot of the story. Move that box freely; the story's text keeps above it.

**On the destination page:** with nothing selected, click **Drop Jump**. The plugin draws a box in the page's largest open space, as deep as the text needs, and fills it with the jump word (`JC1 Continued Keyword`), "(Continued from Page A1)" (`JC2 Continued`) and the rest of the story. To use a box of your own, select it first. The source page has to be open too: its line gets the real folio.

The editor — not the plugin — picks the jump caption; the input starts empty and the button stays disabled until something's typed.

The text is only ever in one place: on its first page, held by the panel between **Capture** and **Drop Jump**, or on the jump page. The held text is saved on disk, so quitting InDesign does not lose it. **Drop Jump** will not run twice, will not write over a box that has text, and needs the first page open. **Cancel** puts held text back at the end of the story. **Put Jump Back** (both pages open, either part selected) moves a dropped jump back, edits included, so it can be captured again at another point. Jumps made before this was added carry no marks and cannot be put back.

## Moving a story to another page

Open the story in the Budget tab, pick a page under **Page** and click **Move**. It saves to the website's print budget (`PATCH /api/print/budget/{site}/{date}/stories/{id}`), and the Print Budget sheet shows who moved it, from where and when. It changes the plan, not the page: boxes already placed on the old page are deleted by hand, and the panel says so. If someone else moved the story since the list was loaded, the move is refused.

## Mugshots

An editor marks a photo **Mugshot** in the story's Photos list on the website. It goes in the text at .9097 × 1.2153 in, with the caption under it in `IMN Image Mugshot Name`. One that does not fit is left off and named in the message.

## Toning photos

**Tone Photos**, at the top of the Budget tab, lists the photos on the open pages (`photo-toning.js`).

- **By hand:** **Export** copies the ticked originals to `To Tone` in a folder you choose once. Tone them and save them in `Finished`, as TIFF, PSD, JPEG or PNG. Keep the end of the file name (`tone-k3f9a2`): it says which box the photo belongs to. **Import Finished** puts each one in its box at the same size and crop and embeds it, so it travels with the page.
- **Automatically (beta):** the website tones the photo (`POST /api/print/tone`, `src/lib/photo-tone.js` there) to gray or CMYK, by the page's press color or your choice. Its ink limit (240%) and tone settings are common newsprint values, not yet our press's own.

## Artwork: embedded, and up to date

Ads, story photos and banners are embedded as they are placed (`page-art.js`). They used to stay linked to the plugin's temp folder on the Mac that placed them, and showed red question marks everywhere else. Check In also embeds any still linked there.

Opening a page from the panel brings in what changed since, and says what it did:

- **Ads:** the artwork approved for the run, at the size sold. Never a proof waiting for approval.
- **Story photos:** the story's new photo, unless the one on the page was cropped or toned. Then it is only named.
- **Missing files:** put back, keeping the crop.
- **A page approved or sent to press in PageHound** is not changed. What is waiting is listed, and **Refresh Artwork** (Display ads) brings it in.

Check the page in to keep the changes. A page opened outside the panel, or already open, is not checked: use Refresh Artwork.

## Ads moved on the grid after a page is built

Open the page and click **Update Ads** under Checked out (`ad-moves.js`). Ads the grid has moved or resized move on the page, new ones are added, and nothing else is touched. An ad no longer on that page's grid is named in Details, never deleted. One moved by hand stays while its place on the grid is the same; a page built before 0.6.2 cannot tell, so there it goes to the grid's place. It is one undo step for each page. Check in to keep it.

**Rebuild** makes the page over and drops work done by hand, so it asks first unless the page is just as it was built.

## Updates

The panel asks the website for the newest build when it starts, after sign-in and every 30 minutes (`features/updates.js`). When there is a newer one, an **Update required** screen replaces the panel, and **Update** opens the website's install page. While you hold pages you get a warning instead: you can finish and check in, but open and build nothing new.

So uploading a build to **Plugin Releases** makes everyone on 0.6.1 or later install it. Deleting that release lifts the notice. If the version typed on the upload form does not match the one in the file's name, nobody is asked to update.

## Roadmap (not built yet)

- CopyFit / HeadFit auto-fit equivalents (Blox's `copyFit.jsxbin` / `headFit.jsxbin`)
- "Update placed story" — re-pull latest text for a story already on a page
- E-edition tagging
- Distributed production — split a page across multiple operators
