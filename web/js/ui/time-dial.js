/* Fire-Lane · 시계 다이얼 시각 선택기
   ────────────────────────────────────────────────────────────
   ★ Android Material 3 TimePicker 의 다이얼 모양을 본뜬 24시간 선택기다
     (2026-10-27 사용자 요청). 외부 라이브러리 없이 SVG 하나로 그린다.
     위: 취소 / 확인 (2026-10-27 사용자 요청 — 「발생 시간」 줄과 시:분 표시
     사이, 가운데 정렬) · 그 아래: 「HH : MM」 표시(누르면 시/분 선택 전환)
     · 맨 아래: 다이얼.
   ★ 시 다이얼은 24시간 두 겹이다 — 바깥 고리 1~12, 안쪽 고리 13~23·00.
     분 다이얼은 5분 눈금을 보이고 끌면 1분 단위로 맞춘다.
   ★ 시를 고르면 자동으로 분 선택으로 넘어간다(Material 과 같다).
   ★ 좌표 계산은 getBoundingClientRect 를 쓰므로 jsdom 에서는 끌기를
     검증할 수 없다. 숫자 눈금은 data-value 로 클릭해 고를 수 있어
     테스트는 그 경로를 쓴다. 끌기는 브라우저에서 확인한다.
   ──────────────────────────────────────────────────────────── */
const SIZE = 256, C = SIZE / 2, R_OUT = 100, R_IN = 64, R_HAND = 18;
const NS = "http://www.w3.org/2000/svg";
const pad = n => String(n).padStart(2, "0");

/* 각도(0=12시, 시계 방향) → 눈금 index. */
export function angleToIndex(deg, steps){
  const unit = 360 / steps;
  return Math.round(((deg % 360) + 360) % 360 / unit) % steps;
}
/* 다이얼 중심 기준 상대 좌표 → {deg, r}. */
export function pointToPolar(dx, dy){
  const deg = (Math.atan2(dx, -dy) * 180 / Math.PI + 360) % 360;
  return { deg, r:Math.hypot(dx, dy) };
}
/* 시 다이얼: 바깥 고리 index 0→12, 1~11 → 1~11 · 안쪽 고리 index 0→0, 1~11 → 13~23. */
export function hourFromPolar(deg, r){
  const i = angleToIndex(deg, 12);
  const outer = r >= (R_OUT + R_IN) / 2;
  return outer ? (i === 0 ? 12 : i) : (i === 0 ? 0 : i + 12);
}
export function minuteFromPolar(deg){ return angleToIndex(deg, 60); }

const svgEl = (tag, attrs = {}) => {
  const el = document.createElementNS(NS, tag);
  for(const [k, v] of Object.entries(attrs)) el.setAttribute(k, v);
  return el;
};
const polar = (deg, r) => [C + r * Math.sin(deg * Math.PI / 180), C - r * Math.cos(deg * Math.PI / 180)];

export function createTimeDial({ hours = 0, minutes = 0, onConfirm = () => {}, onCancel = () => {} } = {}){
  const state = { mode:"hour", h:hours, m:minutes };
  const root = document.createElement("div");
  root.className = "time-dial";
  root.innerHTML = `
    <div class="time-dial-actions">
      <button type="button" data-act="dial-cancel">취소</button>
      <button type="button" class="primary" data-act="dial-ok">확인</button>
    </div>
    <div class="time-dial-head" role="group" aria-label="선택한 시각">
      <button type="button" class="time-dial-h" data-act="dial-mode" data-mode="hour" aria-label="시 선택"></button>
      <span class="time-dial-colon">:</span>
      <button type="button" class="time-dial-m" data-act="dial-mode" data-mode="minute" aria-label="분 선택"></button>
    </div>
    <div class="time-dial-face"></div>`;
  const face = root.querySelector(".time-dial-face");
  const svg = svgEl("svg", { viewBox:`0 0 ${SIZE} ${SIZE}`, role:"application",
    "aria-label":"시계 다이얼 · 숫자를 누르거나 끌어서 고릅니다" });
  face.append(svg);

  const draw = () => {
    svg.replaceChildren();
    svg.append(svgEl("circle", { cx:C, cy:C, r:R_OUT + 20, class:"dial-bg" }));
    const hour = state.mode === "hour";
    const value = hour ? state.h : state.m;
    const [deg, r] = hour
      ? [(state.h % 12) * 30, state.h === 0 || state.h > 12 ? R_IN : R_OUT]
      : [state.m * 6, R_OUT];
    const [hx, hy] = polar(deg, r);
    svg.append(svgEl("line", { x1:C, y1:C, x2:hx, y2:hy, class:"dial-hand" }));
    svg.append(svgEl("circle", { cx:C, cy:C, r:4, class:"dial-center" }));
    svg.append(svgEl("circle", { cx:hx, cy:hy, r:R_HAND, class:"dial-knob" }));
    const labels = hour
      ? [...Array(12).keys()].map(i => ({ v:i === 0 ? 12 : i, deg:i * 30, r:R_OUT }))
          .concat([...Array(12).keys()].map(i => ({ v:i === 0 ? 0 : i + 12, deg:i * 30, r:R_IN, inner:true })))
      : [...Array(12).keys()].map(i => ({ v:i * 5, deg:i * 30, r:R_OUT }));
    for(const l of labels){
      const [x, y] = polar(l.deg, l.r);
      const g = svgEl("g", { class:`dial-label${l.inner ? " inner" : ""}${l.v === value ? " on" : ""}`,
        "data-value":l.v, role:"button", tabindex:"0", "aria-label":hour ? `${l.v}시` : `${l.v}분` });
      g.append(svgEl("circle", { cx:x, cy:y, r:R_HAND, class:"dial-hit" }));
      const t = svgEl("text", { x, y, "text-anchor":"middle", "dominant-baseline":"central" });
      t.textContent = hour ? String(l.v) : pad(l.v);
      g.append(t);
      svg.append(g);
    }
    if(!hour && state.m % 5){
      // 1분 단위로 맞춘 값은 눈금이 없으니 손잡이 안에 숫자를 보인다.
      const t = svgEl("text", { x:hx, y:hy, "text-anchor":"middle", "dominant-baseline":"central", class:"dial-knob-text" });
      t.textContent = pad(state.m);
      svg.append(t);
    }
    root.querySelector(".time-dial-h").textContent = pad(state.h);
    root.querySelector(".time-dial-m").textContent = pad(state.m);
    root.querySelector(".time-dial-h").classList.toggle("on", hour);
    root.querySelector(".time-dial-m").classList.toggle("on", !hour);
    root.querySelector(".time-dial-h").setAttribute("aria-pressed", String(hour));
    root.querySelector(".time-dial-m").setAttribute("aria-pressed", String(!hour));
  };
  const setValue = v => { if(state.mode === "hour") state.h = v; else state.m = v; draw(); };
  const setMode = mode => { state.mode = mode; draw(); };

  /* 끌기·누르기: svg 좌표계로 바꿔 각도·반지름을 구한다. */
  let dragging = false;
  const valueAt = e => {
    const box = svg.getBoundingClientRect();
    if(!box.width) return null;
    const scale = SIZE / box.width;
    const { deg, r } = pointToPolar((e.clientX - box.left) * scale - C, (e.clientY - box.top) * scale - C);
    return state.mode === "hour" ? hourFromPolar(deg, r) : minuteFromPolar(deg);
  };
  svg.addEventListener("pointerdown", e => {
    const v = valueAt(e);
    if(v == null) return;
    dragging = true; svg.setPointerCapture?.(e.pointerId); setValue(v); e.preventDefault();
  });
  svg.addEventListener("pointermove", e => { if(dragging){ const v = valueAt(e); if(v != null) setValue(v); } });
  const endDrag = () => {
    if(!dragging) return;
    dragging = false;
    if(state.mode === "hour") setMode("minute");   // 시를 고르면 분으로 넘어간다
  };
  svg.addEventListener("pointerup", endDrag);
  svg.addEventListener("pointercancel", endDrag);
  /* 눈금 직접 클릭(키보드·테스트 경로). 끌기 뒤의 click 은 dragging 이 끝난 뒤라 값이 같아 무해하다. */
  svg.addEventListener("click", e => {
    const g = e.target.closest?.("[data-value]");
    if(!g) return;
    setValue(Number(g.dataset.value));
    if(state.mode === "hour") setMode("minute");
  });
  svg.addEventListener("keydown", e => {
    const g = e.target.closest?.("[data-value]");
    if(g && (e.key === "Enter" || e.key === " ")){ e.preventDefault(); g.dispatchEvent(new MouseEvent("click", { bubbles:true })); }
  });
  root.addEventListener("click", e => {
    const act = e.target.closest?.("[data-act]")?.dataset.act;
    if(act === "dial-mode") setMode(e.target.closest("[data-mode]").dataset.mode);
    else if(act === "dial-ok") onConfirm({ hours:state.h, minutes:state.m });
    else if(act === "dial-cancel") onCancel();
  });
  draw();
  return { el:root, get state(){ return { ...state }; }, setMode, setValue };
}
