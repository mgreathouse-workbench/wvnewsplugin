// The newest plugin build on the website, and holding out for it.
//
// Michael, 2026-12-31: everyone has to be on the newest version. When the
// website has one newer than this, the panel gives way to a notice whose
// Update button opens the download page. Pages you hold are never stranded:
// until they are checked in the panel still works, under a warning, but opens
// and builds nothing new (requireCurrent, called from features/pages.js).
//
// It never locks anyone out by accident. When the website cannot be asked, or
// a release's version cannot be read or disagrees with its file's name, the
// panel carries on as it is.

const CHECK_MS = 30 * 60 * 1000;
const DOWNLOAD_PAGE = '/admin/print-layout/install';

function versionIn(text) {
  const m = /^v?(\d+)\.(\d+)\.(\d+)$/.exec(String(text || '').trim());
  return m ? m.slice(1).map(Number) : null;
}

function isNewer(theirs, ours) {
  const a = versionIn(theirs);
  const b = versionIn(ours);
  if (!a || !b) return false;
  const i = a.findIndex((n, k) => n !== b[k]);
  return i >= 0 && a[i] > b[i];
}

// The version a release holds, or '' when it is not certain. The upload form's
// version is typed by hand; the file is named by the build.
function releaseVersion(release) {
  const typed = String((release && release.version) || '').trim().replace(/^v/, '');
  const named = (/(\d+\.\d+\.\d+)/.exec(String((release && release.filename) || '')) || [])[1];
  if (!versionIn(typed) || (named && named !== typed)) return '';
  return typed;
}

function createUpdates(ctx) {
  const { store, run, fail, api, host, persist, version, server } = ctx;

  async function check() {
    if (!store.state.user || !versionIn(version)) return;
    let latest;
    try { latest = await api.fetchLatestPlugin(); }
    catch (err) { console.warn('[wvnews-print] could not check for a newer plugin:', err.message); return; }
    const theirs = releaseVersion(latest);
    const update = isNewer(theirs, version) ? { version: theirs, current: version } : null;
    const was = store.state.update;
    if ((was && was.version) !== (update && update.version)) store.set({ update });
  }

  function start() {
    if (persist.updateTimer) clearInterval(persist.updateTimer);
    persist.updateTimer = setInterval(() => { if (!store.state.activity) check(); }, CHECK_MS);
    return check();
  }

  function download() {
    return run('Opening the download page', async () => {
      await host.openExternal(`${server}${DOWNLOAD_PAGE}`);
      return { kind: 'info', text: 'The download page is open in your browser.' };
    });
  }

  function recheck() {
    return run('Checking for the newest version', async () => {
      await check();
      const u = store.state.update;
      return u ? { kind: 'info', text: `This is still ${u.current}. If you installed ${u.version}, quit InDesign and start it again.` }
        : 'You have the newest version.';
    });
  }

  function requireCurrent() {
    const u = store.state.update;
    if (u) throw fail(`Plugin ${u.version} is required to open or build pages. Check in the pages you have open, then click Update.`);
  }

  return { check, start, download, recheck, requireCurrent };
}

module.exports = { createUpdates, isNewer, releaseVersion };
