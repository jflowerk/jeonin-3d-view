// 진단: 도면 한 장에서 어떤 글자(기본 '대지면적')가 어디에 어떤 형태로 들어 있는지, 사이트가 그 글자를 읽는지 보여 준다.
// 설계개요를 못 읽을 때 원인(표 개체·긴 여러 줄 글자·도면공간·꺼진 레이어·외부참조)을 찾는 데 씀. 결과는 화면에만 출력.
//
//   node tools/probe.mjs <도면 파일> [찾을 글자]
import { chromium } from 'playwright';
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const [file, key = '대지면적'] = process.argv.slice(2);
if (!file || !fs.existsSync(file)) { console.log('사용법: node tools/probe.mjs <도면 파일> [찾을 글자]'); process.exit(2); }
const TYPES = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript', '.mjs': 'text/javascript', '.wasm': 'application/wasm' };
const srv = http.createServer((q, r) => {
  if (q.url === '/__dwg') { r.writeHead(200, { 'Content-Type': 'application/octet-stream' }); fs.createReadStream(file).pipe(r); return; }
  if (q.url === '/__probe.html') { r.writeHead(200, { 'Content-Type': 'text/html' }); r.end('<!doctype html><meta charset="utf-8"><body>probe</body>'); return; }
  const f = path.join(ROOT, decodeURIComponent(q.url.split('?')[0]).replace(/^\/+/, ''));
  if (!f.startsWith(ROOT) || !fs.existsSync(f) || fs.statSync(f).isDirectory()) { r.writeHead(404); r.end(); return; }
  r.writeHead(200, { 'Content-Type': TYPES[path.extname(f)] || 'application/octet-stream' }); fs.createReadStream(f).pipe(r);
});
await new Promise(ok => srv.listen(0, '127.0.0.1', ok));
const browser = await chromium.launch();
const page = await browser.newPage();
await page.goto(`http://127.0.0.1:${srv.address().port}/__probe.html`);
console.log(`${path.basename(file)}에서 '${key}' 찾는 중…`);
const res = await page.evaluate(async ([name, key]) => {
  const buf = await (await fetch('/__dwg')).arrayBuffer();
  const w = new Worker('/worker.js', { type: 'module' });
  return await new Promise((ok, no) => { w.onmessage = e => { if (e.data.type === 'probe') ok(e.data); else if (e.data.type === 'error') no(new Error(e.data.msg)); }; w.onerror = e => no(new Error(e.message)); w.postMessage({ type: 'probe', buf, name, key }, [buf]); });
}, [path.basename(file), key]);
await browser.close(); srv.close();

console.log('\n[블록별 개체 수 · 많은 순]');
for (const b of res.top) console.log(`  ${b.block}: ${b.n} (${b.types})`);
console.log(`\n['${key}'가 들어 있는 개체 ${res.hits.length}개${res.hits.length >= 20 ? ' 이상' : ''}]`);
for (const h of res.hits) console.log(`  블록 ${h.block} · ${h.type} · 레이어 ${h.layer}${h.layerOff ? '(꺼짐·동결)' : ''}${h.textLen ? ` · 글자 길이 ${h.textLen}` : ''}\n    …${h.snip}…`);
const m = res.ms;
console.log('\n[사이트가 읽는 모형 공간 글자]');
console.log(m.err ? `  오류: ${m.err}` : `  글자 ${m.texts}개 · '${key}' 포함 ${m.keyTexts.length}개${m.keyTexts.length ? ' (' + m.keyTexts.join(' / ') + ')' : ''} · 설계개요 표 인식 ${m.parsed ? '성공' : '실패'}`);
if (m.ov) console.log('  읽은 값: ' + JSON.stringify(m.ov));
