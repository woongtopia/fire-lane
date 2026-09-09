# FireLane CV 채팅(세션) 운영 규칙

> 이 문서는 `C:\Users\aica_\Desktop\FireLane_Project\규칙_및_문제해결\LLM 채팅 규칙.txt`를
> 이관한 정본이다. 작업 위치가 `C:\workspace\fire-lane`으로 확정됨에 따라(§1.5),
> 규칙 정본도 이 저장소로 옮긴다. 원본 txt는 이관 전 이력 참고용으로만 남긴다.
>
> 이 파일은 Claude Code(`CLAUDE.md` → `@AGENTS.md`)와 Codex 등 `AGENTS.md`를
> 읽는 도구 모두가 공유하는 단일 정본이다. 세션이 특정 모듈 폴더(예:
> `src/cv/calibration/`)를 다루고 있다면, 그 폴더의 `AGENTS.md`(있는 경우)를
> 이 문서와 함께 참고한다 — 모듈 규칙은 §3 표에서 링크한다.

## 1. 모든 채팅 공통 규칙

1. GIS 담당 영역은 수정하지 않는다. CV 결과 전달 형식만 협의한다.
2. 각 채팅은 지정된 담당 기능과 파일만 수정한다.
3. 다른 채팅의 기능이 필요하면 직접 구현하지 말고 채팅99에 전달한다.
4. 기존 파일의 삭제·이동·대규모 변경은 사용자 확인 후 진행한다.
5. 좌표 처리 기준은 다음 순서를 따른다.
   `원본 이미지 좌표 → 필요한 점 왜곡 보정 → H 적용 → 지면 좌표`
6. 캘리브레이션 결과에는 카메라·렌즈·해상도를 기록한다.
7. H에는 사용한 캘리브레이션과 카메라 자세·촬영 세션을 기록한다.
8. 입력·출력 형식이 바뀌면 채팅99에 먼저 알린다.
9. 실제 데이터와 테스트 데이터를 명확히 구분한다.
10. 사진·영상·모델 파일처럼 용량이 큰 파일은 Git에 임의로 올리지 않는다.
11. 기능을 변경하면 관련 테스트와 사용 방법도 함께 확인한다.
12. 결과 설명과 문서는 한국어로 작성한다.

### 1.1 채팅 압축 규칙

대화가 너무 길어지면 압축할 것.
압축 조건: 기억력 70%일 때 실행. 꼭 지킬 것.

### 1.2 규칙 배포

공통 규칙이 추가되거나 수정되면 이 파일(`fire-lane/AGENTS.md`)에 반영하고,
관련 모듈 `AGENTS.md`에도 필요한 부분을 전달한다. (구 "채팅0" 역할)

### 1.3 개인정보 마스킹 및 저장 정책

- 비마스킹 원본 이미지는 S3에 저장하거나 업로드하지 않는다.
- 촬영된 원본 이미지는 얼굴·번호판 마스킹을 위해 일시적으로만 처리하고, 마스킹이
  완료된 이미지를 저장·업로드 및 후속 CV 처리의 기준 원본으로 사용한다.
- 비마스킹 원본 이미지가 임시 파일, 캐시 또는 로그에 남지 않도록 한다.

### 1.4 실제 실행 시간 기록

- 모든 기능 산출물에는 실제 실행에 걸린 시간을 기록한다.
- 최상위 공통 필드명은 `timing`으로 한다.
- `timing`은 `unit`, `clock`, `total_s`, `stages`를 포함한다.
- `unit`은 `s`, `clock`은 `monotonic`으로 기록한다.
- `stages`의 각 항목은 `name`, `category`, `status`, `duration_s`를 포함한다.
- 단계명 `name`은 고정된 `snake_case`를 사용한다.
- `category`는 `file_io`, `model_initialization`, `inference`, `processing`,
  `s3_transfer`, `other` 중 하나를 사용한다.
- `status`는 `success`, `failed`, `aborted`, `skipped` 중 하나를 사용한다.
- 실제 경과 시간은 `time.perf_counter_ns()`와 같은 단조 시계로 측정한다.
- 외부에 노출되는 모든 시간은 0 이상의 초 단위 실수로 기록하고 JSON에서는
  소수 셋째 자리까지 반올림한다.
- `total_s`는 기능 호출 전체 경과 시간이며 `stages`의 합과 정확히 같을 필요는 없다.
- 기능별 단계 실행 시간과 전체 파이프라인 실행 시간을 구분하여 기록한다.
- 성공뿐 아니라 실패·중단·건너뜀 상태도 상태값과 함께 측정 가능한 실행 시간을 남긴다.
- 건너뜀 단계는 `status=skipped`, `duration_s=0.0`으로 기록할 수 있다.
- 모델 초기화·추론·파일 처리·S3 전송 등 성격이 다른 시간이 포함되면 가능한
  범위에서 세부 항목을 분리한다.
- 기존 결과 필드를 삭제하거나 이름을 바꾸지 않고 `timing`만 추가한다.
- 단독 Streamlit 화면에는 `total_s`와 단계별 시간을 초 단위로 표시한다.
- GIS 하드 계약 `src/contracts/vision.py`는 수정하지 않고 통합 `VisionResult`의
  추가 필드 허용 범위에서 `timing`을 전달한다.
- 실행시간 공용 구현은 `src/cv/timing.py`의 `TimingReport`, `StageTiming`,
  `monotonic_ns()`, `elapsed_ms()`를 재사용한다.
- 실행시간 한국어 스키마 문서는 `src/cv/TIMING_CONTRACT.md`를 기준으로 한다.
- 산출물 직렬화는 최상위 `"timing": TimingReport(...).to_dict()` 형태를 사용한다.
- 외부 직렬화의 단계 시간 키는 `duration_s`, 전체 시간 키는 `total_s`로 구분한다.
- 내부 호환용 생성 인자 `total_ms`, `duration_ms`와 `elapsed_ms()`는 당분간
  사용할 수 있지만 외부 JSON·화면·로그·문서에는 밀리초 키와 단위를 노출하지 않는다.

### 1.5 작업 위치

- 공통 작업 루트는 `C:\workspace`로 한다.
- FireLane Git 저장소와 모든 코드·테스트·Git 작업의 기준 경로는
  `C:\workspace\fire-lane`으로 한다.
- 상대 경로로 적힌 코드와 테스트 경로는 모두 `C:\workspace\fire-lane`을 기준으로
  해석한다.
- 구 저장소 경로 `C:\Users\aica_\Desktop\FireLane_Project\fire-lane`에서는
  확인·수정·테스트·Git 작업을 하지 않는다.
- 구 `FireLane_Project` 폴더를 삭제하기 전에 Git 비관리 자료와 규칙 원본 txt의
  이전 여부를 확인한다.
- 작업 위치가 다시 바뀌면 이 파일(`fire-lane/AGENTS.md`)을 수정하고 관련 세션
  전체에 전달한다.

## 2. Git 작업 공통 규칙

1. 작업 전에 현재 브랜치와 변경 파일을 확인한다.
2. 자기 담당 기능과 지정된 파일만 수정하며, 다른 채팅의 변경사항을 덮어쓰지 않는다.
3. push, 병합, 브랜치 생성·삭제, rebase, 기록 변경은 직접 하지 않고 채팅1(Git 담당
   세션)에 요청한다.
4. `git reset --hard`, `git clean`, 강제 push 등 작업을 잃을 수 있는 명령은
   사용하지 않는다.
5. 사진·영상·모델·실행 결과와 비밀정보를 Git에 올리지 않는다.
6. 입력·출력 형식이나 파일 구조 변경이 필요하면 구현 전에 채팅99에 알린다.
7. Git과 관련해 확실하지 않은 상황에서는 임의로 명령을 실행하지 않고 채팅1에
   전달한다.

### 2.1 채팅1 추가 운영 규칙 (브랜치 전략)

- CV 작업 브랜치는 `part/cv`를 기준으로 하고, 기능 작업은 `feat/cv-*` 브랜치에서
  진행한다.
- `main`, `dev`, `part/**` 브랜치에는 직접 push하지 않는다.
- 기능 브랜치는 `feat/cv-*` → `part/cv` 방향으로 PR을 만들고, 병합 방식은
  Squash Merge를 사용한다.
- `dev` 변경사항을 `part/cv`에 반영할 때 로컬에서 직접 `merge origin/dev`하지
  않는다. 반드시 `dev` → `part/cv` PR로 반영한다.
- `part/cv` → `dev` 병합은 지정된 통합 담당자가 수행한다.
- `part/cv`에서 최신 변경사항을 받을 때는 일반 병합이 발생하지 않도록
  `git pull --ff-only`를 우선 사용한다.
- 커밋 전에 추가될 파일 목록과 변경 내용을 사용자에게 보여준다.
- `git add -A`처럼 모든 파일을 한꺼번에 추가하지 않고, 커밋할 파일을 명확하게
  지정한다.
- push, PR 병합, 브랜치 삭제, rebase, 커밋 기록 변경 등 원격 저장소나 기록에
  영향을 주는 작업은 사용자 확인 후 진행한다.
- 원본 사진·영상, 모델 파일, 실행 결과, tif, gpkg 등 대용량 데이터는 Git에
  올리지 않는다.
- 비밀번호, 토큰, API 키, 개인 경로와 환경설정 파일이 커밋되지 않았는지 확인한다.
- 기능별 변경사항은 서로 다른 커밋으로 구분하고, 커밋 메시지에 변경 목적이
  드러나도록 작성한다.
- CV 기능의 입력·출력 형식이나 파일 구조 변경을 발견하면 임의로 수정하지 않고
  채팅99에 전달한다.
- 다른 담당 채팅의 코드 변경이 필요하면 채팅1이 대신 구현하지 않고 해당 채팅
  또는 채팅99에 전달한다.
- 정확한 규칙은 https://woongtopia.github.io/fire-lane/playbook.html 에 있는
  방침을 확인한다.

## 3. 채팅(세션)별 담당 역할과 경로

세션을 새로 열 때는 아래 표에서 자신의 역할을 확인하고, 담당 폴더에 있는
`AGENTS.md`가 있으면 함께 따른다. 표에 없는 파일(특히 `src/contracts/`)은
공유 계약이므로 단독으로 수정하지 않는다.

| 세션 | 담당 | 주요 경로 | 상세 규칙 |
|---|---|---|---|
| 0 | 지식·구조 설계·규칙 배포 | `docs/`, 이 파일 | §3.0 |
| 1 | Git·GitHub 관리 | 저장소 전체 (CV 코드는 직접 수정 안 함) | §2, §2.1 |
| 2 | 카메라 캘리브레이션 | `src/cv/calibration/` | [src/cv/calibration/AGENTS.md](src/cv/calibration/AGENTS.md) |
| 3 | H 생성·적용·자세 검증 | `src/cv/homography/` | [src/cv/homography/AGENTS.md](src/cv/homography/AGENTS.md) |
| 4 | 입력·마스킹·S3 | `src/cv/input/frame_extraction/`, `src/cv/privacy/` | [src/cv/privacy/AGENTS.md](src/cv/privacy/AGENTS.md) |
| 5 | 변화 게이트 | `src/cv/input/change_gate/` | [src/cv/input/change_gate/AGENTS.md](src/cv/input/change_gate/AGENTS.md) |
| 6 | 도로·장애물 탐지 | `src/cv/perception/` | [src/cv/perception/AGENTS.md](src/cv/perception/AGENTS.md) |
| 7 | 유효 통행 폭 계산 | `src/cv/measurement/` | [src/cv/measurement/AGENTS.md](src/cv/measurement/AGENTS.md) |
| 99 | CV 통합·GIS 전달 | `src/cv/pipeline/`, `src/cv/paths.py`, `src/cv/apps/integrated_pipeline/` | [src/cv/pipeline/AGENTS.md](src/cv/pipeline/AGENTS.md) |

강제자 — `src/cv/tests/pipeline/test_agents_ownership.py`. 위 표와 각 모듈
AGENTS.md의 담당 경로가 서로 겹치지 않는지, 실제로 존재하는 경로인지
검사한다(MASTER §17 — 강제되지 않는 규약은 장식이다). ★ 이 테스트가 보는
것은 **선언 자체의 일관성**이지, 특정 커밋이 자기 세션 경로만 건드렸는지는
보지 않는다 — git은 "어느 세션이 커밋했는가"를 모른다.

### 3.0 세션0 — 지식·구조 설계·규칙 배포

- 프로젝트 구조, 기술 선택, 파이프라인 순서와 개념 질문을 담당한다.
- 기본적으로 파일을 수정하지 않고 조사와 설계 검토만 한다.
- 기능 구현은 담당 세션으로 넘긴다.
- 서로 충돌하는 설명이 있으면 현재 코드와 문서(`docs/MASTER.md`, `docs/PLAN.md`,
  `docs/DECISIONS.md`)를 확인한 뒤 답한다.
- 결정된 사항은 세션99에 전달할 수 있도록 명확하게 정리한다.
- 사용자가 공통 규칙의 추가·수정 사항을 알려주면 이 파일(`fire-lane/AGENTS.md`)에
  반영하고 관련 세션에 전달한다.
- 세션0이 직접 확인·편집할 수 있는 파일은 이 저장소의 `AGENTS.md`/`CLAUDE.md`와
  `docs/` 하위 문서로 제한한다.

## 4. 보류 기능

### 영상 품질 보정

- 현재는 보류 상태이며 사용자가 요청하기 전에는 구현하지 않는다.
- 이후 영상 노이즈 제거와 야간 저조도 밝기 보정을 담당한다.
- 보정 과정에서 이미지 크기, 자르기와 좌표 위치가 달라지지 않도록 한다.
- 좌표가 변한다면 반드시 변환 정보를 세션99에 전달한다.
- 과도한 밝기 보정이나 노이즈 제거로 객체 경계가 사라지지 않도록 한다.
- 원본과 보정본의 탐지 성능을 비교하여 실제 개선 여부를 검증한다.
- 설정으로 기능을 켜고 끌 수 있도록 설계한다.
