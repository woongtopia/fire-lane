/* scene3d/app/recover.js — 편집 중 예상 밖 오류 뒤 정리 순서(DOM 없음)
   ════════════════════════════════════════════════════════════
   app/main.js 는 미리보기 그리기와 편집 사건 처리기를 오류 경계로 감싸고, 잡은 오류를 여기로
   넘긴다. 정리 순서와 단계별 오류 처리를 여기 두고 node --test 로 확인한다.

   순서: 미리보기 지우기 → 편집기 정리(editor.abortOnError: 진행 중인 추가·이동·고리 회전 취소, 오류
   종류 기록, 화면 대조, 3D 다시 그리기 확인) → 안내 갱신(시점 회전·미리보기 줄·도구·확정 목록·결과 줄).
   3D 다시 그리기는 ui.redraw 가 있으면 그것(회전 고리를 확정 상태에 맞춘 뒤 그린다), 없으면 view.render 다.
   ★ 다시 그리기는 편집 차단 판정 전에 부르므로 그때 맞춘 고리는 차단 전 상태다. 편집기 정리 뒤
     ui.syncHandle 로 고리를 한 번 더 맞춘다(그리기가 계속 실패해도 다음 그리기에 옛 고리가 남지 않게).
   ★ 단계마다 따로 시도한다. 한 단계가 실패해도 다음 단계를 건너뛰지 않는다. 3D 다시 그리기가
     계속 실패해도 옛 "여기에 놓을 수 있다" 안내를 지우고 오류 안내를 보인다(2026-09-28 검토:
     다시 그리기와 문구 갱신을 한 try 에 두어, 다시 그리기가 실패하면 안내가 옛 상태로 남았다).
   ★ 미리보기를 지우지 못했거나 다시 그리지 못했으면 화면이 편집 상태를 보여 주지 못하므로
     편집기가 편집을 막는다(core/editor.js FAULT_BLOCK).
   ★ 오류 전에 추가·이동·삭제·되돌리기가 이미 확정됐을 수 있다. 마지막 도구가 SELECT여도
     현재 확정 목록은 별도 단계로 갱신한다. 재그리기나 다른 안내 갱신 실패로 건너뛰지 않는다.
   ════════════════════════════════════════════════════════════ */

/** fn 을 부르고 예외를 삼킨다. 성공했으면 true. */
function attempt(fn) {
  try {
    fn();
    return true;
  } catch {
    return false;
  }
}

/**
 * 예상 밖 오류 뒤 정리. code 는 core/editor.js EDIT_FAULT 값, error 는 잡은 오류다.
 * view  { hidePreview(), render() }
 * ui    { redraw()?, syncHandle()?, syncControls(), clearPreviewLine(), renderTools(), renderPlacementList(), renderResult(res) }
 *       renderPlacementList는 현재 확정 목록·선택·빈 상태를 갱신하고 옛 추가 결과를 지운다.
 * → editor.abortOnError 결과
 */
export function recoverFromFault({ editor, view, ui, code, error }) {
  const previewCleared = attempt(() => view.hidePreview());
  const res = editor.abortOnError(code, error, { previewCleared, redraw: ui.redraw ?? (() => view.render()) });
  if (ui.syncHandle) attempt(() => ui.syncHandle());
  attempt(() => ui.syncControls());
  attempt(() => ui.clearPreviewLine());
  attempt(() => ui.renderTools());
  attempt(() => ui.renderPlacementList());
  attempt(() => ui.renderResult(res));
  return res;
}
