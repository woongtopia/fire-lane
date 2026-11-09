---
name: firelane-web-check
description: FireLane 웹 화면(GIS 지도 web/, 3D scene3d/)을 개발 서버로 띄우고 브라우저·테스트로 확인하는 절차. "화면 띄워 줘", "지도 확인해 줘", "3D 열어 줘", "서버 켜 줘", "바꾼 거 화면에서 되는지 봐 줘", "지도가 안 나와", "3D가 시작 안 돼", PR 로컬 리뷰에서 화면 실행처럼 web/·scene3d/·tools/serve.py를 실제로 실행해 봐야 할 때 사용한다. web/·scene3d/ 파일을 고친 뒤 동작 확인이 필요하면 사용자가 스킬을 말하지 않아도 사용한다.
---

# FireLane 화면 실행·확인

FireLane 화면은 목적마다 띄우는 방법이 다르고, 빠뜨린 조건은 화면을 연 뒤에야 드러난다.
이 절차는 실행 방법을 매번 새로 조립하지 않고, 같은 순서로 띄우고 같은 형식으로 보고하기 위한 것이다.
명령의 세부 옵션은 아래에 적은 README 절이 정본이다. 이 파일과 README가 다르면 README를 따르고 이 파일을 고친다.

## 1. 목적 고르기

| 확인할 것 | 실행 | 열 주소 | 자세한 곳 |
|---|---|---|---|
| 지도 화면(패널·경로·도로색·사진창) | `uv run --no-sync python tools/serve.py 8000 --host 127.0.0.1` | `http://127.0.0.1:8000/` | `web/README.md` 「실행」 |
| 지도 + 로컬 사진 AI 폭 | 위와 같은 서버에 `FIRE_LANE_SEGMENT_PYTHON`(필요하면 `FIRE_LANE_SEGFORMER_MODEL`·`FIRE_LANE_NODE`)을 지정 | 같음 | `web/README.md` 「로컬 사진 AI 실행」 |
| 지도 + 공통 DB 사진 API | `tools/serve.py 8010 --host 127.0.0.1 --photo-api-token-file .secrets/clients/<토큰 ID>.token --photo-api-port 8001 --photo-api-dataset simulation` | `http://127.0.0.1:8010/` | `web/README.md` 「선택 실행: 공통 DB 사진 API」 |
| 3D 통합 화면·가상 촬영 | `uv run --locked python tools/serve.py --scene3d 8011` | `http://127.0.0.1:8011/scene3d/integrated/` | `scene3d/README.md` 「3D 로컬 시연 준비」 |
| 3D 합성 편집기 | `uv run python tools/serve.py --scene3d` | `http://127.0.0.1:8000/scene3d/?mode=fixture` | `scene3d/README.md` 「3D 편집 앱 골격」 |
| 화면과 공통 API를 한 주소에서(8080) | Docker Compose. DB·마이그레이션 단계가 섞여 있다 | `http://127.0.0.1:8080/` | `infra/api/README.md` 「로컬 시연 순서」 |

- 바꾼 파일이 `web/`이면 지도, `scene3d/`면 3D부터 띄운다. 둘 다 바꿨으면 둘 다 확인한다.
- 사진 AI·공통 API가 필요 없는 확인이면 가장 단순한 첫 줄로 띄운다. 조건을 늘릴수록 실패 원인이 섞인다.
- 8080 구성은 이미 떠 있는지 확인만 한다. 새로 띄우거나 DB 단계(백업·`alembic upgrade`·`db_load_roads --apply`)를 실행하는 것은 사용자에게 먼저 묻는다. 화면 확인만을 위해 DB를 바꾸지 않는다.

## 2. 띄우기 전 확인

빠뜨리면 늦게 드러나는 것들이다. 해당하는 것만 본다.

- **작업 폴더**: `git branch --show-current`와 `git rev-parse --short HEAD`를 적어 둔다. worktree에서 띄우면 그 폴더의 코드가 실행된다.
- **포트**: 같은 포트에 서버가 있으면 `serve.py`가 새로 시작하지 않고 기존 서버가 같은 폴더·모드·코드인지 알려 준다. 그 메시지를 그대로 읽는다. 기존 서버는 사용자나 다른 도구의 것일 수 있으니 끄지 말고 다른 빈 포트를 쓴다.
- **사진 AI**: `FIRE_LANE_SEGMENT_PYTHON`이 AI 패키지를 설치한 Python 실행 파일을 가리키는지 확인한다(`Test-Path`). 지정하지 않으면 Windows의 `py -3.12`를 쓴다. 이때도 `GET /api/local-segmentation/status`는 "준비됐어요"로 나올 수 있지만, 그 Python에 AI 패키지가 없으면 `GET /api/road-widths`의 사진별 `status`가 `failed`가 된다(2026-11-05 확인). 준비 응답이 아니라 사진별 결과로 판단한다.
- **토큰**: 파일이 있는지만 확인한다(`Test-Path .secrets/clients/<토큰 ID>.token`). 내용은 열거나 출력하지 않는다. 토큰은 사람별로 다르므로 어느 ID를 쓸지 모르면 사용자에게 묻는다.
- **3D**: Three.js를 CDN에서 읽으므로 인터넷이 필요하다. 서버는 시작 전에 기준 장면과 GIS 입력이 맞는지 검사하고 맞지 않으면 시작을 거부한다.
- **파일 직접 열기 금지**: `index.html`을 `file://`로 열면 `fetch()`가 막힌다. 항상 서버 주소로 연다.

## 3. 서버 실행

- **Claude 데스크톱 앱(브라우저 패널 도구가 있을 때)**: `.claude/launch.json`의 `gis`(8000)·`scene3d`(8011) 구성을 `preview_start`로 켠다. `gis` 구성은 환경 변수를 넣지 않으므로 사진 AI 폭은 실패·미확인이 예상된 상태다. 사진 AI·공통 API 모드가 필요하면 환경 변수를 지정해 터미널에서 백그라운드로 실행한 뒤 브라우저 패널로 그 주소를 연다.
- **터미널 CLI(브라우저 패널이 없을 때)**: 위 표의 명령을 백그라운드로 실행하고, 페이지와 확인할 API가 HTTP 200을 주는지 요청으로 확인한다. 화면을 눈으로 본 것은 아니므로 보고에서 "화면 표시: 미확인"으로 적는다.
- 시작이 거부되거나 오류가 나면 메시지를 그대로 보고한다. 거부를 피하려고 기준 장면·`generated/` 파일·golden을 고치거나 다시 만들지 않는다. 재생성은 `scene3d/README.md` 「자료 재생성」의 의도적인 작업이다.

## 4. 화면 확인

1. 주소를 연다. 지도와 3D는 WebGL로 그리므로 브라우저 패널이 숨겨져 있으면 사용자에게 보이게 해 달라고 한다.
2. **콘솔 오류**를 읽는다(오류만).
3. **네트워크 실패**(4xx·5xx)를 본다. 어느 요청이 실패했는지 주소로 적는다.
4. **바꾼 기능**을 직접 확인한다. 글자·구조는 페이지 읽기로, 배치·색은 스크린샷으로 본다. 클릭이 필요하면 바꾼 기능에 필요한 만큼만 조작한다.

다음은 구성에 따라 정상일 수 있다. 숨기지 말고 "예상된 상태"로 구분해 보고한다.

- 사진 AI Python 없이 띄웠을 때 사진 폭 실패·미확인 표시("이미지 분석에 실패했습니다. 로컬 모델과 실행 환경을 확인해 주세요.")
- 공통 API 없이 띄웠을 때 `/catalog`·`/roads/status` 404와 미연결 표시
- V-World 배경 타일 지연·오류. 시설·도로 자료는 그대로 표시되어야 한다.

## 5. 관련 테스트

- 바꾼 모듈을 쓰는 테스트를 찾는다: `grep -l "<바꾼 파일 이름>" tests/*.mjs tests/*.py`. 찾은 테스트를 `node --test <파일들>` 또는 `uv run pytest -q <파일들>`로 실행한다.
- JS 문법·import 검사: 지도는 `node tools/js_graph_check.mjs`, 3D는 `node tools/js_graph_check.mjs scene3d`.
- `tools/serve.py`를 바꿨으면 `uv run pytest -q tests/test_serve.py`.
- CI가 돌리는 node 테스트 목록은 `.github/workflows/contract.yml`에 있다. 거기 없는 테스트는 CI가 돌리지 않으니 로컬에서 직접 실행한다.
- jsdom 테스트는 실제 브라우저가 아니다. 테스트 통과와 화면 확인은 따로 보고한다.

## 6. 정리와 보고

- 이 작업에서 켠 서버만 끈다(`preview_stop` 또는 백그라운드 작업 종료). 원래 떠 있던 서버는 그대로 둔다.
- 측정·튜닝·시연 촬영처럼 실험이었다면 `experiment-recorder` 절차로 기록한다.
- 아래 형식으로 짧게 보고한다. 통과·실패·예상된 상태·미확인을 섞지 않는다.

```text
실행: <모드> <주소> · <브랜치>@<커밋>
화면: 통과 | 실패 | 미확인 — 확인한 기능과 본 것
콘솔·네트워크: 오류 없음 | <오류와 요청 주소>
예상된 상태: <예: 사진 AI 미연결(FIRE_LANE_SEGMENT_PYTHON 없음)>
테스트: <명령> → 통과 n · 실패 n
확인 못 한 것: <예: 공통 API 연결, EC2, 실제 3D 촬영→분석 전체>
```

로컬 화면 확인은 공통 API·EC2 배포·현장 검증을 대신하지 않는다.

## 7. 하지 않는 것

- 토큰·`.secrets/` 내용과 로그인 정보는 출력하거나 기록하지 않는다.
- 화면 확인만을 위해 DB 마이그레이션·기준 자료 넣기·Docker 볼륨 작업을 실행하지 않는다.
- EC2·공개 서버에는 쓰기 요청을 보내지 않는다. 공개 시연은 방문자 쓰기를 허용하므로 실제 공유 자료가 바뀐다. 쓰기가 필요하면 사용자에게 묻는다.
- 다른 사람이 띄운 서버는 끄지 않는다.
- 결과가 이상해도 판정 숫자(폭·차감·가중치·색 경계)는 바꾸지 않는다.
