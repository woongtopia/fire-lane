# EXP-20261027-01 — #342 공통 사진 API 기반 3D 사진 → GIS 끝까지 1회 실행

- 날짜: 2026-10-27 오전. 담당: 지혜(marscoolcat). 종류: 진단, 튜닝용, KPI 없음.
- 목적: 3D 통합 화면에서 촬영한 가상 사진 1장이 공통 사진 API(서버)를 거쳐 GIS 공유 모드까지 끝까지 흐르는지 점검한다. 점검용 실행이며 KPI 측정·실측 정확도·현장 통행 검증이 아니다.
- 실행 전 기대값: 정상 배치 → 통행 가능(초록). 정답출처 없음(기하계산·실측 정답 없음).

## 환경

- 로컬 PC, Docker Compose.
  - db: postgres 18.6, 새 볼륨, 마이그레이션 `d4e5f6a7b8c9`, 도로 1290구간·차량 1종 적재.
  - api: `firelane-api-ai:local`, 로컬 폴더 저장. SegFormer-b0 모델 revision `a8df754056355c08d3d8c9c4f5b5988e4bd2f676`, safetensors SHA-256 `1ed65f56d8c76fc7e11988ed5b7b4302e1c78706ea86583a54c1c9e07133c1d5` 확인.
  - web: nginx `127.0.0.1:8080`, 3D 촬영 overlay.
- `serve.py --scene3d` 8011, GIS 공유 모드 `serve.py` 8010(simulation).
- 코드: `part/nav` `8404ab17`(origin/dev `f15f0967` 병합).
- 토큰: 이 PC에서 발급한 `local-marscoolcat`(reviewer). 값은 기록하지 않는다.

## 입력

- 3D 통합 화면에서 GCTV 4(`gis-cctv-site-56`, GIS ID `CCTV-3e3901698cac531b95efc23c717fac6a`) 방향 4-3(남쪽·백서로 181.3°) 정상 배치(장애물·차량 없음, 낮, 맑음) 촬영.
- 원본 파일: `C:\Users\aica_\Virtual_Environment_Image\GCTV4\GCTV4-3_0002.png`, `GCTV4-3_0002_road_mask.png`, `GCTV4-3_0002.json`. 이 폴더에 `EXP-20261027-01-` 접두어로 복사했다.
- 분석 도로: `DM-193325-283628-1GLE`(백서로 159-239, 기준 폭 6.77m).
- 시나리오 `scn-normal-01`, 장면 버전 `capture-20261027010805570`, 설정 `cfg-segformer-b0-corridor-v1`, 차량 `vehicle-midsize-pumper-team-v1`(2.50m), privacy_review_ref `simulation-test`, 데이터셋 `simulation`.

## 서버 결과

- `POST /photos` 201 → `photo-578ddd985db043bb9d18a56bfa96a0e4` (version 1, captured_at `2026-10-27T01:08:05.570Z`).
- `POST /analysis-jobs` 202 → `job-11577f2e1aa8494788d84c2cad6725fb`, 3D 실행 ID `3d-run-61cb5adc-aceb-4ba0-be37-bbeb8b00fbe1`, 서버 로그 `event=analysis_job outcome=estimated`, POST 소요 6782.5ms.
- `GET /roads/status`: version 1, observation_state `current`, ai_color `green`, raw_free_width_m 4.96824728, free_width_m 4.66824728, effective_passability `passable`, analysis_result_id `analysis-ce49e75daa834afb836faeff794d431d`.
- health: api/db/storage/model ready, worker unknown(503, 기대 결과).

## GIS 결과

- 공유 모드(mode shared, dataset simulation): "AI 사진 결과 1구간 · 폭 여유 있음 1". 구간 demo_verdict `clear`, demo_reason "공통 API 게시 상태 · 가상 사진 · 중형펌프차", demo_width_source `shared`.
- CCTV 56 사진 창에 가상 사진 표시(AI 원본: 초록).
- 경로: 출발 동부소방서(자동), 도착을 해당 구간 위 지도 클릭(126.92676, 35.14899)으로 두면 1.39 km·38구간·초록길 1%·폭 여유 있음 1. 경로 마지막 구간이 `DM-193325-283628-1GLE`.
- 사진 창에서 "통행 불가"(사유 주차 차량) → 경로 1.58 km·31구간 "골목 입구까지 경로", 구간 제외(+0.19 km). "통행 가능" → 1.39 km·38구간으로 재계산.
- GIS 경로 차량은 펌프차(중형) 2.41m(브라우저 계산), 서버 게시 차량은 2.50m.

## 특이사항·실패 목록

1. 도착지를 #346 후보 A(백서로224번길 8-8)·B(장동로43번길 11)·백서로 219로 두면 GIS 브라우저 경로가 CCTV 56 구간을 지나지 않아(장동로 경유) 초록길 0%였다. CONNECT §5.1의 서버 엔진 정적 확인(A·B 모두 56 통과)과 다르며 원인 미확인.
2. Docker Desktop이 `%LOCALAPPDATA%\FireLane` 아래 파일을 컨테이너에 보여주지 못해 사진 저장·모델 폴더를 `C:\Users\aica_\FireLane\`로 옮겨 실행(README 기본 경로와 다름).
3. 새 DB에는 `tools/db_bootstrap.py`를 먼저 돌려야 alembic이 연결됐다(README 로컬 시연 순서에 없음).
4. 옛 #335 마이그레이션이 적용된 10/23 DB는 dev 마이그레이션과 충돌해 백업 후 볼륨을 새로 만들었다.
5. 3D 화면의 토큰은 사람이 직접 붙여넣었다.
- 실측 정확도·현장 통행은 미검증이며 가상 사진 1장의 점검용 실행이다.

## 이 폴더의 파일

| 파일 | 내용 |
| --- | --- |
| `EXP-20261027-01-GCTV4-3_0002.png` | 3D 촬영 원본 사진(1920x1080) |
| `EXP-20261027-01-GCTV4-3_0002_road_mask.png` | 3D 도로 마스크 |
| `EXP-20261027-01-GCTV4-3_0002.json` | 3D 촬영 조건 JSON(experiment_manifest 포함) |
| `EXP-20261027-01-photos-CCTV-3e3901698cac531b95efc23c717fac6a.json` | `GET /photos` 응답(등록 사진 목록) |
| `EXP-20261027-01-roads-status-DM-193325-283628-1GLE.json` | `GET /roads/status` 응답(분석 결과) |
| `EXP-20261027-01-api-log-excerpt.txt` | api 컨테이너 로그 발췌(토큰 원문 없음 확인) |
| `EXP-20261027-01-scene3d-analysis-result.jpg` | 3D 화면 분석 결과 캡처 |
| `EXP-20261027-01-gis-photo-window-cctv56.jpg` | GIS CCTV 56 사진 창 캡처 |
| `EXP-20261027-01-gis-route-after-blocked.jpg` | "통행 불가" 수동 판정 뒤 경로 캡처 |
| `EXP-20261027-01-gis-route-after-passable.jpg` | "통행 가능" 복귀 뒤 경로 캡처 |
