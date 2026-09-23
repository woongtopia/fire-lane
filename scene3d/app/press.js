/* scene3d/app/press.js — 추가 모드의 캔버스 포인터 사건을 추가 요청으로 바꾼다(DOM 없음)
   ════════════════════════════════════════════════════════════
   app/main.js 는 캔버스의 pointerdown·pointermove·pointerup·pointercancel·
   lostpointercapture 를 여기로 넘기고, 누름을 기록하면 포인터를 캔버스에 잡는다
   (setPointerCapture). 요청할지 말지는 여기서 정하고 node --test 로 확인한다.

   누름 한 번(요청): 지금 켜진 추가 모드에서 주 포인터의 주 버튼으로 누른 뒤, 그 포인터가
   누른 좌표에서 한 번도 움직이지 않고 같은 좌표에서 뗀다. 누르는 중에 추가 모드를
   취소했다 다시 켰으면(editor.addSession 이 바뀜) 그 누름은 요청이 아니다.
   끌기(요청 아님): 누른 뒤 좌표가 바뀐 이동이 한 번이라도 있었다. 원위치로 돌아와
   떼도 끌기다(시작·끝 좌표만 보면 왕복 드래그를 누름으로 잘못 본다).
   ★ 흔들림 허용 픽셀을 두지 않는다. 판정 숫자가 되므로 근거 없이 만들지 않는다
     (PLAN #101). 터치에서 손가락이 조금 흔들린 누름도 끌기로 보며, 이때 추가 모드는
     그대로 두어 다시 누를 수 있다.
   ★ 끌기이면 지면 선택도 요청도 하지 않고 편집 상태를 바꾸지 않는다.
   ════════════════════════════════════════════════════════════ */

const isMainButton = (e) => e.isPrimary && e.button === 0;

/**
 * editor  core/editor.js 편집기(isAdding, addSession, requestAdd)
 * pick    포인터 사건 → view.pickGround 결과
 * 돌려주는 up(e) 결과: null(추가 모드가 아니거나 주 버튼이 아님) | { dragged: true } | requestAdd 결과
 */
export function createAddPointer({ editor, pick }) {
  let press = null;  // { id, x, y, moved, session }

  return Object.freeze({
    /** 추가 모드에서 주 버튼으로 누르면 기록한다. 기록했으면 true(포인터 잡기용). */
    down(e) {
      if (!isMainButton(e)) {
        // 보조 버튼은 기록을 바꾸지 않는다. 누르는 중에 두 번째 손가락이 닿으면(확대·회전
        // 몸짓) 누름 한 번이 아니다.
        if (press && !e.isPrimary) press.moved = true;
        return false;
      }
      press = editor.isAdding()
        ? { id: e.pointerId, x: e.clientX, y: e.clientY, moved: false, session: editor.addSession() }
        : null;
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
      if (!editor.isAdding() || !isMainButton(e)) return null;
      const p = press;
      press = null;
      const still = p !== null && p.session === editor.addSession() && p.id === e.pointerId && !p.moved
        && p.x === e.clientX && p.y === e.clientY;
      return still ? editor.requestAdd(pick(e)) : { dragged: true };
    },
  });
}
