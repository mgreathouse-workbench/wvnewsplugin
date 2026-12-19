// Every call the panel makes into indesign.js, written to the UXP log.
//
// Michael 2026-12-19: InDesign crashed twice about a minute after Place
// Classifieds on YBB. Both crash reports point at a call the panel made into
// InDesign from a timer or callback, not from inside the placement, and name
// no call; the log had nothing from the plugin after startup. With this, the
// last "[wvnews-call] name>" line that has no "name<" or "name!" after it is
// the call InDesign died in.
//
// The panel's timers call a few of these every few seconds (QUIET). Those are
// logged only in the WATCH_MS after any other call, which is when both
// crashes happened, so a panel left open all day does not fill the log.
//
// Arguments are described, never written out: a string's first 40
// characters, a list's length, an object as {…}. Listings, artwork URLs and
// anything else inside an object stay out of the log.

const QUIET = new Set([
  'uiBrightness',          // theme watcher, every 3 s
  'openDocumentNames',     // open-pages check, every 10 s
  'activeDocument',        //   "
  'findOpenDocByTempPath', // auto check-in sweep, every 10 s
  'readPageBytes',         //   "
  'verifyPlacedAssets',    // Budget tab, every 5 s
]);
const WATCH_MS = 3 * 60 * 1000;
const TAG = '[wvnews-call]';

function describeArg(a) {
  if (a == null) return String(a);
  if (typeof a === 'string') return JSON.stringify(a.length > 40 ? `${a.slice(0, 40)}…` : a);
  if (typeof a === 'number' || typeof a === 'boolean') return String(a);
  if (Array.isArray(a)) return `[${a.length}]`;
  if (typeof a === 'function') return 'fn';
  return '{…}';
}

function errorText(e) {
  const m = e && e.message ? e.message : String(e);
  return m.length > 120 ? `${m.slice(0, 120)}…` : m;
}

// A copy of `target` whose functions log as they are called. Anything that is
// not a function is copied as it is.
function traceCalls(target, { log = (s) => console.log(s), now = () => Date.now(), quiet = QUIET, watchMs = WATCH_MS } = {}) {
  let watchUntil = 0;
  const out = {};
  for (const name of Object.keys(target)) {
    const fn = target[name];
    if (typeof fn !== 'function') { out[name] = fn; continue; }
    out[name] = function traced(...args) {
      const loud = !quiet.has(name);
      if (loud) watchUntil = now() + watchMs;
      const say = loud || now() < watchUntil;
      const t0 = now();
      if (say) log(`${TAG} ${name}> ${args.map(describeArg).join(', ')}`);
      const done = (end) => {
        if (loud) watchUntil = now() + watchMs;
        if (say) log(`${TAG} ${name}${end} ${now() - t0}ms`);
      };
      let r;
      try { r = fn.apply(this, args); } catch (e) { done(`! ${errorText(e)}`); throw e; }
      if (r && typeof r.then === 'function') {
        return r.then(
          (v) => { done('<'); return v; },
          (e) => { done(`! ${errorText(e)}`); throw e; },
        );
      }
      done('<');
      return r;
    };
  }
  return out;
}

module.exports = { traceCalls, QUIET, WATCH_MS };
