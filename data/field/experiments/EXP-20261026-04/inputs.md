# EXP-20261026-04 — #346 시험 구간 후보의 정적 연결 확인

- 날짜: 2026-10-26. 담당: 지혜 파트 Codex. 종류: 진단, 튜닝용, KPI 없음.
- 목적: 현행 GIS 도로망에서 출발·도착 후보와 차단 구간이 정상·우회·경로 없음의 시험 구성에 적합한지 확인한다. 팀의 최종 구간 확정이나 독립 KPI 평가가 아니다.
- 입력 코드: `part/nav`의 `f476d431` 기반. 실제 전체 SHA와 입력 파일 해시는 결과 JSON에 기록한다.
- 자료: `web/data/segments.geojson`, `web/data/_manifest.json`, `web/data/cctv.geojson`, `scene3d/cctv/generated/cameras.json`, `web/demo-photo-sites.json`, `web/demo-road-photos.json`, `web/data/stations.geojson`.
- 실행 환경: `FIRE_LANE_DATA=C:\fire-lane-data` 존재 확인. 이번 실행은 발행된 저장소 GIS 자료만 읽으며 DB·사진 분석·원천 데이터 재생성은 하지 않는다.
- 기존 코드 재사용: `tools/db_load_roads.py`의 `build_network()`로 같은 RN 노드와 구간을 읽고, `firelane_api.navigation_engine.calculate_route()`로 계산한다. 연결/탐색 알고리즘을 새로 만들지 않는다.
- 차량 식별자: `vehicle-midsize-pumper-team-v1`. 이번 진단에서는 차량폭으로 상태를 새로 판정하지 않는다. 미관측 도로는 `no_observation`·폭 null·색 null·`review_required`(회색 비용 5)를 유지하고, 아래 차단 구간만 명시적 시험 상태 `impassable`로 입력한다. 실제 통행 가능이나 실제 관측을 뜻하지 않는다.
- 출발: 동부소방서 최근접 도로 노드 `RN-1922625-2842561`.
- 도착 A: `RN-1933350-2834914`(백서로224번길 안쪽).
- 도착 B: `RN-1933245-2836114`(장동로43번길 앞).
- 사전 기대의 출처: GitHub #346 본문의 재웅 초안. 아래 조건은 실행 전에 작성했으며 거리와 전체 도로 ID 순서는 관찰값으로 남긴다.

| 사례 | 시험 차단 도로 | 실행 전 기대값 |
| --- | --- | --- |
| A-normal | 없음 | A까지 경로가 있고 `DM-193325-283628-1GLE`(CCTV56)와 `DM-193327-283490-U9HZ`(CCTV54 종단)를 포함한다 |
| A-detour | `DM-193325-283628-1GLE` | A까지 경로가 있고 차단 도로를 제외한다. A-normal보다 길다 |
| A-unreachable | `DM-193327-283490-U9HZ` | 정상 계산으로 `unreachable`·`no_passable_route`를 반환한다 |
| B-normal | 없음 | B까지 경로가 있고 `DM-193325-283628-1GLE`를 포함한다 |
| B-detour | `DM-193325-283628-1GLE` | B까지 경로가 있고 차단 도로를 제외한다. B-normal보다 길다 |

AI 사진을 쓰지 않으며 photo_id도 없다. 폭·색의 정답, 3D 장애물 배치, 현장 사진의 평소/주차됨 세트, 두 PC 일치는 이 진단으로 확인하지 않는다. 1.90m 차량의 실제 폭별 기대 경로는 독립 폭 정답과 API 지원이 준비된 뒤 별도 실행한다.

## 실행과 보유 자료 확인

- 실행: 저장소 루트에서 `.\.venv\Scripts\python.exe -X utf8 data/field/experiments/EXP-20261026-04/run.py`. `run.py`는 이번 결과를 덮어쓰지 않으며 재실험에는 새 실험 ID를 사용한다.
- 결과: 사전 기대 조건 5개 모두 일치. A 정상 1,536.3m, 56 차단 우회 1,598.4m, A 종단 차단은 `completed/unreachable/no_passable_route`. B 정상 1,397.2m, 56 차단 우회 1,706.5m. 전체 경로 순서·방향·입력 해시는 같은 폴더의 `EXP-20261026-04-results.json`에 있다.
- 자료 존재: 현장 사진 7장과 GIS/3D 카메라 4개의 ID·경위도 대응을 확인했다. 7장은 촬영 방향·구도가 다른 기존 자료이며 평소/주차됨 두 상태 세트로 확정하지 않았다.
- 환경 존재: 저장소 `.venv/Scripts/python.exe`, 사용자 로컬의 Python 3.12 실행 파일 및 `AppData/Local/FireLane/models/segformer-b0-cityscapes`의 `config.json`, `preprocessor_config.json`, `model.safetensors`가 있다. 모델 해시·AI 의존성·DaCUP·실제 분석·DB/컨테이너 상태는 이번 진단에서 확인하지 않았다. 샌드박스의 `LOCALAPPDATA` 기본 경로는 사용자 실제 모델 경로와 달라 직접 확인한 사용자 경로를 사용했다.
- 기존 3D `EXP-20261026-03`은 PNG를 당시 실행 PC에 보존했다고 기록한다. 현재 폴더의 JSON만으로 #346 정상/우회/종단 차단의 사진·독립 정답·두 PC 검증이 준비됐다고 판단하지 않는다.
