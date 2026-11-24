# GCTV105 ECS 웹 패키지와 보관 시나리오 9개 재검증

2026-11-24 · Codex · 진단 · 튜닝용 · KPI 없음. 관련 PR은 [#516](https://github.com/woongtopia/fire-lane/pull/516)이다.

## 입력과 기대값

이 절과 실험 대장 행은 새 패키지 비교 전에 작성했다. dev 변경을 합친 PR 커밋 `951352c1d846b4ffa3c1243abd9f9fec09869fce`의 Windows ECS 웹 패키지를 `python infra/ecs/build/prepare.py --component web --commit <전체 SHA> --output <새 폴더>`로 만든다. 최종 변환기 커밋의 재검증 결과와 구분한다.

- 입력은 11/23 진단 때 보관한 기존 시나리오 12~20의 원본 JSON 9개다. 실행 전 원본 파일 9개의 SHA-256을 당시 개별 결과와 대조했고, 배치 합계는 1,789개다. 운영 저장본과 사용자 파일은 이 실험에서 수정하지 않는다.
- 기대하는 장면 지문은 기존 ECS 릴리스 기준 `661db4260f25c117a175fb864d1a7f56be46de6d18e069155abd8dfba5b2093c`다. Windows에서 만든 패키지의 장면 파일을 로컬 HTTP로 제공한다.
- 공식 변환기 `node tools/migrate_scene_scenario.mjs --input <원본> --output <사본> --report <보고서> --base-url <로컬 패키지 주소>`로 9건을 검증한다. 모두 `migrated`이고 사본은 장면 지문 한 필드만 달라야 한다. 배치·가상 CCTV·장애·선택·환경·시점·패널·저장 시각을 보존하고 출력 해시가 변환 보고서와 일치해야 한다. 각 사본을 다시 입력하면 `already_current`이고 새 파일이 없어야 한다.
- 로컬 브라우저에서의 파일 복원을 별도로 확인할 수 있으면 결과와 실행 환경을 기록한다. 운영 등록·배포와 분리한다.
