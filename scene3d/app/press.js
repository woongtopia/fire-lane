/* scene3d/app/press.js — 캔버스 포인터·키 입력을 추가·선택·이동·회전 요청으로 바꾼다(DOM 없음)
   ════════════════════════════════════════════════════════════
   app/main.js 는 캔버스의 pointermove·pointerup 을 추가·선택·이동·회전 포인터 모두에 넘긴다.
   pointercancel·lostpointercapture 는 주 포인터의 것만 모두의 cancel 로 넘기고 두 번째 손가락의
   것은 버린다(진행 중인 누름·이동·회전을 지킨다. 두 번째 손가락의 누름은 down 에서 끌기로 표시한다).
   pointerdown 도 모두에 넘기되, 회전 고리를 누르면 이동·선택 포인터에는 down 대신 cancel 을 불러
   그 누름을 받지 않는다. 하나라도 누름을 기록하면 포인터를 캔버스에 잡는다(setPointerCapture).
   요청할지 말지는 여기서 정하고
   node --test 로 확인한다. 누름 한 번 규칙은 createPress 한 곳에 있다.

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
   ★ 이동(createMovePointer): 선택 도구에서 선택한 차량(보라)을 주 버튼으로 누르면 기록하고,
     앱은 그 누름 동안 시점 회전을 끈다. 다른 차·빈 곳을 누르면 기록하지 않아 끌면 시점이
     돈다. 누른 좌표에서 처음 움직일 때 이동을 시작하고(editor.beginMove), 떼면 뗀 좌표로
     확정을 요청한다(commitMove). 움직이지 않고 떼면 이동이 아니다(선택 포인터가 같은 차
     재선택으로 처리한다). 누르는 중에 도구가 바뀌었거나, 이동 중에 다른 포인터로 떼거나,
     포인터를 잃거나 Esc 면 이동을 취소한다. 두 번째 손가락은 무시한다(시점 회전도 꺼져 있다).
   ★ 회전(createRotatePointer): 선택 도구에서 선택한 차의 회전 고리를 주 버튼으로 누르면 기록하고,
     앱은 그 누름 동안 시점 회전을 끄며 같은 누름을 선택 요청으로 받지 않는다. 처음 움직일 때
     회전을 시작하고(editor.beginRotate), 방향 = 시작 방향 + (지금 포인터 방위 − 누른 곳 방위)다.
     방위는 차 중심에서 지면 평면 점을 향한 방위각이라 고리의 어디를 잡아도 튀지 않는다. 떼면
     그 방향으로 확정을 요청한다(commitRotate). 끄는 동안의 방향은 ROTATE_DRAG_STEP_DEG(1°) 단위로,
     Shift 를 누르고 있으면 ROTATE_DRAG_SHIFT_STEP_DEG(15°) 단위로 맞춘다(2026-09-29 사용자 결정).
     취소 규칙은 이동과 같다.
   ★ 버튼·Q·E 키는 한 번에 ROTATE_STEP_DEG 씩 돌린다(2026-09-29 사용자 결정 90°). 각도 입력 칸의
     글자는 readAngleInput 이 숫자로만 바꾸고, 범위 확인은 편집기가 한다(고치지 않고 거부한다).
   ════════════════════════════════════════════════════════════ */
import { azimuthDeg, normalizeDeg } from "../core/geometry.js";

const isMainButton = (e) => e.isPrimary && e.button === 0;

/** 버튼·Q·E 키 한 번의 회전(도). 2026-09-29 사용자 결정. 표시·조작 단위이며 배치 판정 숫자가 아니다. */
export const ROTATE_STEP_DEG = 90;

/**
 * 고리 끌기의 각도 단위(도). 끌면 1°, Shift 를 누른 채 끌면 15° 의 배수로 맞춘다(2026-09-29 사용자 결정. 그림·3D
 * 편집 도구에서 흔한 방식이다). 손으로 끈 소수 각도는 포인터 1픽셀의 흔적이라 의미가 없어 기록·목록을 깔끔하게 한다.
 * 정밀한 각도는 입력 칸으로 넣는다(소수 허용). 조작 단위이며 배치 판정 규칙의 숫자가 아니다.
 */
export const ROTATE_DRAG_STEP_DEG = 1;
export const ROTATE_DRAG_SHIFT_STEP_DEG = 15;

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
 * 이동 도구. editor(isSelecting, selectedId, selectSession, beginMove, isMoving, moveSession,
 * commitMove, cancelMove), pickVehicle: 포인터 사건 → view.pickVehicle 결과,
 * pickGround: 포인터 사건 → 끌고 있는 차를 뺀 view.pickGround 결과.
 */
export function createMovePointer({ editor, pickVehicle, pickGround }) {
  let press = null;  // { id, x, y, target, session, began: beginMove 결과 | null }

  /** 이동 중인 누름을 버리고 편집기의 이동도 취소한다. 취소했으면 cancelMove 결과, 아니면 null. */
  function drop() {
    const p = press;
    press = null;
    return p?.began?.ok && editor.isMoving() ? editor.cancelMove() : null;
  }

  return Object.freeze({
    /** 선택한 차량을 주 버튼으로 누르면 기록한다. 기록했으면 true(앱은 시점 회전을 끄고 포인터를 잡는다). */
    down(e) {
      if (!isMainButton(e)) return false;  // 두 번째 손가락·보조 버튼은 기록을 바꾸지 않는다
      drop();
      const target = editor.selectedId();
      if (!editor.isSelecting() || target === null) return false;
      const pick = pickVehicle(e);
      if (!pick?.ok || pick.placementId !== target) return false;
      press = { id: e.pointerId, x: e.clientX, y: e.clientY, target, session: editor.selectSession(), began: null };
      return true;
    },
    /**
     * 누른 포인터가 처음 좌표를 벗어나면 이동을 시작한다. 그때만 { began: beginMove 결과 } 를,
     * 누르는 중 도구가 바뀌어 누름을 버렸으면 { dropped: true } 를, 그 밖에는 null 을 돌려준다.
     */
    move(e) {
      if (!press || press.began || e.pointerId !== press.id) return null;
      if (e.clientX === press.x && e.clientY === press.y) return null;
      if (press.session !== editor.selectSession()) {
        press = null;
        return { dropped: true };
      }
      press.began = editor.beginMove(press.target);
      return { began: press.began };
    },
    /**
     * 뗌. 이동 중이면 뗀 곳으로 확정을 요청한다. → null(이동이 아님) | cancelMove 결과 | commitMove 결과
     */
    up(e) {
      if (!press || !isMainButton(e)) return null;
      const p = press;
      if (!p.began?.ok) {
        press = null;
        return null;
      }
      if (e.pointerId !== p.id || editor.moveSession() === null) return drop();
      press = null;
      return editor.commitMove(pickGround(e));
    },
    /** pointercancel·포인터 잡기 해제·Esc. 이동 중이었으면 취소한다. → null | cancelMove 결과 */
    cancel() {
      return drop();
    },
    /** 선택한 차를 누르고 있는가(앱이 시점 회전을 다시 켤 때 본다). */
    holding: () => press !== null,
  });
}

/**
 * 회전 고리 포인터. editor(isSelecting, selectedId, selectSession, beginRotate, isRotating, rotateSession,
 * commitRotate, cancelRotate), pickHandle: 포인터 사건 → view.pickRotateHandle 결과(참거짓),
 * pickPlane: 포인터 사건 → view.pickGroundPlane 결과({ ok, point }).
 */
export function createRotatePointer({ editor, pickHandle, pickPlane }) {
  // { id, x, y, target, session, at: 누른 곳의 지면 평면 점 | null, began: beginRotate 결과 | null,
  //   start: 누른 곳의 방위 | null, heading: 마지막으로 계산한 방향 | null }
  let press = null;

  function drop() {
    const p = press;
    press = null;
    return p?.began?.ok && editor.isRotating() ? editor.cancelRotate() : null;
  }

  const planePoint = (e) => {
    const r = pickPlane(e);
    return r?.ok ? r.point : null;
  };

  /**
   * 포인터 e 의 방향(1°, shift 면 15° 단위). 누른 곳이나 지금 곳의 방위를 정할 수 없으면 null. 뗄 때는 마지막 미리보기의
   * 단위(press.shift)를 넘겨, Shift 를 누르거나 뗀 뒤 움직이지 않고 떼도 보이던 방향과 다르게 확정하지 않는다.
   */
  function headingAt(e, shift = e.shiftKey) {
    const p = planePoint(e);
    const now = press.start === null || p === null ? null : azimuthDeg(press.began.center_m, p);
    if (now === null) return null;
    // 끈 방향을 단위의 배수로 맞춘다. 360 으로 반올림되면 같은 방향인 0 이다.
    const step = shift ? ROTATE_DRAG_SHIFT_STEP_DEG : ROTATE_DRAG_STEP_DEG;
    return normalizeDeg(Math.round(normalizeDeg(press.began.heading_deg + (now - press.start)) / step) * step);
  }

  return Object.freeze({
    /** 선택한 차의 회전 고리를 주 버튼으로 누르면 기록한다. 기록했으면 true. */
    down(e) {
      if (!isMainButton(e)) return false;
      drop();
      const target = editor.selectedId();
      if (!editor.isSelecting() || target === null || !pickHandle(e)) return false;
      press = { id: e.pointerId, x: e.clientX, y: e.clientY, target, session: editor.selectSession(),
        at: planePoint(e), began: null, start: null, heading: null, shift: null };
      return true;
    },
    /**
     * 누른 포인터가 처음 좌표를 벗어나면 회전을 시작한다. 그때만 { began: beginRotate 결과 } 를, 누르는 중
     * 도구가 바뀌어 누름을 버렸으면 { dropped: true } 를, 그 밖에는 null 을 돌려준다. 편집기가 아직 회전 중일 때만
     * 방향을 갱신한다.
     */
    move(e) {
      if (!press || e.pointerId !== press.id) return null;
      if (press.began) {
        // 오류 정리 등으로 편집기의 회전이 이미 끝났으면 화면을 다시 읽지 않는다(같은 오류를 되풀이하지 않게).
        if (press.began.ok && editor.isRotating()) {
          press.heading = headingAt(e);
          press.shift = e.shiftKey;
        }
        return null;
      }
      if (e.clientX === press.x && e.clientY === press.y) return null;
      if (press.session !== editor.selectSession()) {
        press = null;
        return { dropped: true };
      }
      press.began = editor.beginRotate(press.target);
      if (press.began.ok) {
        press.start = press.at === null ? null : azimuthDeg(press.began.center_m, press.at);
        press.heading = headingAt(e);
        press.shift = e.shiftKey;
      }
      return { began: press.began };
    },
    /** 지금 끄는 방향(미리보기용). 회전 중이 아니거나 정하지 못했으면 null. */
    heading: () => (press?.began?.ok ? press.heading : null),
    /** 뗌. 회전 중이면 뗀 곳의 방향으로 확정을 요청한다. → null | cancelRotate 결과 | commitRotate 결과 */
    up(e) {
      if (!press || !isMainButton(e)) return null;
      const p = press;
      if (!p.began?.ok) {
        press = null;
        return null;
      }
      if (e.pointerId !== p.id || editor.rotateSession() === null) return drop();
      const heading = headingAt(e, p.shift ?? e.shiftKey);
      press = null;
      return editor.commitRotate(heading);
    },
    /** pointercancel·포인터 잡기 해제·Esc. 회전 중이었으면 취소한다. → null | cancelRotate 결과 */
    cancel() {
      return drop();
    },
    /** 회전 고리를 누르고 있는가. */
    holding: () => press !== null,
  });
}

/** 글자를 받는 칸(입력 칸·글상자·선택 상자·편집 가능 영역)인가. 그 안의 키는 회전 키로 받지 않는다. */
export const isTyping = (target) => ["INPUT", "TEXTAREA", "SELECT"].includes(target?.tagName) || target?.isContentEditable === true;

/**
 * 회전 키. Q 는 반시계, E 는 시계 방향으로 ROTATE_STEP_DEG 돌린다. 한글 입력 상태에서도 같은 자리의
 * 키가 되도록 글자(key)가 아니라 키 자리(code)를 본다. 누르고 있어 반복되는 입력, Ctrl·Alt·Meta 조합,
 * 글자를 받는 칸 안의 키는 받지 않는다. → { by } | null
 */
export function rotateKey(e) {
  if (e.repeat || e.ctrlKey || e.altKey || e.metaKey || isTyping(e.target)) return null;
  if (e.code === "KeyQ") return { by: -ROTATE_STEP_DEG };
  if (e.code === "KeyE") return { by: ROTATE_STEP_DEG };
  return null;
}

/**
 * 각도 입력 칸의 글자 → { to }. 빈칸·숫자가 아닌 글자는 NaN 으로 넘겨 편집기가 거부하게 한다
 * (기본값으로 바꾸지 않는다). 범위(0 이상 360 미만)는 편집기가 확인한다.
 */
export function readAngleInput(text) {
  const s = String(text ?? "").trim();
  return { to: s === "" ? NaN : Number(s) };
}

/**
 * Esc. 진행 중인 누름을 모두 버린 뒤, 이동·고리 회전 중이면 그것만 취소하고(선택은 그대로), 추가
 * 중이면 추가를 취소하고, 아니면 선택을 푼다. pointers 는 캔버스에 연결한 포인터 전부.
 * → { moveCancelled: true } | { rotateCancelled: true } | { addCancelled: true }
 *   | { selection: editor.clearSelection() 결과 }
 */
export function pressEscape({ editor, pointers }) {
  const wasMoving = editor.isMoving();
  const wasRotating = editor.isRotating();
  pointers.forEach((p) => p.cancel());
  if (wasMoving) {
    editor.cancelMove();  // 포인터 기록이 없어도 편집기의 이동을 끝낸다(이미 끝났으면 아무 일도 없다)
    return { moveCancelled: true };
  }
  if (wasRotating) {
    editor.cancelRotate();
    return { rotateCancelled: true };
  }
  if (editor.isAdding()) {
    editor.cancelAdd();
    return { addCancelled: true };
  }
  return { selection: editor.clearSelection() };
}
