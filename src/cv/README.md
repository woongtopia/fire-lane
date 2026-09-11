# FireLane CV

이 폴더는 FireLane의 컴퓨터 비전 코드 전용 영역이다. GIS 코드는
`src/firelane`, 팀 간 전달 계약은 `src/contracts`에 있으며 이 두 영역은
CV 내부 구현 변경만으로 수정하지 않는다.

## 처리 흐름

`입력/프레임 추출 → 왜곡 보정 → 변화 게이트 → 호모그래피 계산 또는 재사용
→ 개인정보 마스킹 → 도로·장애물·경계 추출 → 필요한 점에 H 적용
→ 유효 폭 계산 → CV 결과 전달`

- 캘리브레이션은 카메라·렌즈·촬영 모드·해상도 조합별 결과를 재사용한다.
- H는 카메라 위치나 각도가 바뀌면 다시 계산한다.
- 최종 통행 가능/불가 판정은 현재 팀 계약에 따라 GIS가 담당한다.
- 입력 사진·영상, 모델, 생성 결과물은 저장소 바깥 `CV_Workspace`에 둔다.

## 코드 영역

- `input`: 사진·영상 입력, 프레임 추출, 변화 게이트
- `calibration`: ChArUco 캘리브레이션과 왜곡 보정
- `homography`: ArUco 기반 H 계산과 좌표 변환
- `perception`: 도로 분할, 장애물 탐지, 경계 추출
- `measurement`: 지면 좌표 기반 유효 폭 계산
- `privacy`: 얼굴·번호판 비식별화
- `enhancement`: 향후 노이즈 제거와 저조도 보정
- `pipeline`: 모듈 연결과 호환성 검사
- `apps`: 기능별 Streamlit 화면
- `resources`: 작은 레이아웃·예제 파일
- `tests`: CV 모듈 테스트

## 로컬 작업공간

기본 경로는 프로젝트 루트의 `CV_Workspace`이다. 다른 위치를 쓰려면
환경 변수 `FIRELANE_CV_WORKSPACE`에 절대경로를 지정한다.

