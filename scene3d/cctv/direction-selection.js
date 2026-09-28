/* CCTV 지점별 방향 선택 상태. DOM·단축키 처리와 원본 방향 자료를 수정하지 않는다. */

/**
 * sites: Map<siteId, { directions: [{ id, ... }] }>.
 * Direction memory is index-based. If a shorter list invalidates a remembered
 * index, use its first direction. An empty/deleted site has no current selection.
 * Returned direction is the original record; the wrapper is a fresh snapshot.
 */
export function createDirectionSelection(sites) {
  if (!(sites instanceof Map)) throw new TypeError("CCTV 지점 Map이 필요합니다.");
  const remembered = new Map();
  let activeId;
  let hasSelection = false;

  function directionsAt(id) {
    const directions = sites.get(id)?.directions;
    return Array.isArray(directions) && directions.length > 0 ? directions : null;
  }

  function validIndex(index, directions) {
    return directions !== null && Number.isInteger(index)
      && index >= 0 && index < directions.length && directions[index] != null;
  }

  function snapshot(id) {
    const directions = directionsAt(id);
    if (!directions) return null;
    const previous = remembered.get(id) ?? 0;
    const index = validIndex(previous, directions) ? previous : 0;
    if (!validIndex(index, directions)) return null;
    remembered.set(id, index);
    return { siteId: id, directionIndex: index, direction: directions[index] };
  }

  return {
    current() {
      return hasSelection ? snapshot(activeId) : null;
    },
    selectSite(id) {
      const selection = snapshot(id);
      if (!selection) return null;
      activeId = id;
      hasSelection = true;
      return selection;
    },
    selectDirection(index) {
      if (!hasSelection) return null;
      const directions = directionsAt(activeId);
      if (!validIndex(index, directions)) return null;
      remembered.set(activeId, index);
      return { siteId: activeId, directionIndex: index, direction: directions[index] };
    },
  };
}
