#!/usr/bin/env node
// Run dev/check-change-snippet.idjs in InDesign (macOS) and print its result.
//
//   node dev/check-change-snippet.mjs --template <YBB .indt> --wheels <.idms> --merch <.idms> --out <dir> [--windows on]
//
// The template and snippets are only read. <out> gets one saved copy and
// report-change-snippet.json. InDesign has to be running. Your own documents
// are not touched: the check works on new documents and closes them.
import { execFileSync } from 'node:child_process';
import { mkdirSync, rmSync, writeFileSync, existsSync } from 'node:fs';
import { resolve, dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));
const opt = {};
for (let i = 2; i < process.argv.length; i += 2) opt[process.argv[i].replace(/^--/, '')] = process.argv[i + 1];
if (!opt.template || !opt.wheels || !opt.merch || !opt.out) {
  console.error('usage: check-change-snippet.mjs --template FILE --wheels FILE --merch FILE --out DIR [--windows on]');
  process.exit(2);
}
for (const k of ['template', 'wheels', 'merch']) {
  if (!existsSync(resolve(opt[k]))) { console.error(`missing ${opt[k]}`); process.exit(2); }
}
const outDir = resolve(opt.out);
mkdirSync(outDir, { recursive: true });
const args = {
  template: resolve(opt.template), wheels: resolve(opt.wheels), merch: resolve(opt.merch),
  outDir, windows: opt.windows === 'on',
};

const ARGS_KEY = 'wvnews.check-change-snippet.args';
const RESULT_KEY = 'wvnews.check-change-snippet.result';
const jsx = join(outDir, 'start.jsx');
writeFileSync(jsx, [
  `app.insertLabel(${JSON.stringify(ARGS_KEY)}, ${JSON.stringify(JSON.stringify(args))});`,
  `app.insertLabel(${JSON.stringify(RESULT_KEY)}, '');`,
  `app.doScript(File(${JSON.stringify(join(here, 'check-change-snippet.idjs'))}), ScriptLanguage.UXPSCRIPT);`,
  '"started"',
].join('\n'));
const osa = (script) => execFileSync('osascript', ['-e', 'with timeout of 600 seconds', '-e', script, '-e', 'end timeout'], { encoding: 'utf8' }).trim();
const inDesign = 'tell application id "com.adobe.InDesign"';
const t0 = Date.now();
osa(`${inDesign} to do script (POSIX file ${JSON.stringify(jsx)}) language javascript`);
let result = '';
while (Date.now() - t0 < 5 * 60 * 1000) {
  result = osa(`${inDesign} to do script "app.extractLabel('${RESULT_KEY}')" language javascript`);
  if (result) break;
  execFileSync('sleep', ['2']);
}
osa(`${inDesign} to do script "app.insertLabel('${RESULT_KEY}', ''); app.insertLabel('${ARGS_KEY}', '')" language javascript`);
rmSync(jsx, { force: true });
if (!result) { console.error('no result after 5 minutes'); process.exit(1); }
const r = JSON.parse(result);
for (const s of r.steps) console.log(`${s.error ? '✗' : '✓'} ${s.name} (${s.ms} ms)${s.error ? `: ${s.error}` : ''}`);
for (const f of r.failures) console.log(`FAIL ${f}`);
console.log(`${r.ok ? 'OK' : 'FAILED'} in ${Math.round((Date.now() - t0) / 1000)}s. Report: ${r.report}`);
process.exit(r.ok ? 0 : 1);
