# 회귀 시험 (tools/regress.mjs)

고친 뒤 결과가 흔들리지 않았는지, 실제 사이트를 헤드리스 크롬으로 돌려 확인합니다.
화면과 같은 결과(체크리스트, 동별 층 구성, 배치, 지붕)를 JSON으로 뽑아 기준과 비교합니다.

**도면과 결과 JSON은 저장소에 올리지 않습니다.** 결과는 `regress-results/`에 저장되며 `.gitignore`로 막혀 있습니다.

## 처음 한 번

```bash
cd tools
npm install
npx playwright install chromium
```

## 쓰는 법

1. 고치기 전 기준 저장 (현장마다 한 번)

```bash
node tools/regress.mjs "D:/도면/현장A" --save
```

2. 고친 뒤 비교: 다른 곳만 보여 주고, 다르면 종료 코드 1

```bash
node tools/regress.mjs "D:/도면/현장A"
```

- `--out <파일>`: 결과 파일 위치를 직접 지정합니다. 기본값은 `regress-results/<폴더 이름>.json`입니다.
- `--show`: 브라우저 창을 띄워 진행을 봅니다.
- `--timeout <초>`: 기본 600초입니다.
- `--no-shot`: 그림을 저장하지 않습니다.
- `--live`: 진행 상태(1분마다)와 페이지 오류를 바로 출력합니다. 큰 도면 세트가 멈춘 것처럼 보일 때 씁니다.
- `--dump <파일>`: 평면 조각마다 제목·범위·바닥 면적·동 이름과 층 구성을 저장합니다(층 묶음 원인 찾기용, 저장소에 넣지 않음).

결과 파일 옆에 그림(PNG)도 저장합니다. 이 그림도 도면에서 나온 것이므로 저장소에 올리지 않습니다.

- `<이름>-3d.png`: 3D 전체를 남동쪽 위에서 본 그림
- `<이름>-B2.png` 등: 지하층마다 그 층 바닥 위 1.2m에서 수평으로 잘라 위에서 본 그림. 잘린 구조벽(빨강) 바깥선과 바닥판(파랑)이 맞는지 봅니다.

비교 항목은 체크리스트(✓·⚠·✕와 근거 문장), 동별 층 구성(이름·평면·바닥 높이·층고), 층별 바닥 면적(0.5㎡ 넘게 바뀐 층), 지붕(층별 면적), 배치(맞춤 여부·방법·점수), 파일 역할, 페이지 오류, 걸린 시간입니다.

# IFC를 Pascal 편집기에서 열기 (tools/ifc2pascal.mjs)

사이트에서 받은 `.ifc`를 [Pascal 편집기](https://github.com/pascalorg/editor)(MIT)가 읽는 장면 JSON으로 바꿉니다. 변환은 PC 안에서만 하고 도면 자료를 밖으로 보내지 않습니다.
(Pascal 웹 서비스의 IFC 가져오기는 로그인이 필요하고, 올린 파일을 서버에 남깁니다.)

1. 처음 한 번: 이 폴더에서 `npm install` (변환기 `@pascal-app/ifc-converter`, `web-ifc`, `esbuild`가 함께 깔림)
2. IFC 받기: 사이트에서 [스케치업 파일 받기], 또는 회귀 도구에 `--zip <파일>`을 붙이면 끝난 뒤 같은 zip을 저장
3. 변환: `node tools/ifc2pascal.mjs "받은파일.zip"` (zip 안의 .ifc를 바로 씀, .ifc를 줘도 됨) → 같은 폴더에 `받은파일.pascal.json`
4. 편집기 실행: `npx @pascal-app/cli editor` (Node 22.13 이상. Pascal은 macOS에서만 확인했다고 밝힘)
5. 편집기에서 새 프로젝트 → Settings → Save and load → **Load build** → json 고르기 → Ready to import 확인 → **Replace current scene**

알아 둘 것
- 구조벽·내벽은 대부분 Pascal 벽으로 들어오고, 얇고 짧은 조각은 '모양만 가져온 것(편집 불가)'으로 들어옵니다.
- 층고는 IFC에 함께 넣어 맨 위층(옥탑 등)도 실제 층고로 보입니다. 변환 끝에 동별 층·층고·지붕 수를 보여 줍니다.
- 벽 끝이 서로 붙지 않은 곳에 'Not joined' 표시가 뜹니다. 보기에는 영향이 없고, Pascal에서 벽을 끌어 고칠 때만 관계가 있습니다.
- 큰 현장(벽 수만 개)은 변환에 몇 분 걸립니다.
