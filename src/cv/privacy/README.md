# 얼굴·번호판 블러 마스킹

외부 입력 이미지의 얼굴·번호판 영역을 메모리에서 강한 블러로 처리한다.
`detector.py`의 Panoramax 통합 검출기 또는 외부 검출기가 원본 이미지 픽셀 좌표계의
`PrivacyRegion`을 제공한다. 대용량 모델 가중치는 저장소에 포함하지 않는다.

## 처리 계약

1. JPEG, JPG 확장자의 MPO 대표 프레임 또는 PNG bytes를 메모리에서 디코딩하고
   EXIF 방향을 픽셀에 적용한다.
2. 외부 검출기가 정상 완료한 얼굴·번호판 박스를 받는다.
3. 영역을 확장하고 큰 반경의 Gaussian blur를 두 번 적용한다.
4. 원본 메타데이터를 버리고 새 JPEG/PNG bytes로 인코딩한다.
5. 성공한 마스킹 결과의 SHA-256만 계산한다. 원본 해시는 계산하거나 반환하지 않는다.

검출기 로딩·추론, 이미지 디코딩, 영역 검증, 블러 또는 인코딩이 실패하면
`masking_status="failed"`, `image_bytes=None`을 반환한다. 실패 상세 예외, 원본 경로,
원본 파일명과 원본 bytes는 결과나 로그에 포함하지 않는다.

검출기가 정상 완료했지만 얼굴과 번호판이 모두 0개이면
`review_status="completed"`, `review_method="automatic_detector"`로 성공 처리한다.
사람이 개인정보 영역이 없음을 확인한 경우에는 `review_evidence="human_review"`를
명시해야 0건 성공으로 처리한다. 빈 영역과 검수 증거가 함께 없으면
`privacy_review_required`로 실패 폐쇄하며 이미지 bytes를 반환하지 않는다.
검수 완료 표시는 검출 정확도를 보장한다는 뜻이 아니다.

## Python 사용 예

```python
from cv.privacy import PrivacyRegion, mask_image_bytes

masked = mask_image_bytes(
    externally_loaded_bytes,
    [
        PrivacyRegion("face", (100, 80, 180, 190), confidence=0.97),
        PrivacyRegion("license_plate", (250, 220, 340, 260), confidence=0.94),
    ],
)

if masked.can_persist:
    masked_bytes = masked.image_bytes
```

사람이 확인한 결과 개인정보 영역이 없는 경우의 호출은 다음과 같다.

```python
masked = mask_image_bytes(
    externally_loaded_bytes,
    [],
    review_evidence="human_review",
)
```

`detect_and_mask_image_bytes()`는 검출기가 예외 없이 결과를 반환한 경우 자동으로
`review_method="automatic_detector"`를 기록한다. 영역을 직접 제공한 호출은
`review_method="provided_regions"`로 기록된다.

비마스킹 원본의 로컬 저장 함수는 제공하지 않는다. 후속 저장·업로드는
`MaskedArtifact.can_persist`가 참일 때만 허용한다.

## S3 어댑터

`S3UploadConfig.s3_upload_enabled` 기본값은 `False`다. 비활성 상태에서는 boto3 import,
AWS 자격증명 조회, S3 클라이언트 생성과 네트워크 호출이 모두 발생하지 않는다.
업로드는 `upload_masked_artifact()`를 명시적으로 호출할 때만 수행한다.

자격증명을 함수 인자나 소스코드에 넣지 않는다. 배포 환경에서는 IAM Role의 임시
자격증명, 로컬 개발에서는 AWS IAM Identity Center 또는 프로젝트 밖의 AWS 프로파일을
사용한다. 활성화하더라도 어댑터는 마스킹 성공물의 bytes·media type만 전송한다.

## 테스트

실제 사진이나 AWS 접속 없이 합성 이미지와 가짜 S3 클라이언트를 사용한다.

```powershell
python -B -m pytest .\src\cv\tests\privacy -q -p no:cacheprovider
python -m ruff check .\src\cv\privacy .\src\cv\tests\privacy
```

### Streamlit 자동·수동 테스트

프로젝트 루트에서 다음을 실행한다.

```powershell
$env:PYTHONPATH=(Resolve-Path .\src).Path
python -m streamlit run .\src\cv\apps\privacy_test_app.py
```

외부 JPEG/JPG(MPO 포함)/PNG를 업로드한 뒤 얼굴·번호판 자동 탐지, 좌표 JSON 또는 전체 이미지 블러를 선택한다.
JPG/JPEG 입력은 블러 완료 후 `image/jpeg`로 다시 인코딩하며 EXIF 메타데이터는 제거한다.
MPO는 대표 프레임 하나만 사용하고 나머지 프레임과 메타데이터를 버린 뒤 JPEG로 출력한다.
전체 이미지 블러는 알고리즘 동작 확인용으로 명시적으로 선택해야 하며 기본 선택이 아니다.
비마스킹 원본은 화면에 표시하거나 앱 코드에서 파일로 저장하지 않는다. 마스킹 성공본만
미리보기와 다운로드를 제공하며 S3 업로드는 항상 비활성이다. 이 앱은 임시 수동 테스트
화면이다. 자동 검출 개수와 실제 마스킹 완료본을 확인할 수 있으나 정확도 평가를 대신하지 않는다.

## 등록된 통합 모델

- 모델: [Panoramax/detect_face_plate_sign](https://huggingface.co/Panoramax/detect_face_plate_sign)
- 비교 모델: `yolo11l_panoramax.pt` (51,562,194 bytes, 정확도 우선),
  `yolov8s_panoramax.pt` (22,998,735 bytes, 속도 우선)
- 고정 revision: `de311725ddae469c200cce0f86126fd4c043f24b`
- SHA-256: `a3205e4a92b3acdaa883c02e09dba439c48f6c5bc8c89aff44da7c2e79f140e7`
  (YOLO11l), `d13481beb1d5fc8c5c494b72560a00562ec31de6d9137f85e21ea013313bc7eb`
  (YOLOv8s)
- 클래스: `sign`, `plate`, `face`. 마스킹에는 `plate`와 `face`만 사용한다.
  구형 YOLOv8s 가중치는 이름 대신 `0`, `1`, `2`를 내장하므로 같은 저장소의
  클래스 순서 `sign(0)`, `plate(1)`, `face(2)`를 고정 등록한다.
- 모델 카드 라이선스: etalab-2.0. Ultralytics 런타임의 라이선스는 별도로 적용된다.
- 테스트 설정: CPU, confidence 0.20, imgsz 1280. 화면에서 조정 가능하다.
- 한국 도로·한국 번호판 성능은 미검증이다. 모델 카드의 얼굴 recall 0.619,
  번호판 recall 0.849는 제작자 평가셋 수치이며 이 프로젝트 성능이 아니다.

Windows 기본 설치 경로는 `%LOCALAPPDATA%/FireLane/models/privacy/` 아래의 각 파일이다.
`FIRELANE_PRIVACY_MODEL_YOLO11L`, `FIRELANE_PRIVACY_MODEL_YOLOV8S` 환경변수로
각 고정 모델 위치를 지정할 수 있다. 기존 `FIRELANE_PRIVACY_MODEL`은 YOLO11l에 적용된다.
파일이 없거나 해시·클래스 검증이 실패하면 `detector_failed`로 종료하고 이미지를 반환하지 않는다.
임의의 `.pt` 파일은 로드하지 않으며 추론 중 다운로드는 수행하지 않는다.

모델 재설치 명령(원본 사진 다운로드 명령이 아니다):

```powershell
$privacyModelDir = Join-Path $env:LOCALAPPDATA 'FireLane/models/privacy'
New-Item -ItemType Directory -Path $privacyModelDir -Force
Invoke-WebRequest 'https://huggingface.co/Panoramax/detect_face_plate_sign/resolve/de311725ddae469c200cce0f86126fd4c043f24b/yolo11l_panoramax.pt' -OutFile (Join-Path $privacyModelDir 'yolo11l_panoramax.pt')
Invoke-WebRequest 'https://huggingface.co/Panoramax/detect_face_plate_sign/resolve/de311725ddae469c200cce0f86126fd4c043f24b/yolov8s_panoramax.pt' -OutFile (Join-Path $privacyModelDir 'yolov8s_panoramax.pt')
```

Streamlit의 `탐지 모델`에서 두 모델을 한 번에 하나씩 선택한다. 같은 이미지에서 신뢰도와
탐지 해상도를 동일하게 유지한 뒤 얼굴·번호판 개수와 `마스킹 실행 시간`을 비교한다.
모델을 바꾸면 이전 결과를 지워 서로 다른 실행 결과가 섞이지 않게 한다.

자동 탐지 결과 아래의 `누락 영역 직접 추가`에서는 마스킹 완료 이미지 위를 드래그해
번호판 또는 얼굴 영역을 추가할 수 있다. `선택 영역 추가` 후 `추가 영역까지 블러 적용`을
누르면 현재 마스킹 결과에 강한 블러를 한 번 더 적용한다. 원본 이미지를 보정 화면에
다시 표시하거나 수동 보정 결과를 자동으로 저장하지 않는다. 최종 마스킹 결과만 다운로드된다.

실행 의존성은 기존 `pyproject.toml`의 vision extra를 사용한다. 연결 검증 환경은
ultralytics 8.4.120, torch 2.5.1, torchvision 0.20.1이다.
모델/predictor를 세션에 캐시하지 않고 호출 종료 시 원본 참조를 해제한다.
모든 이미지·crop·텍스트·프레임 저장 옵션과 추론 로그를 비활성화한다.

## 이후 함께 학습하는 방법

이 YOLO 모델은 얼굴·번호판을 한 모델에서 추가 학습할 수 있다.
이번 작업은 공개 학습 완료 모델 등록과 추론 연결이며 새 학습은 수행하지 않았다.
학습에는 별도 승인·관리되는 라벨링 데이터셋이 필요하다. 이 테스트 앱은 업로드 사진을
학습 데이터로 수집하거나 저장하지 않는다.

외부 학습 환경에서 YOLO detection 데이터셋의 클래스를 `0: face`, `1: license_plate`로
정하고 각 이미지의 두 종류 객체를 모두 라벨링한다. 촬영 세션 단위로 train/val/test를
분리한다. [Ultralytics 학습 API](https://docs.ultralytics.com/modes/train/)의
`YOLO(기존_가중치).train(data=데이터셋_yaml, ...)`로 두 클래스에 맞춰 추가 학습한다.
학습 산출물·원본 이미지·체크포인트는 이 저장소 밖에서 관리한다.
추가 학습 모델을 배포할 때에는 출처·클래스 매핑·해시를 새로 등록해야 한다.
한국 번호판, 작은 얼굴, 야간·가림 조건별 누락률 평가 후 운영 적용 여부를 결정한다.

## 실제 실행 시간

`mask_image_bytes`, `detect_and_mask_image_bytes`, `upload_masked_artifact`의 반환값은
`src/cv/TIMING_CONTRACT.md` 공통 규격의 `timing`을 포함한다. 기존 필드는 유지된다.
기존 코드가 직접 생성한 산출물의 기본값 `timing=None`은 미측정이며 0초를 뜻하지 않는다.

```json
{
  "timing": {
    "unit": "s",
    "clock": "monotonic",
    "total_s": 1.234,
    "stages": [
      {"name": "image_decode", "category": "file_io", "status": "success", "duration_s": 0.012}
    ]
  }
}
```

위 숫자는 형식 설명용 예시다. 실제 값은 단조 시계 차이를 공용 `TimingReport.to_dict()`로
초 단위 변환하고 소수 셋째 자리까지 반올림한다. `total_s`는 함수 호출의 실제 전체 경과 시간이다.
이미지 디코딩·인코딩은 파일 형식 처리 시간이며 원본을 디스크에 기록한다는 뜻이 아니다.
입력 bytes를 받기 전 브라우저 업로드 시간과 사용자의 대기 시간은 포함하지 않는다.

단계명은 `image_decode`, `model_verify`, `model_initialize`, `model_inference`,
`privacy_detection`, `image_blur`, `image_encode`, `privacy_mask`, `privacy_auto`,
`s3_initialize`, `s3_transfer`, `s3_upload`다. 자동 탐지에는 두 차례 디코딩이 실제 포함된다.
블러는 각 영역의 두 차례 필터 호출을 각각 기록한다. 상위 단계(privacy_auto 등)는
하위 시간을 포함하므로 stages를 합산해 전체 시간으로 사용하지 않는다.
모델 import·후처리 등 개별 분리되지 않은 비용은 전체 시간과 privacy_detection에 포함된다.

실패한 단계는 `failed`, 도달하지 않았거나 비활성인 계획 단계는 `skipped`로 남긴다.
비활성 S3의 초기화·전송은 0초 skipped이며 비활성 여부 확인에 든 호출 전체 시간은 별도로 기록된다.
KeyboardInterrupt/SystemExit/프레임워크 중단 같은 BaseException은 취소 동작을 보존하여
전파하고 예외의 `timing`과 로그에 중단까지의 `aborted` 시간을 남긴다. 프로세스 강제 종료는
종료 후 코드를 실행할 수 없으므로 기록을 보장할 수 없다.

`cv.privacy.timing` 로거의 INFO 로그는 `{"timing": ...}` JSON만 포함한다.
예외 문자열·원본 bytes·경로·파일명·좌표·S3 버킷·자격증명은 기록하지 않는다.
상위 실행 환경에서 INFO 로그 핸들러를 설정하면 수집할 수 있다.
Streamlit은 성공/실패 전체 시간, 단계별 표와 S3 비활성 시간을 표시한다.
프레임 추출 모듈은 아직 미구현이며 이 변경에서 실행 시간을 만들지 않는다.
