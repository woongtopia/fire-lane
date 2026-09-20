# 카메라 캘리브레이션 단독 테스트 화면

이 화면은 ChArUco 카메라 캘리브레이션과 렌즈 왜곡 보정을
통합 파이프라인과 분리하여 확인하는 개발용 Streamlit 화면이다. UI가 계산식을
복제하지 않고 `cv.calibration`의 실제 검출·캘리브레이션·왜곡 보정 함수를 호출한다.

기존 교정 도구의 인수 안내다. 현재 ROI 담당은 이가연이며 이 절의 촬영 조건을
새 초기 ROI의 필수 조건으로 승계하지 않는다. 아래 백진욱의 기기·프로필은
기존 촬영 자료의 출처이므로 보존한다.

## 실행

저장소 `fire-lane` 루트에서 실행한다.

```powershell
$env:PYTHONPATH = (Resolve-Path .\src).Path
python -m streamlit run src/cv/apps/calibration_app.py
```

두 명령은 같은 PowerShell 창에서 순서대로 실행한다. 첫 명령 없이 파일만 직접
실행하면 `src` 레이아웃의 `cv` 패키지를 찾지 못해
`ModuleNotFoundError: No module named 'cv'`가 발생한다. `uv sync`로 프로젝트가
editable 설치된 환경에서는 `uv run streamlit run src/cv/apps/calibration_app.py`도
사용할 수 있다.

실행 환경에는 다음 패키지가 필요하다.

- `opencv-contrib-python>=4.10`: `cv2.aruco.CharucoDetector` 사용
- `numpy`
- `Pillow`
- `streamlit`
- `av`: 영상 왜곡 보정과 음성 트랙 유지

공용 `pyproject.toml`의 CV 의존성 확정 전에는 누락된 패키지를 개발 환경에 별도로
설치해야 한다. `opencv-python`과 `opencv-contrib-python`을 동시에 설치하면 `cv2`
패키지가 충돌할 수 있으므로 ChArUco 기능이 포함된 contrib 배포판을 사용한다.

## 고정 보드와 카메라 조건

- ChArUco 보드: `5×7`, `DICT_4X4_50`
- 사각형 한 변: `29 mm`
- 검은 ArUco 마커 한 변: `21 mm`
- 기기: 백진욱 `iPhone 15`, 후면 메인 카메라 `1× 26mm f/1.6`
- 사진: 세로 `4284×5712`, 24MP
- 영상: 일반 비디오, 세로 `2160×3840`, 4K 60fps

사진과 영상은 서로 다른 캘리브레이션 결과를 사용한다. 렌즈·줌·해상도·방향·촬영
모드가 다르면 기존 JSON을 재사용하지 않는다.

## 필요한 입력

### 사진 캘리브레이션

- 같은 촬영 조건과 같은 세션의 편집하지 않은 JPG/PNG 사진 8~30장
- 보드를 중앙과 네 귀퉁이에 배치하고 거리·기울기를 다양하게 촬영한 묶음
- 사진 업로드 또는 `CV_Workspace/data/calibration/captures` 아래의 한 촬영 폴더

HEIC, 크기 변경본, 크롭본, 사진·영상을 섞은 폴더는 사용하지 않는다. 날짜·설정이
다른 묶음은 화면에서 하나씩 명시적으로 선택한다.

### 영상 캘리브레이션

- MOV/MP4/M4V/AVI 원본 영상 한 개
- iPhone 15 메인 `1×`, 4K 60fps, 세로 방향
- 자동 FPS·HDR 비디오·안정화 향상 끔
- 카메라 잠금·화이트 밸런스 잠금 켬
- 액션·시네마틱 모드 사용 안 함

화면이 영상 전체에서 ChArUco가 선명하고 위치·자세가 다양한 프레임을 최대 30개
선별한다. 이 프레임 추출은 캘리브레이션 표본 선택 전용이다.

## 화면에서 확인할 결과

1. 촬영 종류와 입력 묶음을 선택한다.
2. 사진은 `촬영 조건 먼저 확인`, 영상은 `영상 분석 및 프레임 선별`을 실행한다.
3. 촬영 조건 확인 체크박스를 선택하고 `코너 검출 및 캘리브레이션`을 실행한다.
4. 이미지별 검출 성공/실패, ChArUco 코너 오버레이, 재투영 오차와 제외 사유를 확인한다.
5. RMS, 최대 이미지 오차, 유효 이미지 수와 `pass/review` 상태를 확인한다.
   실제 전체 실행 시간(초)과 단계별 `success/failed/aborted/skipped` 상태도 함께 표시된다.
6. `JSON 다운로드`로 최종 캘리브레이션 결과를 받는다.
7. 아래 사진·영상 왜곡 보정 영역에서 같은 촬영 조건의 입력을 전/후 비교한다.

프로젝트 품질 게이트는 RMS `1.0 px` 이하이지만, 이것만으로 가장자리 정확도를
보증하지 않는다. 이미지별 최대 오차, 코너의 화면 전체 분포와 직선 피사체의 보정
전/후도 함께 확인한다.

운영에서 캘리브레이션 JSON을 사용할 때는 `quality.status`가 정확히 소문자
`pass`여야 한다. 또한 `calibration_rms_px`는 유한한 `1.0 px` 이하,
`valid_images`는 8 이상이어야 하며 `quality`에는 `rms_pass_threshold_px`,
`mean_view_rmse_px`, `max_view_rmse_px`, `min_charuco_corners_per_image`가 모두
유효한 값으로 기록되어야 한다. `review`, 누락 품질, NaN/Inf, 음수 또는
`pass`와 RMS가 모순되는 결과는 운영용으로 사용하지 않는다. 최대 이미지 오차는
필수 기록·검토 항목이지만 현재 별도의 합격 임계치는 없다.

영상 왜곡 보정은 PyAV의 `av` 모듈을 직접 사용하므로 clean 환경의 공용 의존성에도
반드시 선언되어야 한다. 로컬 PC에 우연히 설치된 `av`만으로는 재현 가능한 설치가
아니다. 공유 `pyproject.toml`과 lock 파일은 통합 담당과 Git 담당이 관리한다.

## 결과와 개인정보 취급

- 원본 사진·영상, 프레임, 모델과 대용량 결과를 Git 경로에 넣지 않는다.
- 캘리브레이션 JSON은 `CV_Workspace/artifacts/calibration`에서 관리한다.
- 운영 입력은 비마스킹 원본을 임시 처리한 뒤 마스킹된 이미지만 후속 입력으로 쓴다.
- 전체 프레임 왜곡 보정은 육안 검증·내보내기용이다. 공통 좌표 처리는
  `원본 이미지 좌표 → 필요한 점 왜곡 보정 → H → 지면 좌표` 순서를 사용한다.

## 검사

```powershell
python -m pytest src/cv/tests/calibration/test_streamlit_app.py -q -p no:cacheprovider
python -m pytest src/cv/tests/calibration -q -p no:cacheprovider
python -m ruff check src/cv/calibration src/cv/apps/calibration_app.py src/cv/tests/calibration
```
