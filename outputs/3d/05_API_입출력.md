# FireLane 공동 가상환경 API·입출력 명세서

> **검토 참고본 · 전체 팀 합의 미완료.** 2026-09-21 사용자 지시에 따라 미정으로 시작한다. 아래는 9월 18일 ZIP에 든 작성본이며, 원문의 ‘합의·확정’은 작성 당시 표현이다. 최종 정책 승인·구현·시험 통과로 해석하지 않는다. 현재 적용 방향과 미정은 [PRD](../../docs/PRD.md)와 [PLAN](../../docs/PLAN.md)을 함께 확인한다.

문서 ID VE-API-01 · v3.2 · 2026-09-18 · 공동 작성 대상: 백진욱·김재웅 · 같은 앱 계약 제안 / 검수 전

> 설명 요약: 진욱의 함수가 원자료·모델·장면·카메라·뷰어를 준비하고, 재웅의 함수가 같은 장면에서 차량을 조작한다. 둘이 초기화·좌표·자원 해제의 연결 순서를 공유하며 API를 위해 별도 서버를 만들 필요는 없다.

## 1. 적용 범위·호출 주체

**[합의]** 같은 저장소·같은 앱에서 진욱이 3D 공간·모델·고정 카메라·GIS 변환을 제공하고, 재웅이 UI와 실제 객체 추가·선택·이동·삭제 연결 코드를 구현한다. 첫 공동 연결은 2026-10-06, 가상환경 MVP 목표는 10-08이다. 대상은 백서로224번길 1-233으로 표시된 실제 구간이며, 정확한 GIS 레코드는 인수 때 연결한다. 선정 차량은 2020 스포티지 더 볼드 QL 기본형이다. 카탈로그 기준은 전장 4.485m·미러 제외 폭 1.855m·루프랙 제외 높이 1.635m이며, 조작용 size_m는 제작 후 측정한 미러 포함 모델 전체 치수다.

**[제안]** 아래 함수명·자료형·오류는 M0 개발을 위한 계약이다. 기존에 구현된 서비스라고 간주하지 않는다. 별도 HTTP URL·서버·인증·멱등 키·원격 요청 봉투·메시지 브로커를 요구하지 않는다. 앱의 편집기 인스턴스 하나가 직렬로 명령을 처리한다. 예상 가능한 실패는 Result로 반환하고, 예상하지 못한 렌더링 오류도 경계에서 잡아 APPLY_FAILED로 변환한다.

장면 패키지 읽기·mount·loadScene은 비동기이며, 모델 리소스를 미리 로드한 뒤 나머지 M0 호출은 동기로 처리한다. 아직 준비되지 않은 모델을 추가하려고 별도의 원격 작업을 접수하지 않는다. 사진·되돌리기·영속 저장·후보 비교·자동 반복은 M0 호출 목록에서 제외한다.

## 2. 공통 입출력과 상태

```typescript
type Result<T> = { ok: true; data: T }
  | { ok: false; error: ApiError };
type ApiError = {
  code: string; message: string;
  details?: { field?: string; object_id?: string; issues?: Issue[] };
};
type Issue = {
  code: string; message: string; severity: "ERROR" | "WARNING";
  field: string | null; related_object_ids: string[];
};
```

ID는 비어 있지 않은 string, Vec3는 `{x,y,z}` 유한 number이며 단위는 m다. 음수 위치는 허용한다. SizeM는 `{width,length,height}` 모두 양수다. 편집 데이터의 size_m에 미러 제외 제원 폭을 모델 전체 폭으로 대입하지 않는다. 카메라 yaw/pitch는 북쪽·수평 기준 도(deg), 장애물 `rotation_y_rad`는 +Y축 기준 라디안(rad)이다. M0 사용자는 둘 다 변경하지 않는다.

입출력 위치와 영역은 coordinate_contract의 공통 장면 좌표를 사용한다. 렌더러 부모 객체의 로컬 position은 부모 변환을 반영한 뒤 읽고 쓰며 공통 좌표로 오인하지 않는다. 영역 배열은 각각 면의 합집합이고 holes를 제외한다. 장애물의 미러 포함 전체 외곽을 지면에 투영한 범위가 edit_area 합집합과 road_area 합집합의 공통 영역 안에 있어야 한다.

| 반환 자료형 | 전체 구조·설명 |
| --- | --- |
| Obstacle | `{object_id,asset_id,type:"VEHICLE",object_role:"USER_ADDED_OBSTACLE",position_m:Vec3,rotation_y_rad:number,size_m:SizeM,editable:true}` |
| PlacementPreview | `{object_id:string,position_m:Vec3,valid:boolean,issues:Issue[]}`. 계산 성공과 배치 가능 여부를 구분 |
| DragSession | `{object_id:string,original_position_m:Vec3,preview:PlacementPreview}` |
| EditorState | `{scene_status,editor_mode,scene_id:string\|null,selected_object_id:string\|null,drag_session:DragSession\|null,last_error:ApiError\|null,issues:Issue[]}` |
| SceneSnapshot | `{schema_version:"ve-scene-3.0",scene:SceneDefinition,obstacles:Obstacle[]}`. 확정 장면만 담는 독립 사본 |

SceneDefinition·SceneBuildManifest·SceneRuntime을 포함한 모든 내부 필드는 **04 공동 데이터 정의서 §3~5**를 따른다. ScenePackage·Snapshot·편집 응답 같은 JSON 자료(DTO)는 깊은 사본으로 반환한다. mountScene이 반환하는 SceneRuntime은 예외로, 같은 앱 안의 실제 엔진 참조이며 복사·JSON 저장하지 않는다. HTMLElement도 메모리 입력이다. object_id→차량 인스턴스 레지스트리는 재웅이, 고정 객체·템플릿·지면 참조는 진욱이 관리한다.

### 2.1 상태와 동시 조작

| 상태 | 의미·허용 동작 |
| --- | --- |
| scene_status=LOADING | 앱 시작과 함께 자동 로드. 편집 불가. 진행 중 loadScene 재호출은 EDITOR_BUSY |
| scene_status=READY | 필수 기반·리소스와 공통 변환을 사용할 수 있음. 정책·카메라 설정 미확인은 issues로 별도 표시 |
| scene_status=ERROR | 로드 실패. 편집 불가, 오류 표시와 명시적 재로드 가능 |
| editor_mode=IDLE | 선택 없음. 추가·선택·드래그 시작 가능 |
| editor_mode=SELECTED | 사용자 추가 객체 선택됨. 추가·선택 변경·드래그·삭제 가능 |
| editor_mode=DRAGGING | preview·commit·cancel·조회만 가능. 동일 객체 재선택은 상태 그대로 반환 |

앱 최초 상태는 LOADING·IDLE, scene_id/selected_object_id/drag_session/last_error는 null이다. READY는 MVP 검수 완료를 뜻하지 않는다. 고정 CCTV 위치만 확인되고 높이·화각이 미확인이라면 위치 표식은 표시하되 촬영 시점 준비와 구분한다.

중복 로드는 실제 진행 중인 loadScene 작업이 있을 때만 거부한다. 최초 LOADING 표시는 시작 화면 상태이므로 그 표시만으로 첫 loadScene 호출을 거부하지 않는다.

DRAGGING 중 추가·삭제·장면 변경·다른 객체 선택·선택 해제·다시 beginDrag는 EDITOR_BUSY다. getSceneSnapshot은 이때도 **원래 확정 위치**만 반환한다. Esc·사용자 취소·포인터 취소 시 UI는 cancelDrag를 호출한다. 드래그하는 동안 화면 둘러보기 조작과 충돌하지 않도록 입력을 분리한다.

## 3. 공동 장면 제작·실행 API — 진욱 구현

원자료 선택·도로/건물 생성·모델 정규화·기본 재질/조명·고정 카메라·렌더링·전체 해제까지 진욱의 구현 범위다. 재웅은 이 기반에 UI·차량 인스턴스·조작·데이터 저장소를 연결한다. 아래 네 함수는 같은 프로젝트의 모듈 계약이며 구현 완료나 팀의 최종 인터페이스 승인을 뜻하지 않는다.

| ID | 이름·입력 | 출력 | 책임 |
| --- | --- | --- | --- |
| VE-B01 | loadScenePackage({scene_id:string}) | Promise&lt;Result&lt;ScenePackage&gt;&gt; | 진욱: 원자료·제작 정의 읽기와 일치 검사 |
| VE-B02 | mountScene({scene_package:ScenePackage,viewport_element:HTMLElement}) | Promise&lt;Result&lt;SceneRuntime&gt;&gt; | 진욱: 모델·공간·뷰어를 준비하고 화면에 연결 |
| VE-B03 | setViewerPreset({preset:"OVERVIEW"\|"CCTV"}) | Result&lt;{active_preset:"OVERVIEW"\|"CCTV"}&gt; | 진욱: 준비된 보기 전환; UI 호출은 재웅 |
| VE-B04 | disposeScene() | Result&lt;{disposed:boolean}&gt; | 진욱: 루프·이벤트·소유 자원 정리 |

### 3.1 VE-B01 — 자료 선택·제작 패키지 읽기

1. scene_id에 연결한 원자료와 제작 설정을 찾는다. 없는 장면은 SCENE_NOT_FOUND다.
2. 도로·건물·CCTV의 원본 파일·버전·레코드 ID·각 CRS를 확인한다. 선택 구간과 도로면을 정리하고, 필요한 변환으로 공통 좌표를 만든다. 미리 생성해 둔 정의를 읽는 경우 매번 전처리를 다시 할 필요는 없다.
3. 건물의 실제/시험 높이, 모델 크기·전방·밑면 중앙·원단위 변환, 재질/기본 조명·지면 가정을 기록한다. ve-build-1.1의 vehicle_profiles에서 스포티지의 카탈로그 기준을 읽고, 리소스 정규화 기록에서 미러 포함 모델 전체 측정값을 확인한다. 모델 전체 측정이 끝나지 않았는데 차체 폭 1.855m로 대체해 통과시키지 않는다. 자료가 없으면 그 값을 실제값으로 만들지 않는다.
4. SceneDefinition과 SceneBuildManifest의 장면·버전·좌표·모델·지면·카메라 참조와 feature_mappings의 원본 레코드→고정 객체 대응을 대조한다. vehicle_profiles의 필수 배열·선정 profile/asset 연결, normalized_size_m와 AssetDefinition.size_m의 일치도 검사한다. 누락 참조·정규화 치수 미완료나 불일치는 MANIFEST_MISMATCH, 원자료 읽기/형식/변환 실패는 SOURCE_LOAD_FAILED다.
5. 성공하면 엔진 객체 없는 ScenePackage의 독립 사본을 반환한다. 캔버스·렌더 루프·장애물 인스턴스를 생성하거나 기존 장면을 변경하지 않는다.

실제 데이터를 위한 변환에 필수 CRS·원점 등이 없으면 오류를 반환한다. 별도 SYNTHETIC_FIXTURE에서만 로컬 합성 기준을 허용한다. 미확인 건물 높이는 명시한 TEST 값으로 기본 모형을 만들 수 있고, 카메라 광학 설정의 PENDING은 패키지 자체의 읽기 실패가 아니다. 확인되지 않은 원자료를 REAL_SITE 검수 통과로 표시하지 않는다.

### 3.2 VE-B02 — 장면 구성과 화면 연결

- **전제:** 유효한 HTMLElement, 일치 검사가 끝난 ScenePackage, 진행 중인 mount·활성 SceneRuntime·이전 정리 실패로 남은 자원이 없음. 기존 장면은 먼저 VE-B04로 해제한다. 중복 mount는 EDITOR_BUSY다.
- **준비:** 보이지 않는 준비 영역에서 renderer·render_root, 고정 도로/건물, obstacle_root, 차량 템플릿, 지면 메시, 기본 재질·조명, 전체 보기 컨트롤러를 만든다. BuildResource의 model_ref와 실제 로드 노드를 대응시킨다. 차량 템플릿의 미러 포함 최대 외곽을 읽어 등록된 size_m와 검수 때 정한 허용오차 안에서 일치하는지 확인한다. 등록 치수를 맞추려고 미러 포함 전체 모델을 카탈로그 차체 폭으로 축소하지 않는다.
- **카메라:** 기존 CCTV 위치 표식을 배치한다. 높이·방향·세로 화각·해상도가 SOURCE 또는 명시한 TEST 값으로 준비됐으면 고정 카메라를 만들고, 아니면 cctv_camera=null로 둔다. 기본 보기인 OVERVIEW는 사용할 수 있어야 한다.
- **반영:** 필수 리소스와 노드 참조를 모두 준비한 뒤 캔버스·이벤트·렌더 루프를 한 번만 연결하고 SceneRuntime을 반환한다. obstacle_root는 비어 있으며 아직 사용자 차량을 자동 추가하지 않는다.
- **실패:** 잘못된 인자는 INVALID_INPUT, 패키지 불일치는 MANIFEST_MISMATCH, 렌더러/모델/지면 생성 실패는 SCENE_MOUNT_FAILED다. 새로 만들던 노드·이벤트·캔버스·자원을 정리하고 부분 장면을 게시하지 않는다. 정리 실패도 details.issues에 남기고 정상 runtime을 반환하지 않는다.

mount는 새 장면 하나의 준비·게시 경계를 보장한다. 이미 해제한 이전 장면을 자동 복구하는 기능은 아니다. 엔진 실패 후 실제 준비가 안 됐는데 임시 빈 장면으로 성공을 반환하지 않는다.

### 3.3 VE-B03 — 전체 보기·CCTV 보기 전환

- **입력:** preset은 OVERVIEW 또는 CCTV다. 그 외는 INVALID_INPUT.
- **출력:** 실제 적용한 active_preset. 단순 버튼 선택과 구분한다.
- **동작:** OVERVIEW는 사용자가 장면을 둘러볼 수 있는 카메라를 사용한다. CCTV는 기록한 고정 카메라를 사용한다. 전환으로 CCTV 위치·방향·화각이나 SceneSnapshot을 변경하지 않는다.
- **미준비:** 활성 runtime이 없거나 앱의 scene_status가 READY가 아니면 SCENE_NOT_READY. cctv_camera=null이거나 필수 설정이 없으면 CAMERA_NOT_READY이며 현재 보기를 유지한다. UI는 누락 항목을 표시한다.
- **입력 충돌:** 앱 로드·mount·해제·드래그 진행 중 UI에서 전환을 막고 EDITOR_BUSY를 표시한다. 두 사람의 코드가 공유하는 상태 검사로 확인하며 별도 원격 잠금은 만들지 않는다.

검사 순서는 진행 중 작업(EDITOR_BUSY) → READY·runtime 확인(SCENE_NOT_READY) → CCTV 설정 확인(CAMERA_NOT_READY)이다.

CCTV 보기에는 렌더링 화면만 포함한다. 사진을 생성하거나 파일로 저장하지 않는다. M0의 카메라 설정 편집 UI도 아니다.

### 3.4 VE-B04 — 장면 해제

재웅이 자신의 포인터 입력·객체 레지스트리를 연결 해제한 뒤 호출한다. 진욱은 렌더 루프 정지 → 자신의 이벤트·크기 변경 감시 해제 → 노드/캔버스 분리 → 소유 geometry·material·texture·컨트롤러·renderer 정리를 수행한다. 공유 리소스는 소유 단위로 한 번만 해제한다.

모두 해제되면 `{ok:true,data:{disposed:true}}`다. 이미 해제한 장면에 다시 호출해도 같은 성공을 반환한다. 진행 중 mount와 경쟁하면 EDITOR_BUSY다. 일부 해제가 실패하면 DISPOSE_FAILED를 반환하고 남은 정리 대상만 내부에 보관한다. 부분 해제된 runtime의 모든 외부 Handle은 무효이며 편집·보기 전환을 허용하지 않는다. disposeScene 재시도로 나머지를 정리한 뒤 새 mount를 허용한다.

이 계약은 구현자가 이벤트와 리소스의 생명주기를 관리하기 위한 것이다. 사용자에게 엔진 정리 버튼을 별도로 만들라는 요구는 아니다.

## 4. 공동 초기화 순서 — VE-A01이 연결

1. 재웅의 loadScene이 로드/드래그 경쟁을 확인하고 LOADING·IDLE·scene_id=null·선택/drag_session=null로 전환한다. 첫 앱 시작의 LOADING 표시만으로 최초 호출을 막지 않는다.
2. VE-B01로 새 패키지를 읽고 검증한다. 이때 이전 runtime은 아직 해제하지 않았다. 실패하면 scene_id=null의 ERROR·IDLE로 두고 기존 JSON은 진단용으로 보존한다. 남아 있는 옛 화면은 ‘이전 장면·사용 불가’로 표시하거나 숨기며 편집·보기 전환을 막는다. 기존 READY를 유지한 것으로 취급하지 않는다.
3. 새 패키지가 유효하면 재웅이 기존 편집 입력과 object_id 레지스트리를 해제하고 VE-B04로 기존 장면을 종료한다. 해제 실패 시 새 mount를 시작하지 않는다.
4. VE-B02로 새 기반을 만든다. 실패하면 ERROR, 부분 runtime 없음으로 남긴다. 이미 해제한 옛 장면의 메모리 사본은 자동 복원되지 않는다.
5. SceneRuntime과 패키지의 장면·좌표 기준을 확인하고, 재웅이 템플릿·obstacle_root·지면 참조를 조작 코드에 연결한다. 편집 저장소는 빈 obstacles로 초기화한다.
6. 입력 이벤트가 한 번만 연결됐고 실제 기반을 사용할 수 있을 때 새 scene_id의 READY·IDLE와 SceneSnapshot을 반환한다. 오류·미확인 안내는 별도로 표시한다.

두 사람이 서로 별도 렌더 루프·별도 앱을 띄워 합치는 구조가 아니다. 로드/초기화는 이 경로 하나로 조정한다. 로드 자체가 사용자 배치 저장·복원은 아니므로 명시적 재로드 전에 현재 배치가 초기화됨을 안내한다. 서로 다른 장면을 선택하는 UI는 M0 필수가 아니다.

## 5. M0 편집 함수별 계약 — 재웅 구현

### VE-A01 loadScene — 기반 장면 불러오기

- **호출:** 앱 시작 또는 오류 후 다시 불러오기 → 재웅 조정 코드 → §4 순서의 VE-B01·04·02.
- **입력:** `{scene_id:string}`.
- **출력:** `Promise<Result<SceneSnapshot>>`.
- **처리:** 준비 중 로드/드래그 유무 확인 → LOADING·IDLE → SceneDefinition·모델·geometry·변환 확인 → 새 장면 적용 → READY·IDLE. 선택은 null, 신규 장애물 배열은 []로 시작한다. 로드는 저장본 복원이 아니다.
- **실패:** 요청 장면 없음은 SCENE_NOT_FOUND, 하위 패키지·구조·좌표·mount·dispose 실패는 SCENE_LOAD_FAILED로 묶고 원인 코드는 details.issues에 보존한다. 실패 시 ERROR·IDLE이고 편집을 막는다. 이전 메모리 자료가 남아 있더라도 새 장면으로 게시하지 않는다.
- **확인:** 실제 좌표 기준 미인수 시 합성 fixture 개발은 별도 표시한다. 제안 계약과 다른 축·단위를 그대로 통과시키지 말고 어댑터에서 변환하거나 로드를 거부한다.

### VE-A02 getEditorState — 편집 상태 조회

- **입력:** 없음.
- **출력:** `Result<EditorState>`.
- **규칙:** 로드 전·실패 중에도 조회 가능. 현재 상태·누락 이유를 표시한다. 조회는 선택·미리보기·오류를 변경하지 않는다.

### VE-A03 addObstacle — 차량 추가

- **입력:** `{asset_id:string,position_m:Vec3}`.
- **출력:** `Result<{obstacle:Obstacle}>`.
- **전제:** READY, DRAGGING 아님, 인수된 VEHICLE asset 1종 사용. 실제 MVP의 제안 asset_id는 KIA_SPORTAGE_QL_2020_BASE이며 프로필·모델 전체 외곽 검수가 선행된다.
- **처리:** 위치와 배치 조건 검증 → SceneRuntime.vehicle_templates의 모델을 재웅이 복제해 obstacle_root에 연결 → 기본 회전·미러 포함 모델 전체 치수 확인 → 새 고유 object_id 연결 → 렌더러와 확정 배열에 함께 반영 → 새 객체 선택·SELECTED.
- **실패:** ASSET_NOT_FOUND, INVALID_POSITION, OUTSIDE_EDIT_AREA, OUTSIDE_ROAD, PLACEMENT_OVERLAP, POLICY_UNRESOLVED, APPLY_FAILED. 실패하면 배열·선택·장면에 객체를 남기지 않는다.
- **UI:** ‘추가’ 버튼 후 도로면 클릭으로 좌표를 얻는 방식은 제안이다. 추가 위치를 정하는 UI 임시 상태는 EditorState의 새 모드로 강제하지 않는다. WARN_ONLY에서 허용된 겹침 안내는 getEditorState().data.issues로 확인한다.

### VE-A04 selectObstacle — 선택·선택 해제

- **입력:** `{object_id:string|null}`. null은 선택 해제.
- **출력:** `Result<EditorState>`.
- **처리:** editable 객체 선택 시 SELECTED, null이면 IDLE. 선택만으로 위치·치수·개수를 바꾸지 않는다.
- **실패:** 없는 ID는 OBJECT_NOT_FOUND, 도로·건물·기존 카메라 ID는 OBJECT_READ_ONLY. 현재 선택은 유지한다. DRAGGING에서 동일 ID는 그대로 반환, 그 외 값은 EDITOR_BUSY다.

### VE-A05 beginDrag — 드래그 시작

- **입력:** `{object_id:string}`.
- **출력:** `Result<DragSession>`.
- **처리:** 해당 editable 객체를 원자적으로 선택하고 원래 위치를 original_position_m에 복사한다. preview는 원위치의 배치 검사 결과로 생성하고 DRAGGING으로 전환한다. 사전에 별도 selectObstacle을 호출할 필요는 없다.
- **실패:** OBJECT_NOT_FOUND, OBJECT_READ_ONLY, EDITOR_BUSY. 잘못된 대상은 기존 선택·위치를 바꾸지 않는다.

### VE-A06 previewDrag — 임시 위치 표시·검사

- **입력:** `{position_m:Vec3}`. UI가 포인터와 지면의 교차점으로 계산한 후보 위치.
- **출력:** `Result<PlacementPreview>`.
- **처리:** 활성 대상의 후보 위치를 검사하고 임시 표시만 갱신한다. 유한한 계산 결과라면 경계 밖·겹침도 `ok:true, data.valid:false`로 반환해 빨간 미리보기·이유를 표시할 수 있다. 오류 항목은 preview.issues에 넣는다.
- **실패:** 드래그 없음은 NO_ACTIVE_DRAG. NaN·Infinity·좌표 구조 오류·지면 위치를 결정할 수 없음은 INVALID_POSITION이며 이전 preview를 유지한다. 렌더링 실패는 APPLY_FAILED다.
- **규칙:** `valid=true`는 그 위치를 놓을 수 있다는 뜻이다. 확정·파일 저장·소방차 통행 판정 성공을 뜻하지 않는다.

### VE-A07 commitDrag — 위치 확정

- **입력:** 없음.
- **출력:** `Result<{obstacle:Obstacle,warnings:Issue[]}>`.
- **처리:** 최신 preview를 다시 검증 → 실제 모델 위치·확정 데이터를 함께 갱신 → drag_session=null·SELECTED. warnings에는 허용된 WARNING만 반환한다.
- **실패:** NO_ACTIVE_DRAG 또는 배치 관련 오류. 원래 position_m를 유지하고 DRAGGING에 남아 다른 위치로 이동하거나 취소할 수 있게 한다. 잘못된 위치를 자동으로 근처에 옮겨 성공 처리하지 않는다. 부분 적용 오류는 원상 복구 후 APPLY_FAILED다.

### VE-A08 cancelDrag — 이동 취소

- **입력:** 없음.
- **출력:** `Result<EditorState>`.
- **처리:** 원래 확정 위치로 미리보기 복원 → drag_session=null → 해당 객체 선택·SELECTED. 이 동작은 후속 기능인 ‘이전 확정 작업 되돌리기’와 다르다.
- **실패:** NO_ACTIVE_DRAG. 복원 적용 실패는 APPLY_FAILED이며 편집 완료로 표시하지 않는다. 렌더러를 원상 복구할 수 없으면 아래 복구 규칙에 따라 오류 상태로 전환해 재로드를 허용한다.

### VE-A09 deleteObstacle — 차량 삭제

- **입력:** `{object_id:string}`.
- **출력:** `Result<{deleted_object_id:string}>`.
- **처리:** 사용자 추가 객체 확인 → 렌더러와 확정 배열에서 함께 제거 → 선택 해제·IDLE. 공유 차량 모델의 geometry·material·texture를 직접 dispose하지 않는다. 선택 표시는 공유 원본 재질을 변경하지 않는 별도 표시로 구현하거나 인스턴스 전용 재질 소유를 명시한다.
- **실패:** OBJECT_NOT_FOUND, OBJECT_READ_ONLY, EDITOR_BUSY, APPLY_FAILED. 실패하면 기존 객체 유지. 성공 뒤 동일 ID 재삭제는 OBJECT_NOT_FOUND다.

### VE-A10 getSceneSnapshot — 확정 런타임 데이터 읽기

- **입력:** 없음.
- **출력:** `Result<SceneSnapshot>`.
- **전제:** READY. 드래그 중 호출 가능.
- **규칙:** 진욱의 기반 정의와 재웅의 실제 적용 장애물 데이터를 독립 사본으로 반환한다. 드래그 미리보기·선택 효과·DOM은 제외한다. 파일을 만들거나 저장 완료 표시를 바꾸지 않는다.

## 6. 위치 검증·적용 순서

1. 인자 구조·빈 ID·미정의 추가 필드를 확인. 잘못된 구조는 INVALID_INPUT, 잘못된 Vec3는 INVALID_POSITION이다.
2. 장면 준비와 편집 잠금 확인. READY가 아니면 SCENE_NOT_READY, 겹친 동작이면 EDITOR_BUSY다.
3. 대상의 존재·읽기 전용 여부와 asset 존재 확인. 고정 객체를 editable로 바꾸어 우회하지 않는다.
4. 미러 포함 모델 전체 외곽의 지면 투영 범위가 edit_area 안인지, road_area 안인지 각각 검사한다. M0의 단순 검사는 size_m의 폭·길이와 회전을 적용한 최대 외곽 직사각형을 사용한다. 경계·도로 구멍을 반영하며 허용오차는 placement_policy 값을 사용한다. 음수 좌표라는 이유만으로 거부하지 않는다.
5. 밑면 중앙의 높이를 ground_ref로 확인한다. 입력 y와 지면 높이 차이가 ground_tolerance_m 이내면 지면값으로 맞추고, 그보다 크면 INVALID_POSITION이다. 실제 지형에서 무조건 y=0으로 바꾸지 않는다.
6. 건물과 다른 장애물의 미러 포함 외곽 투영 범위 교차를 검사한다. REJECT는 PLACEMENT_OVERLAP, WARN_ONLY는 WARNING, UNRESOLVED의 실제 겹침은 POLICY_UNRESOLVED다. 도로 지면 자체와 맞닿는 것은 겹침으로 세지 않는다.
7. 검증 뒤 모델·확정 데이터의 적용을 함께 완료한다. 실패 시 부분 객체·부분 위치를 남기지 않는다. 예상 오류는 last_error와 사용자 메시지만 갱신하며 확정 배치·선택은 유지한다. 로드와 성공 동작의 상태 전이는 각 함수 규칙을 따른다.

예외적으로 렌더러 오류 때문에 원상 복구 자체가 불가능하면 확정 메모리 배치를 보존한 채 scene_status=ERROR·editor_mode=IDLE·선택/drag_session=null로 전환한다. 깨진 렌더링 상태에서 추가 편집을 막고 loadScene 재시도를 허용해 드래그 잠금에 갇히지 않게 한다. 이 재로드는 기존 사용자 배치를 복원하는 기능이 아니므로 초기 장면으로 돌아감을 안내한다.

차체만 도로 안에 있고 미러 포함 외곽이 밖이면 OUTSIDE_ROAD다. 다른 차량의 미러 포함 외곽과 겹치면 기존 UNRESOLVED/REJECT/WARN_ONLY 정책을 그대로 적용한다. 이는 편집 배치 검증이며 실제 소방차 통행 판정이 아니다.

경계 밖 배치를 막는 정책은 장애물에 적용한다. CCTV 설치 지점을 도로면 안으로 강제하지 않는다. 겹침 정책·FULL_FOOTPRINT·허용오차의 확정 상태는 VE-DEC-02·03에 기록한다. 정책 미합의와 실제 값이 부족한 상태를 개발자가 조용히 합의 완료로 바꾸지 않는다.

## 7. 공통 오류와 화면 복구

| 코드 | 의미·화면 행동 |
| --- | --- |
| SOURCE_LOAD_FAILED / MANIFEST_MISMATCH | 원자료 읽기·변환 실패 / 제작 명세와 장면 불일치. 출처·참조를 수정하고 재로드 |
| SCENE_MOUNT_FAILED / DISPOSE_FAILED | 기반 생성 실패 / 해제 실패. 부분 runtime 사용 금지, 정리 후 재로드 |
| CAMERA_NOT_READY | 고정 카메라 설정 미준비. 현재 보기 유지, 미확인 항목 표시 |
| INVALID_INPUT / INVALID_POSITION | 잘못된 인자 / 유효하지 않은 좌표. 해당 입력·포인터 위치 수정 |
| SCENE_NOT_READY / SCENE_NOT_FOUND / SCENE_LOAD_FAILED | 미준비 / 없는 장면 / 기반 로드 실패. 편집 중지, 이유와 다시 불러오기 제공 |
| ASSET_NOT_FOUND / OBJECT_NOT_FOUND | 사용할 모델 / 대상 객체 없음. 목록과 선택 갱신, 가짜 객체 생성 금지 |
| OBJECT_READ_ONLY | 도로·건물·기존 CCTV 등 고정 대상. 선택·조작 거부 |
| OUTSIDE_EDIT_AREA / OUTSIDE_ROAD | 선택 구역 밖 / 배치 가능한 도로면 밖. 허용 영역과 이유 표시 |
| PLACEMENT_OVERLAP / POLICY_UNRESOLVED | 금지한 겹침 / 겹침은 있지만 정책 미확정. 원위치 유지, 다른 위치 또는 취소 |
| EDITOR_BUSY / NO_ACTIVE_DRAG | 다른 편집 동작 진행 중 / 드래그 없음. 현재 상태를 조회해서 UI 동기화 |
| APPLY_FAILED | 모델 적용 실패. 확정 데이터 보존, 실패 안내, 필요하면 다시 로드 |

preview의 ERROR는 미리보기 오류이며 실패 응답의 error와 구분한다. 조회만으로 last_error를 지우지 않는다. 다음 성공한 조작은 last_error를 null로 지우되 CAMERA_SETTINGS_PENDING·POLICY_UNRESOLVED 같은 남아 있는 준비 안내는 유지한다. 드래그 종료 또는 재로드 성공 시 오래된 preview의 안내를 제거한다.

## 8. 완전한 편집 요청·응답 예시

아래 값은 **SYNTHETIC_FIXTURE 개발용 예시**다. 실제 구간 좌표나 실행 결과가 아니다. 예시의 1.8×4.5×1.6m 차량은 **선정 스포티지가 아닌 별도 합성 fixture**이며 실제 MVP 모델 제원으로 복사하지 않는다. 사전조건은 READY, 합성 차량 asset 준비, 제시 위치의 도로면·지면 검증 통과다. API에 별도 요청 봉투는 없다.

차량 추가 입력:

```json
{"asset_id":"SYNTHETIC-CAR-01","position_m":{"x":-2.5,"y":0,"z":3}}
```

추가 성공 응답과 자동 선택 이후 확정 객체:

```json
{"ok":true,"data":{"obstacle":{
  "object_id":"SYNTHETIC-OBJ-001","asset_id":"SYNTHETIC-CAR-01",
  "type":"VEHICLE","object_role":"USER_ADDED_OBSTACLE",
  "position_m":{"x":-2.5,"y":0,"z":3},"rotation_y_rad":0,
  "size_m":{"width":1.8,"length":4.5,"height":1.6},"editable":true
}}}
```

beginDrag 입력 `{"object_id":"SYNTHETIC-OBJ-001"}`의 성공 응답:

```json
{"ok":true,"data":{
  "object_id":"SYNTHETIC-OBJ-001",
  "original_position_m":{"x":-2.5,"y":0,"z":3},
  "preview":{"object_id":"SYNTHETIC-OBJ-001",
    "position_m":{"x":-2.5,"y":0,"z":3},"valid":true,"issues":[]}
}}
```

구역 밖 후보를 계산한 previewDrag 응답. 함수 계산은 성공했지만 확정할 수 없다:

```json
{"ok":true,"data":{
  "object_id":"SYNTHETIC-OBJ-001",
  "position_m":{"x":-100,"y":0,"z":3},"valid":false,
  "issues":[{"code":"OUTSIDE_EDIT_AREA","message":"선택 구역 밖입니다.",
    "severity":"ERROR","field":"position_m",
    "related_object_ids":["SYNTHETIC-OBJ-001"]}]
}}
```

이 상태에서 commitDrag를 호출하면 다음과 같이 실패하고, 원래 위치는 -2.5m에 남는다:

```json
{"ok":false,"error":{
  "code":"OUTSIDE_EDIT_AREA","message":"선택 구역 안으로 옮겨주세요.",
  "details":{"field":"position_m","object_id":"SYNTHETIC-OBJ-001"}
}}
```

이후 cancelDrag를 호출하면 SELECTED, drag_session=null이다. commit 시도 전·후 getSceneSnapshot의 position_m는 동일하다. 음수 -2.5 자체가 거부 원인이 아니며 예시 -100은 **합성 fixture에 설정한 경계 밖**이기 때문에 거부한다.

## 9. F1 이후 연결 방향 — 현재 호출 목록에서 제외

아래는 후속 확장을 위한 입력·출력 합의 초안이다. 실제 함수 이름·저장 매체·async 여부·추가 오류 규격은 구현 단계에서 확정한다. 지금 가짜 성공 함수를 만들어 M0 완료 근거로 사용하지 않는다.

| 기능·담당 | 입력 → 출력 제안 | 실행 전 조건·실패 처리 |
| --- | --- | --- |
| 되돌리기 / 재웅 | 마지막 EditCommand → 변경된 SceneSnapshot | 확정 작업 단위 이력 필요. preview 취소와 구분. 되돌릴 기록이 없으면 안내 |
| 저장 / 재웅 | 이름 + 확정 SceneSnapshot → SavedScenario와 실제 저장 위치 | DRAGGING 종료 후 수행. 쓰기 실패 시 이전 저장본·현재 장면 보존 |
| 불러오기 / 재웅 | SavedScenario + 현재 배치 교체 의사 → SceneSnapshot | 지원 스키마·장면/asset 버전·좌표 규약 검사 후 일괄 복원. 실패 시 기존 배치 보존 |
| 이미지 생성 / 진욱 기반, 재웅 연결 | 확정 장면 + 고정 카메라 설정 → 이미지 데이터 + 실제 카메라 설정·해상도 | null 높이·방향·화각으로 정식 촬영 성공 반환 금지. TEST 값은 명시 가능 |
| 촬영 기록 저장 / 재웅 | 이미지 + 당시 장면·카메라·실행 ID → CaptureRecord | 이미지·메타 함께 보존. 일부 실패는 완료가 아님 |

SavedScenario·EditCommand·CaptureRecord의 모든 필드는 공동 데이터 정의서 §7에 있다. 카메라 제품 기준은 XNO-6080RG이며 1920×1080px·PNG·일정한 낮 조건은 촬영 기준안이다. 한 카메라의 고정 위치·각도로 시작하고, 기존 CCTV 위치가 실제 선정 모델 설치를 증명한다고 기록하지 않는다.

후속 분석·판정은 가연, 경로 계산은 지혜의 입력·출력을 인수한다. 재웅은 결과의 장면·실행 연결을 관리하며 알고리즘을 대신 작성하지 않는다. GIS에서 사용자가 고른 경로를 내비에 전달하는 흐름을 유지하고 별도 양쪽 표시 ack를 새 필수 계약으로 만들지 않는다. CCTV 비교·순위 API·ASR 문턱값은 재웅의 검토가 끝날 때까지 확정하지 않는다.

## 10. 공동 인수·검수와 변경 이력

| 확인 항목 | 근거·담당 |
| --- | --- |
| 원자료·선택·도로/건물·모델·제작 명세 | 진욱 구현, 공동 검수; VE-B01·02 / TC-VB01~04 |
| 뷰어·카메라·로드/해제 | 진욱 구현, 재웅 UI·조정 연결; VE-B02~04 / TC-VB05·06 |
| 실제 scene_id·asset_id·공통 좌표·모델 연결법 | 진욱 제공, 재웅 연결; VE-DEC-01·05 |
| 편집 구간·도로면·겹침·허용오차 | 공동 확인; VE-DEC-02·03 |
| 기존 CCTV 레코드·설정 근거·미확인 표시 | 진욱 설정, 재웅 표시·기록 연결; VE-DEC-04 |
| 동작·실패 예제 | TC-VE01~08. 정상 추가·드래그·취소·삭제, 고정 객체·구역 밖·겹침, 로드 실패, 확정 사본 검사 |

본 문서는 **NOT_RUN** 상태다. 검수 증거는 구현 버전·장면/좌표 기준·입력·예상/실제 결과·화면 기록으로 남긴다. 개발용 예시는 실제 구간 검수를 대신하지 않는다.

진욱 요구사항·상세명세 v1.3과 개발도구·모형 준비목록의 환경 제작·모형·고정 카메라·시각 디자인·기능 연결 책임을 공동 계약으로 구체화했다. 기존 VE-A01~10과 VE-B01~04의 함수명·입출력 구조는 유지한다. v3.2는 제작 패키지의 manifest_version을 ve-build-1.1로 올리고 선정 차량 프로필·모델 전체 외곽 확인을 추가했다. 장면 JSON은 ve-scene-3.0을 유지하며 차량 때문에 새 조작 API를 만들지 않는다. 과거 문서의 사진 1장 필수 MVP는 최신 공동 합의에 따라 F1으로 이동했다. 제작 API를 추가해도 차량 CRUD·시나리오 구현 담당이 진욱으로 바뀌지 않는다. M0에는 원격 봉투·Run/Plan·해시·복잡한 timeout·후보 순위를 필수로 넣지 않는다.
