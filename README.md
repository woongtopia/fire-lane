# FireLane

동명동 소방차 진입 판단을 돕는 학생 프로젝트.

현장·가상 사진과 GIS 데이터를 활용해 도로의 통행 조건과 근거를 지도에 표시하고,
통행이 어려운 구간을 피하는 경로를 검토하도록 개발하고 있다.
판정할 수 없는 구간에는 미확인 사유를 남긴다.

**목표 흐름:** 출발지·신고 지점·차량 선택 → 필요한 사진 분석 → 도로 상태·추천 경로·근거 사진 확인 → 관제자 판단·경로 재계산.

현재 발표 범위와 후속 기능은 [PRD의 단계별 범위](docs/PRD.md#22-단계별-범위),
최종 화면 흐름은 [관제 화면 요구](docs/PRD.md#final-control-screen)를 따른다.
실제 CCTV 수신·차량 내비 연동은 후속이며, 표시 결과는 현장 통과를 보증하지 않는다.

## 화면 보기

| 목적 | 열기 |
|---|---|
| 운영 관제 지도 | [FireLane 열기](https://firelane.co.kr/) |
| 정적 지도 보기 | [main 지도](https://woongtopia.github.io/fire-lane/) · [dev 지도](https://woongtopia.github.io/fire-lane/dev/) |
| 협업 절차 확인 | [협업 방침](https://woongtopia.github.io/fire-lane/workflow.html) · [상황별 플레이북](https://woongtopia.github.io/fire-lane/playbook.html) |
| 기존 기획 검토본 확인 | [기획서 화면](https://woongtopia.github.io/fire-lane/proposal.html) — 최신 요구는 PRD·outputs 참고 |

GitHub Pages는 `main`과 `dev`의 정적 지도를 제공한다. 사진 분석과 공통 API를 사용하는 관제 흐름은 운영 관제 지도에서 확인한다.
[배포 기준](docs/MASTER.md#12-7-자동으로-도는-것)과 [웹 실행 안내](web/README.md#실행)를 확인한다.

## 현재 개발 상태

| 영역 | 구현·확인 범위와 남은 일 |
|---|---|
| GIS·경로 | 출발·도착·차량에 맞는 GIS 안전 경로 하나와 실제 거리를 표시한다. 이번 신고의 통행 판단을 서버에 저장해 경로를 다시 계산하고, 같은 신고 링크에서 판단을 복원한다. [화면 동작](web/README.md#실행) |
| 사진 AI | CCTV 사진 등록·로컬 저장과 공통 API의 사진 조회·분석을 연결. [사진 등록과 실행](web/README.md#사진-등록과-로컬-저장) |
| 3D | 작업별 편집 도구, 시나리오 파일·서버 보관함, 요청 CCTV 방향별 촬영·사진 등록. [실행·검증 범위](scene3d/README.md) |
| 공통 API | 사진 등록·조회·분석 접수·결과 조회 기반. 3D·GIS의 전체 연결은 [통합 작업 #342](https://github.com/woongtopia/fire-lane/issues/342)에서 확인. [실행 안내](infra/api/README.md) |
| EC2 배포 | 2026-11-10 dev `b43ad672`·DB `e7c41a9d3b52`의 수동 반영·자동 재검증과 화면·API 조회 확인. 실제 촬영→AI→경로 전체 흐름은 미검증. [배포 기록](docs/MASTER.md#12-8-배포) |

구현, 테스트 통과, 전체 연결, 현장 검증과 KPI 달성은 구분한다.
상세 현황·수치·한계는 [MASTER](docs/MASTER.md), 남은 작업은 [PLAN](docs/PLAN.md)과 관련 이슈를 따른다.

## 빠른 시작

**기존 GIS 화면을 로컬에서 확인하는 순서**다. Git·Python 3.12·uv를 준비하고,
저장소를 받은 뒤 루트 폴더에서 실행한다. PowerShell과 Git Bash에서 같은 명령을 사용한다.

```powershell
uv lock --check
uv sync --locked --all-extras
git config core.hooksPath .githooks
uv run python tools/serve.py
```

개발 서버를 실행한 PC의 브라우저에서 `http://127.0.0.1:8000/`을 열면 GIS 지도가 표시된다.

이 단계는 웹 확인용이다. AI 모델·원천 데이터·DB·토큰은 필요한 기능에 맞춰 별도로 준비한다.
설치 조건은 [개발 환경 준비](docs/MASTER.md#14-1-받자마자-한-번)에서, 사진 AI 설정은 [웹 안내](web/README.md#로컬-사진-ai-실행)에서 확인한다.
지도와 공통 API를 함께 쓰려면 [로컬 시연 순서](infra/api/README.md#로컬-시연-순서db--api--웹--분석-작업자)에 따라 Docker Compose를 실행한 뒤 `http://127.0.0.1:8080/`을 연다.

## 필요한 문서 찾기

| 하려는 일 | 읽을 곳 |
|---|---|
| 프로젝트·담당 파트 이해 | [기획·설계 문서 목록](outputs/README.md#현재-문서-9개) · [파트별 읽는 순서](outputs/README.md#파트별-읽는-순서) |
| 제품 목적·범위·완료 조건 확인 | [PRD](docs/PRD.md) |
| GIS·사진 AI 실행·화면 수정 | [웹 안내](web/README.md) |
| API·DB·Docker·EC2 준비 | [공통 API 실행 안내](infra/api/README.md) |
| 파트 간 주소·ID·토큰·호출 순서 확인 | [CONNECT](docs/CONNECT.md) · [API 명세](outputs/09_API명세서.md) |
| 3D 시연·촬영·자료 재생성 | [3D 실행 안내](scene3d/README.md) |
| 원천 데이터 처리·대장 등록 | [데이터 파이프라인 안내](src/firelane/README.md) · [데이터 대장](sources.yaml) |
| 현재 코드·판정·운영 확인 | [MASTER](docs/MASTER.md) · [상세 파일 구조](docs/MASTER.md#5-4-저장소-구조) |
| 남은 일·진행 상황 확인 | [PLAN](docs/PLAN.md) · [GitHub 이슈](https://github.com/woongtopia/fire-lane/issues) · [FireLane 일정](https://github.com/orgs/woongtopia/projects/1) |
| 결정 이유·변경 이력 확인 | [DECISIONS](docs/DECISIONS.md) |
| 수정 후 검사·PR 준비 | [검사 방법](docs/MASTER.md#14-4-검사) · [Git·PR 협업](docs/MASTER.md#12-협업) |
| AI 도구에 구현 요청 | [공통 작업 지침](AGENTS.md) · [첫 작업 안내](docs/MASTER.md#14-1-받자마자-한-번) |

## 팀과 기여

| 담당 | 현재 역할 | 작업 브랜치 |
|---|---|---|
| 김재웅 | PM·일정 관리·인프라·배포 | `part/infra` |
| 백진욱 | 3D 장면·가상 촬영·실험 환경 | `part/3d` |
| 우지혜 | 경로 추천·사람 검토와 관련 화면·API·저장 | `part/nav` |
| 이가연 | 사진 분석·통행 판정과 관련 화면·API·저장 | `part/roi` |

기존 GIS는 오창준의 GIS 데이터·지도 시각화와 우지혜의 UI·사이드바 구현을 바탕으로 함께 구축했다.
현재 담당과 기존 기여 이력은 [MASTER 역할](docs/MASTER.md#8-역할)에 보존한다.
파일별 리뷰 담당은 [CODEOWNERS](.github/CODEOWNERS), 브랜치 운영은 [협업 절차](docs/MASTER.md#12-협업)를 따른다.
