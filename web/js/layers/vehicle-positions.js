/* 운전자 내비가 보낸 차량 위치를 지도에 그린다.
   흰 원 안에 빨간 차종 그림, 원 아래에 차종·소속 태그, 원 바깥에 진행 방향 세모를 둔다(2026-11-28 사용자 결정).
   지도를 멀리 보면 태그와 그림을 숨기고 빨간 점만 남긴다. 소식이 끊긴 차량은 회색과 점선으로 바꾼다.
   도로 판정 색·경로 계산과는 관계없다. 받은 위치를 그대로 보여 주기만 한다.
   위치를 받는 일과 메시지 형식은 ui/vehicle-positions.js와 docs/CONNECT.md §5.5가 맡는다. */
import { CONFIG } from "../config-access.js";

// 이 확대 단계보다 멀리 보면 점으로 줄인다(임시값).
export const VEHICLE_DOT_BELOW_ZOOM = 15;

/* 차종 그림 종류. 팀 차량 설정(CONFIG.fleet)의 profile 이름 앞부분으로 가른다.
   운전자 내비(driver/src/components/VehicleIcon.jsx)의 vehicleKind와 같은 규칙이다. */
const KIND_BY_PROFILE = [["pump","pump"],["ambulance","ambulance"],["tanker","tanker"],["chemical","chemical"],
  ["ladder_under","ladder-bent"],["ladder","ladder"],["rescue","rescue"]];
export function vehicleKind(profile){
  if(!profile) return "light";
  return KIND_BY_PROFILE.find(([prefix]) => profile.startsWith(prefix))?.[1] || "pump";
}

/* 태그에 적을 글자. 팀 차량 목록에 있는 차량은 '차종 · 소속', 없는 차량은 내비가 보낸 이름을 쓴다.
   이름도 없으면 '차량'이라고만 적는다. 없는 소속을 지어내지 않는다. */
export function vehicleTag(position,fleet=CONFIG?.fleet){
  const entry = fleet?.find(row => row.id === position.vehicleId);
  const name = (entry?.label ?? position.label ?? "차량").replace(/\s*\(.*\)\s*$/,"").replace(/\s+\d+m$/,"");
  const place = entry?.at?.split("·")[0].trim();
  return place ? `${name} · ${place}` : name;
}
export const vehicleKindOf = (position,fleet=CONFIG?.fleet) => {
  const entry = fleet?.find(row => row.id === position.vehicleId);
  return entry ? vehicleKind(entry.profile) : "pump";
};

/* 차종별 옆모습 그림(48×34). 운전석과 바퀴는 같고 짐칸만 다르다.
   색은 CSS가 정한다: .vp-body 는 차 색, .vp-cut 은 원 바탕색으로 뚫어 보이는 부분이다. */
const CAB = '<path class="vp-body" d="M30 9.5A2.5 2.5 0 0 1 32.5 7h5.4a2.5 2.5 0 0 1 1.9.9l6.1 7a2.5 2.5 0 0 1 .6 1.6v7a2.5 2.5 0 0 1-2.5 2.5H30z"/>'
  + '<path class="vp-cut" d="M33.5 10.5V16h9l-4.8-5.5z"/>';
const BEACON = '<rect class="vp-body" x="32" y="3" width="5" height="4" rx="1.5"/>';
const WHEELS = '<circle class="vp-cut" cx="10" cy="26.5" r="5.5"/><circle class="vp-cut" cx="37" cy="26.5" r="5.5"/>'
  + '<circle class="vp-body" cx="10" cy="26.5" r="3.4"/><circle class="vp-body" cx="37" cy="26.5" r="3.4"/>';
const BODY = {
  pump:'<rect class="vp-body" x="2" y="5" width="25" height="4" rx="2"/><rect class="vp-body" x="5" y="8" width="3" height="5"/>'
    + '<rect class="vp-body" x="20" y="8" width="3" height="5"/><rect class="vp-body" x="1" y="12" width="28" height="14" rx="2.5"/>' + BEACON,
  tanker:'<rect class="vp-body" x="11" y="4" width="8" height="5" rx="1.5"/><rect class="vp-body" x="1" y="7" width="28" height="19" rx="8"/>'
    + '<rect class="vp-cut" x="6" y="12.7" width="18" height="1.6" rx=".8"/>' + BEACON,
  chemical:'<rect class="vp-body" x="1" y="7" width="28" height="19" rx="2.5"/><path class="vp-cut" d="M15 9.5l6.5 6.5-6.5 6.5-6.5-6.5z"/>'
    + '<circle class="vp-body" cx="15" cy="16" r="2.2"/>' + BEACON,
  ladder:'<rect class="vp-body" x="1" y="18" width="28" height="8" rx="2.5"/><rect class="vp-body" x="5" y="13" width="8" height="6" rx="1.5"/>'
    + '<path class="vp-body-line" d="M4 13.5 42 3.5" stroke-width="4.6" stroke-linecap="round"/>'
    + '<path class="vp-cut-line" d="M6 13 40 4" stroke-width="1.8" stroke-dasharray="1.4 3.4"/>',
  "ladder-bent":'<rect class="vp-body" x="1" y="18" width="28" height="8" rx="2.5"/><rect class="vp-body" x="5" y="14" width="8" height="5" rx="1.5"/>'
    + '<path class="vp-body-line" d="M9 15 22 3.5 37 4" fill="none" stroke-width="3.4" stroke-linecap="round" stroke-linejoin="round"/>'
    + '<rect class="vp-body" x="35" y=".5" width="7" height="6" rx="1.2"/>',
  ambulance:'<rect class="vp-body" x="1" y="7" width="29" height="19" rx="2.5"/><rect class="vp-cut" x="13.3" y="10.5" width="3.4" height="11"/>'
    + '<rect class="vp-cut" x="9.5" y="14.3" width="11" height="3.4"/>' + BEACON,
  rescue:'<rect class="vp-body" x="1" y="7" width="28" height="19" rx="2.5"/><rect class="vp-cut" x="9.7" y="10" width="1.6" height="12" rx=".8"/>'
    + '<rect class="vp-cut" x="18.7" y="10" width="1.6" height="12" rx=".8"/>' + BEACON,
  light:'<rect class="vp-body" x="1" y="16" width="28" height="10" rx="2.5"/><rect class="vp-body" x="13.5" y="7" width="3" height="10"/>'
    + '<rect class="vp-body" x="6" y="1.5" width="18" height="7" rx="2"/>' + BEACON,
};
const glyph = kind => `<svg viewBox="0 0 48 34" aria-hidden="true">${BODY[kind] || BODY.pump}${CAB}${WHEELS}</svg>`;

function buildElement(){
  const element = document.createElement("div");
  element.className = "vehicle-position";
  element.innerHTML = '<span class="vp-arrow"></span><span class="vp-circle"></span><span class="vp-tag"></span>';
  return element;
}

function paint(element,position){
  const kind = vehicleKindOf(position), tag = vehicleTag(position);
  if(element.dataset.kind !== kind){
    element.dataset.kind = kind;
    element.querySelector(".vp-circle").innerHTML = glyph(kind);
  }
  element.classList.toggle("is-stale",position.stale);
  element.classList.toggle("no-bearing",position.bearing === null);
  if(position.bearing !== null) element.style.setProperty("--vp-bearing",`${position.bearing}deg`);
  const label = position.stale ? `${tag} · 연결 끊김` : position.arrived ? `${tag} · 도착` : tag;
  const tagElement = element.querySelector(".vp-tag");
  if(tagElement.textContent !== label) tagElement.textContent = label;
  const basis = position.basis === "assumed_speed" ? "위치는 가정 속도로 어림한 값입니다" : position.basis === "gps" ? "기기 위치" : "위치 근거 미확인";
  element.title = `${label} · ${basis}`;
}

/* store: ui/vehicle-positions.js의 createVehiclePositions 결과. 지도에 붙이고, 떼는 함수를 돌려준다. */
export function attachVehiclePositions(map,store,{Marker=globalThis.maplibregl?.Marker}={}){
  if(!map || !store?.available || typeof Marker !== "function") return () => {};
  const markers = new Map();
  const container = map.getContainer();
  // 지도를 돌려도 방향 세모가 실제 진행 방향을 가리키도록 지도의 회전각을 CSS에 알려 준다.
  const syncView = () => {
    container.classList.toggle("vehicle-positions-far",map.getZoom() < VEHICLE_DOT_BELOW_ZOOM);
    container.style.setProperty("--vp-map-bearing",`${map.getBearing()}deg`);
  };
  const render = rows => {
    const seen = new Set();
    for(const row of rows){
      seen.add(row.senderId);
      let marker = markers.get(row.senderId);
      if(!marker){
        marker = new Marker({element:buildElement()}).setLngLat(row.c).addTo(map);
        markers.set(row.senderId,marker);
      } else marker.setLngLat(row.c);
      paint(marker.getElement(),row);
    }
    for(const [id,marker] of markers) if(!seen.has(id)){ marker.remove(); markers.delete(id); }
  };
  const unsubscribe = store.subscribe(render);
  map.on("zoom",syncView);
  map.on("rotate",syncView);
  syncView();
  render(store.list());
  return () => {
    unsubscribe();
    map.off("zoom",syncView);
    map.off("rotate",syncView);
    for(const marker of markers.values()) marker.remove();
    markers.clear();
    container.classList.remove("vehicle-positions-far");
    container.style.removeProperty("--vp-map-bearing");
  };
}
