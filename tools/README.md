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

비교 항목은 체크리스트(✓·⚠·✕와 근거 문장), 동별 층 구성(이름·평면·바닥 높이·층고), 지붕(층별 면적), 배치(맞춤 여부·방법·점수), 파일 역할, 페이지 오류, 걸린 시간입니다.
