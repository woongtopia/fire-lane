# 베이스라인 `20260824-pre-nreg`

**지우지 마라. 재생성 불가다.**

이 스냅샷의 고정 이유: verdict 가 wnt(시도표본) 대신 nreg(유효표본) 를 받도록 고치기 직전(`meta.json`의 `note`).

아래 원본 소실 설명은 `20260814-ngii-ngi20` 베이스라인에 해당한다. 구 원본(국토정보플랫폼 NGI 20도엽 2020·2022)이 2026-08-15 전량 재취득으로 소실됐다.

```
세그먼트   1101
판정      clear 400 · needs_cv 190 · blocked 159 · unknown 352
총연장     48,580m
동명동     416
소방서대조  절대편차 합 7.24m (7구간, 적합값)
```

## 대조

```bash
uv run python tools/baseline.py diff 20260824-pre-nreg
```

새 원본으로 파이프라인을 돌린 뒤 실행하면 구간이 어떻게 갈렸는지 나온다.
숫자가 바뀌는 것 자체는 정상이다. **바뀐 이유를 말할 수 있어야 한다.**

## 주의

- width_verified 전건 false. 레이저 실측 전이다
- nfa_compare 는 검증이 아니라 적합(fit)이다
- ngii1k 는 ingest 에서 FAIL 이었고 gpkg 는 손으로 돌려 만든 것이다(`20260814-ngii-ngi20` 베이스라인에 해당)
