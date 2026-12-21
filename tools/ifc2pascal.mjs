// IFC → Pascal 장면 JSON (Pascal 편집기 [Settings] → [Load build]로 불러옴)
// 도면 자료를 밖으로 보내지 않고 PC 안에서만 변환합니다. 변환기: @pascal-app/ifc-converter(MIT), web-ifc(MPL-2.0)
// 쓰는 법: node tools/ifc2pascal.mjs "받은파일.ifc 또는 받은 zip" [저장할파일.json]
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { createRequire } from 'node:module';

const here = path.dirname(fileURLToPath(import.meta.url));
const req = createRequire(path.join(here, 'package.json'));
const [inp, outArg] = process.argv.slice(2);
if (!inp) { console.log('쓰는 법: node tools/ifc2pascal.mjs "받은파일.ifc" [저장할파일.json]'); process.exit(1); }
const out = outArg || inp.replace(/\.(ifc|zip)$/i, '') + '.pascal.json';
// 사이트 zip(압축 없는 STORE)이면 안의 .ifc를 바로 꺼냄
function ifcBytes(f) {
  const b = fs.readFileSync(f); if (!/\.zip$/i.test(f)) return new Uint8Array(b);
  for (let o = 0; o + 30 < b.length && b.readUInt32LE(o) === 0x04034b50;) {
    const size = b.readUInt32LE(o + 18), nl = b.readUInt16LE(o + 26), xl = b.readUInt16LE(o + 28), name = b.toString('utf8', o + 30, o + 30 + nl), d = o + 30 + nl + xl;
    if (/\.ifc$/i.test(name)) { console.log('zip 안의 ' + name + ' 을 씁니다'); return new Uint8Array(b.subarray(d, d + size)); }
    o = d + size;
  }
  console.log('zip 안에 .ifc가 없습니다'); process.exit(1);
}

// 변환기 패키지는 확장자 없는 import를 써서 Node가 바로 못 읽음 → esbuild로 한 파일로 묶어 tools/node_modules 안에 두고 불러옴(web-ifc를 거기서 찾음)
let esbuild; try { esbuild = req('esbuild'); } catch (e) { console.log('먼저 tools 폴더에서 npm install 을 한 번 실행하세요.'); process.exit(1); }
const entry = req.resolve('@pascal-app/ifc-converter');
const tmp = path.join(here, 'node_modules', `.ifc2pascal-${process.pid}.mjs`);
await esbuild.build({ entryPoints: [entry], bundle: true, platform: 'node', format: 'esm', outfile: tmp, external: ['web-ifc'], logLevel: 'error' });
const wasmPath = path.join(here, 'node_modules', 'web-ifc') + path.sep;
const t0 = Date.now();
try {
  const { convertIfcToPascal } = await import(pathToFileURL(tmp).href);
  const scene = await convertIfcToPascal(ifcBytes(inp), () => { }, { wasmPath });
  fs.writeFileSync(out, JSON.stringify(scene));
  const t = {}; for (const n of Object.values(scene.nodes)) t[n.type] = (t[n.type] || 0) + 1;
  console.log(`완료 ${((Date.now() - t0) / 1000).toFixed(0)}초 → ${out}`);
  console.log(`층 ${t.level || 0} · 벽 ${t.wall || 0} · 바닥판 ${t.slab || 0} · 기둥 ${t.column || 0} · 모양만 가져온 것(편집 불가) ${t['imported-mesh'] || 0}`);
  // 동별 층(층고)과 층마다 지붕 수: 화면에서 빠진 것이 있을 때 원인 찾기용(이름·숫자만)
  const N = scene.nodes, kids = id => Object.values(N).filter(x => x.parentId === id);
  for (const b of Object.values(N).filter(x => x.type === 'building')) console.log(`· ${b.name}: ` + kids(b.id).filter(x => x.type === 'level').map(l => { const r = kids(l.id).filter(x => /지붕|ROOF/i.test(x.name + (x.metadata && x.metadata.predefinedType))).length; return `${l.name} ${(+l.height).toFixed(1)}m${r ? ` 지붕${r}` : ''}`; }).join(' · '));
} finally { try { fs.unlinkSync(tmp); } catch (e) { } }
