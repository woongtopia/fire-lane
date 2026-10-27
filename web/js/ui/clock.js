/* Fire-Lane · 지도 우상단 시계 — 현재 시간 · 발생 시간
   ────────────────────────────────────────────────────────────
   ★ 「발생 시간」은 od.js 가 도착(신고 지점)을 넣을 때 S.od.incidentAt 에
     남긴 시각이다(2026-10-27 사용자 요청으로 「사건 입력」에서 이름을 바꿨다). 실제 신고 접수 기관 연동이 아니라 이 화면에 도착지를
     입력한 시각이다(PRD §2.3: 신고 입력은 기존 출발·도착·차량 UI 로 한다).
   ★ 「발생 시간」을 누르면 시계 다이얼(ui/time-dial.js)이 열려 시각을 직접
     고친다(2026-10-27 사용자 요청 — Android Material TimePicker 느낌).
     직접 넣은 시각은 S.od.incidentManual=true 로 표시하고(화면에는 따로 표시하지
     않는다 — 2026-10-27 사용자 요청으로 「직접」 꼬리표를 뺐다), od.js 는 그 뒤
     도착지를 바꿔도 덮어쓰지 않는다. 도착지를 비우면 함께 지운다.
     S.od 는 od.js 의 정본이지만 이 두 필드는 시계가 쓰는 값이라 여기서 쓴다.
   ★ 예상 도착은 보여 주지 않는다. 주행속도 자료가 없어 소요시간을
     계산하지 않기로 했다(DECISIONS «빠른·안전 경로»: 소요시간 미산출).
     시간을 만들어 넣으면 관제사가 근거 없는 도착 시각을 믿게 된다.
   ★ 그리는 곳은 index.html 의 #hud-clock 하나다. 도착지 변경은 od.js 가
     refreshClock() 으로 바로 알리고, 분이 바뀌는 것은 1초마다 다시 그린다.
     다이얼이 열려 있는 동안은 현재 시간 글자만 갱신해 다이얼을 지우지 않는다.
   ──────────────────────────────────────────────────────────── */
import { S } from "../state.js";
import { createTimeDial } from "./time-dial.js";

const pad = n => String(n).padStart(2, "0");
export const hhmm = d => `${pad(d.getHours())}:${pad(d.getMinutes())}`;

/* 글자 오른쪽의 연필. 누르면 고칠 수 있다는 표시다. */
const PENCIL_SVG = `<svg class="hud-pencil" viewBox="0 0 16 16" aria-hidden="true" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round"><path d="M11.3 2.2l2.5 2.5L5.5 13H3v-2.5z"/><path d="M9.8 3.7l2.5 2.5"/></svg>`;

/* "HH:MM"(또는 "HHMM") 을 오늘 그 시각(ms)으로 바꾼다. 접수 시각은 미래일 수 없으므로
   지금보다 뒤면 어제로 본다(자정 직후 입력). 형식이 틀리면 null. */
export function incidentFromTime(text, now = new Date()){
  const m = /^(\d{1,2}):?(\d{2})$/.exec(String(text || "").trim());
  if(!m) return null;
  const h = Number(m[1]), min = Number(m[2]);
  if(h > 23 || min > 59) return null;
  const at = new Date(now.getFullYear(), now.getMonth(), now.getDate(), h, min, 0, 0);
  if(at.getTime() > now.getTime()) at.setDate(at.getDate() - 1);
  return at.getTime();
}

export function clockHTML(now, incidentAt, { manual = false, editing = false } = {}){
  const incident = incidentAt != null ? hhmm(new Date(incidentAt)) : null;
  const title = editing ? "아래 다이얼에서 접수 시각을 고릅니다"
    : incident
      ? `${manual ? "직접 입력한" : "이 화면에 도착(신고 지점)을 입력한"} 시각 · 눌러서 고치기`
      : "도착(신고 지점)을 아직 입력하지 않았습니다 · 눌러서 접수 시각 직접 입력";
  return `<div class="hud-now"><span>현재 시간</span><b>${hhmm(now)}</b></div>
    <button type="button" class="hud-incident${incident ? "" : " empty"}${editing ? " editing" : ""}" data-act="incident-edit"
      aria-expanded="${editing}" title="${title}"><span>발생 시간</span>${PENCIL_SVG}<b>${incident ?? "미입력"}</b></button>
    ${editing ? `<div class="hud-dial-host"></div>` : ""}`;
}

let ACTIVE = null;

/* od.js 가 도착지를 바꿀 때 부른다. 시계가 없으면(테스트·다른 화면) 아무것도 안 한다. */
export function refreshClock(){ ACTIVE?.render(); }

export function initClock({ host = document.getElementById("hud-clock"), now = () => new Date() } = {}){
  if(!host) return null;
  let last = "", editing = false, dial = null;
  const render = () => {
    const current = now();
    if(editing){
      // 다이얼을 살려 둔다. 분이 바뀌면 현재 시간 글자만 바꾼다.
      const b = host.querySelector(".hud-now b");
      if(b && b.textContent !== hhmm(current)) b.textContent = hhmm(current);
      return;
    }
    const html = clockHTML(current, S.od?.incidentAt ?? null, { manual:Boolean(S.od?.incidentManual) });
    if(html !== last){ last = html; host.innerHTML = html; }
  };
  const close = () => { editing = false; dial = null; last = ""; render(); };
  const open = () => {
    editing = true; last = "";
    // 다이얼은 항상 현재 시각에서 시작한다(2026-10-27 사용자 요청). 기존 발생 시간은
    // 버튼 글자에 남아 있고, 확인하기 전까지는 바뀌지 않는다.
    const current = now(), start = current;
    host.innerHTML = clockHTML(current, S.od?.incidentAt ?? null, { editing:true });
    dial = createTimeDial({ hours:start.getHours(), minutes:start.getMinutes(),
      onConfirm({ hours, minutes }){
        const at = incidentFromTime(`${pad(hours)}:${pad(minutes)}`, now());
        if(at != null && S.od){ S.od.incidentAt = at; S.od.incidentManual = true; }
        close();
      },
      onCancel:close });
    host.querySelector(".hud-dial-host").append(dial.el);
    dial.el.querySelector("[data-act=dial-ok]")?.focus({ preventScroll:true });
  };
  const onClick = e => {
    const act = e.target.closest?.("[data-act]")?.dataset.act;
    if(act === "incident-edit") editing ? close() : open();
  };
  const onKey = e => { if(editing && e.key === "Escape") close(); };
  host.addEventListener("click", onClick);
  host.addEventListener("keydown", onKey);
  render();
  const timer = setInterval(render, 1000);
  timer.unref?.();   // node 에서 프로세스를 붙들지 않는다. 브라우저의 숫자 id 에는 없다.
  const clock = { render, isEditing:() => editing, get dial(){ return dial; },
    stop(){
      clearInterval(timer);
      host.removeEventListener("click", onClick);
      host.removeEventListener("keydown", onKey);
      if(ACTIVE === clock) ACTIVE = null;
    } };
  ACTIVE = clock;
  return clock;
}
