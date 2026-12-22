// DWG 읽기·분석 워커 (화면 멈춤 방지)
import { LibreDwg, Dwg_File_Type } from './lib/dist/libredwg-web.js';
import * as C from './core.js';

let ixExtra = [];   // 같은 건물의 다른 층 평면도 파일(평면도와 합쳐 펼침)
let lib = null, ix = null, flat = null, stats = null, clusters = [];
const post = (type, data = {}, transfer = []) => self.postMessage({ type, ...data }, transfer);
const say = msg => post('progress', { msg });

let libP = null;
async function getLib() {
  // 여러 파일이 동시에 와도 리더는 한 번만 만든다
  if (!libP) { say('DWG 리더 불러오는 중'); libP = LibreDwg.create(new URL('./lib/wasm', import.meta.url).href).then(l => (lib = l)); }
  return libP;
}

// 외부참조(XREF): 폴더 연결 때 화면이 넘겨 준 DWG 목록(XF)에서 참조 이름과 같은 파일을 찾아 읽음. 한 워커 안에서는 한 번만 읽고 재사용(XC)
let XF = []; const XC = new Map();
const stemOf = n => String(n).normalize('NFC').replace(/^.*[\\/]/, '').replace(/\.(dwg|dxf)$/i, '').replace(/\s+/g, ' ').trim().toLowerCase();
async function loadXrefs(x, seen) {
  x.xrefs = new Map(); x.xused = []; x.xmiss = [];
  const used = new Set();
  for (const e of x.db.entities || []) if (e.type === 'INSERT') used.add(e.name);
  for (const b of x.blocks.values()) for (const e of b.entities || []) if (e.type === 'INSERT') used.add(e.name);
  for (const [name, b] of x.blocks) {
    if (!(b.flags & 4) || !used.has(name)) continue;
    const k = stemOf(name); if (seen.has(k)) continue;
    let xr = XC.get(k);
    if (xr === undefined) {
      // 연결한 폴더 전체(하위 폴더 포함)에서 이름으로 찾음. 같은 이름이 여러 곳에 있으면 가장 최근에 고친 파일
      const f = XF.filter(f => stemOf(f.name) === k).sort((p, q) => (q.lastModified || 0) - (p.lastModified || 0))[0];
      if (!f) { x.xmiss.push(name); continue; }
      say(`외부참조 ${f.name} 읽는 중 (${(f.size / 1e6).toFixed(1)}MB)`);
      try { xr = parse0(await f.arrayBuffer(), f.name); await loadXrefs(xr, new Set([...seen, k])); } catch (e) { xr = null; }
      XC.set(k, xr);
    }
    if (!xr) { x.xmiss.push(name + ' (읽기 실패)'); continue; }
    x.xrefs.set(name, xr); x.xused.push(name);
    for (const n of xr.xmiss) if (!x.xmiss.includes(n)) x.xmiss.push(n);
  }
}
async function parse(buf, name) {
  const x = parse0(buf, name);
  await loadXrefs(x, new Set([stemOf(name)]));
  if (x.xused.length || x.xmiss.length) post('xref', { name, used: x.xused, miss: x.xmiss });
  return x;
}
// 도면 틀(장 테두리) 찾기: 축에 나란한 긴 선으로 된 사각형 중 같은 크기가 2번 이상 나오고, 평면 조각을 가장 많이 담는 크기
function findFrames(flat, info) {
  if (info.length < 2) return [];
  const dims = info.map(p => Math.max(p.box.x1 - p.box.x0, p.box.y1 - p.box.y0)).sort((a, b) => a - b), minL = dims[dims.length >> 1];
  const S = flat.seg, n = flat.segL.length, H = new Map(), V = [], tol = Math.max(50, minL * 0.01), k = v => Math.round(v / tol);
  for (let i = 0; i < n; i++) {
    const ax = S[i * 4], ay = S[i * 4 + 1], bx = S[i * 4 + 2], by = S[i * 4 + 3];
    if (Math.abs(by - ay) < 1 && Math.abs(bx - ax) >= minL) { const x0 = Math.min(ax, bx), x1 = Math.max(ax, bx), key = k(x0) + ',' + k(x1); (H.get(key) || H.set(key, { x0, x1, ys: [] }).get(key)).ys.push(ay); }
    else if (Math.abs(bx - ax) < 1 && Math.abs(by - ay) >= minL * 0.5) V.push([ax, Math.min(ay, by), Math.max(ay, by)]);
  }
  if (V.length > 200000) return [];
  const hasV = (x, y0, y1) => V.some(v => Math.abs(v[0] - x) < tol && Math.abs(v[1] - y0) < tol && Math.abs(v[2] - y1) < tol);
  const rects = [];
  for (const h of H.values()) {
    const ys = [...new Set(h.ys.map(y => Math.round(y)))].sort((a, b) => a - b).filter((y, i, a) => !i || y - a[i - 1] > tol);
    for (let i = 0; i + 1 < ys.length; i++) if (hasV(h.x0, ys[i], ys[i + 1]) && hasV(h.x1, ys[i], ys[i + 1])) rects.push({ x0: h.x0, x1: h.x1, y0: ys[i], y1: ys[i + 1] });
  }
  const sz = new Map();
  for (const r of rects) { const key = k(r.x1 - r.x0) + ',' + k(r.y1 - r.y0); (sz.get(key) || sz.set(key, []).get(key)).push(r); }
  let best = null, bestN = 0;
  for (const rs of sz.values()) {
    if (rs.length < 2) continue;
    const n = info.filter(p => rs.some(r => p.box.x0 >= r.x0 - tol && p.box.x1 <= r.x1 + tol && p.box.y0 >= r.y0 - tol && p.box.y1 <= r.y1 + tol)).length;
    if (n >= 2 && (n > bestN || (n === bestN && best && (rs[0].x1 - rs[0].x0) > (best[0].x1 - best[0].x0)))) { best = rs; bestN = n; }
  }
  return best || [];
}

function parse0(buf, name) {
  const isDxf = /\.dxf$/i.test(name);
  const dwg = lib.dwg_read_data(new Uint8Array(buf), isDxf ? Dwg_File_Type.DXF : Dwg_File_Type.DWG);
  if (!dwg) throw new Error('도면을 열지 못했습니다');
  const db = lib.convert(dwg);
  lib.dwg_free(dwg);
  return C.indexDb(db);
}

function classIds(cls) {
  const o = {};
  for (const s of stats) if (cls[s.name] && cls[s.name] !== 'etc') (o[cls[s.name]] ||= []).push(...s.ids);
  return o;
}

function sendClusters(cls) {
  const ids = classIds(cls);
  const base = (ids.struct || []).concat(ids.wall || []);
  clusters = C.detectClusters(flat, base.length ? base : flat.layerNames.map((_, i) => i));
  const out = [], tr = [];
  for (const c of clusters) {
    const t = C.clipSegments(flat, c, ids, 80000);
    out.push({ id: c.id, box: { x0: c.x0, y0: c.y0, x1: c.x1, y1: c.y1 }, seg: t.seg, cls: t.cls });
    tr.push(t.seg.buffer, t.cls.buffer);
  }
  post('clusters', { clusters: out }, tr);
}

self.onmessage = async ev => {
  const m = ev.data;
  try {
    if (m.type === 'xfiles') { XF = m.files || []; XC.clear(); return; }
    if (m.type === 'open') {
      await getLib();
      say(`${m.name} 읽는 중 (${(m.buf.byteLength / 1e6).toFixed(1)}MB)`);
      const t0 = performance.now();
      const x = await parse(m.buf, m.name);
      const levels = C.extractLevels(x);
      if (m.role === 'level') { post('levels', { levels, name: m.name }); return; }
      ix = x; ixExtra = [];
      for (const e of m.extra || []) { say(`${e.name} 읽는 중 (${(e.buf.byteLength / 1e6).toFixed(1)}MB)`); const ex = await parse(e.buf, e.name); ixExtra.push(ex);
        const lv = C.extractLevels(ex); for (const q of lv.list) { const o = levels.list.find(r => r.v === q.v); if (o) o.c += q.c; else levels.list.push({ ...q }); } levels.list.sort((p, q) => p.v - q.v); if (!levels.typical) levels.typical = lv.typical; }
      const cands = C.blockCandidates(ix);
      post('opened', { cands: cands.slice(0, 60), def: C.defaultBlock(cands), levels, ms: Math.round(performance.now() - t0) });
    } else if (m.type === 'doc') {
      // 입면도·마감도면: 글자만 펼쳐(선은 건너뜀) 층 레벨과 외부 마감·창호 문구를 읽는다
      await getLib();
      const t0 = performance.now();
      let r = { name: m.name, role: m.role, lv: null, notes: { ext: [], win: [] } };
      try { const dx = await parse(m.buf, m.name), F = C.flattenBlock(dx, '*Model_Space', { textOnly: true });
        r = { ...r, lv: m.role === 'elev' || m.role === 'sec' ? C.elevLevels(F.texts) : null, notes: C.docNotes(F.texts), nText: F.texts.length }; }
      catch (e) { r.err = String(e && e.message || e); }
      post('doc', { ...r, ms: Math.round(performance.now() - t0) });
    } else if (m.type === 'area') {
      await getLib();
      say(`면적표 ${m.name} 읽는 중`);
      const ax = await parse(m.buf, m.name);
      const A = C.extractAreaPlan(ax);
      if (!A.groups.length) { post('area', { name: m.name, groups: [], msg: A.nTitles ? '층 제목은 찾았지만 컬러링 해치가 없습니다' : '"○층 면적 산출근거표" 제목을 찾지 못했습니다' }); return; }
      const out = [];
      let k = 0;
      for (const g of A.groups) {
        say(`면적표 층 맞추는 중 ${++k}/${A.groups.length}`);
        const res = C.alignArea(g, m.plans);
        if (!res.length) continue;
        // 겹침 점수(벽 꼭짓점 투표)가 10% 안으로 비슷하면 바닥 윤곽이 더 잘 겹치는 쪽
        const top = res.slice().sort((a, b) => b.votes - a.votes)[0];
        const best = res.filter(r => r.votes >= top.votes * 0.9).sort((a, b) => b.fit - a.fit)[0];
        const pl = m.plans.find(p => p.id === best.plan), b = pl.box, pad = 6000;
        const pieces = g.pieces.filter(p => p.cx + best.dx > b.x0 - pad && p.cx + best.dx < b.x1 + pad && p.cy + best.dy > b.y0 - pad && p.cy + best.dy < b.y1 + pad)
          .map(p => ({ code: p.code, L: p.L, a: +p.a.toFixed(2), loops: p.loops.map(l => l.map(q => [Math.round(q[0] + best.dx), Math.round(q[1] + best.dy)])), names: p.names.map(n => ({ t: n.t, x: Math.round(n.x + best.dx), y: Math.round(n.y + best.dy) })) }));
        let outline = []; try { outline = C.areaOutline(pieces, pl.walls); } catch (e) { outline = []; }
        out.push({ title: g.title, lo: g.lo, hi: g.hi, plan: best.plan, votes: best.votes, fit: +best.fit.toFixed(2), pieces, outline });
      }
      post('area', { name: m.name, groups: out });
    } else if (m.type === 'overview') {
      await getLib(); say(`설계개요 ${m.name} 읽는 중`);
      const ox = await parse(m.buf, m.name); let ov = null;
      try { ov = C.parseOverview(C.flattenBlock(ox, '*Model_Space')); } catch (e) { ov = null; }
      post('overview', { name: m.name, ov });
    } else if (m.type === 'probe') {
      // 진단(tools/probe.mjs): 글자가 어느 블록·어떤 종류·어느 레이어에 있는지, 사이트가 읽는 글자에 들어가는지
      await getLib(); const x = await parse(m.buf, m.name), key = m.key || '대지면적', sqz = v => String(v).replace(/\\[A-Za-z][^;]*;|\\P|[{}\s]/g, '');
      const hits = [], types = {};
      for (const [bn, b] of x.blocks) for (const e of b.entities || []) {
        (types[bn] ||= {})[e.type] = (types[bn][e.type] || 0) + 1;
        let js = ''; try { js = JSON.stringify(e); } catch (er) { continue; }
        const i = sqz(js).indexOf(key); if (i < 0 || hits.length >= 20) continue;
        const L = x.layers.get(e.layer || '0');
        hits.push({ block: bn, type: e.type, layer: e.layer || '0', layerOff: !!(L && (L.off || L.frozen || (L.flags & 1))), textLen: String(e.text || '').length, snip: sqz(js).slice(Math.max(0, i - 30), i + 60) });
      }
      const top = Object.entries(types).map(([bn, t]) => ({ block: bn, n: Object.values(t).reduce((a, b) => a + b, 0), types: Object.entries(t).sort((a, b) => b[1] - a[1]).slice(0, 6).map(([k, v]) => k + ' ' + v).join(', ') })).sort((a, b) => b.n - a.n).slice(0, 8);
      let ms = null; try { const f = C.flattenBlock(x, '*Model_Space'); ms = { texts: f.texts.length, keyTexts: f.texts.filter(t => sqz(t.t).includes(key)).map(t => t.t).slice(0, 5), parsed: false }; const ov = C.parseOverview(f); ms.parsed = !!ov; if (ov) ms.ov = { site: ov.site, bldgArea: ov.bldgArea, gfa: ov.gfa, bcr: ov.bcr, far: ov.far, floors: ov.floors && ov.floors.text, height: ov.height, addr: ov.addr ? '(있음)' : null, bldgs: (ov.bldgs || []).map(b => ({ name: b.name, kind: b.kind, fp: b.fp, floors: b.floors })) }; } catch (er) { ms = { err: String(er.message || er) }; }
      post('probe', { name: m.name, key, hits, top, ms });
    } else if (m.type === 'site') {
      // 배치도: 동 이름 근처 선에 각 동 1층 외곽을 맞춤(평면 작업 상태는 건드리지 않음)
      await getLib();
      say(`배치도 ${m.name} 읽는 중`);
      const sx = await parse(m.buf, m.name);
      const cands = C.blockCandidates(sx);
      say('배치도 선 정리 중');
      const sf = C.flattenBlock(sx, '*Model_Space');
      say('동 위치 맞추는 중');
      const res = C.placeOnSite(sf, m.bldgs);
      const labs = res.filter(r => r.label).map(r => r.label);
      // 대지·시설: 동 이름이 레이어 이름에 들어간 외부참조(동별 평면)는 빼고 봄
      say('대지 경계·시설 찾는 중');
      const esc = t => t.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), skip = m.bldgs.length ? new RegExp(m.bldgs.map(b => esc(b.name)).join('|') + '|평면도') : null;
      // 위치를 맞춘 동 외곽(배치도 좌표) — 연결통로 추정용
      const placed = res.map((r, i) => { if (!r.label) return null; const c = Math.cos(r.rot), s2 = Math.sin(r.rot); return { name: m.bldgs[i].name, polys: m.bldgs[i].polys.map(P => P.map(q => [c * q[0] - s2 * q[1] + r.tx, s2 * q[0] + c * q[1] + r.ty])) }; }).filter(Boolean);
      let sa = null; try { sa = C.siteAnalyze(sf, m.ov || null, labs, skip, { placed }); } catch (e) { sa = { err: String(e.message || e) }; }
      // 단일 동인데 배치도에 동 이름이 없으면: 찾은 대지 경계 안에서 1층 외곽 모양으로 위치를 찾음(대지 경계처럼 평면도 외부참조 레이어도 씀)
      if (m.bldgs.length === 1 && !res[0].label && sa && !sa.err && sa.lot) {
        say('대지 안에서 건물 위치 찾는 중');
        const L = sa.lot.pts, xs = L.map(q => q[0]), ys = L.map(q => q[1]), cx = (Math.min(...xs) + Math.max(...xs)) / 2, cy = (Math.min(...ys) + Math.max(...ys)) / 2;
        const R0 = Math.hypot(Math.max(...xs) - Math.min(...xs), Math.max(...ys) - Math.min(...ys)) / 2 + 5000;
        // 동 가운데는 대지 안에 있으므로, 대지 범위에서 동 크기만큼 넓힌 곳의 선만 봄
        const bp = m.bldgs[0].polys.flat(), bw = bp.length ? Math.hypot(Math.max(...bp.map(q => q[0])) - Math.min(...bp.map(q => q[0])), Math.max(...bp.map(q => q[1])) - Math.min(...bp.map(q => q[1]))) : 0, pad = bw + 5000;
        const box = { x0: Math.min(...xs) - pad, x1: Math.max(...xs) + pad, y0: Math.min(...ys) - pad, y1: Math.max(...ys) + pad };
        try { const r1 = C.placeOnSite(sf, [{ ...m.bldgs[0], anchor: { x: cx, y: cy, R: R0, poly: L } }], { skipLayer: /$^/, box })[0]; res[0] = { ...r1, label: r1.ok ? r1.label : null }; } catch (e) { }
      }
      const R = P => P ? P.map(q => [Math.round(q[0]), Math.round(q[1])]) : null;
      if (sa && !sa.err) { if (sa.lot) sa.lot.pts = R(sa.lot.pts); sa.items.forEach(it => it.pts = R(it.pts)); sa.bldgFp.forEach(b => b.pts = R(b.pts)); (sa.bridges || []).forEach(b => b.pts = R(b.pts)); }
      // 배치도 근거 보기(2D)용: 대지(없으면 동 위치) 둘레 선만 추려 보냄. 짧은 선은 빼고 25만 개를 넘으면 긴 선부터
      let bg = null, placedPts = [];
      try {
        placedPts = res.map((r, i) => { if (!r.label && !r.ok) return null; const c = Math.cos(r.rot || 0), s2 = Math.sin(r.rot || 0); return { name: m.bldgs[i].name, polys: m.bldgs[i].polys.map(P => R(P.map(q => [c * q[0] - s2 * q[1] + (r.tx || 0), s2 * q[0] + c * q[1] + (r.ty || 0)]))) }; }).filter(Boolean);
        const ref = (sa && !sa.err && sa.lot ? sa.lot.pts : null) || placedPts.flatMap(b => b.polys.flat());
        if (ref && ref.length) {
          const xs = ref.map(q => q[0]), ys = ref.map(q => q[1]), w = Math.max(...xs) - Math.min(...xs), h = Math.max(...ys) - Math.min(...ys), pad = Math.max(20000, 0.35 * Math.max(w, h));
          const x0 = Math.min(...xs) - pad, x1 = Math.max(...xs) + pad, y0 = Math.min(...ys) - pad, y1 = Math.max(...ys) + pad;
          const S0 = sf.seg, keep = [], len = [];
          for (let i = 0; i < S0.length; i += 4) {
            const a = S0[i], b = S0[i + 1], c = S0[i + 2], d = S0[i + 3];
            if ((a < x0 && c < x0) || (a > x1 && c > x1) || (b < y0 && d < y0) || (b > y1 && d > y1)) continue;
            const l = Math.hypot(c - a, d - b); if (l < 300) continue; keep.push(i); len.push(l);
          }
          let idx = keep; const MAX = 250000;
          if (keep.length > MAX) { const t = len.slice().sort((p, q) => q - p)[MAX - 1]; idx = keep.filter((_, k) => len[k] >= t).slice(0, MAX); }
          const f = new Float32Array(idx.length * 4); idx.forEach((i, k) => { f[k * 4] = S0[i] - x0; f[k * 4 + 1] = S0[i + 1] - y0; f[k * 4 + 2] = S0[i + 2] - x0; f[k * 4 + 3] = S0[i + 3] - y0; });
          bg = { x0, y0, x1, y1, seg: f, n: idx.length, total: keep.length };
        }
      } catch (e) { bg = null; }
      post('site', { name: m.name, res, sa, north: C.northOf(sx), n: cands.length, bg, placedPts }, bg ? [bg.seg.buffer] : []);
    } else if (m.type === 'planlines') {
      // AI 검토용: 평면 범위(boxes)마다 원본 선과 선의 레이어 성격(1 구조벽, 2 기타 벽·판넬, 3 창호, 0 그 밖)을 보냄. 따로 띄운 워커에서만 씀
      await getLib();
      const x = await parse(m.buf, m.name), cands = C.blockCandidates(x); let fl = C.flattenBlock(x, C.defaultBlock(cands));
      for (const e of m.extra || []) { const ex = await parse(e.buf, e.name); fl = C.mergeFlat(fl, C.flattenBlock(ex, C.defaultBlock(C.blockCandidates(ex)))); }
      const code = fl.layerNames.map(n => { const c = C.classifyLayer(n); return c === 'struct' ? 1 : c === 'wall' || c === 'panel' ? 2 : c === 'open' ? 3 : c === 'grid' || c === 'etc' ? 9 : 0; });
      const out = [], tr = [], Sg = fl.seg, MAX = 200000;
      for (const b of m.boxes) {
        const pad = Math.max(3000, 0.04 * Math.max(b.x1 - b.x0, b.y1 - b.y0)), X0 = b.x0 - pad, Y0 = b.y0 - pad, X1 = b.x1 + pad, Y1 = b.y1 + pad;
        const keep = [];
        for (let i = 0; i < fl.segL.length; i++) { const k = code[fl.segL[i]]; if (k === 9) continue; const ax = Sg[4 * i], ay = Sg[4 * i + 1], bx = Sg[4 * i + 2], by = Sg[4 * i + 3];
          if (Math.max(ax, bx) < X0 || Math.min(ax, bx) > X1 || Math.max(ay, by) < Y0 || Math.min(ay, by) > Y1) continue; if (Math.abs(bx - ax) + Math.abs(by - ay) < 50) continue; keep.push(i); }
        let idx = keep; if (keep.length > MAX) { const L = keep.map(i => Math.hypot(Sg[4 * i + 2] - Sg[4 * i], Sg[4 * i + 3] - Sg[4 * i + 1])); const t = L.slice().sort((p, q) => q - p)[MAX - 1]; idx = keep.filter((_, k) => L[k] >= t).slice(0, MAX); }
        const f = new Float32Array(idx.length * 4), c = new Uint8Array(idx.length);
        idx.forEach((i, k) => { f[4 * k] = Sg[4 * i] - b.x0; f[4 * k + 1] = Sg[4 * i + 1] - b.y0; f[4 * k + 2] = Sg[4 * i + 2] - b.x0; f[4 * k + 3] = Sg[4 * i + 3] - b.y0; c[k] = code[fl.segL[i]]; });
        // 실 이름 등 글자(원본 보기용, 3000개까지): 숫자만인 글자(치수·레벨)는 뺌
        const tx = []; for (const t of fl.texts) { if (t.x < X0 || t.x > X1 || t.y < Y0 || t.y > Y1 || !/[가-힣A-Za-z]/.test(t.t)) continue; tx.push({ t: t.t, x: t.x - b.x0, y: t.y - b.y0 }); if (tx.length >= 3000) break; }
        out.push({ id: b.id, seg: f, cls: c, n: idx.length, total: keep.length, pad, tx }); tr.push(f.buffer, c.buffer);
      }
      post('planlines', { name: m.name, boxes: out }, tr);
    } else if (m.type === 'block') {
      say('블록을 풀어 선으로 만드는 중');
      flat = C.flattenBlock(ix, m.name);
      for (const ex of ixExtra) flat = C.mergeFlat(flat, C.flattenBlock(ex, C.defaultBlock(C.blockCandidates(ex))));
      stats = C.layerStats(flat);
      const layers = stats.map(s => ({ name: s.name, count: s.count, cls: s.cls }));
      post('layers', { layers, segs: flat.segL.length });
      say('층별 평면 찾는 중');
      sendClusters(Object.fromEntries(layers.map(l => [l.name, l.cls])));
    } else if (m.type === 'reclusters') {
      say('층별 평면 다시 찾는 중');
      sendClusters(m.cls);
    } else if (m.type === 'build') {
      const ids = classIds(m.cls);
      // 외곽선·평면 맞춤·실 구획은 구조벽만으로(도면마다 흔들리지 않게). 기타 벽·판넬은 3D와 외피 판단에만 따로 쓴다
      const wallIds = ids.struct || [];
      const xIds = m.opt.dry ? (ids.wall || []).concat(ids.panel || []) : (ids.panel || []);
      const openUse = new Uint8Array(flat.layerNames.length); for (const i of (ids.open || [])) openUse[i] = 1;
      const info = [];
      let k = 0;
      for (const c of clusters) {
        if (!m.use.includes(c.id)) continue;
        say(`벽·슬래브 인식 중 ${++k}/${m.use.length}`);
        const walls = C.detectWalls(flat, c, wallIds, { tmin: m.opt.tmin, tmax: m.opt.tmax });
        const wallsX = xIds.length ? C.detectWalls(flat, { x0: c.x0 - 3000, y0: c.y0 - 3000, x1: c.x1 + 3000, y1: c.y1 + 3000 }, xIds, { tmin: Math.min(m.opt.tmin, 40), tmax: m.opt.tmax }) : { rects: [], cols: [] };
        // 긴 구조벽 선이 여러 벽의 한쪽 면일 때 빠지는 벽(사선 옹벽 등): 3D·외피에만 더함(외곽선·평면 맞춤·층 묶음은 위 구조벽 그대로)
        if (walls.extra && walls.extra.length) wallsX.rects.push(...walls.extra);
        delete walls.extra;
        // 한 면이 빠진 큰 기둥(ㄷ): 표시용으로만 wallsX.cols에(외곽선 등 계산은 위 구조벽 그대로)
        if (walls.colsX && walls.colsX.length) (wallsX.cols ||= []).push(...walls.colsX);
        delete walls.colsX;
        // 창호(CW·창·문) 선이 지나는 자리: 500mm 칸마다 한 점(외피가 유리인지 판단하는 근거)
        const openPts = []; { const seen = new Set(), Sg = flat.seg;
          for (let i = 0; i < flat.segL.length; i++) { if (!openUse[flat.segL[i]]) continue; const ax = Sg[4 * i], ay = Sg[4 * i + 1], bx = Sg[4 * i + 2], by = Sg[4 * i + 3];
            if (ax < c.x0 - 3000 || ax > c.x1 + 3000 || ay < c.y0 - 3000 || ay > c.y1 + 3000) continue; const L = Math.hypot(bx - ax, by - ay), n = Math.max(1, Math.ceil(L / 500));
            for (let t = 0; t <= n; t++) { const x = ax + (bx - ax) * t / n, y = ay + (by - ay) * t / n, k = Math.floor(x / 500) + ',' + Math.floor(y / 500); if (!seen.has(k)) { seen.add(k); openPts.push(Math.round(x), Math.round(y)); } } } }
        const fp = C.footprintBest(flat, c, walls, ids, { close: m.opt.close || 0 });
        let rooms = [], gridN = null;
        try { rooms = C.detectRooms(flat, c, fp.polys, { barrier: (ids.struct || []).concat(ids.wall || [], ids.open || []), core: ids.core || [], walls }); } catch (e) { rooms = []; }
        try { gridN = C.gridNamed(flat, c, ids.grid || []); } catch (e) { gridN = null; }
        // 평면 둘레의 층 주기(옥탑층, 1층 지붕, 지하2층 등)
        const pad = 20000, TW = /옥탑|지붕|ROOF|PH|펜트|기준층|평면도|^\s*(지하\s*)?\d+\s*(~\s*\d+\s*)?층/;
        const titles = [...new Set(flat.texts.filter(x => x.x > c.x0 - pad && x.x < c.x1 + pad && x.y > c.y0 - pad && x.y < c.y1 + pad && x.t.length <= 20 && TW.test(x.t)).map(x => x.t))].slice(0, 8);
        info.push({ id: c.id, titles, box: { x0: c.x0, y0: c.y0, x1: c.x1, y1: c.y1 }, walls, wallsX, openPts, slabs: fp.polys, R: fp.R, rooms, gridN,
          core: C.anchorPoints(flat, c, ids.core || []), grid: C.gridLines(flat, c, ids.grid || []) });
      }
      // 층 제목 묶기: 제목 없는 조각 평면은 같은 장 아래의 'N층 평면도' 제목에 붙임(한 층이 여러 조각)
      // 층 제목: 'N층 평면도', 범위 제목('기준층 평면도 (A동:18F~33F)', '지상11~14층 평면도'), '옥탑(N층) 평면도'(옥탑지붕 평면도는 지붕이라 아님)
      const FT = { test: s => /^(지하|지상)?(\d+)층평면/.test(s) || (/평면/.test(s) && /\d+(F|층)?~(지하|지상)?\d+(F|층)/i.test(s)) || /^옥탑(\d+층)?평면/.test(s) };
      let ft = flat.texts.filter(t => FT.test(String(t.t).replace(/\s/g, '')));
      if (ft.some(t => !String((flat.layerNames || [])[t.l] || '').includes('|'))) ft = ft.filter(t => !String((flat.layerNames || [])[t.l] || '').includes('|'));
      // 도면 틀(장 테두리): 같은 크기 사각 테두리가 2번 이상 반복되고 평면 조각을 가장 많이 담는 것. 조각과 제목은 같은 장 안에서만 짝지음
      const frames = findFrames(flat, info), frameOf = (x, y) => frames.find(f => x >= f.x0 && x <= f.x1 && y >= f.y0 && y <= f.y1) || null;
      for (const p of info) p.frame = frameOf((p.box.x0 + p.box.x1) / 2, (p.box.y0 + p.box.y1) / 2);
      const inF = (t, f) => !f || frameOf(t.x, t.y) === f;
      // 평면 둘레 글자 중 '층 제목'으로 인정하는 것: N층·NF로 시작, 지붕·옥탑으로 시작하거나 지붕으로 끝남
      // ('1단용-지붕형' 같은 기호 설명이나 '(PIT평면도)' 같은 참조 표시는 제목이 아님)
      // 'NF 지붕'·'6층 지붕'처럼 층 번호로 시작해 지붕으로 끝나는 글자는 평면 옆에 보이는 아래층 지붕 표시라 제목이 아님(장 제목을 따름)
      const OWN = t => { t = String(t).trim(); if (/^(지하|지상)?\s*\d+\s*(층|F)/i.test(t) && /지붕/.test(t)) return false; return /^(지하|지상)?\s*\d+\s*(~\s*\d+\s*)?(층|F\b)|^(옥탑|지붕|ROOF|PH\b|펜트)/i.test(t); };
      // 모든 'OO 평면도' 제목(PIT·기준층 평면도 포함): 가장 가까운 제목이 층 제목일 때만 그 층으로 봄
      // 외부참조 안의 '평면도' 글자는 참조 도면 자신의 표시(장마다 같은 자리에 겹쳐 있음)라, 이 도면에 제목이 있으면 후보에서 뺌
      const isX = t => String((flat.layerNames || [])[t.l] || '').includes('|');
      let st = flat.texts.filter(t => String(t.t).length <= 60 && /평면도/.test(t.t));
      if (st.some(t => !isX(t))) st = st.filter(t => !isX(t));
      for (const p of info) {
        const own = p.titles.find(OWN);
        const cx = (p.box.x0 + p.box.x1) / 2;
        // 제목은 평면 아래에 있음. 찾는 거리는 평면 크기에 비례(큰 평면을 작은 축척으로 그린 장은 제목이 더 멀리 있음)
        const bw = p.box.x1 - p.box.x0, bh = p.box.y1 - p.box.y0;
        const near = q => q.filter(t => t.y < p.box.y0 + 2000 && (p.frame ? inF(t, p.frame) : p.box.y0 - t.y < Math.max(60000, 0.7 * bh) && Math.abs(t.x - cx) < Math.max(150000, 0.6 * bw))).sort((a, b) => Math.hypot(a.x - cx, a.y - p.box.y0) - Math.hypot(b.x - cx, b.y - p.box.y0));
        // 가까운 제목부터 보되, 층 제목이 아닌 제목(PIT 평면도 등)이 다른 조각 바로 아래에 있으면 그 조각의 제목이므로 건너뜀
        const edge = (t, q) => Math.hypot(Math.max(0, q.box.x0 - t.x, t.x - q.box.x1), Math.max(0, q.box.y0 - t.y));
        let cand = [];
        // 층 제목이 아닌 제목은 조각 바로 아래(가로 범위 안)에 있을 때만 막음(장 옆 표제란의 글자는 건너뜀)
        const under = (t, b) => t.x >= b.x0 - 0.1 * (b.x1 - b.x0) && t.x <= b.x1 + 0.1 * (b.x1 - b.x0);
        for (const t of near(st)) { if (FT.test(String(t.t).replace(/\s/g, ''))) { cand = [t]; break; } if (!under(t, p.box)) continue; const d = edge(t, p); if (!info.some(q => q !== p && edge(t, q) < d)) break; }
        if (!own && cand[0]) { p.titles.unshift(String(cand[0].t).trim()); p.sheetTitle = [cand[0].x, cand[0].y]; }
        else if (own && cand[0]) p.sheetTitle = [cand[0].x, cand[0].y];
      }
      // 한 장에 여러 조각(예: 저층부 위 타워 여러 개)이 떨어져 그려져 위 규칙으로 제목을 못 찾은 경우:
      // 가까운 조각끼리 묶어(장과 장 사이는 더 멀리 떨어짐) 묶음 아래의 층 제목을 묶음 전체에 붙임
      // 구조벽이 없는 조각(열쇠 그림·외곽 표시 등)은 층이 아니므로 묶음에서 뺌. 제목 후보는 층 제목만이 아니라 모든 'OO 평면도'
      // (PIT·기준층 평면도 등) → 가장 가까운 제목이 층 제목일 때만 붙임
      { const need = info.filter(p => !p.titles.some(OWN));
        if (need.length && ft.length) {
          const gp = info.map((_, i) => i), root = i => gp[i] === i ? i : (gp[i] = root(gp[i]));
          const gap = (a, b) => Math.max(a.x0 - b.x1, b.x0 - a.x1, a.y0 - b.y1, b.y0 - a.y1, 0);
          const solid = p => p.walls.rects.length > 0;
          // 묶는 거리는 작은 쪽 조각 크기 기준(큰 조각 옆이라고 멀리 있는 조각까지 묶지 않게)
          for (let i = 0; i < info.length; i++) for (let j = i + 1; j < info.length; j++) { if (!solid(info[i]) || !solid(info[j]) || info[i].frame !== info[j].frame) continue; const A = info[i].box, B = info[j].box, d = Math.min(Math.max(A.x1 - A.x0, A.y1 - A.y0), Math.max(B.x1 - B.x0, B.y1 - B.y0));
            if (gap(A, B) < Math.max(20000, 0.4 * d)) gp[root(i)] = root(j); }
          const G = new Map(); info.forEach((p, i) => { const r = root(i); (G.get(r) || G.set(r, []).get(r)).push(p); });
          for (const g of G.values()) {
            const x0 = Math.min(...g.map(p => p.box.x0)), x1 = Math.max(...g.map(p => p.box.x1)), y0 = Math.min(...g.map(p => p.box.y0)), y1 = Math.max(...g.map(p => p.box.y1)), cx = (x0 + x1) / 2;
            if (!g.some(solid)) continue;
            const gf = g[0].frame;
            const cs = st.filter(t => t.y < y0 + 2000 && (gf ? inF(t, gf) : y0 - t.y < Math.max(60000, 1.5 * (y1 - y0)) && Math.abs(t.x - cx) < Math.max(150000, x1 - x0))).sort((a, b) => Math.hypot(a.x - cx, a.y - y0) - Math.hypot(b.x - cx, b.y - y0));
            // 가장 가까운 층 제목. 그보다 가까운 층 제목 아닌 제목이 묶음 바로 아래에 있으면(PIT 평면도 등) 붙이지 않음
            let c = null; for (const t of cs) { if (FT.test(String(t.t).replace(/\s/g, ''))) { c = t; break; } if (t.x >= x0 - 0.1 * (x1 - x0) && t.x <= x1 + 0.1 * (x1 - x0)) break; }
            if (!c) continue;
            for (const p of g) if (need.includes(p) && solid(p) && !p.sheetTitle) { p.titles.unshift(String(c.t).trim()); p.sheetTitle = [c.x, c.y]; }
          }
        } }
      // 조각마다 가까운 동 이름 글자('지산A동', 'B동' 등): 범위 제목이 동별로 층수를 나눌 때(A동, B동:18F~33F / E동:18F~30F) 씀
      { const dt = flat.texts.filter(t => String(t.t).length <= 12 && /([A-Z0-9]+|[가-힣])\s*동$/i.test(String(t.t).trim()));
        for (const p of info) { const b = p.box, lim = Math.max(15000, 0.25 * Math.max(b.x1 - b.x0, b.y1 - b.y0)), out = [];
          for (const t of dt) { const d = Math.hypot(Math.max(0, b.x0 - t.x, t.x - b.x1), Math.max(0, b.y0 - t.y, t.y - b.y1)); if (d > lim) continue;
            const n = String(t.t).trim().match(/([A-Z0-9]+|[가-힣])\s*동$/i)[1].toUpperCase(), o = out.find(q => q.n === n), at = [Math.round(t.x), Math.round(t.y)]; if (o) { o.d = Math.min(o.d, d); o.at.push(at); } else out.push({ n, d: Math.round(d), at: [at] }); }
          p.dongs = out.sort((a, c) => a.d - c.d); }
        // 동 이름이 없는 조각(옥탑 장 등): 다른 장에서 장 테두리 기준 같은 자리에 있는 조각의 동을 따름(작은 쪽의 60% 이상 겹치는 것 중 IoU가 가장 큰 것)
        const rel = p => ({ x0: p.box.x0 - p.frame.x0, y0: p.box.y0 - p.frame.y0, x1: p.box.x1 - p.frame.x0, y1: p.box.y1 - p.frame.y0 });
        for (const p of info) { if (p.dongs.length || !p.frame) continue; const a = rel(p); let best = null, bi = 0;
          for (const q of info) { if (q === p || !q.frame || q.frame === p.frame || !q.dongs.length || q.dongs[0].d < 0) continue; const b = rel(q);
            const ix = Math.max(0, Math.min(a.x1, b.x1) - Math.max(a.x0, b.x0)), iy = Math.max(0, Math.min(a.y1, b.y1) - Math.max(a.y0, b.y0)), I = ix * iy;
            const sa = (a.x1 - a.x0) * (a.y1 - a.y0), sb = (b.x1 - b.x0) * (b.y1 - b.y0), U = sa + sb - I, iou = U > 0 ? I / U : 0; if (I >= 0.6 * Math.min(sa, sb) && iou > bi) { bi = iou; best = q; } }
          if (best) p.dongs = [{ n: best.dongs[0].n, d: -1, via: best.id }]; } }
      // 상부 오픈(통층) 표기: 같은 제목 묶음 범위 안에 긴 X자 대각선이 2개 이상
      // 같은 층 이름(지하N·N층)의 조각끼리 묶음(제목 글자 위치는 표제란 등으로 갈릴 수 있어 쓰지 않음)
      const fk = p => { const t = p.titles.join(' ').replace(/\s/g, ''); if (/지붕|ROOF|옥탑/i.test(t) && !/\d+층/.test(t)) return null; const m = t.match(/(지하)?(\d+)층/); return m ? (m[1] ? 'B' : '') + m[2] : null; };
      const groups = new Map(); for (const p of info) { const k = fk(p); if (k) (groups.get(k) || groups.set(k, []).get(k)).push(p); }
      for (const g of groups.values()) {
        if (g.length < 2) continue;
        const x0 = Math.min(...g.map(p => p.box.x0)), x1 = Math.max(...g.map(p => p.box.x1)), y0 = Math.min(...g.map(p => p.box.y0)), y1 = Math.max(...g.map(p => p.box.y1));
        const S = flat.seg, minL = Math.min(x1 - x0, y1 - y0) * 0.25; let n = 0;
        for (let i = 0; i < flat.segL.length && n < 4; i++) {
          const ax = S[i * 4], ay = S[i * 4 + 1], bx = S[i * 4 + 2], by = S[i * 4 + 3];
          if (Math.min(ax, bx) < x0 || Math.max(ax, bx) > x1 || Math.min(ay, by) < y0 || Math.max(ay, by) > y1) continue;
          const L = Math.hypot(bx - ax, by - ay); if (L < minL) continue;
          const a = Math.abs(Math.atan2(by - ay, bx - ax) * 180 / Math.PI) % 90; if (a > 20 && a < 70) n++;
        }
        if (n >= 2) g.forEach(p => { p.void = true; });
      }
      let ref = m.ref && info.find(p => p.id === m.ref) ? m.ref : null;
      if (!ref && info.length) {
        // 똑같은 평면이 두 번 이상 나오면 기준층일 가능성이 큼: 그중 벽이 가장 많은 것
        const ar = p => p.slabs.reduce((s, q) => s + Math.abs(q.reduce((t, a, i) => { const b = q[(i + 1) % q.length]; return t + a[0] * b[1] - b[0] * a[1]; }, 0) / 2), 0);
        const twin = info.filter(p => info.some(o => o !== p && Math.abs(ar(o) - ar(p)) < ar(p) * 0.03 && Math.abs(o.walls.rects.length - p.walls.rects.length) <= Math.max(2, p.walls.rects.length * 0.05)));
        const pool = twin.length ? twin : info;
        ref = pool.slice().sort((a, b) => b.walls.rects.length - a.walls.rects.length)[0].id;
      }
      const al = C.alignPlans(info, ref);
      post('built', { ref, plans: info.map(p => ({ id: p.id, titles: p.titles, void: !!p.void, sheetTitle: p.sheetTitle || null, box: p.box, walls: p.walls, wallsX: p.wallsX, openPts: p.openPts, slabs: p.slabs, R: p.R, shift: al[p.id], grid: p.grid, rooms: p.rooms, gridN: p.gridN, dongs: p.dongs || [], frame: p.frame || null })) });
    }
  } catch (e) {
    post('error', { msg: String(e && e.message || e) });
  }
};
