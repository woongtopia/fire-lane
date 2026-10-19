/* 확정 편집의 되돌리기 이력. 화면·DOM·로그·배치 판정은 맡지 않는다.
   레코드는 editor가 만든 깊이 동결된 확정값이다. 외부 스냅샷은 이력으로 받지 않는다.
   최근 100건만 보관하는 개발 앱의 메모리 제한이며 배치 판정 수치가 아니다(DECISIONS §184). */
export const HISTORY_LIMIT = 100;
export const EDIT_KIND = Object.freeze({ ADD: "ADD", MOVE: "MOVE", ROTATE: "ROTATE", RESIZE: "RESIZE", DELETE: "DELETE" });
export const UNDO_ERROR = Object.freeze({
  TOOL_NOT_SELECT: "UNDO_TOOL_NOT_SELECT",
  EMPTY: "UNDO_HISTORY_EMPTY",
  VIEW_CANNOT_UNDO: "VIEW_CANNOT_UNDO",
  VIEW_UNDO_FAILED: "VIEW_UNDO_FAILED",
});
export const UNDO_VIEW_CAUSE = Object.freeze({
  STATE_UNREADABLE: "UNDO_VIEW_STATE_UNREADABLE",
  STATE_MISMATCH: "UNDO_VIEW_STATE_MISMATCH",
  NOT_RESTORED: "VIEW_DID_NOT_UNDO",
  THREW_AFTER_RESTORE: "VIEW_THREW_AFTER_UNDO",
});

/** 성공한 변경만 editor가 기록한다. 선택과 ID 발급 순서는 저장하지 않는다. */
export function createHistory() {
  const entries = [];
  return Object.freeze({
    record(kind, before, after, index) {
      entries.push(Object.freeze({ kind, before, after, index,
        placementId: (after ?? before).placement_id }));
      if (entries.length > HISTORY_LIMIT) entries.shift();
    },
    peek: () => entries.at(-1) ?? null,
    consume(entry) {
      if (entries.at(-1) !== entry) throw new Error("되돌리기 이력이 바뀌었다");
      entries.pop();
    },
    info() {
      const last = entries.at(-1);
      return { count: entries.length, limit: HISTORY_LIMIT,
        next: last ? { kind: last.kind, placementId: last.placementId } : null };
    },
  });
}

/** 직전 확정 변경의 역연산. 기록·순서가 이력과 다르면 null, 현재 배열은 수정하지 않는다. */
export function undoTarget(entry, placements) {
  const { kind, before, after, index, placementId } = entry;
  const target = [...placements];
  if (kind === EDIT_KIND.DELETE) {
    if (index > target.length || target.some((p) => p.placement_id === placementId)) return null;
    target.splice(index, 0, before);
  } else {
    if (target[index] !== after) return null;
    if (kind === EDIT_KIND.ADD) target.splice(index, 1);
    // 같은 ID의 위치·방향·치수 편집은 이전 확정 레코드 전체를 복원한다.
    else if (kind === EDIT_KIND.MOVE || kind === EDIT_KIND.ROTATE || kind === EDIT_KIND.RESIZE) target[index] = before;
    else return null;
  }
  return target;
}
