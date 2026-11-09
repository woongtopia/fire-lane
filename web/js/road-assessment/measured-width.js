// PRD §3·API §3.4의 단회 차감. 화면 차량 비교와 촬영 방향별 측정 검증이 함께 사용한다.
export const WIDTH_DEDUCTION_M=0.3;

export function hasCorrectedWidth(raw,corrected){
  return Number.isFinite(raw) && raw>=0 && Number.isFinite(corrected)
    && Math.abs(raw-corrected-WIDTH_DEDUCTION_M)<1e-9;
}
