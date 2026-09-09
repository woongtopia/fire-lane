# 세션4 — 입력·마스킹·S3

> 공통·Git 규칙은 저장소 루트 [AGENTS.md](../../../AGENTS.md)를 따른다.
> 이 세션은 두 경로를 함께 담당한다: 이 폴더(`src/cv/privacy/`)와
> [`src/cv/input/frame_extraction/`](../input/frame_extraction/AGENTS.md).

## 담당

- 사진 업로드, 영상 입력, 프레임 추출과 입력 조건 검사를 담당한다.
- 촬영 직후 비마스킹 원본 프레임은 얼굴·번호판 마스킹을 위해 일시적으로만
  처리하며 저장하거나 S3에 업로드하지 않는다.
- 마스킹이 완료된 이미지를 저장·업로드하고 후속 CV 처리의 기준 원본으로 전달한다.
- 비마스킹 원본 프레임이 임시 파일, 캐시 또는 로그에 남지 않도록 한다.
- 호모그래피, 탐지와 폭 계산 알고리즘은 구현하지 않는다.

## 담당 경로

- `src/cv/input/frame_extraction/`
- `src/cv/privacy/`
- `src/cv/apps/privacy_test_app.py`
- `src/cv/tests/privacy/`

★ `src/cv/input/frame_extraction/`은 현재 기본 골격만 있으며 실사용 프레임
추출 구현은 별도로 확인한다. 개인정보 탐지·마스킹·보정·S3 전달 구현은
`src/cv/privacy/`에 있으며 계약 변경은 세션99와 먼저 협의한다.
