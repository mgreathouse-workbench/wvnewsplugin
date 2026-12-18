#!/usr/bin/env node
// Run dev/check-spread-files.idjs in InDesign (macOS) and print its result.
//
//   node dev/check-spread-files.mjs --case pair --in <dir> --out <dir> --prefix spike --folios A2,A3
//   node dev/check-spread-files.mjs --case run  --in <dir> --out <dir> --prefix ybb  --folios A1,A2,…,A12
//   node dev/check-spread-files.mjs --case place --in <dir> --out <dir> --prefix ybb --folios A1,A2,…,A12
//
// <in> holds the page files as <prefix>-<folio>.indd; they are only read.
// <out> is where every copy, the run document and the split pages go, plus
// report-<case>.json. InDesign has to be running. Your own documents are not
// touched: the check opens its copies without windows and closes them.
import { execFileSync } from 'node:child_process';
import { mkdirSync, readdirSync, rmSync, writeFileSync, existsSync } from 'node:fs';
import { resolve, dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createRequire } from 'node:module';

const here = dirname(fileURLToPath(import.meta.url));
const require = createRequire(import.meta.url);
const { editionRun } = require('../plugin/wvnews-print/spread-pairs.js');

const opt = {};
for (let i = 2; i < process.argv.length; i += 2) opt[process.argv[i].replace(/^--/, '')] = process.argv[i + 1];
const kase = opt.case;
if (!['pair', 'run', 'place'].includes(kase) || !opt.in || !opt.out || !opt.folios) {
  console.error('usage: check-spread-files.mjs --case pair|run|place --in DIR --out DIR --prefix NAME --folios A2,A3');
  process.exit(2);
}
const folios = opt.folios.split(',');
const inDir = resolve(opt.in);
const outDir = resolve(opt.out);
for (const f of folios) {
  const p = join(inDir, `${opt.prefix}-${f}.indd`);
  if (!existsSync(p)) { console.error(`missing ${p}`); process.exit(2); }
}
mkdirSync(outDir, { recursive: true });
for (const n of readdirSync(outDir)) if (/^(wv_CHECK_|orig-|report-)/.test(n)) rmSync(join(outDir, n));

const run = kase === 'pair' ? null : editionRun(folios.map((folio) => ({ folio })));
const args = {
  case: kase, inDir, outDir, prefix: opt.prefix, folios: run ? run.folios : folios,
  facings: run ? run.facings : [folios],
  linerPages: run ? run.folios.slice(1, -1) : [],
};

const ARGS_KEY = 'wvnews.check-spread-files.args';
const RESULT_KEY = 'wvnews.check-spread-files.result';
const jsx = join(outDir, 'start.jsx');
writeFileSync(jsx, [
  `app.insertLabel(${JSON.stringify(ARGS_KEY)}, ${JSON.stringify(JSON.stringify(args))});`,
  `app.insertLabel(${JSON.stringify(RESULT_KEY)}, '');`,
  `app.doScript(File(${JSON.stringify(join(here, 'check-spread-files.idjs'))}), ScriptLanguage.UXPSCRIPT);`,
  '"started"',
].join('\n'));
const osa = (script) => execFileSync('osascript', ['-e', 'with timeout of 1800 seconds', '-e', script, '-e', 'end timeout'], { encoding: 'utf8' }).trim();
const inDesign = 'tell application id "com.adobe.InDesign"';
const t0 = Date.now();
osa(`${inDesign} to do script (POSIX file ${JSON.stringify(jsx)}) language javascript`);
let result = '';
while (Date.now() - t0 < 20 * 60 * 1000) {
  result = osa(`${inDesign} to do script "app.extractLabel('${RESULT_KEY}')" language javascript`);
  if (result) break;
  execFileSync('sleep', ['2']);
}
osa(`${inDesign} to do script "app.insertLabel('${RESULT_KEY}', ''); app.insertLabel('${ARGS_KEY}', '')" language javascript`);
rmSync(jsx, { force: true });
if (!result) { console.error('no result after 20 minutes'); process.exit(1); }
const r = JSON.parse(result);
for (const s of r.steps) console.log(`${s.error ? '✗' : '✓'} ${s.name} (${s.ms} ms)${s.error ? `: ${s.error}` : ''}`);
for (const f of r.failures) console.log(`FAIL ${f}`);
console.log(`${r.ok ? 'OK' : 'FAILED'} in ${Math.round((Date.now() - t0) / 1000)}s. Report: ${r.report}`);
process.exit(r.ok ? 0 : 1);
