dev9ebbf35 기반 UI 변경. 기존 3D 촬영과 원본 manifest 재등록. 원래 서비스 DB 읽기만 수행. 별도 시험DB simulation에만 등록. 제품 GIS 실제 탭 검증. 모델·판정 수치 변경 없음.

## 실행 결과

- 실제 B0 CPU 분석 succeeded. analysis_result_id: analysis-19b71226077342a58937aa887e8bbac0.
- photo_id: photo-af6da0ab54144e3bae7a73498e739450. 원본 폭 4.96824728m, 0.3m 단회 차감 후 4.66824728m, 기준 차량 2.50m, green. 정확도 정답은 평가하지 않았다.
- 제품 http://127.0.0.1:8767/ → 사진별 분석 보기 → SegFormer에서 서버 저장본 캡션·실제 색상 겹침을 확인했다. API 등록/분석은 urllib로 실행했고 화면 선택은 실제 브라우저로 했다.
- 화면: product-segformer.jpg. 기존 3D 사진·manifest 재등록이며 실측 사진을 simulation으로 바꾸지 않았다.
- 관련 Node 267개 통과. real 조회 금지·다른 사진 거절·없는 그림 안내는 자동 검사로 확인했다.
- 초기 테스트에서 공개 API 메서드 누락·기존 근거 경로 변경·fixture provenance 누락을 발견해 수정했다. 최종 실행에서 모두 통과했다.
- 로컬 시험 서버만 실행. 커밋·원격 배포·독립 KPI 측정은 하지 않았다.
