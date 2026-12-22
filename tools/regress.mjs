// 회귀 시험: 도면 폴더를 실제 사이트(헤드리스 크롬)에 넣고, 화면과 같은 결과(체크리스트·층·동 배치·지붕)를 JSON으로 뽑아
// 기준과 비교한다. 도면과 결과 JSON은 저장소에 올리지 않는다(.gitignore: regress-results/).
//
//   node tools/regress.mjs <도면 폴더> --save            기준 저장  → regress-results/<폴더이름>.json
//   node tools/regress.mjs <도면 폴더>                   기준과 비교 (다르면 종료 코드 1)
//   옵션: --out <파일>  결과 파일 직접 지정 · --show  브라우저 창을 띄워 봄 · --timeout <초> (기본 600)
//         --zip <파일>  끝난 뒤 [스케치업 파일 받기] zip(.rb·.dae·.ifc)을 이 파일로 저장
//         --no-shot  그림을 저장하지 않음(기본은 결과 파일 옆에 3D 전체와 지하층 수평 단면 그림을 PNG로 저장)
import { chromium } from 'playwright';
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const args = process.argv.slice(2), flag = k => args.includes(k), opt = k => { const i = args.indexOf(k); return i >= 0 ? args[i + 1] : null; };
const dir = args.find((a, i) => !a.startsWith('--') && !['--out', '--timeout', '--zip', '--dump'].includes(args[i - 1]));
if (!dir || !fs.existsSync(dir)) { console.log('사용법: node tools/regress.mjs <도면 폴더> [--save] [--out 파일] [--show]'); process.exit(2); }
const out = opt('--out') || path.join(ROOT, 'regress-results', path.basename(path.resolve(dir)) + '.json');
const timeout = (+opt('--timeout') || 600) * 1000;

// 폴더 안 DWG·DXF(하위 폴더 포함) — 사이트의 [도면 폴더 열기]와 같음
const walk = d => fs.readdirSync(d, { withFileTypes: true }).flatMap(e => e.isDirectory() ? walk(path.join(d, e.name)) : /\.(dwg|dxf)$/i.test(e.name) ? [path.join(d, e.name)] : []);
const files = walk(dir);
if (!files.length) { console.log('DWG·DXF 파일이 없습니다: ' + dir); process.exit(2); }

// 정적 서버(사이트 폴더 그대로)
const TYPES = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript', '.mjs': 'text/javascript', '.wasm': 'application/wasm', '.json': 'application/json', '.css': 'text/css' };
// 도면은 /__dwg/<번호>로 내줌(크기 제한 없이 페이지가 받아 감)
const srv = http.createServer((q, r) => {
  const m = q.url.match(/^\/__dwg\/(\d+)$/);
  if (m && files[+m[1]]) { r.writeHead(200, { 'Content-Type': 'application/octet-stream', 'Content-Length': fs.statSync(files[+m[1]]).size }); fs.createReadStream(files[+m[1]]).pipe(r); return; }
  const f = path.join(ROOT, decodeURIComponent(q.url.split('?')[0]).replace(/^\/+/, '') || 'index.html');
  if (!f.startsWith(ROOT) || !fs.existsSync(f) || fs.statSync(f).isDirectory()) { r.writeHead(404); r.end(); return; }
  r.writeHead(200, { 'Content-Type': TYPES[path.extname(f)] || 'application/octet-stream' }); fs.createReadStream(f).pipe(r);
});
await new Promise(ok => srv.listen(0, '127.0.0.1', ok));
const url = `http://127.0.0.1:${srv.address().port}/index.html`;

const t0 = Date.now();
const browser = await chromium.launch({ headless: !flag('--show') });
const page = await browser.newPage({ viewport: { width: 1440, height: 900 }, acceptDownloads: true });
const errors = []; page.on('pageerror', e => { errors.push(e.message); if (flag('--live')) console.log('페이지 오류: ' + e.message); });
if (flag('--live')) page.on('console', m => { if (m.type() === 'error') console.log('콘솔 오류: ' + m.text().slice(0, 300)); });
await page.goto(url, { waitUntil: 'load' });
await page.waitForFunction(() => typeof window.__summary === 'function');
console.log(`도면 ${files.length}개 읽는 중…`);
// [도면 폴더 열기]와 같게: 페이지가 파일을 받아 입력 칸에 넣고 change를 일으킴
await page.evaluate(async names => {
  // 하위 폴더 경로도 브라우저 폴더 선택과 같게 넘김(폴더 이름이 역할 판단 근거가 됨)
  // DataTransfer를 거치면 webkitRelativePath가 지워지므로 페이지의 시험용 표(__relPath)로 넘김
  window.__relPath = Object.fromEntries(names);
  const fl = await Promise.all(names.map(async ([n], i) => new File([await (await fetch('/__dwg/' + i)).blob()], n)));
  const dt = new DataTransfer(); fl.forEach(f => dt.items.add(f));
  const inp = document.getElementById('fPlan'); inp.files = dt.files; inp.dispatchEvent(new Event('change', { bubbles: true }));
}, files.map(f => [path.basename(f), path.relative(path.dirname(path.resolve(dir)), f).split(path.sep).join('/')]));

// 끝났는지: 진행 막대가 멈추고 요약이 5초 동안 그대로면 끝으로 봄
let last = '', same = 0, sum = null;
while (Date.now() - t0 < timeout) {
  await page.waitForTimeout(1000);
  const st = await page.evaluate(() => ({ busy: document.getElementById('prog').classList.contains('on') || !!(window.__S && (window.__S.multiLoading || window.__S.siteBusy || window.__S.ovBusy || window.__S.docBusy)), s: JSON.stringify(window.__summary()) }));
  if (!st.busy && st.s === last && JSON.parse(st.s).plans > 0) { if (++same >= 5) { sum = JSON.parse(st.s); break; } } else same = 0;
  last = st.s;
  if (flag('--live') && (Date.now() - t0) % 60000 < 1100) console.log(Math.round((Date.now() - t0) / 1000) + '초: ' + (JSON.parse(st.s || '{}').status || ''));
}
// 그림: 3D 전체(남동쪽 위에서) + 지하층마다 그 층 바닥 위 1.2m에서 수평으로 잘라 위에서 본 것
const shots = [];
if (sum && !flag('--no-shot')) {
  const stem = out.replace(/\.json$/i, ''), safe = n => String(n).replace(/[\\/:*?"<>|\s]+/g, '_');
  fs.mkdirSync(path.dirname(out), { recursive: true });
  const view = page.locator('#viewer');
  try {
    await page.evaluate(() => { document.querySelector('#secbar [data-sec="off"]').click(); });
    await page.waitForTimeout(800); await view.screenshot({ path: stem + '-3d.png', timeout: 120000 }); shots.push(stem + '-3d.png');
    const fl = await page.evaluate(() => [...document.querySelectorAll('#secFloor option')].map((o, i) => ({ i, name: o.textContent.split(' · ')[0] })));
    const base = fl.filter(f => /^B\d|지하/i.test(f.name.trim()));
    if (base.length) {
      await page.evaluate(() => document.querySelector('#secbar [data-sec="h"]').click());
      for (const f of base) {
        await page.evaluate(i => { const s = document.getElementById('secFloor'); s.value = String(i); s.dispatchEvent(new Event('change')); document.getElementById('secFace').click(); }, f.i);
        await page.waitForTimeout(800); const fn = `${stem}-${safe(f.name.trim())}.png`; await view.screenshot({ path: fn, timeout: 120000 }); shots.push(fn);
      }
      await page.evaluate(() => document.querySelector('#secbar [data-sec="off"]').click());
    }
  } catch (e) { console.log('그림 저장 실패: ' + e.message); }
}
if (sum && opt('--zip')) {
  try {
    const zf = path.resolve(opt('--zip')); fs.mkdirSync(path.dirname(zf), { recursive: true });
    const [dl] = await Promise.all([page.waitForEvent('download'), page.click('#dlZip')]); await dl.saveAs(zf);
    console.log('스케치업·IFC zip 저장: ' + zf);
  } catch (e) { console.log('zip 저장 실패: ' + e.message); }
}
// --dump 파일: 원인 찾기용으로 평면 조각마다 제목·범위·바닥 면적·층 구성을 저장(도면에서 뽑은 값이라 저장소에 넣지 않음)
if (opt('--dump')) {
  const dump = await page.evaluate(() => { const S = window.__S, ar = P => { let a = 0; for (let i = 0; i < P.length; i++) { const p = P[i], q = P[(i + 1) % P.length]; a += p[0] * q[1] - q[0] * p[1]; } return Math.abs(a / 2); };
    return { elvLv: S.elvLv && { name: S.elvLv.name, floors: S.elvLv.floors }, secLv: S.secLv && { typical: S.secLv.typical, list: (S.secLv.list || []).slice(0, 80) }, rows: S.rows, plans: [...S.plans.values()].map(p => ({ id: p.id, titles: p.titles, sheetTitle: p.sheetTitle, box: p.box, shift: p.shift, parts: p.parts, slab: Math.round(p.slabs.reduce((t, q) => t + ar(q), 0) / 1e6), walls: p.walls.rects.length, slabA: p.slabs.map(q => Math.round(ar(q) / 1e6)), dongs: p.dongs, frame: p.frame && [p.frame.x0, p.frame.y0, p.frame.x1, p.frame.y1].map(v => Math.round(v / 1000)),
      ext: Object.fromEntries([['slab', p.slabs.flat()], ['walls', p.walls.rects.flatMap(r => [[r[0], r[1]], [r[2], r[3]]])], ['wallsX', ((p.wallsX && p.wallsX.rects) || []).flatMap(r => [[r[0], r[1]], [r[2], r[3]]])], ['cols', ((p.wallsX && p.wallsX.cols) || []).flat()], ['open', (p.openPts || []).reduce((o, v, i) => (i % 2 ? o[o.length - 1].push(v) : o.push([v]), o), [])]].map(([k, P]) => [k, P.length ? P.reduce((b, q) => [Math.min(b[0], q[0]), Math.min(b[1], q[1]), Math.max(b[2], q[0]), Math.max(b[3], q[1])], [Infinity, Infinity, -Infinity, -Infinity]).map(v => Math.round(v / 1000)) : null])) })) }; });
  fs.writeFileSync(opt('--dump'), JSON.stringify(dump));
}
await browser.close(); srv.close();
if (!sum) { console.log('시간 안에 끝나지 않았습니다(--timeout으로 늘릴 수 있음). 마지막 상태: ' + (last ? JSON.parse(last).status : '')); process.exit(3); }
sum.seconds = Math.round((Date.now() - t0) / 1000); sum.pageErrors = errors;

// 화면처럼 한눈에
const ICON = { ok: '✓', warn: '⚠', bad: '✕', wait: '○' };
console.log(`\n${sum.status} · ${sum.seconds}초${errors.length ? ` · 페이지 오류 ${errors.length}건` : ''}`);
sum.checklist.forEach((c, i) => console.log(`${ICON[c.st] || c.st} ${i + 1}. ${c.title}${c.result ? ' — ' + c.result : ''}\n     근거: ${c.detail}`));
for (const b of sum.buildings) {
  console.log(`· ${b.name} 층별 바닥: ` + b.floors.map(f => `${f.name} ${f.slab ?? '?'}㎡`).join(' · '));
  for (const n of b.notes || []) console.log(`  ${n}`);
}
if (shots.length) console.log('그림: ' + shots.map(f => path.basename(f)).join(' · ') + ` (${path.dirname(out)})`);
for (const b of sum.buildings) console.log(`· ${b.name}: ${b.floors.length}개 층 · 높이 ${b.top}m · 지붕 ${b.roofs.length}곳 ${b.roofs.reduce((t, r) => t + r.m2, 0).toFixed(0)}㎡${b.place ? ` · 배치 ${b.place.ok ? '맞춤' : '못 맞춤'} ${b.place.how}` : ''}`);

if (flag('--save') || !fs.existsSync(out)) {
  fs.mkdirSync(path.dirname(out), { recursive: true }); fs.writeFileSync(out, JSON.stringify(sum, null, 1));
  console.log(`\n기준 저장: ${out}`); process.exit(0);
}

// 기준과 비교
const base = JSON.parse(fs.readFileSync(out, 'utf8')), diffs = [];
const byT = a => new Map(a.map(c => [c.title, c]));
const bc = byT(base.checklist), cc = byT(sum.checklist);
for (const [t, c] of cc) { const b = bc.get(t); if (!b) diffs.push(`+ 체크리스트 새 항목: ${ICON[c.st]} ${t} — ${c.detail}`); else if (b.st !== c.st || b.detail !== c.detail) diffs.push(`~ ${t}\n    전: ${ICON[b.st]} ${b.detail}\n    후: ${ICON[c.st]} ${c.detail}`); }
for (const [t, b] of bc) if (!cc.has(t)) diffs.push(`- 체크리스트 빠진 항목: ${ICON[b.st]} ${t}`);
const bb = new Map(base.buildings.map(b => [b.name, b]));
for (const b of sum.buildings) {
  const o = bb.get(b.name); if (!o) { diffs.push(`+ 새 동: ${b.name}`); continue; } bb.delete(b.name);
  const fl = x => x.floors.map(f => `${f.name}:${f.plan}@${f.z}+${f.h}`).join(' ');
  if (fl(o) !== fl(b)) diffs.push(`~ ${b.name} 층 구성\n    전: ${fl(o)}\n    후: ${fl(b)}`);
  // 층별 바닥 면적(기준에 기록이 있을 때만 비교, 0.5㎡ 넘게 달라진 층만)
  if (o.floors.some(f => f.slab != null)) { const om = new Map(o.floors.map(f => [f.name, f.slab]));
    const ch = b.floors.filter(f => om.has(f.name) && om.get(f.name) != null && Math.abs(om.get(f.name) - f.slab) > 0.5).map(f => `${f.name} ${om.get(f.name)} → ${f.slab}㎡`);
    if (ch.length) diffs.push(`~ ${b.name} 바닥 면적: ${ch.join(' · ')}`); }
  else diffs.push(`? ${b.name} 바닥 면적: 기준에 기록이 없어 비교 못 함(이번 값은 위 '층별 바닥' 줄)`);
  const rf = x => x.roofs.map(r => `${r.floor} ${r.m2}㎡`).join(', ');
  if (rf(o) !== rf(b)) diffs.push(`~ ${b.name} 지붕\n    전: ${rf(o) || '없음'}\n    후: ${rf(b) || '없음'}`);
  if (JSON.stringify(o.place) !== JSON.stringify(b.place)) diffs.push(`~ ${b.name} 배치\n    전: ${JSON.stringify(o.place)}\n    후: ${JSON.stringify(b.place)}`);
}
for (const n of bb.keys()) diffs.push(`- 빠진 동: ${n}`);
if (JSON.stringify(base.roles) !== JSON.stringify(sum.roles)) diffs.push(`~ 파일 역할\n    전: ${base.roles.map(r => r.file + '=' + r.role).join(', ')}\n    후: ${sum.roles.map(r => r.file + '=' + r.role).join(', ')}`);
if (sum.pageErrors.length) diffs.push(`! 페이지 오류: ${sum.pageErrors.join(' / ')}`);
console.log(diffs.length ? `\n기준(${out})과 다른 곳 ${diffs.length}건:\n` + diffs.join('\n') : `\n기준과 같습니다 (${out})`);
console.log(`시간: 전 ${base.seconds}초 → 후 ${sum.seconds}초`);
process.exit(diffs.length ? 1 : 0);
