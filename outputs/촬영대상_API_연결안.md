# 도착지 촬영 대상 API 연결 초안

2026-10-29 · 진욱·지혜 전달용. **서버 접점은 10/30 dev `2dd8a514`와 DB head `bf8dfba43a6e`로 EC2에 반영했다. 실제 GIS·3D 촬영 회차 연결 검수는 남아 있으며 아래 예시 JSON은 화면 개발용이다.** 상세 정본은 [09 API 명세서 §2.2](09_API명세서.md#destination-capture-contract), 연결 순서는 [CONNECT §5.3](../docs/CONNECT.md#destination-capture-flow)이다.

목표는 **GIS 도착지 선택 → 반경 150m CCTV의 방향별 촬영 → 공통 사진·분석 API → 사진창·도로색·경로 갱신**이다. 첫 연결은 simulation의 활성 시나리오 하나와 촬영 담당 3D 탭 하나로 확인한다. real은 등록된 현장 사진을 사용한다.

## 주소와 요청

기존 팀 서버의 `/api/v1` 아래에 둔다. 모든 호출에 기존 Bearer 토큰과 `X-Dataset-Id: simulation`, POST·PUT에 `Idempotency-Key`를 붙인다.

| 요청 | 역할 |
| --- | --- |
| `POST /capture-requests` | GIS가 한 차례 촬영할 CCTV 목록 접수 |
| `GET /capture-requests?executor_tab_id=…&status=pending` | 지정 3D 탭이 대기 요청 조회 |
| `GET /capture-requests/{id}` | GIS가 해당 요청의 진행·사진·분석 결과 조회 |
| `PUT /capture-requests/{id}` | 3D가 시작·진행·완료 보고, GIS가 취소 |

POST 예시의 좌표와 CCTV·시나리오·탭 ID는 설명용이다. 실제 선택 차량·분석 설정은 기존 catalog와 맞춘다.

2026-11-10 [#436](https://github.com/woongtopia/fire-lane/issues/436) 기준으로 새 촬영·분석 설정은 SegFormer 단독 `cfg-segformer-b2-corridor-v1`이다. DaCUP 설정은 catalog에서 제외하고 새 접수는 422 `invalid_input`으로 거절한다. 기존 설정 ID와 저장된 분석 결과·근거 조회는 보존한다.

```json
{
  "context_id": "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
  "executor_tab_id": "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb",
  "scenario_id": "scn-example-001",
  "destination": {"lon": 126.926858, "lat": 35.147772},
  "radius_m": 150,
  "camera_ids": ["CCTV-example-001", "CCTV-example-002"],
  "vehicle_profile_id": "vehicle-midsize-pumper-team-v1",
  "config_id": "cfg-segformer-b2-corridor-v1"
}
```

접수 성공은 `201`이며, 본문은 다음과 같다.

```json
{
  "capture_request_id": "capture-request-example-001",
  "context_id": "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
  "status": "pending",
  "version": 1,
  "status_path": "/api/v1/capture-requests/capture-request-example-001"
}
```

GIS가 도착지에서 **직선거리 150m 안의 CCTV 지점**을 고른다. 서버는 `radius_m`이 150인지, CCTV가 대장에 있는지만 확인하고 반경을 다시 계산하지 않는다. 3D는 기존 CCTV→촬영 방향→도로 대응으로 각 방향을 한 장씩 찍는다. CCTV 하나가 여러 사진이 될 수 있으며, 장면 범위 밖·연결 도로 없음·촬영 실패는 사유를 보고한다.

## 경로 도로만 찍기 (2026-11-05, 이슈 #416)

서버에 선택 필드 `road_segment_ids`를 더했다(09 §2.2, DECISIONS §418). 보내지 않으면 위 방식 그대로다.

1. GIS는 도착지 150m 안 CCTV를 지정하고, 안내 경로가 반경 안에서 지나는 도로와 이번 출동에서 첫 불가로 임시 제외하거나 차단한 도로를 매 회차 `road_segment_ids`에 담는다. 우회 후에도 차단 도로를 다시 확인하며, 경로가 사라졌을 때도 차단 도로만 요청할 수 있다. 경로 도로가 묶음의 앞자리를 쓴다. [이슈 #448](https://github.com/woongtopia/fire-lane/issues/448)
2. **진욱:** 회차에 `road_segment_ids`가 있으면 요청 CCTV의 방향 중 그 도로를 찍는 방향만 촬영·분석한다. 그런 방향이 없는 CCTV는 방향·도로가 null인 실패 항목 하나(`reason_code: "no_requested_road"`)로 보고한다.
3. 서버는 목록 밖 도로를 찍은 방향 보고를 422로 거절한다. 어느 방향이 어느 도로인지는 3D 대응표가 정한다.
4. **연결 순서는 진욱(2번) 먼저, 지혜(1번) 나중이다.** 3D가 거르기 전에 GIS가 도로 목록을 보내면 3D가 모든 방향을 수령 보고해 422로 막힌다.

```json
{
  "camera_ids": ["CCTV-example-001"],
  "road_segment_ids": ["DM-example-001", "DM-example-002"]
}
```

위 예시는 POST 본문 중 바뀐 두 필드만 보인 것이다.

## 담당과 완료 기준

| 담당 | 연결할 일 |
| --- | --- |
| 지혜 | 대상 선정·POST·반복 관리. 현재 `context_id`의 사진과 결과만 표시하고 도로색·경로 갱신. 변경·종료 시 기존 요청 취소 |
| 진욱 | 지정 탭·시나리오의 요청 확보. 방향별 촬영 후 기존 `/photos` 등록, 사진 ID 우선 보고, 기존 분석 흐름 연결 및 대상별 진행·결과 보고 |
| 재웅 | 위 네 접점과 인증·버전·상태·만료 처리(10/30 dev·EC2 반영, 전체 연결 검수 별도). 진욱·지혜와 탭 연결 방식 확정, 수령 120초·처리 600초 기본값 실측 뒤 조정 |
| 가연 | 사진 내용 비교와 유효한 성공 결과 재사용. 변경·비교 불가·분석 실패 구분 및 원본 분석 출처 연결 |

## 반복과 사진 표시

- 한 요청은 촬영 한 회차다. GIS는 **15초 시험 간격**으로 다음 회차를 요청하되 이전 회차가 진행 중이면 건너뛴다. 15초는 분석·경로 표시 완료시간 보장이 아니다.
- 이전에 분석한 도로도 후속 회차에서 다시 촬영할 수 있다. 새 사진의 변화 여부에 따라 재사용하거나 분석하며, 신고 판단의 유지·재확인 조건은 그대로다.
- 사진 등록 뒤 `photo_id`를 먼저 보고해 분석 중이거나 실패해도 받은 사진을 표시한다. 결과에는 CCTV·방향·도로·실제 촬영 시각·장면 버전을 연결한다.
- ID가 달라도 내용과 적용 조건이 같고 이전 성공 결과가 유효하면 `analysis_status: "reused"`로 보고한다. `photo_id`는 이번 사진, `analysis_photo_id`는 실제 분석했던 사진이다. 변화·비교 불가·재사용할 성공 결과 없음은 분석하고, 사진 등록 중복 제거는 이 초안에 추가하지 않는다.
- 도착지·시나리오·차량·모드·분석 설정·촬영 탭을 바꾸면 새 `context_id`를 만든다. 기존 타이머를 멈추고 `PUT`에 `expected_version`과 `status: "cancelled"`를 보낸다. 취소 후 늦은 결과는 적용하지 않으며 이미 접수한 AI가 즉시 중단됐다고 표시하지 않는다.
- 같은 요청의 재시도는 같은 키·본문, 새 회차는 새 키를 쓴다. 각 사진의 분석용 `client_run_id`도 서로 구분한다. 일부 실패는 전체 성공으로 처리하지 않는다.

첫 확인은 **첫 사진·경로 → 장애물 추가 → 재촬영·분석 → 우회 또는 경로 없음**이다. 변화 없는 사진 표시, 실패 사유, 도착지 변경 뒤 이전 결과 제외도 함께 확인한다. `/roads/status?scenario_id=…` 조회는 지원하지만 현재 촬영 회차의 계보 확인을 대신하지 않으므로, 현재 요청의 분석 출처와 일치하는 결과만 소비한다.

같은 회차에서 여러 CCTV·방향이 같은 도로를 분석하면 **더 나쁜 결과**를 쓴다(2026-11-05, DECISIONS §418). 하나라도 빨강이면 빨강, 빨강 없이 하나라도 실패·대기·근거 불일치면 미확인, 모두 초록·노랑이면 차감 후 폭이 가장 좁은 쪽의 색이다. 근거 사진은 모두 표시한다. 이 GIS 합성은 [#430](https://github.com/woongtopia/fire-lane/pull/430)으로 구현됐다. [#416](https://github.com/woongtopia/fire-lane/issues/416)의 남은 연결은 `road_segment_ids`를 GIS의 실제 요청과 3D 방향 필터에 적용하고 전체 촬영 흐름을 확인하는 일이다.
