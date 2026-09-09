# 통합 CV 화면

기존 CV 모듈을 복사하지 않고 `cv.pipeline.run_integrated_pipeline()`으로 연결하는
Streamlit 화면이다. 비마스킹 원본은 업로드 요청을 처리하는 동안에만 메모리에
두며 결과·기준 상태에는 마스킹 성공물만 사용한다.

## 실행

저장소 루트에서 다음 명령을 실행한다.

```bash
python -m streamlit run src/cv/apps/integrated_pipeline/app.py
```

필요 입력:

- JPG/PNG 사진
- 사진과 같은 카메라·렌즈·해상도의 캘리브레이션 JSON
- 기존 H JSON 또는 ArUco 마커 레이아웃 JSON
- `CV_Workspace/models` 아래의 도로 세그멘테이션 모델과 장애물 모델
- 얼굴·번호판 영역 JSON(자동 개인정보 검출기 연결 전 임시 입력)

H가 없으면 같은 사진의 ArUco 마커와 레이아웃으로 새 H를 계산한다. 실제 모델과
실측 H가 없으면 전체 실행 버튼이 활성화되지 않는다.
