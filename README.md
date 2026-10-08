# Fire-Lane

동명동 소방차 진입 판정 시스템 · 전남광주통합특별시 동구

```
착수      2026-08-03
기간      4개월
대상      동명동 + 119안전센터 접근 회랑 + 안전센터 반경 300m
```

도로 1,281구간의 GIS 도면 자료에서 통행 폭을 산출해 소방차의 정적 통행 조건을 판정하고,
**판정할 수 없는 이유까지** 지도에 표시한다.

**제품 목적** 동명동 출동을 지원하는 소방관이 골목에 진입하기 전에 차량 조건별 통행 판단 근거와 미확인 구간, 대체 경로를 빠르게 확인하고 판단 이력을 남길 수 있도록 돕는 GIS 기반 의사결정 보조 시스템을 만든다.

현재 개발은 **네비 우지혜 / ROI 이가연 / 3D 백진욱·김재웅**으로 나눈다. 9월 21일 `MD.zip`과 사용자의 노랑 초기 기준 정정을 현재 개발 자료로 반영했다. 전체 팀 합의 완료는 단정하지 않으며 문서에 남은 미정 사항은 PLAN에서 관리한다.

기존 GIS는 **오창준의 GIS 데이터 기반 지도 시각화**와 **우지혜의 UI·사이드바 구현**을 바탕으로 함께 구축했다. 현재 역할은 앞으로의 개발·인수 책임이며, 오창준의 졸업 이후에도 기존 기여 이력을 보존한다. 자세한 기여는 [MASTER §8](docs/MASTER.md#8-역할)에 남긴다.

**개발 흐름** 사진·GIS 기준 폭(실측은 선택 비교) → SegFormer 도로·장애물 구분 → 한 연속 통로의 픽셀 비율을 미터 폭으로 환산 → 주차·소방차 보정과 색상 판정 → GIS 경로 선택·Android 동일 경로 표시다. 사용자 추가 지시에 따라 GIS 폭을 기본 환산 기준으로 사용하며 출처를 표시한다(DECISIONS §170). 차량 유형 분류·대표 제원 조회는 핵심 필수 단계가 아니다.

**현재 구현** GIS·차량비용 Dijkstra 배치와 웹 출발·도착 지정·단일 경로 표시를 유지한다. 사용자 지시로 예전 CV·관측 API와 전용 계약·실행 설정을 현재 트리에서 제거했다(DECISIONS §145). [로컬 사진 분석 화면](web/README.md#로컬-사진-ai-분석)에서 사진을 선택하고 AI 분석 버튼을 누르면 로컬 SegFormer 분할·도로 경계·7개 측정선·연결 마스크 후보와 조건부 GIS 폭 초안을 함께 만든다(DECISIONS §172). 미확인 초안과 사람이 경계·통로를 확인한 기존 두 점·네 점 비교 흐름을 구분하며, 실측 기준은 선택 비교용이다. 차량 제원·GIS 가정 추정은 접힌 별도 참고 실험이다. 실제 같은 통로의 검증·최소 폭·보정·통행 판정·정식 관측 저장과 서비스 통합은 남아 있다. 웹 경로·도로명 호버·Windows JS 검사 수정은 PR #187로 dev `97140a7`에 통합됐다. 요구사항은 [PRD](docs/PRD.md), 실제 상태는 [MASTER](docs/MASTER.md), 미정과 실행 순서는 [PLAN](docs/PLAN.md)을 본다.

**MVP 발표 화면** `/demo.html`은 동명동 전체 도로의 차량 전폭 비교와 일반·소방차 경로 비교를 제공한다. 도면 폭과 표시된 관제 가정을 사용하는 시연이며, 위 로컬 사진 AI 분석 결과를 지도 색상·경로에 자동 반영한 화면은 아니다. 실행 방법은 [웹 안내](web/README.md)를 따른다.

**가연 파트 개발 재개** [진행 기록](docs/ROI_PROGRESS.md)에 진행 범위·보완 항목·다음 작업·회차별 결과를 이어서 남긴다. 개발 전 마지막 기록을 확인하고 작업 후 같은 파일을 갱신한다. 팀의 요구·실행 항목 정본은 아래 문서 체계를 유지한다.

**지도** https://woongtopia.github.io/fire-lane/

---

## 문서 정본

**9월 21일 기획·설계 8개와 파트별 읽기·착수 안내**는 [outputs 안내](outputs/README.md)에 모았다. 사용자 정정과 원문·미정·현재 구현을 구분한다. 이전 파트별 문서는 현재 목록에서 교체하고 Git 이력으로 보존한다.

제품 목적·범위·수용조건은 **PRD**, 남은 실행은 **PLAN**, 검증된 현재 상태는 **MASTER**, 결정 이력은 **DECISIONS**가 든다.

```
PLAN(미래)  →  도래  →  MASTER(현재)  →  회고  →  DECISIONS(과거)
```

| 문서 | 시제 | 담는 것 |
|---|---|---|
| [`docs/PRD.md`](docs/PRD.md) | 제품 요구 | 제품 목적 · 범위 · 최신 요구사항과 수용조건 |
| [`docs/PLAN.md`](docs/PLAN.md) | 미래 | 남은 일 · 미결정 · 담당 공백 |
| [`docs/MASTER.md`](docs/MASTER.md) | 현재 | 판정 · 데이터 · 용어 · UI 계약 · 운영 |
| [`docs/DECISIONS.md`](docs/DECISIONS.md) | 과거 | 왜 그렇게 됐나 (append-only) |
| `docs/proposal.docx` | 이전 검토용 기획서 | 이번 MD 개정 전 상태. 현재 개발 자료는 outputs 목록 |

**한 항목은 한 문서에만 산다.** 두 곳에 있으면 한쪽만 고치는 날이 온다.
남은 일의 정본은 `PLAN §1` 하나다.

PRD는 제품 요구, MASTER는 기존 구현과 운영, PLAN은 미정·남은 작업, DECISIONS는 변경 이유를 관리한다. `docs/proposal.docx`는 이전 검토본이며 이번 MD와 노랑 기준 정정은 반영하지 않았다. 최신 개발 문서는 outputs 목록에서 읽는다.

기존 제출 PDF·PPTX·WBS와 중복 명세는 제거했다. 새 파일 형식으로 재작성한 것으로 보고하지 않는다. 현재 전달 자료와 실행 계약의 관계는 [MASTER §15](docs/MASTER.md#15-대외-산출물)를 따른다.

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

AI는 [AGENTS.md](AGENTS.md)의 시작 흐름에 따라 역할·현재 브랜치·로컬 변경·기존 구현을 확인하고 작은 기능부터 구현·검사한다. 첨부만으로 구현을 시작하거나 문서의 미정 사항을 확정하지 않는다. 첫 기능에 필요한 모델·사진·GIS 원자료가 없으면 해당 입력을 확인하면서 독립 작업을 진행한다. 새 문서의 Three.js·분석·Android 구성은 설계 방향이며 실제 버전·실행 환경·모델·자료는 별도 준비 대상이다.

### GIS와 검사 도구의 Python 개발 환경 준비

PowerShell과 Git Bash 모두 저장소 루트에서 다음 명령을 실행한다.

```powershell
uv lock --check
uv sync --locked --all-extras
git config core.hooksPath .githooks   # 커밋 시점 방어. 클론 후 1회
```

`uv.lock`은 직접·간접 의존성의 정확한 버전과 배포 파일 해시를 기록하는 잠금 파일이다. 팀원이 같은 의존성 기준으로 설치하도록 `pyproject.toml`과 함께 Git으로 공유하며 유지한다. 삭제하거나 손으로 편집하지 않는다. 의존성을 바꿀 때는 uv로 갱신하고 `uv lock --check`로 선언과 잠금의 일치를 확인한다. `--locked`는 잠금 갱신이 필요한 상태에서 설치를 중단하고, `--all-extras`는 현재 GIS와 개발·검사 도구를 함께 설치한다. 예전 CV·API 전용 의존성은 제거했으며 새 ROI·API에 필요한 패키지는 구현할 때 선정한다. 새 3D 앱의 실행 환경까지 준비됐다는 뜻은 아니다.

`uv pip install -e .` 은 쓰지 않는다. `[build-system]` 이 있으므로 위 `uv sync`가
현재 저장소를 editable로 설치한다. 데이터 재생성 없이 기존 웹을 확인할 때는 다음 명령을 쓴다.

```powershell
uv run python tools/serve.py        # 캐시 없는 개발 서버
```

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
지도가 실제로 그려지는지, 판정 색·표지판·미니맵·검색이 눈으로 멀쩡한지는
`tools/serve.py` 로 직접 확인한다.

`index.html` 을 더블클릭하면 안 된다. `file://` 에서는 `fetch()` 가 CORS 로 막힌다.

### 3D 편집 앱 골격 (합성 시험)

이 절은 기본 `scene3d/index.html` 편집기를 설명한다. 별도 로컬 검토 화면과의 구분은 [MASTER §21](docs/MASTER.md#21-3d-로컬-검토-화면)을 따른다. 아래 실제 자료 반입·계약 미합의 설명은 기본 편집기 연결 범위이며, Git 제외 로컬 생성물을 사용하는 별도 검토 화면과 구별한다.

기본 `scene3d/index.html`은 3D 조작 쪽 구현이다. 합성 ScenePackage를 읽어 최소 장면을 그리고 편집 준비 여부와 입력 누락 사유를 보여 준다. 차량 추가는 공통 배치 검사(편집 구역 안, 건물·차량과 겹침·닿음 없음)를 통과할 때만 확정하며, 추가 중에는 놓일 자리를 반투명 차량으로 미리 보여 준다. 놓인 차량은 눌러서 선택하고, 보라색으로 강조된 선택 차량을 끌어 옮긴다. 끄는 동안 옮길 자리와 판정(빨강이면 놓을 수 없음)을 보여 주고, 뗄 때 같은 배치 검사를 통과해야 옮긴다. 거부·취소(Esc) 때는 원래 자리 그대로다. 수치 계산으로 경계 접촉 여부를 확정할 수 없는 배치는 별도 사유(CONTACT_UNCERTAIN)로 차단한다. 명확한 간격·겹침 및 정확히 표현되는 구역 경계 포함은 구분한다. 실제 거리 허용오차 합의와 실제 장면·터치·TC-09 검증은 아직 남아 있다(DECISIONS §185). 선택한 차는 "삭제" 버튼으로 바로 지우며, 확인 대화·키보드 삭제 단축키는 두지 않았다. 사용자 요청으로 후속 단위인 "되돌리기"(Undo)도 연결했다. 같은 페이지에서 성공한 추가·이동·삭제를 최근 순서로 한 건씩 되돌린다. Redo·회전·저장은 아직 없다. 합성 장면의 "편집 준비됨"과 확정 배치는 합성 시험 결과이며 실제 장면 연결·실제 배치 검증·통행 판정·TC-09 통과가 아니다. 장면 계약은 `src/contracts/scene_package_draft.json`, 배치 정책은 `src/contracts/placement_policy_draft.json`의 합의 전 초안이다(DECISIONS §173·DECISIONS §175·DECISIONS §176·DECISIONS §182·DECISIONS §183·DECISIONS §184).

```powershell
uv run python tools/serve.py --scene3d   # http://127.0.0.1:8000/scene3d/?mode=fixture
```

이 모드는 이 PC(127.0.0.1)에서만 열리고 `scene3d/`와 앱이 읽는 계약 초안 두 파일(장면 계약·배치 정책)만 내준다. 계약 폴더에 다른 파일이 생겨도 열지 않는다. Host 헤더가 `127.0.0.1`·`localhost`와 서버 포트가 아니면 421로 거부하고(DNS 리바인딩 방지), 디렉터리 목록은 보여 주지 않는다. 응답에는 `X-Content-Type-Options: nosniff` 등 기본 보안 헤더를 붙인다. Three.js 0.186.0은 jsDelivr CDN에서 고정 버전으로 불러오므로 인터넷 연결이 필요하다. 연결이 없으면 준비 상태 표시는 남지만 3D 화면과 모델 파일 로드는 실패한다. CDN을 쓰는 동안에는 CSP(콘텐츠 보안 정책)를 두지 않았다. 빌드 도구·npm·벤더링 중 어느 방식으로 바꿀지는 백진욱과 합의할 사항이다.

유지보수용 사건 로그는 브라우저 개발자 도구의 콘솔에 `event=edit_ready mode=fixture state=READY ...`처럼 한 줄에 한 사건으로 남는다. 형식과 허용 키는 `scene3d/core/events.js`의 `FIELDS` 한 곳에서 정하며, 목록 밖 키와 문자열·숫자·참거짓이 아닌 값은 버린다. 화면의 이유 문구와 달리 사건 코드와 진단 값만 담는다. 장면 파일에서 온 값은 검증된 형식일 때만 남긴다. 장면 ID는 영문·숫자·`_`·`-`·`.` 형식일 때, 장면 종류는 계약 열거값일 때만 남기며, 지원하지 않는 버전의 원값은 남기지 않는다. 장면 JSON·좌표·URL·화면 문구·오류 메시지 본문은 넣지 않는다.

`?mode=fixture`는 합성 시험 장면만, `?mode=real&scene=<scene3d 기준 경로>`는 실제 장면만 받는다. 모드와 장면 종류가 다르면 편집을 막는다. 경로는 영문·숫자·`_`·`-`·`.` 구간만 받는다. 실제 장면·모델의 보관 위치는 백진욱과 합의 전이며, 출처·이용조건을 확인하기 전에는 실제 자료를 `scene3d/`에 두거나 커밋하지 않는다. 화면의 "장면 고르기"에서 편집 구역 겹침·건물 닿음(추가 거부 확인)·입력 누락·편집 구역 출처 없음·지원하지 않는 버전·모델 파일 없음·장면 파일 없음 사례를 열 수 있다. CCTV 높이·방향·기울기·화각이 없으면 고정 시점만 미준비로 표시하고 편집 준비와 따로 판정한다.

차량을 추가하려면 "추가"를 누른 뒤 지면을 한 번 눌렀다 뗀다. 누른 채 움직이면 원위치로 돌아와 떼더라도 요청으로 받지 않고 추가 모드를 유지한다. 건물·이미 놓인 차량·CCTV 표식을 누르면 그 뒤의 지면을 쓰지 않고 거부한다. 추가 중에는 시점 회전이 잠시 멈추고, Esc나 "추가"를 다시 누르면 취소한다. 차량은 누른 점을 중심으로 편집 구역의 기본 방향(`vehicle_heading`)에 놓인다. 거부되면 이유와 검사별 결과(통과·실패·미실행·검사 안 함)를 보이고 이전 확정 배치를 그대로 둔다. 합성 시험 모드는 배치 정책의 `test_condition`(여유 0m, 닿으면 겹침, 한 편집 구역 안, 도로면 미검사)을 쓴다. 실제 자료 모드는 정책이 합의되지 않아(`agreed`가 null) 추가를 확정하지 않는다. 확정 배치는 메모리에만 있고 새로고침하면 사라진다.

평소 도구는 "선택"이다. 놓인 차량을 한 번 눌렀다 떼면 그 차만 보라색으로 강조되고 "선택한 차량" 칸에 보인다. 다른 차를 누르면 선택이 옮겨 가고, 빈 땅·건물·CCTV 표식·하늘을 누르거나 Esc를 누르면 선택이 풀린다. Esc는 진행 중인 누름도 버리므로, 차를 누른 채 Esc로 선택을 풀고 떼도 다시 선택되지 않는다. 선택하지 않은 차나 빈 곳을 누른 채 끌면 시점만 돈다. 선택은 확정 배치를 바꾸지 않으며 배치 정책이 없어도 된다. 추가를 해도 선택은 그대로이고 새로 놓은 차는 자동으로 선택하지 않는다. 추가 중 Esc나 "선택"을 누르면 추가가 취소된다. 화면 강조와 편집 상태가 어긋나면 선택만 풀고 편집은 계속하며, 강조를 풀지도 못하면 편집을 막는다.

선택한 차량을 지우려면 "삭제"를 누른다. 선택이 없거나 추가·이동 중이면 버튼을 끄고 이유를 보인다. 삭제는 새 배치를 만들지 않으므로 배치 정책이 없어도 된다. 화면에서 해당 차량만 지우고 남은 차량 ID 목록·순서와 강조 해제를 확인한 뒤 메모리의 확정 기록을 지운다. 삭제한 ID는 새 차량에 다시 발급하지 않는다. 화면·선택이 그대로인 실패는 삭제를 거부하고 계속하며, 일부만 바뀌거나 결과를 읽지 못하면 확정 기록을 보존하고 편집을 막는다.

"되돌리기"는 같은 장면·페이지 세션에서 성공한 추가·이동·삭제를 최대 100건까지 보관하고 마지막 한 건부터 취소한다. 선택·미리보기·취소·거부·같은 자리 이동은 이력에 넣지 않는다. 성공하면 선택을 풀고 원래 차량 ID·확정 기록·순서를 복원하되, 새 ID 발급 순서는 되돌리지 않는다. 기존에 확정한 기록의 복원이므로 새 배치 정책 판정은 하지 않으며 통행 가능 검증도 아니다. 추가·이동 중이거나 이력이 없으면 막는다. 화면 ID·순서·위치·방향·강조를 전후로 확인한 뒤에만 확정 기록을 바꾸고 이력 한 건을 지운다. 시작 전 차량 목록·자세는 맞고 선택 강조만 다르면 선택을 풀고 전체 상태를 다시 확인한 뒤 같은 되돌리기를 계속한다(DECISIONS §187). 화면이 그대로인 실패는 같은 작업을 다시 시도할 수 있고, 일부 변경·확인 실패는 확정 기록과 이력을 보존한 채 편집을 막는다. 키보드 단축키·Redo·파일 저장은 없으며 새로고침하면 배치와 이력이 모두 사라진다.

```bash
node --test tests/scene3d_scene_package.test.mjs tests/scene3d_placement.test.mjs tests/scene3d_view_fault.test.mjs tests/scene3d_numeric.test.mjs   # 입력·편집·화면 오류·수치
node tools/js_graph_check.mjs scene3d              # 문법·미해결 import·순환
uv run pytest -q tests/test_serve.py               # 개발 서버 제공 범위
```

CI contract-shared와 `tools/verify.sh`는 앞의 두 검사를 돌리고, 셋째는 전체 pytest에 들어 있다. WebGL 화면은 스크립트가 보지 않으므로 브라우저에서 직접 확인한다.

시점 조작·화면 크기 변경의 그리기 오류도 편집 오류와 같은 복구 경로를 따른다. 진행 중 편집을 취소하고 재그리기에 성공하면 계속할 수 있지만 재그리기도 실패하면 기록을 보존하고 편집을 막는다. 오류 복구 때는 현재 확정 기록으로 차량 목록을 다시 표시한다. 개발 서버의 잘못된 URL은 400으로 거부하고 처리기 밖 예외도 원문 대신 고정 사건만 기록한다. 계약 버전의 로그 값도 허용 형식만 남긴다(DECISIONS §186).

### 3D 로컬 시연 준비

도로·건물 검토, GCTV 가상 시점, 차량 모델과 독립 조작 시험 화면의 실행 안내다. 위의 합성 편집기와 별도 진입점이며 정식 ScenePackage 연결·현장 검증 완료를 뜻하지 않는다. 현재 구현·출처·임시값은 [MASTER §21](docs/MASTER.md#21-3d-로컬-검토-화면), 남은 연결 작업은 [PLAN의 3D 인계 항목](docs/PLAN.md#1-27-3d-로컬-검토와-공동-편집기-연결)을 따른다.

다른 PC에서는 먼저 위의 Python 개발 환경 준비를 완료한다. Python 3.11 이상과 잠금 파일의 의존성, WebGL 지원 브라우저가 필요하다. JavaScript 검사는 Node.js로 실행하며 이번 확인 환경은 Python 3.12.10·Node.js 24.19.0이다. 이는 프로젝트의 Python 최소 기준 변경이 아니다. Three.js 0.186.0은 기존 앱처럼 CDN에서 읽으므로 인터넷 연결이 필요하다.

Git으로 소스·기존 GIS 파생 입력과 시연 자료를 함께 받는다. 사용자 요청으로 건물대장 사본 `scene3d/data/building_ledger.csv`와 아래 생성 파일 4개만 비공개 팀 검토용으로 추적한다. 공개 웹 배포·외부 재배포 허가를 뜻하지 않으며 그 조건은 PLAN #105에 미확인으로 유지한다.

2026-10-07 사용자 요청으로 **통합 화면은 보유 GIS 전체 범위**를 사용한다. 기준 `scene3d/gis/generated/site.json`·`scene3d/cctv/generated/cameras.json`은 보존하고 전체 범위의 `expansion.json`·`camera-expansion.json`을 생성·검증해 도로 1,281개·원본 GIS 건물 5,738동·GCTV 등록 지점 104곳을 연결한다. 개별 GIS·GCTV·독립 차량 시험은 이전 GCTV 1~4의 백서로 구역인 도로 24개·원본 건물 78동·4곳·13방향을 유지한다. 사진 참고 외형 보완·도로 표현·검색·N방향 미리보기·차량 조작·초기 차량 0대와 왼쪽 이동·오른쪽 회전의 최근 개선은 유지한다. 전체란 이 저장소에 있는 GIS 입력의 전체이며 도시 전체나 실제 차도·현장 정밀 재현 완료를 뜻하지 않는다(DECISIONS §215).

이 PC의 기존 백서로·확장 장면·GCTV·차량 파일은 준비되어 있어 서버만 실행하면 된다. 다른 PC의 통합 화면에는 기준 시연 파일과 두 확장 파일이 모두 필요하다. 개별 GIS·GCTV·독립 차량 시험에는 확장 파일이 필요하지 않다. 개발 환경과 필요한 시연 파일을 준비한 뒤 저장소 루트에서 아래 명령을 실행한다. 서버 터미널은 켜 두며 종료는 `Ctrl+C`다.

```powershell
uv run --locked python tools/serve.py --scene3d 8011
```

다음 입력은 기준 장면 또는 보관된 확장 자료를 의도적으로 다시 생성할 때 필요하다. 이미 준비된 화면을 열기만 할 때는 생성 명령을 반복하지 않는다. 빈 파일이나 합성 자료로 대체하지 않는다.

| 입력 | 용도 |
|---|---|
| `data/processed/segments.geojson` | 도로 중심선·ID·기존 최소폭 |
| `web/data/buildings.geojson` | 건물 외곽·기존 층수 |
| `web/data/poi.geojson` | 위치 표제와 건물대장 연결 근거 |
| `web/data/cctv.geojson` | GIS 등록 CCTV 위치 |
| `scene3d/data/building_ledger.csv` | 대장 높이를 연결한 장면의 재생성 입력. 완성된 화면을 보기만 할 때는 읽지 않음 |

```powershell
# 재생성할 때만 실행한다. 기존 생성 파일을 갱신하므로 순서를 지킨다.
uv run --locked python scene3d/gis/build_scene.py --building-ledger scene3d/data/building_ledger.csv
uv run --locked python scene3d/cctv/build_cameras.py
uv run --locked python scene3d/vehicles/build_model.py
uv run --locked python scene3d/vehicles/build_fire_engine.py
```

`--building-ledger`를 생략하면 기존 GIS 층수 기반 높이를 사용하므로 현재 대장 높이가 반영된 화면과 달라진다. CSV는 기존 시연 입력과 같은 1,989행의 원본 사본이며 파일명만 영문으로 정리했다. 열 이름·주소·높이·인코딩·줄바꿈을 변환하지 않는다. 기존 생성 파일에는 당시 원본 파일명과 로컬 경로가 출처 기록으로 남아 있지만 실행 중 그 경로를 열지는 않는다.

기존 시연 출력 4개는 `scene3d/gis/generated/site.json`, `scene3d/cctv/generated/cameras.json`, `scene3d/vehicles/generated/sportage-2020.glb`·`model-info.json`이다. CSV와 이 4개 출력은 `.gitattributes`로 Git의 바이트 변환을 막고 `tools/encoding_check.py`가 정확한 경로·SHA-256을 검사한다. 해시가 다르면 `--fix`에서도 원본을 수정하지 않고 실패한다. 재생성 결과를 다시 커밋할 때는 자료와 연결을 검토한 뒤 보존 해시 기준도 함께 갱신한다. 소방차의 `fire-engine.glb`·`fire-engine-info.json`도 차량 `.gitignore`에서 별도로 허용하며 `test_fire_engine.py`가 생성 결과의 바이트 일치를 검증한다.

GIS를 다시 만들면 실행 시간 때문에 파일 해시도 바뀔 수 있으므로 CCTV도 그다음에 다시 만든다. GIS·CCTV 생성 실패 시 기존 결과가 남아 있어도 새 실행 성공으로 취급하지 않는다. 현재 표시를 그대로 유지하려면 준비된 결과를 불필요하게 재생성하지 않는다. 이 순서는 원천 GIS 파이프라인 전체 실행이 아니다.

아래는 통합 화면에 필요한 두 확장 파일이 없거나 의도적으로 재생성할 때 사용하는 절차다. 이미 준비된 이 PC에서는 반복하지 않는다. 기준 장면·기존 CCTV·GIS 확장의 바이트 해시가 바뀌면 확장 GCTV도 마지막에 다시 생성해야 한다. 두 확장 파일은 Git 제외 로컬 생성물이므로 새 PC에 반드시 존재한다고 가정하지 않는다. 이 생성 명령은 개별 GIS·GCTV·독립 차량 시험의 표시 범위를 바꾸지 않는다.

```powershell
uv run --locked python scene3d/gis/build_expansion.py
uv run --locked python scene3d/cctv/build_camera_expansion.py
```

통합 화면의 도로·건물 확장은 `scene3d/gis/expansion-scope.json`의 `all_available_gis` 선택 모드로 모든 원본 도로 구간과 건물 외곽을 포함한다. 도로·건물의 전체 좌표 범위를 검증하며 과거 지도에서 수동으로 고른 Polygon으로 자르지 않는다. 도로폭은 기존 GIS 값을 사용하고 결측은 새 도로명 CSV나 임의값으로 채우지 않는다. 건물 높이는 기존 건물대장 CSV 연결 규칙을 재사용하고 높이가 없으면 유효한 층수×3.3m, 층수도 없으면 미확인으로 남긴다. 신규 건물에는 조사하지 않은 펜스·담장·개별 창틀·지붕 장식을 추가하지 않는다. 기존 백서로 건물·사진 외관·표시 보정과 GCTV 등록 자료는 유지한다. 확장 파일은 로컬 생성물이며 원본 장면·입력 해시가 바뀌면 다시 생성해야 한다. 개별 GIS·GCTV·독립 차량 시험은 기준 구역을 사용한다.

통합 화면의 확장 GCTV는 보유 GIS 등록 104곳을 연결한다. 기존 GCTV 01~16의 번호·원본 ID를 보존하고 새 88곳을 17~104로 추가한다. 전체 추가 지점의 `display_order`를 생성물에 기록·검증하므로 원본 행 순서로 재정렬해 기존 번호를 바꾸지 않는다. 주소가 없는 지점도 원본 좌표·속성을 보존한다. 실제 설치 높이·방향·기울기·화각은 미확인이고 가상 화면의 시험값과 구분한다. 통합 부팅은 확장 로더를 사용하며 파일 누락·해시 또는 좌표 기준 불일치를 오류로 처리한다. 확장 오류 때 4지점으로 자동 대체하지 않는다. 개별 GIS·GCTV·독립 차량 시험은 확장 파일을 요청하지 않는다(DECISIONS §215).

현재 GCTV 미리보기는 원본 GIS 등록 좌표를 보존하고, 이미 도로 중앙선 위이면 그대로 두며 도로 위에서는 같은 도로의 중앙선으로만 보정한다. 도로 밖이면 가까운 후보 중 넓은 도로를 우선한다. 임시 기준은 최근접 도로 경계와의 거리 차이 5m 이내이면서 경계까지 15m 이내이며, 후보가 없으면 최근접 경계 도로를 사용한다. 모든 방향이 한 위치를 공유하고 교차부·가림 회피를 위한 추가 이동은 하지 않는다. 현장 설치 위치 확정이나 위치 편집 저장의 구현은 아니다. 연결 교차부의 외향 도로 가지마다 한 방향을 만들고 같은 방위라도 다른 가지는 보존하며 4개로 제한하지 않는다. 독립 차량 시험의 기존 4곳에도 같은 원칙을 사용한다(DECISIONS §217).

공용 방향 계산 결과는 통합 화면 104개 지점·280방향이다. 기존 1~16번의 48방향도 유지한다. 과거 279방향·16곳/48방향은 이전 정책·범위의 검사 이력이다. 개별 GCTV·독립 차량 시험의 GCTV 1~4는 4곳·13방향, `2/4/3/4`다. 등록 좌표 고정 방식의 55방향도 과거 이력이며 지점당 방향 수를 네 개로 제한하지 않는다. 통합 미리보기에는 선택한 방향의 임시 위치와 원본 좌표 사이 거리·이유·배치 기준 도로를 표시하고 실제 촬영 범위·가림은 미확인으로 둔다.

통합 화면의 확장 구역에 있는 GCTV 14 옆 DM00935·DM00936은 사용자 지도 측정 범위 9.5~10m의 중간값 9.75m를 시험 표시 폭으로 적용한다. 개별 GIS·GCTV·독립 차량 시험의 GCTV 1~4 구역에는 포함하지 않는다. 서쪽 경계를 기준으로 동쪽 공원 쪽을 넓히는 표시 보정이며 원본 도로선·폭·속성·GIS 생성 JSON은 수정하지 않는다. 도로 표시 보정과 GCTV 임시 관찰점 계산은 별개이며 원본 카메라 등록 좌표는 그대로 둔다. 정식 GIS·실측 통행 폭이 아니며 측정 근거·비교 대상·굴곡 근사 한계와 GIS 확인 항목은 [MASTER §21-2](docs/MASTER.md#21-2-좌표도로-폭자료형)를 따른다.

북쪽 DM03263은 **원래 GIS 폭 9.69m를 유지하고 접속 표시 선형만 보정**한다. 따라서 시험 자료 3개는 지도 측정 폭 보정 2개와 GIS 폭 유지·접속 형상 보정 1개로 구분한다. 후자의 9.69m는 사용자 지도 측정 폭이나 현장 실측값이 아니다. 원본 경로 그래프·도로선·카메라 좌표를 바꾸지 않고 표시 접속점과 선·면만 다룬다. 접속부 형상 보완과 브라우저 검수는 이 설명만으로 완료 처리하지 않는다(DECISIONS §203).

GCTV14 시험 자료는 `scene3d/data/`의 다음 세 파일을 함께 사용한다.

- `gctv14-road-width-review.json`: 수정 정본. 대상 ID, 원본 좌표·폭·해시, 측정 근거·시험값·비교 후보를 담는다.
- `gctv14-road-width-review.generated.js`: 정본에서 생성한 3D 표시 자료. 직접 수정하지 않는다.
- `gctv14-road-width-review.geojson`: GIS에서 별도 레이어로 확인하는 시험 도로면 3개. 경도·위도 순서의 EPSG:4326이며 정식 원본을 덮어쓰지 않는다. `review_kind=width` 2개는 지도 측정 범위 중간값, `connection` 1개는 `width_basis=GIS_MIN_WIDTH_RETAINED`이고 측정 범위는 null이다. 직접 수정하지 않는다.

위의 GIS 확장 파일을 먼저 준비한 뒤, 저장소 루트에서 정본 수정 후 다음 명령으로 표시 JS·GeoJSON을 생성하고 검사한다. `--check`만 실행하면 파일을 수정하지 않는다. 세 파일이 이미 일치하고 정본을 수정하지 않았다면 생성은 반복하지 않는다.

```powershell
uv run --locked python scene3d/gis/build_road_width_review.py
uv run --locked python scene3d/gis/build_road_width_review.py --check
```

시험 보정을 끄려면 정본 JSON의 `enabled`를 `false`로 바꾼 뒤 같은 생성·검사 명령을 실행하고 화면을 새로고침한다. GCTV14 전용 폭·접속 시험 보정만 해제하며 별도의 현실감 접속 표현까지 끄는 기능은 아니다. 원본이 변경되어 ID·선형·폭·해시가 다르면 자동 적용하지 않고 재검토 오류를 낸다. 근거 캡처의 파일명은 정본 `evidence.reference_images`에 기록하며 지도·로드뷰 이미지 자체는 복제하거나 공개하지 않는다.

서버가 이미 8011에서 실행 중이면 중복 실행하지 않는다. 각 담당자는 자기 PC에서 서버를 열며 아래 주소는 인터넷 배포 주소가 아니다. HTML 파일을 직접 더블클릭하지 않는다.

| 화면 | 접속 주소 |
|---|---|
| 도로·건물·GCTV·차량 한 화면에서 조작 | [3D 통합 화면](http://127.0.0.1:8011/scene3d/integrated/) |
| 도로·건물 검토 | [GIS 화면](http://127.0.0.1:8011/scene3d/gis/) |
| GCTV 위치·도로 방향별 가상 시점 | [GCTV 화면](http://127.0.0.1:8011/scene3d/cctv/) |
| 차량 모델 단독 보기 | [차량 미리보기](http://127.0.0.1:8011/scene3d/vehicles/) |
| 실제 자료 위 독립 차량 조작 시험 | [차량 시험 화면](http://127.0.0.1:8011/scene3d/vehicles/playground/) |

별도 CSV 도로 폭원 시험은 사용자 요청으로 폐기했다. `scene3d/road-data-test/`와 해당 실행 안내·검사 목록만 제거하고 원본 CSV·XLSX·GIS와 공용 모듈은 보존했다. 과거 시험 근거는 DECISIONS §211~§214에 남기며 메인 폭의 새 기준으로 사용하지 않는다.

GCTV 화면은 지점·방향 버튼과 `Shift+1~9`로 존재하는 방향을 고른다. 9는 숫자 단축키의 한계이지 방향 수 상한이 아니며, 10번째 이후도 방향 버튼이나 Tab으로 버튼에 이동해 선택한다. 위에서 보기·시험 시야 표시·미리보기 접기/펼치기를 제공한다. 방향 선택은 접힌 미리보기를 펼치며 지점별 마지막 방향을 기억한다. 검색칸·편집 영역·IME 조합 중에는 단축키를 처리하지 않는다. 주소 일부(`224번길`, `162`, `백서로224번길 2`) 또는 명시적인 표시명(`GCTV 03`, `GCTV3-2`)으로 검색하고 `비우기`로 전체 목록을 복원한다. 실제 CCTV 영상이 아닌 가상 시점이다.

GIS·GCTV 검토 화면과 통합 화면에는 자체 생성한 아스팔트·외벽·창문·평지붕 재질과 고정 낮 조명을 적용한다. 현실감 보기에서는 시험 보정을 포함한 표시 도로면의 노출된 양쪽 경계에서 페인트 중심을 0.20m 안쪽으로 옮겨 폭 0.18m의 순백색 선을 그린다. 매우 좁은 표시 띠에서는 이동량을 표시 폭의 1/4 이내로 제한한다. 교차로 내부 이음선·도로 끝의 횡선과 안쪽 이동 후 이웃 도로에 들어가는 페인트 조각은 제외한다. 유효한 표시 폭이 6m 이상인 도로에만 표시 중심선을 따라 폭 0.18m의 노란 단일 실선을 그린다. 정확히 6m도 포함하고 미확인 폭에는 중앙선을 그리지 않는다. `segments`는 표시 면의 경계, `paintSegments`는 안쪽으로 이동·절단된 페인트 중심이므로 서로 바꿔 쓰거나 페인트 두께·이동량을 원본 폭에서 빼지 않는다. 두 선은 실제 노면 도색·연석을 조사한 결과가 아니며 현재 차량의 도로 이탈 검사·실측 폭·통행 판정에는 연결하지 않는다.

현실감 보기의 도로 접속 형상은 공용 `road-junctions.js`로 다듬는다. 지나치게 짧고 넓은 연결 띠의 돌출을 제한하고, 같은 끝점에서 거의 일직선으로 이어지는 도로는 넓은 쪽 끝단을 좁은 쪽 단면에 완만하게 연결한다. 이는 `DISPLAY_ONLY`이며 원본 GIS 폭·선형·출처·GCTV14 시험 보정 자료를 바꾸지 않는다. `자료 색상 보기`에서는 이 추가 접속 형상을 숨기고 접속 보정 전 자료 면·중심선과 기존 높이 색상으로 돌아간다. 상세 조건·검증 한계는 [MASTER §21-2](docs/MASTER.md#21-2-좌표도로-폭자료형)와 DECISIONS §207을 따른다. 창문 간격·조명 방향·중립 바닥은 예시이며 현장 사진·출입구·지붕 형태·보도 경계의 재현이 아니다. 사용자 요청에 따라 투영 그림자는 표시하지 않으며, 나무와 도로 경사도 포함하지 않는다. 외부 거리뷰 사진을 추출하거나 저장하지 않으며 기존 좌표·높이·ID·촬영값은 유지한다. 통합 화면은 GIS 표현 모듈을 재사용하므로 같은 장면의 GCTV 미리보기에도 함께 반영된다. 개별 차량 시험 화면의 기존 표현은 유지한다.

사용자가 제공한 항공사진·거리뷰를 참고한 보완은 현실감 보기에만 표시한다. 서석교회로 대응한 기존 외곽 `34488`을 남쪽 A동 후보 14.93m(대장 4층), 북쪽 B동 후보 6.6m(대장 2층×3.3m)로 나누고, 원래 30m 선별 범위 밖의 동측 GIS 건물 10개와 지붕 색을 보완한다. 교회 개별 동 대응·분할선·건물 명칭 대응·지붕 색은 사진 추정이며 실측 확인이 아니다. `photo-reference-data.js`에 원본 ID·사진/자료 해시·대장 행과 PK를 보존한다. 자료 색상 보기에서는 각 장면의 원래 GIS 건물(개별 GIS·GCTV 78동, 통합 5,738동)로 복원하며, 원본 자료·생성물·차량 배치 판정의 입력은 바꾸지 않는다. 보완 외형은 통합 화면에도 공유되며 개별 차량 시험 화면에는 적용하지 않는다.

후속 로드뷰 22장의 미니맵 초록 부채꼴·간판·주소판을 비교해 교회 A/B동, 코너베이크샵, SALABOUT 후보, 동계천로162 멘지, 백서로223 후보, 교회 남쪽 벽돌 건물, 백서로235 후보의 8개 표시 모형에 외관을 보완했다. 사진에서 보이는 도로 면에 입체 창틀·유리·입구·층간띠·차양·교회 기둥을 붙이고, 교회 흰 울타리·돌기단과 북쪽 초록 울타리·일부 포장면을 추가한다. 대응과 참조 사진 번호·촬영 월은 `roadview-reference.js`에 둔다. 창문 수·세부 치수·울타리 선·포장 범위는 표시용 추정이며, 주차장 울타리 북단은 현재 GIS 도로 폭 띠를 피하도록 짧게 표시한다. 원본 사진을 화면 텍스처로 복사하지 않고 작은 자체 재질과 재질별 병합 도형을 사용한다. 사진에 가려진 다른 건물과 골목 전체의 외관 재현은 포함하지 않는다. `자료 색상 보기`로 외관 부품과 포장·울타리를 함께 숨길 수 있다.

지붕은 로드뷰에 보이는 4동(9493·5290·1587·5297 후보)에 파란 금속판 또는 회색 기와의 단순 우진각·박공 형태를 적용하고, 다른 건물은 평평한 옥상과 낮은 테두리로 표현한다. 교회 B동은 파란 끝선만 보여 경사를 만들지 않는다. `roof-reference.js`에 사진 번호·방향·추정 마루 높이를 남기며, 경사지붕의 0.9~1.45m 추가 높이와 평옥상 테두리 0.18m는 표시용 치수다. 원래 외곽·중정·대장 높이는 그대로 두고 `roof-details.js`가 원본 상단 삼각형 위에 표시 부품을 만들며 자료 모드에서 숨긴다. 기와 곡면·옥탑·설비는 재현하지 않는다.

도로변에 별도로 추가했던 담장 7개 구간은 사용자 요청으로 제거했다. 기존 철제 울타리 3개 구간과 돌기단·포장면·건물 외벽·지붕은 유지한다(DECISIONS §197).

차량 미리보기는 시점 전환·회전·확대·치수 표시를 제공하며 차량 크기·좌표는 편집하지 않는다. 차량의 길이·폭·높이·미러 폭은 단독 미리보기와 배치·통합 화면에서 `7,540 mm`처럼 mm로 표시한다. 모델 파일·GIS 좌표·배치 계산과 이동 거리는 기존 m를 유지한다. 독립 차량 시험 화면에서는 차종을 고른 뒤 `차량 생성·추가` 후 지면 클릭 또는 `도로 중심선에 1대 추가`로 배치한다. 차량을 클릭하거나 목록에서 선택해 드래그하고, `이동` 후 지면 클릭 또는 방향 버튼·방향키로 1m씩 옮길 수 있다. `삭제`·Delete는 선택 차량만 지우고 Esc는 조작을 취소한다. 건물과 GIS 출처 GCTV는 고정이며 차량 배치는 새로고침하면 초기화된다. 겹침 검사는 시험 조건으로, 실제 통행 판정이 아니다.

중형 소방펌프차는 `sources.yaml`의 `nfa_vehicle_spec_2024`에 기록된 소방청 [「주력소방차 제원」 원본 PDF](https://www.nfa.go.kr/board/file/bbs_0000000000000022/643111/FILE_000000000022543/2024090315493838581)(2024-03-04 게시) 1쪽의 대표 치수 **전장 7.54m · 전폭 2.31m · 전고 2.97m**로 만들었다. 2026-09-29 원본 수치와 등록 SHA-256을 대조했다. 제작규격 상한 8.0 × 2.5 × 3.2m와 구분한다. 사이드미러는 만들지 않으며, 원문에 전폭의 미러 포함 범위가 명시되지 않아 미확인으로 표시한다. 특정 소방서 실차의 실측·정밀 외형이 아니며 바퀴·축간거리·장비함·경광등은 단순 표현이다. 모델 근거는 `scene3d/vehicles/fire-engine-profile.json`에 보관한다. 배치·겹침·선택 외곽·되돌리기는 각 차종의 크기를 사용하고, 기존 스포티지의 미러 포함 임시 폭은 그대로 유지한다.

통합 화면은 같은 차량 시험 컨트롤러와 GIS·GCTV 표시를 재사용한다. 처음에는 차량 없이 전체 구간을 보여 주며, 차량은 사용자가 추가 버튼으로 직접 배치한다. 차량 이름을 누르면 선택·확대된다. GCTV는 왼쪽에서 주소 일부 또는 `GCTV 3`처럼 번호로 검색해 지점을 고르고, 미리보기 카드의 방향 버튼이나 `Shift+1~9`로 같은 장면의 가상 시점을 전환한다. 10번째 이후도 버튼과 Tab 탐색으로 선택하며 방향 목록을 아홉 개로 자르지 않는다. 결과는 20곳씩 표시하며 검색·페이지 변경과 카드 접기는 선택한 지점·마지막 방향을 지우지 않는다. 접으면 제목·주소가 남고, 방향을 다시 선택하면 펼쳐진다. 검색창·편집 영역·IME 조합 중에는 방향 단축키가 작동하지 않는다. 장면의 GCTV 이름으로도 지점을 선택할 수 있으며 `전체 구간`으로 돌아갈 수 있다. 카드에는 16:9 가상 화면과 실제 영상 아님 안내, 기본 접힘인 촬영설정·원본 좌표/근거를 표시한다. 카드 내부를 스크롤할 수 있고 왼쪽의 중복 선택·방향·가까이 보기·시야 표시 조작은 제거했다. 기존 개별 화면은 상단 링크로 열 수 있다. 배치는 메모리에서만 유지되며 공식 편집기 연결·실시간 영상·통행 판정·외부 배포는 포함하지 않는다. 통합 화면 회귀 검사는 아래 관련 자동 검사의 PowerShell 명령에 포함된다. 검색·페이지 검사의 합성 500지점은 실제 500지점의 3D 렌더링 성능 검증을 뜻하지 않는다.

통합 미리보기는 왼쪽·위 테두리 또는 왼쪽 위 모서리를 끌어 크기를 조절한다. 크기 슬라이더는 사용하지 않는다. 기본 너비는 480px이며 최소 320px, 좁은 화면에서는 지도 영역 안으로 제한한다. 테두리 더블클릭이나 모서리 버튼의 Enter·Home으로 기본 크기를 복원하고, 모서리에 포커스한 상태에서 방향키는 16px, Shift+방향키는 64px씩 조절한다. 드래그 중 Esc는 이전 크기로 돌린다. 방향 선택과 접기·펼치기는 선택 크기를 유지하고 새로고침하면 초기화한다. 크기 조절은 차량 이동·삭제 단축키와 분리되며 영상 비율·촬영값·본문 스크롤은 바꾸지 않는다.

통합 화면과 독립 차량 시험 화면의 `되돌리기`는 성공한 차량 추가·이동·삭제를 최근 순서로 취소한다. 마지막 차량을 삭제해도 버튼은 남으며, 표시 재질 전환은 차량 이력에 포함하지 않는다. `회전`은 아직 연결 대기 중인 비활성 버튼이다. 이 조작 시험의 Undo는 기존 공용 이력 모듈을 쓰지만 공식 편집기·ScenePackage 연결이나 실제 통행 검증이 완료됐다는 뜻은 아니다.

통합 화면과 독립 차량 시험 화면에서 빈 곳의 왼쪽 드래그는 화면 이동, 오른쪽 드래그는 회전이다. 휠·가운데 드래그의 확대·축소와 차량 자체의 왼쪽 클릭·드래그 선택/이동은 유지한다. 개별 GIS·GCTV 화면과 공식 편집기의 기존 마우스 설정은 바꾸지 않는다(DECISIONS §209).

관련 자동 검사는 다음과 같다. 마지막 차량 Python 검사는 생성 GLB·설명 파일과의 바이트 일치까지 보므로 모델 생성 후 실행한다. GIS Python 실제 입력 검사는 위 입력을 필요로 한다. CCTV의 실제 자료 검사는 생성 파일이 없으면 일부를 건너뛰므로 결과의 skip을 확인한다.

```powershell
uv run --locked python -m unittest discover -s scene3d/gis -p 'test_*.py' -v
uv run --locked python -m unittest discover -s scene3d/cctv -p 'test_*.py' -v
uv run --locked python -m unittest discover -s scene3d/vehicles -p 'test_*.py' -v
$tests3d = Get-ChildItem -LiteralPath 'scene3d/gis', 'scene3d/cctv', 'scene3d/vehicles/playground', 'scene3d/integrated', 'scene3d/view' -Filter '*.test.mjs' -File
node --test $tests3d.FullName
node tools/js_graph_check.mjs scene3d
uv run --locked ruff check scene3d
```

Node 자식 프로세스가 제한된 환경에서는 지원되는 Node의 `--experimental-test-isolation=none`을 사용할 수 있다. 기존 CI의 3D 회귀 목록에는 새 하위 폴더의 모든 검사가 들어 있지 않으므로 위 검사를 별도로 실행한다. 자동 검사 통과와 브라우저 시연·새 PC 재현·현장 검증은 별개다.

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
★ 그래서 **`route_usage` 는 통행 가능성을 뜻하지 않는다** — 0 초과인 580구간
중 통과 불가가 39, 폭 3.0m 미만이 167이다(2026-09-09 산출).

### 도달 가능성은 개별 판정과 다르다

2026-09-10 직접 확인한 `web/data/route_vehicle.json`의 배포 스냅샷 집계다. 웹 manifest 생성 시각은 2026-09-10T09:27:22+09:00이다.

```
차량 비용 passable=0   474 / 1,281   폭 · 내륜차 · 회전반경까지 넣으면 못 지나간다
도달 가능 reachable=1  834 (65.1%)   안전센터에서 막힌 길 없이 갈 수 있다
도달 불가 reachable=0  447 (34.9%)
```

**막힌 구간 하나가 뒤쪽 골목 여러 개를 통째로 끊는다.** 폭 15m 대로라도
진입로가 막히면 소방차가 못 간다.

차량 조건의 차단, 양 끝 노드의 도달 가능성, 지도 정적 `verdict`의 통행 불가
129는 다른 값이다. 현재 지도는 차량비용 파일을 아직 소비하지 않는다.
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
  test_ledger_outputs.py  대장 outputs ↔ 실제 산출물
  test_place_idempotent.py 지점 집계 멱등성
web/
  index.html              뼈대                      공동
  style.css               색·간격·타이포             @marscoolcat
  config.js               색상표·임계값·마커·카메라   공동
  js/                     로직·레이어 48개 모듈      이가연 (경로·내비 연계 우지혜)
  data/                   생성물. 손으로 고치지 않는다
```

---

## 지금 상태

2026-09-09 재생성 기준이다. 안전센터 반경 300m를 판정 범위에 포함해 기존
1,101구간을 모두 유지하고 177구간을 추가했다. 건물 폭 측정 범위 확대로 기존
64구간의 판정도 달라졌다. 변경 근거와 검수 결과는 `DECISIONS §125`가 든다.

```
세그먼트     1,281   (동명동 416 + 접근 회랑 + 안전센터 반경 300m)
판정        통행 가능 465 · 판정 보류 240 · 통행 불가 129 · 영상판정 불가 447
도달 가능    834 (65.1%)   119안전센터 기준 reachable=1 · 실제 출동 검증 결과는 아님
총연장       58,308.7m
기준        소방청 2025 골든타임 대책 + 2026-08-06 현장 답사 (통과 하한 3.0m)
대장        `datasets` 54종 · `retired` 10종
web/data    지형 22타일 · 정사영상 1,423타일 포함 (크기는 web_manifest 가 낸다)
```

`영상판정 불가` 447 은 CCTV 위치 25m 후보 밖이라는 뜻이며, 실제 화각·차폐·
영상 접근 가능성을 확인한 결과는 아니다. 이 중 폭 미산출 사유는 0 이다.
사유는 `no_cctv_band` 183 · `no_cctv_thin` 133 · `no_cctv_narrow` 118 ·
`no_cctv_single` 13 넷으로 갈라 적는다.

★ `통행 불가` 129 은 **도면 기반 산출 수**이며 현장 확정 수가 아니다.
`width_max_m` 결손은 55건이고, 이 중 명목폭이 3.0m 이상이거나 없는 것은
52건이다. 결손 52건을 추가 통행 불가 수로 단정하지 않는다.

**폭 값은 아직 미검증이다**(`width_verified: false`, 전건). 레이저 실측 후 바뀐다.
기존 계약 테스트는 현재 필드와 `verdict` 어휘를 검사한다. 새 관측 상태·DB/API 필드의 호환성까지 보장하지는 않으며, 확장 계약과 검증은 PLAN #87에 남긴다.

### 구간 수는 고정값이 아니다

```
641   동명동만 노딩
1,266 접근 회랑 포함
1,101 노드접합 · 산출단위 병합 + 수치지형도 교체   2026-09-09 확대 전
1,278 안전센터 반경 300m 포함                    <!--stale-ok-->
1,281 필문대로289번길 중심선 위치 보정          ← 현재 판정 단위
```

노딩 규칙이 바뀌면 `seg_id` 가 전부 밀린다. 외부 참조에는 `seg_uid` 를 쓴다.
중간 단계의 구간 수와 그 사유는 `DECISIONS.md` 가 든다.

## 나는 어느 파트인가

역할과 작업 브랜치는 아래와 같다. 문서 사용자 검토와 main 릴리즈, main→dev 동기화를 마쳤다. nav·roi·3d 세 브랜치를 동기화한 dev의 같은 커밋에서 생성했다. 사용자 지시로 기존 `part/gis`·`part/route`·`part/cv`·`part/infra`를 정리했다. 예전 infra 커밋은 dev에 추가 통합하지 않았고 로컬 미커밋 파일은 stash에 보존했다. 적용 내역은 MASTER §12-1a가 든다.

| 담당 | 작업 브랜치 | 시작할 내용 |
|---|---|---|
| 우지혜 | `part/nav` | 공통 경로·비교·동일 경로 내비 |
| 이가연 | `part/roi` | ROI·폭 분석·차량별 판정·관제 GIS |
| 백진욱·김재웅 | `part/3d` | 장면·모델·카메라와 객체 편집을 같은 앱에서 연결 |

nav·roi는 직접 push를 허용하고 강제 push·삭제 방지는 유지한다. 3d는 PR 필수·승인 0명·공통 검사를 유지한다. dev·main 보호도 유지한다. 상세 명령은 MASTER §12가 든다.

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
