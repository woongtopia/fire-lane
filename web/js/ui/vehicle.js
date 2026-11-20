/* Fire-Lane · 기준 차량 선택 (좌측 패널)
   ════════════════════════════════════════════════════════════
   기여: @marscoolcat

   화면설계서 FRLN_DISP_02 의 관제 화면판이다. 출동 화면이 아직 없으므로
   기준 차량만 먼저 고를 수 있게 한다.

   ★ 세 갈래를 합쳐서 보여준다.
       무엇이 있는가   CONFIG.fleet — 동부소방서 보유 대장(동명동 관할)
       얼마나 큰가     web/assets/vehicles/profiles.json — 차종 대표 제원
       실차는 얼마나   web/data/fleet_vehicles.json — 관리카드 차량별 등록 제원
     대수는 대장이, 치수는 제원표가 정본이다. 한쪽에 둘을 같이 적으면
     실측으로 제원이 바뀔 때 대수까지 흔들린다.

   ★ 전폭의 우선순위(2026-10-22, DECISIONS §330). 묶음(CONFIG.fleet 항목)이
     vehicles 로 등록번호를 들고 그 차량이 전부 관리카드 발행물에 있으면
     **묶음의 최대 등록 전폭**을 쓴다. 출동 시 그 묶음의 어느 호차가 나갈지
     사전에 모르므로 묶음 안 최대가 그 선택의 기준이다. 하나라도 없거나
     목록 길이가 보유 대수와 다르면 대표 제원(규격 상한)으로 떨어지고,
     그 사실을 근거 줄에 적는다. 전폭의 사이드미러 포함 여부는 카드로
     확인되지 않았으며 미러 보정은 width-policy.js 의 0.3m 단회 차감이 맡는다.

   ★ 차종 선택은 제원과 통과선을 표시하고 변경을 구독자에게 알린다.
     기본 GIS의 map-assessment.js가 폭 정책으로 표시 복사본과 경로를
     갱신한다(발표 화면은 제거했다). 원자료 verdict는 보존한다.
     통과선은 width-policy.js의 전폭 + 단회 차감량이다.

   ★ 설계 원칙 5 — "기준 차량을 항상 밝힌다." 선택 차량의 전폭·통과선·근거는
     폭 비교 패널(vehicle-assessment.js)의 기준 줄이 상시 보여 준다. 이 모듈이
     그리던 제원표(보유·전폭·통과선·근거·회전반경)와 출처 줄은 2026-10-28
     사용자 요청으로 화면에서 뺐다(DECISIONS §365). 값은 S.vehicle 에 그대로
     있고, 보유 대수 출처(공공누리 4유형 표기)는 차종 선택의 title 로 남긴다.

   ★ 회전반경은 7.3 과 11.9 사이가 세 배 차이 나는 자리라, 추정을 확정처럼
     보이게 하면 그게 곧 사고다. 인터뷰(2026-08-24)에서 "물탱크차는 커서 못
     들어갈 때가 있다"는 말이 나왔는데 실제 원인도 폭이 아니라 회전반경이었다.
     S.vehicle.turn 은 대장이 검증했을 때만 값이 있다.

   ★ 제원표를 못 받아도 화면은 뜬다. fetch 가 실패하면 전폭이 null 로 남고
     폭 비교 패널이 "전폭 미확인"을 띄운다.

   ★ S.vehicle 을 state.js 에 선언하지 않고 여기서 얹는다.
     state.js 는 GIS 쪽 파일 계통이라 UI 사정으로 건드리지 않는다.
     JS 객체는 확장 가능하므로 동작에 차이가 없다.
   ════════════════════════════════════════════════════════════ */
import { CONFIG } from "../config-access.js";
import { S } from "../state.js";
import { ANALYSIS_DEFAULTS } from "../api-client.js";

/* profiles.json 은 mm 단위다(파일 머리의 "units":"mm"). 화면은 m 로 쓴다. */
const mm2m = v => (v == null ? null : v / 1000);
/* select 의 title 에 넣는 출처 문자열. 속성값이므로 escape 한다. */
const escHtml = s => String(s ?? "").replace(/[&<>"]/g,
  c => ({"&":"&amp;","<":"&lt;",">":"&gt;",'"':"&quot;"}[c]));

let PROFILES = null;   // id → profile. fetch 실패 시 null 로 남는다
let CARDS = null;      // 등록번호 → 관리카드. fetch 실패 시 null 로 남는다
let CARDS_META = null; // 발행물 머리(basisDate 등). 근거 줄에 쓴다

/* 대장(sources.yaml)의 vehicle_spec. publish_web 이 web/data 로 발행한다.
   ★ 여기 있는 것은 값이 아니라 **값의 성격**이다 — turn_radius_verified 가
     false 면 그 값으로 아무것도 말하지 않는다.
   ★ 왜 config.js 에 안 적나. 대장이 정본인데 화면에 손으로 옮겨 적으면
     둘이 갈린다. 2026-09-01 에 실제로 갈려 있었다 — 대장은 회전반경을
     "7종 전수 확인 0건" 이라 선언하는데 화면은 7.30m 을 띄우고 있었다
     (DECISIONS 87 ③). 숫자를 복사하지 않는 규칙(§84)을 플래그에도 적용한다. */
let SPEC = null;

/* 회전반경을 말해도 되는가. 대장이 미검증이면 전 차종이 공백이다.
   ★ can_turn() 이 같은 플래그를 보고 아무것도 막지 않는다(DECISIONS 81).
     판정이 "못 믿는 값" 으로 아는데 화면만 모르면, 관제사는 그 숫자를 보고
     시스템이 회전을 반영한다고 읽는다. 반영하지 않는다.
   ★ SPEC 을 못 받았을 때도 false 다. 모르면 말하지 않는 쪽으로 기운다. */
const turnTrusted = () => SPEC?.turn_radius_verified === true;

/* #veh 컨테이너. 안쪽 요소는 전부 여기서 찾는다.
   ★ document.getElementById 로 찾지 않는다. 안쪽 요소(select)는
     이 모듈이 실행 중에 만드는 것이라 index.html 에 없다.
     tests/test_contract.py::test_web_dom_refs_exist 가 "js 가 참조하는 id 는
     index.html 에 전부 있어야 한다"를 검사하므로 전역 id 조회를 쓰면 걸린다.
     검사를 피하려는 우회가 아니라 원래 이쪽이 맞다 — 지역 요소를 문서 전체에서
     찾을 이유가 없고, id 를 안 쓰면 이름 충돌도 안 난다.
   ★ index.html 에 실제로 있는 id 는 "veh" 하나뿐이다. */
let HOST = null;
const vehicleListeners = new Set();

// 지도 화면이 선택 변경을 구독한다. 제원 표시와 판정 갱신의 책임은 분리한다.
export function onVehicleChange(listener){
  vehicleListeners.add(listener);
  return () => vehicleListeners.delete(listener);
}

export { demoPassLine as passLine } from "../road-assessment/width-policy.js";
import { demoPassLine as passLine } from "../road-assessment/width-policy.js";

function profileOf(entry){
  if (!PROFILES || !entry.profile) return null;
  return PROFILES[entry.profile] || null;
}

/* 전폭과 그 근거. 값과 출처를 한 번에 돌려줘서 화면·판정이 같은 근거를 쓴다.
   source — "card"(관리카드 묶음 최대) · "profile"(대표 제원) · null(미확인) */
export function widthInfo(entry){
  const pr = profileOf(entry);
  const plates = Array.isArray(entry.vehicles) ? entry.vehicles : [];
  const fallback = (why) => pr
    ? { width: mm2m(pr.width), source: "profile",
        basis: `대표 제원 ${pr.label}${why ? " · " + why : ""} · 실차 미확인` }
    : { width: null, source: null, basis: `전폭 미확인${why ? " · " + why : ""}` };
  if (!plates.length) return fallback("");
  if (!CARDS) return fallback("관리카드 발행물 없음");
  const found = plates.map(p => CARDS[p] || null);
  const missing = plates.filter((p, i) => !found[i]);
  if (missing.length) return fallback(`관리카드 없음 ${missing.join("·")}`);
  if (plates.length !== entry.count)
    return fallback(`관리카드 ${plates.length}대 / 보유 ${entry.count}대`);
  const widest = found.reduce((a, b) => (b.width_mm > a.width_mm ? b : a));
  const when = CARDS_META?.basisDate ? ` · ${CARDS_META.basisDate} 정리` : "";
  return {
    width: mm2m(widest.width_mm), source: "card",
    basis: `관리카드 ${found.length}대 최대 등록 전폭 (${found.map(c => c.plate).join("·")})`
         + `${when} · 미러 포함 여부 미확인`,
  };
}

/* 회전반경. entry.turnUnknown 이면 제원표 값이 있어도 안 가져온다.
   ★ 사다리차가 그 경우다. 광주 규격서(2025-06)에 회전반경 규정이 없고,
     차대가 6x4 3축인데 profiles.json 의 대표값은 2축 기준으로 보인다.
     실제보다 작은 값을 띄우면 오차가 안전과 반대 방향으로 난다.
     빈칸이 틀린 숫자보다 낫다. */
export const turnOf = entry => {
  /* ★ 2026-09-01. 차종별 turnUnknown 위에 대장 플래그를 얹는다.
     사다리차 둘만 하드코딩으로 빼고 펌프차 7.30m 은 그대로 나가고 있었다.
     플래그 하나가 전 차종을 지배한다 — D-30 실측이 오면 sources.yaml
     한 줄(turn_radius_verified: true)로 화면과 판정이 같이 켜진다. */
  if (!turnTrusted()) return null;
  if (entry.turnUnknown) return null;
  const pr = profileOf(entry);
  return pr ? mm2m(pr.turningRadius) : null;
};

/* 묶음 순서대로 [묶음명, 항목들] 을 낸다.
   ★ fleetGroups 에 없는 group 은 버리지 않고 맨 뒤 "그 외"로 모은다.
     목록에 차를 추가하고 group 을 안 적으면 조용히 사라지는 것이 제일 나쁘다. */
function grouped(list){
  const order = CONFIG.fleetGroups || [];
  const out = order
    .map(g => [g, list.filter(e => e.group === g)])
    .filter(([, xs]) => xs.length);
  const rest = list.filter(e => !order.includes(e.group));
  if (rest.length) out.push(["그 외", rest]);
  return out;
}

let serverProfiles=[],registeredProfiles=[],explicitSelection=false;
export function registeredVehicleId(vehicle){
  const found=registeredProfiles.find(p=>p.id===vehicle?.id && p.input_width_m===vehicle.width);
  return found?.id ?? null;
}
export function setServerVehicleProfiles(profiles){
  const fleetIds=new Set((CONFIG.fleet || []).map(entry=>entry.id));
  registeredProfiles=profiles.filter(p=>typeof p?.id==="string" && typeof p.name==="string"
    && Number.isFinite(p.input_width_m) && p.input_width_m>0);
  const next=registeredProfiles.filter(p=>!fleetIds.has(p.id));
  const select=HOST?.querySelector("select");
  if(!select){serverProfiles=next;return;}
  const existing=select.querySelector("[data-server-vehicles]");
  if(JSON.stringify(next)===JSON.stringify(serverProfiles) && Boolean(existing)===Boolean(next.length))return;
  serverProfiles=next;
  existing?.remove();
  if(next.length){
    const group=select.ownerDocument.createElement("optgroup");
    group.label="공용 서버 시험 차량";group.dataset.serverVehicles="";
    for(const profile of next){
      const option=select.ownerDocument.createElement("option");
      option.value=profile.id;option.textContent=`${profile.name} · ${profile.input_width_m} m`;
      group.append(option);
    }
    select.append(group);
  }
  // 최초 자동 선택만 공통 연결 기본값을 따른다. 보유 차량의 전폭을 팀 차량에
  // 대응시키지 않으며, 사용자 선택과 공용 신고에서 복원한 차량은 유지한다.
  const defaultId=ANALYSIS_DEFAULTS.vehicleProfileId;
  if(!explicitSelection && serverProfiles.some(profile=>profile.id===defaultId))applyVehicle(defaultId);
  else if(S.vehicle?.widthSource==="catalog")applyVehicle(S.vehicle.id);
}

export function setVehicle(id){
  explicitSelection=true;
  applyVehicle(id);
}

function applyVehicle(id){
  const list = CONFIG.fleet || [];
  const profile=serverProfiles.find(row=>row.id===id);
  const e = profile ? {id:profile.id,label:profile.name} : list.find(x => x.id === id) || list[0];
  if (!e) return;

  const wi = profile ? {width:profile.input_width_m,source:"catalog",basis:"공용 서버 차량 목록에 등록된 시험 전폭"} : widthInfo(e);
  /* 툴팁의 여유 줄이 읽을 값. 제원이 없으면 width 를 null 로 둔다 —
     0 이나 2.5 로 채우면 모르는 것이 아는 것처럼 계산에 들어간다. */
  S.vehicle = {
    id: e.id, label: e.label,
    width: wi.width,
    widthSource: wi.source,
    widthBasis: wi.basis,
    vehicles: Array.isArray(e.vehicles) ? [...e.vehicles] : [],
    turn : turnOf(e),
    outrigger: e.outrigger ?? null,
    passLine: passLine(wi.width),
    match: e.match, grade: e.grade,
  };

  const sel = HOST && HOST.querySelector("select");
  if (sel && sel.value !== e.id) sel.value = e.id;
  vehicleListeners.forEach(listener => listener(S.vehicle));
}

export async function initVehicleSelect(){
  const host = document.getElementById("veh");
  if (!host) return;
  HOST = host;
  const list = CONFIG.fleet || [];
  if (!list.length){ host.style.display = "none"; return; }

  /* ★ 버튼 격자에서 드롭다운으로 바꿨다(2026-09-01). 패널 폭이 288px 인데
     차종 이름이 길어("굴절형 사다리차 27m") 버튼이 2~3줄로 접히면서, 여덟 개가
     판정 범례보다 넓은 자리를 차지했다. 차량 선택은 한 번 고르고 마는 값이라
     상시 펼쳐 둘 이유가 없다 — 고른 결과만 아래 요약에 남으면 된다.
   ★ 네이티브 <select> 를 쓴다. optgroup 을 직접 만든 목록으로 흉내 내면
     키보드 이동·모바일 휠 선택을 전부 다시 짜야 한다.
   ★ 보유 대수 출처(CONFIG.fleetSource)는 공공누리 4유형이라 표기가 의무다.
     출처 줄을 화면에서 뺀 뒤(2026-10-28) select 의 title 로 남긴다. */
  host.innerHTML =
    `<div class="veh-pick">
       <select aria-label="기준 차량 선택" title="${escHtml(CONFIG.fleetSource || "")}">
         ${grouped(list).map(([g, xs]) =>
           `<optgroup label="${g}">${xs.map(e =>
             `<option value="${e.id}">${e.label} · ${e.count}대</option>`
           ).join("")}</optgroup>`).join("")}
       </select>
     </div>`;

  host.querySelector("select")
      ?.addEventListener("change", ev => setVehicle(ev.target.value));
  if(registeredProfiles.length)setServerVehicleProfiles(registeredProfiles);

  /* 먼저 대수·배치로 한 번 그린다. 제원표가 늦거나 실패해도 화면은 선다. */
  applyVehicle(S.vehicle?.id || CONFIG.fleetDefault || list[0].id);

  /* ★ 둘을 나란히 받는다. 하나가 실패해도 나머지는 붙는다 —
     제원표가 없으면 치수가 비고, 대장이 없으면 회전반경이 빈다.
     둘 다 없어도 대수와 배치는 뜬다. */
  const [profRes, specRes, cardRes] = await Promise.allSettled([
    fetch(CONFIG.vehicleProfiles || "./assets/vehicles/profiles.json"),
    fetch(CONFIG.vehicleSpec || "./data/vehicle_spec.json"),
    fetch(CONFIG.fleetVehicles || "./data/fleet_vehicles.json"),
  ]);

  try {
    if (profRes.status !== "fulfilled" || !profRes.value.ok)
      throw new Error(String(profRes.reason || profRes.value?.status));
    const j = await profRes.value.json();
    PROFILES = Object.fromEntries((j.profiles || []).map(p => [p.id, p]));
  } catch (err) {
    console.warn("차량 제원(profiles.json) 로드 실패 — 대수만 표시한다", err);
  }

  try {
    if (specRes.status !== "fulfilled" || !specRes.value.ok)
      throw new Error(String(specRes.reason || specRes.value?.status));
    SPEC = await specRes.value.json();
  } catch (err) {
    /* 못 받으면 turnTrusted() 가 false 라 회전반경이 전부 빈칸이 된다.
       모르는 것을 아는 것처럼 띄우는 것보다 낫다. */
    console.warn("차량 제원 대장(vehicle_spec.json) 로드 실패 — 회전반경을 띄우지 않는다", err);
  }

  try {
    if (cardRes.status !== "fulfilled" || !cardRes.value.ok)
      throw new Error(String(cardRes.reason || cardRes.value?.status));
    const j = await cardRes.value.json();
    const list = Array.isArray(j?.vehicles) ? j.vehicles : [];
    /* ★ 등록번호·양수 전폭이 있는 행만 받는다. 깨진 행을 0 으로 받으면
       묶음 최대가 틀린 쪽으로 기운다. */
    CARDS = Object.fromEntries(list
      .filter(c => c && typeof c.plate === "string" && Number.isFinite(c.width_mm) && c.width_mm > 0)
      .map(c => [c.plate, c]));
    CARDS_META = { basisDate: typeof j?.basisDate === "string" ? j.basisDate : null };
  } catch (err) {
    /* 못 받으면 widthInfo() 가 대표 제원으로 떨어지고 근거 줄에 그 사실이 남는다. */
    CARDS = null; CARDS_META = null;
    console.warn("관리카드 차량 제원(fleet_vehicles.json) 로드 실패 — 대표 제원으로 표시한다", err);
  }

  /* 제원·대장이 붙었으니 현재 선택을 다시 그린다. */
  applyVehicle(S.vehicle ? S.vehicle.id : (CONFIG.fleetDefault || list[0].id));
}
