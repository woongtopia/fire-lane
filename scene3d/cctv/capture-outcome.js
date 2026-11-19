/* 요청한 도로를 찍지 않는 CCTV는 기록을 유지하고 분석 회차 집계에서만 제외한다. */
export const isSkippedCaptureItem = item => item.analysis_status === 'failed'
  && item.reason_code === 'no_requested_road' && item.direction_id === null;

export function captureAnalysisOutcome(items) {
  const targets = items.filter(item => !isSkippedCaptureItem(item));
  const good = targets.filter(item => ['succeeded', 'reused'].includes(item.analysis_status)).length;
  // 전부 건너뛴 회차도 성공한 분석이 없으므로 completed가 아니다.
  if (!good) return 'failed';
  return good === targets.length ? 'completed' : 'partial';
}
