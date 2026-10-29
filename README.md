# Fire-Lane

동명동 소방차 진입 판정 시스템 · 전남광주통합특별시 동구

```
착수      2026-08-03
기간      4개월
대상      동명동 + 119안전센터 접근 회랑 + 안전센터 반경 300m
```

도로 1,290구간의 GIS 도면 자료에서 통행 폭을 산출해 소방차의 정적 통행 조건을 판정하고,
**판정할 수 없는 이유까지** 지도에 표시한다.

**제품 목적** 동명동 출동을 지원하는 사용자가 골목에 진입하기 전에 현장 사진 기반 통행 폭과 판정 근거를 확인하고, 통행이 어려운 구간을 피한 우회 경로를 GIS에서 확인할 수 있도록 돕는 의사결정 보조 시스템을 만든다. 2026-10-08 서비스 목표는 관제 GIS의 우회 경로 표시·현장 사진 근거 확인·경로 선택·사람 검토 기록까지다. 태블릿 내비·예상시간·변화 감지는 후속이다.

2026-10-11 개발 기준은 **사진 분석·통행 판정 이가연 / 경로 추천·사람의 검토 우지혜 / PM·일정 관리·인프라·배포 김재웅 / 3D 실험 백진욱**이다. 가연·지혜는 자기 기능의 화면·API·저장 로직을 함께 맡고, 재웅은 공통 서버·DB·S3의 실행·배포·접근 권한·보관·삭제·백업·복구를 맡는다. 실제 CCTV 수신과 차량 내비 연동은 후속 확장이며 이번 결과물은 GIS 경로 추천과 검증이다. 미정 정책과 구현 차이는 PLAN에서 관리한다.

기존 GIS는 **오창준의 GIS 데이터 기반 지도 시각화**와 **우지혜의 UI·사이드바 구현**을 바탕으로 함께 구축했다. 현재 역할은 앞으로의 개발·인수 책임이며, 오창준의 졸업 이후에도 기존 기여 이력을 보존한다. 자세한 기여는 [MASTER §8](docs/MASTER.md#8-역할)에 남긴다.

**개발 흐름** 현장 사진·가상 촬영 이미지와 GIS 기준 폭 → SegFormer 도로·장애물 구분 → 연결된 통행폭 추정 → 0.3m 단회 차감·확인된 차량 제원에 따른 통행 판정 → 빨강 제외·노랑 후순위의 거리 기반 우회 경로 1개를 GIS에 표시하고 관제 선택·사람의 검토를 기록한다. 복수 경로 비교·예상시간·ROI 변화 감지는 후속이다. 노랑 수치 비용과 거리 절충, 실제 코드 연결·검증은 남아 있다. GIS 폭을 기본 환산 기준으로 사용하며 출처를 표시한다(DECISIONS §170). 정확도 평가는 별도로 확보한 독립 실측과 차감 전 AI 폭을 비교한다. 사람의 판단은 AI 원본을 덮어쓰지 않고 별도 이력으로 관리한다.

기존 첨부 WBS·ROI 초기 증빙과 3D 구현 기록은 보존한다(DECISIONS §257). 이번 KPI·역할·인프라·노랑 기준의 변경 이유는 DECISIONS §259~261·§262를 따른다. 계획·관찰값과 실제 구현·검증 완료는 구분한다.

**검증 목표** 차감 전 통행폭 일치율 평균은 가상환경·현실 사진 각각 95% 이상으로 별도 평가한다. 3D 경로 성공률은 95% 이상, 분석 요청부터 GIS 결과 표시까지는 실행별 5초 이내를 목표로 한다. 표본·반복·경로 성공 기준과 실제 달성 검증은 남아 있다. 30cm는 GIS 노랑 잔여 여유 0~0.3m의 상한이며 폭 허용오차가 아니다. 단회 차감 0.3m와도 구분한다. 기존 사전학습 모델을 추론에 사용하고 추가 학습은 하지 않는다. T맵 비교 주행·발표용 내비 앱은 후순위다.

**배포 설계** 공통 API·PostgreSQL·GIS와 3D 웹 화면을 클라우드에서 제공하고, 사진은 비공개 S3에 저장한다. 3D 화면의 렌더링은 접속한 브라우저에서 수행한다. AI 실행 위치와 서버 사양은 처리시간·메모리·비용을 확인한 뒤 정하며 팀 PC로 고정하지 않는다. Terraform은 AWS 자원, Docker Compose는 프로그램 실행 구성을 관리하는 설계다. 이 구성과 [공통 API 명세](outputs/09_API명세서.md)는 구현할 목표이며 현재 운영 중인 배포 구성이 아니다. [목표 아키텍처](outputs/system-architecture.png)와 [20개 테이블 ERD](outputs/ERD.png)에서 현재 구현과 구분해 확인한다.

**현재 구현** GIS·차량비용 Dijkstra 배치와 웹 출발·도착 지정·단일 경로 표시를 유지한다. 사용자 지시로 예전 CV·관측 API와 전용 계약·실행 설정을 현재 트리에서 제거했다(DECISIONS §145). 2026-10-22에는 기본 GIS의 「사진 AI 분석」 전용 화면 연결을 제거했고(DECISIONS §327), 2026-10-23 후속 요청으로 기존 `index.html` 사이드바에 CCTV 첨부 사진→실제 로컬 AI→도로색·현재 경로 갱신을 연결했다(DECISIONS §339). 출발·도착·차량은 유지하고 첨부 결과는 현재 탭 메모리에서 사용한다. DB·S3 저장과 정식 API 연결은 남아 있다. 등록 현장 사진 뷰어·기존 분석 코어는 보존하며 [기본 GIS 첨부 사진 실행 안내](web/README.md#기존-gis의-사진-ai경로-연결-범위)를 따른다. 실제 같은 통로의 검증·도로 전체의 물리적 최소 폭·보정·통행 판정·정식 관측 저장과 전체 서비스 통합은 남아 있다. 웹 경로·도로명 호버·Windows JS 검사 수정은 PR #187로 dev `97140a7`에 통합됐다. 요구사항은 [PRD](docs/PRD.md), 실제 상태는 [MASTER](docs/MASTER.md), 미정과 실행 순서는 [PLAN](docs/PLAN.md)을 본다.

**공통 API 기반** [#247](https://github.com/woongtopia/fire-lane/issues/247)의 `src/firelane_api/`에 요청 번호·공통 오류·인증·자료 접근 분리·PostgreSQL 중복 요청 처리·준비 상태 조회를 구현하고 PR #288로 dev에 통합했다. 기능 담당자의 사진·분석·경로 API 연결과 배포는 남아 있다. 아래 공통 API 실행 안내와 [MASTER §18-9](docs/MASTER.md#18-9-db-확장)를 따른다.

**발표 화면 제거** 2026-10-23 사용자 요청으로 `/demo.html`과 전용 비교 화면을 제거했다(DECISIONS §354). 전체 도로의 차량 전폭 비교, 사진 AI 추정 폭 반영, 도로 호버의 **최소 통행 폭(추정)**(DECISIONS §199), `road-minimum.js`의 최소 폭 계산과 원본·SegFormer·DaCUP·측정선 보기는 기본 GIS `/index.html`에서 제공한다. 등록 사진 라이브 분석은 SegFormer + DaCUP을 사용하며 API 부재·실패에서 과거 단일 모델 저장본으로 자동 대체하지 않는다. DECISIONS §203의 저장 파일은 과거 결과 검토용으로 보존한다. 사진 영역 안의 미확인 추정이며 도로 전체 최소 폭·실차 통행 검증과 구분한다. 기본 GIS 판정·발행 데이터·golden은 유지한다. 실행 방법은 [웹 안내](web/README.md)를 따른다.

**아파트 동별 접근 안내** 삼성아파트 1~5동과 그랜드센트럴아파트 101~119동을 검색해 단지 내부 접근 후보까지 경로를 확인할 수 있다. 항공사진·건물 바닥 자료로 작성한 통로 후보 116구간은 폭·차량 통행 여부를 미확인으로 유지하며, 선택한 단지의 경로에만 포함한다. 접근점은 실제 건물 출입문이 아니다. 원천 등록·재발행과 확인 범위는 [웹 안내](web/README.md#아파트-동별-접근-안내), DECISIONS §292·PLAN #115를 따른다. 현재 로컬 구현이며 dev 통합·공개 배포·현장 검증은 별도다.

**가연 파트 개발 재개** 현재 구현은 [MASTER §19](docs/MASTER.md#19-영상판정-인터페이스), 남은 작업은 [PLAN §5](docs/PLAN.md#5-roi-개발), 실행은 [웹 안내](web/README.md#데모-도로의-이미지-추정-통행-폭)에서 확인한다. [진행 기록](docs/ROI_PROGRESS.md)의 회차별 결과는 당시 근거로 참고하고 새 결과도 날짜와 함께 남긴다. 기록 속 폴더·브랜치·완료 여부를 현재 작업 상태로 승계하지 않는다.

**지도** https://woongtopia.github.io/fire-lane/

---

## 문서 정본

**10월 8일 개정 기획·설계 9개와 파트별 읽기·착수 안내**는 [outputs 안내](outputs/README.md)에 모았다. API 명세를 추가하고 제품 범위·역할·클라우드 저장과 검증 흐름을 맞췄다. 이전 결정은 Git 이력과 DECISIONS에서 확인하며 미정 정책·설계·현재 구현을 구분한다.

제품 목적·범위·수용조건은 **PRD**, 남은 실행은 **PLAN**, 검증된 현재 상태는 **MASTER**, 결정 이력은 **DECISIONS**가 든다.

```
PLAN(미래)  →  도래  →  MASTER(현재)  →  회고  →  DECISIONS(과거)
```

| 문서 | 시제 | 담는 것 |
|---|---|---|
| [`docs/PRD.md`](docs/PRD.md) | 제품 요구 | 제품 목적 · 범위 · 최신 요구사항과 수용조건 |
| [`docs/PLAN.md`](docs/PLAN.md) | 미래 | 전체 계획 · 큰 작업 항목 · 미정 정책 · 관련 이슈 연결 |
| GitHub 이슈 | 개별 작업 | 기능·버그의 주담당 · 진행 상황 · 완료 조건 |
| PR | 변경·검토 | 실제 코드 변경 · 검사 · 반영 근거 |
| [`docs/MASTER.md`](docs/MASTER.md) | 현재 | 판정 · 데이터 · 용어 · UI 계약 · 운영 |
| [`docs/DECISIONS.md`](docs/DECISIONS.md) | 과거 | 왜 그렇게 됐나 (append-only) |
| [`docs/proposal.docx`](docs/proposal.docx) | 검토용 기획서 | 10월 8일 GIS 중심 범위·역할·인프라·API·KPI를 반영한 기획 검토본 |

**같은 내용을 두 곳에 반복하지 않는다.** 전체 계획과 큰 작업 항목의 정본은 `PLAN §1`이며, 개별 작업의 담당·진행·완료 조건은 GitHub 이슈에서 관리한다. PLAN과 이슈는 링크로 연결하고, PR에는 변경·검사·반영 근거를 남긴다. 운영 절차는 [MASTER §12-6a](docs/MASTER.md#12-6a-이슈와-pr-운영)를 따른다.

**충돌은 해결 기록까지 남긴다.** PR 본문에서 충돌 여부를 선택하고, 충돌이 있으면 파일·원인·해결 방법·커밋·검사 결과와 충돌 이슈·발생 ID를 채운다. `PR 충돌 기록`은 PR별 이슈와 발생별 보존 댓글을 관리하며, 기록을 채운 본문을 사람이 저장하면 필수 검사가 다시 실행된다. 원격 이슈 생성이 아직 끝나지 않았다면 Actions 실행 결과에서 번호·발생 ID를 확인해 보충한다. 절차와 적용 전 수동 기록은 [MASTER §12-4](docs/MASTER.md#12-4-충돌), 활성화 범위는 [§12-7](docs/MASTER.md#12-7-자동으로-도는-것)을 따른다.

로컬에서 복사한 PR 본문의 형식만 확인하려면 `uv run python tools/pr_body_check.py --body-file <본문파일>`을 사용한다. 실제 충돌 이력·해결 커밋 확인은 인증된 Actions의 `--check-conflicts` 실행으로 구분한다. 재확인이 필요하면 기본 브랜치 반영 후 Actions의 `PR 충돌 기록`에서 PR 번호를 넣어 수동 실행할 수 있다.

현재 이슈 양식과 충돌 자동화는 `part/infra`에 이식하는 준비 단계다. GitHub 작성 화면의 양식과 실제 충돌 기록 실행은 기본 브랜치 `dev` 반영 뒤 확인한다. 기본 브랜치에 도구가 없으면 워크플로는 준비 중으로 기록 실행을 건너뛰며, 이 상태는 원격 활성화 완료가 아니다.

PRD는 제품 요구, MASTER는 기존 구현과 운영, PLAN은 미정·남은 작업, DECISIONS는 변경 이유를 관리한다. [Word 기획 요약본](docs/proposal.docx)은 2026-10-08 기준으로 이 문서들과 outputs의 기획·설계를 요약하며 정본을 대신하지 않는다. 이번 갱신은 로컬 파일 수정이며 Git 반영·공개 기획서 배포는 별도다. 최신 개발 문서는 outputs 목록에서 읽는다.

프로젝트 KPI의 정본은 [PRD §5.5](docs/PRD.md#55-확정-kpi), 측정·집계 방법은 [검증 계획서](outputs/07_검증계획서.md)다. 통행폭은 차감 전 AI 폭과 독립 정답의 사진별 일치율 평균을 가상·현실 각각 95% 이상으로, 3D 경로 추천 성공률은 95% 이상으로, 결과 응답시간은 분석 요청부터 GIS의 분석 결과·추천 경로 표시까지 5초 이내로 평가한다. 문서의 목표와 실제 측정 성과를 구분한다.

과거 문서 정리에서는 기존 제출 PDF·PPTX·WBS와 중복 명세를 현재 목록에서 제외했다. 9월 30일의 화면설계 PPTX·ROI 증빙과 사용자가 보유한 옛 ERD 원본은 보존하며 WBS는 첨부 원본을 참조한다. 현재 outputs의 ERD와 시스템 아키텍처 그림은 10월 8일 목표 설계로 갱신했다. PPTX의 이전 구성은 현재 설계와 구분하며 상세 기준은 outputs의 Markdown 문서를 따른다. 현재 Markdown 정본과 보존 원본·로컬 보조자료의 역할은 outputs 안내에서 구분한다. 현재 전달 자료와 실행 계약의 관계는 [MASTER §15](docs/MASTER.md#15-대외-산출물)를 따른다.

`sources.yaml` 은 데이터 정본이다. 기계가 읽으므로 손으로 고칠 때 주의할 것.

### 문서에도 검사가 붙어 있다

```bash
uv run python tools/docnum_check.py     # 문서 숫자 ↔ 산출물 · 필드표 대조
uv run python -m pytest tests/test_doc_style.py tests/test_reproducibility.py -q
```

문체·절 번호·어휘·생애주기·죽은 경로를 전부 코드가 본다.
**규약을 새로 적을 때는 강제자를 같이 만든다**(MASTER §17).

★ 강제자를 만들 때는 **그 강제자 자신의 목록 · 범위 · 형식 · 환경**을
실물과 대조한다(`DECISIONS §114-7`). 면제 목록에는 역방향을, 루트 기준
순회에는 형제 확인을, 형식 의존 검색에는 형식별 판독을 함께 붙이고,
참조하는 파일이 CI 에도 있는지 본다 — gitignore 대상이면 로컬에서만
통과하는 검사가 된다.

### `D-XX` 는 날짜가 아니다

**미결정 항목 번호(Decision)** 다. 2026-08-07 「미결정 사항 정리」에서 왔고
`MASTER §10-0` 에 대응표가 있다. 새 D 번호는 만들지 않는다.

### 숫자의 정본은 문서가 아니다

문서에 적힌 구간 수·판정 수는 **파이프라인 산출물의 사본**이다. 정본은
`data/processed/segments.geojson`, 기대값은 `data/golden/segments.fingerprint.json`
이다. 셋이 어긋나면 산출물이 옳다.

---

## 실행

### 기획서로 작업 시작

[outputs/README.md](outputs/README.md)에서 현재 파트의 문서 순서·첫 작업·필요 입력을 확인하고 맡길 구현을 요청한다. 저장소에 반영된 문서를 다시 첨부할 필요는 없다. 예를 들어:

> AGENTS.md와 outputs/README.md를 읽고 현재 파트의 최신 기획서와 PLAN을 기준으로 첫 기능부터 구현해줘. 기존 코드·계약·자료를 확인하고, 미정 사항에 의존하지 않는 범위부터 진행해줘.

AI는 [AGENTS.md](AGENTS.md)의 시작 흐름에 따라 역할·현재 브랜치·로컬 변경·기존 구현을 확인하고 작은 기능부터 구현·검사한다. 첨부만으로 구현을 시작하거나 문서의 미정 사항을 확정하지 않는다. 첫 기능에 필요한 모델·사진·GIS 원자료가 없으면 해당 입력을 확인하면서 독립 작업을 진행한다. 기존 GIS·로컬 분석·3D 화면과 새 공통 API·PostgreSQL·S3·가상 촬영 연동의 구현 상태를 대조한다. 역할 개정만으로 브랜치·CODEOWNERS·배포 권한이 변경되지는 않는다.

### GIS·공통 API와 검사 도구의 Python 개발 환경 준비

PowerShell과 Git Bash 모두 저장소 루트에서 다음 명령을 실행한다.

```powershell
uv lock --check
uv sync --locked --all-extras
git config core.hooksPath .githooks   # 커밋 시점 방어. 클론 후 1회
```

`uv.lock`은 직접·간접 의존성의 정확한 버전과 배포 파일 해시를 기록하는 잠금 파일이다. 팀원이 같은 의존성 기준으로 설치하도록 `pyproject.toml`과 함께 Git으로 공유하며 유지한다. 삭제하거나 손으로 편집하지 않는다. 의존성을 바꿀 때는 uv로 갱신하고 `uv lock --check`로 선언과 잠금의 일치를 확인한다. `--locked`는 잠금 갱신이 필요한 상태에서 설치를 중단하고, `--all-extras`는 현재 GIS·DB·공통 API와 개발·검사 도구를 함께 설치한다. 신규 API는 `api` 선택 의존성, PostgreSQL 연결은 `db` 선택 의존성을 사용한다. 로컬 사진 AI 데모는 별도의 기존 모델·Python 환경을 사용하며 준비된 PC의 실행 방법은 `web/README.md`를 따른다. 정식 ROI와 새 3D 앱의 실행 환경까지 준비됐다는 뜻은 아니다.

`uv pip install -e .` 은 쓰지 않는다. `[build-system]` 이 있으므로 위 `uv sync`가
현재 저장소를 editable로 설치한다. 데이터 재생성 없이 기존 웹을 확인할 때는 다음 명령을 쓴다.

```powershell
uv run python tools/serve.py        # 캐시 없는 개발 서버
```

### 공통 API 로컬 실행과 확인

공통 API는 기능 담당자가 같은 인증·오류·저장 규칙을 재사용하는 기반이다. 현재 제공하는 실제 주소는 `GET /api/v1/health`, 차량별 도로 상태 조회 `GET /api/v1/roads/status?vehicle_profile_id=...`, catalog·관제 세션·경로 라우터와 사진 등록·조회·수정 `POST/GET/PUT /api/v1/photos`(현장 사진은 real, 3D 가상 장면 사진은 simulation 데이터셋), 분석 접수 `POST /api/v1/analysis-jobs`, 작업 조회 `GET /api/v1/analysis-jobs/{job_id}`다. 사진 분석에는 최신 DB 마이그레이션·사진 저장 설정과 `api-ai` 이미지의 SegFormer 모델 연결이 필요하다. 경로 기능은 아래 준비 단계이며 실제 도로/저장 어댑터가 연결되지 않으면 503이다. 3D 촬영과 로컬 사진 AI 데모용 `tools/serve.py`는 공통 API와 별도로 실행한다.

먼저 위 의존성을 설치하고 [MASTER §18-9](docs/MASTER.md#18-9-db-확장)의 기존 DB·계정·마이그레이션을 준비한다. 운영자가 제공한 토큰 설정을 Git에서 제외되는 `.secrets/api_tokens.json`에 UTF-8로 둔다. 최상위 구조는 `{"tokens": [...]}`이고 목록의 각 항목은 다음 값을 가진다.

| 필드 | 내용 |
| --- | --- |
| `token_id`, `actor_id` | 토큰을 관리할 식별자와 사용자·작업자 식별자 |
| `token_sha256` | 토큰 원문의 SHA-256 지문, 소문자 16진수 64자리. 원문은 파일에 저장하지 않는다. |
| `role` | `viewer`, `operator`, `reviewer`, `worker` 중 하나 |
| `datasets` | 접근할 데이터셋 목록. `real`, `simulation` 중 허용된 값 |
| `expires_at` | 운영자가 명시한 UTC ISO 8601 만료시각. `Z` 또는 `+00:00` 필수 |
| `revoked`, `disabled` | 선택 boolean. 회수·사용 중지 여부이며 생략하면 `false` |

토큰 발급 방식과 만료기간 정책은 #243에서 확정한다. 프로그램은 만료일을 임의로 정하지 않으며, 토큰 파일을 요청마다 다시 읽어 회수·권한 변경을 적용한다. 읽기 실패 시 이전 설정으로 계속 허용하지 않고 503을 반환한다. 토큰 원문은 저장소·프런트엔드 번들·로그에 넣지 않는다.

시험 토큰은 `tools/api_tokens.py`로 발급·확인·폐기한다. 위 파일 형식과 공통 인증의 검증기를 그대로 쓰며, 만료시각(`--expires-at` UTC 또는 `--valid-minutes`)을 지정하지 않으면 발급하지 않는다. 원문은 화면에 출력하지 않고 `--secret-out`의 새 파일에만 줄바꿈 없이 쓴다. 저장소 안에서는 Git 제외 `.secrets/` 아래만 허용한다. 아래 ID·사용자·시각은 예시다.

```powershell
New-Item -ItemType Directory -Force .secrets/clients | Out-Null
uv run --no-sync python tools/api_tokens.py issue --token-file .secrets/api_tokens.json `
  --token-id gis-viewer-20261022 --actor-id jihye --role viewer --dataset simulation `
  --expires-at 2026-10-22T09:00:00Z --secret-out .secrets/clients/gis-viewer-20261022.token
uv run --no-sync python tools/api_tokens.py list --token-file .secrets/api_tokens.json
$token = (Get-Content -LiteralPath .secrets/clients/gis-viewer-20261022.token -Raw).Trim()
# 사용 후 폐기한다. 지문이 같은 원문 파일만 함께 지운다.
uv run --no-sync python tools/api_tokens.py revoke --token-file .secrets/api_tokens.json `
  --token-id gis-viewer-20261022 --secret-file .secrets/clients/gis-viewer-20261022.token
```

토큰 파일이 아직 없으면 첫 발급에 `--create`를 붙인다. 역할은 `viewer`·`operator`·`reviewer`·`worker`, 데이터셋은 `--dataset`을 반복해 `real`·`simulation` 중에서 고른다. 폐기는 항목을 지우지 않고 `revoked`로 남겨 같은 원문을 다시 쓰지 못하게 한다. 토큰 파일은 임시 파일에 검증한 뒤 교체하고 동시 변경을 잠금 파일로 막는다. PC에서 직접 실행한 API는 다음 요청부터 반영하지만 Docker API는 아래 재생성 명령으로 새 파일을 연결한다. `list`는 지문·원문 없이 상태(active·expired·revoked·disabled)만 보여 준다.

```powershell
uv run --no-sync python -m firelane_api --token-file .secrets/api_tokens.json --idempotency-wait-ms 1000
```

`--idempotency-wait-ms`는 요청 기록을 확보하는 DB 문장의 대기 상한이며 반드시 지정한다. 위 1000ms는 로컬 시험 예시이고 운영 기본값이 아니다. 운영 시간값과 재시도 간격은 #243에서 정한다. 같은 키의 요청이 상한을 넘겨 기다리면 후행 요청을 롤백하고 503을 반환한다. 먼저 실행 중인 요청은 보존하며 같은 키로 다시 시도한다. 이 제한은 기록 확보 뒤 업무 처리에는 남기지 않고, DB에 이미 더 짧은 제한이 있으면 그 제한을 유지한다.

기본 주소는 `http://127.0.0.1:8001`이고 `--port`로 포트를 바꿀 수 있다. 이 명령은 같은 PC에서 확인하는 용도다. 토큰이나 대기 제한 설정이 없거나 잘못되면 서버 시작을 거부한다. 요청에는 `Authorization: Bearer <토큰 원문>`과 `X-Dataset-Id: real` 또는 `simulation`이 필요하다. 토큰이 없거나 만료되면 401, 역할·데이터셋 권한이 부족하면 403이다. 오류의 `request_id`는 응답 헤더 `X-Request-Id`와 같아 실패한 요청을 찾는 번호표가 된다.

시작이 거부되면 `API 설정을 확인해 주세요(<단계>)` 뒤에 해결 방법이 나온다. 단계는 `token_file`(토큰 파일), `storage_config`(S3·로컬 폴더 저장 설정, AWS 로그인), `model_settings`(선택형 AI 경로), `app`(기능 라우터 규칙 위반)이다. 경로·비밀번호·토큰·예외 원문은 출력하지 않는다. API 계정 비밀번호 파일은 DB에 연결할 때 읽으므로 없거나 틀려도 API는 시작하고, health의 `db=unavailable`과 `dependency_check` 로그로 드러난다. 미리 확인하려면 아래 실행 전 점검을 쓴다. 같은 포트에 이미 응답하는 서버가 있으면 새 API를 시작하지 않고 그 서버가 FireLane API인지와 확인 명령을 알려 준다. 기존 프로그램은 종료하지 않는다. Windows에서 두 서버가 같은 포트를 함께 잡아 요청이 옛 서버로 가던 문제(#217 R11)를 막으려고 Windows에서는 배타적으로 바인딩한다.

기본 실행의 `health`는 API와 DB를 실제로 확인한다. S3 설정을 주면 버킷 접근을, [선택형 AI 실행환경](#선택형-ai-docker-실행환경-준비)을 연결하면 실제 모델 실행도 검사한다. 연결하지 않은 구성은 `unknown`으로 표시하며 분석 작업자는 아직 연결하지 않아 전체 HTTP 503을 유지한다. 서버 실행 성공이나 health 응답 속도가 전체 기능 완료·5초 KPI 달성을 뜻하지 않는다.

오류를 찾을 때는 응답의 `X-Request-Id`와 같은 `request_id`가 있는 서버 로그부터 확인한다. CLI에서는 실행한 터미널에, Docker에서는 `docker compose --profile api logs --tail 100 api`에 한 줄의 `key=value` 사건이 나온다. HTTP 요청 로그는 요청당 한 줄이며, 관련 검사·정리 사건이 같은 번호로 이어진다.

| 사건(`event`) | 읽을 내용 |
| --- | --- |
| `api_request` | `status`는 HTTP 상태, 오류 때 `reason`은 공통 오류 코드다. 같은 409도 `policy_unresolved`와 `storage_unavailable`을 구별한다. |
| `dependency_check` | 연결한 준비 검사에서 미준비·예외·잘못된 반환값을 기록한다. `reason`은 db/storage/model 등의 대상, `error`는 `probe_unavailable`·`probe_exception` 등의 고정 코드다. |
| `model_check` | 실제 모델 검사 프로세스 한 번의 결과다. `error`로 `interpreter_missing`·`probe_timeout`·`probe_cleanup_failed`·`model_files_invalid`·`inference_failed` 등을 구별한다. 캐시 재사용은 새 모델 실행으로 기록하지 않는다. |
| `storage_compensation` | 미확정 파일 정리의 성공·실패다. HTTP 밖 재정리는 장부의 최초 등록 `request_id`로 연결한다. 장부를 읽지 못하면 번호 없이 실패 사유만 남는다. |
| `storage_reconciliation` | 재정리의 최초 DB 조회 실패나 일부 처리 후 중단이다. 앞서 완료한 파일의 개별 정리 기록도 유지한다. |

토큰·비밀번호·객체 키·모델 경로·예외 원문은 이 진단에 추가하지 않는다. 로그 출력 장치가 실패해도 요청·정리의 기존 처리 결과는 유지한다. 이 로그는 장애 원인을 찾는 기록이며 GIS 표시까지의 KPI 수집 완료를 뜻하지 않는다.

```powershell
uv run --no-sync pytest tests -q -k api
uv run --no-sync python tools/test_api_postgres.py
```

첫 명령은 API 관련 검사를 실행하며, 별도 시험 DB 연결이 없으면 실제 PostgreSQL 검사는 건너뛴다. 둘째 명령은 실행 중인 기존 로컬 DB와 `.secrets/`의 관리자·API·조회 전용 계정 비밀번호로 `firelane_api_test_<UUID>` 전용 DB를 새로 만들고, 실제 동시 요청·실패 취소·재전송·접근 분리와 파일 저장 장부의 보상 처리를 검사한 뒤 자신이 만든 DB만 제거한다. API·조회 전용 계정으로 각각 접속해 두 데이터셋의 허용·거부 권한과 시험 행의 롤백도 확인한다. 파일 저장소는 시험 전용 가짜 저장소이며 AWS에 접속하지 않는다. 기존 `firelane` DB의 표와 자료는 수정하지 않는다. 합성 시험용 저장 결과이며 실제 사진이나 업무 자료를 처리한 결과가 아니다. 기능 라우터의 연결 방법과 보장 범위는 [MASTER §18-9](docs/MASTER.md#18-9-db-확장)에 둔다.

### 실행 전 점검

API·DB·웹을 켜기 전에 무엇이 빠졌는지 한 번에 확인한다. 아무것도 바꾸지 않으며 비밀번호·토큰·키 값은 출력하지 않는다.

```powershell
uv run --no-sync python tools/infra_preflight.py --check-db                 # 기본 API·DB·웹
uv run --no-sync python tools/infra_preflight.py --with storage --with ai   # S3·선택형 AI도 쓸 때
```

Docker 엔진과 선택한 Compose 파일 조합, `.secrets`의 DB 비밀번호 파일 형식·토큰 파일 검증과 유효 토큰 수, S3 설정 형식과 임시 인증 파일(`--with local-storage`면 로컬 저장 설정과 사진 폴더), 대기 상한·AI 모델 경로(셸 환경에 없으면 Compose처럼 `.env` 값), `--with scene3d-capture`면 3D 촬영 요청을 받을 8011의 `serve.py --scene3d`, API(8001)·웹(8080)·DB(15432) 포트를 누가 쓰는지, 기존 DB 볼륨 존재를 본다. `--check-db`는 조회 전용 계정으로 적용된 마이그레이션 번호와 저장소의 최신 번호를 대조한다. 컨테이너·볼륨은 `-p` 없는 `docker compose`가 고르는 프로젝트 이름(`COMPOSE_PROJECT_NAME`·`.env`·저장소 폴더 이름을 Compose가 해석한 결과)을 Compose에게 직접 받아 보고 첫 줄 `compose_project`에 표시한다. 다른 이름으로 실행 중이면 `--project`로 지정한다. 결과는 `[PASS]`·`[WARN]`·`[FAIL]`과 고치는 방법이며 FAIL이 있으면 종료 코드 1이다. `config --quiet` 통과나 이 점검의 PASS가 인증·S3 접근·실제 실행 성공을 증명하지는 않는다. 포트를 Docker 밖 프로그램이 쓰고 있으면 옛 개발 서버일 수 있으니 확인하고 임의로 종료하지 않는다.

### 기능 담당자의 공통 API 연결 순서

사진·분석(가연), 경로·검토(지혜), 가상 촬영 입력(진욱) 기능을 공통 API에 붙일 때의 실행 순서다. 라우터·저장 규칙의 상세는 [MASTER §18-9](docs/MASTER.md#18-9-db-확장)의 1~6단계를 따른다.

1. 최신 `dev`를 반영하고 `uv sync --locked --all-extras` 뒤 위의 실행 전 점검을 실행한다.
2. DB를 켜고(`docker compose --profile db up -d --wait db`) 마이그레이션 적용 전에 아래 **DB 백업과 격리 복원 확인**으로 백업한다. 이어 `alembic upgrade head`, 도로·차량 기준 자료를 넣는 `tools/db_load_roads.py`(먼저 `--dry-run`), `tools/db_check_privileges.py`를 실행한다. 넣기는 같은 자료면 바꾸지 않고 다른 자료가 있으면 전체를 취소한다(DECISIONS §315). 새 발행 파일이 같은 도로망에서 이름·길이·기준 폭·출처만 바뀌었으면 `tools/db_load_roads.py --update-attributes`로 미리보고 백업 뒤 `--apply`로 그 열만 고친다. 구조가 바뀌면 멈춘다(DECISIONS §337).
3. `tools/api_tokens.py issue`로 필요한 역할·데이터셋·만료시각의 시험 토큰을 받는다. 공유 채팅에 원문을 붙이지 않는다.
4. 기능 라우터는 `src/firelane_api/features/` 아래 자기 모듈에서 `api_router(permission=...)`로 만들고 `FEATURE_ROUTERS`에 추가한다. 규칙을 어기면 API 시작이 `app` 단계에서 이유와 함께 멈춘다.
5. 기능 표는 새 Alembic 마이그레이션으로 만든다. `down_revision`은 현재 최신 번호 하나를 가리키고, 표마다 `firelane_api`·`firelane_readonly`의 권한을 명시한다(자동 기본 권한 없음, DECISIONS §272). 같은 PR에서 `tools/db_check_privileges.py`에 허용·거부 검사를 추가한다. 최신 번호가 둘로 갈라지면 `tests/test_infra_preflight.py`가 실패한다.
6. `uv run --no-sync pytest tests -q -k api`와 `uv run --no-sync python tools/test_api_postgres.py`로 확인한다. 실패한 요청은 응답의 `X-Request-Id`로 서버 로그의 같은 `request_id`를 찾는다.

### 로컬 시연용 사진 저장(폴더)

S3를 쓰기 전 로컬 시연에서는 사진·실험 manifest를 이 PC의 폴더에 둔다(DECISIONS §318). 장부·실패 보상·파일 전달 규칙은 S3와 같고 AWS 인증은 쓰지 않는다. S3 구성(`compose.storage.yml`)과 함께 쓰지 않는다.

```powershell
if (-not (Test-Path -LiteralPath .secrets/storage.local.json)) {
    Copy-Item infra/api/storage.local.example.json .secrets/storage.local.json
}
# .secrets/storage.local.json의 max_bytes(사진·manifest 최대 바이트)를 채운다.
$env:FIRELANE_LOCAL_OBJECTS_DIR = Join-Path $env:LOCALAPPDATA 'FireLane\api-objects'   # 저장소 밖, 미리 만든 폴더
# 처음 한 번만: 이 폴더가 사진 폴더라는 표시 파일을 만든다. 없으면 API가 시작하지 않는다.
$marker = Join-Path $env:FIRELANE_LOCAL_OBJECTS_DIR '.firelane-local-objects'
if (-not (Test-Path -LiteralPath $marker)) { New-Item -ItemType File -Path $marker | Out-Null }
uv run --no-sync python tools/infra_preflight.py --with local-storage
docker compose -f docker-compose.yml -f infra/api/compose.local-storage.yml --profile api up -d --build api web
```

예시의 `root`는 컨테이너 안 위치(`/var/lib/firelane/objects`)이며 Compose가 위 폴더를 그곳에 연결한다. API를 PC에서 직접 실행할 때는 `root`에 그 폴더의 절대 경로를 적은 별도 설정을 `--storage-config`로 준다. 예시는 시험 설정이라 `privacy_review`가 `"trial_accept_all"`이다(DECISIONS §316). health의 storage는 표시 파일이 있고 폴더에 쓸 수 있으면 ready다. Docker Desktop은 `create_host_path: false`여도 없는 경로에 빈 폴더를 만들기 때문에, 경로에 오타가 있으면 표시 파일이 없어 실행 전 점검이 FAIL이고 API도 시작하지 않는다. 로컬 폴더로 확인한 결과는 S3 검증이 아니다.

### 로컬 시연 순서(DB → API → 웹 → 분석 작업자)

DB를 거치는 정식 흐름을 이 PC에서 처음부터 보여 주는 순서다. 위의 토큰과 로컬 저장 설정을 준비했다고 가정한다. 마이그레이션 전에 아래 **DB 백업과 격리 복원 확인**으로 백업한다.

```powershell
# 1. DB: 켜기 → 최신 구조 → 도로·차량 기준 자료(먼저 --dry-run) → 권한 확인
docker compose --profile db up -d --wait db
uv run --no-sync alembic upgrade head
uv run --no-sync python tools/db_load_roads.py --dry-run
uv run --no-sync python tools/db_load_roads.py
uv run --no-sync python tools/db_check_privileges.py
# 2. API(로컬 폴더 저장) → 3. 웹. 화면과 API는 같은 주소 127.0.0.1:8080에서 만난다.
$env:FIRELANE_API_IDEMPOTENCY_WAIT_MS = "1000"   # 로컬 시험값
$env:FIRELANE_LOCAL_OBJECTS_DIR = Join-Path $env:LOCALAPPDATA 'FireLane\api-objects'
$env:FIRELANE_AI_MODEL_DIR = Join-Path $env:LOCALAPPDATA 'FireLane\models\segformer-b0-cityscapes'
# 3D 촬영 저장을 받을 serve.py는 별도 터미널에서 먼저 켠다: uv run --no-sync python tools/serve.py --scene3d 8011
uv run --no-sync python tools/infra_preflight.py --check-db --with local-storage --with scene3d-capture --with ai
docker compose -f docker-compose.yml -f infra/api/compose.local-storage.yml -f infra/api/compose.ai.yml --profile api up -d --build api
docker compose -f docker-compose.yml -f infra/web/compose.local-scene3d-capture.yml up -d web
# 확인: 토큰은 파일에서 읽어 요청 헤더에만 쓴다(화면·로그에 출력하지 않는다).
$token = (Get-Content -LiteralPath .secrets/clients/<토큰 ID>.token -Raw).Trim()
$headers = @{Authorization = "Bearer $token"; 'X-Dataset-Id' = 'real'}
try { Invoke-RestMethod http://127.0.0.1:8080/api/v1/health -Headers $headers } catch { $_.ErrorDetails.Message }
(Invoke-RestMethod 'http://127.0.0.1:8080/api/v1/roads/status?vehicle_profile_id=vehicle-midsize-pumper-team-v1&limit=3' -Headers $headers).items
```

점검은 FAIL 없이 끝나야 한다. 사진 등록에는 로컬 저장 설정의 `privacy_review: "trial_accept_all"` 시험 정책과 최신 DB 마이그레이션·도로 적재가 필요하다. 이 작업 브랜치의 3D 분석은 PNG·manifest 등록 → 4필드 분석 작업 접수 → 상태 조회 → 성공 결과의 도로 상태 게시까지 연결한다. 실제 추론은 위 `api-ai` 이미지의 SegFormer·Node 실행 환경을 사용하며, 기본 `api` 이미지에는 AI 실행 도구가 없다. 3D의 기본 약 120초 조회에 맞춰 API 분석은 AI 준비 자식 프로세스 15초, SegFormer 요청 75초, Node 폭 계산 20초의 대기 상한을 적용한다. 시간 초과는 성공 폭으로 간주하지 않고 작업 실패로 저장한다. `GET /api/v1/health`의 worker 항목은 별도 작업자 미연결 상태를 계속 표시할 수 있다.

화면은 `http://127.0.0.1:8080/`(GIS)·`/api-check.html`(연결 점검)·`/scene3d/integrated/`(3D)이며, 3D 분석 연결 주소는 `http://127.0.0.1:8080`이다. 경로 API는 `GET /api/v1/catalog`의 `road_data_url`에서 노드 ID를 고르고 `POST /api/v1/control-sessions` → `POST /api/v1/route-queries`(202) → `GET /api/v1/route-queries/<query_id>`로 결과를 본다(DECISIONS §336·§337). 실제 3D 촬영의 분석 시간과 현장 통행 정확도는 별도로 확인한다.

### Catalog·경로 API의 DB 연결

`src/firelane_api/navigation_db.py`가 PR #325의 실제 PostgreSQL 표와 파일 저장소를
`contracts/navigation.py` 계약으로 연결한다. CLI에 `--storage-config`를 주면 서비스를
주입하며, 저장소가 없으면 근거 스냅샷을 보존할 수 없어 503이다. 접수 뒤 계산하고
시작 때와 60초마다 중단 작업을 복구한다(DECISIONS §336·§337). 기본 GIS의 빠른·안전
경로는 기존 브라우저 계산을 유지하며, 정식 관제 세션 선택 저장과는 아직 연결하지 않았다.

| 순서 | 호출 | 연결 후 응답 |
| --- | --- | --- |
| 1 | `GET /api/v1/catalog` | 같은 도로망 버전·허가된 도로 자료 URL·임시 차량 한 종류·실제 등록 분석 설정 |
| 2 | `POST /api/v1/control-sessions`, 본문 `{}` | 201, `session_id`·선택 버전 0 |
| 3 | `POST /api/v1/route-queries` | 202, `query_id`·`queued`·`status_path` |
| 4 | `GET /api/v1/route-queries/{query_id}` | 대기 또는 계산 결과. 최대 한 후보/정상 도달 불가/계산 실패 구분 |

모든 호출은 `Authorization: Bearer <토큰>`, `X-Dataset-Id: simulation`을 사용한다.
POST마다 `Idempotency-Key`를 주고, 같은 요청 재전송 때 같은 키·본문을 유지한다.
아래 ID는 2026-10-22 팀장 인계 예시다. 실제 적재 후 catalog·도로 상태와 맞는지 먼저 확인한다.
`session_id`는 2번 응답으로, 도로 버전은 최신 `GET /roads/status` 값으로 교체한다.

```json
{
  "control_session_id": "<session_id>",
  "origin_node_id": "RN-1933039-2834503",
  "destination_node_id": "RN-1933199-2834880",
  "vehicle_profile_id": "vehicle-midsize-pumper-team-v1",
  "analysis_job_id": null,
  "expected_road_versions": [{"road_segment_id": "DM-193315-283468-1GLE", "version": 0}]
}
```

DB 임시 차량은 팀 인계값 2.5m이고 `width_basis=unknown`이다.
실차 제원·미러 포함 범위가 확인된 것으로 승격하지 않는다. 기준 도로폭과 분석 통행폭은
분리하며 `null`을 0m나 기준폭으로 채우지 않는다. 회색은 가중치 5의 미확인 후보이고
`available`은 경로 존재를 뜻한다. 통행 가능 확정은 아니다.

`tools/db_load_roads.py`로 RN/seg_uid·1,290구간/1,144노드·차량·도로 상태를 적재한다.
`observation_state=missing`은 폭·색을 채우지 않은 미확인 상태다. 공통 사진 분석은
`/analysis-jobs`에서 접수하고 게시한 도로 상태를 경로 API가 읽는다. 후보 stale,
선택 저장·GIS의 정식 관제 연결은 후속이다. 같은 DB·저장소를 쓰는 서버와 인증된 웹을
팀원이 함께 사용해야 공유되며, 로컬 loopback 서버를 켠 것만으로 팀원 접속이 열리지는 않는다.

관련 검사(별도 PostgreSQL 검사는 임시 DB에서 실행):

```powershell
uv run --no-sync pytest -q tests/test_api_navigation.py tests/test_api_navigation_service.py tests/test_route_api_engine.py
uv run --no-sync python tools/test_api_postgres.py
```

### CCTV 사진 추가·수정과 자동 AI 분석

같은 PC에서 사진을 시험할 때는 `tools/serve.py`를 모델이 준비된 Python으로 실행한다.
`/api/photo-mode`가 `local`이면 사진·메타데이터·분석 결과는 같은 브라우저·주소의 IndexedDB에
보관한다. 사진창의 **사진 등록**으로 저장하며 수정 버튼은 노출하지 않는다. 분석은 기존
`/api/local-segmentation`과 ROI 최소폭 계산을 사용한다. 사진 저장·분석 실패 사유와 원본은
유지하고, 버전·SHA·현재 도로 기준 폭이 다른 과거 결과는 적용하지 않는다.
설정·실행은 [웹 안내](web/README.md#사진-등록과-로컬-저장)를 따른다.

공통 API 연결은 [CONNECT §1~6](docs/CONNECT.md)을 따른다. 최신 DB 마이그레이션과
도로 자료·API·모델·서버 폴더를 준비한 뒤 기존 발급 토큰 파일로 로컬 GIS를 연결한다.
이 명령은 3D 사진을 읽는 `simulation` 예시이며 현장 사진은 `real`을 사용한다.

```powershell
uv run --no-sync python tools/serve.py 8010 --host 127.0.0.1 `
  --photo-api-token-file .secrets/clients/trial-marscoolcat.token --photo-api-port 8001 --photo-api-dataset simulation
# http://127.0.0.1:8010/
```

개발 서버의 `/api/photo-mode`는 `shared`와 설정한 데이터셋을 알린다. 토큰은 서버에만
남고 같은 PC의 고정 API 주소만 중계한다. 공유 연결 실패를 브라우저 저장 성공으로 대체하지 않는다.
`GET /photos`의 CCTV별 사진을 가져오며 simulation에는 정적 현장 사진을 섞지 않는다.
가상 사진 등록은 3D 화면의 기존 등록 기능을 사용하고 GIS의 현장 사진 등록은 real에서 제공한다.

분석은 `POST /analysis-jobs`로 접수하고 `GET /analysis-jobs/{id}`를 조회한다. 도로색과
폭은 `GET /roads/status`의 게시값을 사용한다. 차량·설정 기본값은 CONNECT를 따르며 서버
catalog의 시연 기준 차량 선택을 제공하고, 다른 GIS 차량을 선택하면 서버 차량 ID·전폭이 맞을 때만 적용한다. 서버의 차감 후 폭에
0.3m를 다시 빼지 않는다. 사진은 분석 실패에도 유지하며 실패 사유·시간 초과를 표시한다.
로컬 저장의 서버 이관·팀원 동기화, 사람 판단의 DB 저장·자동 파기와 실제 3D→GIS 전체 검수는 별도다.

### 로컬 API의 S3 연결 준비

`--storage-config` 또는 `FIRELANE_STORAGE_CONFIG` 환경변수로 파일 경로를 주면 기존 공통 저장 서비스를 API에 연결한다. 명령 인자가 환경변수보다 우선하며, 둘 다 없으면 기존 API·DB 실행을 유지한다. 제한 역할의 실제 버킷 접근·로컬 Docker의 합성 파일 처리와 별도 시험 DB의 공통 장부 연결·중복 방지·DB 실패 보상을 확인했다. S3 설정을 주면 health가 버킷 접근 상태도 조회한다. 정식 사진 API·photo 행 저장/조회·마스킹 정책은 별도다.

`aws login` 프로필을 Python에서도 읽으려면 CRT 인증 의존성이 필요해 API 선택 의존성에 `boto3[crt]`를 사용한다([Boto3 자격증명 안내](https://docs.aws.amazon.com/boto3/latest/guide/credentials.html)). 변경된 잠금 파일로 재설치한다.

```powershell
uv sync --frozen --all-extras
if (-not (Test-Path -LiteralPath .secrets/storage.json)) {
    Copy-Item infra/api/storage.example.json .secrets/storage.json
}
```

예시 파일은 의도적으로 미완성이다. 사용자가 정한 시험값 또는 확정한 운영값으로 아래 항목을 채워야 실행된다. 접근 키·비밀 키·세션 토큰은 JSON에 넣지 않는다.

| 설정 | 역할 |
| --- | --- |
| `profile_name` | PC에서는 파일 저장용 최소 권한 AWS 프로필을 명시한다. 현재 PC의 `firelane-storage`는 `firelane`에서 시험 역할을 맡는다. EC2에서는 아래 역할 연결 절에 따라 `null`을 명시한다. 필드 누락은 오류다. |
| `expected_account_id`, `bucket`, `region` | 사용할 계정·버킷·리전을 고정한다. 시작 시 같은 프로필의 STS 계정을 대조하고 모든 파일 요청에서 버킷 소유자도 확인한다. |
| `connect_timeout_s`, `read_timeout_s`, `total_attempts` | AWS 연결·읽기 제한시간과 최초 요청을 포함한 총 시도 횟수. STS 계정 확인에도 적용한다. |
| `max_bytes.photo`, `max_bytes.manifest` | 사진·실험 manifest의 각각 최대 바이트 수. 미정인 #243 운영값을 임의 기본값으로 채우지 않는다. |
| `privacy_review` | 선택. 생략하거나 `null`이면 사진 저장이 409(마스킹 근거 정책 미정)다. 시험 설정에서만 `"trial_accept_all"`로 real·simulation 사진의 마스킹 확인을 뺀다(DECISIONS §316). 요청의 마스킹 선언은 그대로 기록하고 통과마다 감사 사건을 남긴다. |

인공지능사관학교의 로그인 프로필은 `firelane`이며, 기존 `default`·`firelane-s3-test`와 계정이 다르다. 로그인 후 계정을 확인하고 사용할 비공개 버킷·제한 역할을 준비한 뒤 그 역할 프로필을 설정에 쓴다. 기존 `infra/s3-test`의 state·tfvars·plan에 새 계정 값만 덮어쓰지 않는다. 새 계정의 실행 위치는 `infra/s3-aica-test`이며 [생성과 검사 방법](infra/s3-test/README.md#인공지능사관학교-계정의-생성-계획)을 따른다. 2026-10-19 버킷·제한 역할 생성과 보안 설정 확인 뒤 제한 역할 접속, 네 허용 경로의 합성 파일 저장·조회·삭제와 금지 경로 거부를 확인했다. 같은 역할의 임시 인증으로 Docker API를 시작하고 컨테이너 안에서도 파일 처리를 확인했다. 정식 사진 API의 photo 행 저장/조회 연결과 운영 검증은 남아 있다.

기존 로컬 DB·토큰과 완성한 S3 설정이 준비되면 PC에서 실행한다. 아래 1000ms는 기존 로컬 시험 예시다.

```powershell
uv run --no-sync python -m firelane_api --token-file .secrets/api_tokens.json --idempotency-wait-ms 1000 --storage-config .secrets/storage.json
```

설정 누락·잘못된 값·로그인 실패·다른 계정이면 원문 오류를 출력하지 않고 시작을 중단한다. STS 일치는 로그인한 계정을 확인한 것이며 버킷의 저장·조회·삭제 권한까지 확인한 것은 아니다. `health` 요청마다 같은 S3 클라이언트로 `HeadBucket`을 호출해 버킷 접근을 확인한다. 성공하면 `storage: ready`, 권한 거부·없는 버킷·인증/통신 실패면 `unavailable`, S3 미설정이면 `unknown`이다. 기대 버킷 소유자와 기존 연결/읽기 제한시간·총 시도 횟수를 그대로 적용한다. 현재 시험 역할에 있는 `s3:ListBucket` 권한을 사용하며 파일을 생성·조회·삭제하지 않는다. 버킷 접근 성공은 업로드·삭제 권한 전체나 사진 승인 완료를 증명하지 않는다. 선택형 AI 구성을 사용하면 모델도 확인하며, 별도 작업자는 미연결이므로 전체 health는 503일 수 있다. 사진 저장은 `POST /api/v1/photos`로 연결했으며 `privacy_review` 설정을 생략하면 `409 policy_unresolved`로 막는다. 시험 설정의 `"trial_accept_all"`은 모든 사진의 근거 확인을 임시 통과시키고 감사 사건을 남긴다.

Docker에서 연결하려면 아래 **Docker API에 S3 설정 추가** 절의 선택형 Compose 파일을 함께 지정한다. 전체 사용자 `.aws` 폴더나 장기 접근 키를 이미지에 넣지 않는다.

업로드 뒤 DB 등록이 끝나지 않아 장부에 남은 파일은 `tools/storage_reconcile.py`로 다시 정리한다. 기준 경과시간·처리 개수는 운영값이 정해지지 않아 매번 지정하며, 먼저 `--dry-run`으로 대상 수를 확인한다. dry-run은 S3에 접속하지 않는다. 업무가 확정된 파일과 처리 중인 요청의 파일은 지우지 않으며 사진 5일 보관의 만료 삭제와는 별개다. 실제 실행에서 S3 삭제에 실패한 파일(`cleanup_failed`)이 한 건이라도 있으면 `outcome=partial`과 종료 코드 1로 끝난다. AWS 로그인·S3 권한을 확인한 뒤 같은 명령을 다시 실행한다. 처리 중인 요청이 잡은 파일(`deferred`)은 실패가 아니며 다음 실행에서 다시 본다.

```powershell
uv run --no-sync python tools/storage_reconcile.py --dataset simulation --older-than-minutes 60 --limit 50 --dry-run
uv run --no-sync python tools/storage_reconcile.py --dataset simulation --older-than-minutes 60 --limit 50 --storage-config .secrets/storage.json
```

### 공통 API를 로컬 Docker에서 실행

Docker는 API와 라이브러리를 같은 실행 환경으로 묶고, Compose는 API와 DB를 함께 실행한다. `infra/api/Dockerfile`은 API용이고 기존 루트 `Dockerfile`은 GIS 데이터 생성용이다. 이 단계는 #256의 로컬 실행 기반이며 AWS 배포·사진 분석 통합 완료가 아니다.

먼저 위의 DB 계정·마이그레이션과 `.secrets/api_tokens.json`을 준비한다. 기본 구성의 API에는 이 토큰 설정과 `postgres_api_password.txt` 두 파일만 읽기 전용으로 제공한다. S3를 선택하면 아래 절의 두 파일을 추가한다. 관리자·마이그레이션 계정 비밀번호는 API에 제공하지 않는다. 비밀 파일과 Terraform state는 API 빌드 입력에서 제외한다. 개발용 검사 도구 없이 기존 잠금 파일의 `api`·`db` 의존성을 설치하며, 현재 프로젝트 공통 GIS 의존성도 함께 설치된다.

```powershell
$env:FIRELANE_API_IDEMPOTENCY_WAIT_MS = "1000" # 로컬 시험값. 운영값은 #243에서 결정
docker compose --profile api config --quiet
docker compose --profile api up -d --build api
docker compose --profile api ps
docker compose --profile api logs --tail 30 api
```

`api` 프로필은 기존 `db`도 활성화하고 DB의 초기 준비 확인 뒤 API를 시작한다. DB 계정·표를 자동 생성하거나 마이그레이션을 적용하지 않는다. 기존 `postgres_data` 볼륨을 그대로 사용한다. 대기 상한을 지정하지 않으면 API 시작이 실패한다. 기본·S3 구성의 로컬 API는 자동 재시작하지 않으므로, 로그에서 설정 오류를 확인하고 값을 고친 뒤 위의 `up` 명령으로 다시 실행한다. DB의 재시작 정책은 유지하며 운영 API의 자동 복구 정책은 별도로 정한다. `config --quiet` 통과만으로 필수 입력·실행 성공을 판단하지 않는다.

| 접속 위치 | 주소와 역할 |
| --- | --- |
| 내 PC → API | `http://127.0.0.1:8001/api/v1/health`. 위의 토큰·데이터셋 헤더 필요 |
| API 컨테이너 → DB | `db:5432`. 같은 Compose 내부의 DB 이름과 포트 |
| 내 PC의 기존 DB 도구 → DB | `127.0.0.1:15432`. 기존 도구의 접속 방법 유지 |

컨테이너 안에서 API는 `0.0.0.0`으로 요청을 받되 PC의 공개 포트는 `127.0.0.1`에만 연결한다. CLI의 기본값은 기존 PC 실행과 같으며 Compose가 `--host`, `--db-host`, `--db-port`, `--db-password-file`을 명시한다. 8001 포트가 이미 사용 중이면 기존 프로그램을 종료하지 말고 확인한 뒤 `$env:FIRELANE_API_PORT = "8002"`처럼 다른 빈 포트를 지정한다.

인증 없이 브라우저로 열면 **401**이 맞다. 위의 기본 구성에서 유효한 토큰과 정상 DB로 확인하면 `api`·`db`는 `ready`, 나머지는 `unknown`이라 전체 응답은 **503**이다. 아래 선택형 AI 구성에서는 모델 검사 결과도 표시한다. `ps`의 `Up`은 프로세스 실행 상태이며 전체 준비 완료 표시가 아니다. 필수 구성이 모두 준비되기 전에는 200을 성공 조건으로 두지 않는다.

토큰 파일을 고치거나 회수한 뒤에는 다음 명령으로 최신 파일을 다시 연결한다. Compose secret은 개별 파일 마운트이므로 파일을 교체하는 편집 방식에서도 새 설정이 반영되도록 API를 재생성한다. DB는 재생성하지 않는다. 이 절차는 [Docker의 Compose secrets 파일 제공 방식](https://docs.docker.com/compose/how-tos/use-secrets/)을 따른다.

```powershell
docker compose --profile api up -d --no-deps --force-recreate api
```

작업을 마치고 API만 끌 때는 다음 명령을 쓴다. DB와 저장 볼륨은 유지된다.

```powershell
docker compose --profile api stop api
```

2026-10-16 로컬에서 이미지 빌드, 무인증 401·데이터셋 거절 403, 실제 API 계정의 DB 조회, DB 중단 시 `unavailable`과 재시작 후 재접속, API 재생성을 확인했다. 같은 DB 볼륨의 별도 임시 DB에 확정한 합성 행이 재시작 뒤 유지됐고 시험 DB를 제거했다. 토큰 회수·파일 교체 후 재생성·로그의 비밀값 비노출도 확인했다. 기존 `firelane` 업무 행은 수정하지 않았다. 시험 토큰은 회수했고 현재 로컬 토큰 목록은 비어 있으므로 사용할 토큰 설정은 별도로 준비한다. 사진 API·S3·AI·웹 화면 통합, 운영 TLS·클라우드 배포는 미검증이다.

### DB 백업과 격리 복원 확인

`tools/db_backup.py`는 실행 중인 Compose `db` 컨테이너 안의 `pg_dump`로 DB 전체를 백업하고, 같은 PostgreSQL 이미지의 **네트워크 없는 임시 DB**에 복원해 원본과 대조한다. 컨테이너 안의 로컬 소켓 인증을 쓰므로 비밀번호 파일을 읽지 않으며 기존 DB·볼륨에는 쓰지 않는다. 백업에는 서비스 자료가 들어 있어 저장소 안 폴더는 거부한다.

```powershell
$backupRoot = Join-Path $env:LOCALAPPDATA 'FireLane\backups'
New-Item -ItemType Directory -Force $backupRoot | Out-Null
uv run --no-sync python tools/db_backup.py backup --project fire-lane --out-dir $backupRoot
uv run --no-sync python tools/db_backup.py restore-check --backup-dir <위에서 출력한 백업 폴더>
```

`--project`는 DB를 실행한 Compose 프로젝트 이름이다. 저장소 폴더 이름이 `fire-lane`이 아니면 위의 실행 전 점검이 `compose_project` 줄에 보여 주는 이름을 쓴다.

백업 폴더에는 `firelane.dump`(custom 형식), 비밀번호를 뺀 계정 정의 `roles.sql`, `manifest.json`, `SHA256SUMS`가 생긴다. manifest는 백업 전후의 표별 행 수·행 내용 지문, 스키마·표·열·제약·인덱스·소유자·권한, 계정 속성과 마이그레이션 번호를 담는다. 전후가 다르면 백업 중 쓰기가 있었다는 뜻이라 `source_stable=false`로 남기고 복원 대조 기준으로 쓰지 않는다. `restore-check`는 파일 지문을 먼저 확인해 손상·변조된 백업을 복원하지 않고, 임시 DB에 계정 정의→`pg_restore`(한 트랜잭션, 첫 오류에서 중단)를 적용해 같은 항목을 대조한다. 결과는 같은 폴더의 `restore-check-*.json`과 `event=db_restore_check` 줄에 남고 임시 컨테이너는 성공·실패와 관계없이 지운 뒤 남지 않았는지 다시 확인한다. pg_dump·psql 오류 원문은 화면 대신 백업 폴더의 `diagnostics.log`에만 남는다.

EC2처럼 프로젝트 가상환경이 없는 서버는 기본 `python3`(3.9 이상)로 실행한다. 이 도구는 표준 라이브러리와 docker CLI만 쓴다. 코드 폴더 밖의 백업 위치를 root 전용으로 만든 뒤 `sudo env PYTHONPATH=src python3 -B tools/db_backup.py backup --project <서버 Compose 프로젝트> --out-dir <백업 폴더>`처럼 실행한다.

백업 주기·보관기간·보관 위치와 운영 DB에 덮어쓰는 실제 복구 절차는 미정이다(PLAN #108). 이 도구는 요청 시 백업과 격리 복원 확인만 하며 오래된 백업을 지우거나 기존 DB를 덮어쓰지 않는다. 사진 파일은 S3에 있으므로 DB 백업에 들어 있지 않고, 복원 후 S3 객체 존재·파기 대상 재노출 확인은 사진 표와 파기 기능이 생긴 뒤 연결한다(#255).

2026-10-21 로컬 DB와 기존 EC2 DB에서 실제 백업·격리 복원 대조를 통과했다. 로컬은 마이그레이션 적용 전후 각각 확인했고, 변조한 백업은 복원 전에 거부되며 지문을 바꾼 manifest는 해당 표 이름으로 불일치가 보고되는 것도 확인했다. 상세 결과는 [MASTER §18-9](docs/MASTER.md#18-9-db-확장)를 따른다.

### 선택형 AI Docker 실행환경 준비

공통 API와 같은 컨테이너에서 기존 AI 자식 프로세스와 Node 폭 계산기를 실행할 수 있도록 `infra/api/Dockerfile`의 `api-ai` 빌드 대상을 추가했다. 기본 API와 AI는 같은 고정 이미지의 Python 3.12.15를 쓰고, AI 패키지(torch 2.5.1+cpu·transformers 4.57.3)는 `/opt/ai-python`에 분리한다. Node 24와 기존 계산 도구를 함께 넣으며, AI 패키지 목록은 `infra/api/requirements-ai.txt`에 고정한다. 일반 API 빌드는 AI 의존성을 포함하지 않는다.

모델은 [기존 사진 분석 환경 안내](web/README.md#로컬-사진-ai-분석)의 검증된 세 파일을 재사용한다. 아래 모델 경로를 실제 폴더로 지정하고 Linux 컨테이너를 사용하는 Docker Desktop에서 실행한다. Compose는 모델을 읽기 전용으로 연결하며 없는 호스트 폴더를 자동 생성하지 않는다. 사진·모델·인증 파일은 이미지에 넣지 않는다.

```powershell
$env:FIRELANE_AI_MODEL_DIR = Join-Path $env:LOCALAPPDATA 'FireLane\models\segformer-b0-cityscapes'
docker compose -f docker-compose.yml -f infra/api/compose.ai.yml --profile api build api
```

빌드 뒤에는 실제 마스킹한 사진 한 장으로 기존 분할→Node 폭 계산→결과 계약→작업자 종료를 확인한다. 다음 `$aiCheckPhoto`를 사용 허용된 사진의 절대 경로로 바꾼다. 이 명령은 API·DB를 켜거나 S3에 파일을 저장하지 않으며 네트워크 없이 실행한다. CPU 4개·메모리 4 GiB와 스레드 환경값은 앞선 한 장 시험의 조건이며 동시 부하의 운영값은 아니다.

```powershell
$aiCheckPhoto = 'C:\사진\마스킹한사진.png'
docker run --rm --init --pull=never --network none --read-only `
  --tmpfs /tmp:rw,nosuid,nodev,size=256m `
  --cap-drop ALL --security-opt no-new-privileges `
  --cpus 4 --memory 4g --memory-swap 4g `
  --env OMP_NUM_THREADS=4 --env MKL_NUM_THREADS=4 `
  --mount "type=bind,src=$env:FIRELANE_AI_MODEL_DIR,dst=/model,readonly" `
  --mount "type=bind,src=$aiCheckPhoto,dst=/photo/input.png,readonly" `
  firelane-api-ai:local python tools/check_ai_runtime.py --photo /photo/input.png
```

`status=ok`, `check=ai_runtime_only`, `worker_closed=true`는 실행환경 검사 결과다. 같은 사진 위치의 환산 기준 폭을 확인하지 못했다면 `--reference-width-m`을 생략한다. 이때 `width_status=unavailable`, `reference_width_m=null`, `width_m=null`은 미터 폭을 만들지 않은 정상 결과이며 실행환경 실패나 통행 불가 판정이 아니다. 확인한 GIS 기준 폭이 있을 때만 해당 옵션을 추가하며 독립 검증 정답 폭을 환산 입력으로 넣지 않는다.

API 실행이 필요하면 위의 토큰·DB·마이그레이션·대기 상한을 준비한 뒤 같은 두 `-f`로 `up -d --no-build api`를 실행한다. `api-ai` 이미지는 모델 준비 검사를 자동으로 연결한다. 인증된 `/api/v1/health` 요청 때 AI Python에서 고정 모델 파일을 검증하고 메모리의 합성 RGB 32×32 이미지로 기존 추론 함수를 실제 실행한다. 성공하면 `model=ready`, 모델 누락·실행 실패·시간 초과이면 `model=unavailable`이다. 사진이나 결과를 저장하지 않으며 검사 프로세스는 종료한다. 시간 초과면 실행기가 띄운 실제 검사 Python까지 함께 끝낸다.

같은 모델을 health 조회마다 다시 읽지 않도록 성공·실패 결과를 검사 완료 후 30초 동안 재사용한다. 따라서 모델 파일이나 실행환경이 바뀌어도 상태 반영이 최대 30초 늦을 수 있다. 첫 요청과 캐시 만료 뒤 요청에서 모델 검사 한 번의 대기 상한은 30초다. 이는 로컬 준비 점검값이며 분석 요청의 5초 KPI가 아니다. 검사가 끝나면 모델을 메모리에 유지하지 않으므로 다음 사진 분석은 별도로 모델을 준비한다. 합성 이미지의 성공은 모델 실행 가능 여부만 뜻하며 사진 정확도나 통행 판정의 증거가 아니다.

CLI에서 별도로 연결할 때는 `--model-health-check` 또는 `FIRELANE_MODEL_HEALTH_CHECK`에 검사 스크립트 경로를 지정하고 `FIRE_LANE_SEGMENT_PYTHON`과 `FIRE_LANE_SEGFORMER_MODEL`도 준비한다. 명령 인자가 환경변수보다 우선하며, 검사 연결을 선택했는데 필수 경로 설정이 비어 있으면 API 시작을 거부한다. `api-ai` 이미지는 이 세 경로와 AI Python의 공통 계약 모듈을 포함한다. PC의 별도 AI Python에는 저장소 패키지를 설치하지 않아도 된다. 검사 스크립트가 저장소의 `src/contracts/model_readiness.py`를 직접 읽는다. 일반 API 이미지·기본 PC 실행은 이 검사를 설정하지 않으면 `model=unknown`을 유지한다.

사진 등록·분석 작업 라우터는 연결했지만 health의 `worker=unknown`은 별도 작업자 준비 상태를 나타내므로 전체 health는 계속 503일 수 있다. 이 절의 이미지·모델 점검만으로 실제 사진 분석·GIS 표시의 통합 실행이나 AWS 배포 완료를 증명하지 않는다. 현재 구현·실제 실행 여부는 [MASTER §19](docs/MASTER.md#19-영상판정-인터페이스), 실행환경 선택 이유는 DECISIONS §304을 따른다.

### Docker API에 S3 설정 추가

`infra/api/compose.storage.yml`은 기존 API에 S3 설정과 임시 인증 파일만 추가한다. 기본 Compose 명령은 S3 없이 사용할 수 있다. 추가 파일을 선택하면 설정 누락·인증 실패 시 API가 멈추며 자동 재시작을 반복하지 않는다. 서비스 시작부터 STS 계정 확인을 위해 AWS에 접속하므로 아래 실행은 **실제 계정·버킷·제한 역할 확인을 마친 뒤** 수행한다.

먼저 `.secrets/storage.json`을 위 표대로 완성한다. JSON의 `profile_name`은 PC에서 준비한 제한 역할 프로필 이름과 같아야 한다. 다음 PowerShell은 그 프로필의 임시 키만 `.secrets/aws_storage_credentials`에 저장한다. 인공지능사관학교 로그인 프로필 전체나 기존 다른 계정의 프로필을 복사하지 않는다. [AWS CLI의 export-credentials](https://docs.aws.amazon.com/cli/latest/reference/configure/export-credentials.html) 결과는 변수로 받고 화면에 출력하지 않는다.

```powershell
# 저장소 루트에서 실행. 사전에 AWS 로그인·계정·제한 역할 확인 필요.
$storageProfile = (Get-Content -LiteralPath .secrets/storage.json -Raw | ConvertFrom-Json).profile_name
if ($storageProfile -notmatch '^[A-Za-z0-9_.-]+$') { throw "AWS 프로필 이름을 확인하세요." }
try {
    $credentialOutput = aws configure export-credentials --profile $storageProfile --format process 2>$null
    if ($LASTEXITCODE -ne 0) { throw "임시 인증을 가져오지 못했습니다. 로그인과 역할을 확인하세요." }
    $temporaryCredentials = ($credentialOutput -join "`n") | ConvertFrom-Json
    foreach ($field in @('AccessKeyId', 'SecretAccessKey', 'SessionToken', 'Expiration')) {
        if ([string]::IsNullOrWhiteSpace($temporaryCredentials.$field)) { throw "임시 인증 항목이 부족합니다." }
    }
    $credentialExpires = [DateTimeOffset]::Parse($temporaryCredentials.Expiration)
    if ($credentialExpires -le [DateTimeOffset]::UtcNow) { throw "이미 만료된 임시 인증입니다." }
    $credentialLines = @(
        "[$storageProfile]",
        "aws_access_key_id = $($temporaryCredentials.AccessKeyId)",
        "aws_secret_access_key = $($temporaryCredentials.SecretAccessKey)",
        "aws_session_token = $($temporaryCredentials.SessionToken)"
    )
    $credentialPath = Join-Path (Resolve-Path -LiteralPath .secrets).Path 'aws_storage_credentials'
    [IO.File]::WriteAllText($credentialPath, ($credentialLines -join "`n") + "`n", [Text.UTF8Encoding]::new($false))
    Write-Host "임시 인증 파일 준비 완료. 만료: $($credentialExpires.ToUniversalTime().ToString('u'))"
} finally {
    $credentialOutput = $null
    $temporaryCredentials = $null
    $credentialLines = $null
}
```

이 파일은 Git 제외 대상인 `.secrets`에 두며, 키 값은 공유하거나 커밋하지 않는다. 파일로 내보낸 인증은 자동 갱신되지 않는다. 만료되면 호스트에서 다시 인증·내보내기한 뒤 같은 두 Compose 파일로 API를 재생성한다. 파일은 읽기 전용으로 연결하고, 컨테이너에는 호스트의 AWS 설정·로그인 캐시를 제공하지 않는다. EC2의 서버 역할 인증은 아래 절을 따른다.

```powershell
$env:FIRELANE_API_IDEMPOTENCY_WAIT_MS = "1000" # 로컬 시험값
docker compose -f docker-compose.yml -f infra/api/compose.storage.yml --profile api config --quiet
docker compose -f docker-compose.yml -f infra/api/compose.storage.yml --profile api up -d --build api
# 토큰·S3 설정·임시 인증 파일을 갱신한 뒤에는 DB를 건드리지 않고 API만 재생성
docker compose -f docker-compose.yml -f infra/api/compose.storage.yml --profile api up -d --no-deps --force-recreate api
```

상대 경로는 [첫 번째 Compose 파일의 폴더 기준](https://docs.docker.com/compose/how-tos/multiple-compose-files/merge/)이므로 루트 파일을 먼저 지정한다. `config --quiet`는 구성 검사만 하며, 파일의 존재·실제 인증·버킷 권한은 증명하지 않는다. 기본 명령으로 API를 재생성하면 S3 추가 구성이 빠지므로 S3 시험 중에는 두 `-f`를 유지한다. S3 추가 구성을 사용하면 `storage` health는 실제 버킷 접근 결과를 보고한다. 사진 API·마스킹 정책의 미완료 상태는 유지한다.

시험을 끝낼 때는 API를 멈추고 내보낸 파일을 제거한다. DB 자료와 S3 설정 파일은 유지한다.

```powershell
docker compose -f docker-compose.yml -f infra/api/compose.storage.yml --profile api stop api
Remove-Item -LiteralPath .secrets/aws_storage_credentials
```

호스트의 `aws logout`은 로그인 캐시를 지우는 동작이다. 내보낸 파일 삭제나 이미 발급된 임시 키의 즉시 AWS 측 폐기를 대신하지 않는다.

2026-10-19 실제 제한 역할의 임시 인증으로 API 시작과 컨테이너 내부의 43바이트 합성 manifest 저장·크기/해시/내용 조회·삭제를 확인했다. 무인증 health는 401, 시험 토큰을 사용하면 API/DB는 ready이고 storage/worker/model은 unknown인 503이었다. 시험 토큰 설정을 원복하고 API·DB를 원래 중지 상태로 돌렸으며 내보낸 인증 파일은 제거했다. 버킷의 파일은 0개다. 현재 PC의 `.secrets/storage.json`은 이번 시험용으로 사진 69바이트·manifest 43바이트, 연결/읽기 5초/30초·총 2회로 설정했다. 실제 사진이나 운영에 쓸 상한이 아니며 #243 측정 후 별도로 정한다. 사진 HTTP API와 DB 장부를 연결한 파일 시험은 이번 확인에 포함하지 않는다.

2026-10-20 최신 API 이미지를 빌드하고 위 선택형 Compose로 실행한 뒤, 조회 전용 시험 토큰으로 실제 health 요청을 확인했다. API·DB·S3는 `ready`, 미연결 worker/model은 `unknown`이며 전체 HTTP 503이었다. 사진 API·AI 분석 통합을 뜻하지 않는다. 시험 토큰 설정과 클라이언트 토큰 파일·S3 임시 인증 파일을 정리하고 API·DB를 원래 중지 상태로 돌렸으며 기존 DB 볼륨을 보존했다. EC2는 중지 상태를 유지했다.

별도 시험 DB와 실제 S3를 함께 사용하는 공통 저장 검사는 합성 manifest로 **3개 통과**했다. 정상 장부 연결, 같은 요청의 중복 저장 방지, 실제 DB 제약 오류 뒤 S3 자동 삭제·실패 기록·같은 키 재시도를 확인했다. 프로세스 내부 시험 라우터를 사용했으며 정식 사진 API 검증은 아니다. [실행 범위와 기록](infra/s3-test/README.md#공통-db-장부와-실제-s3-통합-시험)을 참고한다.

### 로컬 API에서 S3와 모델 준비 검사를 함께 실행

이 절은 통합 변경이 반영된 저장소 루트에서 실행한다. 앞 절의 기존 DB 계정·마이그레이션·DB 비밀번호·API 토큰, 완성한 `.secrets/storage.json`, 제한 역할에서 내보낸 유효한 `.secrets/aws_storage_credentials`와 실제 모델 세 파일을 먼저 준비한다. 비밀 파일 내용은 출력하지 않는다. 분리 작업폴더에는 원본의 비밀 설정이 자동으로 복사되지 않으므로 코드 통합만으로 실행 준비가 끝난 것은 아니다. S3 설정을 사용하면 시작 시 STS, health 요청 시 실제 버킷 조회가 발생한다.

아래 `-p fire-lane`은 기존 로컬 Compose 프로젝트와 DB 볼륨을 계속 사용하는 이름이다. 다른 PC는 이미 사용 중인 프로젝트 이름을 확인해 맞춘다. 원본 폴더와 분리 작업폴더에서 같은 프로젝트를 동시에 실행하지 않는다. 세 Compose 파일을 모든 명령에 같은 순서로 지정해야 S3와 AI 설정이 함께 유지된다.

```powershell
$env:FIRELANE_AI_MODEL_DIR = Join-Path $env:LOCALAPPDATA 'FireLane\models\segformer-b0-cityscapes'
$env:FIRELANE_API_IDEMPOTENCY_WAIT_MS = "1000" # 기존 로컬 시험값. 운영값은 별도 확정
docker compose -p fire-lane -f docker-compose.yml -f infra/api/compose.storage.yml -f infra/api/compose.ai.yml --profile api config --quiet
if ($LASTEXITCODE -ne 0) { throw "Compose 설정을 확인하세요." }
docker compose -p fire-lane -f docker-compose.yml -f infra/api/compose.storage.yml -f infra/api/compose.ai.yml --profile api build api
if ($LASTEXITCODE -ne 0) { throw "API 이미지 빌드 결과를 확인하세요." }
docker compose -p fire-lane -f docker-compose.yml -f infra/api/compose.storage.yml -f infra/api/compose.ai.yml --profile api up -d --no-build api
```

`config --quiet`는 파일 조합만 검사하며 인증·DB·버킷·모델 실행 성공을 증명하지 않는다. 실행 뒤 유효한 조회 토큰과 데이터셋 헤더로 `/api/v1/health`를 확인한다. 네 구성이 준비되면 `api/db/storage/model: ready`, 아직 연결하지 않은 `worker: unknown`, 전체 HTTP 503이 기대 결과다. 실패 원인은 같은 요청 번호의 감사 로그에서 확인한다. 2026-10-21 통합 이미지의 실제 HTTP·임시 PostgreSQL·모델 연결과 실패 후 복구를 확인했다. 이어 기존 제한 역할과 실제 S3를 연결해 합성 파일 저장·조회, DB 장부와 재전송, 실제 DB 제약 오류 뒤 S3 보상 삭제·재시도를 확인했다. 시험 객체 4개와 임시 서버·인증 파일은 정리했다. 사진 등록 API·승인 정책·분석 작업자 연결이나 EC2 통합 배포를 확인한 것은 아니다. 검사 범위는 [MASTER §19](docs/MASTER.md#19-영상판정-인터페이스)에 기록하며, 사진 등록·분석 작업 저장·GIS 표시까지의 통합은 기능 담당자와 이어서 확인한다.

### EC2 시험용 코드·이미지 버전

2026-10-21 실제 S3 시험에 사용한 API·AI 이미지를 `firelane-api-ai:ec2-trial-20261021-95d94476736d`로 고정했다. PC의 `%TEMP%\firelane-ec2-trial-20261021-95d94476736d`에 코드·설정 110개를 담은 `source.tar.gz`, Docker 내보내기 `image.tar`, 파일 목록·기준 커밋·이미지 정보를 담은 `manifest.json`, 무결성 확인용 `SHA256SUMS`를 보관한다. 이미지 내부와 소스의 해시 비교 171개, 내보낸 이미지의 계층 20개 검증을 통과했다.

이 묶음은 아직 커밋하지 않은 시험 버전이다. 다음 서버 배포부터는 [MASTER §12-8](docs/MASTER.md#12-8-배포)의 서버 배포 기준(DECISIONS §314)에 따라 커밋 SHA로 올린다. 비밀번호·AWS 인증정보·모델·사진/영상·전체 GIS 화면 자료·DB 데이터는 포함하지 않는다. 서버에서는 전송 파일의 해시를 확인하고 이미지를 등록한 뒤 위 태그를 조회해 사용한다. Docker Desktop의 이미지 인덱스 ID와 EC2의 실행 이미지 ID는 다를 수 있으며, 두 지문은 manifest에 구분했다. 현재 Compose 기본 태그 대신 아래 시험 설정의 고정 태그를 선택한다. 모델·서버 설정·DB 초기화 절차와 실제 EC2 시험 결과는 아래를 따른다. 기능 API·worker·전체 GIS 연결과 운영 배포는 미완료다.

### EC2 시험 설정과 DB 초기화 순서

이 절은 위 고정 버전의 **API·DB·S3·모델 준비 상태 시험**이다. 기능 API·worker와 전체 GIS/3D 웹 제공은 포함하지 않는다. 서버 실행 전 기존 서비스·15432/8001 포트·`firelane-ec2-trial_postgres_data` 볼륨을 확인한다. 기존 DB가 있으면 비밀번호를 새로 만들거나 볼륨을 초기화하지 않고 기존 설정을 확인한다. 재실행할 때도 Compose 설치·현재 서버 상태·자동 중지 예약을 확인한다. 앞선 부팅의 중지 예약이 유지된다고 가정하지 않는다.

PC의 `%TEMP%\firelane-ec2-settings-20261021-95d94476736d`에 비밀 없는 설정과 모델 전달 파일을 준비했다. 서버 기준 폴더는 `/opt/firelane/ec2-trial-20261021-95d94476736d`이고 고정 소스는 그 안의 `code/`에 둔다. 기존 코드/이미지 묶음을 덮어쓰지 않고 각 묶음의 SHA256SUMS와 manifest를 먼저 확인한다. 체크섬 목록의 Windows CRLF는 원본을 고치지 않고 Linux에서 `sed 's/\r$//' SHA256SUMS | sha256sum -c -`로 읽는다. 압축 해제 뒤에는 관리 사용자와 컨테이너 UID/GID 10001이 code/model의 디렉터리에 접근하고 파일을 읽을 수 있는지 확인한다. 비밀 파일은 아래의 제한된 권한을 따로 적용한다.

| 준비 파일 | 서버에서 둘 위치·역할 |
| --- | --- |
| `trial.env` | `code/.env`. 프로젝트 이름, 고정 이미지 태그, 모델 절대 경로, 시험 대기값 1000ms. 비밀값 없음 |
| `compose.trial.yml` | `code/infra/api/compose.trial.yml`. 기존 EC2+AI 구성의 이미지 선택만 덮고 자동 다운로드를 막음 |
| `storage.ec2.json` | `code/.secrets/storage.ec2.json`. 기존 계정·서울 버킷, `profile_name:null`의 역할 인증 |
| `model.tar.gz` | 서버 기준 폴더에서 해제해 `model/`에 고정 모델 파일 3개 배치. 총 14,904,212바이트 |

S3 연결 3초·읽기 5초·총 2회·사진/manifest 각각 1024바이트는 앞선 작은 합성 파일 시험값이다. 실제 사진 업로드 상한이나 운영 설정을 확정한 것이 아니다. 모델 내용·소스·이미지는 앞선 검증본과 같으며 이번에 새로 빌드하지 않는다.

실제 첫 기동 때 서버에서 DB 비밀번호 4개를 새로 만들고, 조회용 `simulation` viewer 토큰에 명시적인 UTC 만료시각을 지정한다. DB 파일 형식은 MASTER §18-9, 토큰 형식은 위 공통 API 안내를 따른다. Windows에서 만들더라도 비밀번호·쉘에서 읽는 `.env`는 UTF-8 BOM 없이 LF로 저장한다. Linux의 비밀 폴더는 `root:10001`·750, 파일은 `root:10001`·640처럼 컨테이너 UID/GID 10001이 읽을 수 있게 제한한다. API에는 기존대로 API 계정 비밀번호·토큰·S3 설정만 연결하며, 관리자/마이그레이션/조회 계정 파일이나 PC AWS 자격증명을 전달하지 않는다. 토큰 원문은 API 설정에 넣지 않고 지문만 저장한다.

아래는 **EC2의 Bash**에서 파일 배치·비밀 설정·이미지 등록을 마친 뒤 `code/`에서 실행할 순서다. 첫 `version`이 실패하면 중단하고 Compose 설치부터 준비한다. `--no-build`는 고정한 이미지를 다시 만들지 않게 한다.

```bash
set -eu
sudo docker compose version
set -a
. ./.env
set +a
sudo docker image inspect "$FIRELANE_API_AI_IMAGE" --format '{{.Id}}'
dc=(sudo docker compose --env-file .env
    -f docker-compose.yml -f infra/api/compose.ec2.yml
    -f infra/api/compose.ai.yml -f infra/api/compose.trial.yml --profile api)
"${dc[@]}" config --quiet
"${dc[@]}" up -d --no-build --wait db

# 기존 DB 도구는 127.0.0.1:15432에 접속하므로 Linux 관리 컨테이너만 host network를 쓴다.
admin_mounts=(
    --mount "type=bind,src=$PWD/tools,dst=/work/tools,readonly"
    --mount "type=bind,src=$PWD/migrations,dst=/work/migrations,readonly"
    --mount "type=bind,src=$PWD/alembic.ini,dst=/work/alembic.ini,readonly")
for name in postgres_admin_password.txt postgres_migration_password.txt postgres_api_password.txt postgres_readonly_password.txt; do
    admin_mounts+=(--mount "type=bind,src=$PWD/.secrets/$name,dst=/work/.secrets/$name,readonly")
done
sudo docker run --rm --pull=never --network host --read-only --user 10001:10001 \
    --cap-drop ALL --security-opt no-new-privileges \
    --tmpfs /tmp:rw,nosuid,nodev,size=64m --workdir /work \
    "${admin_mounts[@]}" "$FIRELANE_API_AI_IMAGE" sh -eu -c '
        python -B tools/db_bootstrap.py
        python -B -m alembic -c alembic.ini upgrade head
        python -B tools/db_check_privileges.py
    '
"${dc[@]}" up -d --no-build api
"${dc[@]}" ps
```

세 DB 명령이 모두 통과한 뒤에만 API를 시작한다. API는 EC2 역할로 STS에 접속하며 유효한 토큰의 health 요청은 실제 S3·DB·모델을 확인한다. 정상 준비의 기대값은 `api/db/storage/model=ready`, 미연결 `worker=unknown`, 전체 HTTP 503이다. API·DB의 loopback 포트는 유지하며 외부 확인은 기존 SSH 연결의 터널을 사용한다. 전체 웹 자료가 없는 현재 묶음으로 `web`까지 기동했다고 보고하지 않는다.

2026-10-21 실제 Compose 해석의 신규 검사 3개와 관련 기존 검사 총 19개를 통과했다. 외부 연결·호스트 포트 공개 없는 신규 임시 PostgreSQL에서 고정 이미지의 위 DB 도구·마이그레이션을 실행해 권한 검사 128개와 bootstrap 재실행을 통과했다. 이 로컬 예행은 같은 네트워크 공간의 loopback을 공유하고 SCRAM 인증을 명시해 검사했으며 시험 컨테이너·비밀번호를 정리했다. 그 단계에서는 AWS 전송·EC2 기동·서버 비밀 발급·서버 DB 초기화를 하지 않았다.

이어 같은 날 기존 EC2에서 Compose 5.2.0·고정 이미지·코드 110개·모델 3개의 지문을 확인하고 위 DB 초기화와 권한 검사 128개를 통과했다. API·DB의 loopback 실행과 EC2 역할 인증, 실제 health의 무인증 401·다른 데이터셋 403·정상 simulation 503을 확인했다. 정상 상태는 api/db/storage/model=ready·worker=unknown이다. 30초 안의 정상 조회 두 번에 모델 검사 로그는 한 번만 남았고 응답의 요청 번호와 감사 로그가 일치했다. 첫 조회 3.594초·재조회 0.047초는 준비 상태 검사 시간이며 사진 분석 성능이 아니다. 이번 S3 검사는 HeadBucket 접근까지이며 파일 저장·삭제 검증으로 보고하지 않는다.

API 재시작과 DB 컨테이너 재생성 뒤 합성 행·생성시각 보존, DB 중단 시 실패 로그와 재시작 뒤 복구를 확인했다. 시험 행은 정확히 제거하고 토큰 회수 뒤 401·평문 제거를 확인했다. API·DB와 SSH 터널을 종료한 뒤 EC2 stopped와 암호화된 기존 30 GiB EBS 보존을 확인했다. 다음 실행은 기존 DB 비밀번호·볼륨·배포 파일을 유지하고 새 만료 토큰을 준비해 Compose로 API·DB를 시작한다. 폐기한 토큰은 재사용하지 않는다. 상세 근거는 MASTER §19에 있다. 같은 날 오후 기존 EC2의 DB 백업·격리 복원 대조와 서버 재부팅 뒤 DB 자동 기동·내용 보존을 확인하고 서버를 다시 중지했다([MASTER §18-9](docs/MASTER.md#18-9-db-확장)). 기능 API·worker·전체 GIS·외부 공개 연결은 미검증이다.

### EC2 API의 S3 역할 연결

`infra/ec2-ai-test`의 Terraform은 인프라 담당(김재웅)만 실행한다. 원격 state 저장소가 없어 현재 서버의 state는 담당자 PC에만 있다. 다른 PC에서 `terraform apply`하면 기존 서버를 관리하지 못하고 같은 이름의 서버·역할·보안그룹이 한 벌 더 생겨 비용이 든다. 위 시험 이미지·설정 묶음도 담당자 PC의 OS 임시 폴더에만 있다. 기능 담당자는 PC의 로컬 Compose로 연결을 확인하고 EC2가 필요하면 담당자에게 요청한다.

`aws_instance`에는 `prevent_destroy`를 두었다. 서버를 교체하면 DB 볼륨과 서버 백업이 있는 루트 디스크(`delete_on_termination=true`)도 지워지므로 교체·삭제 계획은 적용 전 plan 단계에서 오류로 멈춘다. 서버를 실제로 폐기할 때만 이 보호를 지우는 변경을 따로 검토한다. `bootstrap.sh`는 docker·awscli만 설치하므로 새 서버에는 Compose 플러그인을 따로 준비해야 한다.

이 절은 Linux EC2용이다. `infra/ec2-ai-test`의 `storage_bucket_name`에 승인한 기존 버킷 이름을 지정하면 서버 역할에 버킷 상태 확인과 실제·가상 `photo`/`manifest` 네 경로의 저장·조회·삭제 권한을 추가한다. 기본값 `null`은 S3 권한 없이 기존 설정을 유지한다. 이번 계정의 버킷 선택은 Git 제외 `storage.auto.tfvars.json`에 기록했으며 기존 SSH 설정은 보존했다.

EC2 컨테이너는 [서버 역할의 임시 인증정보](https://docs.aws.amazon.com/boto3/latest/guide/credentials.html#iam-roles)를 사용한다. `infra/api/storage.ec2.example.json`을 `.secrets/storage.ec2.json`으로 복사하고 계정·버킷·제한값을 채운다. `profile_name`은 명시적으로 `null`이며, 다른 필수값 누락·미정 제한값은 기존처럼 시작 오류다. PC의 AWS 키 파일을 복사하지 않는다. DB 계정·마이그레이션·API 토큰과 운영값 준비는 기존 실행 절차를 따른다.

아래 명령은 구성 검사만 하며 서비스를 시작하지 않는다. S3 역할 연결에는 루트 Compose와 EC2용 파일을 사용하고 PC용 `compose.storage.yml`을 함께 지정하지 않는다. EC2에서 AI도 연결할 때는 서버의 실제 모델 경로를 준비한 뒤 `compose.ai.yml`을 추가하며, 위 고정 시험 버전은 그 뒤에 `compose.trial.yml`을 지정한다. EC2용 구성과 PC용 S3 구성을 혼합하면 인증 파일·IMDS 설정이 충돌하므로 함께 사용하지 않는다. API·DB·S3·모델 준비 상태의 EC2 시험과 기능 API·worker·전체 GIS 연결 검증을 구분한다.

```bash
docker compose -f docker-compose.yml -f infra/api/compose.ec2.yml --profile api config --quiet
```

EC2용 파일은 AWS 인증·설정 파일 경로를 `/dev/null`로 두고 IMDSv2로 역할을 읽는다. 버킷을 연결할 때 Terraform이 metadata 응답의 hop limit을 2로 설정한다([AWS 컨테이너 안내](https://docs.aws.amazon.com/AWSEC2/latest/UserGuide/instancedata-data-retrieval.html#instancedata-data-retrieval-considerations)). 이 권한은 EC2 단위이며 API 컨테이너만의 인증 격리를 뜻하지 않는다. 같은 서버의 호스트·다른 컨테이너도 역할에 접근할 수 있어 버킷과 파일 경로를 제한한다.

현재 AWS provider 6.69.1은 중지 중 회수된 공인 IP를 `associate_public_ip_address=false`로 읽어 기존 `true` 설정과의 차이로 EC2 교체를 계획할 수 있다. 이 계획은 위 `prevent_destroy` 때문에 plan 단계에서 오류로 멈춘다. 교체하지 않고 기존 서버를 시작해 공인 IP 연결을 확인한 뒤 **새 계획**을 만든다. `bootstrap.sh`는 서버의 `user_data` 바이트 그대로라 줄바꿈 하나만 바꿔도 서버 교체가 계획되므로 `tools/encoding_check.py`가 SHA-256으로 고정한다(DECISIONS §313). 변경 범위와 기존 인스턴스·디스크 보존을 확인하며 자세한 원인·실제 적용은 MASTER §12-8과 DECISIONS §303을 따른다.

2026-10-20 기존 EC2의 API 이미지 안에서 개인 인증 파일 없이 `iam-role` 인증과 버킷 접근을 확인했다. 합성 PNG·JSON 4개의 저장·조회·삭제와 금지 경로 거부를 검증했고 실제 사진 승인 관문은 그대로 차단됐다. 시험값은 연결 3초·읽기 5초·총 2회, 파일 종류별 1,024바이트이며 운영 기본값이 아니다. 시험 객체·컨테이너·서버 작업 폴더를 정리한 뒤 EC2를 중지했다. 정식 사진 HTTP API·DB·웹의 EC2 통합 배포 시험은 아니다.

### 웹 주소에서 공통 API 연결 확인

위의 토큰·DB·대기 상한을 준비한 뒤 API와 웹을 함께 실행한다. 아래는 기본 API·DB 확인 명령이다. S3 시험 중이면 이 절의 Compose 명령에도 `-f docker-compose.yml -f infra/api/compose.storage.yml`을 함께 지정한다.

```powershell
docker compose --profile api up -d --build api web
```

기존 GIS는 `http://127.0.0.1:8080/`, 로컬 점검 화면은 `http://127.0.0.1:8080/api-check.html`이다. 웹 서버가 같은 주소의 `/api/v1` 요청을 내부 `api:8001`로 전달하므로 브라우저에서 별도 API 주소나 CORS 허용 설정이 필요하지 않다. 웹도 이 PC의 loopback에만 연다. `docker compose up -d web`으로 웹만 실행할 수 있으며 API가 꺼져 있으면 정적 GIS는 계속 제공하고 API 요청은 502로 실패한다.

같은 웹 주소에서 3D 화면도 볼 수 있다. 예를 들어 `http://127.0.0.1:8080/scene3d/gis/`, `http://127.0.0.1:8080/scene3d/integrated/`다. `tools/serve.py --scene3d`와 같은 범위인 `scene3d/` 폴더와 앱이 읽는 계약 초안 2개만 읽기 전용으로 연결하며 링크 추적·폴더 목록은 막는다. 통합 화면은 위 3D 안내의 확장 파일 두 개가 있어야 열린다. 촬영 파일 저장·폴더 열기는 이 웹에서 제공하지 않고 안내 JSON(404)을 돌려준다. 저장이 필요하면 같은 PC에서 `tools/serve.py --scene3d`를 사용한다. 로컬 시연에서는 선택 구성 `infra/web/compose.local-scene3d-capture.yml`을 더하면 이 웹이 촬영 저장·폴더 열기를 같은 PC의 `tools/serve.py --scene3d 8011`로 넘긴다. 그러면 3D 화면이 같은 주소에서 촬영 저장과 `/api/v1`을 함께 부른다(DECISIONS §320). serve.py가 꺼져 있으면 촬영 요청만 502 안내다. Docker Desktop 전용이라 서버 구성에는 넣지 않는다. 비공개 팀 검토 자료가 포함되므로 loopback 밖으로 공개하지 않는다(PLAN #105). 3D 자료와 촬영 전달은 주소창이 `127.0.0.1:8080`이나 `localhost:8080`일 때만 응답하고, 다른 이름(Host)으로 들어온 요청은 403이다(DNS 리바인딩 방지).

점검 화면에 준비한 조회 토큰과 데이터셋을 선택하고 **연결 확인**을 누른다. 토큰은 이 요청의 Authorization 헤더에만 사용하고 입력칸을 비우며 브라우저 저장소에는 넣지 않는다. 토큰을 비우면 401, 접근 범위 밖 데이터셋은 403, 현재 유효한 조회는 `api=ready`·`db=ready`와 전체 503을 보여 준다. 준비 상태 조회만 연결한 것으로, 사진→분석→경로 전체 성공을 뜻하지 않는다. 시험 종료 후 토큰 설정을 회수하고 `docker compose --profile api up -d --no-deps --force-recreate api`로 API에 반영한다.

`infra/web/default.conf`는 인증·데이터셋 헤더와 API의 JSON·HTTP 상태·요청 번호를 전달한다. API 재생성 뒤 주소가 바뀌어도 Docker DNS를 다시 조회한다([nginx proxy_pass](https://nginx.org/en/docs/http/ngx_http_proxy_module.html#proxy_pass), [Compose 네트워크](https://docs.docker.com/compose/how-tos/networking/)). 로컬에서 API 중단 후 DNS 조회가 오래 기다리는 현상을 확인하여 DNS 조회·TCP 연결 실패의 상한을 각각 5초로 두었다. 이는 로컬 연결 실패 확인용이며 운영 시간값은 #243/#256에서 재검토한다. 웹 요청 로그에는 상태·API 요청 번호만 남기고 URL·쿼리·토큰을 기록하지 않는다. 원문 URI를 포함하는 nginx 오류 로그는 끄고 연결 실패도 상태 로그에 남긴다.

사진 등록(multipart)을 위해 `/api/v1`의 본문 상한을 로컬 시험값 22MB로 두고, 본문을 nginx 임시 파일에 남기지 않고 바로 API로 넘긴다(DECISIONS §319). 로컬 저장 설정(§318)의 상한을 바꾸면 함께 바꾼다. 운영값은 #243에서 정한다. 화면은 `web/js/api-client.js`로 같은 주소의 API를 부른다. 토큰은 화면에서 입력받아 이 탭의 sessionStorage에만 두고, 인증·데이터셋·재전송 키 헤더를 자동으로 붙이며 실패는 공통 오류 형식 그대로 보여 준다. 예: `const {items} = await apiFetch("/roads/status", {query: {vehicle_profile_id: "vehicle-midsize-pumper-team-v1"}});`. 기존 `/api/local-segmentation`·`/api/road-widths`는 `tools/serve.py` 전용이며 이 프록시가 대신하지 않는다. 사진 등록·조회와 분석 작업 API는 dev에 반영됐다(DECISIONS §346·§347). 실제 실행에는 simulation 권한 토큰·DB·저장소·AI 모델 설정이 필요하다.

2026-10-16 실제 브라우저에서 401·403·503과 `api`·`db`의 ready를 확인하고 기존 GIS 지도를 렌더링했다. 실제 nginx에서는 API 중단 시 정적 웹 유지·502, API 없이 웹 재생성, API 재생성 후 웹 재시작 없는 재접속, 오류 JSON·헤더 보존과 로그 비밀값 비노출을 확인했다. `tests/test_api_web.py`의 합성 응답 검사는 점검 화면의 토큰 미보관·부분 준비·오류 표시를 확인하며 실제 nginx/DB 검사를 대신하지 않는다.

### 변경한 기능과 전체 검사

수정한 기능은 관련 테스트부터 확인한다. 아래 통합 검사에서 `--fast`는 원천 데이터 파이프라인 전량 실행을 생략한다. 전량 검사는 실제 입력과 산출물 덮어쓰기 범위를 확인한 뒤 실행한다.
Windows에서 아래 `bash` 명령은 **Git Bash**에서 실행한다. PowerShell의 `bash`가 WSL을 가리키면 Git Bash를 열어 실행한다.

```bash
bash tools/verify.sh --fast   # 파이프라인 전량 생략
bash tools/verify.sh          # 실제 입력 확인 후 전부 검사
```

푸시 전에는 이것 하나면 된다.

```bash
uv run python tools/ship.py              # 검사만
uv run python tools/ship.py --fix --push # 정리 + 검사 + push
```

```
verify.sh   코드가 도는가 — pytest · ruff · 파이프라인 · JS · 문서 숫자
ship.py     내보내도 되는가 — 위 + 문서 4축 + 위생 + git 상태
```

`ship.py` 가 `verify.sh` 를 부른다. 셋(`docnum_check` · `tidy` · `golden`)은
양쪽에서 도는데, `ship.py` 쪽은 문서 4축·git 상태와 묶어 판정하므로 남긴다.
CI 가 지금 브랜치를 감시하는지도 확인하므로 검사 없이 머지되는 일이 없다.

머지하고 나면 로컬에 찌꺼기가 남는다. 그것도 한 명령이다.

```bash
uv run python tools/tidy.py          # 무엇이 지워질지만
uv run python tools/tidy.py --yes    # 실제로
```

죽은 upstream · 머지된 브랜치 · 백업 폴더 · 캐시를 본다.
**데이터 계층은 건드리지 않는다** — `data/raw` · `norm` · `field` · `web/data`
는 `NEVER` 로 막혀 있고 규칙에 실수로 넣어도 안 지워진다.

**마지막 하나는 사람이 봐야 한다.** WebGL 렌더링은 스크립트가 못 본다.
지도가 실제로 그려지는지, 판정 색·표지판·사진창·검색이 눈으로 멀쩡한지는
`tools/serve.py` 로 직접 확인한다.

`index.html` 을 더블클릭하면 안 된다. `file://` 에서는 `fetch()` 가 CORS 로 막힌다.

### 3D 편집 앱 골격 (합성 시험)

이 절은 기본 `scene3d/index.html` 편집기를 설명한다. 별도 로컬 검토 화면과의 구분은 [MASTER §21](docs/MASTER.md#21-3d-로컬-검토-화면)을 따른다. 아래 실제 자료 반입·계약 미합의 설명은 기본 편집기 연결 범위이며, Git 제외 로컬 생성물을 사용하는 별도 검토 화면과 구별한다.

기본 `scene3d/index.html`은 3D 조작 쪽 구현이다. 합성 ScenePackage를 읽어 최소 장면을 그리고 편집 준비 여부와 입력 누락 사유를 보여 준다. 차량 추가는 공통 배치 검사(편집 구역 안, 건물·차량과 겹침·닿음 없음)를 통과할 때만 확정하며, 추가 중에는 놓일 자리를 반투명 차량으로 미리 보여 준다. 놓인 차량은 눌러서 선택하고, 보라색으로 강조된 선택 차량을 끌어 옮긴다. 끄는 동안 옮길 자리와 판정(빨강이면 놓을 수 없음)을 보여 주고, 뗄 때 같은 배치 검사를 통과해야 옮긴다. 거부·취소(Esc) 때는 원래 자리 그대로이며, 끄는 중 Esc는 이동만 취소하고 선택은 그대로 둔다. 수치 계산으로 경계 접촉 여부를 확정할 수 없는 배치는 별도 사유(CONTACT_UNCERTAIN)로 차단한다. 명확한 간격·겹침 및 정확히 표현되는 구역 경계 포함은 구분한다. 실제 거리 허용오차 합의와 실제 장면·터치·TC-09 검증은 아직 남아 있다(DECISIONS §185). 선택한 차는 "삭제" 버튼으로 바로 지우며, 확인 대화·키보드 삭제 단축키는 두지 않았다. 사용자 요청으로 후속 단위인 "되돌리기"(Undo)와 회전도 연결했다. 선택한 차는 둘레의 고리를 끌거나 [↺ 90°]·[↻ 90°]·Q·E(90°씩)·방향 각도 입력으로 돌린다. 되돌리기는 같은 페이지에서 성공한 추가·이동·회전·삭제를 최근 순서로 한 건씩 되돌린다. Redo·저장은 아직 없다. 합성 장면의 "편집 준비됨"과 확정 배치는 합성 시험 결과이며 실제 장면 연결·실제 배치 검증·통행 판정·TC-09 통과가 아니다. 장면 계약은 `src/contracts/scene_package_draft.json`, 배치 정책은 `src/contracts/placement_policy_draft.json`의 합의 전 초안이다(DECISIONS §173·DECISIONS §175·DECISIONS §176·DECISIONS §182·DECISIONS §183·DECISIONS §184).

```powershell
uv run python tools/serve.py --scene3d   # http://127.0.0.1:8000/scene3d/?mode=fixture
```

이 모드는 이 PC(127.0.0.1)에서만 열리고 `scene3d/`와 앱이 읽는 계약 초안 두 파일(장면 계약·배치 정책)만 내준다. 계약 폴더에 다른 파일이 생겨도 열지 않는다. Host 헤더가 `127.0.0.1`·`localhost`와 서버 포트가 아니면 421로 거부하고(DNS 리바인딩 방지), 디렉터리 목록은 보여 주지 않는다. 응답에는 `X-Content-Type-Options: nosniff` 등 기본 보안 헤더를 붙인다. Three.js 0.186.0은 jsDelivr CDN에서 고정 버전으로 불러오므로 인터넷 연결이 필요하다. 연결이 없으면 준비 상태 표시는 남지만 3D 화면과 모델 파일 로드는 실패한다. CDN을 쓰는 동안에는 CSP(콘텐츠 보안 정책)를 두지 않았다. 빌드 도구·npm·벤더링 중 어느 방식으로 바꿀지는 백진욱과 합의할 사항이다.

유지보수용 사건 로그는 브라우저 개발자 도구의 콘솔에 `event=edit_ready mode=fixture state=READY ...`처럼 한 줄에 한 사건으로 남는다. 형식과 허용 키는 `scene3d/core/events.js`의 `FIELDS` 한 곳에서 정하며, 목록 밖 키와 문자열·숫자·참거짓이 아닌 값은 버린다. 화면의 이유 문구와 달리 사건 코드와 진단 값만 담는다. 장면 파일에서 온 값은 검증된 형식일 때만 남긴다. 장면 ID는 영문·숫자·`_`·`-`·`.` 형식일 때, 장면 종류는 계약 열거값일 때만 남기며, 지원하지 않는 버전의 원값은 남기지 않는다. 장면 JSON·좌표·URL·화면 문구·오류 메시지 본문은 넣지 않는다.

`?mode=fixture`는 합성 시험 장면만, `?mode=real&scene=<scene3d 기준 경로>`는 실제 장면만 받는다. 모드와 장면 종류가 다르면 편집을 막는다. 경로는 영문·숫자·`_`·`-`·`.` 구간만 받는다. 실제 장면·모델의 보관 위치는 백진욱과 합의 전이며, 출처·이용조건을 확인하기 전에는 실제 자료를 `scene3d/`에 두거나 커밋하지 않는다. 화면의 "장면 고르기"에서 편집 구역 겹침·건물 닿음(추가 거부 확인)·입력 누락·편집 구역 출처 없음·지원하지 않는 버전·모델 파일 없음·장면 파일 없음 사례를 열 수 있다. CCTV 높이·방향·기울기·화각이 없으면 고정 시점만 미준비로 표시하고 편집 준비와 따로 판정한다.

차량을 추가하려면 "추가"를 누른 뒤 지면을 한 번 눌렀다 뗀다. 누른 채 움직이면 원위치로 돌아와 떼더라도 요청으로 받지 않고 추가 모드를 유지한다. 건물·이미 놓인 차량·CCTV 표식을 누르면 그 뒤의 지면을 쓰지 않고 거부한다. 추가 중에는 시점 회전이 잠시 멈추고, Esc나 "추가"를 다시 누르면 취소한다. 차량은 누른 점을 중심으로 편집 구역의 기본 방향(`vehicle_heading`)에 놓인다. 거부되면 이유와 검사별 결과(통과·실패·미실행·검사 안 함)를 보이고 이전 확정 배치를 그대로 둔다. 합성 시험 모드는 배치 정책의 `test_condition`(여유 0m, 닿으면 겹침, 한 편집 구역 안, 도로면 미검사)을 쓴다. 실제 자료 모드는 정책이 합의되지 않아(`agreed`가 null) 추가를 확정하지 않는다. 확정 배치는 메모리에만 있고 새로고침하면 사라진다.

평소 도구는 "선택"이다. 놓인 차량을 한 번 눌렀다 떼면 그 차만 보라색으로 강조되고 "선택한 차량" 칸에 보인다. 다른 차를 누르면 선택이 옮겨 가고, 빈 땅·건물·CCTV 표식·하늘을 누르거나 Esc를 누르면 선택이 풀린다. Esc는 진행 중인 누름도 버리므로, 차를 누른 채 Esc로 선택을 풀고 떼도 다시 선택되지 않는다. 선택하지 않은 차나 빈 곳을 누른 채 끌면 시점만 돈다. 선택은 확정 배치를 바꾸지 않으며 배치 정책이 없어도 된다. 추가를 해도 선택은 그대로이고 새로 놓은 차는 자동으로 선택하지 않는다. 추가 중 Esc나 "선택"을 누르면 추가가 취소된다. 화면 강조와 편집 상태가 어긋나면 선택만 풀고 편집은 계속하며, 강조를 풀지도 못하면 편집을 막는다.

선택한 차는 자리를 그대로 두고 방향만 돌릴 수 있다. 회전할 수 있을 때 선택한 차 둘레에 보라색 고리와 앞 방향 화살표가 보인다. 고리를 누른 채 끌면 1° 단위(Shift를 누르면 15° 단위)로 돌고, 끄는 동안 새 방향을 반투명 차량과 판정(빨강이면 놓을 수 없음)으로 보여 준다. "↺ 90°"·"↻ 90°" 버튼과 Q·E 키는 한 번에 90°씩 돌린다. "방향" 칸은 북 0°·시계 방향의 0 이상 360 미만 각도(소수 가능)를 받고, 범위 밖이거나 숫자가 아닌 입력은 고치지 않고 거부한다. 어느 방법이든 같은 중심에서 새 방향으로 공통 배치 검사를 통과해야 확정하며, 거부·취소(Esc) 때는 원래 방향 그대로다. 고리를 끄는 중 Esc는 회전만 취소하고 선택은 그대로 두며, 한 번 더 누르면 선택이 풀린다. 사용자가 돌린 차는 다른 기본 방향의 구역으로 옮겨도 그 방향을 유지하고, 돌린 적 없는 차는 옮긴 구역의 기본 방향을 따른다. 선택이 없거나 추가·이동 중이거나 쓸 수 있는 배치 정책이 없으면(실제 자료 모드는 합의 전이라 여기에 해당한다) 돌리지 않는다. 고리를 끄는 동안에는 회전 버튼·Q·E·방향 칸을 끄고 이유를 보인다. 지금과 같은 방향을 넣으면 아무것도 바꾸지 않는다. 방향 칸에서 Esc를 누르면 입력만 벗어나고 선택은 그대로다. 합성 시험 상자는 앞뒤가 같아 보여 앞 방향은 고리 화살표로만 알 수 있다.

회전은 기본 `scene3d/index.html` 편집기와 `scene3d/integrated/`·독립 차량 시험 화면에 연결됐다. 통합·독립 차량 화면은 선택 후 `회전 ↻ 90°`·`↺ 90°`·Q/E 또는 방향 입력·적용을 사용한다. 세 화면 모두 선택 차량 둘레의 보라색 고리를 끌면 1° 단위, Shift를 누르면 15° 단위로 회전한다. 놓으면 확정하고 Esc·포인터 상실·창 포커스 변경은 이전 방향으로 돌아간다. 통합·독립 화면은 기존 시험 배치 검사와 차량 표시·Undo를 재사용한다(DECISIONS §233-1).

선택한 차량을 지우려면 "삭제"를 누른다. 선택이 없거나 추가·이동·고리 회전 중이면 버튼을 끄고 이유를 보인다. 삭제는 새 배치를 만들지 않으므로 배치 정책이 없어도 된다. 화면에서 해당 차량만 지우고 남은 차량 ID 목록·순서와 강조 해제를 확인한 뒤 메모리의 확정 기록을 지운다. 삭제한 ID는 새 차량에 다시 발급하지 않는다. 화면·선택이 그대로인 실패는 삭제를 거부하고 계속하며, 일부만 바뀌거나 결과를 읽지 못하면 확정 기록을 보존하고 편집을 막는다.

"되돌리기"는 같은 장면·페이지 세션에서 성공한 추가·이동·회전·삭제를 최대 100건까지 보관하고 마지막 한 건부터 취소한다. 선택·미리보기·취소·거부·같은 자리 이동·같은 방향 회전은 이력에 넣지 않는다. 회전을 되돌리면 이전 방향과 방향 근거(구역 기본·직접 돌림)도 함께 돌아간다. 성공하면 선택을 풀고 원래 차량 ID·확정 기록·순서를 복원하되, 새 ID 발급 순서는 되돌리지 않는다. 기존에 확정한 기록의 복원이므로 새 배치 정책 판정은 하지 않으며 통행 가능 검증도 아니다. 추가·이동·고리 회전 중이거나 이력이 없으면 막는다. 화면 ID·순서·위치·방향·강조를 전후로 확인한 뒤에만 확정 기록을 바꾸고 이력 한 건을 지운다. 시작 전 차량 목록·자세는 맞고 선택 강조만 다르면 선택을 풀고 전체 상태를 다시 확인한 뒤 같은 되돌리기를 계속한다(DECISIONS §187). 화면이 그대로인 실패는 같은 작업을 다시 시도할 수 있고, 일부 변경·확인 실패는 확정 기록과 이력을 보존한 채 편집을 막는다. 키보드 단축키·Redo·파일 저장은 없으며 새로고침하면 배치와 이력이 모두 사라진다.

```bash
node --test tests/scene3d_scene_package.test.mjs tests/scene3d_placement.test.mjs tests/scene3d_view_fault.test.mjs tests/scene3d_numeric.test.mjs   # 입력·편집·화면 오류·수치
node tools/js_graph_check.mjs scene3d              # 문법·미해결 import·순환
uv run pytest -q tests/test_serve.py               # 개발 서버 제공 범위
```

CI contract-shared와 `tools/verify.sh`는 앞의 두 검사를 돌리고, 셋째는 전체 pytest에 들어 있다. WebGL 화면은 스크립트가 보지 않으므로 브라우저에서 직접 확인한다.

시점 조작·화면 크기 변경의 그리기 오류도 편집 오류와 같은 복구 경로를 따른다. 진행 중 편집을 취소하고 재그리기에 성공하면 계속할 수 있지만 재그리기도 실패하면 기록을 보존하고 편집을 막는다. 오류 복구 때는 현재 확정 기록으로 차량 목록을 다시 표시한다. 개발 서버의 잘못된 URL은 400으로 거부하고 처리기 밖 예외도 원문 대신 고정 사건만 기록한다. 계약 버전의 로그 값도 허용 형식만 남긴다(DECISIONS §186).

### 3D 로컬 시연 준비

도로·건물 검토, GCTV 가상 시점, 차량 모델과 독립 조작 시험 화면의 실행 안내다. 위의 합성 편집기와 별도 진입점이며 정식 ScenePackage 연결·현장 검증 완료를 뜻하지 않는다. 현재 구현·출처·임시값은 [MASTER §21](docs/MASTER.md#21-3d-로컬-검토-화면), 남은 연결 작업은 [PLAN의 3D 인계 항목](docs/PLAN.md#1-27-3d-로컬-검토와-공동-편집기-연결)을 따른다.

다른 PC에서는 먼저 위의 Python 개발 환경 준비를 완료한다. Python 3.12와 잠금 파일의 의존성, WebGL 지원 브라우저가 필요하다. JavaScript 검사는 Node.js로 실행하며 이번 확인 환경은 Python 3.12.10·Node.js 24.19.0이다. 이는 프로젝트의 Python 최소 기준 변경이 아니다. Three.js 0.186.0은 기존 앱처럼 CDN에서 읽으므로 인터넷 연결이 필요하다.

Git으로 소스·기존 GIS 파생 입력과 시연 자료를 함께 받는다. 사용자 요청으로 건물대장 사본 `scene3d/data/building_ledger.csv`와 아래 생성 파일 4개만 비공개 팀 검토용으로 추적한다. 공개 웹 배포·외부 재배포 허가를 뜻하지 않으며 그 조건은 PLAN #105에 미확인으로 유지한다.

2026-10-07 사용자 요청으로 **통합 화면은 보유 GIS 전체 범위**를 사용하게 됐다. 당시 기준 `scene3d/gis/generated/site.json`·`scene3d/cctv/generated/cameras.json`은 보존하고 전체 범위의 `expansion.json`·`camera-expansion.json`을 생성·검증해 도로 1,281개·원본 GIS 건물 5,738동·GCTV 등록 지점 104곳을 연결했다. 개별 GIS·GCTV·독립 차량 시험은 이전 GCTV 1~4의 백서로 구역인 도로 24개·원본 건물 78동·4곳·13방향을 유지한다. 사진 참고 외형 보완·도로 표현·검색·N방향 미리보기·차량 조작·초기 차량 0대와 왼쪽 이동·오른쪽 회전의 최근 개선은 유지한다. 전체란 이 저장소에 있는 GIS 입력의 전체이며 도시 전체나 실제 차도·현장 정밀 재현 완료를 뜻하지 않는다(DECISIONS §252).

2026-10-13에는 10월 12일 갱신된 `data/processed/segments.geojson`을 반영해 기준 장면·카메라와 확장 범위를 함께 갱신했다. 당시 통합 화면의 입력은 도로 **1,282개·폭 결측 22개**, 원본 GIS 건물 5,738동·GCTV 등록 지점 104곳이다. 도로별 `width_min_m`·출처·원본 속성을 그대로 읽고, 결측 폭에는 도로면을 만들지 않는다. 기존 사진 외형과 표시 보정의 좌표 기준은 유지한다(DECISIONS §278).

2026-10-20에는 최신 GIS의 **도로 1,290개·폭 결측 22개**를 반영했다. 동명파크맨션 북서 연결도로 `DM-192946-284089-X335`(GIS 길이 49.0m·최소폭 7.2m)를 포함하며 건물 5,738동·GCTV 104곳의 등록 위치·번호는 유지한다. 원본 GIS와 건물대장·차량 자료는 수정하지 않았다. 실제 도로 경계·통행 검증을 뜻하지 않는다(DECISIONS §295).

2026-10-22에는 최신 dev의 현장 실측 출처 `field`를 3D 생성기와 화면 검증기에 연결하고 기준 장면·카메라·확장 범위를 다시 생성했다. `DM-193292-283547-YR44`의 최소폭 3.56→4.47m·확인 상태를 그대로 반영한다. 도로 1,290개·건물·CCTV 위치와 폭 미확정 22곳, 표시만 보완한 연결부 16곳은 유지한다. 최신 GIS와 이전 장면의 지문 불일치로 서버 시작이 막히던 문제를 수정한 것이며 분석 API 연결 완료를 뜻하지 않는다(DECISIONS §334).

새 PC에서는 갱신된 소스·기준 생성 파일을 받은 뒤 저장소 루트에서 아래 명령을 실행한다. 서버는 시작 전에 `tools/prepare_scene3d.py`로 Git 제외 확장 파일 두 개를 검사하고 누락·구버전이면 기존 생성기로 함께 갱신한다. 유효한 파일은 재사용하며, 추적되는 기준 장면·카메라·scope와 GIS 입력이 맞지 않으면 오류를 표시하고 시작하지 않는다. 기준 파일을 임의로 덮어쓰지 않는다. 서버 터미널은 켜 두며 종료는 `Ctrl+C`다.

```powershell
uv sync --locked --all-extras
uv run --locked python tools/serve.py --scene3d 8011
```

메인 화면은 `http://127.0.0.1:8011/scene3d/integrated/`다. `/scene3d/`의 합성 편집기와 구분한다. 개별 GIS·GCTV·독립 차량 시험에는 확장 파일이 필요하지 않다.

**3D 도구 사용**: 상단 `배치 · 환경 · 시나리오` 중 필요한 도구 하나를 펼친다. `배치`에서 차종·상자·가상 CCTV를 골라 도로 위에 놓으며, 상자는 지면 드래그로 크기를 정한다. 배치를 시작하면 메뉴를 접고 미리보기와 취소 안내를 보여 준다. 객체를 선택하면 이동·삭제·정밀 조정과 상자 크기 도구가 나타난다. 회전은 기존 초록 삼각형 우클릭 드래그를 사용한다. 조작 중 Esc는 미확정 변경을 취소하고, 조작이 없을 때는 열린 도구 메뉴를 닫거나 객체 선택을 해제한다. 객체와 CCTV의 되돌리기는 별개 이력으로 상단에 유지한다. `환경` 버튼은 현재 시간대·날씨를 요약하고, 지도 시점·자료 색상은 `보기 설정`에서 바꾼다. 촬영·폴더 열기·분석은 CCTV 미리보기, 화면 초기화는 왼쪽 하단에 둔다.

**시나리오 저장·불러오기(통합 화면)**: 상단 `시나리오`의 `서버에 저장`은 현재 장면과 작은 PNG 미리보기를 공통 API에 보관한다. 저장마다 새 ID와 `시나리오 N` 이름을 부여하며 이전 저장본을 덮어쓰지 않는다. `불러오기`는 미리보기·이름·저장 시각·날씨·객체 수 목록을 열고, 카드의 불러오기 버튼을 눌렀을 때 장면을 복원한다. 같은 서버의 simulation 권한 토큰을 사용하는 다른 PC에서도 목록을 조회할 수 있다. `서버 연결 · 파일 보관`에서 토큰을 입력하며 사진 분석에 입력한 토큰도 재사용한다. API 주소 기본값은 같은 주소의 `/api/v1`이고 토큰은 장면·브라우저 영속 저장소에 보관하지 않는다.

확정된 차량·상자의 종류/치수/위치/방향, 설치한 가상 CCTV와 방향별 고장·오염, 날씨·강도·강수 재생 여부/위상, 시간대, 도로 표시 방식, 선택 CCTV 방향·객체, 관찰 시점과 패널 상태를 복원한다. 목록을 닫거나 자료 버전 불일치·도로 이탈·객체 충돌·차량 제원 변경을 거부하면 기존 장면과 Undo를 유지한다. 복원 성공 후 새 Undo 이력을 시작한다. 저장 실패는 같은 장면·미리보기·재전송 키로 다시 시도하며 현재 장면의 신규 저장과 구분한다. 기존 JSON 파일은 `파일로 저장`·`파일 불러오기`에서 그대로 사용한다.

서버 기능은 공통 API와 PostgreSQL 마이그레이션 `f6a7b8c9d0e1` 및 기존 비공개 객체 저장소가 필요하다. 새 서버 코드를 배포하지 않은 환경에서는 목록·저장이 404로 실패할 수 있으며 이를 저장 성공으로 표시하지 않는다. 운영 DB 적용·팀 서버 배포는 인프라 담당자가 확인한다. 시나리오 JSON은 최대 2MiB, PNG는 최대 512KiB·640×640이며 화면에서 생성하는 미리보기는 640×360 안에 원래 비율을 유지한다. 미리보기는 주 3D 장면으로, 버튼·DOM 이름표·별도 강수 캔버스는 포함하지 않는다. 이 저장은 CCTV 전체 촬영·AI 분석·GIS 시나리오 선택·삭제를 자동 실행하지 않는다(09 §3.5, MASTER §21-5a).

왼쪽 사이드바 하단의 `화면 초기화`는 확인창에서 승인하면 배치 객체·가상 CCTV·고장/오염·편집 이력을 비우고, 맑음/낮·GCTV3 위에서 보는 시작 시점·기본 패널 배치로 돌아간다. 취소하면 현재 장면과 Undo를 유지한다. 초기화한 상태를 즉시 자동 저장하므로 새로고침해도 옛 배치를 다시 불러오지 않는다. 이미 내려받은 시나리오 파일과 촬영 파일은 삭제하지 않는다. 편집·촬영·파일 불러오기 중에는 초기화를 막으며, 저장소 오류로 자동 저장을 못 하면 새로고침 때 이전 장면이 나타날 수 있다고 안내한다.

같은 주소·브라우저에서는 확정 장면을 `localStorage`에 자동 저장해 새로고침 후 복원한다. 브라우저 저장소 삭제·차단·용량 부족 또는 주소/PC 변경에 대비하려면 파일도 보관한다. 다른 PC에서는 동일한 도로·카메라·차량 자료 버전으로 파일을 불러온다. 저장소 실패는 화면에 알리며, 손상되거나 자료 버전이 다른 자동 저장본은 덮어쓰지 않고 명시적인 화면 초기화 또는 파일 저장·불러오기 후 자동 저장을 재개한다. 사진·마스크·API 토큰·분석 결과·서버 DB 상태는 이 장면 파일에 포함하지 않는다. 서버 등록·분석은 기존 촬영 절차로 별도 실행한다.

통합 화면 왼쪽의 `GCTV , CCTV 찾기`는 등록 GCTV와 설치한 가상 CCTV를 이름·번호로 함께 찾는다. `GCTV 1`은 등록 지점, `CCTV 1` 또는 `가상 CCTV 1`은 설치 지점이고 숫자 `1`만 입력하면 양쪽의 1번만 찾는다. 주소는 이 검색의 키워드에서 제외하며 등록 GCTV 목록의 주소 표시는 유지한다. 입력하거나 Enter로 검색하면 먼저 결과 목록을 펼치고, 결과가 한 곳이어도 자동 이동하지 않는다. 목록에서 직접 선택하면 해당 위치로 화면이 이동한다. 목록은 최대 3행만 보이고 나머지는 스크롤하며 카메라 생성·삭제·되돌리기도 검색 결과에 반영한다. 독립 GCTV 검토 화면의 주소 검색은 기존대로 유지한다(DECISIONS §279-5·§282).

상단 `배치`의 `+ CCTV 설치`를 누른 뒤 도로를 클릭하면 카메라를 추가한다. 설치 후 선택한 CCTV 앞의 초록색 삼각형을 우클릭한 채 카메라 둘레로 끌어 방향을 바꾸고, 본체는 왼쪽 드래그로 이동한다. `삭제`·`CCTV 되돌리기`는 차량 편집 이력과 분리한다. 표시 도로 밖이나 건물과 겹치는 설치·이동은 거부하며 취소 시 확정 위치·방향을 유지한다. 높이 5m·하향 20°·수평 화각 60°·16:9는 기존 GCTV의 같은 시험 설정을 사용한다. 설치한 CCTV는 시나리오 자동 복원으로 유지하며 Undo 이력은 새로 시작한다.

현재 원본 GIS GCTV 104곳은 유지하며 새 설치의 화면 이름은 `가상 CCTV 1`부터 세션 안에서 증가한다. 화면 표시 번호와 저장용 번호는 분리한다. 예를 들어 `가상 CCTV 1`은 저장용 번호 105로 `GCTV105` 폴더를 사용해 등록 `GCTV 1`의 촬영과 섞이지 않는다. 시나리오를 복원하면 설치 번호와 세션 UUID를 보존한다. 서로 다른 파일을 구분할 수 있도록 설치 세션 UUID와 별도 지점·방향 ID, `display_number`와 표시 이름을 JSON에 기록한다. 기존 미리보기의 저장 버튼으로 RGB·가림을 반영한 도로 마스크·촬영 조건 JSON을 함께 저장하며 `camera.config`의 로컬 위치·방향과 `camera.installation`의 `USER_PLACED_VIRTUAL`·세션 ID로 원본 GIS 지점과 구분한다. 촬영 조건 기록은 분석 전 독립 기대 결과를 정하는 #257의 시나리오 명세를 대신하지 않는다([MASTER §21-5a](docs/MASTER.md#21-5a-통합-화면의-객체-도구와-로컬-촬영-저장)).

소방차와 장애물·일반차량 도구는 3D 장면 위의 별도 영역에 두고, 추가·선택 편집 버튼은 높이 44px 이상으로 표시한다. 배치 목록과 정밀 조작·자료 근거는 필요할 때 펼친다. 소방차 종류를 고른 뒤 `소방차 추가`로 통행을 시험할 소방차를 배치하고, `일반차량 추가`로 장애물 역할의 일반차량을 배치한다. `장애물 그리기`를 누르고 도로 위 한 모서리에서 드래그하면 정육면체를 만든다. 한 변은 지면 좌표의 동·북 이동량 중 큰 절댓값(m)이며 길이·폭·높이에 동일하게 적용한다. 놓기 전에 크기와 배치 가능 여부를 표시하고, 놓을 때 전체 바닥 외곽·내부의 도로면 포함·건물/다른 객체 겹침·장면 범위를 검사한다. Esc·포인터 취소는 확정하지 않으며, 확정한 장애물은 선택·이동·회전·삭제·되돌리기에 포함된다. 이는 표시 도로면을 기준으로 한 시험 배치 제한이며 실제 통행 가능 판정은 아니다(DECISIONS §279·§284).

소방차는 중형 소방펌프차·경형 펌프차·소형사다리차 3종이다. 2026-10-19 기존 50m급 이상 굴절차 대신 소형사다리차를 연결했다. 소형사다리차의 8.5×2.5×3.8m는 `sources.yaml`에 등록된 제작규격 상한이며 실차 대표 제원이나 실측값이 아니다. 2축·수납 사다리·후방 바스켓은 식별용 표현이고 원문 규격서·제작사 카탈로그 재검증과 실제 통행·사다리 전개 검증은 남아 있다([MASTER §21-6a](docs/MASTER.md#21-6a-소방차-3종-선택과-치수-근거)).

CCTV 지점과 방향을 선택한 뒤 미리보기 창 아래의 `CCTV 화면 저장`을 누르면 현재 배치와 가상 시점으로 **1920×1080 PNG**를 저장한다. 저장 버튼과 상태는 미리보기를 접어도 표시한다. 사진에는 화면 버튼·이름표·선택 고리·배치 미리보기를 넣지 않고, 같은 이름의 JSON에 촬영 조건·장면 출처·객체 배치와 가상 자료 상태를 기록한다. Windows 기본 저장 위치는 **현재 서버 실행 계정의 `%USERPROFILE%\Virtual_Environment_Image`**다. 예를 들어 계정 폴더가 `C:\Users\aica_`면 `C:\Users\aica_\Virtual_Environment_Image`에 저장한다. 등록 GCTV는 화면의 방향 번호에 따라 `GCTV3\GCTV3-1_0001.png`·`GCTV3-1_0001.json`·`GCTV3-1_0001_road_mask.png`로 함께 저장한다. 같은 방향의 다음 촬영은 `GCTV3-1_0002`, 다른 방향의 첫 촬영은 `GCTV3-2_0001`이다. 서버를 재시작해도 해당 방향의 PNG·JSON·마스크 중 가장 큰 순번 다음을 쓰며 기존 `GCTV3_1` 파일은 변경하지 않는다. 가상 CCTV는 기존 저장용 번호와 파일명(예: `GCTV105\GCTV105_1.png`)을 유지한다. 방향별 파일명을 지원하지 않는 이전 서버에 연결하면 재시작 안내를 표시하고 저장을 막는다.

저장 성공 후 같은 미리보기 창의 **`저장 사진 분석`**에서 마지막 촬영 PNG를 고정해 공통 API에 보낼 수 있다. 등록 GCTV의 GIS CCTV ID는 촬영 조건의 `camera.cctv_site_id`에 기록하고 사진 등록의 `metadata.camera_id`로 전달한다. 촬영 후 다른 등록 GCTV를 선택해도 원래 사진의 ID를 유지한다. 사용자 설치 가상 CCTV는 로컬 저장을 유지하지만 `등록 GCTV만 공통 API로 보낼 수 있음`을 표시하고 서버 등록을 막는다. ID가 없는 이전 촬영분은 다시 촬영해야 한다. 사진의 도로 ID는 촬영 조건의 `camera.direction_id`에서 자동 지정되어 수정할 수 없다. 방향 정보가 없거나 장면 자료에 대응 도로가 없으면 등록 버튼을 막고 사유를 표시한다. 다른 방향을 새로 촬영하면 해당 도로로 갱신한다. 시나리오·장면 버전과 분석 전 기대 시나리오(정상/우회/전체 차단/분석 불가 시험)·근거를 지정한다. 별도로 확인한 기대 통행 폭은 선택 입력이며 빈칸은 null로 기록한다. GIS 기준 폭이나 AI 결과로 정답을 자동 채우지 않는다. ROI는 AI가 제안하고 기준 폭은 서버가 도로 자료에서 가져오므로 수동 ROI·`measurement_input`을 요구하거나 전송하지 않는다. 장면의 미확정 폭은 그대로 보존하고 서버의 미산출/실패를 확인한다.

2026-10-22 재웅 회신의 임시 연결값은 `config_id=cfg-segformer-b0-corridor-v1`, `vehicle_profile_id=vehicle-midsize-pumper-team-v1`이며 화면에서 변경할 수 있다. 실제 config 발급·서버 등록 여부는 가연에게 확인한다. 임시 판정 차량은 **2.5m**, 기존 3D 중형 모형은 **2.31m**로 서로 다르다. 모형 제원은 유지하며 이 차이를 화면과 실험 기록에 남긴다. 차감 0.3m·노랑 상한 0.3m는 서버 분석 설정에 속하고 클라이언트가 재계산하지 않는다.

API 주소 기본값 `/api/v1`은 현재 3D 화면과 같은 주소를 사용한다. 재웅 회신상 API 기본 포트는 8001, Compose 웹은 `http://127.0.0.1:8080`이며 `/api/v1`을 API로 전달한다. 현재 CORS가 없으므로 기존 `serve.py`의 8011 화면에서 8080 API로 직접 연결하면 차단된다. 최신 dev `a5af037`에 같은 주소로 3D 자료·공통 API를 제공하는 nginx와 선택형 촬영 전달 구성이 추가됐다. 위의 「로컬 시연 순서」대로 Docker Desktop에서 8080 화면과 8011 촬영 서버를 함께 사용한다. 이 선택 구성은 Linux/EC2용이 아니며 simulation 권한 토큰·DB·저장 설정도 필요하다. 3D의 API 주소는 기본 `/api/v1` 또는 `http://127.0.0.1:8080`을 사용할 수 있다.

`사진 등록·분석 요청`은 simulation 데이터셋에 PNG·실험 manifest를 등록하고, 받은 사진 번호로 분석을 요청한 뒤 결과와 현재 도로 상태를 조회한다. 원본 AI 판정과 사람 검토를 반영한 현재 도로 판정은 따로 표시한다. `같은 요청 재시도`는 실행·사진·작업 번호와 본문을 유지하며 만료된 토큰만 교체할 수 있다. `조회 중지`는 서버 작업 취소가 아니다. `분석 기록 저장`은 촬영 조건·요청·결과·ID가 담긴 `.analysis.json`을 브라우저 다운로드 위치에 저장한다. 새 촬영이나 새로고침 전에 필요한 기록을 내려받는다. 토큰은 브라우저 영속 저장소나 촬영/분석 기록에 넣지 않는다. 기존 PNG·마스크·조건 JSON의 로컬 저장은 그대로 유지하고 정답 마스크는 AI 입력으로 보내지 않는다.

현재 작업 브랜치는 3D의 **API 소비 클라이언트**와 공통 API의 사진 등록 `POST /api/v1/photos`, 네 필드 분석 접수 `POST /api/v1/analysis-jobs`, 작업 조회 `GET /api/v1/analysis-jobs/{job_id}`를 연결했다. 결과가 게시되면 `GET /api/v1/roads/status`에서 현재 결과 ID·버전·폭·색상을 조회한다. 2026-10-23 전용 임시 PostgreSQL과 합성 PNG·저장소·분석기로 마이그레이션·권한·등록→접수→결과·도로 상태 조회를 검사했다. 이는 실제 SegFormer 추론이나 3D 브라우저에서 공통 API로 전송한 검증이 아니다. 2026-10-22 클라우드 브라우저에서는 3D 촬영 PNG·마스크·JSON 두 세트의 로컬 저장까지만 확인했다(DECISIONS §334). 실험 manifest는 `firelane.scene3d-experiment/2` 로컬 인계안이며 서버는 JSON 객체로 별도 저장하고 분석 입력으로 읽지 않는다. 전체 TC-09·경로 표시·독립 정답 검증과 구분한다([MASTER §21-5d](docs/MASTER.md#21-5d-저장한-3d-사진의-공통-api-연결)).

2026-10-26 GIS CCTV ID 연결은 등록 104곳 전수 대조와 관련 Node 355건·서버 사진 입력 27건으로 확인했다. 클라우드 Chromium에서 GCTV4-3 정상·일반차량 1대와 가상 CCTV 촬영 3세트, 등록 ID 전송·가상 등록 차단 등 9개 항목을 통과했다. 공통 API 응답은 예시를 사용했으며 실제 DB·AI·GIS 연결과 Windows 실행은 미검증이다. 실패와 재검수 기록은 `data/field/experiments/index.csv`, 구현 근거는 DECISIONS §349에 남긴다.

상단 `환경`을 펼친 뒤 `시간대`에서 아침·낮·저녁·밤을 선택한다. 기본은 낮이며 태양 방향·그림자와 하늘 밝기를 바꾸고, 저녁·밤에는 GIS 위치의 가로등을 켠다. 날짜·위도로 계산한 실제 태양 위치나 현장 조도를 재현하는 기능은 아니며 같은 조건을 반복하기 위한 네 가지 표현이다. 전체 장면·CCTV 미리보기·저장 RGB에 같은 시간대와 날씨를 적용한다. 저장·폴더 열기 중에는 시간대 조작을 잠그며 적용 실패 시 이전 선택을 유지한다.

상단 `환경`을 펼친 뒤 `날씨`에서 맑음·흐림·비·눈·안개를 선택하고 `강도`를 10~100%로 조절한다. 기본은 맑음이며 다음 날씨에 적용할 강도 선택은 50%다. 전체 장면과 가상 CCTV에 같은 설정을 적용하고 시나리오 저장·새로고침 복원에 포함한다. `비·눈 움직임`을 해제하면 현재 강수 프레임을 정지한다. 저장·폴더 열기 중에는 날씨 조작을 잠그고, 맑음으로 돌아가면 선택한 시간대의 조명과 원래 안개·도로 재질을 복원한다. 시간대 기준 조명을 먼저 적용한 뒤 날씨의 광원 배율·안개·노면 효과를 적용하므로 밤에 날씨를 바꾸어도 낮 조명으로 돌아가지 않는다. 날씨와 촬영 순간의 효과 조건은 JSON의 `metadata.weather`에 기록한다.

가로등은 `web/data/lightpoles.geojson`의 1,143개 원본 위치를 변환한 자료를 사용하며 도로로 옮기거나 일정 간격으로 새로 배치하지 않는다. 장면 범위 안의 기둥을 표시하고 저녁·밤의 실제 광원은 각 관찰 시점 주변 100m 안에서 가까운 최대 8개로 제한한다. 높이 6m·광도 900cd·광원 범위 32m와 등기구 모양·방향은 실측이 아닌 표시용 가정이며 가로등 투영 그림자는 생략한다. 태양 그림자는 2048px 그림자 맵과 관찰 시점 주변의 기본 140m 범위를 사용하므로 전체 동명동의 일조·조도 계산이 아니다. 원본 위치와 표시 가정·제한은 [MASTER §21-5c](docs/MASTER.md#21-5c-시간대그림자날씨와-gis-가로등)에 기록한다.

촬영 JSON의 `metadata.lighting.time_of_day`·`streetlights`에는 시간대·태양·그림자 범위·날씨 결합값과 가로등 출처 해시·선택한 광원·가정 제원을 저장한다. 도로 마스크는 조명·그림자의 밝기와 관계없이 기존 기하와 물체 가림을 사용한다. 동일조건 비교 도구는 시간대·광원·출처·그림자 조건 차이를 거부하며 조명 기록이 없는 구형 고정 낮 촬영과 새 시간대의 낮 촬영도 같은 조건으로 합치지 않는다. 클라우드 Chromium에서 시간대·날씨·차량 가림을 포함한 15회 RGB/마스크/JSON 저장과 낮·밤·표시 모드 복귀의 RGB 일치를 확인했다. 동일조건 판별은 확인했으나 고정 로컬 모델 부재로 AI는 실행하지 않았다. 현실감 모드에서 태양 그림자가 보이며 자료 색상 모드의 도로는 조명을 받지 않는 재질을 유지한다. 밤 밝기는 화면 가시성을 위한 가정값으로 실제 조도·적외선 촬영·자동 노출을 재현하지 않는다. 관련 회귀 결과·기존 GIS 자료 불일치 1건과 검수 근거는 [MASTER §21-5c](docs/MASTER.md#21-5c-시간대그림자날씨와-gis-가로등)를 따른다. 사용자 PC·현장 일조/조도·AI 성능·전체 TC-09와 dev 통합은 별도다.

비·눈 입자는 최대 20fps의 별도 2D 캔버스로 합성한다. 눈은 도로 가장자리부터 안쪽으로 넓어지는 낮은 둔덕에 불규칙한 덩어리와 회색의 녹은 경계를 표현한다. 비는 도로별 고정 시드 위치의 물웅덩이에 짙게 젖은 테두리와 빗방울 잔물결을 표시하며, 강도를 높일수록 같은 위치의 면적이 커진다. 잔물결은 최대 5fps로 WebGL 화면을 갱신하되 도로 도형·조명을 다시 만들지 않는다. 카메라 밖의 눈·물웅덩이는 그리기 대상에서 제외하고, 물웅덩이의 중복 내부 도형을 줄인다. 잔물결만 움직일 때는 이름표 배치와 강수 레이어의 중복 갱신을 생략하며 메인 화면·CCTV·촬영은 각 시야에 맞춰 그린다. `비·눈 움직임` 해제·저장 중·숨겨진 탭에서는 움직임을 멈춘다. 촬영 직전에는 잔물결과 강수를 같은 위상에 맞춰 PNG와 JSON을 만든다. 날씨를 다시 선택해도 표면 위치는 유지되며 강도는 경과 시간에 따른 누적량이 아니다. 눈·물웅덩이는 현재 표시 도로면 안으로 잘라 그리는 외관 효과로, GIS 폭·형상과 배치 허용 범위는 바꾸지 않는다. 맑음으로 돌아가면 제거되며 장면·CCTV 미리보기·저장 RGB에 함께 반영한다.

촬영 JSON의 `metadata.weather`는 `synthetic-weather-v2`, `surface.revision`은 `road-surface-weather-v2`로 기록한다. 배치 방식·시드·눈 둔덕/녹은 경계/젖은 테두리/잔물결 계수와 `phase_s`를 보존하며 이전 표면 v1과 동일한 촬영 조건으로 합치지 않는다. 눈·물웅덩이는 가정한 표현이며 실제 구덩이·적설 깊이·배수·노면 마찰을 계산하지 않는다. 물 표면의 하늘빛은 표현용 색이며 주변 장면의 실제 반사를 계산하지 않는다. 강수 입자의 건물 뒤 가림·바람 물리·실제 기상 자료 보정도 포함하지 않는다. 도로 마스크는 눈·물 표면 효과를 제외한 기존 도로 기하와 차량·장애물 가림을 기준으로 유지하므로, 눈에 덮인 도로도 도로 라벨로 남는다. 반투명 강수·안개의 시인성 변화 역시 라벨에 반영하지 않는다. 이 한계를 `weather.mask_semantics`와 `weather.surface.mask_semantics`에 기록하며 실제 영상의 독립 정답이나 AI 인식 성능 검증으로 취급하지 않는다. 동일조건 비교 촬영은 움직임을 정지해 효과 위상도 고정한다(DECISIONS §279-4). 기존 2026-10-20 검수에서는 클라우드 Linux Chromium에서 강도 30/100%의 눈·비, 반복 선택·맑음 복귀와 스포티지 가림을 포함한 10회 촬영·마스크·JSON 저장을 확인했다. 2026-10-22 표면 상세 변경의 전후 촬영·잔물결 재생 검사와 한계는 DECISIONS §324에 기록한다. 사용자 Windows PC와 실제 날씨별 AI 성능은 검증하지 않았다. 검사 범위와 기존 GIS 자료 불일치 1건은 [MASTER §21-5a](docs/MASTER.md#21-5a-통합-화면의-객체-도구와-로컬-촬영-저장)를 따른다.

미리보기의 `고장`·`오염`·`정상 복구`는 선택한 CCTV 방향 화면에만 적용한다. 예를 들어 GCTV3-1을 고장으로 바꿔도 GCTV3-2는 정상으로 유지하고, 각 화면의 상태를 독립적으로 설정·복구한다. 화면별 고장·오염 상태는 시나리오와 함께 저장·복원한다. 고장은 `! CCTV 고장`과 검은 화면·영상 입력 없음 사유를 표시하고 해당 화면의 촬영·저장을 막는다. 오염은 `! 렌즈 오염`과 함께 미리보기·저장 RGB에 같은 임의 무늬를 합성하며 `오염 CCTV 화면 저장`으로 기록할 수 있다. 불투명한 중심 영역은 도로 마스크에서 0으로 제외한다. 사이드바·지도 범례/지점 이름표·검색 결과는 장애 화면을 요약하고 방향 선택·미리보기·촬영 상태는 해당 방향의 `!`와 사유를 표시한다. 저장·폴더 열기 중에는 장애 상태를 바꾸지 못한다.

화면 문구는 고장·오염으로 간단히 표시한다. 가상환경에서 지정한 시험 조건이며 실제 장비 고장 감지나 AI 분석 실패를 확인한 결과는 아니다. JSON의 `fault_simulation`에 `site_id`·`direction_id`, `source_kind=SIMULATION`·`is_mock=true`·`is_actual_failure=false`와 효과 버전·정규화 무늬·불투명 범위를 기록하고, 입력 불가 사유와 `AI 미실행`·통행 미판정을 구분한다. 복구는 선택 화면의 시험 상태만 해제하며 같은 지점의 다른 방향이나 실제 장비·도로 통행 판정을 바꾸지 않는다. 정상 촬영은 기존 방식으로 유지한다(DECISIONS §279-3).

저장 버튼은 RGB 사진과 **같은 시점의 도로면 마스크**를 함께 만든다. 사진 PNG·`_road_mask.png`·JSON 세 파일이 같은 촬영 번호로 생성된다. 폭 미확정 도로의 표시 전용 연결면은 RGB에만 표시하고 도로 마스크의 라벨·깊이 가림에서는 제외한다. 2026-10-21 사용자 요청에 따라 새 마스크는 1920×1080 단일 채널 uint8 PNG의 **0=도로 외(검정), 255=보이는 도로(흰색)**로 저장해 일반 이미지 뷰어에서도 도로를 확인할 수 있게 했다. JSON의 `road_mask.label_space`는 `firelane.visible-road.binary.v2`, `labels`는 `nonroad=0, road=255`다. 기존 v1의 0/1 마스크와 JSON은 변환·덮어쓰기하지 않고 비교 도구가 두 버전을 지원한다. 차선·도로 위 그림자는 도로에 포함하고 보도·건물·차량·장애물과 그 뒤에 가려진 도로는 제외한다. 파일 이름·촬영 조건·마스크 영역의 의미는 그대로이며 Cityscapes의 `road=0`과 별도 라벨 체계다. 실제 현장 정답이나 통행 가능 영역은 아니다. 새 마스크 규약을 지원하지 않는 구버전 서버는 재시작 안내를 표시한다.

도로는 절차적으로 생성한 골재·색 변화와 마모된 회백색 양쪽 경계선을 사용하며 노란 중앙선 도색은 표시하지 않는다. JSON의 `scene.appearance_revision`으로 외관 버전을 구분하며 GIS 도로폭·좌표는 변경하지 않는다. 보도 원천 `ngii1k_walk_5186.gpkg`가 현재 클라우드에 없어 확인된 보도블록·연석 적용 구간은 없다. 밝은 표현 지면을 실제 보도로 분류하지 않는다.

전후 촬영 JSON 두 개는 `tools/compare_scene3d_captures.py --before <이전.json> --after <수정후.json> --output <저장소밖의_새_결과.json>`으로 비교한다. 기존 `segment_photo.py`의 고정 SegFormer 모델과 AI Python 환경을 사용하며 필요하면 `--model-dir`·`--python`을 지정한다. 카메라·장면 근거·배치·이미지/마스크 해시를 확인하고 도로 분할 IoU·정밀도·재현율을 기록한다. 장애 상태와 날씨·강도·효과 위상 등도 대조하므로 정상/오염이나 서로 다른 날씨 촬영을 같은 조건의 재질 개선 비교로 처리하지 않는다. 구형 JSON에 장애·날씨 항목이 없으면 각각 정상·구형 `synthetic-weather-v1`의 맑음으로 읽는다. 새 `synthetic-weather-v2` 촬영은 맑음이어도 구형 날씨 기준과 같은 조건으로 합치지 않으며, 눈·물웅덩이 표현 계수 차이도 비교 전에 확인한다. 모델·의존성이 없거나 촬영 조건이 다르면 수치를 만들지 않고 `NOT_RUN`과 원인·재현 인수를 저장한다. 분할 지표는 통행폭 일치율이나 통행 판정이 아니며 현재 클라우드의 실제 AI 개선 비교는 모델·의존성 미준비로 미실행이다.

2026-10-19 사용자에게 받은 분석 담당자의 가상 CCTV SegFormer 결과는 [MASTER §21-5a의 전달 관찰 기록](docs/MASTER.md#21-5a-통합-화면의-객체-도구와-로컬-촬영-저장)에 정리했다. 담당자 환경의 결과 전달과 클라우드 재실행을 구분하며, 동일 조건 수정 전후 비교·KPI·실제 통행 검증 완료를 뜻하지 않는다.

통합 화면은 처음에 GCTV3 삼거리의 지면 중심을 위에서 바라보며 주변 골목을 함께 보여 준다. 빈 곳의 왼쪽 드래그와 `W/A/S/D`로 화면을 이동한다. 기본 이동 배율 3을 유지하면서 확대할수록 지나치게 느려지지 않도록 마우스와 키보드에 같은 보정을 적용한다. 이동 감도는 지면까지의 거리와 최소 기준 30m를 사용하며 실제 확대 거리를 30m로 제한하지 않는다. `전체 구간`이나 여러 지점 맞춤 이후에도 관찰 중심을 지면에 유지하며 관찰 카메라와 그 중심 사이의 최소 거리는 2m다. 이는 화면 확대 제한이며 CCTV 설치 높이·촬영 거리를 바꾸는 값이 아니다. 초기 맞춤에는 건물 전체 높이를 포함한다. 지도 위 CCTV·차량 이름표에서도 휠로 확대·축소할 수 있고 사이드바·미리보기 등 패널의 스크롤은 그대로 유지한다. 검색·각도 입력, 객체 편집 중이거나 창에서 초점을 벗어나면 키 이동을 멈춘다. 선택한 객체 앞의 초록색 삼각형을 오른쪽 버튼으로 누른 채 객체 둘레로 끌면 지면상의 방향 변화에 맞춰 회전한다. 뒤쪽으로도 연속 회전할 수 있으며 사용자 설치 CCTV도 같은 조작을 사용한다. 보라색 고리·객체 본체로는 회전하지 않으며 빈 곳의 우클릭 드래그는 배율 0.5로 화면을 회전한다. `Shift`를 누르면 객체 회전을 15° 간격으로 맞춘다. 통합 화면의 90° 회전·가까이 보기 버튼은 제거했으며 정밀 각도 입력·Q/E·되돌리기는 유지한다.

확대·이동 시 CCTV/차량 이름표와 패널 경계의 화면 좌표를 먼저 모아 읽은 뒤 겹친 이름표를 숨겨 반복 화면 재배치를 줄인다. 비·눈을 쓰지 않을 때는 이미 비운 강수 캔버스의 크기 계산을 반복하지 않는다. 가로등 방향 계산은 도로 선분을 한 번 준비해 공유하고 그림자 갱신은 촬영 메타데이터 전체를 매번 만들지 않는다. CCTV 광학 설정·촬영 해상도·RGB/도로 마스크 의미는 바꾸지 않으며 이번 최적화의 실제 속도와 회귀 검수는 [MASTER §21-5a](docs/MASTER.md#21-5a-통합-화면의-객체-도구와-로컬-촬영-저장)에 별도로 기록한다.

통합 헤더의 `건물·장소 찾기`에 이름이나 주소를 입력하고 Enter 또는 `이동`을 누르면 해당 위치로 관찰 화면만 이동한다. 결과 목록은 만들지 않으며 이름 완전 일치 → 이름 부분 일치 → 주소 순으로 찾고, 같은 검색어로 다시 실행하면 다음 결과로 이동한다. `명칭 표시`는 기본으로 켜지고 겹치는 이름표는 화면에서 줄인다. 기존 CCTV 선택·방향과 객체 배치는 유지한다. GIS 건물명과 사업장 POI를 사용하며 클라우드 Chromium에서 검색·화면 이동·CCTV 유지 동작을 확인했으며 현장 위치·현재 영업 여부는 미확인이다. 자료·좌표 보존 기준은 [MASTER §21-5b](docs/MASTER.md#21-5b-통합-화면의-gis-명칭-표시와-장소-검색)를 따른다. 통합 화면은 도로 구간 확대 메뉴를 제거하고 건물·장소 검색을 제목 옆 왼쪽에 좁게 배치하며 날씨를 검색 오른쪽 헤더로 옮긴다. 시간대·객체 도구는 기존 위치를 유지하고 좁은 데스크톱에서는 헤더 두 줄, 모바일에서는 세로로 배치한다.

저장 옆의 `폴더 열기`는 현재 선택한 GCTV의 기존 폴더를 Windows 탐색기로 여는 요청이다. 폴더가 없으면 먼저 저장하도록 안내하며 새 폴더나 이미지를 만들지 않는다. 탐색기는 서버를 실행한 Windows PC에서 열리며 Linux에서는 미지원 안내를 표시한다. 서버를 갱신한 뒤에는 재시작해야 새 API를 사용할 수 있다.

파일은 **서버를 실행한 컴퓨터**에 저장된다. 사용자 Windows PC의 위 폴더에 저장하려면 해당 PC에서 위 서버 명령을 실행해야 한다. 클라우드 서버가 사용자 PC의 C 드라이브에 직접 저장하지는 않는다. Linux에서는 저장소 밖의 쓰기 가능한 절대 경로를 지정해야 저장 버튼을 사용할 수 있다. Windows에서도 `--capture-dir`로 저장소 밖의 다른 절대 경로를 지정할 수 있다. 예를 들어 Linux의 임시 저장 확인은 다음과 같다.

```bash
uv run --locked python tools/serve.py --scene3d 8011 --capture-dir /tmp/firelane-captures
```

저장 실패 시 미리보기 창의 상태에서 실제 저장 위치와 원인(쓰기 권한·용량·잘못된 경로·Windows 파일 점유)을 확인한다. 2026-10-15에 특정 계정의 `aica\_`로 고정했던 기본 경로를 현재 Windows 계정 기준으로 수정했다. 갱신 후 기존 서버를 `Ctrl+C`로 종료하고 다시 실행해야 적용된다. `--capture-dir`로 지정한 경로는 기본값보다 우선하므로 이전의 잘못된 옵션을 유지하지 않는다. 기존 폴더의 파일은 이동·삭제하지 않으며 다른 경로를 선택하면 그 폴더 안의 기존 번호를 기준으로 이어간다. 현재 계정 폴더를 명시하는 동일한 실행 방법은 다음과 같다.

```powershell
uv run --locked python tools/serve.py --scene3d 8011 --capture-dir "$env:USERPROFILE\Virtual_Environment_Image"
```

이 저장은 가상 촬영 파일과 조건 기록이다. AI 분석 실행·사진 API 연동·렌즈 왜곡 보정·실제 카메라 일치 검증은 포함하지 않는다. 촬영 조건 JSON은 시나리오 불러오기 파일과 구분한다. 장면 복원에는 날씨 옆에서 내려받은 `FireLane_시나리오_*.json`을 사용하며 Undo는 불러온 장면부터 새로 시작한다. 사용자 Windows PC의 실제 저장과 현장 검증은 미완료다.

다음 입력은 기준 장면 또는 보관된 확장 자료를 의도적으로 다시 생성할 때 필요하다. 이미 준비된 화면을 열기만 할 때는 생성 명령을 반복하지 않는다. 빈 파일이나 합성 자료로 대체하지 않는다.

| 입력 | 용도 |
|---|---|
| `data/processed/segments.geojson` | 도로 중심선·ID·기존 최소폭 |
| `web/data/buildings.geojson` | 건물 외곽·기존 층수 |
| `web/data/poi.geojson` | 위치 표제와 건물대장 연결 근거 |
| `web/data/cctv.geojson` | GIS 등록 CCTV 위치 |
| `web/data/lightpoles.geojson` | GIS 등록 가로등·보안등·조명등 위치 |
| `scene3d/data/building_ledger.csv` | 대장 높이를 연결한 장면의 재생성 입력. 완성된 화면을 보기만 할 때는 읽지 않음 |

```powershell
# 재생성할 때만 실행한다. 기존 생성 파일을 갱신하므로 순서를 지킨다.
uv run --locked python scene3d/gis/build_scene.py --building-ledger scene3d/data/building_ledger.csv
uv run --locked python scene3d/gis/build_places.py
uv run --locked python scene3d/gis/build_lightpoles.py
uv run --locked python scene3d/cctv/build_cameras.py
uv run --locked python scene3d/vehicles/build_model.py
uv run --locked python scene3d/vehicles/build_fire_engine.py
uv run --locked python scene3d/vehicles/build_fire_engine_variants.py
```

`--building-ledger`를 생략하면 기존 GIS 층수 기반 높이를 사용하므로 현재 대장 높이가 반영된 화면과 달라진다. CSV는 기존 시연 입력과 같은 1,989행의 원본 사본이며 파일명만 영문으로 정리했다. 열 이름·주소·높이·인코딩·줄바꿈을 변환하지 않는다. 기존 생성 파일에는 당시 원본 파일명과 로컬 경로가 출처 기록으로 남아 있지만 실행 중 그 경로를 열지는 않는다.

기존 시연 출력 4개는 `scene3d/gis/generated/site.json`, `scene3d/cctv/generated/cameras.json`, `scene3d/vehicles/generated/sportage-2020.glb`·`model-info.json`이다. CSV와 이 4개 출력은 `.gitattributes`로 Git의 바이트 변환을 막고 `tools/encoding_check.py`가 정확한 경로·SHA-256을 검사한다. 해시가 다르면 `--fix`에서도 원본을 수정하지 않고 실패한다. 재생성 결과를 다시 커밋할 때는 자료와 연결을 검토한 뒤 보존 해시 기준도 함께 갱신한다. 소방차의 `fire-engine.glb`·`fire-engine-info.json`도 차량 `.gitignore`에서 별도로 허용하며 `test_fire_engine.py`가 생성 결과의 바이트 일치를 검증한다.

장소 생성기 `build_places.py`의 `scene3d/gis/generated/places.json`도 팀 검토용으로 추적한다. 건물·POI 원본의 해시와 기준 장면의 좌표계를 확인하고 원래 POI 위치·이름·주소·출처를 보존한다. 기준 장면이나 입력을 갱신한 경우 위 순서로 다시 생성하며, 준비된 화면을 열 때는 재생성하지 않는다.

가로등 생성기 `build_lightpoles.py`는 같은 기준 장면의 원점으로 기존 GIS 점을 변환해 `scene3d/data/lightpoles.generated.json`을 만든다. 원본 경위도·종류·행 번호·출처 해시를 보존하고 도로 스냅은 하지 않는다. 입력 변경·변환 실패 시 기존 생성물은 유지하며 기준 장면 또는 가로등 원본을 의도적으로 갱신한 때만 다시 생성한다. 높이·밝기·등기구 형태는 원본 위치 데이터에 없는 별도 표시 가정이다.

GIS를 다시 만들면 실행 시간 때문에 파일 해시도 바뀔 수 있으므로 CCTV도 그다음에 다시 만든다. GIS·CCTV 생성 실패 시 기존 결과가 남아 있어도 새 실행 성공으로 취급하지 않는다. 현재 표시를 그대로 유지하려면 준비된 결과를 불필요하게 재생성하지 않는다. 이 순서는 원천 GIS 파이프라인 전체 실행이 아니다.

아래는 통합 화면에 필요한 두 확장 파일이 없거나 의도적으로 재생성할 때 사용하는 절차다. 이미 같은 버전으로 준비됐다면 반복하지 않는다. 기준 장면·기존 CCTV·GIS 확장의 바이트 해시가 바뀌면 확장 GCTV도 마지막에 다시 생성해야 한다. 두 확장 파일은 Git 제외 로컬 생성물이므로 새 PC에 반드시 존재한다고 가정하지 않는다. 이 생성 명령은 개별 GIS·GCTV·독립 차량 시험의 표시 범위를 바꾸지 않는다.

```powershell
uv run --locked python scene3d/gis/build_expansion.py
uv run --locked python scene3d/cctv/build_camera_expansion.py
```

2026-10-08 통합본의 기준 `cameras.json`은 최신 원본의 `cctv_site_id`를 포함한다. 기존 좌표·GCTV 표시 번호·촬영값은 그대로다. 이전 버전에서 만든 로컬 확장 파일은 3D 서버를 다시 시작할 때 검사·갱신한다. 이 메타데이터 갱신을 위해 기준 GIS 장면이나 차량 모델을 다시 만들 필요는 없다(DECISIONS §255).

통합 화면의 도로·건물 확장은 `scene3d/gis/expansion-scope.json`의 `all_available_gis` 선택 모드로 모든 원본 도로 구간과 건물 외곽을 포함한다. 도로·건물의 전체 좌표 범위를 검증하며 과거 지도에서 수동으로 고른 Polygon으로 자르지 않는다. 도로폭은 기존 GIS 값을 사용하고 결측은 새 도로명 CSV나 임의값으로 채우지 않는다. 건물 높이는 기존 건물대장 CSV 연결 규칙을 재사용하고 높이가 없으면 유효한 층수×3.3m, 층수도 없으면 미확인으로 남긴다. 신규 건물에는 조사하지 않은 펜스·담장·개별 창틀·지붕 장식을 추가하지 않는다. 기존 백서로 건물·사진 외관·표시 보정과 GCTV 등록 자료는 유지한다. 확장 파일은 로컬 생성물이며 원본 장면·입력 해시가 바뀌면 다시 생성해야 한다. 개별 GIS·GCTV·독립 차량 시험은 기준 구역을 사용한다.

통합 화면의 확장 GCTV는 보유 GIS 등록 104곳을 연결한다. 기존 GCTV 01~16의 번호·원본 ID를 보존하고 새 88곳을 17~104로 추가한다. 전체 추가 지점의 `display_order`를 생성물에 기록·검증하므로 원본 행 순서로 재정렬해 기존 번호를 바꾸지 않는다. 주소가 없는 지점도 원본 좌표·속성을 보존한다. 실제 설치 높이·방향·기울기·화각은 미확인이고 가상 화면의 시험값과 구분한다. 통합 부팅은 확장 로더를 사용하며 파일 누락·해시 또는 좌표 기준 불일치를 오류로 처리한다. 확장 오류 때 4지점으로 자동 대체하지 않는다. 개별 GIS·GCTV·독립 차량 시험은 확장 파일을 요청하지 않는다(DECISIONS §252).

현재 GCTV 미리보기는 원본 GIS 등록 좌표를 보존하고, 이미 도로 중앙선 위이면 그대로 두며 도로 위에서는 같은 도로의 중앙선으로만 보정한다. 도로 밖이면 가까운 후보 중 넓은 도로를 우선한다. 임시 기준은 최근접 도로 경계와의 거리 차이 5m 이내이면서 경계까지 15m 이내이며, 후보가 없으면 최근접 경계 도로를 사용한다. 모든 방향이 한 위치를 공유하고 교차부·가림 회피를 위한 추가 이동은 하지 않는다. 현장 설치 위치 확정이나 위치 편집 저장의 구현은 아니다. 연결 교차부의 외향 도로 가지마다 한 방향을 만들고 같은 방위라도 다른 가지는 보존하며 4개로 제한하지 않는다. 독립 차량 시험의 기존 4곳에도 같은 원칙을 사용한다(DECISIONS §254).

최신 GIS의 공용 방향 계산 결과는 통합 화면 104개 지점·305방향이며, 처음 1~16번은 53방향이다. 3D 전용 도로 보정을 제거하면서 GCTV15·57의 임시 배치 기준 도로가 바뀌어 이전 307방향에서 각각 한 방향씩 줄었다. 방향 생성 정책과 등록 좌표는 변경하지 않았다. 과거 280·279방향과 1~16번의 48방향은 이전 입력·범위의 검사 이력이다. 개별 GCTV·독립 차량 시험의 GCTV 1~4는 4곳·13방향, `2/4/3/4`다. 등록 좌표 고정 방식의 55방향도 과거 이력이며 지점당 방향 수를 네 개로 제한하지 않는다. 통합 미리보기에는 선택한 방향의 임시 위치와 원본 좌표 사이 거리·이유·배치 기준 도로를 표시하고 실제 촬영 범위·가림은 미확인으로 둔다.

2026-10-23 사용자 요청으로 GCTV14 주변의 지도 측정 폭 9.75m·표시선 이동·북쪽 연결선 시험 보정을 제거했다. 같은 GIS 원본의 구간 ID·중심선·폭·판정을 사용하며 해당 세 구간 폭은 1.77m·2.20m·9.69m다. 전용 시험 자료와 생성 도구를 제거했고, 3D에서만 접속 면을 좁히거나 완만하게 잇던 처리도 적용하지 않는다. 도로 수정은 GIS 원천·발행 절차에서 검토한 뒤 3D에 반영한다. 현재 도로 폭의 현장 정확도를 확인했다는 뜻은 아니다(DECISIONS §335).

도로 렌더링·객체 배치·가상 CCTV 배치·촬영 마스크는 같은 GIS 최소폭 면을 사용한다. GIS와 3D가 공유하는 폭 미확정 연결부 16곳은 같은 자료로 표시하고, 원본 null·unknown 판정과 배치·정답 마스크 제외를 유지한다. 상세 기준과 과거 시험 이력은 [MASTER §21-2](docs/MASTER.md#21-2-좌표도로-폭자료형)를 따른다.

서버가 이미 8011에서 실행 중이면 중복 실행하지 않는다. 같은 포트에 서버가 있으면 `serve.py`가 새로 시작하지 않고 기존 서버가 같은 폴더·모드·코드인지, 다른 모드(GIS 웹과 3D는 둘 다 기본 8000)나 다른 작업 폴더(worktree)의 서버인지, 다른 코드 판인지, 판 표시가 없는 옛 서버나 다른 프로그램인지 알려 준다(#217 R11). 기존 서버는 종료하지 않으므로 다른 판이면 그 서버를 실행한 터미널에서 `Ctrl+C`로 끈 뒤 다시 실행하고, 다른 모드면 다른 빈 포트로 실행한다. 각 담당자는 자기 PC에서 서버를 열며 아래 주소는 인터넷 배포 주소가 아니다. HTML 파일을 직접 더블클릭하지 않는다.

| 화면 | 접속 주소 |
|---|---|
| 도로·건물·GCTV·차량 한 화면에서 조작 | [3D 통합 화면](http://127.0.0.1:8011/scene3d/integrated/) |
| 도로·건물 검토 | [GIS 화면](http://127.0.0.1:8011/scene3d/gis/) |
| GCTV 위치·도로 방향별 가상 시점 | [GCTV 화면](http://127.0.0.1:8011/scene3d/cctv/) |
| 차량 모델 단독 보기 | [차량 미리보기](http://127.0.0.1:8011/scene3d/vehicles/) |
| 실제 자료 위 독립 차량 조작 시험 | [차량 시험 화면](http://127.0.0.1:8011/scene3d/vehicles/playground/) |

별도 CSV 도로 폭원 시험은 사용자 요청으로 폐기했다. `scene3d/road-data-test/`와 해당 실행 안내·검사 목록만 제거하고 원본 CSV·XLSX·GIS와 공용 모듈은 보존했다. 과거 시험 근거는 DECISIONS §248~§251에 남기며 메인 폭의 새 기준으로 사용하지 않는다.

GCTV 화면은 지점·방향 버튼과 `Shift+1~9`로 존재하는 방향을 고른다. 9는 숫자 단축키의 한계이지 방향 수 상한이 아니며, 10번째 이후도 방향 버튼이나 Tab으로 버튼에 이동해 선택한다. 위에서 보기·시험 시야 표시·미리보기 접기/펼치기를 제공한다. 방향 선택은 접힌 미리보기를 펼치며 지점별 마지막 방향을 기억한다. 검색칸·편집 영역·IME 조합 중에는 단축키를 처리하지 않는다. 주소 일부(`224번길`, `162`, `백서로224번길 2`) 또는 명시적인 표시명(`GCTV 03`, `GCTV3-2`)으로 검색하고 `비우기`로 전체 목록을 복원한다. 실제 CCTV 영상이 아닌 가상 시점이다.

GIS·GCTV 검토 화면과 통합 화면에는 자체 생성한 아스팔트·외벽·창문·평지붕 재질을 적용한다. 개별 GIS·GCTV 검토는 기존 고정 낮 조명을 유지하며 통합 화면은 위의 시간대 선택을 사용한다. 현실감 보기에서는 GIS 원본 폭 도로면의 노출된 양쪽 경계에서 페인트 중심을 0.20m 안쪽으로 옮겨 폭 0.18m의 마모된 회백색 선을 그린다. 매우 좁은 표시 띠에서는 이동량을 표시 폭의 1/4 이내로 제한한다. 교차로 내부 이음선·도로 끝의 횡선과 안쪽 이동 후 이웃 도로에 들어가는 페인트 조각은 제외한다. 노란 도로 중앙선은 사용자 요청으로 제거했다. CCTV 방향·물웅덩이 배치에 쓰는 도로 중심 좌표와 자료 색상 보기의 원본 선형은 유지한다. 촬영 JSON의 표현 버전은 `weathered-road-v3-gis-surface`이다. `segments`는 표시 면의 경계, `paintSegments`는 안쪽으로 이동·절단된 페인트 중심이므로 서로 바꿔 쓰거나 페인트 두께·이동량을 원본 폭에서 빼지 않는다. 배치의 도로면 포함 검사는 이 도색선이 아닌 표시 도로면을 사용한다. 경계선은 실제 노면 도색·연석 조사나 실측 폭·통행 판정의 근거가 아니다.

현실감 보기와 자료 색상 보기는 같은 GIS 도로 면·중심선을 사용한다. 두 모드는 재질·도색·건물 표현을 바꾸며 3D 전용 도로 폭·접속 형상을 추가하지 않는다. GIS 공유 미확정 연결부는 표시용으로 구분한다. 창문 간격·조명 방향·중립 바닥은 예시이며 현장 사진·출입구·지붕 형태·보도 경계의 재현이 아니다. 과거 요청으로 투영 그림자를 제외했던 기록은 유지하되 2026-10-20 후속 요청에 따라 통합 화면에는 시간대별 태양 그림자를 다시 적용한다. 나무와 도로 경사는 포함하지 않는다. 외부 거리뷰 사진을 추출하거나 저장하지 않으며 기존 좌표·높이·ID·촬영값은 유지한다. 통합 화면은 GIS 표현 모듈을 재사용하므로 같은 장면의 GCTV 미리보기에도 함께 반영된다. 개별 차량 시험 화면의 기존 표현은 유지한다.

사용자가 제공한 항공사진·거리뷰를 참고한 보완은 현실감 보기에만 표시한다. 서석교회로 대응한 기존 외곽 `34488`을 남쪽 A동 후보 14.93m(대장 4층), 북쪽 B동 후보 6.6m(대장 2층×3.3m)로 나누고, 원래 30m 선별 범위 밖의 동측 GIS 건물 10개와 지붕 색을 보완한다. 교회 개별 동 대응·분할선·건물 명칭 대응·지붕 색은 사진 추정이며 실측 확인이 아니다. `photo-reference-data.js`에 원본 ID·사진/자료 해시·대장 행과 PK를 보존한다. 자료 색상 보기에서는 각 장면의 원래 GIS 건물(개별 GIS·GCTV 78동, 통합 5,738동)로 복원하며, 원본 자료·생성물·차량 배치 판정의 입력은 바꾸지 않는다. 보완 외형은 통합 화면에도 공유되며 개별 차량 시험 화면에는 적용하지 않는다.

후속 로드뷰 22장의 미니맵 초록 부채꼴·간판·주소판을 비교해 교회 A/B동, 코너베이크샵, SALABOUT 후보, 동계천로162 멘지, 백서로223 후보, 교회 남쪽 벽돌 건물, 백서로235 후보의 8개 표시 모형에 외관을 보완했다. 사진에서 보이는 도로 면에 입체 창틀·유리·입구·층간띠·차양·교회 기둥을 붙인다. 대응과 참조 사진 번호·촬영 월은 `roadview-reference.js`에 두며 창문 수·세부 치수는 표시용 추정이다. 원본 사진을 화면 텍스처로 복사하지 않고 작은 자체 재질과 재질별 병합 도형을 사용한다. 사진에 가려진 다른 건물과 골목 전체의 외관 재현은 포함하지 않는다. `자료 색상 보기`로 외관 부품을 숨길 수 있다.

지붕은 로드뷰에 보이는 4동(9493·5290·1587·5297 후보)에 파란 금속판 또는 회색 기와의 단순 우진각·박공 형태를 적용하고, 다른 건물은 평평한 옥상과 낮은 테두리로 표현한다. 교회 B동은 파란 끝선만 보여 경사를 만들지 않는다. `roof-reference.js`에 사진 번호·방향·추정 마루 높이를 남기며, 경사지붕의 0.9~1.45m 추가 높이와 평옥상 테두리 0.18m는 표시용 치수다. 원래 외곽·중정·대장 높이는 그대로 두고 `roof-details.js`가 원본 상단 삼각형 위에 표시 부품을 만들며 자료 모드에서 숨긴다. 기와 곡면·옥탑·설비는 재현하지 않는다.

도로변 담장 7개 구간을 제거한 뒤에도 남아 있던 교회 주변의 추정 울타리 3개 구간·돌기단과 포장면 2개는 2026-10-16 사용자 요청으로 추가 제거했다. 건물 외벽·창틀·입구·기둥·지붕과 원본 GIS 도로·건물 좌표는 유지한다. 앞선 제거 범위는 DECISIONS §231, 이번 변경은 DECISIONS §282를 따른다.

통합·독립 차량 시험에서 소방차 3종·일반차량과 통합 화면의 정육면체는 전체 바닥 외곽과 내부가 현재 표시 도로면 안에 있을 때만 생성·이동·회전할 수 있다. 현실감 보기는 접속 보정면, 자료 색상 보기는 검토 폭을 우선한 접속 보정 전 표시 면을 기준으로 한다. 도로가 없거나 폭·면을 확인할 수 없는 곳, 도로 사이 틈과 면 내부의 빈 공간은 허용하지 않는다. 빨간 반투명 후보와 사유를 확인해 위치·방향을 조정하며, 거부·취소하면 기존 배치를 유지한다. 통합 화면의 보기 모드를 바꿨을 때 기존 객체가 다음 도로면을 벗어나면 전환을 거부하고 현재 모드·배치를 유지한다. 객체를 자동으로 옮기거나 GIS 도로 틈을 메우지 않는다. 관련 회귀와 클라우드 브라우저의 도로 안/밖 조작 검증을 통과했으며 사용자 PC·실제 차도 경계·통행 검증과 구분한다(DECISIONS §284).

차량 미리보기는 시점 전환·회전·확대·치수 표시를 제공하며 차량 크기·좌표는 편집하지 않는다. 차량의 길이·폭·높이·미러 폭은 단독 미리보기와 배치·통합 화면에서 `7,540 mm`처럼 mm로 표시한다. 모델 파일·GIS 좌표·배치 계산과 이동 거리는 기존 m를 유지한다. 독립 차량 시험 화면에서는 차종을 고른 뒤 `차량 생성·추가` 후 지면 클릭 또는 `도로 중심선에 1대 추가`로 배치한다. 차량을 클릭하거나 목록에서 선택해 드래그하고, `이동` 후 지면 클릭 또는 방향 버튼·방향키로 1m씩 옮길 수 있다. `삭제`·Delete는 선택 차량만 지우고 Esc는 조작을 취소한다. 건물과 GIS 출처 GCTV는 고정이며 차량 배치는 새로고침하면 초기화된다. 겹침 검사는 시험 조건으로, 실제 통행 판정이 아니다.

일반차량은 2020 스포티지 QL의 보닛·루프·창문 윤곽, 그릴·램프·휠·도어선을 참고한 절차형 모델이다. 기존 4.485×1.855×1.635m와 미러 포함 임시 폭 2.100m를 유지하며 특정 트림의 정밀 복원은 아니다. 외관 근거와 가정은 `scene3d/vehicles/profile.json`에 기록한다. 통합·독립 차량 시험은 편집하지 않는 GIS 도로·건물의 좌표 변환을 재사용해 반복 렌더링 비용을 줄이며, 차량·장애물·카메라는 계속 갱신한다. 전체 GIS를 한눈에 보는 경우의 개별 도형 그리기 비용은 남는다(DECISIONS §282-1).

중형 소방펌프차는 `sources.yaml`의 `nfa_vehicle_spec_2024`에 기록된 소방청 [「주력소방차 제원」 원본 PDF](https://www.nfa.go.kr/board/file/bbs_0000000000000022/643111/FILE_000000000022543/2024090315493838581)(2024-03-04 게시) 1쪽의 대표 치수 **전장 7.54m · 전폭 2.31m · 전고 2.97m**로 만들었다. 2026-09-29 원본 수치와 등록 SHA-256을 대조했다. 제작규격 상한 8.0 × 2.5 × 3.2m와 구분한다. 사이드미러는 만들지 않으며, 원문에 전폭의 미러 포함 범위가 명시되지 않아 미확인으로 표시한다. 특정 소방서 실차의 실측·정밀 외형이 아니며 바퀴·축간거리·장비함·경광등은 단순 표현이다. 모델 근거는 `scene3d/vehicles/fire-engine-profile.json`에 보관한다. 배치·겹침·선택 외곽·되돌리기는 각 차종의 크기를 사용하고, 기존 스포티지의 미러 포함 임시 폭은 그대로 유지한다.

통합 상단에서 소방차 종류를 고른 뒤 `소방차 추가`로 배치한다. 단독 차량 미리보기에서도 같은 소방차 3종을 선택할 수 있다.

| 소방차 | 전장 × 적용 전폭 × 전고 | 치수 근거 |
|---|---|---|
| 중형 소방펌프차 | 7.54 × 2.31 × 2.97m | 기존 소방청 대표 제원 유지 |
| 경형 펌프차 | 5.2 × 1.9 × 2.8m | `sources.yaml`의 `vehicle_profiles.items.pump_light` 제작규격 상한 |
| 소형사다리차 | 8.5 × 2.5 × 3.8m | `sources.yaml`의 `vehicle_profiles.items.ladder_small` 제작규격 상한 |

경형·소형사다리차는 저장소의 규격 상한을 적용한 단순 모형이며 실차 측정이나 원문 PDF 재검증 결과가 아니다. 사이드미러는 생략하고 근거 전폭의 미러 포함 범위는 미확인으로 둔다. 소형사다리차의 2축·수납 사다리·후방 바스켓·수납 아우트리거는 표시 가정이고 사다리 전개·작업 반경·지지 안정성·주행 애니메이션은 제공하지 않는다. 작업높이 15m 이상 25m 미만의 등록 등급과 전장 8.5m를 구분한다. `build_fire_engine_variants.py`가 `fire-engine-light-pump`·`fire-engine-small-ladder`의 GLB와 설명 JSON을 생성한다. 기존 50m급 이상 굴절차는 활성 목록·자산에서 제거했으며 과거 검사·브라우저 확인은 DECISIONS §283의 이력으로 보존한다. 현재 소형사다리차의 실제 통행·사용자 PC·공식 편집기 연동 검증은 별도다(DECISIONS §279-3).

통합 화면은 같은 차량 시험 컨트롤러와 GIS·GCTV 표시를 재사용한다. 처음에는 객체 없이 GCTV3 삼거리를 위에서 보여 주며, 상단에서 소방차·일반차량·정육면체 장애물을 직접 배치한다. 객체 목록·편집·자료 근거도 장면 위에 두고 왼쪽은 CCTV에만 사용한다. 차량 이름을 누르면 선택·확대된다. 왼쪽 `GCTV , CCTV 찾기`에서 이름·번호로 등록 GCTV와 설치한 가상 CCTV를 함께 검색해 결과 목록에서 고르고, 미리보기 카드의 방향 버튼이나 `Shift+1~9`로 같은 장면의 가상 시점을 전환한다. 10번째 이후도 버튼과 Tab 탐색으로 선택하며 방향 목록을 아홉 개로 자르지 않는다. 지점 목록은 기본 접힘이며 검색 입력·Enter는 결과 목록을 펼친다. 한 곳만 검색돼도 직접 목록을 선택하기 전에는 화면을 이동하지 않는다. 펼친 목록은 페이지당 20곳 중 최대 3행만 보이며 검색어 입력·페이지 이동·목록이나 카드 접기는 선택한 지점·마지막 방향을 지우지 않는다. 접으면 제목·주소가 남고, 방향을 다시 선택하면 펼쳐진다. 검색창·편집 영역·IME 조합 중에는 방향 단축키가 작동하지 않는다. 장면의 GCTV 이름으로도 지점을 선택할 수 있다. 이름표·검색·목록에서 GCTV를 선택하면 현재 관찰 방향과 기울기를 유지한 채 해당 지점으로 확대 이동하며, `전체 구간`으로 돌아갈 수 있다. 카드에는 16:9 가상 화면과 실제 영상 아님 안내, 기본 접힘인 촬영설정·원본 좌표/근거를 표시한다. 카드 내부를 스크롤할 수 있고 왼쪽의 중복 선택·방향·가까이 보기·시야 표시 조작은 제거했다. 기존 개별 화면은 상단 링크로 열 수 있다. 배치는 메모리에서만 유지되며 공식 편집기 연결·실시간 영상·통행 판정·외부 배포는 포함하지 않는다. 통합 화면 회귀 검사는 아래 관련 자동 검사의 PowerShell 명령에 포함된다. 검색·페이지 검사의 합성 500지점은 실제 500지점의 3D 렌더링 성능 검증을 뜻하지 않는다.

지도 왼쪽 위의 `CCTV 접기`·`상단 접기`로 사이드바와 검색·날씨 헤더와 객체 도구를 각각 숨기고 다시 펼친다. 두 영역을 접으면 지도는 브라우저 전체 공간을 사용한다. 카메라 각도·배치·선택·Undo·CCTV/날씨 설정은 유지하며 상단을 접을 때 진행 중인 미확정 편집만 취소한다. 새로고침해도 두 영역의 접힘 상태를 복원한다.

통합 미리보기는 왼쪽·위 테두리 또는 왼쪽 위 모서리를 끌어 크기를 조절한다. 크기 슬라이더는 사용하지 않는다. 기본 너비는 480px이고 낮은 데스크톱 화면에서는 360px로 줄인다. 수동 조절의 최소 너비는 320px이며 좁은 화면에서는 지도 영역 안으로 제한한다. 테두리 더블클릭이나 모서리 버튼의 Enter·Home으로 기본 크기를 복원하고, 모서리에 포커스한 상태에서 방향키는 16px, Shift+방향키는 64px씩 조절한다. 드래그 중 Esc는 이전 크기로 돌린다. 방향 선택과 접기·펼치기는 선택 크기를 유지하고 새로고침하면 초기화한다. 크기 조절은 차량 이동·삭제 단축키와 분리되며 영상 비율·촬영값·본문 스크롤은 바꾸지 않는다.

통합 화면과 독립 차량 시험 화면의 `되돌리기`는 성공한 차량 추가·이동·회전·삭제를 최근 순서로 취소한다. 통합 화면에서 그린 정육면체 장애물의 같은 편집도 이 이력에 포함된다. 마지막 차량을 삭제해도 버튼은 남으며, 표시 재질 전환은 차량 이력에 포함하지 않는다. 선택 차량은 중심을 유지하며 회전하고 기존 건물·다른 객체 겹침·범위 검사에 현재 표시 도로면 전체 포함 검사를 함께 적용한다. 추가·이동 중에는 회전을 막고, 고리를 잡고 있는 동안에는 회전 버튼·이동·삭제·Undo를 막는다.  각도는 북 0°·시계방향의 0 이상 360 미만 숫자만 받는다. 실패·같은 방향 입력은 이력을 늘리지 않으며 회전 Undo는 이전 방향을 복원한다. 이 조작 시험의 Undo는 기존 공용 이력 모듈을 쓰지만 공식 편집기·ScenePackage 연결이나 실제 통행 검증이 완료됐다는 뜻은 아니다.

통합 화면과 독립 차량 시험 화면에서 빈 곳의 왼쪽 드래그는 화면 이동, 오른쪽 드래그는 회전이다. 휠·가운데 드래그의 확대·축소와 차량 자체의 왼쪽 클릭·드래그 선택/이동은 유지한다. 개별 GIS·GCTV 화면과 공식 편집기의 기존 마우스 설정은 바꾸지 않는다(DECISIONS §246).

관련 자동 검사는 다음과 같다. 마지막 차량 Python 검사는 생성 GLB·설명 파일과의 바이트 일치까지 보므로 모델 생성 후 실행한다. GIS Python 실제 입력 검사는 위 입력을 필요로 한다. CCTV의 실제 자료 검사는 생성 파일이 없으면 일부를 건너뛰므로 결과의 skip을 확인한다.

```powershell
uv run --locked python -m unittest discover -s scene3d/gis -p 'test_*.py' -v
uv run --locked python -m unittest discover -s scene3d/cctv -p 'test_*.py' -v
uv run --locked python -m unittest discover -s scene3d/vehicles -p 'test_*.py' -v
$tests3d = Get-ChildItem -LiteralPath 'scene3d/gis', 'scene3d/cctv', 'scene3d/vehicles/playground', 'scene3d/integrated', 'scene3d/view', 'scene3d/lighting' -Filter '*.test.mjs' -File
node --test $tests3d.FullName
node tools/js_graph_check.mjs scene3d
uv run --locked ruff check scene3d
```

Node 자식 프로세스가 제한된 환경에서는 지원되는 Node의 `--experimental-test-isolation=none`을 사용할 수 있다. 기존 CI의 3D 회귀 목록에는 새 하위 폴더의 모든 검사가 들어 있지 않으므로 위 검사를 별도로 실행한다. 자동 검사 통과와 브라우저 시연·새 PC 재현·현장 검증은 별개다.

### CCTV ID 목록으로 3D 자동 촬영·사진 등록

통합 화면의 `scene3d/vehicles/playground/main.js`는 `captureRequestedCameras(request, settings)`를 제공한다. GIS가 선정한 **고유 CCTV ID**를 받아 각 지점의 모든 설정 방향을 한 번씩 촬영하고 `/api/v1/photos`에 순서대로 등록한다. 표시 번호로 지점을 추정하거나 3D에서 도착지 반경을 다시 계산하지 않는다. 아직 GIS 요청을 조회하는 HTTP 연결은 없으므로 화면을 열기만 해서는 실행되지 않는다.

| 인자 | 필요한 값 |
|---|---|
| `request` | `capture_request_id`, `context_id`, `scenario_id`, `camera_ids`(GIS 고유 ID 배열) |
| `settings` | `apiBase`, 메모리에서 전달하는 `token`, `configId`, `vehicleProfileId`, `privacyReviewRef` |
| 촬영 전 기대 조건 | `settings.expectedOutcome`, `settings.expectedBasis`, 선택적인 `settings.expectedFreeWidthM`(0 이상 유한값 또는 null), `settings.sceneVersion` |

기대 결과는 기존 분석창과 같은 `normal`·`detour`·`blocked`·`analysis_unavailable` 중 사전에 정한 값이다. 별도로 확인하지 않은 기대 폭을 GIS 폭으로 채우지 않는다. 토큰은 소스·결과 기록에 넣지 않는다. 사진 등록은 기존 multipart PNG·metadata·실험 JSON 형식을 재사용하며 자동 분석 요청은 하지 않는다. 자동 촬영에는 도로 마스크와 PC 폴더 저장을 추가하지 않고, 기존 수동 촬영의 PNG·마스크·JSON 저장은 유지한다.

실행 중에는 장면 편집을 잠그고 진행·중지·재시도·결과 기록 저장을 표시한다. 등록 오류가 나면 같은 PNG·본문·멱등 키로 재시도하며, 고장·지점/도로 대응 실패는 방향별 사유로 남긴다. 중지는 이후 작업을 막으며 이미 보낸 사진의 서버 등록 취소를 뜻하지 않는다. 같은 탭의 최근 20개 요청은 중복 실행을 막지만 새로고침·여러 탭을 포함하는 서버 차원의 중복 방지는 별도다. 상태 조회·중지·재시도는 각각 `automaticCaptureState()`·`stopAutomaticCapture()`·`retryAutomaticCapture({token})`를 사용한다.

2026-10-29 클라우드 Chromium에서 실제 렌더 이미지와 합성 사진 API 응답으로 여러 방향 촬영·재시도·중지·수동 촬영 보존을 확인했다. 실제 서버·DB/S3 등록, GIS 요청 전달·진행 보고, AI·도로 반영은 이 검수에 포함하지 않았다. 현재 실행부와 남은 연결은 MASTER §21-5d를 따른다.

### 원천 데이터 파이프라인

원천 데이터를 처리할 때 실제 자료 폴더를 지정한다. 개발 환경 설치나 기존 웹 확인과는 별도 작업이며, 없는 자료를 빈 폴더로 대신하지 않는다. 아래 경로는 실제 `raw` 상위 폴더로 바꾼다.

PowerShell:

```powershell
$env:FIRE_LANE_DATA = "<raw 상위 폴더 경로>"
Test-Path -LiteralPath $env:FIRE_LANE_DATA
```

Git Bash:

```bash
export FIRE_LANE_DATA="<raw 상위 폴더 경로>"
test -d "$FIRE_LANE_DATA"
```

폴더 존재 확인만으로 입력이 준비된 것은 아니다. [GIS 실행 안내](src/firelane/README.md)와 실제 필요한 입력 파일을 확인한다. 다음 명령은 두 셸에서 공통으로 사용한다.

```
ingest → segments → streetlight → terrain → ortho → publish → 계약 테스트 → 지문 대조
```

```bash
uv run fire-lane --check          # 실행 없이 상태만
uv run fire-lane                  # 입력·덮어쓰기 범위를 확인한 뒤 전체 처리
uv run fire-lane --from segments  # 그 단계부터
uv run fire-lane --only publish
```

★ `uv run` 을 빼면 `command not found` 다. 진입점은 `.venv/bin/fire-lane` 에
설치되고 그 폴더는 PATH 에 없다. `uv sync` 가 editable 로 깔아주지만
**셸에 노출하지는 않는다** — 이것 때문에 파이프라인이 안 돌았고, 그 상태로
`golden.py check` 를 돌려 **통과했다.** 옛 산출물을 옛 지문과 비교한 것이라
아무것도 증명하지 않는다. 가장 위험한 종류의 초록불이다.

전량 재실행 약 285초. **`processed` 를 백업하지 않는 근거가 이 시간이다.**
raw + 코드 + 대장이 있으면 결정론적으로 재생성된다.

**단계를 하나씩 손으로 치지 않는다.** 순서가 중요하고 빠뜨리기 쉽다.

---

## 도구

```bash
uv run python tools/ship.py --fix --push   ★ 내보내기 전 단일 진입점
uv run python tools/tidy.py --yes          로컬 찌꺼기
uv run python tools/pull_data.py --yes     ★ Downloads → norm 한 명령 (아래 참조)
uv run python tools/acquire.py             landing → raw 획득 게이트
uv run python tools/scan_data.py           데이터 레이크 구조 점검
uv run python tools/baseline.py            판정 산출물 봉인 · 실행 간 전이 대조
uv run python tools/golden.py              리팩 전후 산출물 동일 증명
```

### 대조 도구 — 아무것도 안 바꾼다

```bash
uv run python tools/width_fn.py         폭을 함수 w(s) 로 — min 대 통과폭
uv run python tools/jijeok_probe.py     연속지적도(세 번째 계보)로 폭 대조
uv run python tools/jijeok_review.py    갈리는 구간을 정사영상 위에서 판정
uv run python tools/lanes_probe.py      표준노드링크 차로수로 폭 하한 대조
uv run python tools/route_probe.py      소방차 통행 비용으로 경로 — 거리만 대 차량
uv run python tools/clearance_probe.py  최대내접원 방식 (2026-08-22 기각)
uv run python tools/desk_check.py       정사영상 위에 구간·폭 렌더 (책상 대조)
uv run python tools/wmax_audit.py       width_max_m 결손이 판정에 미치는 규모
```

읽고 표를 내거나 페이지를 만들 뿐이라 `golden` 지문에 영향이 없다.
**측정하고 대조한 뒤에 판정을 바꾼다** — `n=7` 로 방법 하나를 기각했다가
근거를 다시 쓴 것이 그 교훈이다(DECISIONS).

---

## 판정의 뼈대

```
TRUCK = 3.0     차량 전폭 2.5 + 미러·조향 여유 0.5
PARK  = 2.0     주차 1대 노면 점유
통행 불가   최대 폭(벽~벽) < 3.0
통행 가능   최소 폭 >= 3.0 + 2 x 2.0 = 7.0      양쪽 주차를 가정한다
```

근거는 소방청 「2025 화재현장 골든타임 확보 종합대책」이고, 기준 차량 제원은
소방청 「소방장비 기본규격」 소방펌프차 KFS-1-0073-2025-00 §3.3 이다.
임계값 정본은 `src/firelane/seg/params.py`, 차량 제원 정본은 `sources.yaml` 의
`vehicle_spec` 이다. 상세는 `MASTER §2-2` · `§3-13`.

★ **축거와 최소회전반경은 공식 규격에 없다.** 내륜차 계산에 그 둘이 필요하므로
지금 값은 추정이며 `wheelbase_verified: false` 가 그 표시다.

### 경로가 둘인 이유

```
route_usage        weight="length"       회랑 산정용. 폭을 모른다
route_vehicle.csv  vehicle.edge_cost()   폭 · 내륜차 · 회전반경 반영
```

`access_corridor()` 는 폭 산출보다 먼저 돌기 때문에 거리만 쓸 수 있다.
★ 그래서 **`route_usage` 는 통행 가능성을 뜻하지 않는다** — 0 초과인 581구간
중 통과 불가가 39, 폭 3.0m 미만이 166이다(2026-10-12 산출).

### 도달 가능성은 개별 판정과 다르다

2026-10-12 재생성한 `web/data/route_vehicle.json`의 로컬 집계다. 공개 배포·실차 통과 검증과 구분한다.

```
차량 비용 passable=0   473 / 1,282   기존 차량 조건·비용 정책상 제외
도달 가능 reachable=1  841 (65.6%)   차단 간선을 뺀 그래프의 양 끝 노드 도달 조건
도달 불가 reachable=0  441 (34.4%)
```

**막힌 구간 하나가 뒤쪽 골목 여러 개를 통째로 끊는다.** 폭 15m 대로라도
진입로가 막히면 소방차가 못 간다.

차량 조건의 차단, 양 끝 노드의 도달 가능성, 지도 정적 `verdict`의 통행 불가
129는 다른 값이다. 폭 미산출 `unknown`도 기존 경로 정책에서는 거리의 2.5배 비용으로
후보에 남으므로, 도달 가능을 현장 통과 확인으로 해석하지 않는다.
출처·계보 한계와 세 수치의 구분은 `MASTER §3-9`가 든다.

---

## 데이터 계층

```
landing      SSD/landing/     다운로드 원본. 규칙 없음. ★ 백업 제외
raw          SSD/raw/         제공기관 10폴더. 절대 수정 안 함
norm         파일명·인코딩·확장자만 통일. 값은 안 바꾼다. 텍스트 14종 이관 완료
interim      탐색·대조 산출물. 대장에 없고 지워도 된다
processed    저장소 안. 4개만 커밋하고 나머지는 재생성
field        실측 원자료. ★ 재생성 불가. raw 와 같은 등급
_quarantine  대장에 없는 파일. 삭제하지 않고 격리
web/data     표출용. 커밋한다. 40MB 상한
scene3d/data/junction-display  GIS와 공유하는 표시 전용 교차부 면의 3D 생성 사본. 커밋한다
data/baseline  ★ 예외. 원본이 소실돼 재생성 불가가 된 산출물만 봉인
```

제공기관 폴더 — `juso` `its` `ngii` `vworld` `safety` `gjcity` `sbiz` `eais` `nsdi` `nfa`.
정본은 `sources.yaml` 의 `layers.raw.providers` 이고 `firelane.providers` 가 읽는다.
**같은 수치지형도라도 원천이 다르면 폴더가 다르다.**

계층 선언의 정본은 `sources.yaml` 의 `layers` 블록이고 경로 해석은
`src/firelane/paths.py` 다. 둘이 어긋나면 `datalog fsck` 가 잡는다.

### 게이트

```bash
uv run python -m firelane.contract        대장 선언 ↔ raw 실물. ingest 앞에 선다
uv run python -m firelane.datalog check   대장 정합성
uv run python -m firelane.datalog fsck    계층 선언 ↔ 실물
```

획득은 여덟 단계인데 **한때 명령이 넷이었다.** 그중 `--prune-landing` 은 `--verify`
없이도 돈다 — 편입이 성공했다는 확인 없이 원본을 지운다. 그것이 소실이다.

```bash
uv run python tools/pull_data.py            관측만
uv run python tools/pull_data.py --yes       이관 → 편입 → 검증 → 사본삭제
                                             → 격리 → 판정 → norm 이관 → 정합
uv run python tools/pull_data.py --yes --all 위 + 파이프라인 + golden
```

★ **삭제는 검증에 매달려 있다.** `③ verify` 가 0 이 아니면 `④` 는 실행되지
않고 landing 원본이 그대로 남는다. 순서를 주석이 아니라 자료구조로 들고 있고
`tests/test_intake_rules.py` 의 `test_prune_needs_verify` 외 다섯이 그것을 강제한다 —
게이트를 뚫는 · None 을 0 으로 읽는 · 통과 경로를 막는 세 방향 전부 본다.

단계별로 손으로 치고 싶으면 `intake.py` · `acquire.py` 를 직접 쓴다.
pull_data 는 그 둘을 부를 뿐 판정을 다시 쓰지 않는다.

`contract.py` 가 보는 것 — 인코딩 · 컬럼 소실 · 건수 · zip 안 레이어 ·
**스코프 안 유효 건수(`scope_min`)**. 마지막 항목이 핵심이다. 소스 교체 때
소화전이 파싱은 되고 스코프에서 전멸해 `OK 0건` 으로 통과한 적이 있다.
조용한 0건이 제일 나쁘다.

**`raw` 를 저장소에 두지 않는다.** 심링크도 쓰지 않는다 — 심링크를 git 이
추적했다가 원본 수 GB 가 두 번 소실된 적이 있다.

---

## 구조

```
sources.yaml              데이터 정본. layers · datasets · outputs · retired
src/contracts/            파트 간 접점. 새 ROI·경로 실행 계약은 미정 (MASTER §19)
  scene_package_draft.json  3D 기반 → 조작 ScenePackage 초안. 합의 전 (DECISIONS §173)
  placement_policy_draft.json  3D 차량 배치 판정 규칙 초안. 합의 전 (DECISIONS §175)
scene3d/                  3D 편집 앱 골격. 합성 시험 장면의 입력 검증·준비 상태·차량 추가·선택·이동·삭제·Undo(시험 조건)
                          폴더·파일 경계는 임시. 백진욱과 합의 전 (PLAN #101)
  core/                   입력 검증·준비 판정·배치 검사·편집 상태·사건 로그. Three.js 없음
  app/                    진입점·주소 해석·화면 문구·편집 도구 연결·오류 복구
  view/                   최소 뷰·모델 로드. VE-B가 오면 교체할 대역
  fixtures/               합성 시험 장면. 실제 구간·치수가 아니다
src/firelane/
  paths.py                경로 정본. FIRE_LANE_DATA 환경변수
  layers.py               계층 선언과 경로를 이름으로 묶는다
  normalize_raw.py        landing → raw 명명규칙 배치
  contract.py             ★ 대장 ↔ 실물 계약 게이트
  pipeline.py             단일 진입점. Step 선언(reads/writes/mutates)
  lineage.py              ★ 계보. 단계별 입출력 지문 대조
  ingest.py               raw → processed
  ngii1k.py               수치지형도 도엽 → 레이어별 gpkg
  ngi.py                  NGI/NDA 리더
  guards.py               방어 정본. 낡은 산출물 격리 · 공간 커버리지
  segments.py             조립부. 계산은 seg/ 가 한다
  seg/
    params.py             임계값 정본. web/config.js 는 표시용 사본
    graph.py              노딩 · 최대성분 · 접근 회랑
    width.py              폭 산출 (WidthEngine)
    geom.py               verdict · _seal · _join · _dirv (폐포 없는 순수 함수)
    roadname.py           도로명 되붙이기 (RoadNameIndex)
    basisno.py            기초구간 → seg_label
    vehicle.py            차량 제원 · 엣지 비용
    report.py             소방서 대조 · 진단 · 산출물 기록
  streetlight.py          가로등 지점 단위 집계
  terrain.py              공개DEM → Terrain-RGB 타일
  ortho.py                항공정사영상 → 배경 타일
  publish_web.py          → web/data
  webmanifest.py          web/data 계보. publish 가 직접 쓴다
  datalog.py              대장 정합성 · 계보 · 영향분석 · 백업 검증
  inventory.py            원본 레이어·속성 인벤토리 → sources.yaml
  sample_design.py        실측 표본 설계. 시드 고정
  segkey.py               seg_uid + 관측점 방위각
  probe.py                좌표계 역추정 · 그래프 위상 진단
  quiet_gdal.py           GDAL 잡음 억제
  krgis/crs.py            한국 좌표계 판별 · 안전 변환
tools/
  ship.py                 ★ 내보내기 전 단일 진입점
  verify.sh               코드가 도는가 — 일괄 검증
  tidy.py                 머지 후 로컬 찌꺼기
  acquire.py              landing → raw 획득 게이트 · sha 대조
  baseline.py             판정 산출물 봉인 · 실행 간 전이 대조
  golden.py               ★ 리팩 전후 산출물 동일 증명. baseline 과 반대 용도
  scan_data.py            데이터 레이크 구조 점검. §7 이 레이크 **밖**도 본다
  docnum_check.py         문서 ↔ 산출물 숫자 · 필드표 대조
  commit_policy.py        산출물 · 일회성 스크립트 · 비밀값 차단
  encoding_check.py       인코딩 · 개행
  web_manifest.py         web/data 계보 검사
  owned_paths.py          ★ CODEOWNERS 를 소유권·검사강도의 정본으로 읽는다
  pr_body_check.py        PR 본문이 템플릿을 실제로 채웠는가
  pr_conflict.py          PR 충돌 이슈 등록·발생/해결 기록 보존. check는 원격 이력 조회만
  docx_check.py           기획서 ↔ 산출물 숫자·폐기 용어 대조
  docx_fix.py             기획서 낡은 숫자·용어 자동 교정 (--write)
  doctor.py               ★ 전 계층 진단 한 명령 — 정체·무결성·백업·할 일
  intake.py               Downloads → landing 게이트 · 대장 미매칭 차단
  pull_data.py            ★ 반입 입구. 여덟 단계. 삭제는 검증에 매달려 있다
  triage.py               받은 더미를 분류한다
  doc_fsck.py             문서끼리 어긋난 데가 있는가 (여덟)
  corner_probe.py         코너 꺾임각·반경 — 회전 가능성 대조
  migrate_names.py        raw 개명 백필 — 실물·sha대장·대장을 원자적으로
  refcheck.py             선언이 가리키는 것이 실재하는가 · --gc
  treecheck.py            ★ 전수 스캔 — 항목이 아니라 트리에서 출발한다
  ledger_stem.py          대장 stem 이관 · 무손실 증명
  ledger_fields.py        대장 별칭 필드 통합
  ledger_schema.py        실물에서 스키마 추출 · --check 드리프트
  render_workflow.py      MASTER §12 → web/workflow.html 자동 생성 (CI 가 배포 때 부른다)
  stage_pages.py          ★ 배포 준비 한 곳 — docs/proposal.docx → web/
  stage_dev_pages.py      검증된 dev 지도 → web/dev/ 허용목록·배너·커밋 기록. 정식 루트 보존
  render_figures.py       ★ 정본 → docs/figures/*.svg · --check 로 낡음 대조
  release_brief.py        ★ 이 PR 이 무엇을 흡수하나 — 판정·계보·대장·계약
  ruleset_check.py        GitHub 룰셋 ↔ 문서 방침 대조 (사람이 주기적으로)
  ledger_feeds.py         feeds 산문 → 소비자 리스트
  serve.py                캐시 없는 개발 서버. --scene3d 는 3D 골격 전용
  wmax_audit.py           width_max_m 결손이 판정에 미치는 규모
  desk_check.py           정사영상 위에 구간·폭 렌더
  docpatch.py             문서 절 단위 멱등 교체 · 표 행 추가
  js_graph_check.mjs      ES 모듈 의존 그래프 · 순환 참조. 인자로 scene3d 도 본다
  web_boot_check.mjs      UI 부팅 경로 점검
     ※ 날짜 붙은 일회성 스크립트는 두지 않는다(MASTER §18-5 R8). CI 가 막는다.
tests/
  test_contract.py        GIS ↔ UI 경계
  test_guards.py          계보 2층 · 격리 · 커버리지 · 저장소 위생
  test_seg_geom.py        verdict 단위
  test_seg_width.py       WidthEngine 단위
  test_seg_roadname.py    RoadNameIndex 단위
  test_static.py          정의되지 않은 이름 (실패 경로의 NameError)
  test_intake_rules.py    명명·스코프·인코딩 규칙 — raw 없이 도는 강제자
  test_reproducibility.py 재현성 규약 강제 · 문서 ↔ 코드 동기화
  test_doc_style.py       문서 문체 · 절 번호 · 어휘
  test_declaration_sync.py ★ 역방향 — 실물이 선언돼 있는가
  test_ownership.py       ★ 미소유 경로가 없는가. CODEOWNERS 전수 검사
  test_docref.py          절 참조 무결성 · 하위 절 번호 유일·연속
  test_workflow_html_sync.py   web/workflow.html ↔ 브랜치·팀·워크플로 대조
  test_pr_conflict.py          충돌 등록·재발·해결 기록·미병합 종료·권한 경계 회귀
  test_pr_conflict_workflow.py 충돌 중 실행·신뢰된 코드·최소 권한·필수 검사 연결
  test_ledger_outputs.py  대장 outputs ↔ 실제 산출물
  test_place_idempotent.py 지점 집계 멱등성
web/
  index.html              뼈대                      공동
  style.css               색·간격·타이포             @marscoolcat
  config.js               색상표·임계값·마커·카메라   공동
  js/                     로직·레이어 73개 모듈      이가연 (경로·사람 검토 연계 우지혜)
  data/                   생성물. 손으로 고치지 않는다
```

---

## 지금 상태

2026-10-19 공유 재생성 기준이다. 교차부 단면 제외·검토 파편 병합 보호에
노드 끝점 형상 정합과 동명파크맨션 누락 연결선·공유 정점 접속 복원 및
추가 검수한 연결도로 3건을 통합했다
(`DECISIONS §127-5·§294`). 앞선 범위 확대와 중심선 위치 보정의 근거는
`DECISIONS §125·§127·§268`에 보존한다.

```
세그먼트     1,290   (동명동 422 + 접근 회랑 + 안전센터 반경 300m)
판정        통행 가능 457 · 판정 보류 235 · 통행 불가 129 · 영상판정 불가 469
도달 가능    877 (68.0%)   119안전센터 기준 reachable=1 · 실제 출동 검증 결과는 아님
총연장       58,470.3m
기준        소방청 2025 골든타임 대책 + 2026-08-06 현장 답사 (통과 하한 3.0m)
대장        `datasets` 54종 · `retired` 10종
web/data    지형 22타일 · 정사영상 1,423타일 포함 (크기는 web_manifest 가 낸다)
```

`영상판정 불가` 469 은 폭 미산출 또는 CCTV 위치 후보·관측 연결 제외에 따른
정적 보류다. 실제 화각·차폐·영상 접근 가능성을 전수 확인한 결과는 아니다.
사유는 `width` 20 · `no_cctv_band` 183 · `no_cctv_thin` 133 · `no_cctv_narrow` 118 ·
`no_cctv_single` 14 · `no_cctv_side_road` 1로 나눠 적는다. 지정 옆길은
지산로52번길의 88.0m 구간 1개이며, 최근접 CCTV 거리 12.4m는 그대로 보존한다(DECISIONS §207).

★ `통행 불가` 129 은 **도면 기반 산출 수**이며 현장 확정 수가 아니다.
`width_max_m` 결손은 77건이고, 이 중 명목폭이 3.0m 이상이거나 없는 것은
70건이다. 결손 70건을 추가 통행 불가 수로 단정하지 않는다.

**폭 값은 아직 미검증이다**(`width_verified: false`, 전건). 레이저 실측 후 바뀐다.
기존 계약 테스트는 현재 필드와 `verdict` 어휘를 검사한다. 새 관측 상태·DB/API 필드의 호환성까지 보장하지는 않으며, 확장 계약과 검증은 PLAN #87에 남긴다.

### 구간 수는 고정값이 아니다

```
641   동명동만 노딩
1,266 접근 회랑 포함
1,101 노드접합 · 산출단위 병합 + 수치지형도 교체   2026-09-09 확대 전
1,278 안전센터 반경 300m 포함                    <!--stale-ok-->
1,281 필문대로289번길 중심선 위치 보정          2026-09-09 기준
1,282 교차부 단면 제외 · 검토 파편 병합 보호     2026-10-12 기준
1,283 노드 끝점 형상 정합                      2026-10-19 단독 재생성
1,284 동명파크맨션 누락 연결선 편입 통합        2026-10-19 1차 통합
1,290 추가 검수한 연결도로 3건 편입             ← 현재 판정 단위
```

노딩 규칙이 바뀌면 `seg_id` 가 전부 밀린다. 외부 참조에는 `seg_uid` 를 쓴다.
중간 단계의 구간 수와 그 사유는 `DECISIONS.md` 가 든다.

## 나는 어느 파트인가

2026-10-11 원격 권한 설정을 각 파트의 단독 담당에 맞췄다. 각자 아래 브랜치에 직접 push하며 다른 파트의 브랜치는 갱신할 수 없다. 기존 관리자 역할과 파일별 CODEOWNERS는 유지한다. 적용 근거는 MASTER §12·DECISIONS §264를 따른다.

| 담당 | 작업 브랜치 | 시작할 내용 |
|---|---|---|
| 우지혜 `marscoolcat` | `part/nav` | 경로 추천·사람 검토와 관련 GIS 화면·API·저장 |
| 이가연 `gayeoniii` | `part/roi` | 사진 분석·폭 추정·차량별 통행 판정과 관련 화면·API·저장 |
| 백진욱 `wlsdnr052475` | `part/3d` | 3D 장면·모델·객체 편집·가상 카메라·실험 이미지 생성 |
| 김재웅 `diyon13` | `part/infra` | PM·일정 관리·인프라·배포 |

파트의 CI는 실패를 알리지만 push의 사전 통과 조건은 아니다. 삭제·강제 push는 계속 막는다. `dev` 통합은 PR과 `contract-shared`·`contract-strict` 통과가 필수이며 `main`의 기존 PR·승인 1명·필수 검사도 유지한다. 관리자에게는 설정 자체를 수정할 권한이 남지만 일반 push 제한의 관리자 우회는 없다. 상세 명령은 MASTER §12가 든다.

각 브랜치는 저장소 전체를 가지며 전용 폴더 복사본이 아니다. 실제 GIS·모델 자료가 필요한 작업은 입력을 별도로 인수한다. Git에 든 웹 산출물만으로 모든 ROI·3D 검증을 끝낼 수 있다고 보지 않는다.

배포된 정식 화면은 넷이다. 개발 검수 지도는 같은 Pages의 `/dev/`로 분리한다.
**서로 링크하지 않는다** — 각각 다른 사람이 다른 이유로 열고, 화면마다
이동 메뉴를 두면 같은 목록이 여러 곳에 산다.
가는 길은 여기 하나다(DECISIONS §99).

```
지도        woongtopia.github.io/fire-lane/
개발 지도   woongtopia.github.io/fire-lane/dev/           contract 성공 dev 커밋
협업 방침    woongtopia.github.io/fire-lane/workflow.html   MASTER §12 생성물
플레이북     woongtopia.github.io/fire-lane/playbook.html   상황별 안내서
기획서       woongtopia.github.io/fire-lane/proposal.html   docs/proposal.docx 를 그대로 그린다
```

Actions에서 **정식 지도 배포**는 `main` 지도, **개발자용 지도 배포**는
`contract` push 검사에 성공한 `dev` 지도를 담당한다. 개발 지도를 보기 위해
지도 코드를 `main`에 먼저 합칠 필요는 없다. 평소 작업 브랜치와 `dev` 통합
절차도 그대로다. `codex/dev-map-action`은 이번 배포 설정 수정용 브랜치다.

개발 URL은 `dev` 대상 PR #182 병합, `github-pages` 환경의 `dev` 허용,
첫 배포가 끝난 뒤 사용할 수 있다. 이후 정식 배포에서도 `/dev/`가 유지되려면
`main` 대상 **배포 설정만의 별도 PR**도 반영해야 한다. 아직 그 설정이 없는
`main`의 기존 배포가 실행되면 `/dev/`가 사라질 수 있다. 정식 배포 완료 후
개발 배포를 연쇄 실행하는 처리는 두지 않는다. 세부 조건은 MASTER §12-7이다.

## 문서는 어디에

머리의 [문서 정본](#문서-정본) 표가 정본이다.
어긋나면 `uv run python tools/doc_fsck.py` 가 운다.

3D 촬영·분석·경로 담당자 간 인계 항목과 시나리오 검증 순서는
[MASTER §21-7b](docs/MASTER.md#21-7b-3d-cctv-분석경로-연동-인계)에 정리했다.
담당자 회신과 실제 기능의 구현·검증 상태를 구분한다.


2026-10-26 로컬 사진 분석 보완: 현장 사진·저장 영상 프레임도 real 데이터셋에서 POST /analysis-jobs로 접수한다. 실패 상세 설명은 GET /analysis-jobs/{id}의 reason_message 및 result.reason_message로 조회한다. 기존 DB 백업·복원 확인 후 alembic upgrade head(d4e5f6a7b8c9)를 적용하고 API를 재빌드한다. 기존 결과의 상세 설명은 소급 추정하지 않아 null이다.
