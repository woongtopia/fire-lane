/* Fire-Lane · 출발지 · 도착지 지정 (좌측 패널)
   ════════════════════════════════════════════════════════════
   관제사는 "어디에서 어디로" 를 먼저 고정한다. 이 모듈이 그 두 지점을
   받아 S.od 에 싣고, 경로 표시(ui/route.js)에 넘긴다.

   ★ 지정 결과의 정본은 S.od 하나다. 패널·지도·경로가 같은 객체를 본다.

   ★ 칸마다 자기 검색창을 둔다. 2026-09-15 에 패널 위쪽 단순 검색창을
     없앴다(사용자 결정) — 입구가 둘이면 "찾아보기" 와 "지정" 이 헷갈린다.
     색인은 ui/places.js 의 searchPlaces() 한 곳을 쓴다.

   ★ 지정 방법 셋이 전부 setPoint() 한 곳으로 들어온다.
       칸에 검색        상호 · 주소 · 건물 · 도로명
       119 버튼         소방서·안전센터 3곳. **출발·도착 양쪽 다** 고를 수
                        있다(2026-09-15). 도착지가 소방서인 경우도 있다 —
                        차량 이동·소방용수 보충 같은 것이 그렇다.
       지도 클릭        핀 버튼을 누른 뒤 지도를 찍는다
     ★ 이름 없는 지점에 주소를 지어내지 않는다. 근처 상호를 끌어다 붙이면
       관제사는 그 상호를 신고 지점으로 읽는다. 걸리는 것이 없으면 좌표를
       그대로 보여준다.

   ★ 지도 표시는 말풍선 핀이다(icons/odpin.js). 위는 둥글고 아래는 한 점으로
     모인다 — 꼬리 끝이 그 지점이다.

   ★ 경로 계산은 여기서 하지 않는다. ui/route.js 가 파이프라인이 낸
     비용(route_vehicle.json)으로 찾고, 이 파일은 그 요약만 그린다.
     화면이 판정이나 비용을 다시 만들지 않는다(설계 원칙 6).

   ★ S.od 를 state.js 에 선언하지 않고 여기서 얹는다. ui/vehicle.js 의
     S.vehicle 과 같은 방식이다.
   ════════════════════════════════════════════════════════════ */
import { S } from "../state.js";
import { $ } from "../dom.js";
import { searchPlaces } from "./places.js";
import { computeRouteChoices, showRoute, clearRoute, projectRoadPoint } from "./route.js";
import { makeOdPinImage, OD_PIN_W, OD_PIN_H } from "../icons/odpin.js";
import { apartmentPlaces, evidenceRoadId } from "../apartment-candidates.js";
import { refreshClock } from "./clock.js";

/* 색. 출발은 **흰 면에 파란 글자**, 도착은 **파란 면에 흰 글자**다.
   ★ 2026-09-15 ①. 빨강을 버렸다. 붉은 핀은 소화전 마커(빨강 104개)
     사이에서 안 보인다 — 화면에서 제일 많은 색을 지정 핀에 쓰면 "찍은
     지점" 이 배경이 된다. 흰 면은 이 지도에서 유일하고 판정 4색 어디와도
     겹치지 않는다.
   ★ 2026-09-15 ②. 둘을 맞바꿨다(사용자 요청). 채운 면이 더 무거우므로
     **도착(신고 지점)** 이 그쪽을 갖는다 — 출동 화면에서 먼저 찾아야 하는
     것은 출발지가 아니라 불난 곳이다.
   ★ 둘은 같은 색조의 뒤집힌 짝이다. 서로 다른 두 색을 쓰면 "파랑과 빨강이
     각각 무슨 뜻인가" 를 또 외워야 한다. 지금은 핀 안의 글자가 뜻을 지고
     색은 '같은 한 쌍' 이라는 것만 말한다.
   accent = 지면의 점·패널 강조에 쓰는 대표색. */
const ROLE = {
  from: { tag:"출발", title:"출발지", accent:"#1f6feb", ph:"출발지 검색",
          pin:{ fill:"#ffffff", ink:"#1f6feb", line:"#1f6feb" } },
  to  : { tag:"도착", title:"도착지", accent:"#3d8dff", ph:"도착지 · 신고 지점 검색",
          pin:{ fill:"#3d8dff", ink:"#ffffff", line:"#ffffff" } },
};
const EMPTY = { type:"FeatureCollection", features:[] };

/* c는 원래 장소, roadC는 사용자가 별도로 지정한 도로 지점이다.
   picking의 역할은 기존 지도 이벤트에서도 읽으므로 문자열로 유지한다. */
const OD = { from:null, to:null, picking:null, pickMode:null,
  /* 도착(신고 지점)을 입력한 시각(ms). 지도 우상단 시계(ui/clock.js)가 「발생 시간」으로
     보여 준다. 실제 신고 접수 기관 연동이 아니라 이 화면에 도착지를 넣은 시각이다.
     incidentManual 은 시계에서 직접 고친 시각이라는 표시다 — 도착지를 바꿔도 덮지 않는다. */
  incidentAt:null, incidentManual:false };
S.od = OD;

let HOST = null;        // #od. 안쪽 요소는 전부 여기서 찾는다
let INITIALIZED = false; // 기본 출발지는 첫 진입에만 넣고 사용자 변경·비우기를 보존한다.
let STATIONS = [];      // stations.geojson 에서 뽑은 소방서·안전센터
let ROWS = [];          // 지금 펼친 목록의 내용
let MODE = null;        // "search" | "sta"
let SEL = -1;           // 목록에서 키보드로 고른 줄
let OPEN = null;        // 목록을 펼친 칸
let ROUTE = null;       // ui/route.js 가 낸 마지막 요약
let ROUTE_CHOICES = null; // 일반 GIS의 빠른·안전 후보. 판정·계산은 route.js가 담당한다.
const ROUTE_POLICY = "safe";
let ROUTE_REVIEW = null; // 현재 선택 경로의 노랑 구간 CCTV 사진 모아보기·판단 창. 경로 계산과 분리한다.
let ROUTE_PHOTOS = null; // 기본 GIS의 현재 선택 경로 CCTV 조회. 경로 계산과 분리한다.
let ROUTE_BREAKDOWN_OPEN = false; // 요약 카드의 「N구간」을 눌러 판정별 길이를 펼친 상태. 경로를 다시 계산해도 유지한다.
let ROUTE_OPTIONS = () => ({}); // 현재 차량·사진·유효 판단의 평가 함수.
let ON_ENDPOINTS_CHANGE = () => {}; // 사용자 입력 변경만 전달한다. 분석 뒤 경로 재계산과 구분한다.
let ON_ROUTE_SHOWN = () => {}; // 경로를 다시 그릴 때마다 전달한다(#462 G1 응답시간 계측).
let ENDPOINTS_KEY = "";
let reviewTimer=null, routeGeneration=0, historyContext=null;
let renderedEvidence=null; // 마지막 경로 계산에 사용한 공용 신고 응답.
let lastJudgments=null, heldGuide=null;
const priorRoadRoutes=new Map();
let PICK_ERROR = "";    // 도로 지정 중 자료가 없으면 이전 지점을 보존한다

const esc = s => String(s ?? "").replace(/[&<>"]/g,
  c => ({ "&":"&amp;", "<":"&lt;", ">":"&gt;", "\"":"&quot;" }[c]));

/* 이름이 없는 지점은 좌표가 곧 이름이다. 소수점 5자리면 1m 남짓이다. */
const coordText = c => `${c[0].toFixed(5)}, ${c[1].toFixed(5)}`;

/* 직선거리. 거리 공식을 또 구현하지 않고 maplibre 의 LngLat.distanceTo 를
   쓴다. */
function straightMeters(){
  if(!(OD.from && OD.to)) return null;
  const L = ([lng, lat]) => new maplibregl.LngLat(lng, lat);
  return L(OD.from.c).distanceTo(L(OD.to.c));
}
const metersText = m => m == null ? "—"
  : m < 1000 ? `${Math.round(m)} m` : `${(m / 1000).toFixed(2)} km`;

/* 예상 시간(가정 30 km/h 환산)은 2026-10-28 화면에서 뺐다(DECISIONS §365). 근거 없는 속도
   가정을 화면에 두지 않는다. 실제 도달 소요는 nfa_dispatch_119 의 출동지령·현장도착 차이가
   들어오면 그때 다시 정한다(PLAN #77). */

/* ── 지도 표시 ───────────────────────────────────────────────
   말풍선(icons/odpin.js) + 꼭지 아래의 작은 점. 점은 정확한 자리를 남긴다 —
   말풍선만 있으면 피치를 준 화면에서 "어느 지면인가" 가 몇 미터씩 흔들린다. */
const bake = cv => cv.getContext("2d").getImageData(0, 0, OD_PIN_W, OD_PIN_H);
const roleColor = ["match", ["get","role"], "from", ROLE.from.accent, ROLE.to.accent];

function addLayers(){
  const map = S.map;
  map.addSource("od", { type:"geojson", data:EMPTY });
  Object.entries(ROLE).forEach(([key, r]) => {
    const img = "od-pin-" + key;
    if(!map.hasImage(img))
      map.addImage(img, bake(makeOdPinImage(r.tag, r.pin)), { pixelRatio:2 });
  });
  map.addLayer({ id:"od-dot", type:"circle", source:"od",
    paint:{ "circle-radius":3.5, "circle-color":roleColor,
      "circle-stroke-color":"#ffffff", "circle-stroke-width":1.6 }});
  map.addLayer({ id:"od-pin", type:"symbol", source:"od",
    layout:{ "icon-image":["match", ["get","role"], "from", "od-pin-from", "od-pin-to"],
      "icon-anchor":"bottom", "icon-allow-overlap":true, "icon-ignore-placement":true,
      /* 꼭지가 이미지 바닥에서 3px 위에 있다. 그만큼 내려 지점에 맞춘다. */
      "icon-offset":[0, 3],
      "icon-size":["interpolate",["linear"],["zoom"],13,.8,17,1] }});
}

function redraw(){
  const src = S.map && S.map.getSource && S.map.getSource("od");
  if(!src) return;
  src.setData({ type:"FeatureCollection",
    features: Object.keys(ROLE).filter(k => OD[k]).map(k => ({
      type:"Feature", geometry:{ type:"Point", coordinates:OD[k].c },
      properties:{ role:k, name:OD[k].name } })) });
}

/* ── 패널 ────────────────────────────────────────────────────
   ★ 안쪽 요소에 id 를 주지 않는다. 실행 중에 만드는 것이라 index.html 에
     없고, tests/test_contract.py::test_web_dom_refs_exist 가 "js 가
     참조하는 id 는 index.html 에 전부 있어야 한다" 를 검사한다.
     index.html 에 있는 id 는 "od" 하나뿐이다. */
const SWAP_SVG = `
  <svg viewBox="0 0 24 24" width="15" height="15" fill="none" aria-hidden="true"
       stroke="currentColor" stroke-width="2.1" stroke-linecap="round" stroke-linejoin="round">
    <path d="M7.5 19.5V4.5M7.5 4.5 4 8M7.5 4.5 11 8"/>
    <path d="M16.5 4.5v15M16.5 19.5 13 16M16.5 19.5 20 16"/>
  </svg>`;
const MAP_SVG = `
  <svg viewBox="0 0 24 24" width="13" height="13" fill="none" aria-hidden="true"
       stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">
    <path d="M12 21s7-6.2 7-11a7 7 0 1 0-14 0c0 4.8 7 11 7 11z"/><circle cx="12" cy="10" r="2.4"/>
  </svg>`;

/* 한 칸 = 검색창 하나. 태그가 안에 들어가 있어 무엇을 찾는 칸인지
   빈 상태에서도 읽힌다.
   ★ 119 버튼은 소방서 표시색(#e2221c · 「시설」 범례와 같은 값)을 글자에만
     쓴다. 출동 모드는 면을 붉게 채운 넓은 행이라 형태가 달라 안 겹친다. */
function fieldHTML(key){
  const r = ROLE[key], p = OD[key];
  const picking = OD.picking === key && OD.pickMode === "place";
  const roadPicking = OD.picking === key && OD.pickMode === "road";
  const access = ROUTE?.access?.find(a => a.role === key);
  const staOn = OPEN === key && MODE === "sta";
  /* 도로 지점 상태(자동 후보·직접 지정·골목 입구·동 접근점). 버튼 아래 설명 줄은
     2026-10-28 사용자 요청으로 뺐고 도로 수정 버튼의 title 로만 남긴다(DECISIONS §365). */
  const roadState = !p ? ""
    : `${p.roadSelection === "apartment" ? "동 접근 지점 후보 · 폭·차량 통행 미확인"
        : p.roadC ? "직접 지정한 도로"
        : access?.selection === "entrance" ? "연결된 골목 입구 · 자동" : "도로 연결 후보 · 자동"}${
        access?.roadName ? " · " + access.roadName : ""}`;
  return `
    <div class="od-field ${key}${picking ? " picking" : ""}" data-role="${key}">
      <div class="od-box">
        <i class="od-tag ${key}">${r.tag}</i>
        <input class="od-in" type="text" data-role="${key}" autocomplete="off"
               spellcheck="false" placeholder="${picking ? "지도를 클릭하세요" : r.ph}"
               value="${p ? esc(p.name) : ""}">
        <button type="button" class="od-ico od-sta-btn${staOn ? " on" : ""}"
                data-act="sta" data-role="${key}"
                title="${r.title}를 119안전센터·소방서에서 고릅니다">119</button>
        <button type="button" class="od-ico od-map" data-act="pick" data-role="${key}"
                title="${picking ? "지도 지정 취소" : r.title + "를 지도에서 클릭해 지정"}">${MAP_SVG}</button>
        ${p ? `<button type="button" class="od-ico od-x" data-act="clear" data-role="${key}"
                 title="${r.title} 지우기">×</button>` : ""}
      </div>
      <div class="od-drop" data-role="${key}"></div>
      ${p && key === "to" ? `<div class="od-road-choice${roadPicking ? " picking" : ""}">
        <div class="od-road-actions">
          <button type="button" data-act="pick-road" data-role="${key}"
                  aria-pressed="${roadPicking}" title="${esc(roadState)}">${roadPicking ? "도로 지정 취소" : r.tag + " 도로 수정"}</button>
          ${p.roadC && p.roadSelection !== "apartment" ? `<button type="button" data-act="reset-road" data-role="${key}">${p.complexId ? "동 접근점으로" : "자동 후보로"}</button>` : ""}
        </div>
        ${roadPicking ? `<div class="od-road-note">${esc(PICK_ERROR || "차량 출입구와 연결되는 도로를 지도에서 클릭하세요. Esc로 취소합니다.")}</div>` : ""}
      </div>` : ""}
    </div>`;
}

/* ── 경로 요약 ───────────────────────────────────────────────
   ★ 2026-10-28 사용자 요청으로 카드에는 제목 줄(경로 종류·거리·구간 수)만 남겼다
     (DECISIONS §365). 예상 시간·판정별 구간 수·아파트 통로 경고·선택 차량 줄과
     「시설 접근 미확인」 블록(출발·도착과 도로 지점 거리, 골목 진입 제한 설명)은
     화면에서 뺐다. 접근선·제외 거리의 계산(ROUTE.access)과 지도 표시는 그대로이며
     설명 본문은 web/README.md 의 경로 절을 본다. */

const routeColorStyle = policy => {
  const { color, ink } = CONFIG.routeChoice[policy];
  return `--route-accent:${color};--route-ink:${ink}`;
};

function routeHTML(){
  if(!(OD.from && OD.to)) return "";
  if(!ROUTE) return "";
  if(!ROUTE.ok)
    return `<div class="od-route bad">
        <b>도로상 경로 없음</b><span>${esc(ROUTE.reason)}</span></div>`;

  const entrances = ROUTE.access?.filter(a => a.selection === "entrance") || [];
  const title = ROUTE_CHOICES?.reviewStatus==="awaiting" ? "이전 안내 · 관제 재확인 대기"
    : entrances.some(a => a.role === "to") ? "골목 입구까지"
    : entrances.length ? "골목 입구부터" : ""; // 「안전 경로」 문구는 2026-11-10 사용자 요청으로 뺐다. 거리만 남긴다.
  const reviewMessage={pending:"관제 허용 구간 이후를 재계산 중입니다. 현재 가능한 경로를 안내합니다.",
    applied:"관제가 통행 가능으로 확인한 구간을 경유합니다.",
    awaiting:"재확인이 필요한 도로는 지도에서 현재 AI 색으로 표시합니다.",
    holdUnavailable:"이전 안내 경로를 현재 도로 상태에서 확인할 수 없어 가능한 경로를 다시 표시합니다.",
    error:"관제 허용 구간 이후 경로를 계산하지 못해 현재 가능한 경로를 안내합니다.",
    unreachable:"관제 허용 구간에서 목적지까지 이어지는 경로가 없어 현재 가능한 경로를 안내합니다."}[ROUTE_CHOICES?.reviewStatus];
  return `
    <div class="od-route${ROUTE_CHOICES ? " od-route-choice-summary" : ""}"${ROUTE_CHOICES ? ` style="${routeColorStyle(ROUTE_POLICY)}"` : ""}>
      <div class="od-rt-top"><b>${title ? `${title} · ` : ""}<strong class="od-rt-km">${metersText(ROUTE.meters)}</strong></b>
        <button type="button" class="od-rt-segs" data-act="route-breakdown" aria-expanded="${ROUTE_BREAKDOWN_OPEN}"
          title="판정 색별 구간 수와 길이 보기">${ROUTE.segCount}구간</button></div>${reviewMessage ? `<p role="status">${reviewMessage}</p>` : ""}
      ${ROUTE_BREAKDOWN_OPEN ? routeBreakdownHTML() : ""}
    </div>`;
}

/* 「N구간」을 누르면 펼치는 판정 색별 구간 수·길이(2026-11-10 사용자 요청). §365에서 뺀 판정별 구간 수를
   항상 보이는 줄 대신 눌렀을 때만 보이게 되살린 것이다. 길이는 경로 조각의 length_m 합(ROUTE.meters와 같은 기준),
   구간 수는 ROUTE.verdicts(원본 구간 기준)를 쓴다. 안전 경로는 차단(빨강)을 지나지 않으므로 0이면 숨긴다. */
const ROUTE_VERDICT_ROWS = [["clear","초록","통행 가능"],["needs_cv","노랑","통행 가능 · 주의"],["unknown","회색","미확인"],["blocked","빨강","통행 불가"]];
export function routeVerdictMeters(route){
  const meters = {clear:0,needs_cv:0,unknown:0,blocked:0};
  for(const feature of route?.features || []){
    const p = feature.properties || {};
    const verdict = p.demo_effective_verdict ?? p.demo_verdict ?? p.verdict;
    if(Object.hasOwn(meters,verdict)) meters[verdict] += p.length_m || 0;
  }
  return meters;
}
function routeBreakdownHTML(){
  const meters = routeVerdictMeters(ROUTE), counts = ROUTE.verdicts || {};
  const total = Object.values(meters).reduce((sum,value) => sum+value,0) || 1;
  const rows = ROUTE_VERDICT_ROWS.filter(([key]) => key !== "blocked" || counts[key] || meters[key] > 0);
  const bar = rows.map(([key]) => `<i data-verdict="${key}" style="flex-grow:${Math.round(meters[key])}"></i>`).join("");
  return `<div class="od-rt-breakdown" role="group" aria-label="판정 색별 구간">
      <div class="od-rt-bar" aria-hidden="true">${bar}</div>
      <ul>${rows.map(([key,color,label]) => `<li data-verdict="${key}"><i aria-hidden="true"></i><span>${color} · ${label}</span>
        <b>${counts[key] || 0}구간</b><em>${metersText(meters[key])} · ${Math.round(meters[key]/total*100)}%</em></li>`).join("")}</ul>
    </div>`;
}

const ROUTE_CCTV_BUTTON = ".route-photo-sites button[data-cctv-site-id]";

function focusedRouteCctv(root){
  const active = document.activeElement;
  return root?.contains(active) && active?.matches(ROUTE_CCTV_BUTTON) ? active.dataset.cctvSiteId : null;
}

function restoreRouteCctvFocus(root,siteId){
  if(!siteId) return;
  const button = [...root.querySelectorAll(ROUTE_CCTV_BUTTON)].find(button => button.dataset.cctvSiteId === siteId);
  button?.focus({preventScroll:true});
}

function render(){
  if(!HOST || !HOST.addEventListener) return;
  const focusedCctv = focusedRouteCctv(HOST);
  const any = Boolean(OD.from || OD.to);
  const openKey = OPEN, openMode = MODE;
  HOST.innerHTML = `
    ${fieldHTML("from")}
    <div class="od-mid">
      <button type="button" class="od-swap" data-act="swap"
              title="출발지와 도착지를 맞바꿉니다"
              aria-label="출발지와 도착지 맞바꾸기"${any ? "" : " disabled"}>${SWAP_SVG}</button>
    </div>
    ${fieldHTML("to")}
    <div data-route-summary>${routeHTML()}</div>
    ${ROUTE_REVIEW ? `<div data-route-review>${ROUTE_REVIEW.buttonHTML()}</div>` : ""}
    ${ROUTE_PHOTOS ? `<div data-route-cctvs>${ROUTE_PHOTOS.summaryHTML()}</div>` : ""}
    <div class="od-foot">
      <span class="od-dist" title="두 지점 사이의 직선거리입니다. 도로를 따라간 거리가 아닙니다">직선 <b>${metersText(straightMeters())}</b></span>
      <button type="button" data-act="reset"${any ? "" : " disabled"}>비우기</button>
    </div>`;
  /* 목록이 열려 있었으면 다시 채운다 — 119 목록은 innerHTML 을 새로 쓴 뒤에도
     떠 있어야 한다(버튼을 누르면 render 가 도는 구조라서). */
  if(openKey && openMode === "sta") fillDrop(openKey, stationRows(), "sta");
  restoreRouteCctvFocus(HOST,focusedCctv);
}

/* ── 목록 ────────────────────────────────────────────────────
   칸 아래에 뜬다. 패널을 밀어내지 않는다 — 밀어내면 글자를 칠 때마다
   아래 항목이 움직인다. */
function dropOf(key){ return HOST.querySelector(`.od-field.${key} .od-drop`); }

const stationRows = () => STATIONS.map((s, i) => ({
  kind:"119", name:s.name, addr:s.addr, c:s.c, sta:i }));

function placeNameHTML(it){
  // 동 번호는 남기고 단지명만 말줄임한다. 선택에는 전체 이름을 그대로 쓴다.
  const dong = it.kind === "아파트" ? it.dong : null;
  if(dong && it.name.endsWith(dong)){
    const name = it.name.slice(0, -dong.length).trimEnd();
    return `<span class="nm apt-nm" title="${esc(it.name)}"><span class="apt-name">${esc(name)}</span> <span class="apt-dong">${esc(dong)}</span></span>`;
  }
  return `<span class="nm">${esc(it.name)}</span>`;
}

function fillDrop(key, rows, mode, empty){
  const box = dropOf(key);
  if(!box) return;
  /* 검색 상태는 하나만 유지한다. 다른 칸의 옛 목록이 남으면 그 줄의
     번호가 새 ROWS를 가리켜 출발·도착이 뒤섞인다. */
  closeDrop();
  ROWS = rows; MODE = mode; SEL = -1; OPEN = rows.length || empty ? key : null;
  box.innerHTML = rows.length
    ? rows.map((it, i) => `
        <div class="od-row${mode === "sta" ? " sta" : ""}" data-i="${i}">
          <span class="k">${esc(it.kind)}</span>
          ${placeNameHTML(it)}
          <span class="ad">${esc(it.detail || it.addr)}</span>
        </div>`).join("")
    : (empty ? `<div class="od-none">${esc(empty)}</div>` : "");
  box.classList.toggle("show", Boolean(rows.length || empty));
}

function showHits(key, raw){
  const q = (raw || "").trim();
  if(!q){ closeDrop(); return; }
  fillDrop(key, searchPlaces(q, 8), "search", "일치하는 곳이 없습니다");
}

function markSel(key){
  const box = dropOf(key);
  if(!box) return;
  [...box.querySelectorAll(".od-row")].forEach((el, i) =>
    el.classList.toggle("sel", i === SEL));
}

function closeDrop(){
  if(!HOST || !HOST.querySelectorAll) return;
  HOST.querySelectorAll(".od-drop").forEach(b => {
    b.classList.remove("show");
    b.innerHTML = "";
  });
  OPEN = null; MODE = null; ROWS = []; SEL = -1;
}

function toggleStations(key){
  if(OPEN === key && MODE === "sta"){ closeDrop(); render(); return; }
  closeDrop();
  OPEN = key; MODE = "sta";
  /* render() 가 다시 그리면서 열려 있던 119 목록을 채운다(그 꼬리 참조). */
  render();
}

/* ── 지정 ────────────────────────────────────────────────────
   지정·해제·맞바꾸기가 전부 이 함수를 지난다. 지도·경로·패널을 각각
   갱신하는 경로를 여러 개 두면 한쪽만 갱신된 상태가 생긴다. */
/* 같은 장소를 다시 고르거나 도로 지점만 정정하면 입력 시각을 유지한다.
   다른 장소로 바꾸면 새 사건으로 본다. 비우면 시각도 비운다.
   시계에서 직접 넣은 시각(manual)은 도착지가 있는 한 그대로 둔다. */
function incidentAtFor(prev, next, current, manual = false){
  if(!next) return null;
  if(manual && current != null) return current;
  const same = prev && prev.name === next.name &&
    prev.c?.[0] === next.c?.[0] && prev.c?.[1] === next.c?.[1];
  return same && current != null ? current : Date.now();
}
function noteIncident(prev, next){
  OD.incidentAt = incidentAtFor(prev, next, OD.incidentAt, OD.incidentManual);
  if(OD.incidentAt == null) OD.incidentManual = false;
}

function notifyEndpoints(){
  const copy = point => point ? {...point,c:[...point.c],
    ...(point.roadC ? {roadC:[...point.roadC]} : {})} : null;
  const from=copy(OD.from),to=copy(OD.to);
  const key=JSON.stringify([from?.c,from?.roadC,to?.c,to?.roadC]);
  if(key===ENDPOINTS_KEY)return;
  ENDPOINTS_KEY=key;
  ON_ENDPOINTS_CHANGE({from,to});
}

function setPoint(key, pt){
  if(key === "to") noteIncident(OD.to, pt);
  OD[key] = pt;
  refreshClock();
  /* 선택이 바뀌면 어느 칸이든 대기를 끝내 이전 모드의 클릭을 남기지 않는다. */
  if(OD.picking) endPick();
  closeDrop();
  redraw();
  // 새 신고의 첫 경로를 계산하기 전에 앞 신고의 촬영 근거를 해제한다.
  notifyEndpoints();
  recompute();
  render();
}

/* 두 지점이 다 있으면 경로를 다시 찾는다. 하나라도 없으면 선을 지운다 —
   옛 경로가 남으면 "지금 이 두 점의 경로" 로 읽힌다. */
function recompute(){
  const revision=++routeGeneration;
  clearTimeout(reviewTimer);reviewTimer=null;
  if(OD.from && OD.to){
    const options = ROUTE_OPTIONS();
    const context=JSON.stringify([ENDPOINTS_KEY,OD.from.complexId,OD.to.complexId,options.vehicle,
      options.incidentId ?? null]);
    const previous=historyContext===context ? ROUTE : null;
    if(historyContext!==context){priorRoadRoutes.clear();lastJudgments=null;heldGuide=null;historyContext=context;}
    const judgments=JSON.stringify(options.judgmentIds ?? []);
    const saveRoute=choices=>{
      ROUTE_CHOICES={...choices,vehicle:options.vehicle ? {...options.vehicle} : null};
      ROUTE=choices[ROUTE_POLICY];showRoute(ROUTE);
      renderedEvidence=options.incidentEvidence ?? null;
    };
    const normal=()=>computeRouteChoices(OD.from,OD.to,{...options,previousRoute:previous,
      preferredRoute:priorRoadRoutes.get(options.reviewedRoad?.roadId),deferReview:true});
    let result;
    if(options.previousGuidancePolicy){
      // 같은 판단들이 반영된 화면이면 실제 안내선을 유지한다. 다른 PC에서 처음 열면
      // 서버의 같은 신고·차량 판단으로 안내선을 복원한다. 다른 도로가 막히면 이전 선을 쓰지 않는다.
      if(heldGuide?.judgments!==judgments)heldGuide={judgments,route:lastJudgments===judgments ? previous : null};
      result=computeRouteChoices(OD.from,OD.to,{edgePolicy:options.previousGuidancePolicy,
        reviewedRoad:options.previousReviewedRoad, previousRoute:heldGuide.route, holdGuidance:true});
      if(result.reviewStatus==="awaiting")heldGuide.route=result.safe;
      // 이전 선의 다른 구간이 막혀도 재판단 중인 도로에는 기존 관제 결정을 계속 적용한다.
      else result={...result,reviewStatus:"holdUnavailable"};
    }else{heldGuide=null;result=normal();}
    lastJudgments=judgments;
    const {finishReview,...choices}=result;
    saveRoute(choices);
    // 같은 신고·차량에서 실제 검토할 수 있었던 후보의 진입로를 보존한다.
    const remember=candidate=>{
      if(candidate?.ok)for(const feature of candidate.features){
        priorRoadRoutes.set(evidenceRoadId(candidate,feature.properties),candidate);
      }
    };
    if(choices.reviewStatus!=="awaiting")remember(choices.fast);
    remember(choices.safe);
    if(finishReview){
      reviewTimer=setTimeout(()=>{
        reviewTimer=null;
        if(routeGeneration!==revision)return;
        const current=ROUTE_OPTIONS().reviewedRoad;
        if(current?.judgmentId!==options.reviewedRoad.judgmentId || current?.roadId!==options.reviewedRoad.roadId){
          recompute();render();return;
        }
        try { saveRoute(finishReview()); }
        catch { saveRoute({...choices,reviewStatus:"error"}); }
        remember(ROUTE);
        syncRoutePhotos();
        const summary=HOST?.querySelector("[data-route-summary]");
        if(summary)summary.innerHTML=routeHTML();
        routeShown();
      },0);
    }
  } else { ROUTE = null; ROUTE_CHOICES=null; renderedEvidence=null;priorRoadRoutes.clear();historyContext=null;lastJudgments=null;heldGuide=null;clearRoute(); }
  syncRoutePhotos();
  routeShown();
}

/* 경로를 다시 그렸다고 알린다(#462 G1 응답시간 계측). 알림 오류는 경로 표시를 막지 않는다.
   미룬 검토(reviewTimer)가 남아 있으면 그 검토가 끝날 때 한 번 더 알린다. */
function routeShown(){ try { ON_ROUTE_SHOWN(); } catch { /* 계측만 건너뛴다. */ } }

function syncRoutePhotos(){
  // 출발·도착이 바뀌면 새 목록을 만들고, 선택한 도착지 좌표를 전달한다.
  ROUTE_PHOTOS?.setRoute(
    ROUTE,
    JSON.stringify([OD.from,OD.to,ROUTE_POLICY]),
    {
      endpointsKey:JSON.stringify([OD.from,OD.to]),
      destination:OD.from && OD.to ? OD.to.c : null,
    }
  );

  // 빠른·안전 전환은 같은 출발·도착이므로 판단한 구간 카드를 유지한다.
  ROUTE_REVIEW?.setRoute(
    ROUTE,
    JSON.stringify([OD.from,OD.to])
  );
}


function endPick(){
  OD.picking = null;
  OD.pickMode = null;
  PICK_ERROR = "";
  document.body.classList.remove("od-picking");
}

function togglePick(key, mode = "place"){
  if(mode === "road" && !OD[key]) return;
  if(OD.picking === key && OD.pickMode === mode){ endPick(); render(); return; }
  OD.picking = key;
  OD.pickMode = mode;
  PICK_ERROR = "";
  closeDrop();
  /* 커서는 CSS 가 준다. 마커 레이어의 mouseenter 가 캔버스 커서를
     pointer 로 덮으므로, 여기서 style 을 직접 잡으면 곧 지워진다. */
  document.body.classList.add("od-picking");
  render();
  if(mode === "road"){
    const access = ROUTE?.access?.find(a => a.role === key);
    flyTo({ c:OD[key].roadC || access?.roadCoordinate || OD[key].c });
  }
}

function flyTo(pt){
  if(!pt || !S.map) return;
  S.map.flyTo({ center:pt.c, zoom:Math.max(S.map.getZoom(), 17.4), duration:700 });
}

/* 두 지점을 다 찍었으면 둘 다 보이게 맞춘다. 한쪽으로 날아가면 경로가
   화면 밖으로 나가 "그려졌는데 안 보이는" 상태가 된다. */
function frameBoth({overview=false}={}){
  if(!(OD.from && OD.to && S.map)) return;
  const coordinates = [OD.from.c, OD.to.c,
    ...(ROUTE?.access || []).map(a => a.roadCoordinate),
    ...(ROUTE?.features || []).flatMap(f => f.geometry.coordinates)];
  const bounds = [
    [Math.min(...coordinates.map(c => c[0])), Math.min(...coordinates.map(c => c[1]))],
    [Math.max(...coordinates.map(c => c[0])), Math.max(...coordinates.map(c => c[1]))],
  ];
  const mapBox = S.map.getContainer?.().getBoundingClientRect();
  const panelBox = document.querySelector("#panel")?.getBoundingClientRect();
  let padding = {top:70, bottom:70, left:330, right:70};
  const topPanel = mapBox?.width && panelBox?.width >= mapBox.width-1;
  if(mapBox?.width && panelBox?.width){
    // CSS가 좁은 창에서 패널을 위로 옮기므로 실제 가린 면적을 따른다.
    padding = {top:24, bottom:24, left:24, right:24};
    if(topPanel) padding.top += Math.max(0, panelBox.bottom-mapBox.top);
    else padding.left += Math.max(0, panelBox.right-mapBox.left);
  }
  if(overview){
    // 지형 위 출발·도착 핀 전체가 화면 안에 들어오게 아이콘 높이만큼 여유를 둔다.
    const markerMargin = OD_PIN_H / 2;
    padding = Object.fromEntries(Object.entries(padding).map(([side,value]) => [side,value+markerMargin]));
  }
  // 명시적인 전체 보기는 기울기와 회전을 초기화한다.
  S.map.fitBounds(bounds, { padding, maxZoom:17.6, duration:800,
    ...(overview ? {pitch:0,bearing:0} : topPanel ? {pitch:0} : {}) });
}

function swap(){
  const from = OD.to, to = OD.from;
  noteIncident(OD.to, to);
  OD.from = from; OD.to = to;
  refreshClock();
  endPick(); closeDrop();
  redraw(); notifyEndpoints(); recompute(); render();
}

function reset(){
  ++routeGeneration;clearTimeout(reviewTimer);reviewTimer=null;priorRoadRoutes.clear();historyContext=null;
  OD.from = OD.to = null; OD.incidentAt = null; OD.incidentManual = false; ROUTE = null; ROUTE_CHOICES = null;renderedEvidence=null;
  refreshClock();
  endPick(); closeDrop(); redraw(); clearRoute(); syncRoutePhotos(); render();
  notifyEndpoints();
}

function pickRow(key, it){
  if(!it) return;
  setPoint(key, { name:it.name,
    sub:it.detail || it.addr || `${it.kind} · ${coordText(it.c)}`, c:it.c,
    src:it.sta != null ? "station" : "search", sta:it.sta,
    ...(it.complexId ? {roadC:it.roadC, complexId:it.complexId,
      apartmentId:it.apartmentId, roadSelection:it.roadSelection} : {}) });
  // 1층 외 업체는 검색으로 위치를 보여준다. 나머지 선택은 시야를 유지한다.
  if(it.locateOnSelect) flyTo(it);
}

/* 클릭 지점에 상가 점이 실제로 걸렸을 때만 상호를 가져온다. */
function poiAt(e){
  const map = S.map;
  if(map.getLayer?.("apartment-dong-label") && map.queryRenderedFeatures){
    const hit = map.queryRenderedFeatures(e.point, {layers:["apartment-dong-label"]})[0];
    const place = hit && apartmentPlaces(S.DATA.apartments).find(p => String(p.apartmentId) === hit.properties.id
      && p.complexId === hit.properties.complex_id);
    if(place) return {...place, sub:place.addr, src:"apartment"};
  }
  if(!map.getLayer || !map.getLayer("poi-dot") || !map.queryRenderedFeatures) return null;
  const box = [[e.point.x - 5, e.point.y - 5], [e.point.x + 5, e.point.y + 5]];
  const f = map.queryRenderedFeatures(box, { layers:["poi-dot"] })[0];
  if(!f || !f.properties || !f.properties.name) return null;
  const c = f.geometry.coordinates;
  return { name:f.properties.name, sub:f.properties.addr || coordText(c), c, src:"poi" };
}

function onMapClick(e){
  if(!OD.picking) return;
  const key = OD.picking;
  const c = [e.lngLat.lng, e.lngLat.lat];
  if(OD.pickMode === "road"){
    const roadC = projectRoadPoint(c);
    if(!roadC){
      PICK_ERROR = "선택할 도로 자료가 없습니다. 도로 지정을 취소한 뒤 자료를 확인하세요.";
      render();
      return;
    }
    setPoint(key, { ...OD[key], roadC, roadSelection:"manual" });
    return;
  }
  endPick();
  setPoint(key, poiAt(e) || { name:"지도에서 찍은 지점", sub:coordText(c), c, src:"map" });
}

function bindPanel(){
  HOST.addEventListener("click", e => {
    const row = e.target.closest(".od-row");
    if(row){
      const box = row.closest(".od-drop"), key = box && box.dataset.role;
      if(box && key === OPEN && box.classList.contains("show")) pickRow(key, ROWS[+row.dataset.i]);
      return;
    }
    const el = e.target.closest("[data-act]");
    if(!el || el.disabled) return;
    const key = el.dataset.role;
    if(ROUTE_PHOTOS?.handleAction(el.dataset.act) || ROUTE_REVIEW?.handleAction(el.dataset.act)){
      // 사진창이 열려도 목록에서 시작한 연속 탐색의 초점은 선택한 CCTV에 둔다.
      if(el.isConnected && el.matches(ROUTE_CCTV_BUTTON)) el.focus({preventScroll:true});
      return;
    }
    switch(el.dataset.act){
      case "sta"  : return toggleStations(key);
      case "pick" : return togglePick(key);
      case "pick-road": return togglePick(key, "road");
      case "reset-road": {
        if(!OD[key]) return;
        const apartment = apartmentPlaces(S.DATA.apartments).find(p => p.complexId === OD[key].complexId
          && p.apartmentId === OD[key].apartmentId);
        if(apartment) return setPoint(key, {...OD[key], roadC:apartment.roadC, roadSelection:"apartment"});
        const { roadC, roadSelection, ...place } = OD[key];
        return setPoint(key, place);
      }
      case "clear": return setPoint(key, null);
      case "swap" : return swap();
      case "reset": return reset();
      case "route-frame": return frameBoth({overview:true});
      case "route-breakdown": {
        ROUTE_BREAKDOWN_OPEN = !ROUTE_BREAKDOWN_OPEN;
        const summary = HOST.querySelector("[data-route-summary]");
        if(summary) summary.innerHTML = routeHTML();
        summary?.querySelector(".od-rt-segs")?.focus({preventScroll:true});
        return;
      }
    }
  });
  /* 줄을 누를 때 입력칸이 먼저 blur 되면 목록이 닫혀 클릭이 허공을 친다.
     mousedown 을 막아 포커스를 붙잡아 둔다. */
  HOST.addEventListener("mousedown", e => {
    if(e.target.closest(".od-row")) e.preventDefault();
  });

  HOST.addEventListener("input", e => {
    const inp = e.target.closest(".od-in");
    if(inp) showHits(inp.dataset.role, inp.value);
  });

  HOST.addEventListener("focusin", e => {
    const inp = e.target.closest(".od-in");
    if(inp && OPEN && OPEN !== inp.dataset.role) closeDrop();
  });

  HOST.addEventListener("keydown", e => {
    const cctv = e.target.closest(ROUTE_CCTV_BUTTON);
    const step = {ArrowRight:1,ArrowDown:1,ArrowLeft:-1,ArrowUp:-1}[e.key];
    if(cctv && step && !e.defaultPrevented && !e.isComposing &&
      !e.altKey && !e.ctrlKey && !e.metaKey && !e.shiftKey &&
      !e.target.closest("input,textarea,select,[contenteditable]:not([contenteditable=false])")){
      const buttons = [...cctv.closest(".route-photo-sites").querySelectorAll("button[data-cctv-site-id]:not(:disabled)")];
      const index = buttons.indexOf(cctv);
      if(index < 0) return;
      e.preventDefault(); e.stopPropagation();
      if(buttons.length > 1){
        const next = buttons[(index+step+buttons.length)%buttons.length];
        next.focus({preventScroll:true});
        next.click();
        next.scrollIntoView?.({block:"nearest",inline:"nearest"});
      }
      return;
    }
    const inp = e.target.closest(".od-in");
    if(!inp) return;
    const key = inp.dataset.role;
    if(e.key === "ArrowDown" || e.key === "ArrowUp"){
      if(OPEN !== key || !ROWS.length) return;
      e.preventDefault();
      SEL = (SEL + (e.key === "ArrowDown" ? 1 : ROWS.length - 1)) % ROWS.length;
      markSel(key);
    } else if(e.key === "Enter"){
      e.preventDefault();
      if(OPEN === key && ROWS.length) pickRow(key, ROWS[SEL < 0 ? 0 : SEL]);
    } else if(e.key === "Escape"){
      closeDrop();
      /* 지정된 이름을 되돌린다 — 지우려면 × 를 쓴다. */
      inp.value = OD[key] ? OD[key].name : "";
      inp.blur();
    }
  });

  /* 칸 밖으로 나가면 목록만 접는다. 입력값은 남긴다.
     ★ 119 목록은 여기서 닫지 않는다. 버튼을 누르면 render() 가 그 버튼을
       다시 만드는데, 그때 포커스가 빠지면서 focusout 이 뜬다 — 그것을
       "칸 밖으로 나갔다" 로 읽으면 목록이 열리자마자 닫힌다(실측). */
  HOST.addEventListener("focusout", e => {
    if(MODE === "sta") return;
    if(!e.relatedTarget || !HOST.contains(e.relatedTarget)) setTimeout(closeDrop, 120);
  });

  /* 패널 밖을 누르면 접는다. 지도를 누르는 것도 여기에 걸린다. */
  document.addEventListener("mousedown", e => {
    if(!OPEN || HOST.contains(e.target)) return;
    closeDrop(); render();
  });
}

function readStations(){
  const fc = S.DATA && S.DATA.sta;
  STATIONS = ((fc && fc.features) || []).map(f => {
    const p = f.properties || {};
    /* 대장 이름은 "동부소방서_광주-지산-119 안전센터" 처럼 본서를 앞에
       달고 온다. 288px 패널에서는 뒷부분만으로 구분된다. */
    const full = p["소방서 및 안전센터명"] || "119안전센터";
    return { name:full.split("_").pop(), fullName:full, kind:p.kind, addr:p["주소"] || "",
             c:f.geometry.coordinates };
  });
}

export function initOD({routePhotos=null,routeReview=null,routeOptions=() => ({}),onEndpointsChange=() => {},
  onRouteShown=() => {}}={}){
  HOST = $("#od");
  ROUTE_OPTIONS = routeOptions;
  ON_ROUTE_SHOWN = onRouteShown;
  ON_ENDPOINTS_CHANGE = onEndpointsChange;
  const refresh = ({frame=false}={}) => {
    // 사진 조회·만료 갱신은 사용자가 입력 중인 검색어와 초점을 지우지 않는다.
    const input = HOST?.contains(document.activeElement) && document.activeElement.matches?.(".od-in")
      ? document.activeElement : null;
    const editing = input ? {role:input.dataset.role,value:input.value,
      start:input.selectionStart,end:input.selectionEnd,mode:MODE} : null;
    recompute(); render();
    if(editing){
      const next = HOST.querySelector(`.od-in[data-role="${editing.role}"]`);
      if(next){
        next.value = editing.value; next.focus();
        next.setSelectionRange(editing.start,editing.end);
        if(editing.mode === "search") fillDrop(editing.role,searchPlaces(editing.value,8),"search","일치하는 곳이 없습니다");
      }
    }
    if(frame) frameBoth();
  };
  // setData는 비동기다. 현재 회차의 확정색으로 계산한 경로가 지도 프레임에 반영될 때 끝낸다.
  async function waitForRoundRender(snapshot,signal){
    signal.throwIfAborted();
    if(renderedEvidence!==snapshot)refresh();
    signal.throwIfAborted();
    const map=S.map;
    const ref=snapshot.latest_capture;
    const sources=["od-route","od-route-arrows","od-access","od-road-points"];
    await new Promise((resolve,reject)=>{
      function end(error){
        map.off("render",onRender);map.off("remove",onRemove);map.off("error",onError);
        signal.removeEventListener("abort",onAbort);
        if(error)reject(error);else resolve();
      }
      function onRender(){
        const current=renderedEvidence?.latest_capture;
        if(renderedEvidence?.incident_id!==snapshot.incident_id || current?.capture_request_id!==ref.capture_request_id
          || current.context_id!==ref.context_id || current.version<ref.version){
          end(new Error("지도 경로가 다른 촬영 회차로 바뀌었습니다."));return;
        }
        if(reviewTimer===null && sources.every(id=>map.isSourceLoaded(id)))end();
      }
      function onAbort(){end(signal.reason);}
      function onRemove(){end(new Error("촬영 경로를 표시하기 전에 지도가 닫혔습니다."));}
      function onError(event){if(sources.includes(event.sourceId))end(event.error || new Error("지도에 촬영 경로를 그리지 못했습니다."));}
      map.on("render",onRender);map.on("remove",onRemove);map.on("error",onError);
      signal.addEventListener("abort",onAbort,{once:true});
      try {map.triggerRepaint();} catch(error){end(error);}
    });
  }
  readStations();
  if(!INITIALIZED && !OD.from){
    const index=STATIONS.findIndex(station=>station.kind==="station" && station.fullName==="동부소방서");
    if(index>=0){
      const station=STATIONS[index];
      OD.from={name:station.name,sub:station.addr,c:station.c,src:"station",sta:index};
    }
  }
  INITIALIZED=true;
  ENDPOINTS_KEY=JSON.stringify([OD.from?.c,OD.from?.roadC,OD.to?.c,OD.to?.roadC]);
  addLayers();
  redraw();
  ROUTE_REVIEW = routeReview?.({
    // 노랑 구간 수가 바뀌면 패널 버튼만 갱신한다. 입력 중인 검색어·경로 계산은 건드리지 않는다.
    onChange(){
      const host = HOST?.querySelector("[data-route-review]");
      if(host) host.innerHTML = ROUTE_REVIEW?.buttonHTML() || "";
    },
  }) || null;
  ROUTE_PHOTOS = routePhotos?.({
    // 사진 자료의 지연 도착은 입력 중인 장소 검색과 경로 계산을 건드리지 않는다.
    onChange(){
      const host = HOST?.querySelector("[data-route-cctvs]");
      if(host){
        const focusedCctv = focusedRouteCctv(host);
        host.innerHTML = ROUTE_PHOTOS?.summaryHTML() || "";
        restoreRouteCctvFocus(host,focusedCctv);
      }
    },
    onSelectionChange(){ ROUTE_PHOTOS?.updateSelection(HOST); },
  }) || null;
  if(ROUTE_PHOTOS)syncRoutePhotos();
  const currentPhotos=ROUTE_PHOTOS,currentReview=ROUTE_REVIEW;
  S.map.on("remove",()=>{
    ++routeGeneration;clearTimeout(reviewTimer);reviewTimer=null;priorRoadRoutes.clear();
    if(ROUTE_REVIEW===currentReview) ROUTE_REVIEW=null;
    if(ROUTE_PHOTOS===currentPhotos) ROUTE_PHOTOS=null;
    currentReview?.destroy();currentPhotos?.destroy();
  });
  S.map.on("click", onMapClick);
  document.addEventListener("keydown", e => {
    if(e.key === "Escape" && OD.picking){ endPick(); render(); }
  });
  const setDestination=point=>{
    if(!Array.isArray(point?.c) || point.c.length!==2 || !point.c.every(Number.isFinite)
      || Math.abs(point.c[0])>180 || Math.abs(point.c[1])>90)throw new TypeError("도착지 경위도가 필요합니다.");
    setPoint("to",{...point,c:[...point.c]});
  };
  const restoreEndpoints=(from,to)=>{
    const valid=c=>Array.isArray(c) && c.length===2 && c.every(Number.isFinite)
      && Math.abs(c[0])<=180 && Math.abs(c[1])<=90;
    const copy=p=>{
      if(!p || typeof p.name!=="string" || !p.name.trim() || !valid(p.c) || (p.roadC!=null && !valid(p.roadC)))
        throw new TypeError("공유 신고의 출발·도착 이름과 좌표가 필요합니다.");
      return {...p,c:[...p.c],...(p.roadC ? {roadC:[...p.roadC]} : {})};
    };
    const origin=copy(from),destination=copy(to);
    noteIncident(OD.to,destination); OD.from=origin;OD.to=destination;
    refreshClock();endPick();closeDrop();redraw();notifyEndpoints();recompute();render();
  };
  if(HOST?.addEventListener){
    bindPanel();
    render();
  }
  return {refresh,setDestination,restoreEndpoints,waitForRoundRender,getRoute:()=>ROUTE,isRoutePending:()=>reviewTimer!==null};
}
