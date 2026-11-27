# FireLane

동명동 골목에 소방차가 들어갈 수 있는지 판단을 돕는 학생 프로젝트.

CCTV 사진(현장 사진·3D 가상 촬영)을 AI로 분석해 도로의 남은 통행 폭을 재고,
GIS 지도에 도로 상태(초록·노랑·빨강·회색)와 근거 사진을 표시한다.
통행이 어려운 구간을 피하는 경로를 추천하고, 관제자가 판단을 바꾸면 경로를 다시 계산한다.
판정할 수 없는 구간은 미확인 사유와 함께 남긴다.

**흐름:** 출발지·신고 지점·차량 선택 → 필요한 CCTV 사진 촬영·분석 → 도로 상태·추천 경로·근거 사진 확인 → 관제자 판단·경로 재계산.

2026년 11월 개발을 마치고 12월 9일 최종 발표를 준비하고 있다.
실제 CCTV 수신·차량 내비 연동은 후속 범위이며, 표시 결과는 현장 통과를 보증하지 않는다.

## 바로 보기

| 목적 | 열기 |
|---|---|
| 서비스 (운영) | [firelane.co.kr](https://firelane.co.kr/) — main 릴리스를 AWS ECS에 배포한 화면 |
| 정적 지도 | [GitHub Pages 지도](https://woongtopia.github.io/fire-lane/) · [개발 지도](https://woongtopia.github.io/fire-lane/dev/) |
| 협업 절차 | [협업 방침](https://woongtopia.github.io/fire-lane/workflow.html) · [상황별 플레이북](https://woongtopia.github.io/fire-lane/playbook.html) |

GitHub Pages 지도는 정적 화면이라 사진 AI 분석과 DB·API 기능은 돌지 않는다.
[배포 기준](docs/MASTER.md#12-7-자동으로-도는-것)과 [웹 실행 안내](web/README.md#실행)를 참고한다.

## 구성

| 영역 | 하는 일 | 사용 기술 |
|---|---|---|
| GIS·경로 | 도로 상태 표시, 출발·도착·차량 선택, 안전 경로 추천(초록 1·노랑 2·회색 5, 빨강 제외) | MapLibre GL JS · [웹 안내](web/README.md) |
| 사진 AI | 사진에서 도로 영역을 나누고 GIS 기준 폭으로 환산해 남은 폭을 잼 | SegFormer · [사진 분석](web/README.md#사진-등록과-로컬-저장) |
| 3D 가상환경 | 동명동 장면·장애물 배치·가상 CCTV 촬영으로 같은 기능을 반복 검증 | Three.js · [3D 안내](scene3d/README.md) |
| 공통 API·DB | 사진 등록·분석·도로 상태·경로·관제자 판단 저장 | FastAPI · PostgreSQL · S3 · [API 안내](infra/api/README.md) |
| 배포 | dev는 EC2(Docker Compose)에 자동 배포, main 릴리스 태그는 ECS에 배포 | Terraform · GitHub Actions · [배포 기록](docs/MASTER.md#12-8-배포) |

## 검증 결과 (KPI)

| 지표 | 목표 | 최근 측정 | 기록 |
|---|---|---|---|
| 응답시간 (서버 접수 → 회차 종료) | 10초 이내 | 처음 10회차 평균 5.10초(4.05~8.68초) | EXP-20261123-11 |
| 경로 추천 성공률 | 90% 이상 | 20/20 (100%) — 측정 범위 안 승용차 배치 | EXP-20261124-04 |
| 폭 일치율 (현장 실측) | 90% 이상 | 평균 96.1% (현장 사진 6장, 장면별 91.5~99.5%) | [EXP-20261120-09](data/field/experiments/EXP-20261120-09/inputs.md) |

2026-11-20 현장에서 줄자로 잰 실제 통행 폭과, 같은 장면 사진으로 AI가 계산한 폭(0.3m 차감 전)을 비교했다.
일치율은 100% − |오차율|이며, 오차율은 (계산값 − 실측 통행 폭) ÷ 실측 통행 폭이다.

| 장소 | 사진 | 실측 전체 폭(m) | 실측 통행 폭(m) | 계산값(m) | 오차(m) | 오차율 |
|---|---|---:|---:|---:|---:|---:|
| 동명로14번길 | 1번 대기 10초 | 4.56 | 2.30 | 2.29 | −0.01 | −0.5% |
| 백서로224번길 | IMG_4755 | 4.40 | 2.50 | 2.48 | −0.02 | −0.9% |
| 3번 도로 | 3번 대기 5초 | 4.56 | 2.30 | 2.25 | −0.05 | −2.0% |
| 백서로224번길 | IMG_4754 | 4.40 | 2.50 | 2.38 | −0.12 | −4.8% |
| 장동로43번길 | IMG_4778 | 4.38 | 2.68 | 2.50 | −0.18 | −6.6% |
| 동계천로 | 4번 대기 5초 | 5.02 | 3.17 | 2.90 | −0.27 | −8.5% |
| **평균** | | | | | **−0.11** | **−3.9%** |

6장 모두 AI가 실제보다 조금 좁게 쟀다. 좁게 재는 쪽은 통행 가능을 과하게 판정하지 않는 방향이다.
가상환경(3D) 수치는 현실 성능으로 주장하지 않는다. 측정 방법과 한계는 [검증 계획서](outputs/07_검증계획서.md)에 있다.

## 빠른 시작

**GIS 화면을 로컬에서 확인하는 순서**다. Git·Python 3.12·uv를 준비하고,
저장소를 받은 뒤 루트 폴더에서 실행한다. PowerShell과 Git Bash에서 같은 명령을 사용한다.

```powershell
uv lock --check
uv sync --locked --all-extras
git config core.hooksPath .githooks
uv run python tools/serve.py
```

브라우저에서 [로컬 지도](http://127.0.0.1:8000/)를 연다.
파일을 직접 더블클릭하지 않고 개발 서버로 접속한다.

이 단계는 웹 확인용이다. AI 모델·원천 데이터·DB·토큰은 필요한 기능에 맞춰 별도로 준비한다.
잠금 파일·설치 조건은 [개발 환경 준비](docs/MASTER.md#14-1-받자마자-한-번),
사진 AI는 [웹 안내](web/README.md#로컬-사진-ai-실행),
DB→API→웹 연결은 [로컬 시연 순서](infra/api/DETAILS.md#로컬-시연-순서db--api--웹--분석-작업자)를 따른다.

## 필요한 문서 찾기

| 하려는 일 | 읽을 곳 |
|---|---|
| 프로젝트 이해 | [기획·설계 문서 목록](outputs/README.md#현재-문서-9개) · [파트별 읽는 순서](outputs/README.md#파트별-읽는-순서) |
| 제품 목적·범위·완료 조건 확인 | [PRD](docs/PRD.md) |
| GIS·사진 AI 실행·화면 수정 | [웹 안내](web/README.md) |
| API·DB·Docker·배포 준비 | [공통 API 실행 안내](infra/api/README.md) |
| 파트 간 주소·ID·토큰·호출 순서 확인 | [CONNECT](docs/CONNECT.md) · [API 명세](outputs/09_API명세서.md) |
| 3D 시연·촬영·자료 재생성 | [3D 실행 안내](scene3d/README.md) |
| 원천 데이터 처리·대장 등록 | [데이터 파이프라인 안내](src/firelane/README.md) · [데이터 대장](sources.yaml) |
| 현재 코드·판정·운영 확인 | [MASTER](docs/MASTER.md) · [상세 파일 구조](docs/MASTER.md#5-4-저장소-구조) |
| 남은 일·진행 상황 확인 | [PLAN](docs/PLAN.md) · [GitHub 이슈](https://github.com/woongtopia/fire-lane/issues) |
| 결정 이유·변경 이력 확인 | [DECISIONS](docs/DECISIONS.md) |
| 수정 후 검사·PR 준비 | [검사 방법](docs/MASTER.md#14-4-검사) · [Git·PR 협업](docs/MASTER.md#12-협업) |
| AI 도구에 구현 요청 | [공통 작업 지침](AGENTS.md) · [첫 작업 안내](docs/MASTER.md#14-1-받자마자-한-번) |

## 팀과 기여

| 담당 | 역할 | 작업 브랜치 |
|---|---|---|
| 이가연 | 사진 분석·통행 판정과 관련 화면·API·저장 | `part/roi` |
| 우지혜 | 경로 추천·사람 검토와 관련 화면·API·저장 | `part/nav` |
| 백진욱 | 3D 장면·가상 촬영·실험 환경 | `part/3d` |
| 김재웅 | PM·일정 관리·인프라·배포 | `part/infra` |

기존 GIS는 오창준의 GIS 데이터·지도 시각화와 우지혜의 UI·사이드바 구현을 바탕으로 함께 구축했다.
현재 담당과 기존 기여 이력은 [MASTER 역할](docs/MASTER.md#8-역할)에 보존한다.
파일별 리뷰 담당은 [CODEOWNERS](.github/CODEOWNERS), 브랜치 운영은 [협업 절차](docs/MASTER.md#12-협업)를 따른다.

## 데이터 출처와 이용

도로·건물·항공사진 등 공공데이터의 출처와 처리 내역은 [데이터 대장](sources.yaml)에 있다.
화면의 현장 사진은 팀원이 촬영했으며 번호판과 얼굴을 가린 사본만 넣었다.
이 저장소는 프로젝트 결과를 보여 주기 위해 공개하며, 별도 라이선스를 두지 않는다.
