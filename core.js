import CL from './lib/clipper/clipper.mjs';
// 도면 → 3D 매스 핵심 계산 로직 (화면·워커·노드 테스트 공용, DOM 없음)
// 단위: 도면 단위 mm 가정

// ───────── 1. 블록 풀기 ─────────
const SKIP = new Set(['TEXT','MTEXT','ATTRIB','ATTDEF','DIMENSION','LEADER','MULTILEADER','HATCH','VIEWPORT','POINT','WIPEOUT','SOLID','ACAD_TABLE','IMAGE','OLE2FRAME','REGION','3DSOLID','MESH','RAY','XLINE','TOLERANCE']);

export function normLayer(name) {
  // 바인드 사본(블록$0$레이어)과 외부참조(참조이름|레이어) 앞부분을 떼어 원래 레이어 이름으로
  const i = Math.max(name.lastIndexOf('$'), name.lastIndexOf('|'));
  return i >= 0 ? name.slice(i + 1) : name;
}

function mul(a, b) { // 2D 아핀 [a,b,c,d,e,f] : x'=a x + c y + e, y'= b x + d y + f
  return [a[0]*b[0]+a[2]*b[1], a[1]*b[0]+a[3]*b[1], a[0]*b[2]+a[2]*b[3], a[1]*b[2]+a[3]*b[3], a[0]*b[4]+a[2]*b[5]+a[4], a[1]*b[4]+a[3]*b[5]+a[5]];
}
const I = [1,0,0,1,0,0];
const tr = (x,y) => [1,0,0,1,x,y];
const rot = t => [Math.cos(t), Math.sin(t), -Math.sin(t), Math.cos(t), 0, 0];
const sc = (x,y) => [x,0,0,y,0,0];
const MIRX = [-1,0,0,1,0,0];

function arcPts(cx, cy, r, a0, a1, n) {
  while (a1 <= a0) a1 += Math.PI * 2;
  n = n || Math.max(3, Math.ceil((a1 - a0) / (Math.PI / 8)));
  const out = [];
  for (let i = 0; i <= n; i++) { const a = a0 + (a1 - a0) * i / n; out.push([cx + r*Math.cos(a), cy + r*Math.sin(a)]); }
  return out;
}

function lwPts(verts, closed) {
  const vs = closed ? verts.concat([verts[0]]) : verts;
  const pts = [];
  for (let i = 0; i < vs.length - 1; i++) {
    const p = vs[i], q = vs[i+1], b = p.bulge || 0;
    pts.push([p.x, p.y]);
    if (Math.abs(b) > 1e-6) {
      const d = Math.hypot(q.x-p.x, q.y-p.y); if (d < 1e-6) continue;
      const th = 4*Math.atan(b), r = d / (2*Math.sin(th/2));
      const mx = (p.x+q.x)/2, my = (p.y+q.y)/2, h = r*Math.cos(th/2);
      const nx = -(q.y-p.y)/d, ny = (q.x-p.x)/d, cx = mx+nx*h, cy = my+ny*h;
      let a0 = Math.atan2(p.y-cy, p.x-cx), a1 = Math.atan2(q.y-cy, q.x-cx);
      const arc = b > 0 ? arcPts(cx,cy,Math.abs(r),a0,a1,6) : arcPts(cx,cy,Math.abs(r),a1,a0,6).reverse();
      for (let k = 1; k < arc.length - 1; k++) pts.push(arc[k]);
    }
  }
  if (vs.length) pts.push([vs[vs.length-1].x, vs[vs.length-1].y]);
  return pts;
}

export function indexDb(db) {
  const blocks = new Map(), layers = new Map(), byHandle = new Map();
  for (const b of db.tables.BLOCK_RECORD.entries) { blocks.set(b.name, b); if (b.handle != null) byHandle.set(String(b.handle), b); }
  for (const l of db.tables.LAYER.entries) layers.set(l.name, l);
  return { db, blocks, layers, byHandle };
}

export function blockCandidates(ix) {
  const out = [];
  for (const [name, b] of ix.blocks) {
    const n = (b.entities || []).length;
    if (!n || name.startsWith('*Paper')) continue;
    if (name.includes('$')) continue; // 중첩된 바인드 사본 제외
    const ins = (b.entities || []).filter(e => e.type === 'INSERT').length;
    out.push({ name, count: n, inserts: ins, plan: /평면|PLAN|FLOOR/i.test(name) });
  }
  out.sort((a, b) => (b.plan - a.plan) || (b.count - a.count));
  const ms = out.findIndex(o => o.name === '*Model_Space');
  if (ms > 0) out.unshift(out.splice(ms, 1)[0]);
  return out;
}

export function defaultBlock(cands) {
  // 이름에 '평면'이 있어도 주기·천장도·범례 같은 작은 블록은 평면 전체가 아님
  const p = cands.filter(c => c.plan && c.count >= 300 && !/NOTE|천장|천정|범례|LEGEND|TAG|SYM|TITLE|KEY|표제/i.test(c.name)).sort((a,b) => b.count - a.count)[0];
  return p ? p.name : '*Model_Space';
}

// 결과: 선분(평평한 배열) + 레이어 번호, 닫힌 폴리라인 목록
export function flattenBlock(ix, rootName, opt = {}) {
  const root = ix.blocks.get(rootName);
  const ents0 = root ? root.entities || [] : ix.db.entities;
  const layerIds = new Map(), layerNames = [];
  const seg = []; const segL = [];
  const closed = []; // {l, pts}
  const texts = []; // {t, x, y, l}
  const lid = name => { let id = layerIds.get(name); if (id === undefined) { id = layerNames.length; layerIds.set(name, id); layerNames.push(name); } return id; };
  // 외부참조 안의 레이어는 원 도면(호스트)에 '참조이름|레이어'로 켜기·끄기 상태가 저장돼 있음 → 그것을 먼저 봄
  const hidden = (X, name) => { const l = ix.layers.get(X.pre + name) || (X.pre ? X.ix.layers.get(name) : null); return !!(l && (l.frozen || l.off)); };
  const ap = (m, x, y) => [m[0]*x + m[2]*y + m[4], m[1]*x + m[3]*y + m[5]];
  const push = (m, pts, L, isClosed) => {
    let prev = ap(m, pts[0][0], pts[0][1]);
    const tp = [prev];
    for (let i = 1; i < pts.length; i++) {
      const p = ap(m, pts[i][0], pts[i][1]);
      seg.push(prev[0], prev[1], p[0], p[1]); segL.push(L);
      prev = p; tp.push(p);
    }
    if (isClosed && tp.length >= 4) closed.push({ l: L, pts: tp });
  };
  let guard = 0;
  const walk = (ents, m, parentLayer, depth, X) => {
    if (depth > 14) return;
    for (const e of ents) {
      if (++guard > 6e6) return;
      if (e.isVisible === false) continue;
      const raw = e.layer || '0';
      if (hidden(X, raw)) continue;
      const lay = (raw === '0' && parentLayer) ? parentLayer : X.pre + raw;
      const t = e.type;
      const flip = e.extrusionDirection && e.extrusionDirection.z < -0.5;
      // 표(ACAD_TABLE): 칸 글자·선은 표가 가리키는 숨은 블록(*T…)에 있음 → 표 위치에 그 블록을 끼워 넣은 것처럼 펼침
      if (t === 'ACAD_TABLE') {
        const b = X.ix.byHandle && e.blockRecordHandle != null ? X.ix.byHandle.get(String(e.blockRecordHandle)) : null; if (!b || !b.entities) continue;
        const ip = e.startPoint || e.insertionPoint || { x: 0, y: 0 }, dv = e.directionVector, ang = dv && (dv.x || dv.y) ? Math.atan2(dv.y, dv.x) : 0;
        walk(b.entities, mul(m, mul(tr(ip.x, ip.y), rot(ang))), lay, depth + 1, X);
        continue;
      }
      if (t === 'INSERT') {
        let b = X.ix.blocks.get(e.name), X2 = X; if (!b) continue;
        // 외부참조(블록 표시 4): 워커가 폴더에서 같은 이름의 DWG를 읽어 ix.xrefs에 넣어 둠 → 그 도면의 모형 공간을 이 자리에 펼침
        // 다른 참조 안에 '오버레이'(표시 8)로 붙은 참조는 CAD에서도 안 보이므로 뺌
        if (b.flags & 4) {
          const xr = X.ix.xrefs && X.ix.xrefs.get(e.name); if (!xr || (depth > 0 && X.pre && (b.flags & 8))) continue;
          const xm = xr.blocks.get('*Model_Space');
          X2 = { ix: xr, pre: e.name + '|' }; b = { entities: (xm && xm.entities) || xr.db.entities || [], basePoint: b.basePoint };
        }
        if (!b.entities) continue;
        const bp = b.basePoint || { x: 0, y: 0 };
        const ip = e.insertionPoint;
        const nc = Math.max(1, e.columnCount || 1), nr = Math.max(1, e.rowCount || 1);
        for (let r = 0; r < nr; r++) for (let c = 0; c < nc; c++) {
          let local = mul(tr(ip.x + c*(e.columnSpacing||0), ip.y + r*(e.rowSpacing||0)), mul(rot(e.rotation || 0), mul(sc(e.xScale || 1, e.yScale || 1), tr(-bp.x, -bp.y))));
          if (flip) local = mul(MIRX, local);
          walk(b.entities, mul(m, local), lay, depth + 1, X2);
        }
        continue;
      }
      if (t === 'TEXT' || t === 'MTEXT') {
        const p = t === 'TEXT' ? ((e.halign || e.valign) && e.endPoint && (e.endPoint.x || e.endPoint.y) ? e.endPoint : e.startPoint) : e.insertionPoint;
        const raw = String(e.text || '').replace(/\\[A-Za-z][^;]*;|\\P|[{}]/g, ' ').replace(/\s+/g, ' ').trim();
        if (p && raw && raw.length <= 40) { const q = ap(m, p.x, p.y); texts.push({ t: raw, x: q[0], y: q[1], l: lid(lay) }); }
        continue;
      }
      if (SKIP.has(t) || opt.textOnly) continue;
      const L = lid(lay);
      const mm = flip ? mul(m, MIRX) : m;
      if (t === 'LINE') push(m, [[e.startPoint.x, e.startPoint.y], [e.endPoint.x, e.endPoint.y]], L, false);
      else if (t === 'LWPOLYLINE' && e.vertices && e.vertices.length > 1) {
        const c = !!(e.flag & 1) || (e.vertices.length > 2 && Math.hypot(e.vertices[0].x - e.vertices.at(-1).x, e.vertices[0].y - e.vertices.at(-1).y) < 1);
        push(mm, lwPts(e.vertices, !!(e.flag & 1)), L, c);
      } else if ((t === 'POLYLINE2D' || t === 'POLYLINE3D') && Array.isArray(e.vertices) && e.vertices.length > 1) {
        push(mm, lwPts(e.vertices, !!(e.flag & 1)), L, !!(e.flag & 1));
      } else if (t === 'CIRCLE') push(mm, arcPts(e.center.x, e.center.y, e.radius, 0, Math.PI*2, 16), L, true);
      else if (t === 'ARC') push(mm, arcPts(e.center.x, e.center.y, e.radius, e.startAngle, e.endAngle), L, false);
      else if (t === 'ELLIPSE') {
        const c = e.center, mj = e.majorAxisEndPoint, ra = Math.hypot(mj.x, mj.y), rb = ra * e.axisRatio, ro = Math.atan2(mj.y, mj.x);
        let a0 = e.startAngle, a1 = e.endAngle; while (a1 <= a0) a1 += Math.PI*2;
        const pts = []; for (let i = 0; i <= 16; i++) { const a = a0 + (a1-a0)*i/16, x = ra*Math.cos(a), y = rb*Math.sin(a); pts.push([c.x + x*Math.cos(ro) - y*Math.sin(ro), c.y + x*Math.sin(ro) + y*Math.cos(ro)]); }
        push(mm, pts, L, false);
      }
    }
  };
  walk(ents0, I, null, 0, { ix, pre: '' });
  return { seg: Float64Array.from(seg), segL: Uint16Array.from(segL), closed, texts, layerNames };
}

// 같은 건물의 평면이 여러 파일(예: 지하층 / 지상층)에 나뉘어 있을 때: 펼친 결과를 하나로 합침.
// 좌표가 겹치지 않게 b를 a의 오른쪽(평면 범위 + 여유)으로 옮김 → 층별 평면 찾기·층 맞춤(그리드)은 한 도면처럼 그대로 동작
export function mergeFlat(a, b) {
  const box = f => { let x0 = Infinity, y0 = Infinity, x1 = -Infinity; const S = f.seg; for (let i = 0; i < S.length; i += 2) { const x = S[i], y = S[i + 1]; if (x < x0) x0 = x; if (x > x1) x1 = x; if (y < y0) y0 = y; } return { x0, y0, x1 }; };
  const A = box(a), B = box(b); if (!isFinite(B.x0)) return a; if (!isFinite(A.x0)) return b;
  const dx = A.x1 + Math.max(100000, 0.1 * (A.x1 - A.x0)) - B.x0, dy = A.y0 - B.y0;
  const names = a.layerNames.slice(), idx = new Map(names.map((n, i) => [n, i]));
  const map = b.layerNames.map(n => { let i = idx.get(n); if (i === undefined) { i = names.length; names.push(n); idx.set(n, i); } return i; });
  const seg = new Float64Array(a.seg.length + b.seg.length); seg.set(a.seg);
  for (let i = 0, o = a.seg.length; i < b.seg.length; i += 2, o += 2) { seg[o] = b.seg[i] + dx; seg[o + 1] = b.seg[i + 1] + dy; }
  const segL = new Uint16Array(a.segL.length + b.segL.length); segL.set(a.segL); for (let i = 0; i < b.segL.length; i++) segL[a.segL.length + i] = map[b.segL[i]];
  return { seg, segL, layerNames: names, closed: a.closed.concat(b.closed.map(c => ({ l: map[c.l], pts: c.pts.map(p => [p[0] + dx, p[1] + dy]) }))), texts: a.texts.concat(b.texts.map(t => ({ ...t, x: t.x + dx, y: t.y + dy, l: map[t.l] }))) };
}

// ───────── 2. 레이어 분류 ─────────
export function classifyLayer(name) {
  const n = normLayer(name);
  if (/해치|HATCH|HAT\b|패턴|PTN|TEXT|문자|DIM|치수|SYM/i.test(n)) return 'etc';
  // '지하외벽선'·'지하경계선'처럼 다른 층(지하) 윤곽을 겹쳐 그린 표시선: 이 층의 벽이 아님
  if (/지하.*(외벽|경계|윤곽)\s*선|(외벽|경계|윤곽)\s*선.*지하/.test(n)) return 'etc';
  if (/CONC|벽콘|콘크리트|RC[-_ ]?W|S[-_]WALL|구조벽|기둥|COL(UMN)?\b|(^|[-_ ])CON([-_ ]|$)/i.test(n)) return 'struct';
  if (/판넬|패널|PANEL|샌드위치|SANDWICH/i.test(n)) return 'panel';
  if (/WALL|[DB]WAL\b|벽|조적|MASN|DRY|석고|ALC|블록|BLOCK|칸막이|PARTITION/i.test(n)) return 'wall';
  if (/커튼\s*박스|CURTAIN[-_ ]?BOX/i.test(n)) return 'etc';
  if (/WIN|창호|DOOR|문|커튼|CW\b/i.test(n)) return 'open';
  if (/GRID|중심선|CEN|AXIS|통심/i.test(n)) return 'grid';
  if (/엘레베|ELEV|EV\b|계단|STAIR/i.test(n)) return 'core';
  return 'etc';
}

export function layerStats(flat) {
  const cnt = new Array(flat.layerNames.length).fill(0);
  for (const l of flat.segL) cnt[l]++;
  const byNorm = new Map();
  flat.layerNames.forEach((name, i) => {
    const n = normLayer(name);
    const o = byNorm.get(n) || { name: n, count: 0, ids: [], cls: classifyLayer(name) };
    o.count += cnt[i]; o.ids.push(i); byNorm.set(n, o);
  });
  return [...byNorm.values()].filter(o => o.count > 0).sort((a, b) => b.count - a.count);
}

// ───────── 3. 층별 평면 자동 분리 ─────────
export function detectClusters(flat, wallIds, opts = {}) {
  const cell = opts.cell || 1000, rad = opts.radius || 5;
  const use = new Uint8Array(flat.layerNames.length); for (const i of wallIds) use[i] = 1;
  const S = flat.seg, n = flat.segL.length;
  let x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity;
  for (let k = 0; k < n; k++) if (use[flat.segL[k]]) {
    const a = S[4*k], b = S[4*k+1], c = S[4*k+2], d = S[4*k+3];
    x0 = Math.min(x0, a, c); y0 = Math.min(y0, b, d); x1 = Math.max(x1, a, c); y1 = Math.max(y1, b, d);
  }
  if (!isFinite(x0)) return [];
  x0 -= cell*(rad+2); y0 -= cell*(rad+2);
  const W = Math.ceil((x1 - x0) / cell) + rad + 3, H = Math.ceil((y1 - y0) / cell) + rad + 3;
  if (W * H > 2.5e7) return detectClusters(flat, wallIds, { cell: cell * 2, radius: Math.max(2, Math.round(rad / 2)) });
  const occ = new Uint8Array(W * H);
  const cnt = new Uint32Array(W * H);
  for (let k = 0; k < n; k++) if (use[flat.segL[k]]) {
    const a = S[4*k], b = S[4*k+1], c = S[4*k+2], d = S[4*k+3];
    const steps = Math.max(1, Math.ceil(Math.hypot(c-a, d-b) / (cell/2)));
    for (let s = 0; s <= steps; s++) {
      const gx = ((a + (c-a)*s/steps - x0) / cell) | 0, gy = ((b + (d-b)*s/steps - y0) / cell) | 0;
      occ[gy*W + gx] = 1;
    }
    const gx = (((a+c)/2 - x0) / cell) | 0, gy = (((b+d)/2 - y0) / cell) | 0; cnt[gy*W+gx]++;
  }
  // 팽창(사각 커널, 분리 가능)
  const tmp = new Uint8Array(W * H), dil = new Uint8Array(W * H);
  for (let y = 0; y < H; y++) { let run = -1e9; for (let x = 0; x < W; x++) { if (occ[y*W+x]) run = x; if (x - run <= rad) tmp[y*W+x] = 1; } run = 1e9; for (let x = W-1; x >= 0; x--) { if (occ[y*W+x]) run = x; if (run - x <= rad) tmp[y*W+x] = 1; } }
  for (let x = 0; x < W; x++) { let run = -1e9; for (let y = 0; y < H; y++) { if (tmp[y*W+x]) run = y; if (y - run <= rad) dil[y*W+x] = 1; } run = 1e9; for (let y = H-1; y >= 0; y--) { if (tmp[y*W+x]) run = y; if (run - y <= rad) dil[y*W+x] = 1; } }
  const lab = new Int32Array(W * H).fill(-1);
  const comps = [];
  const stack = [];
  for (let i = 0; i < W*H; i++) if (dil[i] && lab[i] < 0) {
    const id = comps.length; let c = { id, segs: 0, gx0: 1e9, gy0: 1e9, gx1: -1, gy1: -1 };
    stack.push(i); lab[i] = id;
    while (stack.length) {
      const j = stack.pop(), x = j % W, y = (j / W) | 0;
      if (occ[j]) { c.gx0 = Math.min(c.gx0, x); c.gy0 = Math.min(c.gy0, y); c.gx1 = Math.max(c.gx1, x); c.gy1 = Math.max(c.gy1, y); }
      c.segs += cnt[j];
      for (const o of [-1, 1, -W, W]) { const k = j + o; if (k >= 0 && k < W*H && dil[k] && lab[k] < 0 && !((o === 1 && x === W-1) || (o === -1 && x === 0))) { lab[k] = id; stack.push(k); } }
    }
    comps.push(c);
  }
  const minSegs = opts.minSegs || 40;
  const out = comps.filter(c => c.segs >= minSegs && c.gx1 >= 0).map(c => ({
    x0: x0 + c.gx0*cell, y0: y0 + c.gy0*cell, x1: x0 + (c.gx1+1)*cell, y1: y0 + (c.gy1+1)*cell, segs: c.segs,
  }));
  // 위→아래(도면 배치) 대신 아래→위, 왼→오 순서: 행 묶음
  const rowTol = Math.max(...out.map(o => o.y1 - o.y0), 1) * 0.5;
  out.sort((a, b) => { const ca = (a.y0+a.y1)/2, cb = (b.y0+b.y1)/2; return Math.abs(ca - cb) < rowTol ? a.x0 - b.x0 : ca - cb; });
  out.forEach((o, i) => { o.id = 'P' + (i + 1); });
  return out;
}

// 썸네일용: 영역 안 선분 추출(레이어 분류 포함)
export function clipSegments(flat, box, idsByCls, cap = 60000) {
  const S = flat.seg, n = flat.segL.length, out = [], cls = [];
  const map = new Int8Array(flat.layerNames.length).fill(-1);
  const order = ['struct', 'wall', 'open', 'core'];
  order.forEach((k, ci) => (idsByCls[k] || []).forEach(i => { map[i] = ci; }));
  for (let k = 0; k < n; k++) {
    const c = map[flat.segL[k]]; if (c < 0) continue;
    const a = S[4*k], b = S[4*k+1], d = S[4*k+2], e = S[4*k+3];
    if (a < box.x0 || a > box.x1 || b < box.y0 || b > box.y1) continue;
    out.push(a - box.x0, b - box.y0, d - box.x0, e - box.y0); cls.push(c);
    if (cls.length >= cap) break;
  }
  return { seg: Float32Array.from(out), cls: Uint8Array.from(cls) };
}

// ───────── 4. 벽 인식(평행선 짝짓기) ─────────
export function detectWalls(flat, box, wallIds, opt = {}) {
  const tmin = opt.tmin ?? 90, tmax = opt.tmax ?? 700, minOv = opt.minOv ?? 150, minLen = opt.minLen ?? 60;
  const use = new Uint8Array(flat.layerNames.length); for (const i of wallIds) use[i] = 1;
  const S = flat.seg, n = flat.segL.length;
  const L = []; // [ax,ay,bx,by,ang]
  const inBox = (x, y) => x >= box.x0 && x <= box.x1 && y >= box.y0 && y <= box.y1;
  for (let k = 0; k < n; k++) {
    if (!use[flat.segL[k]]) continue;
    const a = S[4*k], b = S[4*k+1], c = S[4*k+2], d = S[4*k+3];
    if (!inBox(a, b) || !inBox(c, d)) continue;
    if (Math.hypot(c-a, d-b) < minLen) continue;
    let ang = Math.atan2(d-b, c-a); if (ang < 0) ang += Math.PI; if (ang >= Math.PI) ang -= Math.PI;
    L.push([a, b, c, d, ang]);
  }
  const NB = 360, bins = Array.from({ length: NB }, () => []);
  L.forEach((l, i) => {
    const f = l[4] / Math.PI * NB, b = Math.floor(f) % NB;
    bins[b].push(i);
    const fr = f - Math.floor(f);
    if (fr < 0.15) bins[(b - 1 + NB) % NB].push(i); else if (fr > 0.85) bins[(b + 1) % NB].push(i);
  });
  const rects = [], extra = [], exKey = [];
  const seen = new Set(), seenX = new Set();
  for (let b = 0; b < NB; b++) {
    const ids = bins[b]; if (ids.length < 2) continue;
    const th = (b + 0.5) / NB * Math.PI, ux = Math.cos(th), uy = Math.sin(th), nx = -uy, ny = ux;
    const rec = ids.map(i => { const l = L[i]; const d = (l[0]*nx + l[1]*ny + l[2]*nx + l[3]*ny) / 2; const t0 = l[0]*ux + l[1]*uy, t1 = l[2]*ux + l[3]*uy; return { i, d, t0: Math.min(t0, t1), t1: Math.max(t0, t1) }; }).sort((p, q) => p.d - q.d);
    for (let p = 0; p < rec.length; p++) {
      const A = rec[p]; const cands = [];
      for (let q = p + 1; q < rec.length; q++) {
        const B = rec[q], gap = B.d - A.d;
        if (gap > tmax + 5) break;
        if (gap < tmin - 5 || A.i === B.i) continue;
        const lo = Math.max(A.t0, B.t0), hi = Math.min(A.t1, B.t1);
        if (hi - lo < minOv) continue;
        cands.push({ gap, lo, hi, j: B.i });
      }
      if (!cands.length) continue;
      // 가장 가까운 짝만 벽으로(rects). 긴 선은 구간마다 짝이 다를 수 있어(한 선이 여러 벽의 한쪽 면) 같은 구간을 덮는 더 가까운 짝이 없는 먼 짝은 extra로 따로(3D·외피용)
      const g0 = Math.min(...cands.map(c => c.gap));
      for (const c of cands) {
        const base = c.gap <= g0 + 30;
        if (!base && cands.some(o => o.gap < c.gap - 30 && Math.min(o.hi, c.hi) - Math.max(o.lo, c.lo) > 0.5 * (c.hi - c.lo))) continue;
        const key = A.i + ':' + c.j, sn = base ? seen : seenX;
        if (sn.has(key)) continue; sn.add(key);
        const P = (t, dd) => [ux*t + nx*dd, uy*t + ny*dd];
        if (!base) exKey.push(key);
        (base ? rects : extra).push([...P(c.lo, A.d), ...P(c.hi, A.d), ...P(c.hi, A.d + c.gap), ...P(c.lo, A.d + c.gap)]);
      }
    }
  }
  // 닫힌 폴리라인(기둥 등): 작고 닫힌 것은 그대로 기둥으로
  const cols = [];
  for (const c of flat.closed) {
    if (!use[c.l]) continue;
    const p = c.pts; if (!p.every(q => inBox(q[0], q[1]))) continue;
    const ar = Math.abs(area(p));
    if (ar > 2e4 && ar < 4e6) cols.push(simplifyRing(p));
  }
  // 한 면이 빠진 기둥(ㄷ: 선 3개, 네 번째 면은 벽에 붙거나 안 그림·DEFPOINTS). 두 다리 간격이 tmax를 넘으면(큰 기둥) 짝짓기로 못 잡으므로 사각으로 닫아 colsX로
  // colsX는 3D·내보내기 표시용(워커가 wallsX.cols로 옮김). 외곽선·실 구획·외피 계산에는 넣지 않음(현장 B 지하 외곽·지붕이 흔들린 것 확인)
  const colsX = [];
  if (opt.openCols !== false) {
    const q = v => Math.round(v / 5), K = (x, y) => q(x) + ',' + q(y), ends = new Map(), sh = [];
    L.forEach((l, i) => { const len = Math.hypot(l[2]-l[0], l[3]-l[1]); if (len < 150 || len > 2000) return; sh.push(i); for (const k of [K(l[0], l[1]), K(l[2], l[3])]) (ends.get(k) || ends.set(k, []).get(k)).push(i); });
    const deg = k => (ends.get(k) || []).length;
    const inQ = (p, Q) => { let s = false; for (let i = 0, j = Q.length - 1; i < Q.length; j = i++) { const [xi, yi] = Q[i], [xj, yj] = Q[j]; if ((yi > p[1]) !== (yj > p[1]) && p[0] < (xj - xi) * (p[1] - yi) / (yj - yi) + xi) s = !s; } return s; };
    const q4 = r => [[r[0], r[1]], [r[2], r[3]], [r[4], r[5]], [r[6], r[7]]], done = new Set();
    for (const i of sh) {
      const l = L[i], a = [l[0], l[1]], c = [l[2], l[3]], ka = K(...a), kc = K(...c); if (deg(ka) !== 2 || deg(kc) !== 2) continue;
      const leg = (k, p) => { const j = ends.get(k).find(j => j !== i), m = L[j]; return K(m[0], m[1]) === k ? [m[2], m[3]] : [m[0], m[1]]; };
      const f1 = leg(ka), f2 = leg(kc); if (deg(K(...f1)) !== 1 || deg(K(...f2)) !== 1) continue;
      const v = [c[0]-a[0], c[1]-a[1]], w1 = [f1[0]-a[0], f1[1]-a[1]], w2 = [f2[0]-c[0], f2[1]-c[1]], lv = Math.hypot(...v), l1 = Math.hypot(...w1), l2 = Math.hypot(...w2);
      if (Math.abs(v[0]*w1[0] + v[1]*w1[1]) > 0.05 * lv * l1 || Math.abs(l1 - l2) > 0.05 * Math.max(l1, l2) || w1[0]*w2[0] + w1[1]*w2[1] <= 0) continue; // 직각·같은 길이·같은 쪽
      const Q = [a, c, f2, f1], ar = lv * l1; if (ar < 2e4 || ar > 4e6) continue;
      const m = [(a[0]+c[0]+f1[0]+f2[0])/4, (a[1]+c[1]+f1[1]+f2[1])/4], dk = K(...m); if (done.has(dk)) continue; done.add(dk);
      if (rects.some(r => inQ(m, q4(r))) || cols.some(p => inQ(m, p))) continue;
      colsX.push(Q);
    }
  }
  return { rects, cols, colsX, extra: extra.filter((_, i) => !seen.has(exKey[i])) };
}

function area(p) { let s = 0; for (let i = 0, n = p.length; i < n; i++) { const a = p[i], b = p[(i+1) % n]; s += a[0]*b[1] - b[0]*a[1]; } return s / 2; }
function simplifyRing(p) {
  const q = p.slice(); if (q.length > 1 && Math.hypot(q[0][0]-q.at(-1)[0], q[0][1]-q.at(-1)[1]) < 1) q.pop();
  return q;
}

// ───────── 5. 슬래브 외곽(닫힘 연산 + 외곽 추적) ─────────
export function footprint(box, walls, opt = {}) {
  // close 지정 시 그대로, 없으면 반경을 키워가며 한 덩어리가 되는 첫 값 선택
  if (opt.close) return { polys: footprintR(box, walls, opt, opt.close), R: opt.close };
  let best = null;
  for (const R of [2000, 3500, 5000, 8000]) {
    const polys = footprintR(box, walls, opt, R);
    const ars = polys.map(p => Math.abs(area(p))), tot = ars.reduce((s, a) => s + a, 0), mx = Math.max(0, ...ars);
    const r = { polys, R, ratio: tot ? mx / tot : 0 };
    if (!best || r.ratio > best.ratio + 0.05) best = r;
    if (r.ratio >= 0.85) return { polys, R };
  }
  return { polys: best.polys, R: best.R };
}

function footprintR(box, walls, opt, R) {
  const cell = opt.cell || 200;
  const pad = R + 4*cell;
  const X0 = box.x0 - pad, Y0 = box.y0 - pad;
  const W = Math.ceil((box.x1 - box.x0 + 2*pad) / cell), H = Math.ceil((box.y1 - box.y0 + 2*pad) / cell);
  const m = new Uint8Array(W * H);
  const polys = walls.rects.map(r => [[r[0],r[1]],[r[2],r[3]],[r[4],r[5]],[r[6],r[7]]]).concat(walls.cols);
  for (const p of polys) fillPoly(m, W, H, p.map(q => [(q[0]-X0)/cell, (q[1]-Y0)/cell]));
  const rc = Math.round(R / cell);
  const dil = dilate(m, W, H, rc);
  // 바깥 채우기
  const out = new Uint8Array(W * H); const st = [];
  for (let x = 0; x < W; x++) { st.push(x, (H-1)*W + x); } for (let y = 0; y < H; y++) { st.push(y*W, y*W + W - 1); }
  while (st.length) { const j = st.pop(); if (out[j] || dil[j]) continue; out[j] = 1; const x = j % W; if (x > 0) st.push(j-1); if (x < W-1) st.push(j+1); if (j >= W) st.push(j-W); if (j < W*(H-1)) st.push(j+W); }
  const outD = dilate(out, W, H, rc);
  // 열림 연산으로 얇은 꼬리(벽 한 줄, 선) 제거: 바깥을 조금 더 키운 뒤 안쪽을 다시 키움
  const ro = Math.max(2, Math.round((opt.open ?? 700) / cell));
  const outD2 = dilate(outD, W, H, ro);
  const core = new Uint8Array(W * H); for (let i = 0; i < W*H; i++) core[i] = outD2[i] ? 0 : 1;
  const grown = dilate(core, W, H, ro);
  const inside = new Uint8Array(W * H); for (let i = 0; i < W*H; i++) inside[i] = (grown[i] && !outD[i]) ? 1 : 0;
  const loops = traceLoops(inside, W, H);
  const res = [];
  const th0 = dominantAngle(walls);
  for (const lp of loops) {
    const a = area(lp);
    if (a <= 0) continue; // 구멍 제외
    if (a * cell * cell < (opt.minArea ?? 20e6)) continue;
    const s = dp(lp, (opt.tol ?? 2.5));
    if (s.length < 3) continue;
    const mm = s.map(q => [X0 + q[0]*cell, Y0 + q[1]*cell]);
    const reg = regularize(mm, th0, opt.snapTol ?? 450);
    res.push(reg.map(q => [Math.round(q[0]), Math.round(q[1])]));
  }
  return res;
}

// 벽의 주 방향(0~90° 범위로 접은 각도, 길이 가중)
function dominantAngle(walls) {
  const bins = new Float64Array(180);
  for (const r of walls.rects) {
    const L1 = Math.hypot(r[2]-r[0], r[3]-r[1]), L2 = Math.hypot(r[4]-r[2], r[5]-r[3]);
    const [x0, y0, x1, y1] = L1 >= L2 ? [r[0], r[1], r[2], r[3]] : [r[2], r[3], r[4], r[5]];
    let a = Math.atan2(y1-y0, x1-x0) * 180 / Math.PI; a = ((a % 90) + 90) % 90;
    bins[Math.min(179, Math.floor(a * 2))] += Math.max(L1, L2);
  }
  let bi = 0; for (let i = 1; i < 180; i++) if (bins[i] > bins[bi]) bi = i;
  return (bi + 0.5) / 2 * Math.PI / 180;
}

// 외곽선 정리: 주 방향에 가까운 변은 반듯하게, 거의 한 선 위의 변은 합침
function regularize(P, th0, tol) {
  const n0 = P.length; if (n0 < 4) return P;
  const A0 = Math.abs(area(P));
  let E = [];
  for (let i = 0; i < n0; i++) {
    const a = P[i], b = P[(i+1) % n0], len = Math.hypot(b[0]-a[0], b[1]-a[1]);
    if (len < 1) continue;
    let ang = Math.atan2(b[1]-a[1], b[0]-a[0]), snapped = false;
    for (const base of [th0, th0 + Math.PI/2, th0 + Math.PI, th0 - Math.PI/2, th0 + 3*Math.PI/2, th0 - Math.PI]) {
      let d = ang - base; d = Math.atan2(Math.sin(d), Math.cos(d));
      if (Math.abs(d) < 10 * Math.PI / 180) { ang = base; snapped = true; break; }
    }
    const ux = Math.cos(ang), uy = Math.sin(ang);
    const mx = (a[0]+b[0])/2, my = (a[1]+b[1])/2;
    E.push({ ux, uy, off: -uy*mx + ux*my, len, snapped, ax: a[0], ay: a[1] });
  }
  // 같은 방향·비슷한 위치의 이웃 변 합치기, 아주 짧은 꺾임 제거
  let changed = true, guard = 0;
  while (changed && E.length > 3 && guard++ < 50) {
    changed = false;
    for (let i = 0; i < E.length && E.length > 3; i++) {
      const e = E[i], f = E[(i+1) % E.length];
      const par = Math.abs(e.ux*f.uy - e.uy*f.ux) < 1e-3 && (e.ux*f.ux + e.uy*f.uy) > 0;
      if (par && Math.abs(e.off - f.off) < tol) {
        const L = e.len + f.len;
        E[i] = { ...e, off: (e.off*e.len + f.off*f.len) / L, len: L };
        E.splice((i+1) % E.length, 1); changed = true; break;
      }
      // 직각으로 만나는 두 변 사이의 짧은 사선(모서리 둥글림) 제거
      const g = E[(i+2) % E.length];
      if (e.snapped && !f.snapped) {
        let k = 1, tot = 0;
        while (k < E.length - 2 && !E[(i+k) % E.length].snapped) { tot += E[(i+k) % E.length].len; k++; }
        const h = E[(i+k) % E.length];
        if (tot < 2600 && h.snapped && Math.abs(e.ux*h.ux + e.uy*h.uy) < 1e-3) {
          const rm = new Set(); for (let q = 1; q < k; q++) rm.add(E[(i+q) % E.length]);
          E = E.filter(x => !rm.has(x)); changed = true; break;
        }
      }
      // 짧은 변(돌출부의 옆면)이 앞뒤 평행 변 사이에 끼어 있으면 제거
      const parEG = Math.abs(e.ux*g.uy - e.uy*g.ux) < 1e-3 && (e.ux*g.ux + e.uy*g.uy) > 0;
      if (f.len < tol * 1.6 && parEG && Math.abs(e.off - g.off) < tol) {
        const L = e.len + g.len;
        E[i] = { ...e, off: (e.off*e.len + g.off*g.len) / L, len: L };
        const j = (i+1) % E.length; E.splice(j, 1);
        const k = E.indexOf(g); E.splice(k, 1); changed = true; break;
      }
    }
  }
  // 이웃 변의 교점으로 꼭짓점 만들기
  const Q = [];
  for (let i = 0; i < E.length; i++) {
    const e = E[(i - 1 + E.length) % E.length], f = E[i];
    const det = e.ux*f.uy - e.uy*f.ux;
    // 선: 점 p = t*u + off*n,  n = (-uy, ux)
    const pe = [-e.uy*e.off, e.ux*e.off], pf = [-f.uy*f.off, f.ux*f.off];
    // 이웃 변이 평행하면 교점이 없음 → 원래 꼭짓점(f의 시작점)을 두 선 가운데로 옮겨 씀
    // (예전에는 두 선 위 원점에 가장 가까운 점의 가운데를 써서, 도면 좌표가 크면 원점 쪽으로 긴 뾰족이가 생겼음)
    if (Math.abs(det) < 1e-6) { const mo = (e.off + f.off) / 2, d = -f.uy * f.ax + f.ux * f.ay - mo; Q.push([f.ax + f.uy * d, f.ay - f.ux * d]); continue; }
    const t = ((pf[0]-pe[0])*f.uy - (pf[1]-pe[1])*f.ux) / det;
    Q.push([pe[0] + t*e.ux, pe[1] + t*e.uy]);
  }
  // 결과가 원래와 크게 다르면(5% 이상) 정리 전 것을 씀
  const A1 = Math.abs(area(Q));
  if (Q.length < 3 || !isFinite(A1) || Math.abs(A1 - A0) / A0 > 0.05 || selfCross(Q)) return P;
  return Q;
}

function selfCross(P) {
  const n = P.length;
  const cr = (a, b, c) => (b[0]-a[0])*(c[1]-a[1]) - (b[1]-a[1])*(c[0]-a[0]);
  for (let i = 0; i < n; i++) for (let j = i + 2; j < n; j++) {
    if (i === 0 && j === n - 1) continue;
    const a = P[i], b = P[(i+1) % n], c = P[j], d = P[(j+1) % n];
    if (cr(a,b,c) * cr(a,b,d) < 0 && cr(c,d,a) * cr(c,d,b) < 0) return true;
  }
  return false;
}

function fillPoly(m, W, H, p) {
  let y0 = Infinity, y1 = -Infinity; for (const q of p) { y0 = Math.min(y0, q[1]); y1 = Math.max(y1, q[1]); }
  for (let y = Math.max(0, Math.floor(y0)); y <= Math.min(H-1, Math.ceil(y1)); y++) {
    const yc = y + 0.5, xs = [];
    for (let i = 0; i < p.length; i++) { const a = p[i], b = p[(i+1) % p.length]; if ((a[1] <= yc) !== (b[1] <= yc)) xs.push(a[0] + (yc - a[1]) / (b[1] - a[1]) * (b[0] - a[0])); }
    xs.sort((a, b) => a - b);
    for (let k = 0; k + 1 < xs.length; k += 2) for (let x = Math.max(0, Math.floor(xs[k])); x <= Math.min(W-1, Math.floor(xs[k+1])); x++) m[y*W + x] = 1;
    // 얇은 벽 보정: 중앙 셀 하나는 칠함
    if (xs.length === 0) continue;
  }
  for (const q of p) { const x = q[0] | 0, y = q[1] | 0; if (x >= 0 && y >= 0 && x < W && y < H) m[y*W + x] = 1; }
}

function dilate(m, W, H, r) { // 원형에 가까운 팽창: 거리변환(챔퍼 3-4)
  const INF = 1e9, d = new Float32Array(W * H);
  for (let i = 0; i < W*H; i++) d[i] = m[i] ? 0 : INF;
  for (let y = 0; y < H; y++) for (let x = 0; x < W; x++) { const i = y*W + x; let v = d[i]; if (x > 0) v = Math.min(v, d[i-1] + 3); if (y > 0) { v = Math.min(v, d[i-W] + 3); if (x > 0) v = Math.min(v, d[i-W-1] + 4); if (x < W-1) v = Math.min(v, d[i-W+1] + 4); } d[i] = v; }
  for (let y = H-1; y >= 0; y--) for (let x = W-1; x >= 0; x--) { const i = y*W + x; let v = d[i]; if (x < W-1) v = Math.min(v, d[i+1] + 3); if (y < H-1) { v = Math.min(v, d[i+W] + 3); if (x < W-1) v = Math.min(v, d[i+W+1] + 4); if (x > 0) v = Math.min(v, d[i+W-1] + 4); } d[i] = v; }
  const o = new Uint8Array(W * H), lim = r * 3;
  for (let i = 0; i < W*H; i++) o[i] = d[i] <= lim ? 1 : 0;
  return o;
}

function traceLoops(m, W, H) {
  // 경계 변을 방향 있게 모아(안쪽이 왼쪽) 고리로 연결
  const next = new Map();
  const key = (x, y) => y * (W + 2) + x;
  const at = (x, y) => (x >= 0 && y >= 0 && x < W && y < H) ? m[y*W + x] : 0;
  const add = (ax, ay, bx, by) => { const k = key(ax, ay); const arr = next.get(k); if (arr) arr.push([bx, by]); else next.set(k, [[bx, by]]); };
  for (let y = 0; y < H; y++) for (let x = 0; x < W; x++) {
    if (!m[y*W + x]) continue;
    if (!at(x, y-1)) add(x, y, x+1, y);
    if (!at(x+1, y)) add(x+1, y, x+1, y+1);
    if (!at(x, y+1)) add(x+1, y+1, x, y+1);
    if (!at(x-1, y)) add(x, y+1, x, y);
  }
  const loops = [];
  for (const [k0, arr0] of next) {
    while (arr0.length) {
      const sx = k0 % (W + 2), sy = Math.floor(k0 / (W + 2));
      const lp = [[sx, sy]]; let cur = arr0.pop(); let guard = 0;
      while (!(cur[0] === sx && cur[1] === sy) && guard++ < 4e6) {
        lp.push(cur);
        const arr = next.get(key(cur[0], cur[1])); if (!arr || !arr.length) break;
        cur = arr.pop();
      }
      loops.push(lp);
    }
  }
  return loops;
}

function dp(pts, tol) {
  // 고리 단순화: 같은 방향 점 제거 후 Douglas-Peucker
  const p = [];
  for (let i = 0; i < pts.length; i++) {
    const a = pts[(i - 1 + pts.length) % pts.length], b = pts[i], c = pts[(i + 1) % pts.length];
    if ((b[0]-a[0])*(c[1]-b[1]) - (b[1]-a[1])*(c[0]-b[0]) !== 0) p.push(b);
  }
  if (p.length < 4) return p;
  // 가장 먼 두 점으로 나눠 열린 선 두 개를 단순화
  let far = 0, fd = -1; for (let i = 1; i < p.length; i++) { const d = (p[i][0]-p[0][0])**2 + (p[i][1]-p[0][1])**2; if (d > fd) { fd = d; far = i; } }
  const half = (arr) => {
    const keep = new Uint8Array(arr.length); keep[0] = keep[arr.length-1] = 1;
    const st = [[0, arr.length - 1]];
    while (st.length) {
      const [s, e] = st.pop(); let md = 0, mi = -1;
      const ax = arr[s][0], ay = arr[s][1], bx = arr[e][0], by = arr[e][1], L = Math.hypot(bx-ax, by-ay) || 1;
      for (let i = s + 1; i < e; i++) { const d = Math.abs((bx-ax)*(ay-arr[i][1]) - (ax-arr[i][0])*(by-ay)) / L; if (d > md) { md = d; mi = i; } }
      if (md > tol) { keep[mi] = 1; st.push([s, mi], [mi, e]); }
    }
    return arr.filter((_, i) => keep[i]);
  };
  const a = half(p.slice(0, far + 1)), b = half(p.slice(far).concat([p[0]]));
  return a.concat(b.slice(1, -1));
}

// ───────── 6. 층 정렬(코어·그리드 맞추기) ─────────
export function anchorPoints(flat, box, ids, cap = 1500) {
  const use = new Uint8Array(flat.layerNames.length); for (const i of ids) use[i] = 1;
  const S = flat.seg, n = flat.segL.length, pts = [];
  for (let k = 0; k < n && pts.length < cap * 2; k++) {
    if (!use[flat.segL[k]]) continue;
    const a = S[4*k], b = S[4*k+1];
    if (a < box.x0 || a > box.x1 || b < box.y0 || b > box.y1) continue;
    pts.push(a, b);
  }
  return pts;
}

export function gridLines(flat, box, ids) {
  const use = new Uint8Array(flat.layerNames.length); for (const i of ids) use[i] = 1;
  const S = flat.seg, n = flat.segL.length, xs = [], ys = [];
  const span = Math.max(box.x1 - box.x0, box.y1 - box.y0);
  for (let k = 0; k < n; k++) {
    if (!use[flat.segL[k]]) continue;
    const a = S[4*k], b = S[4*k+1], c = S[4*k+2], d = S[4*k+3];
    const mx = (a + c) / 2, my = (b + d) / 2;
    if (mx < box.x0 || mx > box.x1 || my < box.y0 || my > box.y1) continue;
    const len = Math.hypot(c-a, d-b); if (len < span * 0.2) continue;
    if (Math.abs(d - b) < len * 0.002) ys.push(my); else if (Math.abs(c - a) < len * 0.002) xs.push(mx);
  }
  const uniq = arr => { arr.sort((p, q) => p - q); const o = []; for (const v of arr) if (!o.length || v - o[o.length-1] > 50) o.push(v); return o; };
  return { xs: uniq(xs), ys: uniq(ys) };
}

function vote2d(ref, pts, q = 10) {
  const m = new Map(); let best = null, bc = 0;
  const rs = sample(ref, 600), ps = sample(pts, 600);
  for (let i = 0; i < rs.length; i += 2) for (let j = 0; j < ps.length; j += 2) {
    const dx = Math.round((rs[i] - ps[j]) / q), dy = Math.round((rs[i+1] - ps[j+1]) / q);
    const k = dx * 1e6 + dy; const c = (m.get(k) || 0) + 1; m.set(k, c);
    if (c > bc) { bc = c; best = [dx * q, dy * q]; }
  }
  return { d: best, score: bc };
}
function sample(arr, nmax) { const n = arr.length / 2; if (n <= nmax) return arr; const out = []; const st = n / nmax; for (let i = 0; i < nmax; i++) { const k = Math.floor(i * st); out.push(arr[2*k], arr[2*k+1]); } return out; }
function vote1d(ref, val, q = 10) {
  const m = new Map(); let best = null, bc = 0;
  for (const a of ref) for (const b of val) { const k = Math.round((a - b) / q); const c = (m.get(k) || 0) + 1; m.set(k, c); if (c > bc) { bc = c; best = k * q; } }
  return { d: best, score: bc };
}

// 기준 평면(ref) 대비 각 평면의 이동량
export function alignPlans(info, refId) {
  const ref = info.find(p => p.id === refId) || info[0];
  const res = {};
  for (const p of info) {
    if (p === ref) { res[p.id] = { dx: 0, dy: 0, how: '기준' }; continue; }
    let dx = null, dy = null, how = '';
    // 같은 이름의 그리드 기호(X3·Y1 등)가 양쪽에 2개 이상씩 있으면 그걸로 맞춤(부분 평면도 확실)
    const byName = ax => { const A = new Map(((ref.gridN || {})[ax]) || []), d = []; for (const [n, v] of (((p.gridN || {})[ax]) || [])) if (A.has(n)) d.push(A.get(n) - v); d.sort((u, w) => u - w); if (d.length < 2) return null; const m = d[Math.floor(d.length / 2)]; return d.filter(v => Math.abs(v - m) < 300).length >= Math.max(2, d.length * 0.6) ? m : null; };
    // 부분 평면(기준 평면 범위의 35% 미만)만: 계단·코어가 여러 곳이라 코어 맞춤이 헷갈리기 쉬움. 맞춘 결과가 기준 평면 안에 들어올 때만 씀
    const bA = q => (q.box.x1 - q.box.x0) * (q.box.y1 - q.box.y0);
    if (bA(p) < bA(ref) * 0.35) { const gx = byName('x'), gy = byName('y');
      if (gx !== null && gy !== null) { const cx = (p.box.x0 + p.box.x1) / 2 + gx, cy = (p.box.y0 + p.box.y1) / 2 + gy;
        if (cx > ref.box.x0 - 5000 && cx < ref.box.x1 + 5000 && cy > ref.box.y0 - 5000 && cy < ref.box.y1 + 5000) { dx = gx; dy = gy; how = '그리드 기호'; } } }
    if (dx === null && ref.core.length >= 20 && p.core.length >= 20) {
      const v = vote2d(ref.core, p.core);
      if (v.score >= 12) { [dx, dy] = v.d; how = '코어'; }
    }
    if (dx === null) {
      const vx = vote1d(ref.grid.xs, p.grid.xs), vy = vote1d(ref.grid.ys, p.grid.ys);
      if (vx.score >= 2 && vy.score >= 2) { dx = vx.d; dy = vy.d; how = '그리드'; }
    }
    if (dx === null) { dx = (ref.box.x0 + ref.box.x1)/2 - (p.box.x0 + p.box.x1)/2; dy = (ref.box.y0 + ref.box.y1)/2 - (p.box.y0 + p.box.y1)/2; how = '중심'; }
    res[p.id] = { dx, dy, how };
  }
  return res;
}

// ───────── 7. 레벨 추출 ─────────
export function extractLevels(ix) {
  const vals = new Map();
  const re = /(?:^|[^A-Z])(?:EL|FL|SL)\s*\.?\s*([+\-±])\s*([\d,]+(?:\.\d+)?)/gi;
  const scan = s => { if (typeof s !== 'string') return; let m; re.lastIndex = 0; while ((m = re.exec(s))) { let v = parseFloat(m[2].replace(/,/g, '')); if (m[1] === '-') v = -v; if (Math.abs(v) > 1000) v = v / 1000; if (v >= -40 && v <= 250) { const k = Math.round(v * 100) / 100; vals.set(k, (vals.get(k) || 0) + 1); } } };
  const visit = ents => { for (const e of ents || []) if (e.type === 'TEXT' || e.type === 'MTEXT') scan(e.text); else if (e.type === 'ATTRIB' && e.text) scan(e.text.text); };
  visit(ix.db.entities);
  for (const b of ix.blocks.values()) visit(b.entities);
  // 외부참조 도면(워커가 폴더에서 읽어 둔 것)의 레벨 글자도 함께
  for (const xr of (ix.xrefs || new Map()).values()) { visit(xr.db.entities); for (const b of xr.blocks.values()) visit(b.entities); }
  const list = [...vals.entries()].map(([v, c]) => ({ v, c })).sort((a, b) => a.v - b.v);
  // 가장 흔한 층고(연속 레벨 차)
  const diffs = new Map();
  for (let i = 1; i < list.length; i++) { const d = Math.round((list[i].v - list[i-1].v) * 100) / 100; if (d >= 2.4 && d <= 6) diffs.set(d, (diffs.get(d) || 0) + 1); }
  let typ = null, tc = 0; for (const [d, c] of diffs) if (c > tc) { tc = c; typ = d; }
  return { list, typical: typ };
}

// ───────── 7-1. 입면도·마감도면 글자 ─────────
// 층 이름 글자 → 층 번호(지하 -N, 지상 N, 옥탑 99(옥탑 2층은 100), 지붕·옥상 150). 층 이름만 있는 글자일 때만 인정
export function floorNo(s) {
  const t = String(s || '').replace(/\s+/g, ' ').trim().replace(/\s*(?:층\s*)?(?:바닥|레벨|LEVEL)$/i, m => /층/.test(m) ? '층' : '');
  let m;
  // '지상2층 FL.'·'지붕 SL.'처럼 숫자 없는 레벨 표시가 뒤에 붙은 층 이름
  if ((m = /^(.*(?:층|지붕|옥상))\s*[FSE]\.?\s*L\.?$/i.exec(t))) return floorNo(m[1]);
  if ((m = /^지하\s*(\d{1,2})\s*층$/.exec(t))) return -m[1];
  if ((m = /^(?:지상\s*)?(\d{1,3})\s*층$/.exec(t))) return +m[1] || null;
  if ((m = /^B\s*(\d{1,2})\s*(?:F|FL|층)?$/i.exec(t))) return -m[1];
  if ((m = /^(\d{1,3})\s*(?:F|FL)$/i.exec(t))) return +m[1] || null;
  if ((m = /^(?:옥탑|PH)\s*(\d)?\s*층?$/i.exec(t))) return m[1] ? 98 + +m[1] : 99;
  if (/^(?:지붕|옥상|ROOF|RF)\s*층?$/i.test(t)) return 150;
  return null;
}
const LV_TOKEN = /(?:^|[^A-Z가-힣])((?:E\.?L|F\.?L|S\.?L)\s*\.?\s*:?\s*)([+\-±]?)\s*([\d,]+(?:\.\d+)?)/gi;
// 입면도(또는 단면도) 층 레벨: "지상 3층 FL±0" 같은 층 이름과 가까운 "EL+21.20" 레벨 글자를 짝지어 층별 레벨을 만든다.
// 짝은 서로 가장 가까운 것끼리, 그중 놓인 방향·거리(오프셋)가 가장 많이 겹치는 것만 쓴다(도면마다 글자 크기·배치가 달라도 됨).
// 1층 레벨을 'GL±0=EL+38.20'으로 적는 도면이 있어, 1층 이름 옆에 놓인 이 표기는 1층 바닥 레벨로 읽는다(gl: 이 도면의 지반 기준).
const GL_ZERO = /^G\.?\s*L\.?\s*(?:%%P|±|\+\/-)?\s*0(?:\.0+)?\s*=\s*(?:E\.?L\.?\s*)?([+\-]?)\s*([\d,]+(?:\.\d+)?)\s*m?$/i;
export function elevLevels(texts) {
  const lab = [], val = [], same = [], gls = [], sls = new Set();
  for (const t of texts) {
    const s = String(t.t || '').trim(); if (!s || s.length > 40) continue;
    { const q = /^S\.?L\.?\s*[:=]?\s*(?:E\.?L\.?)?\s*[:=]?\s*\+?\s*(\d+\.\d+)/i.exec(s); if (q) sls.add(+q[1]); }
    { const g = GL_ZERO.exec(s); if (g) { let v = parseFloat(g[2].replace(/,/g, '')); if (g[1] === '-') v = -v; if (Math.abs(v) > 1000) v /= 1000; gls.push({ v: Math.round(v * 100) / 100, x: t.x, y: t.y }); continue; } }
    const toks = []; let m; LV_TOKEN.lastIndex = 0;
    while ((m = LV_TOKEN.exec(s))) { let v = parseFloat(m[3].replace(/,/g, '')); if (!isFinite(v)) continue; if (m[2] === '-') v = -v; if (Math.abs(v) > 1000) v /= 1000; toks.push({ v: Math.round(v * 100) / 100, a: m.index, b: m.index + m[0].length }); }
    const rest = toks.length ? toks.reduceRight((r, k) => r.slice(0, k.a) + ' ' + r.slice(k.b), s).replace(/[()\[\]:,]/g, ' ').trim() : s;
    const k = floorNo(rest);
    if (k != null && toks.length) same.push({ k, v: toks[0].v, x: t.x, y: t.y });
    if (k != null && toks.every(q => q.v === 0)) lab.push({ k, x: t.x, y: t.y });
    else if (toks.length === 1 && (!rest.replace(/[\s.m]/gi, '') || /^\([^()]*\)\s*$/.test(s.slice(0, toks[0].a + 1).trim()) && !s.slice(toks[0].b).trim())) val.push({ v: toks[0].v, x: t.x, y: t.y });
  }
  const pairs = [];
  if (lab.length && val.length) {
    const near = (p, Q) => { let bi = -1, bd = Infinity; for (let i = 0; i < Q.length; i++) { const d = Math.hypot(Q[i].x - p.x, Q[i].y - p.y); if (d < bd) { bd = d; bi = i; } } return bi; };
    const mut = [];
    for (let i = 0; i < lab.length; i++) { const j = near(lab[i], val); if (j >= 0 && near(val[j], lab) === i) mut.push({ k: lab[i].k, v: val[j].v, dx: val[j].x - lab[i].x, dy: val[j].y - lab[i].y, x: lab[i].x, y: lab[i].y }); }
    let best = null, bn = 0;
    for (const p of mut) { const r = Math.hypot(p.dx, p.dy) * 0.25 + 1; const n = mut.filter(q => Math.hypot(q.dx - p.dx, q.dy - p.dy) <= r).length; if (n > bn) { bn = n; best = p; } }
    if (best && bn >= 3) { const r = Math.hypot(best.dx, best.dy) * 0.25 + 1; for (const p of mut) if (Math.hypot(p.dx - best.dx, p.dy - best.dy) <= r) pairs.push(p);
      // GL±0 표기는 글자가 길어 놓인 자리가 조금 어긋남 → 허용 거리를 넓힘
      const r1 = Math.hypot(best.dx, best.dy) * 0.4 + 1;
      for (const a of lab) if (a.k === 1) for (const g of gls) if (Math.hypot(g.x - a.x - best.dx, g.y - a.y - best.dy) <= r1) { pairs.push({ k: 1, v: g.v }); break; } }
  }
  // 층 이름과 같은 글자 안의 레벨: 모두 ±0이면 "그 층 바닥 기준 ±0" 표기라서 절대 레벨로 쓰지 않는다
  const sameUse = same.filter(p => p.v !== 0).length >= 2 ? same : [];
  const all = pairs.length >= sameUse.length ? pairs : sameUse;
  const by = new Map(); for (const p of all) { const c = by.get(p.k) || new Map(); c.set(p.v, (c.get(p.v) || 0) + 1); by.set(p.k, c); }
  let fl = [...by].map(([k, c]) => { let v = null, n = 0, tot = 0; for (const [u, m] of c) { tot += m; if (m > n) { n = m; v = u; } } return { k, v, c: n, tot }; }).sort((a, b) => a.k - b.k);
  // 위층일수록 높아야 함: 어긋나는 층은 뺀다(가장 긴 증가 수열)
  const L = fl.map(() => 1), P = fl.map(() => -1);
  for (let i = 0; i < fl.length; i++) for (let j = 0; j < i; j++) if (fl[j].v < fl[i].v && L[j] + 1 > L[i]) { L[i] = L[j] + 1; P[i] = j; }
  let e = L.indexOf(Math.max(0, ...L)); const keep = []; while (e >= 0) { keep.unshift(fl[e]); e = P[e]; }
  fl = keep;
  if (fl.length < 3 || !fl.some(f => f.k >= 1 && f.k < 99)) return null;
  return { floors: fl.map(f => ({ k: f.k, v: f.v, c: f.c })), pairs: all.length, dropped: by.size - fl.length, gl: gls.length ? gls.map(g => g.v).sort((a, b) => gls.filter(q => q.v === b).length - gls.filter(q => q.v === a).length)[0] : null, sl: [...sls].sort((a, b) => a - b) };
}
// 마감표·입면도·창호도 글자에서 외부 마감·창호 종류 문구를 모은다(참고 표시용, 계산에는 안 씀)
export function docNotes(texts) {
  const ext = new Map(), win = new Map();
  const add = (M, s) => { const k = s.replace(/[\s()\[\]:]/g, ''); if (!M.has(k)) M.set(k, { s, n: 0 }); M.get(k).n++; };
  const MAT = /페인트|도장|도료|타일|석재|화강석|대리석|판넬|패널|커튼\s*월|유리|콘크리트|노출|벽돌|금속|알루미늄|징크|사이딩|스터코|뿜칠|방습벽|루버|복합|ALC|압출|시멘트|CURTAIN|PANEL|PAINT|STONE/i;
  for (const t of texts) {
    let s = String(t.t || '').replace(/\s+/g, ' ').trim(); if (s.length < 3 || s.length > 40 || /^(\d+[.)]|[-*※])\s*/.test(s)) continue;
    s = s.replace(/^\((.*)\)$/, '$1').trim();
    if (/외벽|외부|외장|커튼\s*월|CURTAIN\s*WALL/i.test(s) && MAT.test(s) && !/내부|창호|단열|면적|높이|설계|선$|THK\s*\d+\s*\(|\d+\s*(?:CL|LE)\s*\+/i.test(s) && !/(은|는|을|를|에는|반드시|시)$/.test(s)) add(ext, s);
    if (/(알루미늄|AL\b|합성수지|PVC|철제|강제|스틸|STL|ABS|목재|시스템|커튼\s*월|C\/W)/i.test(s) && /(창|문|도어|DOOR|WINDOW|커튼\s*월|C\/W)(\s*\(|$)/i.test(s) && !/보강|철판|철물|손잡이/.test(s)) add(win, s.replace(/\s*\(.*$/, ''));
    if (/\d+\s*(?:CL|LE|LOW-?E|PL)\s*\+\s*\d+\s*(?:A|AIR|AR)/i.test(s)) add(win, s.replace(/^.*?:\s*/, '') + ' 유리');
  }
  const top = M => [...M.values()].sort((a, b) => b.n - a.n).slice(0, 8).map(x => x.s);
  return { ext: top(ext), win: top(win) };
}

// ───────── 8. 삼각형 메시 ─────────
export function earcut(pts) { // 단순 귀 자르기, pts: [[x,y],...] 반시계
  const n = pts.length; if (n < 3) return [];
  let idx = [...Array(n).keys()]; if (area(pts) < 0) idx.reverse();
  const tris = []; let guard = 0;
  const cross = (a, b, c) => (b[0]-a[0])*(c[1]-a[1]) - (b[1]-a[1])*(c[0]-a[0]);
  const inTri = (p, a, b, c) => cross(a,b,p) >= 0 && cross(b,c,p) >= 0 && cross(c,a,p) >= 0;
  while (idx.length > 3 && guard++ < 20000) {
    let cut = false;
    for (let i = 0; i < idx.length; i++) {
      const ia = idx[(i - 1 + idx.length) % idx.length], ib = idx[i], ic = idx[(i + 1) % idx.length];
      const a = pts[ia], b = pts[ib], c = pts[ic];
      if (cross(a, b, c) <= 0) continue;
      let ok = true;
      for (const j of idx) { if (j === ia || j === ib || j === ic) continue; if (inTri(pts[j], a, b, c)) { ok = false; break; } }
      if (!ok) continue;
      tris.push([ia, ib, ic]); idx.splice(i, 1); cut = true; break;
    }
    if (!cut) { idx.splice(0, 1); }
  }
  if (idx.length === 3) tris.push(idx.slice());
  return tris;
}

// 프리즘(바닥 다각형을 z0~z1로) → 삼각형 정점 배열에 추가
function prism(out, poly, z0, z1, dx, dy) {
  const p = area(poly) < 0 ? poly.slice().reverse() : poly;
  const P = p.map(q => [q[0] + dx, q[1] + dy]);
  const tris = earcut(P);
  for (const [a, b, c] of tris) {
    out.push(P[a][0], P[a][1], z1, P[b][0], P[b][1], z1, P[c][0], P[c][1], z1);
    out.push(P[a][0], P[a][1], z0, P[c][0], P[c][1], z0, P[b][0], P[b][1], z0);
  }
  for (let i = 0; i < P.length; i++) {
    const a = P[i], b = P[(i + 1) % P.length];
    out.push(a[0], a[1], z0, b[0], b[1], z0, b[0], b[1], z1, a[0], a[1], z0, b[0], b[1], z1, a[0], a[1], z1);
  }
}

// 평면 하나의 메시(벽, 슬래브), 원점 = 기준 평면 좌표계로 이동한 값
export function planMesh(plan, height, slabT) {
  const walls = [], slabs = [];
  const { dx, dy } = plan.shift;
  for (const r of plan.walls.rects.concat((plan.wallsX && plan.wallsX.rects) || [])) prism(walls, [[r[0],r[1]],[r[2],r[3]],[r[4],r[5]],[r[6],r[7]]], slabT, height, dx, dy);
  for (const c of (plan.wallsX && plan.wallsX.cols) || []) prism(walls, c, slabT, height, dx, dy);
  for (const c of plan.walls.cols) prism(walls, c, slabT, height, dx, dy);
  for (const f of plan.slabs) prism(slabs, f, 0, slabT, dx, dy);
  return { walls: Float32Array.from(walls), slabs: Float32Array.from(slabs) };
}

// ───────── 동별 층 레벨(한 평면도에 여러 동이 든 현장) ─────────
// 도면 이름의 동 이름: 'A동 입면도' → ['A'], 'A,B동 단면도' → ['A','B']
export function dongNames(name) {
  const m = /((?:(?:[A-Z0-9]{1,3}|[가-힣])\s*[,·&]\s*)*(?:[A-Z0-9]{1,3}|[가-힣]))\s*동(?![가-힣])/i.exec(String(name || '').normalize('NFC').replace(/\.[^.]+$/, ''));
  return m ? m[1].split(/[,·&]/).map(t => t.trim().toUpperCase()).filter(Boolean) : [];
}
// docs: [{ name, role: 'elev'|'sec', lv: elevLevels 결과 }] → { 동: { L: Map(층→EL), top: 맨 위층, roof, gl, src, fix } }
// 지붕과 1층이 다 있는 단면도를 기본으로(입면도는 뒤에 겹쳐 보이는 다른 동의 층이 섞일 수 있음), 빠진 층은 같은 동의 다른 도면에서 채움
// diff: 단면도와 입면도의 같은 층 레벨이 다른 곳. ph: 단면도 지붕 위 슬래브 레벨(SL) 중 가장 높은 것(지붕에서 2~12m 위)
export function dongLevels(docs) {
  const by = {}, out = {};
  for (const d of docs || []) if (d.lv && d.lv.floors) for (const n of dongNames(d.name)) (by[n] ||= []).push(d);
  for (const n of Object.keys(by).sort()) {
    const has = (d, k) => d.lv.floors.some(f => f.k === k), sc = d => (has(d, 150) ? 4 : 0) + (has(d, 1) ? 2 : 0) + (d.role === 'sec' ? 1 : 0);
    const ds = by[n].slice().sort((a, b) => sc(b) - sc(a) || b.lv.floors.length - a.lv.floors.length), L = new Map(ds[0].lv.floors.map(f => [f.k, f.v])), src = [ds[0].name], diff = [], ks0 = [...L.keys()].filter(k => k < 99), top0 = L.has(150) && ks0.length ? Math.max(...ks0) : Infinity;
    for (const d of ds.slice(1)) { let used = false;
      for (const f of d.lv.floors) { if (L.has(f.k)) { const a = L.get(f.k); if (d.role !== ds[0].role && Math.abs(a - f.v) > 0.05 && !diff.some(q => q.k === f.k)) diff.push({ k: f.k, a, b: f.v }); continue; } if (f.k > top0 && f.k < 99) continue; const ks = [...L.keys()], lo = Math.max(...ks.filter(k => k < f.k)), hi = Math.min(...ks.filter(k => k > f.k));
        if (hi === Infinity && f.k !== 150) continue; if (L.has(lo) && L.get(lo) >= f.v || L.has(hi) && L.get(hi) <= f.v) continue; L.set(f.k, f.v); used = true; }
      if (used) src.push(d.name); }
    const ks = [...L.keys()].filter(k => k >= 1 && k < 99).sort((a, b) => a - b); if (!ks.length) continue;
    const top = ks[ks.length - 1], roof = L.has(150) ? L.get(150) : null, r2 = v => Math.round(v * 100) / 100, nx = k => k === top ? roof : L.has(k + 1) ? L.get(k + 1) : null;
    // 위층과 2m도 차이 나지 않는 층 레벨은 표기 오류로 보고, 그 동에서 가장 흔한 층고로 바로잡음(fix에 남겨 확인하게 함)
    const cnt = new Map(); for (const k of ks) { const u = nx(k); if (u == null) continue; const h = r2(u - L.get(k)); if (h >= 2.4 && h <= 6) cnt.set(h, (cnt.get(h) || 0) + 1); }
    const typ = cnt.size ? [...cnt].sort((a, b) => b[1] - a[1])[0][0] : null, fix = [];
    for (const k of ks) { const u = nx(k); if (u == null || u - L.get(k) >= 2 || !L.has(k - 1)) continue; 
      // 단면도와 입면도에 같은 값이 적혀 있으면 오류로 단정하지 않고 도면 값 그대로 둠(확인만 요청)
      const at = r => ds.some(d => d.role === r && d.lv.floors.some(f => f.k === k && Math.abs(f.v - L.get(k)) < 0.01)); if (at('sec') && at('elev')) { fix.push({ k, from: L.get(k), up: r2(u - L.get(k)), keep: true }); continue; }
      const p = L.get(k - 1), c = typ && u - (p + typ) >= 2 ? p + typ : (p + u) / 2;
      if (u - p >= 4.8) { fix.push({ k, from: L.get(k), to: r2(c), up: r2(u - L.get(k)) }); L.set(k, r2(c)); } }
    const over = roof == null ? [] : ds.filter(d => d.role === 'sec').flatMap(d => d.lv.sl || []).filter(v => v >= roof + 2 && v <= roof + 12);
    out[n] = { L, top, roof, ph: over.length ? Math.max(...over) : null, gl: ds[0].lv.gl ?? null, src, fix, diff };
  }
  return out;
}
const segD = (x, y, a, b) => { const dx = b[0] - a[0], dy = b[1] - a[1], l = dx * dx + dy * dy, t = l ? Math.max(0, Math.min(1, ((x - a[0]) * dx + (y - a[1]) * dy) / l)) : 0; return Math.hypot(a[0] + dx * t - x, a[1] + dy * t - y); };
function polyD(x, y, P) { let c = false, d = Infinity; for (let i = 0, j = P.length - 1; i < P.length; j = i++) { const a = P[i], b = P[j]; if ((a[1] > y) !== (b[1] > y) && x < (b[0] - a[0]) * (y - a[1]) / (b[1] - a[1]) + a[0]) c = !c; const q = segD(x, y, a, b); if (q < d) d = q; } return c ? 0 : d; }
const zoneMemo = new WeakMap();
// 바닥 다각형마다 가장 가까운 동 이름 글자의 동 → [{ n, d }] 또는 null(글자 없음)
function dongOwn(p, slabs, plans, D) {
  const lab = []; for (const id of p.parts || [p.id]) { const q = plans.get(id); if (!q) continue; const sx = q.shift.dx - p.shift.dx, sy = q.shift.dy - p.shift.dy;
    for (const g of q.dongs || []) { if (!D[g.n]) continue; const at = g.at || [[(q.box.x0 + q.box.x1) / 2, (q.box.y0 + q.box.y1) / 2]]; for (const a of at) lab.push({ n: g.n, x: a[0] + sx, y: a[1] + sy }); } }
  if (!lab.length) return null;
  return slabs.map(P => { let b = null, bd = Infinity; for (const l of lab) { const d = polyD(l.x, l.y, P); if (d < bd) { bd = d; b = l.n; } } return { n: b, d: bd }; });
}
const areaOf = Ps => Math.abs(Ps.reduce((t, P) => { let a = 0; for (let i = 0; i < P.length; i++) { const p = P[i], q = P[(i + 1) % P.length]; a += p[0] * q[1] - q[0] * p[1]; } return t + a / 2; }, 0));
const moveP = (Ps, dx, dy) => Ps.map(P => P.map(q => [q[0] + dx, q[1] + dy]));
// 동 자리(기준): 동이 가장 여럿으로 갈라져 있는 층의 바닥. 저층부처럼 여러 동이 한 바닥으로 이어진 층은 글자 거리 대신 이 자리와 겹치는 넓이로 정함
function dongSeat(items) {
  let best = null; for (const { p, sl, own } of items) { if (!own) continue; const m = {}; own.forEach((o, i) => (m[o.n] ||= []).push(sl[i])); const c = Object.keys(m).length; if (!best || c > best.c || c === best.c && Object.keys(m).every(n => best.m[n]) && areaOf(Object.values(m).flat()) < best.a) best = { c, m: Object.fromEntries(Object.entries(m).map(([n, Q]) => [n, moveP(Q, p.shift.dx, p.shift.dy)])), a: areaOf(Object.values(m).flat()) }; }
  return best && best.c > 1 ? best.m : null;
}
// 한 평면을 동별로 나눔: 벽·기둥은 가장 가까운 바닥을 따라감 → [{ n, inn: 함께 이어진 동, plan }]
function dongZones(p, slabs, own0, seat) {
  const sig = JSON.stringify([own0, slabs.map(P => [P.length, P[0]]), Object.entries(seat || {}).map(([n, Q]) => [n, Q.length, Q[0][0]])]), old = zoneMemo.get(p); if (old && old.sig === sig) return old.r;
  let r = null;
  if (own0) {
    const own = slabs.map((P, i) => { const W = moveP([P], p.shift.dx, p.shift.dy), ov = Object.entries(seat || {}).map(([n, Q]) => { const a = areaOf(polyIntersect(W, Q)); return { n, a, f: a / Math.max(1, areaOf(Q)) }; }).filter(o => o.a > 1e6).sort((a, b) => b.a - a.a);
      return ov.length ? { n: ov[0].n, inn: ov.filter(o => o.f > 0.3).map(o => o.n) } : { n: own0[i].n, inn: [] }; });
    const ns = [...new Set(own.map(o => o.n))], bb = slabs.map(P => [Math.min(...P.map(q => q[0])), Math.min(...P.map(q => q[1])), Math.max(...P.map(q => q[0])), Math.max(...P.map(q => q[1]))]);
    const near = (x, y) => { let b = 0, bd = Infinity; for (let i = 0; i < slabs.length; i++) { const o = bb[i], q = Math.hypot(Math.max(0, o[0] - x, x - o[2]), Math.max(0, o[1] - y, y - o[3])); if (q >= bd) continue; const d = polyD(x, y, slabs[i]); if (d < bd) { bd = d; b = i; } if (!d) break; } return own[b].n; };
    const rk = q => near((q[0] + q[4]) / 2, (q[1] + q[5]) / 2), ck = c => near(c.reduce((t, q) => t + q[0], 0) / c.length, c.reduce((t, q) => t + q[1], 0) / c.length);
    const one = ns.length === 1, wx = p.wallsX || {}, G = {}; for (const n of ns) G[n] = { w: [], c: [], xw: [], xc: [] };
    for (const [k, a, f] of [['w', p.walls.rects, rk], ['c', p.walls.cols, ck], ['xw', wx.rects, rk], ['xc', wx.cols, ck]]) for (const q of a || []) G[one ? ns[0] : f(q)][k].push(q);
    r = ns.map(n => { const sl = slabs.filter((_, i) => own[i].n === n), b = bb.filter((_, i) => own[i].n === n);
      return { n, inn: [...new Set(own.filter(o => o.n === n).flatMap(o => o.inn))], plan: { ...p, id: p.id + '@' + n, src: p.id, parts: null, void: false, rooms: [], slabs: sl, walls: { rects: G[n].w, cols: G[n].c }, wallsX: { rects: G[n].xw, cols: G[n].xc },
        box: { x0: Math.min(...b.map(q => q[0])), y0: Math.min(...b.map(q => q[1])), x1: Math.max(...b.map(q => q[2])), y1: Math.max(...b.map(q => q[3])) } } }; });
  }
  zoneMemo.set(p, { sig, r }); return r;
}
// 층 목록(fl: 한 가지 레벨로 쌓은 것)을 동별 레벨로 나눔. E: 층 목록이 따르는 기준 도면의 층→EL(1층 바닥 = 높이 0)
// → { fl: [{ name, planId, z, h, ki: 원래 층 순서, dong }], plans, notes } 또는 null(나눌 근거 없음)
export function splitByDong(fl, plans, slabsOf, D, E) {
  if (Object.keys(D).length < 2 || !E.has(1)) return null;
  const e1 = E.get(1), base = f => /^(B\d|지하)/i.test(f.name), out = [], VP = new Map(), notes = [], first = {}, seen = new Set();
  let pk = 0; const ks = fl.map(f => { let k = floorNo(f.name); if (k == null || k >= 99) k = pk + 1; pk = k; return k; });
  const put = (f, ki, n, plan, z, h) => { VP.set(plan.id, plan); out.push({ name: n ? `${f.name} ${n}동` : f.name, planId: plan.id, z: Math.round(z), h: Math.round(h), area: null, ki, dong: n || '', src: f.planId }); };
  const items = fl.map(f => { const p = plans.get(f.planId), sl = slabsOf(f.planId); return { p, sl, own: base(f) || p.est ? null : dongOwn(p, sl, plans, D) }; }), seat = dongSeat(items);
  fl.forEach((f, ki) => {
    const { p, sl, own } = items[ki], k = ks[ki], Z = own ? dongZones(p, sl, own, seat) : null;
    if (!Z) { put(f, ki, '', { ...p, slabs: sl }, f.z, f.h); return; }
    const adj = E.has(k) ? f.z - (E.get(k) - e1) * 1000 : 0;   // 층 표에서 층고를 손으로 고친 만큼 모든 동에 같이 더함
    for (const { n, plan, inn } of Z) {
      const d = D[n], v = d.L.get(k); let z = f.z, h = f.h;
      if (k > d.top) { if (d.roof != null) { z = (d.roof - e1 + 3.5 * (k - d.top - 1)) * 1000; h = 3500; } }
      else if (v != null) { z = (v - e1) * 1000 + adj; const u = k === d.top ? d.roof : d.L.get(k + 1); if (u != null) h = (u - v) * 1000; }
      else notes.push(`${n}동 ${k}층 레벨 표기 없음(기준 도면 값 사용)`);
      const df = inn.filter(m => m !== n && v != null && D[m].L.get(k) != null && Math.abs(D[m].L.get(k) - v) > 0.3);
      if (df.length) notes.push(`${k}층 ${[n, ...df].join('·')}동 바닥이 이어져 있어 ${n}동 레벨로 세움`);
      if (k === 1) first[n] = { z, plan };
      put(f, ki, n, plan, z, h); seen.add(n);
    }
  });
  if (seen.size < 2) return null;
  // 옥탑(그 동 맨 위층보다 위 줄): 단면도 지붕 위 슬래브 레벨이 있으면 거기까지, 없으면 3.5m 가정
  const ph = {};
  for (const n of seen) { const d = D[n], up = out.filter(f => f.dong === n && ks[f.ki] > d.top && d.roof != null), kk = [...new Set(up.map(f => f.ki))].sort((a, b) => a - b); if (!kk.length) continue;
    const H = d.ph != null ? (d.ph - d.roof) * 1000 / kk.length : 3500; ph[n] = { h: Math.round(H * kk.length) / 1000, est: d.ph == null };
    for (const f of up) { f.z = Math.round((d.roof - e1) * 1000 + H * kk.indexOf(f.ki)); f.h = Math.round(H); } }
  // 맨 위 지하층의 벽: 위에 놓인 동의 1층 바닥 높이까지만(동마다 1층 레벨이 다름). 바닥판은 하나 그대로
  const bi = out.map(base).lastIndexOf(true);
  if (bi >= 0) { const f = out[bi], p = VP.get(f.planId), Zs = Object.entries(first).filter(([, q]) => Math.abs(q.z - (f.z + f.h)) > 1 && q.z - f.z > 1500).map(([n, q]) => ({ n, z: q.z, S: q.plan.slabs.map(P => P.map(a => [a[0] + q.plan.shift.dx - p.shift.dx, a[1] + q.plan.shift.dy - p.shift.dy])) }));
    if (Zs.length) { const zi = (x, y) => { for (const q of Zs) if (q.S.some(P => polyD(x, y, P) < 500)) return q.n; return ''; }, rk = q => zi((q[0] + q[4]) / 2, (q[1] + q[5]) / 2), ck = c => zi(c.reduce((t, q) => t + q[0], 0) / c.length, c.reduce((t, q) => t + q[1], 0) / c.length), wx = p.wallsX || {}, sl = p.slabs;
      const sub = n => ({ ...p, id: p.id + '@' + (n || '-'), slabs: n ? [] : sl, walls: { rects: p.walls.rects.filter(q => rk(q) === n), cols: (p.walls.cols || []).filter(q => ck(q) === n) }, wallsX: { rects: (wx.rects || []).filter(q => rk(q) === n), cols: (wx.cols || []).filter(q => ck(q) === n) }, fac: { plan: p, slabs: sl, in: (x, y) => zi(x, y) === n } });
      const list = [{ ...f, planId: p.id + '@-' }].concat(Zs.map(q => ({ ...f, name: `${f.name} ${q.n}동 아래`, planId: p.id + '@' + q.n, h: q.z - f.z, dong: q.n })));
      VP.set(p.id + '@-', sub('')); for (const q of Zs) VP.set(p.id + '@' + q.n, sub(q.n));
      list[0].tops = Zs.map(q => ({ z: q.z, S: q.S })); out.splice(bi, 1, ...list); } }
  return { fl: out, plans: VP, ph, notes: [...new Set(notes)], dongs: [...seen].sort() };
}

// ───────── 지붕(지상층 천장) ─────────
// 위층이 덮지 않는 바닥 = 그 층의 지붕. 다각형 연산은 Clipper(clipper-lib 6.4.2, Boost 라이선스, lib/clipper)
const toPaths = polys => (polys || []).filter(P => P && P.length >= 3).map(P => P.map(([x, y]) => ({ X: Math.round(x), Y: Math.round(y) })));
const fromPaths = ps => ps.map(q => q.map(p => [p.X, p.Y]));
function clipOp(type, subj, clip) {
  const c = new CL.Clipper(), sol = [];
  c.AddPaths(subj, CL.PolyType.ptSubject, true); if (clip && clip.length) c.AddPaths(clip, CL.PolyType.ptClip, true);
  c.Execute(type, sol, CL.PolyFillType.pftNonZero, CL.PolyFillType.pftNonZero); return sol;
}
export const polyUnion = (a, b) => fromPaths(clipOp(CL.ClipType.ctUnion, toPaths(a), toPaths(b || [])));
export const polyDiff = (a, b) => fromPaths(clipOp(CL.ClipType.ctDifference, toPaths(a), toPaths(b)));
export const polyIntersect = (a, b) => fromPaths(clipOp(CL.ClipType.ctIntersection, toPaths(a), toPaths(b)));
// 다각형 오프셋(+ 바깥, − 안쪽), 모서리는 직각 유지(miter)
export function polyOffset(polys, d) { const co = new CL.ClipperOffset(4, 0.25), sol = []; co.AddPaths(toPaths(polys), CL.JoinType.jtMiter, CL.EndType.etClosedPolygon); co.Execute(sol, d); return fromPaths(sol); }
// cur: 이 층 바닥 외곽들, above: 바로 위층 바닥 외곽들(없으면 []) → 구멍 없는 지붕 조각들 [[x,y],...] (mm)
// 층마다 외곽선이 조금씩 어긋나 생기는 가는 띠(폭 2×open 미만)와 1㎡ 미만 조각은 지붕으로 치지 않는다
export function roofParts(cur, above, opt = {}) {
  const open = opt.open ?? 300, minA = opt.minArea ?? 1e6;
  let D = above && above.length ? polyDiff(polyUnion(cur), polyUnion(above)) : polyUnion(cur);
  if (D.length && open > 0) D = polyOffset(polyOffset(D, -open), open);
  const rings = D.filter(r => r.length >= 3);
  if (!rings.length) return [];
  const big = rings.reduce((m, r) => Math.abs(area(r)) > Math.abs(area(m)) ? r : m, rings[0]), sg = Math.sign(area(big));
  const holes = rings.filter(r => Math.sign(area(r)) !== sg);
  let out;
  if (!holes.length) out = rings;
  else {
    // 구멍(중정 등)이 있으면 구멍 꼭짓점의 x마다 세로로 잘라 구멍 없는 조각으로 나눔(조각마다 구멍이 양옆을 가로지름)
    const xs = [...new Set(holes.flat().map(q => q[0]))].sort((a, b) => a - b);
    let y0 = Infinity, y1 = -Infinity, x0 = Infinity, x1 = -Infinity; for (const r of rings) for (const [x, y] of r) { x0 = Math.min(x0, x); x1 = Math.max(x1, x); y0 = Math.min(y0, y); y1 = Math.max(y1, y); }
    const cuts = [x0 - 10, ...xs.filter(x => x > x0 && x < x1), x1 + 10]; out = [];
    for (let i = 0; i + 1 < cuts.length; i++) out.push(...polyIntersect(D, [[[cuts[i], y0 - 10], [cuts[i + 1], y0 - 10], [cuts[i + 1], y1 + 10], [cuts[i], y1 + 10]]]));
  }
  return out.filter(r => r.length >= 3 && Math.abs(area(r)) >= minA).map(r => area(r) < 0 ? r.slice().reverse() : r);
}
// 다각형들을 z0~z1 판으로(지붕 슬래브 등) → 삼각형 정점 배열
export function prismMesh(polys, z0, z1) { const out = []; for (const P of polys) prism(out, P, z0, z1, 0, 0); return Float32Array.from(out); }

// ───────── 9. 내보내기 ─────────
// floors: [{name, planId, z, h}], plans: Map id→plan (walls, slabs, shift), origin: [ox, oy]
export function buildRuby(floors, plans, slabT, origin, title, roofs = []) {
  const ox = origin[0], oy = origin[1];
  const r = v => Math.round(v);
  const defs = new Map();
  const isEst = id => !!(plans.get(id) || {}).est;
  for (const f of floors) { const k = f.planId + '_' + Math.round(f.h); if (!defs.has(k)) defs.set(k, { planId: f.planId, h: f.h }); }
  const anyEst = floors.some(f => isEst(f.planId)) || roofs.some(rf => rf.est);
  let s = `# encoding: UTF-8\n# ${title} — 도면→3D 매스 시제품이 만든 스크립트\n# 사용법: 스케치업 [창] > [Ruby 콘솔]에서  load 'C:/경로/이파일.rb'  입력\n`;
  s += `module DwgMass\n  def self.box(ents, pts, z0, h, tag)\n    g = ents.add_group\n    f = g.entities.add_face(pts.map { |p| Geom::Point3d.new(p[0].mm, p[1].mm, z0.mm) })\n    if f.nil? then g.erase!; return end\n    f.reverse! if f.normal.z < 0\n    f.pushpull(h.mm)\n    g.layer = tag\n  rescue => e\n    g.erase! if g && g.valid?\n  end\n\n  def self.run\n    m = Sketchup.active_model\n    m.start_operation('도면 3D 매스', true)\n    tw = m.layers['매스_벽'] || m.layers.add('매스_벽')\n    ts = m.layers['매스_슬래브'] || m.layers.add('매스_슬래브')\n    root = m.active_entities.add_group\n    root.name = ${JSON.stringify(title)}\n    defs = {}\n`;
  // 추정 매스(도면 근거 없이 개요 면적 등으로 만든 것): '추정 매스' 태그 + 반투명 주황 재질 + 따로 묶은 그룹
  if (anyEst) s += `    te = m.layers['추정 매스'] || m.layers.add('추정 매스')\n    me = m.materials['추정 매스'] || m.materials.add('추정 매스')\n    me.color = Sketchup::Color.new(242, 182, 109)\n    me.alpha = 0.5\n    eg = root.entities.add_group\n    eg.name = '추정 매스(도면 근거 없음)'\n    eg.layer = te\n`;
  for (const [k, d] of defs) {
    const p = plans.get(d.planId); const dx = p.shift.dx - ox, dy = p.shift.dy - oy;
    const W = p.walls.rects.concat((p.wallsX && p.wallsX.rects) || []).map(q => `[[${r(q[0]+dx)},${r(q[1]+dy)}],[${r(q[2]+dx)},${r(q[3]+dy)}],[${r(q[4]+dx)},${r(q[5]+dy)}],[${r(q[6]+dx)},${r(q[7]+dy)}]]`)
      .concat(p.walls.cols.concat((p.wallsX && p.wallsX.cols) || []).map(c => '[' + c.map(q => `[${r(q[0]+dx)},${r(q[1]+dy)}]`).join(',') + ']'));
    const SL = p.slabs.map(f => '[' + f.map(q => `[${r(q[0]+dx)},${r(q[1]+dy)}]`).join(',') + ']');
    s += `    d = m.definitions.add(${JSON.stringify(d.planId + ' 층고' + (d.h/1000).toFixed(2) + 'm')})\n`;
    const e = isEst(d.planId);
    s += `    [${W.join(',\n     ')}].each { |p| box(d.entities, p, ${r(slabT)}, ${r(d.h - slabT)}, ${e ? 'te' : 'tw'}) }\n`;
    s += `    [${SL.join(',\n     ')}].each { |p| box(d.entities, p, 0, ${r(slabT)}, ${e ? 'te' : 'ts'}) }\n`;
    s += `    defs[${JSON.stringify(k)}] = d\n`;
  }
  for (const f of floors) {
    const k = f.planId + '_' + Math.round(f.h);
    const e = isEst(f.planId);
    s += `    i = ${e ? 'eg' : 'root'}.entities.add_instance(defs[${JSON.stringify(k)}], Geom::Transformation.new(Geom::Point3d.new(0, 0, ${r(f.z)}.mm))); i.name = ${JSON.stringify(f.name + (e ? '(추정)' : ''))}${e ? '; i.layer = te; i.material = me' : ''}\n`;
  }
  for (const rf of roofs) {
    s += `    rg = ${rf.est ? 'eg' : 'root'}.entities.add_group; rg.name = ${JSON.stringify((rf.kind || '지붕') + ' ' + rf.name + (rf.est ? '(추정)' : ''))}${rf.est ? '; rg.layer = te; rg.material = me' : ''}\n`;
    s += `    [${rf.parts.map(P => '[' + P.map(q => `[${r(q[0])},${r(q[1])}]`).join(',') + ']').join(',\n     ')}].each { |p| box(rg.entities, p, ${r(rf.z)}, ${r(rf.t)}, ${rf.est ? 'te' : 'ts'}) }\n`;
  }
  s += `    m.commit_operation\n    puts '완료: ${floors.length}개 층${roofs.length ? ` · 지붕·슬래브 ${roofs.length}곳` : ''}${anyEst ? ' · 추정 매스는 [추정 매스] 태그' : ''}'\n  end\nend\nDwgMass.run\n`;
  return s;
}

export function buildDae(floors, plans, slabT, origin, title, roofs = []) {
  const ox = origin[0], oy = origin[1];
  const defs = new Map();
  const isEst = id => !!(plans.get(id) || {}).est;
  for (const f of floors) { const k = f.planId + '_' + Math.round(f.h); if (!defs.has(k)) defs.set(k, { planId: f.planId, h: f.h, id: 'g' + defs.size, est: isEst(f.planId) }); }
  const esc = t => String(t).replace(/[&<>"]/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));
  let geo = '', nodes = '';
  const partG = (gid, gname, arr, mat) => {
    if (!arr.length) return '';
    const n = arr.length / 3, pos = Array.from(arr, v => Math.round(v)).join(' ');
    const idx = Array.from({ length: n }, (_, i) => i).join(' ');
    return `<geometry id="${gid}" name="${esc(gname)}"><mesh><source id="${gid}-p"><float_array id="${gid}-pa" count="${n*3}">${pos}</float_array><technique_common><accessor source="#${gid}-pa" count="${n}" stride="3"><param name="X" type="float"/><param name="Y" type="float"/><param name="Z" type="float"/></accessor></technique_common></source><vertices id="${gid}-v"><input semantic="POSITION" source="#${gid}-p"/></vertices><triangles material="${mat}" count="${n/3}"><input semantic="VERTEX" source="#${gid}-v" offset="0"/><p>${idx}</p></triangles></mesh></geometry>\n`;
  };
  for (const [k, d] of defs) {
    const p = plans.get(d.planId);
    const mesh = planMesh({ ...p, shift: { dx: p.shift.dx - ox, dy: p.shift.dy - oy } }, d.h, slabT);
    const part = (arr, mat, suf) => partG(d.id + suf, d.planId + suf, arr, mat);
    geo += part(mesh.walls, d.est ? 'mEst' : 'mWall', 'w') + part(mesh.slabs, d.est ? 'mEst' : 'mSlab', 's');
    d.hasW = mesh.walls.length > 0; d.hasS = mesh.slabs.length > 0;
  }
  let lib = '';
  const ig = (url, sym) => `<instance_geometry url="#${url}"><bind_material><technique_common><instance_material symbol="${sym}" target="#${sym === 'mEst' ? 'matEst' : sym === 'mWall' ? 'matWall' : 'matSlab'}"/></technique_common></bind_material></instance_geometry>`;
  for (const [k, d] of defs) {
    lib += `<node id="n${d.id}" name="${esc(d.planId + ' 층고' + (d.h/1000).toFixed(2))}">` +
      (d.hasW ? ig(d.id + 'w', d.est ? 'mEst' : 'mWall') : '') +
      (d.hasS ? ig(d.id + 's', d.est ? 'mEst' : 'mSlab') : '') + `</node>\n`;
  }
  // 추정 매스(도면 근거 없음)는 '추정 매스' 노드 아래로 따로 묶음
  let estN = '';
  floors.forEach((f, i) => {
    const d = defs.get(f.planId + '_' + Math.round(f.h));
    const n = `<node id="f${i}" name="${esc(f.name + (d.est ? '(추정)' : ''))}"><translate>0 0 ${Math.round(f.z)}</translate><instance_node url="#n${d.id}"/></node>\n`;
    if (d.est) estN += n; else nodes += n;
  });
  // 지상층 천장은 '지붕', 지하층 천장(위에 다른 층이 없는 지하 바닥 부분)은 '슬래브'
  for (const [id, nm] of [['roof', '지붕'], ['bslab', '슬래브']]) {
    const arr = []; for (const rf of roofs) if (!rf.est && (rf.kind || '지붕') === nm) arr.push(...prismMesh(rf.parts, rf.z, rf.z + rf.t));
    if (!arr.length) continue;
    geo += partG(id, nm, arr, 'mSlab');
    nodes += `<node id="${id}" name="${nm}">${ig(id, 'mSlab')}</node>\n`;
  }
  { const arr = []; for (const rf of roofs) if (rf.est) arr.push(...prismMesh(rf.parts, rf.z, rf.z + rf.t));
    if (arr.length) { geo += partG('eroof', '지붕(추정)', arr, 'mEst'); estN += `<node id="eroof" name="지붕(추정)">${ig('eroof', 'mEst')}</node>\n`; } }
  if (estN) nodes += `<node id="est" name="추정 매스(도면 근거 없음)">\n${estN}</node>\n`;
  const hasEst = !!estN;
  const eff = (id, rgb) => `<effect id="${id}-fx"><profile_COMMON><technique sid="c"><lambert><diffuse><color>${rgb} 1</color></diffuse></lambert></technique></profile_COMMON></effect>`;
  return `<?xml version="1.0" encoding="utf-8"?>
<COLLADA xmlns="http://www.collada.org/2005/11/COLLADASchema" version="1.4.1">
<asset><contributor><authoring_tool>도면→3D 매스 시제품</authoring_tool></contributor><unit meter="0.001" name="millimeter"/><up_axis>Z_UP</up_axis></asset>
<library_effects>${eff('matWall', '0.82 0.80 0.76')}${eff('matSlab', '0.62 0.66 0.72')}${hasEst ? eff('matEst', '0.95 0.71 0.43') : ''}</library_effects>
<library_materials><material id="matWall" name="매스_벽"><instance_effect url="#matWall-fx"/></material><material id="matSlab" name="매스_슬래브"><instance_effect url="#matSlab-fx"/></material>${hasEst ? '<material id="matEst" name="추정_매스"><instance_effect url="#matEst-fx"/></material>' : ''}</library_materials>
<library_geometries>
${geo}</library_geometries>
<library_nodes>
${lib}</library_nodes>
<library_visual_scenes><visual_scene id="scene" name="${esc(title)}">
${nodes}</visual_scene></library_visual_scenes>
<scene><instance_visual_scene url="#scene"/></scene>
</COLLADA>`;
}

// IFC4(STEP 글자 파일): Pascal·레빗·아키캐드 등에서 여는 BIM 형식. 층 = IfcBuildingStorey, 벽 = IfcWall, 기둥 = IfcColumn,
// 바닥 = IfcSlab(FLOOR), 지붕 = IfcSlab(ROOF), 지하 천장 = IfcSlab(BASESLAB 아님 → FLOOR). 모두 다각형을 세운 형상(IfcExtrudedAreaSolid), 단위 mm
// 추정 매스(평면 est·roofs[].est): 이름 뒤 '(추정)' + 속성 묶음 'JEONIN_근거'의 '추정'=참 + '추정 매스' 표현 레이어
// IFC4 글자 파일. blds: 동마다 { name, floors, plans, origin, roofs, fd, pos }
//   fd[i]: i번째 층의 { slabs(3D와 같은 바닥 외곽), glass(유리 구간), wall(근거 없어 벽으로 추정한 구간), est(구간 전부 추정) } — 평면 좌표(shift 전)
//   pos: 배치도 위치 { x, y, rot } (mm·라디안, 전체 원점 기준). 단일 동은 생략
export function buildIfc(blds, slabT, title) {
  const L = []; let n = 0;
  const add = t => { L.push(`#${++n}=${t};`); return `#${n}`; };
  // STEP 문자열: ASCII 밖 글자는 \X2\hhhh\X0\ 로
  const str = t => "'" + String(t).replace(/\\/g, '\\\\').replace(/'/g, "''").replace(/[^\x20-\x7e]+/g, m => '\\X2\\' + [...m].map(c => { const u = c.codePointAt(0); return u > 0xffff ? [0xd800 + ((u - 0x10000) >> 10), 0xdc00 + ((u - 0x10000) & 0x3ff)].map(v => v.toString(16).toUpperCase().padStart(4, '0')).join('') : u.toString(16).toUpperCase().padStart(4, '0'); }).join('') + '\\X0\\') + "'";
  const num = v => { const r = Math.round(v * 10) / 10; const t = String(r); return /[.e]/i.test(t) ? t : t + '.'; };
  const fx = v => { const t = String(+v.toFixed(6)); return /[.e]/i.test(t) ? t : t + '.'; };
  // 22자 GlobalId(IFC base64). 제목에서 씨앗을 만들어 같은 입력이면 같은 id
  const A64 = '0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz_$';
  let seed = 2166136261; for (const c of String(title)) seed = Math.imul(seed ^ c.codePointAt(0), 16777619) >>> 0;
  const rnd = () => { seed = (seed + 0x6D2B79F5) >>> 0; let t = seed; t = Math.imul(t ^ (t >>> 15), t | 1); t ^= t + Math.imul(t ^ (t >>> 7), t | 61); return ((t ^ (t >>> 14)) >>> 0); };
  const gid = () => { let g = A64[rnd() % 4]; for (let i = 1; i < 22; i++) g += A64[rnd() % 64]; return str(g); };

  const O = add('IFCCARTESIANPOINT((0.,0.,0.))'), DZ = add('IFCDIRECTION((0.,0.,1.))'), DX = add('IFCDIRECTION((1.,0.,0.))');
  const AX0 = add(`IFCAXIS2PLACEMENT3D(${O},${DZ},${DX})`);
  const CTX = add(`IFCGEOMETRICREPRESENTATIONCONTEXT($,'Model',3,1.E-05,${AX0},$)`);
  const BODY = add(`IFCGEOMETRICREPRESENTATIONSUBCONTEXT('Body','Model',*,*,*,*,${CTX},$,.MODEL_VIEW.,$)`);
  const U1 = add('IFCSIUNIT(*,.LENGTHUNIT.,.MILLI.,.METRE.)'), U2 = add('IFCSIUNIT(*,.AREAUNIT.,$,.SQUARE_METRE.)'), U3 = add('IFCSIUNIT(*,.VOLUMEUNIT.,$,.CUBIC_METRE.)'), U4 = add('IFCSIUNIT(*,.PLANEANGLEUNIT.,$,.RADIAN.)');
  const UA = add(`IFCUNITASSIGNMENT((${U1},${U2},${U3},${U4}))`);
  const PROJ = add(`IFCPROJECT(${gid()},$,${str(title)},${str('도면→3D 매스')},$,$,$,(${CTX}),${UA})`);
  const PS = add(`IFCLOCALPLACEMENT($,${AX0})`), SITE = add(`IFCSITE(${gid()},$,${str('대지')},$,$,${PS},$,$,.ELEMENT.,$,$,$,$,$)`);
  add(`IFCRELAGGREGATES(${gid()},$,$,$,${PROJ},(${SITE}))`);
  // 색: 유리(반투명 하늘색), 추정(반투명 주황) — 사이트 3D와 같은 뜻
  const style = (nm, r, g, b, tr) => add(`IFCSURFACESTYLE(${str(nm)},.BOTH.,(${add(`IFCSURFACESTYLERENDERING(${add(`IFCCOLOURRGB($,${fx(r)},${fx(g)},${fx(b)})`)},${fx(tr)},$,$,$,$,$,$,.NOTDEFINED.)`)}))`);
  let stG = null, stE = null;
  const sty = (item, k) => { if (k === 'g') { stG = stG || style('유리', .62, .8, .92, .6); add(`IFCSTYLEDITEM(${item},(${stG}),$)`); } else if (k === 'e') { stE = stE || style('추정 매스', .95, .71, .43, .5); add(`IFCSTYLEDITEM(${item},(${stE}),$)`); } };

  // 단면은 반시계 방향으로(시계 방향이면 압출 면이 뒤집혀 Pascal 등에서 검게 보임)
  const prof = P => { if (area(P) < 0) P = P.slice().reverse(); const pts = P.map(q => add(`IFCCARTESIANPOINT((${num(q[0])},${num(q[1])}))`)); return add(`IFCARBITRARYCLOSEDPROFILEDEF(.AREA.,$,${add(`IFCPOLYLINE((${pts.join(',')},${pts[0]}))`)})`); };
  const axAt = {}; const ax = z => axAt[z] || (axAt[z] = add(`IFCAXIS2PLACEMENT3D(${add(`IFCCARTESIANPOINT((0.,0.,${num(z)}))`)},${DZ},${DX})`));
  const area = P => { let a = 0; for (let i = 0; i < P.length; i++) { const p = P[i], q = P[(i + 1) % P.length]; a += p[0] * q[1] - q[0] * p[1]; } return a / 2; };
  const estReps = [], estEls = [], facEls = [];
  // P: 다각형(동 원점 기준 mm), z0: 형상 바닥(층 기준 높이), h: 두께, k: 색('g' 유리, 'e' 추정)
  const solid = (P, z0, h, k, est) => {
    if (!P || P.length < 3 || Math.abs(area(P)) < 100 || h <= 0) return null;
    const so = add(`IFCEXTRUDEDAREASOLID(${prof(P)},${ax(z0)},${DZ},${num(h)})`); sty(so, est ? 'e' : k);
    const rep = add(`IFCSHAPEREPRESENTATION(${BODY},'Body','SweptSolid',(${so}))`);
    if (est) estReps.push(rep);
    return add(`IFCPRODUCTDEFINITIONSHAPE($,$,(${rep}))`);
  };
  // 외피 구간(선분) → 두께 t인 얇은 사각형(선 가운데)
  const band = (r, t) => { const [ax0, ay0, bx0, by0] = r, Ln = Math.hypot(bx0 - ax0, by0 - ay0); if (Ln < 1) return null; const nx = -(by0 - ay0) / Ln * t / 2, ny = (bx0 - ax0) / Ln * t / 2; return [[ax0 - nx, ay0 - ny], [bx0 - nx, by0 - ny], [bx0 + nx, by0 + ny], [ax0 + nx, ay0 + ny]]; };

  const bldEls = [];
  for (const B of blds) {
    const { floors, plans } = B, ox = B.origin[0], oy = B.origin[1], pos = B.pos || { x: 0, y: 0, rot: 0 };
    const isEst = id => !!(plans.get(id) || {}).est;
    const BP = add(`IFCAXIS2PLACEMENT3D(${add(`IFCCARTESIANPOINT((${num(pos.x)},${num(pos.y)},0.))`)},${DZ},${pos.rot ? add(`IFCDIRECTION((${fx(Math.cos(pos.rot))},${fx(Math.sin(pos.rot))},0.))`) : DX})`);
    const PB = add(`IFCLOCALPLACEMENT(${PS},${BP})`), BLD = add(`IFCBUILDING(${gid()},$,${str(B.name || title)},$,$,${PB},$,$,.ELEMENT.,$,$,$)`);
    bldEls.push(BLD);
    const storeys = [], byName = new Map();
    floors.forEach((f, fi) => {
      const est = isEst(f.planId), nm = f.name + (est ? '(추정)' : ''), fd = (B.fd && B.fd[fi]) || {};
      const pl = add(`IFCLOCALPLACEMENT(${PB},${ax(f.z)})`);
      const st = add(`IFCBUILDINGSTOREY(${gid()},$,${str(nm)},$,$,${pl},$,$,.ELEMENT.,${num(f.z)})`);
      storeys.push(st); const rec = { st, pl, els: [] }; byName.set(f.name, rec);
      // 층고(표준 Qto GrossHeight): Pascal 등은 맨 위층 층고를 이것으로 정함(없으면 2.5m로 보고 지붕이 층 밖으로 나감)
      add(`IFCRELDEFINESBYPROPERTIES(${gid()},$,$,$,(${st}),${add(`IFCELEMENTQUANTITY(${gid()},$,'Qto_BuildingStoreyBaseQuantities',$,$,(${add(`IFCQUANTITYLENGTH('GrossHeight',$,$,${num(f.h)},$)`)}))`)})`);
      const p = plans.get(f.planId); if (!p) return;
      const dx = p.shift.dx - ox, dy = p.shift.dy - oy, mv = P => P.map(q => [q[0] + dx, q[1] + dy]);
      const el = (kind, P, z0, h, i, k) => { const sh = solid(mv(P), z0, h, k, est); if (!sh) return;
        const name = str(`${kind} ${nm} ${i + 1}`);
        const e = add(kind === '구조벽' ? `IFCWALL(${gid()},$,${name},$,$,${pl},${sh},$,.SOLIDWALL.)` : kind === '내벽' ? `IFCWALL(${gid()},$,${name},$,$,${pl},${sh},$,.PARTITIONING.)` : kind === '외벽(추정)' ? `IFCWALL(${gid()},$,${name},$,$,${pl},${sh},$,.NOTDEFINED.)` : kind === '유리' ? `IFCCURTAINWALL(${gid()},$,${name},$,$,${pl},${sh},$,.NOTDEFINED.)` : kind === '기둥' ? `IFCCOLUMN(${gid()},$,${name},$,$,${pl},${sh},$,.COLUMN.)` : `IFCSLAB(${gid()},$,${name},$,$,${pl},${sh},$,.FLOOR.)`);
        rec.els.push(e); if (est) estEls.push(e); else if (kind === '외벽(추정)' || (kind === '유리' && fd.estGlass)) facEls.push(e); };
      const q4 = r => [[r[0], r[1]], [r[2], r[3]], [r[4], r[5]], [r[6], r[7]]];
      p.walls.rects.forEach((r, i) => el('구조벽', q4(r), slabT, f.h - slabT, i));
      ((p.wallsX && p.wallsX.rects) || []).forEach((r, i) => el('내벽', q4(r), slabT, f.h - slabT, i));
      ((p.wallsX && p.wallsX.cols) || []).forEach((c, i) => el('기둥', c, slabT, f.h - slabT, p.walls.cols.length + i));
      p.walls.cols.forEach((c, i) => el('기둥', c, slabT, f.h - slabT, i));
      (fd.slabs || p.slabs).forEach((P, i) => el('바닥', P, 0, slabT, i));
      // 외피: 창호 근거 유리 / 근거 없어 많은 쪽 재료로 추정한 구간(유리면 fd.estGlass, 벽이면 wall)
      (fd.glass || []).forEach((r, i) => { const P = band(r, 80); if (P) el('유리', P, slabT, f.h - slabT, i, 'g'); });
      (fd.wall || []).forEach((r, i) => { const P = band(r, 200); if (P) el('외벽(추정)', P, slabT, f.h - slabT, i); });
    });
    // 지붕·지하 천장 판: 좌표는 이미 동 원점 기준, z는 절대 높이 → 그 층 배치 기준으로 바꿈
    for (const rf of B.roofs || []) {
      const rec = byName.get(rf.name) || byName.values().next().value; if (!rec) continue;
      const f = floors.find(x => x.name === rf.name), z0 = rf.z - (f ? f.z : 0);
      rf.parts.forEach((P, i) => { const sh = solid(P, z0, rf.t, null, rf.est); if (!sh) return;
        const e = add(`IFCSLAB(${gid()},$,${str(`${rf.kind || '지붕'} ${rf.name}${rf.est ? '(추정)' : ''} ${i + 1}`)},$,$,${rec.pl},${sh},$,${(rf.kind || '지붕') === '지붕' ? '.ROOF.' : '.FLOOR.'})`);
        rec.els.push(e); if (rf.est) estEls.push(e); });
    }
    if (storeys.length) add(`IFCRELAGGREGATES(${gid()},$,$,$,${BLD},(${storeys.join(',')}))`);
    for (const rec of byName.values()) if (rec.els.length) add(`IFCRELCONTAINEDINSPATIALSTRUCTURE(${gid()},$,$,$,(${rec.els.join(',')}),${rec.st})`);
  }
  if (bldEls.length) add(`IFCRELAGGREGATES(${gid()},$,$,$,${SITE},(${bldEls.join(',')}))`);
  if (estEls.length) {
    const pv = add(`IFCPROPERTYSINGLEVALUE(${str('추정')},${str('도면에 평면이 없어 설계개요 면적 등으로 추정한 매스')},IFCBOOLEAN(.T.),$)`);
    const pset = add(`IFCPROPERTYSET(${gid()},$,${str('JEONIN_근거')},$,(${pv}))`);
    add(`IFCRELDEFINESBYPROPERTIES(${gid()},$,$,$,(${estEls.join(',')}),${pset})`);
    add(`IFCPRESENTATIONLAYERASSIGNMENT(${str('추정 매스')},$,(${estReps.join(',')}),$)`);
  }
  if (facEls.length) {
    const pv = add(`IFCPROPERTYSINGLEVALUE(${str('외피 추정')},${str('벽도 창호 선도 없는 외곽 구간: 같은 평면에서 많은 쪽 재료로 추정')},IFCBOOLEAN(.T.),$)`);
    const pset = add(`IFCPROPERTYSET(${gid()},$,${str('JEONIN_근거')},$,(${pv}))`);
    add(`IFCRELDEFINESBYPROPERTIES(${gid()},$,$,$,(${facEls.join(',')}),${pset})`);
  }
  const ts = new Date().toISOString().slice(0, 19);
  return `ISO-10303-21;\nHEADER;\nFILE_DESCRIPTION(('ViewDefinition [ReferenceView]'),'2;1');\nFILE_NAME(${str(title + '.ifc')},'${ts}',(''),(''),'jeonin-3d-view','jeonin-3d-view','');\nFILE_SCHEMA(('IFC4'));\nENDSEC;\nDATA;\n${L.join('\n')}\nENDSEC;\nEND-ISO-10303-21;\n`;
}

// 압축 없는 zip(STORE)
const CRC = (() => { const t = new Uint32Array(256); for (let n = 0; n < 256; n++) { let c = n; for (let k = 0; k < 8; k++) c = c & 1 ? 0xEDB88320 ^ (c >>> 1) : c >>> 1; t[n] = c >>> 0; } return t; })();
function crc32(u8) { let c = 0xFFFFFFFF; for (let i = 0; i < u8.length; i++) c = CRC[(c ^ u8[i]) & 0xFF] ^ (c >>> 8); return (c ^ 0xFFFFFFFF) >>> 0; }
export function makeZip(files) { // [{name, data: Uint8Array}]
  const enc = new TextEncoder(); const parts = []; const central = []; let off = 0;
  for (const f of files) {
    const nm = enc.encode(f.name), d = f.data, c = crc32(d);
    const h = new DataView(new ArrayBuffer(30));
    h.setUint32(0, 0x04034b50, true); h.setUint16(4, 20, true); h.setUint16(6, 0x0800, true); h.setUint16(8, 0, true);
    h.setUint16(10, 0, true); h.setUint16(12, 0x21, true); h.setUint32(14, c, true); h.setUint32(18, d.length, true); h.setUint32(22, d.length, true);
    h.setUint16(26, nm.length, true); h.setUint16(28, 0, true);
    parts.push(new Uint8Array(h.buffer), nm, d);
    const ch = new DataView(new ArrayBuffer(46));
    ch.setUint32(0, 0x02014b50, true); ch.setUint16(4, 20, true); ch.setUint16(6, 20, true); ch.setUint16(8, 0x0800, true); ch.setUint16(10, 0, true);
    ch.setUint16(12, 0, true); ch.setUint16(14, 0x21, true); ch.setUint32(16, c, true); ch.setUint32(20, d.length, true); ch.setUint32(24, d.length, true);
    ch.setUint16(28, nm.length, true); ch.setUint32(42, off, true);
    central.push(new Uint8Array(ch.buffer), nm);
    off += 30 + nm.length + d.length;
  }
  const csize = central.reduce((s, a) => s + a.length, 0);
  const end = new DataView(new ArrayBuffer(22));
  end.setUint32(0, 0x06054b50, true); end.setUint16(8, files.length, true); end.setUint16(10, files.length, true); end.setUint32(12, csize, true); end.setUint32(16, off, true);
  const all = [...parts, ...central, new Uint8Array(end.buffer)];
  const out = new Uint8Array(all.reduce((s, a) => s + a.length, 0)); let p = 0; for (const a of all) { out.set(a, p); p += a.length; }
  return out;
}


// ───────── 10. 그리드 기호(X1·Y1) → 실제 그리드 이름·위치 ─────────
export function gridNamed(flat, box, gridIds, pad = 30000) {
  const bx = { x0: box.x0 - pad, y0: box.y0 - pad, x1: box.x1 + pad, y1: box.y1 + pad };
  const lines = gridLines(flat, bx, gridIds);
  // "X"와 "1"이 따로 적힌 기호(작은 글자 두 개)를 하나로 합침
  const T0 = flat.texts.filter(t => t.x >= bx.x0 && t.x <= bx.x1 && t.y >= bx.y0 && t.y <= bx.y1);
  const nums = T0.filter(t => /^\s*\d{1,2}'?\s*$/.test(t.t)), joined = [];
  for (const t of T0) if (/^\s*[XY]\s*$/.test(t.t)) { let best = null, bd = 1500; for (const n of nums) { const dx = n.x - t.x, dy = Math.abs(n.y - t.y); if (dx > -200 && dx < 1500 && dy < 600 && dx + dy < bd) { bd = dx + dy; best = n; } } if (best) joined.push({ t: t.t.trim() + best.t.trim(), x: (t.x + best.x) / 2, y: (t.y + best.y) / 2 }); }
  const TX = T0.concat(joined);
  const pick = (ax) => {
    const m = new Map();
    for (const t of TX) {
      const g = /^([XY])\s*(\d{1,2}'?)$/.exec(t.t); if (!g || g[1] !== ax) continue;
      if (t.x < bx.x0 || t.x > bx.x1 || t.y < bx.y0 || t.y > bx.y1) continue;
      const v = ax === 'X' ? t.x : t.y, cand = ax === 'X' ? lines.xs : lines.ys;
      let best = null, bd = 1500; for (const c of cand) { const d = Math.abs(c - v); if (d < bd) { bd = d; best = c; } }
      const dx = Math.max(box.x0 - t.x, 0, t.x - box.x1), dy = Math.max(box.y0 - t.y, 0, t.y - box.y1);
      const name = g[1] + g[2]; (m.get(name) || m.set(name, []).get(name)).push([best ?? v, Math.hypot(dx, dy)]);
    }
    const out = [...m].map(([n, a]) => { a.sort((p, q) => p[1] - q[1]); return [n, a[0][0]]; });
    out.sort((a, b) => a[1] - b[1]);
    // 같은 위치에 이름이 둘이면 하나만
    return out.filter((o, i) => i === 0 || o[1] - out[i - 1][1] > 300);
  };
  const r = { x: pick('X'), y: pick('Y') };
  // 부분 평면(한쪽에 붙은 작은 실)은 기호가 멀리 있음: 넓혀서 한 번 더(이름별로 가장 가까운 것만 씀)
  if ((r.x.length < 2 || r.y.length < 2) && pad < 150000) { const w = gridNamed(flat, box, gridIds, 150000); if (w.x.length >= 2 && w.y.length >= 2) return w; }
  return r;
}

// ───────── 11. 실 판별(닫힌 공간 → 이름·용도) ─────────
const ROOMWORD = /(실|홀|복도|로비|계단|E\/?V|ELEV|승강|PS|EPS|TPS|AD|PD|화장실|창고|기계|전기|펌프|저수조|정화조|휀룸|팬룸|경비|주차|관리|라운지|PIT|피트|세대|침실|거실|발코니|현관|상가|근생|휴게|편익|수유|쓰레기|분리수거|DA|MDF|방재|방풍)/;
const NOISE = /^\d+A$|^[\d.,xX× ]+$|BPW|^ST$|FSD|SD-|WD-|AWD|▲|통기|배수|오수|주방\(|세탁기|관리반|리터|책장|ELECTRIC|VEHICLE|인승|겸용|올라|내려|^\(|^\+|^-/;
export function detectRooms(flat, box, slabs, ids, opt = {}) {
  const span = Math.max(box.x1 - box.x0, box.y1 - box.y0);
  const cell = opt.cell || Math.max(100, Math.round(span / 900 / 10) * 10 || 100);
  const pad = 600, X0 = box.x0 - pad, Y0 = box.y0 - pad;
  const W = Math.ceil((box.x1 - box.x0 + 2 * pad) / cell), H = Math.ceil((box.y1 - box.y0 + 2 * pad) / cell), N = W * H;
  const G = (x, y) => [(x - X0) / cell, (y - Y0) / cell];
  const inS = new Uint8Array(N); for (const pl of slabs) fillPoly(inS, W, H, pl.map(q => G(q[0], q[1])));
  const bar = new Uint8Array(N), coreC = new Uint16Array(N);
  const use = new Uint8Array(flat.layerNames.length); for (const i of (ids.barrier || [])) use[i] = 1;
  const isCore = new Uint8Array(flat.layerNames.length); for (const i of (ids.core || [])) isCore[i] = 1;
  const S = flat.seg, n = flat.segL.length;
  for (let k = 0; k < n; k++) {
    const L = flat.segL[k]; if (!use[L] && !isCore[L]) continue;
    const a = S[4*k], b = S[4*k+1], c = S[4*k+2], d = S[4*k+3];
    const mx = (a + c) / 2, my = (b + d) / 2; if (mx < X0 || my < Y0 || mx > X0 + W*cell || my > Y0 + H*cell) continue;
    if (isCore[L]) { const gx = ((mx - X0) / cell) | 0, gy = ((my - Y0) / cell) | 0; if (gx >= 0 && gy >= 0 && gx < W && gy < H) coreC[gy*W + gx]++; }
    if (!use[L]) continue;
    const steps = Math.max(1, Math.ceil(Math.hypot(c - a, d - b) / (cell / 2)));
    for (let s2 = 0; s2 <= steps; s2++) { const gx = ((a + (c - a) * s2 / steps - X0) / cell) | 0, gy = ((b + (d - b) * s2 / steps - Y0) / cell) | 0; if (gx >= 0 && gy >= 0 && gx < W && gy < H) bar[gy*W + gx] = 1; }
  }
  const barD = dilate(bar, W, H, 1);
  const free = new Uint8Array(N); for (let i = 0; i < N; i++) free[i] = inS[i] && !barD[i] ? 1 : 0;
  // 벽까지 거리(라벨 위치용)
  const dist = new Float32Array(N); for (let i = 0; i < N; i++) dist[i] = free[i] ? 1e9 : 0;
  for (let y = 0; y < H; y++) for (let x = 0; x < W; x++) { const i = y*W + x; if (!dist[i]) continue; let v = dist[i]; if (x > 0) v = Math.min(v, dist[i-1] + 1); if (y > 0) v = Math.min(v, dist[i-W] + 1); dist[i] = v; }
  for (let y = H-1; y >= 0; y--) for (let x = W-1; x >= 0; x--) { const i = y*W + x; if (!dist[i]) continue; let v = dist[i]; if (x < W-1) v = Math.min(v, dist[i+1] + 1); if (y < H-1) v = Math.min(v, dist[i+W] + 1); dist[i] = v; }
  // 문 폭(약 1.1m) 이하 틈은 막고 나눈 뒤, 원래 빈 공간으로 다시 넓힘
  const R = Math.max(3, Math.round((opt.door ?? 560) / cell));
  const lab = new Int32Array(N).fill(-1); let nl = 0; const st = [];
  for (let i = 0; i < N; i++) if (free[i] && dist[i] > R && lab[i] < 0) {
    lab[i] = nl; st.push(i);
    while (st.length) { const j = st.pop(), x = j % W;
      for (const [o, ok] of [[-1, x > 0], [1, x < W-1], [-W, j >= W], [W, j < N - W]]) { if (!ok) continue; const k2 = j + o; if (free[k2] && dist[k2] > R && lab[k2] < 0) { lab[k2] = nl; st.push(k2); } } }
    nl++;
  }
  // 넓히기(동시에 한 칸씩)
  let front = []; for (let i = 0; i < N; i++) if (lab[i] >= 0) front.push(i);
  while (front.length) { const nx = [];
    for (const j of front) { const x = j % W;
      for (const [o, ok] of [[-1, x > 0], [1, x < W-1], [-W, j >= W], [W, j < N - W]]) { if (!ok) continue; const k2 = j + o; if (free[k2] && lab[k2] < 0) { lab[k2] = lab[j]; nx.push(k2); } } }
    front = nx; }
  // 남은 작은 공간(샤프트 등)은 각자 하나로
  for (let i = 0; i < N; i++) if (free[i] && lab[i] < 0) {
    lab[i] = nl; st.push(i);
    while (st.length) { const j = st.pop(), x = j % W;
      for (const [o, ok] of [[-1, x > 0], [1, x < W-1], [-W, j >= W], [W, j < N - W]]) { if (!ok) continue; const k2 = j + o; if (free[k2] && lab[k2] < 0) { lab[k2] = nl; st.push(k2); } } }
    nl++;
  }
  // 나뉜 두 공간 사이가 벽 없이 넓게(문 폭 초과) 뚫려 있으면 같은 공간 → 다시 합침
  { const par = Array.from({ length: nl }, (_, i) => i); const fd = i => { while (par[i] !== i) { par[i] = par[par[i]]; i = par[i]; } return i; };
    const open = new Map(); // "a,b" → 맞닿은 칸 수
    for (let j = 0; j < N; j++) { const la = lab[j]; if (la < 0 || !free[j]) continue; const x = j % W;
      for (const o of [1, W]) { if (o === 1 && x >= W - 1) continue; const k2 = j + o; if (k2 >= N || !free[k2]) continue; const lb = lab[k2]; if (lb < 0 || lb === la) continue;
        const key = la < lb ? la + ',' + lb : lb + ',' + la; open.set(key, (open.get(key) || 0) + 1); } }
    const lim = Math.round((opt.doorMax ?? 1150) / cell);
    // 계단·EV 선이 들어 있는 공간(코어)은 합치지 않음
    const coreSum = new Float64Array(nl); for (let j = 0; j < N; j++) if (lab[j] >= 0) coreSum[lab[j]] += coreC[j];
    const coreSet = new Set(); for (let i = 0; i < nl; i++) if (coreSum[i] >= 6) coreSet.add(i);
    for (const [key, n2] of open) if (n2 > lim) { const [a1, b1] = key.split(',').map(Number); if (coreSet.has(a1) || coreSet.has(b1)) continue; const ra = fd(a1), rb = fd(b1); if (coreSet.has(ra) || coreSet.has(rb)) continue; par[ra] = rb; }
    for (let j = 0; j < N; j++) if (lab[j] >= 0) lab[j] = fd(lab[j]); }
  const comps = Array.from({ length: nl }, (_, id) => ({ id, n: 0, per: 0, core: 0, best: -1, bd: 0, cells: [] }));
  for (let j = 0; j < N; j++) { const id = lab[j]; if (id < 0) continue; const c = comps[id], x = j % W;
    c.n++; c.core += coreC[j]; c.cells.push(j); if (dist[j] > c.bd) { c.bd = dist[j]; c.best = j; }
    for (const [o, ok] of [[-1, x > 0], [1, x < W-1], [-W, j >= W], [W, j < N - W]]) { if (!ok || lab[j + o] !== id) c.per++; } }
  // 칠하기용 라벨: 바닥 안의 모든 칸(벽 밑·문 주변 포함)을 가장 가까운 실로
  const lab2 = lab.slice();
  { let fr = []; for (let i = 0; i < N; i++) if (lab2[i] >= 0) fr.push(i);
    while (fr.length) { const nx = [];
      for (const j of fr) { const x = j % W;
        for (const [o, ok] of [[-1, x > 0], [1, x < W-1], [-W, j >= W], [W, j < N - W]]) { if (!ok) continue; const k2 = j + o; if (inS[k2] && lab2[k2] < 0) { lab2[k2] = lab2[j]; nx.push(k2); } } }
      fr = nx; } }
  const cells2 = Array.from({ length: nl }, () => []); for (let j = 0; j < N; j++) if (lab2[j] >= 0) cells2[lab2[j]].push(j);
  const A = c => c.n * cell * cell / 1e6;
  const names = new Map();
  for (const t of flat.texts) {
    if (!ROOMWORD.test(t.t) || NOISE.test(t.t)) continue;
    const gx = ((t.x - X0) / cell) | 0, gy = ((t.y - Y0) / cell) | 0; if (gx < 0 || gy < 0 || gx >= W || gy >= H) continue;
    let id = lab[gy*W + gx];
    if (id < 0) { for (let r = 1; r <= 4 && id < 0; r++) for (const [dx, dy] of [[r,0],[-r,0],[0,r],[0,-r]]) { const q = (gy+dy)*W + gx+dx; if (q >= 0 && q < N && lab[q] >= 0) { id = lab[q]; break; } } }
    if (id >= 0 && !names.has(id)) names.set(id, t.t);
  }
  const rooms = [];
  for (const c of comps) {
    if (!c.n) continue; const a = A(c); if (a < 0.8) continue;
    const per = c.per * cell / 1000, w = 2 * a / Math.max(per, 1e-6);
    const nm = names.get(c.id) || '';
    let g = null, name = nm;
    if (/계단|E\/?V|ELEV|승강/.test(nm) || (c.core >= 10 && a < 90)) { g = 'C'; name = nm || '계단·EV'; }
    else if (/^(PS|EPS|TPS|AD|PD|DA)$|샤프트|DUCT/i.test(nm) || a < 2.5) { g = 'F'; name = nm || (a >= 1.2 ? 'PS' : ''); }
    else if (/기계|전기|펌프|저수|정화|휀|팬|발전|설비|MDF|방재|PIT|피트/.test(nm)) { g = 'F'; }
    else if (/주차/.test(nm) || a > 400) { g = 'P'; name = /주차대수|^주차$/.test(nm) || !nm ? '주차장' : nm; }
    else if (/복도|로비|홀|방풍/.test(nm)) { g = 'H'; }
    rooms.push({ c, a, g, name, w });
  }
  // 반복되는 같은 크기 공간 = 세대(먼저), 그다음 길고 좁은 공간 = 복도
  const cand = rooms.filter(r => !r.g);
  for (const r of cand) {
    const same = cand.filter(o => Math.abs(o.a - r.a) <= Math.max(0.6, r.a * 0.06)).length;
    if (same >= 4 && r.a >= 2.5 && r.a <= 110) { r.g = 'R'; r.name = r.name || (r.a >= 10 ? '세대' : ''); r.dense = r.a < 10 || !names.get(r.c.id); }
  }
  for (const r of rooms.filter(o => !o.g)) {
    const hp = r.c.per * cell / 1000 / 2, disc = Math.max(0, hp * hp - 4 * r.a), Lg = (hp + Math.sqrt(disc)) / 2, Wd = Math.max(1e-3, hp - Lg);
    if (Wd < 2.4 && Lg / Wd >= 4 && r.a >= 5) { r.g = 'H'; r.name = r.name || '복도'; }
    else r.g = 'G';
  }
  // 작은 칸(3㎡ 미만, 코어 제외)은 맞닿은 가장 큰 실로 합침 → 세대가 한 덩어리
  const byId = new Map(rooms.map(r => [r.c.id, r]));
  // 0.8㎡ 미만이라 실 목록에서 빠진 칸도 합치기 대상에 넣음
  const tiny = []; for (let id = 0; id < nl; id++) if (cells2[id].length && !byId.has(id)) tiny.push({ c: { id }, a: cells2[id].length * cell * cell / 1e6, g: 'T' });
  const small = rooms.filter(r => r.a < (opt.mergeA ?? 3) && r.g !== 'C').concat(tiny).sort((p, q) => p.a - q.a);
  const gone = new Set();
  for (const r of small) {
    const cnt = new Map();
    for (const j of cells2[r.c.id]) { const x = j % W;
      for (const [o, ok] of [[-1, x > 0], [1, x < W-1], [-W, j >= W], [W, j < N - W]]) { if (!ok) continue; const l = lab2[j + o]; if (l >= 0 && l !== r.c.id && byId.has(l) && !gone.has(l)) cnt.set(l, (cnt.get(l) || 0) + 1); } }
    let best = -1, bc = 0; for (const [l, c] of cnt) { const o = byId.get(l); if (o && o.a > r.a && c > bc) { bc = c; best = l; } }
    if (best < 0) continue;
    for (const j of cells2[r.c.id]) lab2[j] = best;
    cells2[best].push(...cells2[r.c.id]); cells2[r.c.id] = []; gone.add(r.c.id);
  }
  const th0 = opt.walls ? dominantAngle(opt.walls) : 0;
  const keep = rooms.filter(r => !gone.has(r.c.id));
  // 사각형(행 단위 런을 세로로 합침, mm) + 반듯한 외곽 다각형
  return keep.map((r, i) => {
    const cl2 = cells2[r.c.id].length ? cells2[r.c.id] : r.c.cells;
    const set = new Uint8Array(N); for (const j of cl2) set[j] = 1;
    let ymin = H, ymax = 0; for (const j of cl2) { const y = (j / W) | 0; if (y < ymin) ymin = y; if (y > ymax) ymax = y; }
    const rects = []; let open = new Map();
    for (let y = ymin; y <= ymax + 1; y++) {
      const runs = [];
      if (y <= ymax) { let x = 0; while (x < W) { if (set[y*W + x]) { const s0 = x; while (x < W && set[y*W + x]) x++; runs.push(s0 + ',' + x); } else x++; } }
      const next = new Map(); for (const k of runs) next.set(k, open.has(k) ? open.get(k) : y);
      for (const [k, y0] of open) if (!next.has(k)) { const [a0, b0] = k.split(',').map(Number); rects.push([X0 + a0*cell, Y0 + y0*cell, X0 + b0*cell, Y0 + y*cell]); }
      open = next;
    }
    const bx = r.c.best % W, by = (r.c.best / W) | 0;
    // 외곽 다각형: 칸 묶음의 바깥 테두리 → 단순화 → 주 방향 직각 맞춤
    let poly = null;
    { let x0 = W, x1 = 0; for (const j of cl2) { const x = j % W; if (x < x0) x0 = x; if (x > x1) x1 = x; }
      const w2 = x1 - x0 + 3, h2 = ymax - ymin + 3, mk = new Uint8Array(w2 * h2);
      for (const j of cl2) mk[((j / W | 0) - ymin + 1) * w2 + (j % W) - x0 + 1] = 1;
      let bestL = null, ba = 0; for (const lp of traceLoops(mk, w2, h2)) { const a2 = area(lp); if (a2 > ba) { ba = a2; bestL = lp; } }
      if (bestL) { const sp = dp(bestL, 2.5); if (sp.length >= 3) { const mm = sp.map(q => [X0 + (q[0] + x0 - 1) * cell, Y0 + (q[1] + ymin - 1) * cell]); poly = regularize(mm, th0, 520).map(q => [Math.round(q[0]), Math.round(q[1])]); } } }
    return { name: r.name, g: r.g, area: +(cl2.length * cell * cell / 1e6).toFixed(1), dense: !!r.dense, lx: X0 + (bx + .5) * cell, ly: Y0 + (by + .5) * cell, rects, poly };
  });
}

// ── 면적 산출근거표(면적표) DWG → 층별 정답 구획 ──
// 컬러링 해치 레이어(단위세대·공용·기계전기실·부대시설·주차장)와 실 이름 문자를 읽어
// 층 제목("▲ 지상 2~12층 면적 산출근거표")별로 묶는다.
export function areaCode(layer, name) {
  const n = name || '';
  if (/주차/.test(n) && !/자전거/.test(n)) return 'P';
  if (/계단|ELEV|E\/V|승강/.test(n)) return 'C';
  if (/단위세대|전용/.test(layer)) return 'R';
  if (/주차/.test(layer)) return 'P';
  if (/기계|전기/.test(layer)) return 'F';
  if (/부대/.test(layer)) return 'G';
  if (/공용/.test(layer)) return 'H';
  return null;
}
function floorRange(t) {
  let m = /지하\s*(\d+)\s*(?:~|∼|-)\s*(\d+)\s*층/.exec(t); if (m) return [-Math.max(+m[1], +m[2]), -Math.min(+m[1], +m[2])];
  m = /지하\s*(\d+)\s*층/.exec(t); if (m) return [-m[1], -m[1]];
  m = /(?:지상\s*)?(\d+)\s*(?:~|∼|-)\s*(\d+)\s*층/.exec(t); if (m) return [+m[1], +m[2]];
  m = /(?:지상\s*)?(\d+)\s*층/.exec(t); if (m) return [+m[1], +m[1]];
  if (/옥탑|지붕/.test(t)) return [99, 99];
  return null;
}
function ringArea(p) { let s = 0; for (let i = 0, n = p.length; i < n; i++) { const a = p[i], b = p[(i + 1) % n]; s += a[0] * b[1] - b[0] * a[1]; } return s / 2; }
function inRing(p, x, y) { let c = false; for (let i = 0, j = p.length - 1; i < p.length; j = i++) { const a = p[i], b = p[j]; if ((a[1] > y) !== (b[1] > y) && x < (b[0] - a[0]) * (y - a[1]) / (b[1] - a[1]) + a[0]) c = !c; } return c; }
function inLoops(loops, x, y) { let c = false; for (const l of loops) if (inRing(l, x, y)) c = !c; return c; }

export function extractAreaPlan(ix) {
  const hatches = [], texts = [];
  const ap = (m, x, y) => [m[0] * x + m[2] * y + m[4], m[1] * x + m[3] * y + m[5]];
  let guard = 0;
  const loopOf = (m, bp) => {
    let pts = [];
    if (bp.vertices && bp.vertices.length > 2) pts = lwPts(bp.vertices, true);
    else if (bp.edges) for (const ed of bp.edges) {
      if (ed.type === 2 && ed.center) { const a0 = ed.startAngle || 0, a1 = ed.endAngle || 0; const arc = ed.isCCW === false ? arcPts(ed.center.x, ed.center.y, ed.radius, -a1, -a0).reverse() : arcPts(ed.center.x, ed.center.y, ed.radius, a0, a1); for (const q of arc.slice(0, -1)) pts.push(q); }
      else if (ed.start) pts.push([ed.start.x, ed.start.y]);
      else if (ed.controlPoints) for (const q of ed.controlPoints) pts.push([q.x, q.y]);
    }
    const out = [];
    for (const q of pts) { const r = ap(m, q[0], q[1]); const l = out[out.length - 1]; if (!l || Math.hypot(r[0] - l[0], r[1] - l[1]) > 1) out.push(r); }
    if (out.length > 2 && Math.hypot(out[0][0] - out.at(-1)[0], out[0][1] - out.at(-1)[1]) < 1) out.pop();
    return out.length > 2 ? out : null;
  };
  const walk = (ents, m, parentLayer, depth, X) => {
    if (depth > 12) return;
    for (const e of ents) {
      if (++guard > 3e6) return;
      if (e.isVisible === false) continue;
      const raw = e.layer || '0';
      const lay = normLayer((raw === '0' && parentLayer) ? parentLayer : raw);
      if (e.type === 'INSERT') {
        if (/^xr-form|폼|표 열/.test(e.name)) continue;
        let b = X.blocks.get(e.name), X2 = X; if (!b) continue;
        if (b.flags & 4) { const xr = X.xrefs && X.xrefs.get(e.name); if (!xr) continue; const xm = xr.blocks.get('*Model_Space'); X2 = xr; b = { entities: (xm && xm.entities) || xr.db.entities || [], basePoint: b.basePoint }; }
        if (!b.entities) continue;
        const bp = b.basePoint || { x: 0, y: 0 }, ip = e.insertionPoint;
        let local = mul(tr(ip.x, ip.y), mul(rot(e.rotation || 0), mul(sc(e.xScale || 1, e.yScale || 1), tr(-bp.x, -bp.y))));
        if (e.extrusionDirection && e.extrusionDirection.z < -0.5) local = mul(MIRX, local);
        walk(b.entities, mul(m, local), lay, depth + 1, X2);
      } else if (e.type === 'HATCH') {
        const loops = (e.boundaryPaths || []).map(bp => loopOf(m, bp)).filter(Boolean);
        if (loops.length) hatches.push({ L: lay, loops });
      } else if (e.type === 'TEXT' || e.type === 'MTEXT') {
        const p = e.type === 'TEXT' ? ((e.halign || e.valign) && e.endPoint && (e.endPoint.x || e.endPoint.y) ? e.endPoint : e.startPoint) : e.insertionPoint;
        const t = String(e.text || '').replace(/\\[A-Za-z][^;]*;|\\P|[{}]/g, ' ').replace(/\s+/g, ' ').trim();
        if (p && t && t.length <= 40) { const q = ap(m, p.x, p.y); texts.push({ t, x: q[0], y: q[1], L: lay }); }
      }
    }
  };
  walk(ix.blocks.get('*Model_Space')?.entities || ix.db.entities || [], I, null, 0, ix);
  // 해치 → 조각(바깥 고리 + 그 안의 구멍)
  const pieces = [];
  for (const h of hatches) {
    const code0 = areaCode(h.L, ''); if (!code0) continue;
    const L = h.loops.map(l => ({ l, a: Math.abs(ringArea(l)) })).filter(o => o.a > 2e5);
    for (const o of L) o.d = L.filter(p => p !== o && p.a > o.a && inRing(p.l, o.l[0][0], o.l[0][1])).length;
    for (const o of L) if (o.d % 2 === 0) {
      const holes = L.filter(p => p.d === o.d + 1 && inRing(o.l, p.l[0][0], p.l[0][1]));
      const a = (o.a - holes.reduce((s, p) => s + p.a, 0)) / 1e6; if (a < 0.3) continue;
      let x0 = 1e18, y0 = 1e18, x1 = -1e18, y1 = -1e18; for (const q of o.l) { x0 = Math.min(x0, q[0]); y0 = Math.min(y0, q[1]); x1 = Math.max(x1, q[0]); y1 = Math.max(y1, q[1]); }
      pieces.push({ L: h.L, loops: [o.l, ...holes.map(p => p.l)], a, box: [x0, y0, x1, y1], cx: (x0 + x1) / 2, cy: (y0 + y1) / 2 });
    }
  }
  // 층 제목으로 묶기: 도면은 제목 위쪽에 있다
  const titles = texts.filter(t => /산출\s*근거|면적\s*산출|면적표/.test(t.t)).map(t => ({ ...t, r: floorRange(t.t) }));
  const near = (x, y) => { let best = null, bd = 1e18; for (const t of titles) { if (y < t.y - 2000) continue; const d = (y - t.y) + Math.abs(x - (t.x + 30000)) * 1.5; if (d < bd) { bd = d; best = t; } } return best; };
  const G = new Map();
  for (const t of titles) if (t.r) G.set(t, { title: t.t.replace(/^▲\s*/, ''), lo: t.r[0], hi: t.r[1], pieces: [], texts: [] });
  for (const p of pieces) { const t = near(p.cx, p.cy); if (t && G.has(t)) G.get(t).pieces.push(p); }
  for (const t of texts) { if (titles.some(q => q.t === t.t && q.x === t.x)) continue; if (/[\d,.]+\s*m²|^[\d,.]+$/.test(t.t)) continue; const g = near(t.x, t.y); if (g && G.has(g)) G.get(g).texts.push(t); }
  // 실 이름과 용도 코드
  const groups = [...G.values()].filter(g => g.pieces.length);
  for (const g of groups) for (const p of g.pieces) {
    p.names = g.texts.filter(t => t.x >= p.box[0] && t.x <= p.box[2] && t.y >= p.box[1] && t.y <= p.box[3] && inLoops(p.loops, t.x, t.y)).map(t => ({ t: t.t, x: t.x, y: t.y }));
    p.code = areaCode(p.L, p.names.map(n => n.t).join(' '));
  }
  groups.sort((a, b) => a.lo - b.lo);
  return { groups, nTitles: titles.length };
}

// 면적표 한 층 묶음을 평면도들과 맞대어 가장 잘 겹치는 평면과 이동량을 찾는다
export function alignArea(group, plans) {
  const A = []; for (const p of group.pieces) for (const l of p.loops) for (const q of l) A.push(q[0], q[1]);
  const pa = sample(A, 1500);
  const res = [];
  for (const pl of plans) {
    const B = []; for (const r of pl.walls.rects) B.push(r[0], r[1], r[2], r[3], r[4], r[5], r[6], r[7]);
    const pb = sample(B, 2500);
    const m = new Map(); let bc = 0, bk = null; const q = 100;
    for (let i = 0; i < pa.length; i += 2) for (let j = 0; j < pb.length; j += 2) {
      const k = Math.round((pb[j] - pa[i]) / q) * 100003 + Math.round((pb[j + 1] - pa[i + 1]) / q);
      const c = (m.get(k) || 0) + 1; m.set(k, c); if (c > bc) { bc = c; bk = k; }
    }
    if (bk === null) continue;
    let ky = ((bk % 100003) + 100003) % 100003; if (ky > 50001) ky -= 100003;
    const kx = Math.round((bk - ky) / 100003);
    const dx = kx * q, dy = ky * q;
    const fit = overlapIoU(group.pieces, pl.slabs, dx, dy);
    res.push({ plan: pl.id, dx, dy, votes: bc, fit, score: bc * fit * fit });
  }
  res.sort((a, b) => b.score - a.score);
  return res;
}

// 여러 고리(구멍 포함)를 짝홀 규칙으로 격자에 칠하기. f: 좌표 → 격자
function rasterLoops(m, W, H, loops, f) {
  const P = loops.map(l => l.map(f));
  let y0 = Infinity, y1 = -Infinity; for (const l of P) for (const q of l) { y0 = Math.min(y0, q[1]); y1 = Math.max(y1, q[1]); }
  for (let y = Math.max(0, Math.floor(y0)); y <= Math.min(H - 1, Math.ceil(y1)); y++) {
    const yc = y + 0.5, xs = [];
    for (const p of P) for (let i = 0; i < p.length; i++) { const a = p[i], b = p[(i + 1) % p.length]; if ((a[1] <= yc) !== (b[1] <= yc)) xs.push(a[0] + (yc - a[1]) / (b[1] - a[1]) * (b[0] - a[0])); }
    xs.sort((a, b) => a - b);
    for (let k = 0; k + 1 < xs.length; k += 2) for (let x = Math.max(0, Math.round(xs[k])); x < Math.min(W, Math.round(xs[k + 1])); x++) m[y * W + x] = 1;
  }
}
function overlapIoU(pieces, slabs, dx, dy, cell = 300) {
  let x0 = 1e18, y0 = 1e18, x1 = -1e18, y1 = -1e18;
  for (const s of slabs) for (const q of s) { x0 = Math.min(x0, q[0]); y0 = Math.min(y0, q[1]); x1 = Math.max(x1, q[0]); y1 = Math.max(y1, q[1]); }
  for (const p of pieces) { x0 = Math.min(x0, p.box[0] + dx); y0 = Math.min(y0, p.box[1] + dy); x1 = Math.max(x1, p.box[2] + dx); y1 = Math.max(y1, p.box[3] + dy); }
  const W = Math.ceil((x1 - x0) / cell) + 1, H = Math.ceil((y1 - y0) / cell) + 1; if (W * H > 4e6) return 0;
  const a = new Uint8Array(W * H), b = new Uint8Array(W * H);
  for (const p of pieces) rasterLoops(a, W, H, p.loops, q => [(q[0] + dx - x0) / cell, (q[1] + dy - y0) / cell]);
  for (const s of slabs) rasterLoops(b, W, H, [s], q => [(q[0] - x0) / cell, (q[1] - y0) / cell]);
  let i = 0, u = 0; for (let k = 0; k < a.length; k++) { if (a[k] && b[k]) i++; if (a[k] || b[k]) u++; }
  return u ? i / u : 0;
}

// 면적표 구획들을 합친 층 바닥 외곽(벽 두께만큼 벌어진 틈은 닫음)
export function areaOutline(pieces, walls, cell = 100) {
  let x0 = 1e18, y0 = 1e18, x1 = -1e18, y1 = -1e18;
  for (const p of pieces) for (const q of p.loops[0]) { x0 = Math.min(x0, q[0]); y0 = Math.min(y0, q[1]); x1 = Math.max(x1, q[0]); y1 = Math.max(y1, q[1]); }
  if (!(x1 > x0)) return [];
  const r = 4, pad = (r + 3) * cell; x0 -= pad; y0 -= pad;
  const W = Math.ceil((x1 + pad - x0) / cell), H = Math.ceil((y1 + pad - y0) / cell); if (W * H > 9e6) return [];
  const m = new Uint8Array(W * H);
  for (const p of pieces) rasterLoops(m, W, H, [p.loops[0]], q => [(q[0] - x0) / cell, (q[1] - y0) / cell]);
  const d = dilate(m, W, H, r), inv = new Uint8Array(W * H); for (let i = 0; i < W * H; i++) inv[i] = d[i] ? 0 : 1;
  const e = dilate(inv, W, H, r), c = new Uint8Array(W * H); for (let i = 0; i < W * H; i++) c[i] = e[i] ? 0 : 1;
  const th0 = walls && walls.rects && walls.rects.length ? dominantAngle(walls) : 0;
  const out = [];
  for (const lp of traceLoops(c, W, H)) {
    if (area(lp) * cell * cell < 10e6) continue;
    const s = dp(lp, 1.5); if (s.length < 3) continue;
    const reg = regularize(s.map(q => [x0 + q[0] * cell, y0 + q[1] * cell]), th0, 300);
    out.push(reg.map(q => [Math.round(q[0]), Math.round(q[1])]));
  }
  return out;
}

// 외피 중 벽이 없는 구간(유리·커튼월·창) 찾기: 바닥 외곽선을 따라가며 벽이 닿지 않는 곳
// 외피: 바닥 외곽선을 따라가며 벽(구조벽·기타 벽·판넬)이 닿는 구간은 막힌 벽, 창호 선(CW·창·문)이 있는 구간은 유리,
// 둘 다 없으면 '재료 미확인'. 창호 근거(plan.openPts)가 없는 예전 결과는 벽이 없는 곳을 유리로 본다(이전 동작).
export function facadeRuns(plan, slabs, cell = 200, reach = 450) {
  // 동별로 나눈 평면 중 바닥은 하나인데 벽만 구역으로 나눈 것(맨 위 지하층): 원래 평면으로 판단하고 그 구역 구간만(3m 이하로 잘라) 돌려줌
  if (plan.fac) { const r = facadeRuns(plan.fac.plan, plan.fac.slabs, cell, reach), cut = a => a.flatMap(q => { const L = Math.hypot(q[2] - q[0], q[3] - q[1]), n = Math.max(1, Math.ceil(L / 3000)), o = [];
      for (let i = 0; i < n; i++) { const at = t => [q[0] + (q[2] - q[0]) * t, q[1] + (q[3] - q[1]) * t], a0 = at(i / n), b0 = at((i + 1) / n); if (plan.fac.in((a0[0] + b0[0]) / 2, (a0[1] + b0[1]) / 2)) o.push([...a0, ...b0]); } return o; });
    return { ...r, glass: cut(r.glass), blank: cut(r.blank) }; }
  const b = plan.box, pad = 3000, x0 = b.x0 - pad, y0 = b.y0 - pad;
  let X1 = b.x1 + pad, Y1 = b.y1 + pad;
  for (const s of slabs) for (const q of s) { X1 = Math.max(X1, q[0] + pad); Y1 = Math.max(Y1, q[1] + pad); }
  let xs0 = x0, ys0 = y0; for (const s of slabs) for (const q of s) { xs0 = Math.min(xs0, q[0] - pad); ys0 = Math.min(ys0, q[1] - pad); }
  const W = Math.ceil((X1 - xs0) / cell), H = Math.ceil((Y1 - ys0) / cell); if (W * H > 2e7) return { glass: [], blank: [], len: { solid: 0, glass: 0, blank: 0 } };
  const m = new Uint8Array(W * H);
  const rp = r => [[r[0], r[1]], [r[2], r[3]], [r[4], r[5]], [r[6], r[7]]];
  for (const p of plan.walls.rects.map(rp).concat(plan.walls.cols || [])) fillPoly(m, W, H, p.map(q => [(q[0] - xs0) / cell, (q[1] - ys0) / cell]));
  const d = dilate(m, W, H, Math.round(reach / cell));
  // 판넬·건식 외벽은 바닥 외곽선에서 마감 두께만큼 떨어져 그려지는 일이 많아 더 넓게(0.9m) 본다
  if (plan.wallsX && plan.wallsX.rects.length) { const m2 = new Uint8Array(W * H); for (const p of plan.wallsX.rects.map(rp)) fillPoly(m2, W, H, p.map(q => [(q[0] - xs0) / cell, (q[1] - ys0) / cell])); const d2 = dilate(m2, W, H, Math.round(reach * 2 / cell)); for (let i = 0; i < d.length; i++) d[i] |= d2[i]; }
  const hit = (x, y) => { const i = Math.floor((x - xs0) / cell), j = Math.floor((y - ys0) / cell); return i >= 0 && j >= 0 && i < W && j < H && d[j * W + i]; };
  let oHit = null;
  if (Array.isArray(plan.openPts)) {
    const oc = 500, o = new Set(), r = 2, P = plan.openPts;
    for (let i = 0; i + 1 < P.length; i += 2) { const gi = Math.floor(P[i] / oc), gj = Math.floor(P[i + 1] / oc); for (let u = -r; u <= r; u++) for (let v = -r; v <= r; v++) o.add((gi + u) + ',' + (gj + v)); }
    oHit = (x, y) => o.has(Math.floor(x / oc) + ',' + Math.floor(y / oc));
  }
  const glass = [], blank = [], len = { solid: 0, glass: 0, blank: 0 }, step = 150, minLen = 700;
  const flush = (arr, A, B, t0, t1, L) => { if ((t1 - t0) * L >= minLen) arr.push([A[0] + (B[0] - A[0]) * t0, A[1] + (B[1] - A[1]) * t0, A[0] + (B[0] - A[0]) * t1, A[1] + (B[1] - A[1]) * t1]); };
  for (const s of slabs) for (let k = 0; k < s.length; k++) {
    const A = s[k], B = s[(k + 1) % s.length], L = Math.hypot(B[0] - A[0], B[1] - A[1]); if (L < minLen) continue;
    const n = Math.max(1, Math.round(L / step)); let st = -1, kind = null;
    const kindAt = (x, y) => hit(x, y) ? 's' : (!oHit || oHit(x, y)) ? 'g' : 'b';
    for (let i = 0; i <= n; i++) {
      const t = i / n, x = A[0] + (B[0] - A[0]) * t, y = A[1] + (B[1] - A[1]) * t, kd = i < n ? kindAt(x, y) : null;
      if (i < n) len[kd === 's' ? 'solid' : kd === 'g' ? 'glass' : 'blank'] += L / n;
      if (kd !== kind) { if (kind === 'g') flush(glass, A, B, st / n, t, L); if (kind === 'b') flush(blank, A, B, st / n, t, L); kind = kd; st = i; }
    }
  }
  // 근거 없는 구간(blank)의 추정 재료: 이 평면에서 확인된 재료 중 많은 쪽
  return { glass, blank, len, infer: len.glass > len.solid ? 'glass' : 'solid' };
}
export function glassRuns(plan, slabs, cell = 200, reach = 450) { const f = facadeRuns(plan, slabs, cell, reach); return f.infer === 'glass' ? f.glass.concat(f.blank) : f.glass; }

// ── 배치도에 여러 동 앉히기 ──
// 배치도(평평하게 푼 선)에서 동 이름 글자를 찾고, 그 근처 선에 각 동의 1층 외곽이 가장 잘 겹치는 회전·위치를 찾는다.
// bldgs: [{name, polys:[[[x,y]...]] (1층 외곽, 동 자체 좌표 mm)}] → [{name, ok, score, rot, tx, ty, label:[x,y], how}]
// 변환: 배치도 좌표 = R(rot)·(동 좌표) + (tx, ty)
const inPolyQ = (q, P) => { let c = false; for (let i = 0, j = P.length - 1; i < P.length; j = i++) { const a = P[i], b = P[j]; if ((a[1] > q[1]) !== (b[1] > q[1]) && q[0] < (b[0] - a[0]) * (q[1] - a[1]) / (b[1] - a[1]) + a[0]) c = !c; } return c; };
export function placeOnSite(flat, bldgs, opt = {}) {
  const skip = opt.skipLayer || /평면도/; // 배치도 안에 붙어 있는 평면 외부참조(작업용, 위치가 맞지 않음)는 제외
  const layerOk = flat.layerNames.map(n => !skip.test(n));
  const norm = t => String(t).replace(/\s+/g, '').normalize('NFC');
  const out = [];
  // 선을 2m 칸에 나눠 담기(점-선 거리 빠르게)
  const CELL = 2000, grid = new Map();
  const nSeg = flat.segL.length, S = flat.seg;
  const addCell = (cx, cy, i) => { const k = cx + ',' + cy; let a = grid.get(k); if (!a) grid.set(k, a = []); a.push(i); };
  // opt.box(찾을 범위, 배치도 좌표): 이 밖의 선은 담지 않음(배치도에 평면 사본이 같이 있으면 선이 수백만 개)
  const bx = opt.box || null, used = [];
  for (let i = 0; i < nSeg; i++) {
    if (!layerOk[flat.segL[i]]) continue;
    const x0 = S[i * 4], y0 = S[i * 4 + 1], x1 = S[i * 4 + 2], y1 = S[i * 4 + 3];
    if (bx && (Math.max(x0, x1) < bx.x0 || Math.min(x0, x1) > bx.x1 || Math.max(y0, y1) < bx.y0 || Math.min(y0, y1) > bx.y1)) continue;
    const L = Math.hypot(x1 - x0, y1 - y0); if (L < 300 || L > 400000) continue;
    if (bx) used.push(i);
    const n = Math.ceil(L / CELL) + 1;
    let pk = '';
    for (let t = 0; t <= n; t++) { const cx = Math.floor((x0 + (x1 - x0) * t / n) / CELL), cy = Math.floor((y0 + (y1 - y0) * t / n) / CELL), k = cx + ',' + cy; if (k !== pk) { addCell(cx, cy, i); pk = k; } }
  }
  // 범위가 정해졌으면(opt.box) 500mm 판정을 250mm 칸 표로 미리: 2 = 칸 어디서나 선 500mm 안, 0 = 칸 어디서나 밖, 1 = 경계(정확히 계산)
  const TOL = 500, RC = 250, RH = RC * Math.SQRT1_2;
  let RW = 0, RH2 = 0, rast = null;
  if (bx) { RW = Math.ceil((bx.x1 - bx.x0) / RC); RH2 = Math.ceil((bx.y1 - bx.y0) / RC);
    if (RW > 0 && RH2 > 0 && RW * RH2 <= 3e7) { rast = new Uint8Array(RW * RH2);
      for (const i of used) { const ax = S[i * 4], ay = S[i * 4 + 1], bx2 = S[i * 4 + 2], by = S[i * 4 + 3], vx = bx2 - ax, vy = by - ay, L2 = vx * vx + vy * vy, m = TOL + RH;
        const i0 = Math.max(0, Math.floor((Math.min(ax, bx2) - m - bx.x0) / RC)), i1 = Math.min(RW - 1, Math.floor((Math.max(ax, bx2) + m - bx.x0) / RC));
        const j0 = Math.max(0, Math.floor((Math.min(ay, by) - m - bx.y0) / RC)), j1 = Math.min(RH2 - 1, Math.floor((Math.max(ay, by) + m - bx.y0) / RC));
        for (let jj = j0; jj <= j1; jj++) { const cy = bx.y0 + (jj + .5) * RC; for (let ii = i0; ii <= i1; ii++) { const k = jj * RW + ii; if (rast[k] === 2) continue;
          const cx = bx.x0 + (ii + .5) * RC, t = Math.max(0, Math.min(1, ((cx - ax) * vx + (cy - ay) * vy) / L2)), ex = ax + vx * t - cx, ey = ay + vy * t - cy, d = Math.sqrt(ex * ex + ey * ey);
          if (d <= TOL - RH) rast[k] = 2; else if (d <= m) rast[k] = 1; } } } } }
  const near = (x, y, tol) => {
    if (rast && tol === TOL) { const ii = Math.floor((x - bx.x0) / RC), jj = Math.floor((y - bx.y0) / RC);
      if (ii >= 0 && jj >= 0 && ii < RW && jj < RH2) { const v = rast[jj * RW + ii]; if (v === 2) return true; if (v === 0) return false; } }
    return nearX(x, y, tol);
  };
  const nearX = (x, y, tol) => {
    const cx = Math.floor(x / CELL), cy = Math.floor(y / CELL);
    for (let dx = -1; dx <= 1; dx++) for (let dy = -1; dy <= 1; dy++) {
      const a = grid.get((cx + dx) + ',' + (cy + dy)); if (!a) continue;
      for (const i of a) {
        const ax = S[i * 4], ay = S[i * 4 + 1], bx = S[i * 4 + 2], by = S[i * 4 + 3], vx = bx - ax, vy = by - ay, L2 = vx * vx + vy * vy;
        const t = Math.max(0, Math.min(1, ((x - ax) * vx + (y - ay) * vy) / L2)), ex = ax + vx * t - x, ey = ay + vy * t - y;
        if (ex * ex + ey * ey < tol * tol) return true;
      }
    }
    return false;
  };
  // 주된 방향(0~90°): 길이 가중 각도 분포
  const domAngle = segs => { const h = new Float64Array(180); for (const [ax, ay, bx, by] of segs) { const L = Math.hypot(bx - ax, by - ay); let a = Math.atan2(by - ay, bx - ax) * 180 / Math.PI; a = ((a % 90) + 90) % 90; h[Math.round(a * 2) % 180] += L; } let b = 0; for (let i = 1; i < 180; i++) if (h[i] > h[b]) b = i; return b / 2 * Math.PI / 180; };
  for (const b of bldgs) {
    const key = norm(b.name);
    const labs = key ? flat.texts.filter(t => layerOk[t.l] && norm(t.t) === key) : [];
    // b.anchor({x, y, poly}): 동 이름이 없을 때 기준점(대지 가운데)과 동이 들어가야 할 영역(대지 경계)
    const A = b.anchor || null;
    const lab0 = A ? [{ x: A.x, y: A.y }] : labs.length ? labs : (key ? flat.texts.filter(t => layerOk[t.l] && norm(t.t).includes(key) && norm(t.t).length <= key.length + 4) : []);
    const res = { name: b.name, ok: false, score: 0, rot: 0, tx: 0, ty: 0, label: null, how: '' };
    if (!lab0.length || !b.polys.length) { res.how = lab0.length ? '1층 외곽 없음' : '배치도에서 동 이름을 찾지 못함'; out.push(res); continue; }
    // 동 외곽 샘플점(1m 간격)과 꼭짓점
    const P = b.polys.filter(p => p.length >= 3);
    const pts = [], corners = [], bsegs = [];
    for (const p of P) for (let i = 0; i < p.length; i++) {
      const a = p[i], c = p[(i + 1) % p.length], L = Math.hypot(c[0] - a[0], c[1] - a[1]); corners.push(a); bsegs.push([a[0], a[1], c[0], c[1]]);
      const n = Math.max(1, Math.round(L / 1000)); for (let k = 0; k < n; k++) pts.push([a[0] + (c[0] - a[0]) * (k + .5) / n, a[1] + (c[1] - a[1]) * (k + .5) / n]);
    }
    const step = Math.max(1, Math.floor(pts.length / 400)), smp = pts.filter((_, i) => i % step === 0);
    const bxs = corners.map(q => q[0]), bys = corners.map(q => q[1]);
    const bcx = (Math.min(...bxs) + Math.max(...bxs)) / 2, bcy = (Math.min(...bys) + Math.max(...bys)) / 2, diag = Math.hypot(Math.max(...bxs) - Math.min(...bxs), Math.max(...bys) - Math.min(...bys));
    const thb = domAngle(bsegs);
    let best = null; const byRot = new Map();
    for (const lab of lab0.slice(0, 6)) {
      const R = A ? (A.R || diag) : diag * 0.75 + 20000;
      // 이름 근처 선 끝점(후보 위치용)과 주된 방향
      const ends = [], nsegs = [];
      for (let cx = Math.floor((lab.x - R) / CELL); cx <= Math.floor((lab.x + R) / CELL); cx++) for (let cy = Math.floor((lab.y - R) / CELL); cy <= Math.floor((lab.y + R) / CELL); cy++) {
        const a = grid.get(cx + ',' + cy); if (!a) continue;
        for (const i of a) { const s = [S[i * 4], S[i * 4 + 1], S[i * 4 + 2], S[i * 4 + 3]]; nsegs.push(s); ends.push([s[0], s[1]], [s[2], s[3]]); }
      }
      if (!ends.length) continue;
      const ths = domAngle(nsegs);
      // 두 도면의 주 방향 차가 1.5° 미만이면 각도 추정 오차로 보고 직각(0·90·180·270°)만
      const dth = ths - thb, dev = Math.abs(((dth % (Math.PI / 2)) + Math.PI / 2) % (Math.PI / 2)), tilt = Math.min(dev, Math.PI / 2 - dev) > 1.5 * Math.PI / 180;
      const rots = new Set(); for (let k = 0; k < 4; k++) { if (tilt) rots.add(+((dth + k * Math.PI / 2) % (2 * Math.PI)).toFixed(6)); rots.add(+((k * Math.PI / 2)).toFixed(6)); }
      const uniqE = new Map(); for (const e of ends) uniqE.set(Math.round(e[0] / 100) + ',' + Math.round(e[1] / 100), e); const E = [...uniqE.values()];
      for (const rot of rots) {
        const c = Math.cos(rot), s = Math.sin(rot), rp = q => [c * q[0] - s * q[1], s * q[0] + c * q[1]];
        const rc = corners.map(rp), rs = smp.map(rp);
        // 바깥 꼭짓점 4개(극값)만 후보 짝으로
        const ext = [rc.reduce((m, q) => q[0] + q[1] < m[0] + m[1] ? q : m), rc.reduce((m, q) => q[0] + q[1] > m[0] + m[1] ? q : m), rc.reduce((m, q) => q[0] - q[1] < m[0] - m[1] ? q : m), rc.reduce((m, q) => q[0] - q[1] > m[0] - m[1] ? q : m)];
        const rx = rc.map(q => q[0]), ry = rc.map(q => q[1]), rx0 = Math.min(...rx), rx1 = Math.max(...rx), ry0 = Math.min(...ry), ry1 = Math.max(...ry);
        const tried = new Set();
        for (const q of ext) for (const e of E) {
          const tx = e[0] - q[0], ty = e[1] - q[1];
          // 이름 글자가 동 안(여유 5m)에 들어와야 함
          if (A) { if (A.poly && !inPolyQ([(rx0 + rx1) / 2 + tx, (ry0 + ry1) / 2 + ty], A.poly)) continue; }   // 대지 기준: 동 가운데가 대지 안
          else if (lab.x < rx0 + tx - 5000 || lab.x > rx1 + tx + 5000 || lab.y < ry0 + ty - 5000 || lab.y > ry1 + ty + 5000) continue;
          const k = Math.round(tx / 200) + ',' + Math.round(ty / 200); if (tried.has(k)) continue; tried.add(k);
          // 더 볼 필요 없는 후보는 일찍 끊음: 이름 기준은 여유 0.3, 대지 기준(가운데 감점 없음)은 회전 비교에 쓰는 0.06보다 조금 넓게
          let hit = 0, miss = 0; const lim = rs.length * (1 - (best ? best.score : 0.3) + (A ? 0.08 : 0.3));
          for (const p of rs) { if (near(p[0] + tx, p[1] + ty, 500)) hit++; else if (++miss > lim) break; }
          // 이름 글자는 보통 동 가운데 쯤: 가장자리로 갈수록 감점
          const cen = A ? 0 : Math.max(Math.abs(lab.x - (rx0 + rx1) / 2 - tx) / ((rx1 - rx0) / 2 || 1), Math.abs(lab.y - (ry0 + ry1) / 2 - ty) / ((ry1 - ry0) / 2 || 1));
          const raw = hit / rs.length, sc = raw - 0.3 * Math.max(0, cen - 0.3), cand = { score: sc, raw, rot, tx, ty, label: [lab.x, lab.y] };
          if (!best || sc > best.score) best = cand;
          const rk = rot.toFixed(4); if (!byRot.has(rk) || sc > byRot.get(rk).score) byRot.set(rk, cand);
        }
      }
    }
    // 직사각형에 가까운 동은 뒤집어도 비슷하게 겹침: 점수 차가 작으면 회전이 작은 쪽(도면 방향 그대로)
    if (best) { const dev = r => { const d = ((r % (2 * Math.PI)) + 2 * Math.PI) % (2 * Math.PI); return Math.min(d, 2 * Math.PI - d); };
      const alt = [...byRot.values()].filter(c => c.score >= best.score - 0.06).sort((a, b) => dev(a.rot) - dev(b.rot))[0]; if (alt) best = alt;
      res.alts = [...byRot.values()].sort((a, b) => b.score - a.score).slice(0, 4).map(c => ({ rot: c.rot, score: +c.score.toFixed(3) })); }
    if (best && best.score >= 0.45) Object.assign(res, best, { ok: true, how: `외곽선 일치 ${(best.raw * 100).toFixed(0)}%` + (A ? ' (동 이름 없음 · 대지 안에서 1층 외곽 모양으로 찾음)' : '') });
    else if (A) res.how = `배치도에서 동 이름을 찾지 못함 · 대지 안에서 1층 외곽 모양도 맞지 않음(최고 ${best ? (best.raw * 100).toFixed(0) : 0}%)`;
    else if (lab0.length) {
      // 겹치는 위치를 못 찾으면 이름 글자 위치에 동 중심을 둠(방향은 0°)
      Object.assign(res, { rot: 0, tx: lab0[0].x - bcx, ty: lab0[0].y - bcy, label: [lab0[0].x, lab0[0].y], score: best ? best.score : 0, how: '이름 위치에 대략 배치(외곽선이 겹치지 않음)' });
    }
    out.push(res);
  }
  return out;
}
// 배치도에서 모든 동 이름을 품는 가장 작은 닫힌 선(대지 경계 후보)
export function siteBoundary(flat, labelPts, maxArea) {
  const inP = (q, P) => { let c = false; for (let i = 0, j = P.length - 1; i < P.length; j = i++) { const A = P[i], B = P[j]; if ((A[1] > q[1]) !== (B[1] > q[1]) && q[0] < (B[0] - A[0]) * (q[1] - A[1]) / (B[1] - A[1]) + A[0]) c = !c; } return c; };
  const ar = P => Math.abs(P.reduce((s, a, i) => { const b = P[(i + 1) % P.length]; return s + a[0] * b[1] - b[0] * a[1]; }, 0) / 2);
  let best = null;
  for (const c of flat.closed) {
    if (/평면도/.test(flat.layerNames[c.l])) continue;
    if (!labelPts.every(q => inP(q, c.pts))) continue;
    const a = ar(c.pts); if (maxArea && a > maxArea) continue;
    if (!best || a < best.a) best = { a, pts: c.pts, layer: flat.layerNames[c.l] };
  }
  return best;
}
// 벽이 적은 공장·철골동: 외장(판넬·커튼월·마감·철골) 선을 얇은 벽으로 바꿔 외곽 추정에 씀
export const ENV_IN = /판넬|패널|PANEL|WALL|벽|CW|커튼|외장|외벽|셔터|SHUTTER|FIN|마감|INSUL|단열|STL|STEEL|철골|COL|기둥|CON'?C|ARCH|A-INS|가스겟|간봉|GLASS|GLAZ|유리|WIN|창호|SASH|AL[-. ]|ALUM|조적/i;
export const ENV_OUT = /가구|FUR|EQ|DIM|치수|TEXT|SYM|HATCH|HAT|GRID|CEN|AREA|BOM|DWGBX|Defpoints|주방|MAN|LEVEL|SEC|표제|TITLE|소화|센서|스위치|조명|LIGHT|ELEC|전기|설비|위생|도어|DOOR|지하/i;
export function envelopeWalls(flat, box, ids, only) {
  const want = new Uint8Array(flat.layerNames.length);
  for (const k of ['struct', 'wall', 'open', 'core']) for (const i of (ids[k] || [])) want[i] = 1;
  if (!only) flat.layerNames.forEach((n, i) => { const b = n.split('$').pop(); if (ENV_IN.test(b) && !ENV_OUT.test(b)) want[i] = 1; });
  const rects = [], S = flat.seg, pad = 2000;
  for (let i = 0; i < flat.segL.length; i++) {
    if (!want[flat.segL[i]]) continue;
    const ax = S[i * 4], ay = S[i * 4 + 1], bx = S[i * 4 + 2], by = S[i * 4 + 3];
    if (Math.min(ax, bx) < box.x0 - pad || Math.max(ax, bx) > box.x1 + pad || Math.min(ay, by) < box.y0 - pad || Math.max(ay, by) > box.y1 + pad) continue;
    const L = Math.hypot(bx - ax, by - ay); if (L < 500) continue;
    const nx = -(by - ay) / L * 60, ny = (bx - ax) / L * 60;
    rects.push([ax - nx, ay - ny, bx - nx, by - ny, bx + nx, by + ny, ax + nx, ay + ny]);
    if (rects.length > 150000) break;
  }
  return { rects, cols: [] };
}
// 벽 기준 외곽이 평면 범위에 비해 너무 작으면 외장 선 기준 외곽으로 대신함
export function footprintBest(flat, box, walls, ids, opt = {}) {
  const fp = footprint(box, walls, opt);
  const ar = ps => ps.reduce((s, p) => s + Math.abs(area(p)), 0);
  const boxA = (box.x1 - box.x0) * (box.y1 - box.y0), a0 = ar(fp.polys);
  if (a0 >= boxA * 0.5) return { ...fp, src: 'wall' };
  const ew = envelopeWalls(flat, box, ids); if (!ew.rects.length) return { ...fp, src: 'wall' };
  const f2 = footprint(box, ew, { ...opt, close: opt.close || 3000, open: 1500 });
  if (!(ar(f2.polys) > a0 * 1.3)) return { ...fp, src: 'wall' };
  const th = dominantAngle(ew), keep = sideAngles(ew, th);
  return { ...f2, polys: f2.polys.map(P => orthoClean(P, th, 1500, keep)), src: 'envelope' };
}
// 주 방향 말고도 외장 선 길이의 10% 이상이 놓인 방향(돌아간 날개 동 등): 주 방향 기준 0~90° 각도(도)
function sideAngles(walls, th) {
  const H = new Float64Array(90); let tot = 0;
  for (const r of walls.rects) { const dx = r[2] - r[0], dy = r[3] - r[1], L = Math.hypot(dx, dy); if (L < 1000) continue;
    let a = (Math.atan2(dy, dx) - th) * 180 / Math.PI; a = ((a % 90) + 90) % 90; H[Math.round(a) % 90] += L; tot += L; }
  const out = [];
  for (let i = 0; i < 90; i++) { const w = H[(i + 89) % 90] + H[i] + H[(i + 1) % 90];
    if (Math.min(i, 90 - i) > 5 && w >= tot * 0.1 && H[i] >= H[(i + 89) % 90] && H[i] >= H[(i + 1) % 90]) out.push(i); }
  return out;
}
// 외장 선으로 만든 외곽 다듬기: 비스듬한 변은 직각 꺾임으로(외장 선이 그 방향으로 많이 놓였으면 그대로 둠), 1.5m 미만의 작은 턱은 없앰
function orthoClean(P0, th, minStep, keep = []) {
  if (P0.length < 4) return P0;
  const c = Math.cos(-th), s = Math.sin(-th), R = q => [c * q[0] - s * q[1], s * q[0] + c * q[1]], Rb = q => [c * q[0] + s * q[1], -s * q[0] + c * q[1]];
  let P = P0.map(R); if (area(P) < 0) P.reverse();
  // 0) 외장 선이 많이 놓인 비스듬한 방향(keep)을 톱니처럼 따라간 짧은 변들은 한 변으로 폄
  const agOf = (a, b) => { let g = Math.atan2(b[1] - a[1], b[0] - a[0]) * 180 / Math.PI; return ((g % 90) + 90) % 90; };
  const onKeep = (a, b) => keep.some(k => Math.min(Math.abs(agOf(a, b) - k), 90 - Math.abs(agOf(a, b) - k)) <= 5);
  if (keep.length) for (let it = 0; it < 2000 && P.length > 4; it++) {
    let hit = -1;
    for (let i = 0; i < P.length; i++) { const a = P[(i - 1 + P.length) % P.length], b = P[i], c = P[(i + 1) % P.length], L = Math.hypot(c[0] - a[0], c[1] - a[1]);
      if (L < 1 || !onKeep(a, c) || onKeep(a, b) && onKeep(b, c)) continue;
      if (Math.abs((c[0] - a[0]) * (b[1] - a[1]) - (c[1] - a[1]) * (b[0] - a[0])) / L <= 1200) { hit = i; break; } }
    if (hit < 0) break; P.splice(hit, 1);
  }
  // 1) 직각화: 비스듬한 변은 바깥쪽 모서리로 꺾음(반시계 기준 오른쪽이 바깥)
  const Q = [];
  for (let i = 0; i < P.length; i++) {
    const a = P[i], b = P[(i + 1) % P.length], dx = b[0] - a[0], dy = b[1] - a[1];
    Q.push(a);
    if (keep.length && onKeep(a, b)) continue;
    if (Math.abs(dx) > 150 && Math.abs(dy) > 150) { const c1 = [b[0], a[1]], c2 = [a[0], b[1]]; const cr = (b[0] - a[0]) * (c1[1] - a[1]) - (b[1] - a[1]) * (c1[0] - a[0]); Q.push(cr < 0 ? c1 : c2); }
  }
  // 거의 수평/수직인 변은 좌표를 맞춤
  let V = Q.slice();
  const snap = () => { for (let i = 0; i < V.length; i++) { const a = V[i], b = V[(i + 1) % V.length]; if (Math.abs(b[1] - a[1]) <= 150 && Math.abs(b[0] - a[0]) > Math.abs(b[1] - a[1])) { const y = (a[1] + b[1]) / 2; a[1] = y; b[1] = y; } else if (Math.abs(b[0] - a[0]) <= 150) { const x = (a[0] + b[0]) / 2; a[0] = x; b[0] = x; } } };
  const dedup = () => { V = V.filter((q, i) => { const p = V[(i - 1 + V.length) % V.length]; return Math.hypot(q[0] - p[0], q[1] - p[1]) > 20; }); V = V.filter((q, i) => { const p = V[(i - 1 + V.length) % V.length], n = V[(i + 1) % V.length]; return !((Math.abs(p[0] - q[0]) < 20 && Math.abs(n[0] - q[0]) < 20) || (Math.abs(p[1] - q[1]) < 20 && Math.abs(n[1] - q[1]) < 20)); }); };
  snap(); dedup();
  // 2) 작은 턱 없애기: 짧은 변의 양옆 변이 평행하면, 짧은 쪽 이웃 변을 긴 쪽 좌표로 옮김
  for (let it = 0; it < 200 && V.length > 4; it++) {
    let done = false;
    for (let i = 0; i < V.length; i++) {
      const n = V.length, a = V[i], b = V[(i + 1) % n], L = Math.hypot(b[0] - a[0], b[1] - a[1]); if (L >= minStep) continue;
      const p = V[(i - 1 + n) % n], q = V[(i + 2) % n], L0 = Math.hypot(a[0] - p[0], a[1] - p[1]), L2 = Math.hypot(q[0] - b[0], q[1] - b[1]);
      const vert = Math.abs(b[0] - a[0]) < 20; // 짧은 변이 수직이면 이웃은 수평(y를 맞춤)
      if (vert) { const y = L0 >= L2 ? a[1] : b[1]; a[1] = y; b[1] = y; if (L0 >= L2) q[1] = y; else p[1] = y; }
      else { const x = L0 >= L2 ? a[0] : b[0]; a[0] = x; b[0] = x; if (L0 >= L2) q[0] = x; else p[0] = x; }
      dedup(); done = true; break;
    }
    if (!done) break;
  }
  if (V.length < 4 || Math.abs(area(V)) < Math.abs(area(P)) * 0.7) return P0;
  return V.map(Rb).map(q => [Math.round(q[0]), Math.round(q[1])]);
}

// ── 체크리스트 1단계: 설계개요(건축개요) 표 읽기 ──
// 표 양식이 사무소마다 달라도 "항목 이름 글자 → 같은 줄 오른쪽 숫자"와 "열 머리글(1층·2층·옥탑·연면적·건축면적) → 같은 열 숫자"로 읽는다.
const sq = t => String(t).replace(/\s+/g, '').normalize('NFC');
const numOf = t => { const m = String(t).replace(/,/g, '').match(/-?\d+(?:\.\d+)?/); return m ? +m[0] : null; };
export function parseOverview(flat) {
  const T = flat.texts.filter(t => String(t.t).trim()).map(t => ({ ...t, s: sq(t.t) }));
  // 한 파일에 개요가 여러 장이면(건축허가·실시설계 등) 장마다 따로: '대지면적' 글자 위치로 장 구분
  const anchors = T.filter(t => /^대지면적$/.test(t.s));
  if (!anchors.length) return null;
  const sheets = anchors.map(a => {
    const R = 90000, near = T.filter(t => Math.abs(t.x - a.x) < R * 2.2 && Math.abs(t.y - a.y) < R * 0.7);
    const title = near.find(t => /실시설계|건축허가|기본설계|계획설계|변경/.test(t.s));
    return { a, near, title: title ? title.s : '' };
  });
  const rank = s => /실시설계/.test(s.title) ? 3 : /변경/.test(s.title) ? 2 : /건축허가/.test(s.title) ? 1 : 0;
  sheets.sort((p, q) => rank(q) - rank(p));
  const sh = sheets[0], N = sh.near;
  // 항목 → 같은 줄(±0.6m) 오른쪽 가장 가까운 숫자
  const right = (re, area, k0) => { const k = k0 || N.find(t => re.test(t.s)); if (!k) return null; const c = N.filter(t => t !== k && t.x > k.x && Math.abs(t.y - k.y) < 600 && numOf(t.s) != null && !/^\(/.test(t.s) && !(area && /층|평|%/.test(t.s))).sort((p, q) => p.x - q.x)[0]; return c ? { v: numOf(c.s), t: c.t, k } : null; };
  const ov = { sheet: sh.title || '개요', sheets: sheets.map(s => s.title || '개요') };
  const g = (k, re) => { const r = right(re); if (r) ov[k] = r.v; };
  // 대지면적 칸이 여러 줄(총사업부지면적·도로공제면적·실사용대지면적)로 나뉘면 실사용대지면적 줄 → 대지면적 → 그 밖 순으로 읽음
  { const k = N.find(t => /^대지면적/.test(t.s)), subs = k ? N.filter(t => t !== k && t.x > k.x && t.x - k.x < 10000 && Math.abs(t.y - k.y) < 2500 && /대지면적|부지면적/.test(t.s)) : [];
    const pick = subs.find(t => /실사용|실대지/.test(t.s)) || subs.find(t => /^대지면적$/.test(t.s));
    const r = (pick && right(null, true, pick)) || right(/^대지면적/, true) || subs.map(t => right(null, true, t)).find(Boolean); if (r) ov.site = r.v; }
  g('bldgArea', /^건축면적/); g('gfa', /^연면적$/); g('bcr', /^건폐율|^계획$/);
  { const k = N.find(t => /^건폐율/.test(t.s)); if (k) { const c = N.filter(t => /%/.test(t.s) && Math.abs(t.y - k.y) < 1500 && t.x > k.x).sort((p, q) => Math.abs(p.y - k.y + 500) - Math.abs(q.y - k.y + 500))[0]; if (c) ov.bcr = numOf(c.s); } }
  { const k = N.find(t => /^용적률$/.test(t.s)); if (k) { const c = N.filter(t => /%/.test(t.s) && Math.abs(t.y - k.y) < 1500 && t.x > k.x).sort((p, q) => Math.abs(p.y - k.y + 500) - Math.abs(q.y - k.y + 500))[0]; if (c) ov.far = numOf(c.s); } }
  // 규모: '규모'·'건축물의 규모' 오른쪽 같은 줄. '지하 2층'·'지상 13층'이 칸으로 나뉘어 있으면 합쳐 읽음
  { const r = N.filter(t => /^(건축물의?)?규모/.test(t.s))[0]; if (r) { const cs = N.filter(t => t.x > r.x && Math.abs(t.y - r.y) < 600 && /층/.test(t.s)).sort((p, q) => p.x - q.x);
    if (cs.length) { const all = cs.map(c => c.s).join(' '), m = all.match(/지하(\d+)층/), n = all.match(/지상(\d+)층/); ov.floors = { above: n ? +n[1] : numOf(cs[0].s), below: m ? +m[1] : 0, text: cs.map(c => c.t).join(', ') }; } } }
  // 높이: '법정:140m이하'처럼 제한값이라고 적힌 칸은 건물 높이(height)가 아니라 제한 높이(heightLimit)
  { const r = N.find(t => /^(건축물의?)?(최고)?높이$/.test(t.s)); if (r) { const cs = N.filter(t => t.x > r.x && Math.abs(t.y - r.y) < 600 && /\d/.test(t.s)).sort((p, q) => p.x - q.x), lim = t => /법정|이하|제한|허용|한도/.test(t.s);
    if (cs.length) { if (!lim(cs[0])) ov.height = numOf(cs[0].s); const l = cs.find(lim); if (l) ov.heightLimit = numOf(l.s); } } }
  // 대지위치·공사명: 항목 오른쪽 같은 줄 글자(숫자만 있는 칸 제외). 장 안에서 못 찾으면 도면 전체에서
  const rightText = (re) => { for (const P of [N, T]) { const k = P.find(t => re.test(t.s)); if (!k) continue; const c = P.filter(t => t !== k && t.x > k.x && Math.abs(t.y - k.y) < 600 && /[가-힣]/.test(t.s) && !re.test(t.s) && !/^[:：]$/.test(t.s)).sort((p, q) => p.x - q.x)[0]; if (c) return String(c.t).replace(/^[\s:：]+/, '').trim(); } return null; };
  { const a = rightText(/^(대지위치|대지의위치|소재지|대지소재지|건축위치)$/); if (a) ov.addr = a; }
  { const n = rightText(/^(공사명|사업명|건축물명칭|건축물의명칭|계획명|과업명)$/); if (n) ov.title = n; }
  { const r = N.find(t => /^(건축물의?)?구조$/.test(t.s)); if (r) { const c = N.find(t => t.x > r.x && Math.abs(t.y - r.y) < 600); if (c) ov.structure = c.t; } }
  // 동별 표: 열 머리글
  const H = N.filter(t => /^(\d+)층$|^지하\d+층$|^옥탑$|^연면적$|^건축면적$/.test(t.s));
  const heads = H.map(t => ({ x: t.x, y: t.y, k: /^옥탑$/.test(t.s) ? 'PH' : /^건축면적$/.test(t.s) ? 'fp' : /^연면적$/.test(t.s) ? 'gfa' : /^지하(\d+)층$/.test(t.s) ? 'B' + t.s.match(/\d+/)[0] : t.s.match(/\d+/)[0] + 'F' }));
  // 같은 머리글이 둘이면(연면적·용적률 산정용 연면적) 왼쪽 것
  // 머리글 줄: 'N층' 머리글이 가장 많이 모인 줄(표 왼쪽 항목 이름 '연면적·건축면적'과 섞이지 않게)
  const fy = heads.filter(h => /^\d+F$|^B\d+$/.test(h.k)).map(h => h.y); const rowY = fy.length ? fy.sort((p, q) => fy.filter(v => Math.abs(v - q) < 800).length - fy.filter(v => Math.abs(v - p) < 800).length)[0] : null;
  const hd = []; if (rowY != null) for (const h of heads.filter(h => Math.abs(h.y - rowY) < 800).sort((p, q) => p.x - q.x)) if (!hd.some(o => o.k === h.k)) hd.push(h);
  ov.bldgs = [];
  if (hd.length >= 2) {
    const hy = Math.min(...hd.map(h => h.y)), colW = Math.max(1500, Math.min(...hd.slice(1).map((h, i) => h.x - hd[i].x)) * 0.6);
    // 동 이름: 머리글 아래 줄에서 '…동' 또는 부속시설 이름(주1·부1 같은 구분 기호 옆)
    const marks = N.filter(t => /^[주부]\d+$/.test(t.s) && t.y < hy);
    const names = marks.map(m => { const nm = N.filter(t => t.x > m.x && t.x < hd[0].x - 500 && Math.abs(t.y - m.y) < 600 && /[가-힣]/.test(t.s) && !/^[주부]\d/.test(t.s)).sort((p, q) => p.x - q.x)[0]; return nm ? { name: nm.s, kind: m.s[0] === '부' ? 'annex' : 'main', y: nm.y } : null; }).filter(Boolean);
    for (const n of names) {
      const b = { name: n.name, kind: n.kind, floors: {} };
      // 숫자 줄: 이름 줄 바로 위(0~1.2m), 괄호(평) 제외
      for (const t of N) {
        if (t.y < n.y || t.y > n.y + 1200 || /^\(/.test(t.s)) continue; const v = numOf(t.s); if (v == null || !/\d/.test(t.s)) continue;
        const h = hd.slice().sort((p, q) => Math.abs(p.x - t.x) - Math.abs(q.x - t.x))[0]; if (!h || Math.abs(h.x - t.x) > colW) continue;
        if (h.k === 'fp') b.fp = v; else if (h.k === 'gfa') { if (b.gfa == null) b.gfa = v; } else b.floors[h.k] = v;
      }
      ov.bldgs.push(b);
    }
  }
  // 연결통로 비고: "가공+세정코팅 : 25.69" 형식(동 이름 앞부분 + 동 이름 앞부분 : 면적)
  ov.links = [];
  for (const t of N) { const m = String(t.t).replace(/\s/g, '').match(/^([가-힣A-Za-z0-9]+)\+([가-힣A-Za-z0-9]+)[:：]([\d,.]+)/); if (m) ov.links.push({ a: m[1], b: m[2], area: numOf(m[3]) }); }
  return ov;
}

// ── 체크리스트 2단계: 배치도 읽기(대지 경계·대지 안 시설·방위) ──
// 선이 따로따로 그려진 경계도 끝점을 이어 닫힌 고리로 만든다(레이어별). 어떤 고리가 대지인지는 설계개요 면적으로 판단.
export function chainLoops(flat, skip, maxSegs = 60000) {
  const byL = new Map(), S = flat.seg;
  for (let i = 0; i < flat.segL.length; i++) { const l = flat.segL[i]; if (skip && skip.test(flat.layerNames[l])) continue; let a = byL.get(l); if (!a) byL.set(l, a = []); a.push(i); }
  const out = [], key = (x, y) => Math.round(x / 50) + ',' + Math.round(y / 50);
  for (const [l, idx] of byL) {
    if (idx.length > maxSegs) continue;
    const adj = new Map(), pt = new Map();
    const add = (k, j, x, y) => { let a = adj.get(k); if (!a) { adj.set(k, a = []); pt.set(k, [x, y]); } a.push(j); };
    for (const i of idx) { const ax = S[i * 4], ay = S[i * 4 + 1], bx = S[i * 4 + 2], by = S[i * 4 + 3]; if (Math.hypot(bx - ax, by - ay) < 10) continue; add(key(ax, ay), i, ax, ay); add(key(bx, by), i, bx, by); }
    const used = new Set();
    for (const i0 of idx) {
      if (used.has(i0)) continue;
      const k0 = key(S[i0 * 4], S[i0 * 4 + 1]); if ((adj.get(k0) || []).length !== 2) continue;
      const pts = [pt.get(k0)]; let k = k0, i = i0, ok = false, guard = 0; const walk = [];
      while (guard++ < 20000) {
        walk.push(i);
        const ka = key(S[i * 4], S[i * 4 + 1]), kb = key(S[i * 4 + 2], S[i * 4 + 3]), kn = ka === k ? kb : ka;
        if (kn === k0) { ok = true; break; }
        const nb = adj.get(kn); if (!nb || nb.length !== 2) break;
        pts.push(pt.get(kn)); k = kn; i = nb[0] === i ? nb[1] : nb[0]; if (used.has(i) || walk.includes(i)) break;
      }
      if (ok) walk.forEach(j => used.add(j)); // 닫히지 않은 사슬은 아래 '열린 사슬'에서 다시 봄
      if (ok && pts.length >= 3) out.push({ l, pts });
    }
    // 열린 사슬: 양 끝이 가까우면(끝 간격 ≤ 둘레의 8%, 최대 20m) 이어서 닫음(모서리 한 변이 빠진 경계선)
    for (const [k0, nb0] of adj) {
      if (nb0.length !== 1 || used.has(nb0[0])) continue;
      const pts = [pt.get(k0)]; let k = k0, i = nb0[0], per = 0, guard = 0;
      while (guard++ < 20000) {
        used.add(i);
        const ka = key(S[i * 4], S[i * 4 + 1]), kb = key(S[i * 4 + 2], S[i * 4 + 3]), kn = ka === k ? kb : ka;
        const p0 = pt.get(k), p1 = pt.get(kn); per += Math.hypot(p1[0] - p0[0], p1[1] - p0[1]); pts.push(p1);
        const nb = adj.get(kn); if (!nb || nb.length !== 2) break;
        k = kn; i = nb[0] === i ? nb[1] : nb[0]; if (used.has(i)) break;
      }
      const a = pts[0], z = pts[pts.length - 1], gap = Math.hypot(z[0] - a[0], z[1] - a[1]);
      if (pts.length >= 4 && gap > 10 && gap <= Math.min(20000, per * 0.08)) out.push({ l, pts, gap });
    }
  }
  return out;
}
// 교차점에서 선을 쪼개 닫힌 영역(면)을 모두 찾음: 모서리에서 선이 삐져나오거나 서로 지나쳐도 됨
export function planarFaces(segs, snap = 30) {
  const n = segs.length; if (n < 3 || n > 2500) return [];
  const cuts = segs.map(() => [0, 1]);
  for (let i = 0; i < n; i++) { const [ax, ay, bx, by] = segs[i];
    for (let j = i + 1; j < n; j++) { const [cx, cy, dx, dy] = segs[j];
      const r1 = bx - ax, r2 = by - ay, s1 = dx - cx, s2 = dy - cy, den = r1 * s2 - r2 * s1; if (Math.abs(den) < 1e-9) continue;
      const t = ((cx - ax) * s2 - (cy - ay) * s1) / den, u = ((cx - ax) * r2 - (cy - ay) * r1) / den;
      const ti = snap / Math.hypot(r1, r2), tu = snap / Math.hypot(s1, s2);
      if (t < -ti || t > 1 + ti || u < -tu || u > 1 + tu) continue;
      cuts[i].push(Math.max(0, Math.min(1, t))); cuts[j].push(Math.max(0, Math.min(1, u))); } }
  const key = (x, y) => Math.round(x / snap) + ',' + Math.round(y / snap), P = new Map(), adj = new Map();
  const node = (x, y) => { const k = key(x, y); if (!P.has(k)) { P.set(k, [x, y]); adj.set(k, new Set()); } return k; };
  for (let i = 0; i < n; i++) { const [ax, ay, bx, by] = segs[i]; const c = [...new Set(cuts[i].map(v => +v.toFixed(6)))].sort((p, q) => p - q);
    for (let k = 0; k + 1 < c.length; k++) { const a = node(ax + (bx - ax) * c[k], ay + (by - ay) * c[k]), b = node(ax + (bx - ax) * c[k + 1], ay + (by - ay) * c[k + 1]); if (a !== b) { adj.get(a).add(b); adj.get(b).add(a); } } }
  // 각 점에서 이웃을 각도순으로
  const ord = new Map(); for (const [k, s] of adj) { const p = P.get(k); ord.set(k, [...s].sort((u, v) => Math.atan2(P.get(u)[1] - p[1], P.get(u)[0] - p[0]) - Math.atan2(P.get(v)[1] - p[1], P.get(v)[0] - p[0]))); }
  const seen = new Set(), faces = [];
  for (const [a, nb] of ord) for (const b of nb) {
    if (seen.has(a + '>' + b)) continue;
    const loop = []; let u = a, v = b, g = 0;
    while (g++ < 5000) { seen.add(u + '>' + v); loop.push(P.get(u)); const L = ord.get(v), i = L.indexOf(u); const w = L[(i - 1 + L.length) % L.length]; u = v; v = w; if (u === a && v === b) break; }
    if (loop.length >= 3) { let s2 = 0; for (let i = 0; i < loop.length; i++) { const p = loop[i], q = loop[(i + 1) % loop.length]; s2 += p[0] * q[1] - q[0] * p[1]; } if (s2 > 0) faces.push(loop); }
  }
  return faces;
}
// 레이어별 면 찾기(선이 너무 많은 레이어는 건너뜀)
export function layerFaces(flat, skip, minLen = 200) {
  const byL = new Map(), S = flat.seg;
  for (let i = 0; i < flat.segL.length; i++) { const l = flat.segL[i]; if (skip && skip.test(flat.layerNames[l])) continue; const L = Math.hypot(S[i * 4 + 2] - S[i * 4], S[i * 4 + 3] - S[i * 4 + 1]); if (L < minLen) continue; let a = byL.get(l); if (!a) byL.set(l, a = []); a.push([S[i * 4], S[i * 4 + 1], S[i * 4 + 2], S[i * 4 + 3]]); }
  const out = []; for (const [l, sg] of byL) for (const f of planarFaces(sg)) out.push({ l, pts: f });
  return out;
}
const polyA = P => Math.abs(P.reduce((s, a, i) => { const b = P[(i + 1) % P.length]; return s + a[0] * b[1] - b[0] * a[1]; }, 0) / 2);
const inPoly = (q, P) => { let c = false; for (let i = 0, j = P.length - 1; i < P.length; j = i++) { const A = P[i], B = P[j]; if ((A[1] > q[1]) !== (B[1] > q[1]) && q[0] < (B[0] - A[0]) * (q[1] - A[1]) / (B[1] - A[1]) + A[0]) c = !c; } return c; };
// 이름 비교: 띄어쓰기 무시, 앞 3글자가 같으면 같은 시설로 봄(위험물저장소 ↔ 위험물 보관소)
const sameName = (a, b) => { const x = sq(a), y = sq(b); if (!x || !y) return false; if (x === y || x.includes(y) || y.includes(x)) return true; return x.length >= 3 && y.length >= 3 && x.slice(0, 3) === y.slice(0, 3); };
export function siteAnalyze(flat, ov, bldgLabels, skip, extra = {}) {
  const loops = flat.closed.filter(c => !(skip && skip.test(flat.layerNames[c.l]))).map(c => ({ l: c.l, pts: c.pts })).concat(chainLoops(flat, skip), layerFaces(flat, skip));
  for (const L of loops) L.a = polyA(L.pts) / 1e6;
  const texts = flat.texts.filter(t => !(skip && skip.test(flat.layerNames[t.l])));
  const res = { lot: null, items: [], bldgFp: [], counts: { loops: loops.length } };
  const labs = bldgLabels.filter(Boolean);
  // 대지: 모든 동 이름을 품는 고리 중 면적이 설계개요 대지면적에 가장 가까운 것
  if (labs.length) {
    const cand = loops.filter(L => L.a > 100 && labs.every(q => inPoly(q, L.pts)));
    const tgt = ov && ov.site;
    cand.sort((p, q) => tgt ? Math.abs(p.a - tgt) - Math.abs(q.a - tgt) : p.a - q.a);
    if (cand[0]) { const L = cand[0]; res.lot = { pts: L.pts, area: L.a, layer: flat.layerNames[L.l], target: tgt || null, diff: tgt ? (L.a - tgt) / tgt : null, gap: L.gap || 0 }; }
  }
  // 동 이름을 배치도에서 못 찾았을 때(단일 동은 배치도에 동 이름이 없는 경우가 많음): 설계개요 대지면적과 3% 안으로 맞는 고리
  // 배치도 파일에 층별 평면 사본이 함께 들어 있는 경우가 있어 면적만으로는 엉뚱한 고리를 잡음 → 레벨 표기(EL·FL·GL…)가 모인 고리만 후보로
  const LV = /(F\.?\s*H|F\.?\s*L|E\.?\s*L|G\.?\s*L|S\.?\s*L)\s*\.?\s*[:=]?\s*([+\-±]?\s*\d{1,4}(?:[.,]\d+)?)/i;
  const lvPts = texts.filter(t => LV.test(String(t.t))).map(t => [t.x, t.y]);
  if (!res.lot && !labs.length && ov && ov.site && lvPts.length >= 3) {
    const tgt = ov.site, pick = LS => LS.filter(L => Math.abs(L.a - tgt) / tgt < 0.03).map(L => ({ L, n: lvPts.filter(q => inPoly(q, L.pts)).length })).filter(o => o.n >= 3)
      .sort((p, q) => q.n - p.n || Math.abs(p.L.a - tgt) - Math.abs(q.L.a - tgt));
    let cand = pick(loops);
    // 대지 경계선이 평면도 외부참조 레이어에 그려진 경우(평면도 레이어는 위에서 빼 둠) → 뺀 레이어까지 넣어 다시 찾음
    if (!cand.length && skip) { const all = flat.closed.map(c => ({ l: c.l, pts: c.pts })).concat(chainLoops(flat, null), layerFaces(flat, null)); for (const L of all) L.a = polyA(L.pts) / 1e6; cand = pick(all); }
    if (cand[0]) { const L = cand[0].L; res.lot = { pts: L.pts, area: L.a, layer: flat.layerNames[L.l], target: tgt, diff: (L.a - tgt) / tgt, gap: L.gap || 0, byArea: true, nLv: cand[0].n }; }
  }
  const inLot = q => !res.lot || inPoly(q, res.lot.pts);
  // 사각형에 가까운 고리만(교차선이 우연히 만든 비스듬한 조각 제외): 면적 / 둘레 사각형 ≥ 0.8
  const rectish = L => { const xs = L.pts.map(q => q[0]), ys = L.pts.map(q => q[1]); const ba = (Math.max(...xs) - Math.min(...xs)) * (Math.max(...ys) - Math.min(...ys)) / 1e6; return ba > 0 && L.a / ba >= 0.8; };
  const encl = (q, lo, hi, rect) => loops.filter(L => L.a >= lo && L.a <= hi && inPoly(q, L.pts) && (!rect || rectish(L))).sort((p, r) => p.a - r.a);
  // 부속시설(설계개요 '부' 항목): 이름 글자 → 감싸는 고리(면적이 개요와 비슷한 것)
  for (const b of (ov && ov.bldgs || []).filter(b => b.kind === 'annex')) {
    const fp = b.fp || b.floors['1F'] || null;
    const T = texts.filter(t => sameName(t.t, b.name) && sq(t.t).length <= 12 && inLot([t.x, t.y]));
    let best = null;
    for (const t of T) {
      const c = fp ? encl([t.x, t.y], fp * 0.6, fp * 1.6, true) : encl([t.x, t.y], 5, 3000, true);
      const L = fp ? c.sort((p, r) => Math.abs(p.a - fp) - Math.abs(r.a - fp))[0] : c[0];
      if (L && (!best || Math.abs(L.a - fp) < Math.abs(best.L.a - fp))) best = { L, t };
    }
    if (best) res.items.push({ name: b.name, kind: 'annex', pts: best.L.pts, area: best.L.a, target: fp, label: [best.t.x, best.t.y], how: '배치도 선' });
    else if (T[0] && fp) { const s = Math.sqrt(fp) * 500, x = T[0].x, y = T[0].y; res.items.push({ name: b.name, kind: 'annex', pts: [[x - s, y - s], [x + s, y - s], [x + s, y + s], [x - s, y + s]], area: fp, target: fp, label: [x, y], how: '이름 위치에 면적만큼(추정)' }); }
    else res.items.push({ name: b.name, kind: 'annex', pts: null, area: null, target: fp, how: '배치도에서 이름을 찾지 못함' });
  }
  // 부지(증축·예정·여유 부지 등): 이름 글자를 감싸는 가장 작은 큰 고리
  for (const t of texts) {
    const s = sq(t.t); if (!/부지$/.test(s) || s.length > 8 || !inLot([t.x, t.y])) continue;
    if (res.items.some(it => it.kind === 'reserve' && Math.hypot(it.label[0] - t.x, it.label[1] - t.y) < 5000)) continue;
    const c = encl([t.x, t.y], 300, (ov && ov.site || 1e6) * 0.8);
    res.items.push({ name: s, kind: 'reserve', pts: c[0] ? c[0].pts : null, area: c[0] ? c[0].a : null, label: [t.x, t.y], how: c[0] ? '배치도 선' : '경계를 찾지 못함' });
  }
  // 레벨 표기(F.H.·FL·EL·GL·SL): 대지 안팎 모두 모음(동 바닥 레벨·부지 단차 판단용)
  res.levels = texts.map(t => { const m = String(t.t).match(LV); if (!m) return null; const v = parseFloat(m[2].replace(/[\s,±]/g, '').replace(',', '.')); if (!isFinite(v)) return null;
    return { k: m[1].replace(/[.\s]/g, '').toUpperCase(), v, t: String(t.t).trim(), x: t.x, y: t.y, inLot: inLot([t.x, t.y]) }; }).filter(Boolean);
  // 주차: 글자만 모음(구획 선은 다음 단계)
  res.parking = texts.filter(t => /주차/.test(t.t) && /\d+\s*대/.test(t.t) && inLot([t.x, t.y])).map(t => ({ t: t.t, x: t.x, y: t.y, n: numOf(t.t.replace(/^[^\d]*/, '')) }));
  // 연결통로(설계개요 비고): 두 동 사이 틈을 가로지르는 평행선 한 쌍을 찾고, 없으면 마주 보는 구간 가운데에 추정
  res.bridges = [];
  const placed = extra.placed || [];
  const findB = k => placed.find(p => sq(p.name).startsWith(sq(k)) || sq(k).startsWith(sq(p.name).replace(/동$/, '')));
  for (const L of (ov && ov.links) || []) {
    const A = findB(L.a), B = findB(L.b), r = { a: A ? A.name : L.a, b: B ? B.name : L.b, area: L.area, pts: null, how: '' };
    if (!A || !B) { r.how = '제외: 동 이름을 맞추지 못함'; res.bridges.push(r); continue; }
    const bb = P => { const q = P.flat(); const xs = q.map(v => v[0]), ys = q.map(v => v[1]); return [Math.min(...xs), Math.min(...ys), Math.max(...xs), Math.max(...ys)]; };
    const a = bb(A.polys), c = bb(B.polys);
    const ox = [Math.max(a[0], c[0]), Math.min(a[2], c[2])], oy = [Math.max(a[1], c[1]), Math.min(a[3], c[3])];
    let dir = null, g0, g1, o0, o1;
    if (ox[1] - ox[0] > 2000) { dir = 'y'; if (a[3] <= c[1] + 500) { g0 = a[3]; g1 = c[1]; } else { g0 = c[3]; g1 = a[1]; } [o0, o1] = ox; }
    else if (oy[1] - oy[0] > 2000) { dir = 'x'; if (a[2] <= c[0] + 500) { g0 = a[2]; g1 = c[0]; } else { g0 = c[2]; g1 = a[0]; } [o0, o1] = oy; }
    const gap = dir ? g1 - g0 : 0;
    if (!dir || gap < 800 || gap > 40000) { r.how = !dir ? '제외: 두 동이 마주 보지 않음' : gap < 800 ? '제외: 두 동이 붙어 있어 통로 위치를 알 수 없음' : '제외: 두 동 사이가 너무 멂'; res.bridges.push(r); continue; }
    const w = L.area * 1e6 / gap;
    if (w < 1500 || w > 12000) { r.how = `제외: 계산 폭 ${(w / 1000).toFixed(1)}m가 통로로 보기 어려움`; res.bridges.push(r); continue; }
    // 틈을 가로지르는 선(방향이 틈 방향, 길이 ≈ 틈)
    const S = flat.seg, cand = [];
    for (let i = 0; i < flat.segL.length; i++) {
      if (skip && skip.test(flat.layerNames[flat.segL[i]])) continue;
      const x0 = S[i * 4], y0 = S[i * 4 + 1], x1 = S[i * 4 + 2], y1 = S[i * 4 + 3];
      if (dir === 'y') { if (Math.abs(x1 - x0) > 100) continue; const lo = Math.min(y0, y1), hi = Math.max(y0, y1); if (lo > g0 + 600 || hi < g1 - 600 || x0 < o0 || x0 > o1) continue; cand.push(x0); }
      else { if (Math.abs(y1 - y0) > 100) continue; const lo = Math.min(x0, x1), hi = Math.max(x0, x1); if (lo > g0 + 600 || hi < g1 - 600 || y0 < o0 || y0 > o1) continue; cand.push(y0); }
    }
    const u = [...new Set(cand.map(v => Math.round(v / 50) * 50))].sort((p, q) => p - q);
    let pair = null; for (let i = 0; i < u.length; i++) for (let j = i + 1; j < u.length; j++) { const d = u[j] - u[i]; if (d < w * 0.5 || d > w * 2) continue; if (!pair || Math.abs(d - w) < Math.abs(pair[1] - pair[0] - w)) pair = [u[i], u[j]]; }
    const [p0, p1] = pair || [(o0 + o1) / 2 - w / 2, (o0 + o1) / 2 + w / 2];
    r.pts = dir === 'y' ? [[p0, g0], [p1, g0], [p1, g1], [p0, g1]] : [[g0, p0], [g1, p0], [g1, p1], [g0, p1]];
    r.how = pair ? '배치도 선(통로 양쪽 벽)' : '추정: 마주 보는 구간 가운데(폭 = 면적 ÷ 틈)';
    r.w = (pair ? p1 - p0 : w) / 1000; r.len = gap / 1000;
    res.bridges.push(r);
  }
  // 동 외곽(배치도에 그려진 선): 동 이름을 감싸고 면적이 개요 건축면적에 가까운 고리
  for (const b of (ov && ov.bldgs || []).filter(b => b.kind === 'main')) {
    const fp = b.fp || b.floors['1F']; const T = texts.filter(t => sq(t.t) === sq(b.name) && inLot([t.x, t.y]));
    let best = null; for (const t of T) { const c = encl([t.x, t.y], fp * 0.7, fp * 1.4).sort((p, r) => Math.abs(p.a - fp) - Math.abs(r.a - fp))[0]; if (c && (!best || Math.abs(c.a - fp) < Math.abs(best.a - fp))) best = c; }
    res.bldgFp.push({ name: b.name, pts: best ? best.pts : null, area: best ? best.a : null, target: fp });
  }
  return res;
}
// 방위: 배치도의 방위 기호(이름에 compas·north·방위) 회전값 → 북쪽 방향(도, +x에서 반시계)
export function northOf(ix) {
  const re = /compas|north|n[-_ ]?arrow|방위|방향표/i;
  for (const e of ix.db.entities || []) if (e.type === 'INSERT' && re.test(e.name || '')) { const r = (e.rotation || 0) * 180 / Math.PI; return { deg: ((90 + r) % 360 + 360) % 360, src: e.name }; }
  return null;
}
