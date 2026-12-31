#!/usr/bin/env node
// Run dev/check-story-boxes.idjs in InDesign (macOS) and print its result.
//
//   node dev/check-story-boxes.mjs --template <.indt> --photo <.jpg> [--wait 30] [--match paginate]
//     [--gray <toned.jpg> --cmyk <toned.jpg>]
//
// --match runs only the cases with that word in their name.
//
// InDesign has to be running. Your own documents are not touched: the check
// works on new documents and closes them. Each case is a
// script of its own.
import { execFileSync } from 'node:child_process';
import { mkdirSync, readdirSync, rmSync, readFileSync, writeFileSync, existsSync } from 'node:fs';
import { resolve, dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));
const opt = { wait: '30', app: '/Applications/Adobe InDesign 2025/Adobe InDesign 2025.app' };
for (let i = 2; i < process.argv.length; i += 2) opt[process.argv[i].replace(/^--/, '')] = process.argv[i + 1];
if (!opt.template || !opt.photo || !existsSync(resolve(opt.template)) || !existsSync(resolve(opt.photo))) {
  console.error('usage: check-story-boxes.mjs --template FILE --photo FILE [--wait SECONDS]');
  process.exit(2);
}
const outDir = resolve(here, '../dist/check');
mkdirSync(outDir, { recursive: true });
const args = { template: resolve(opt.template), photo: resolve(opt.photo), outDir, match: opt.match || '',
  gray: opt.gray ? resolve(opt.gray) : '', cmyk: opt.cmyk ? resolve(opt.cmyk) : '' };

const resultFile = join(outDir, 'result.json');
rmSync(resultFile, { force: true });
const t0 = Date.now();
// A copy of the check and the plugin with nothing to wait for (check-story-boxes.idjs
// says why): no async or await, and a Promise is just what it resolves to.
const run = join(outDir, 'run');
rmSync(run, { recursive: true, force: true });
const SYNC = `const syncPromise = (work) => {
  let value, error, failed = false;
  work((v) => { value = v; }, (e) => { failed = true; error = e; });
  if (failed) throw error;
  return value;
};
`;
const plain = (from, to) => {
  const text = readFileSync(from, 'utf8');
  mkdirSync(dirname(to), { recursive: true });
  writeFileSync(to, SYNC + text.replace(/\basync\s+/g, '').replace(/\bawait\s+/g, '').replace(/\bnew Promise\(/g, 'syncPromise('));
};
const plugin = resolve(here, '../plugin/wvnews-print');
for (const f of readdirSync(plugin).filter((n) => n.endsWith('.js'))) plain(join(plugin, f), join(run, 'plugin/wvnews-print', f));
plain(join(here, 'check-story-boxes.idjs'), join(run, 'dev/check-story-boxes.idjs'));
const jsx = join(outDir, 'start.jsx');
writeFileSync(jsx, `app.doScript(File(${JSON.stringify(join(run, 'dev/check-story-boxes.idjs'))}), ScriptLanguage.UXPSCRIPT);"started"`);

// "do script … language javascript", in raw event codes: a busy InDesign can be
// too slow to tell AppleScript its own words, and then nothing compiles.
const send = (file) => execFileSync('osascript', ['-e', 'with timeout of 200 seconds',
  '-e', `tell application "${opt.app}" to «event K2  dosc» (POSIX file ${JSON.stringify(file)}) given «class doLg»:«constant ScLgJSLg»`,
  '-e', 'end timeout'], { encoding: 'utf8' }).trim();
const r = { steps: [], failures: [], saw: {} };
for (let only = 0, count = 1; only < count; only++) {
  rmSync(resultFile, { force: true });
  writeFileSync(join(outDir, 'args.js'), `module.exports = ${JSON.stringify({ ...args, only })};\n`);
  const from = Date.now();
  send(jsx);
  while (Date.now() - from < Number(opt.wait) * 1000 && !existsSync(resultFile)) execFileSync('sleep', ['0.2']);
  if (!existsSync(resultFile)) { r.failures.push(`case ${only + 1}: no result after ${opt.wait} seconds`); break; }
  execFileSync('sleep', ['0.2']);
  const one = JSON.parse(readFileSync(resultFile, 'utf8'));
  count = one.count;
  r.steps.push(...one.steps); r.failures.push(...one.failures); Object.assign(r.saw, one.saw);
}
// Fill the photo boxes, export each page and close the documents.
const finish = join(outDir, 'finish.jsx');
writeFileSync(finish, `var said = [];
for (var i = app.documents.length - 1; i >= 0; i--) {
  var d = app.documents[i], name = d.extractLabel('wvnews-check');
  if (!name) continue;
  try {
    var items = d.pages[0].allPageItems;
    for (var k = 0; k < items.length; k++) {
      if (/^photo(Frame|-\\d+)$/.test(items[k].label) && items[k] instanceof Rectangle && !items[k].graphics.length) {
        items[k].place(File(${JSON.stringify(args.photo)})); items[k].fit(FitOptions.FILL_PROPORTIONALLY);
      }
    }
    d.exportFile(ExportFormat.PDF_TYPE, File(${JSON.stringify(outDir)} + '/' + name + '.pdf'));
  } catch (e) { said.push(name + ': ' + e); }
  d.close(SaveOptions.NO);
}
said.join(' / ');`);
const said = send(finish);
if (said) r.failures.push(`PDFs: ${said}`);
writeFileSync(resultFile, JSON.stringify(r, null, 1));
for (const s of r.steps) console.log(`${s.error ? '✗' : '✓'} ${s.name} (${s.ms} ms)`);
for (const f of r.failures) console.log(`FAIL ${f}`);
console.log(`${r.failures.length ? 'FAILED' : 'OK'} in ${Math.round((Date.now() - t0) / 1000)}s. Report: ${resultFile}`);
process.exit(r.failures.length ? 1 : 0);
