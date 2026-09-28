/* scene3d/app/press.js — 캔버스 포인터 사건을 추가·선택 요청으로 바꾼다(DOM 없음)
   ════════════════════════════════════════════════════════════
   app/main.js 는 캔버스의 pointerdown·pointermove·pointerup·pointercancel·
   lostpointercapture 를 추가 포인터와 선택 포인터 모두에 넘기고, 둘 중 하나라도 누름을
   기록하면 포인터를 캔버스에 잡는다(setPointerCapture). 요청할지 말지는 여기서 정하고
   node --test 로 확인한다. 누름 규칙은 createPress 한 곳에 있다.

   누름 한 번(요청): 지금 켜진 도구에서 주 포인터의 주 버튼으로 누른 뒤, 그 포인터가
   누른 좌표에서 한 번도 움직이지 않고 같은 좌표에서 뗀다. 누르는 중에 도구가 바뀌었으면
   (editor.addSession·selectSession 이 바뀜) 그 누름은 요청이 아니다.
   끌기(요청 아님): 누른 뒤 좌표가 바뀐 이동이 한 번이라도 있었다. 원위치로 돌아와
   떼도 끌기다(시작·끝 좌표만 보면 왕복 드래그를 누름으로 잘못 본다).
   ★ 흔들림 허용 픽셀을 두지 않는다. 판정 숫자가 되므로 근거 없이 만들지 않는다
     (PLAN #101). 터치에서 손가락이 조금 흔들린 누름도 끌기로 본다.
   ★ 추가 도구의 끌기는 { dragged: true } 로 알린다(추가 모드는 그대로). 선택 도구의
     끌기는 시점 회전이라 결과가 없다(null). 끌기이면 누른 곳 판정도 요청도 하지 않는다.
   ★ Esc(pressEscape)는 진행 중인 누름 기록을 먼저 모두 버린다. Esc 는 도구를 바꾸지 않을
     수 있어(선택 해제) 세션 번호만으로는 거르지 못한다. 버리지 않으면 누른 채 Esc 로
     선택을 풀고 떼는 순간 그 누름이 선택 요청이 되어 선택이 되살아난다(2026-09-23 검토).
   ════════════════════════════════════════════════════════════ */

const isMainButton = (e) => e.isPrimary && e.button === 0;

/**
 * 누름 한 번 규칙.
 * armed()      지금 이 도구가 누름을 받는가
 * session()    지금 도구의 번호(도구가 바뀌면 달라진다)
 * request(e)   누름 한 번일 때 부를 요청
 * dragResult() 누름 한 번이 아닐 때 돌려줄 값
 * up(e) 결과: null(도구가 아니거나 주 버튼이 아님) | dragResult() | request(e) 결과
 */
function createPress({ armed, session, request, dragResult }) {
  let press = null;  // { id, x, y, moved, session }

  return Object.freeze({
    /** 이 도구에서 주 버튼으로 누르면 기록한다. 기록했으면 true(포인터 잡기용). */
    down(e) {
      if (!isMainButton(e)) {
        // 보조 버튼은 기록을 바꾸지 않는다. 누르는 중에 두 번째 손가락이 닿으면(확대·회전
        // 몸짓) 누름 한 번이 아니다.
        if (press && !e.isPrimary) press.moved = true;
        return false;
      }
      press = armed() ? { id: e.pointerId, x: e.clientX, y: e.clientY, moved: false, session: session() } : null;
      return press !== null;
    },
    /** 누른 포인터가 누른 좌표를 벗어나면 끌기로 표시한다. 한 번 표시하면 되돌리지 않는다. */
    move(e) {
      if (press && e.pointerId === press.id && (e.clientX !== press.x || e.clientY !== press.y)) press.moved = true;
    },
    /** pointercancel·포인터 잡기 해제. 다음 뗌은 요청이 아니다. */
    cancel() {
      press = null;
    },
    up(e) {
      if (!armed() || !isMainButton(e)) return null;
      const p = press;
      press = null;
      const still = p !== null && p.session === session() && p.id === e.pointerId && !p.moved
        && p.x === e.clientX && p.y === e.clientY;
      return still ? request(e) : dragResult();
    },
  });
}

/**
 * 추가 도구. editor(isAdding, addSession, requestAdd), pick: 포인터 사건 → view.pickGround 결과.
 * up(e) 결과: null | { dragged: true } | requestAdd 결과
 */
export function createAddPointer({ editor, pick }) {
  return createPress({
    armed: () => editor.isAdding(),
    session: () => editor.addSession(),
    request: (e) => editor.requestAdd(pick(e)),
    dragResult: () => ({ dragged: true }),
  });
}

/**
 * 선택 도구. editor(isSelecting, selectSession, requestSelect), pick: 포인터 사건 → view.pickVehicle 결과.
 * up(e) 결과: null(끌기·도구 아님) | requestSelect 결과
 */
export function createSelectPointer({ editor, pick }) {
  return createPress({
    armed: () => editor.isSelecting(),
    session: () => editor.selectSession(),
    request: (e) => editor.requestSelect(pick(e)),
    dragResult: () => null,
  });
}

/**
 * Esc. 진행 중인 누름을 모두 버린 뒤, 추가 중이면 추가를 취소하고 아니면 선택을 푼다.
 * pointers 는 캔버스에 연결한 포인터 전부(createAddPointer·createSelectPointer).
 * → { addCancelled: true } | { selection: editor.clearSelection() 결과 }
 */
export function pressEscape({ editor, pointers }) {
  pointers.forEach((p) => p.cancel());
  if (editor.isAdding()) {
    editor.cancelAdd();
    return { addCancelled: true };
  }
  return { selection: editor.clearSelection() };
}
