/* #416: GIS가 지정한 경로 도로만 촬영한다. 미지정 요청은 기존 전체 방향과 호환한다. */
export function readRequestedRoadIds(request) {
  const ids = request?.road_segment_ids;
  if (ids === undefined || ids === null) return null;
  // 기존 회차 보고(500개)와 식별자(200자)의 클라이언트 제한을 따른다.
  if (!Array.isArray(ids) || !ids.length || ids.length > 500
      || [...ids].some(id => typeof id !== 'string' || !id.length || id.length > 200
        || id.trim() !== id || /[\x00-\x1f\x7f]/.test(id))
      || new Set(ids).size !== ids.length) {
    throw new Error('촬영 대상 도로 ID는 중복 없는 1~500개의 문자열 목록이어야 합니다.');
  }
  return [...ids];
}
