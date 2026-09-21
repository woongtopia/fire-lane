# 변화 게이트

마스킹 완료 프레임을 마지막 성공 전체-CV 기준과 비교한다. 여러 안전 조건이
모두 충족될 때만 후속 CV 생략 후보를 반환하며, 실패·불확실·주기 도래 시에는
항상 전체 CV를 실행한다.

## 운영 원칙

- 비마스킹 입력은 디코딩하거나 저장하지 않는다.
- 최초 입력과 기준 상태 읽기 실패는 `run_cv`다.
- 생략된 프레임은 기준으로 승격하지 않는다.
- 호출자는 전체 CV가 성공한 뒤에만 `promote_after_full_cv()`를 호출한다.
- 촬영 세션이 바뀌거나 영상 정합에서 자세 변화가 의심되면
  `request_h_recheck=true`를 호출자에게 반환한다. 호출자는 H 재확인 여부를
  처리해야 하며 이 값 자체가 재계산 완료를 뜻하지 않는다.
- 게이트는 H 유효성을 직접 판정하지 않는다. 내부 2D 정합 변환은 픽셀 비교에만
  쓰고 저장하거나 지면 좌표 변환에 재사용하지 않는다.
- 임계값은 실제 영상으로 검증하기 전까지 `observe_only=True`로 운용한다.

## 사용 예

```python
from datetime import timedelta

from cv.input.change_gate import ChangeGate, FileReferenceStore, GateConfig

gate = ChangeGate(
    GateConfig(
        force_full_cv_after=timedelta(minutes=30),
        observe_only=True,
    )
)
store = FileReferenceStore("C:/외부-CV-작업공간/artifacts/change_gate")
result = gate.evaluate_from_store(current_frame, store)

if result.should_run_cv:
    full_cv_result = run_full_cv(current_frame)
    if full_cv_result.succeeded:
        store.promote_after_full_cv(
            current_frame,
            completed_at=full_cv_result.completed_at,
            params_version=gate.config.params_version,
        )
```

`FileReferenceStore` 경로는 Git 저장소 밖에서 주입한다. S3 연결·전체 CV 호출·H
재확인 처리는 변화 게이트 자체의 범위가 아니다. 기존 연결 지점은 `cv.pipeline`이며
통합 함수는 `request_h_recheck`를 결과에 남긴다. 별도 사람 알림이 구현됐다는 뜻은 아니다.

예제의 30분은 설정 사용법을 보이는 값이다. 새 ROI의 TTL·주기·변화 임계값은
미정이며 PRD FL-03과 PLAN #96에서 합의한다.

`observe_only=True`에서는 실제 `action`이 항상 `run_cv`다. `candidate_action`에
가상 생략 결과가 기록된다. 실데이터 검증을 마친 뒤에만 `False`로 바꾼다.

## 단독 Streamlit 테스트 화면

저장소의 `src` 폴더에서 다음 명령을 실행한다.

```powershell
Set-Location src
python -m streamlit run cv/input/change_gate/streamlit_app.py
```

화면에서 기준 마스킹 이미지와 현재 마스킹 이미지를 올리고 관측점·카메라·렌즈·
촬영모드·해상도·세션·촬영시각을 확인한 뒤 판정을 실행한다. 해상도는 업로드한
이미지 바이트에서 직접 감지한다.

결과 화면은 다음 값을 보여준다.

- 기준·현재 SHA-256과 exact 일치 여부
- `candidate_action`과 최종 `action`
- `reason_codes`, `unchanged_confidence`, `request_h_recheck`
- 특징점 매칭, 정합 오차, 이동·회전·크기 변화, 중첩률
- 픽셀·경계 변화율, 영상 상관계수와 밝기 차이
- 실제 `GateResult` 전체 JSON
- `timing.total_s`와 단계별 `name`, `category`, `status`, `duration_s` (초)

`관찰 모드`를 켜면 후보가 `skip_cv`여도 최종 실행은 `run_cv`다. 마지막 전체 CV
완료 시각과 판정 시각, 강제 실행 간격을 바꾸면 `periodic_full_cv` 조건을 시험할
수 있다.

현재 이미지를 기준으로 승격하려면 마스킹 완료와 입력 품질 통과를 확인하고
`현재 이미지의 전체 CV 성공을 확인함`을 체크한 뒤 승격 버튼을 직접 눌러야 한다.
승격 기준은 브라우저의 Streamlit 세션 메모리에만 저장되며 디스크·S3·Git에는
기록되지 않는다.

실행시간은 `time.perf_counter_ns()` 단조 시계로 측정한다.
화면·로그·산출물은 초(s) 단위로 소수점 셋째 자리까지 표시한다.
내부 측정 정밀도는 유지하며 산출물에는 아래 공통 형식으로 포함한다.

```json
{
  "timing": {
    "unit": "s",
    "clock": "monotonic",
    "total_s": 1.234,
    "stages": [
      {
        "name": "image_registration",
        "category": "processing",
        "status": "success",
        "duration_s": 0.801
      }
    ]
  }
}
```

조기 종료로 실행하지 않은 단계는 `skipped`, 비교 오류는 `failed`로 기록한다.
기준 상태를 파일 저장소에서 읽는 경우 `reference_load/file_io` 단계가 별도로
추가된다. 이 모듈에는 모델 초기화·추론·S3 전송이 없으므로 해당 시간을 임의로
만들지 않는다.

## 테스트

프로젝트에 `uv`가 있으면 다음처럼 실행한다.

```bash
uv run pytest -q src/cv/input/change_gate/tests
uv run ruff check src/cv/input/change_gate
```

Windows 임시 폴더 권한 문제가 있는 현재 로컬 환경에서는 pytest 임시·캐시
플러그인을 끄고 실행할 수 있다.

```bash
python -m pytest -q -p no:cacheprovider -p no:tmpdir src/cv/input/change_gate/tests
python -m ruff check src/cv/input/change_gate
```
