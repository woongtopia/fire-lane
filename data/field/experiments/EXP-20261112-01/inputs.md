# EXP-20261112-01 — 이슈 #418 모델 상주·여러 장 묶음 분할의 결과 일치와 시간 변화

- 날짜·담당: 2026-11-12, 가연(gayeoniii)·Claude.
- 종류·용도: 진단, 평가용(구현을 고정한 뒤 한 번 재는 구현 확인 진단), KPI 없음. 정답출처 없음(시간·일치 진단).
- 성격: 구현 결정·PR 근거용 진단이다. 독립 검증 자료가 아니며 EC2 5초 KPI 측정도 아니다. 결과를 보고 코드를 고쳐 다시 재면 새 실험ID를 `튜닝용`으로 적는다.
- 등록 시점: 실행 전. 관찰값·판정은 실행 뒤 같은 행에 채운다.

## 목적

이슈 #418(분석 모델 상주 + 여러 CCTV 프레임 묶음 분석). 작업자(`tools/segment_photo.py --stream-worker`)가 모델을 한 번만 읽고 계속 쓰게 하고, 한 번의 교환에서 사진 여러 장(최대 4장)을 함께 분할하도록 바꾼 구현(미커밋)의 결과 일치와 시간 변화를 확인한다.

## 입력

| 항목 | 값 |
| --- | --- |
| 사진 | `web/assets/demo/cctv/photo-4754.jpg`, `photo-4760.jpg`, `photo-4777.jpg` (1200×1600 JPEG, 저장소 데모 현장 사진) |
| 사진 SHA-256 | 4754 `29ccc8a0fd7d383c53dd7e15312d3160b5e8123254d3f1ce0c527d528132bb9a` / 4760 `054672de25ed7e8019f73208fedb9c3edf7c2f437bef2fac628f745f3661b68c` / 4777 `94b4a278a880a0107674e05d128bda0051022c5ef5805a12a760c9ac675af37d` |
| photo_id | 없음(서버 등록 사진 아님) |
| 모델 | SegFormer B2 cityscapes 고정 체크섬, `C:\dev\firelane-models\segformer-b2-cityscapes` |
| Python | `py -3.12` (torch 2.5.1+cpu, transformers 4.57.3) |
| 장비 | 이 Windows PC CPU(논리 코어 14). EC2 아님 |
| 실행 방법 | `tools/serve.py`의 `LocalSegmentationService`로 실제 작업자 프로세스를 띄워 비교 |
| 예전 코드(A) | `C:\dev\fire-lane-453`, origin/dev `23de477ecbb1bf6b8c048da3895c1b4049e3c801`. `tools/segment_photo.py`·`tools/serve.py`는 `0f686e9d`와 동일(diff 없음 확인) |
| 새 코드(B·C) | `C:\dev\fire-lane-418`, 브랜치 `feat/418-batch-segment`, `0f686e9d7483c8b5ad669637595a43e3e72e4b8d` 기반 + 미커밋 구현 변경 |

## 방식

- **A(예전)**: fire-lane-453 코드로 3장을 한 장씩 `analyze`. 첫 장(가져오기 준비 포함)은 따로 기록하고, 준비 후 3장 연속 시간을 3회 반복.
- **B(새, 한 장씩)**: fire-lane-418 코드로 같은 3장을 `analyze` 3번(준비 후), 3회 반복.
- **C(새, 묶음)**: fire-lane-418 코드로 `analyze_many([3장])` 1번, 3회 반복.
- 세 방식의 분할 마스크(mask·source)가 서로 같은지 비교.

## 실행 전 기대값(고정)

1) A·B·C의 분할 마스크가 3장 모두 픽셀 단위로 같다.
2) 준비 후 B(새 한 장씩)의 3장 합계가 A(예전)보다 짧다 — EXP-20261111-01에서 가중치 확인+모델 읽기가 장당 약 0.75초였으므로 3장 합계 기준 약 1.5초 이상 줄어든다.
3) C(묶음 1번)의 3장 시간이 B(한 장씩 3번) 합계보다 짧다(B의 0.8배 이하). 단, 이 PC는 코어가 많아 #418의 클라우드 2코어 시험(4.2~4.7초 → 2.1~2.6초)과 비율이 다를 수 있다.

## 관련

이슈 #418·#412, EXP-20261111-01.
