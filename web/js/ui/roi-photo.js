/* Local photo pixel-ratio workflow with optional loopback-server inference and explicit review. No remote upload or verdict.
   Original pixel coordinates stay in memory and are discarded with the photo. */
import { S } from "../state.js";
import { createSegmentationViewer } from "./roi-segmentation.js";
import { createRoadRoiEditor } from "./road-roi-editor.js";
import { proposeAutomaticRoadAnalysis } from "../road-roi.js";
import { inspectMaskLine, estimateMaskCandidate } from "../segmentation-line.js";
import { VEHICLE_WIDTH_CATALOG } from "../vehicle-width-catalog.js";
import { estimateVehicleCorridor, summarizeVehicleProfile } from "../vehicle-width.js";

const SOURCE = "roi-photo-candidate";
const NS = "http://www.w3.org/2000/svg";
const POINT_LABELS = ["차도 왼끝", "차도 오른끝", "통로 왼끝", "통로 오른끝"];
const EMPTY = () => ({type:"FeatureCollection", features:[]});
const finitePoint = p => p && Number.isFinite(p.x) && Number.isFinite(p.y);

/* 1.5% is a click alignment tolerance, not an accuracy or road safety threshold. */
export const LINE_PICK_TOLERANCE = 0.015;

export function measurePhotoLine(points, referenceWidth = null, continuousConfirmed = false){
  const result = {status:"incomplete", reason:"같은 측정선에 네 점을 선택해 주세요.",
    total_px:null, free_px:null, ratio:null, width_m:null, color:null};
  const invalid = reason => ({...result, status:"invalid", reason});
  if(!Array.isArray(points) || points.length > 4 || !points.every(finitePoint))
    return invalid("유효한 사진 좌표가 아닙니다.");
  if(points.length < 4) return result;
  const [a,b,c,d] = points;
  const dx = b.x-a.x, dy = b.y-a.y, length = Math.hypot(dx,dy);
  if(length < 10 || dx <= 0)
    return invalid("전체 차도의 왼끝부터 오른끝까지 충분히 떨어진 두 점을 선택해 주세요.");
  const project = p => ((p.x-a.x)*dx+(p.y-a.y)*dy)/(length*length);
  const distance = p => Math.abs((p.x-a.x)*dy-(p.y-a.y)*dx)/length;
  const left = project(c), right = project(d);
  if(distance(c) > Math.max(2,length*LINE_PICK_TOLERANCE) ||
     distance(d) > Math.max(2,length*LINE_PICK_TOLERANCE))
    return invalid("통로의 두 점을 전체 차도와 같은 측정선 위에 다시 선택해 주세요.");
  if(left < 0 || right > 1 || left >= right)
    return invalid("연속 통로는 차도 안에서 왼끝 → 오른끝 순서로 선택해야 합니다.");
  result.total_px = length;
  result.free_px = (right-left)*length;
  result.ratio = right-left;
  if(!continuousConfirmed)
    return {...result, status:"confirm_continuity", reason:"두 점 사이가 장애물 없이 이어진 한 통로인지 확인해 주세요."};
  if(referenceWidth === null || referenceWidth === "")
    return {...result, status:"scale_required", reason:"기준 폭 미입력 · 픽셀 비율만 확인할 수 있습니다."};
  if(typeof referenceWidth !== "number" || !Number.isFinite(referenceWidth) || referenceWidth <= 0)
    return {...result, status:"invalid", reason:"선택한 출처의 기준 폭은 양수의 유한한 m 숫자여야 합니다."};
  return {...result, status:"estimated", width_m:result.ratio*referenceWidth,
    reason:"수동 측정선의 보정 전 추정 폭입니다. 실제 통행 판정은 아직 없습니다."};
}

/* The scale belongs to the full road line; changing either endpoint invalidates it. */
export function undoMeasurementPoint(points, referenceWidth = null){
  const remaining = points.slice(0,-1);
  return {points:remaining, referenceWidth:remaining.length < 2 ? null : referenceWidth};
}

/* A replacement or clear invalidates pending decode and revokes the previous blob URL. */
export function createLocalPhotoLoader({createURL, revokeURL, decode, publish, reject}){
  let version = 0, activeURL = null;
  const clear = () => {
    version++;
    if(activeURL) revokeURL(activeURL);
    activeURL = null;
  };
  return {
    clear,
    async load(file){
      clear();
      const current = version;
      try {
        if(!file || !["image/jpeg","image/png","image/webp"].includes(file.type))
          throw new Error("JPG, PNG 또는 WebP 사진을 선택해 주세요.");
        const url = createURL(file);
        activeURL = url;
        const size = await decode(url);
        if(current !== version) return;
        if(!Number.isFinite(size.width) || !Number.isFinite(size.height) ||
           size.width <= 0 || size.height <= 0)
          throw new Error("사진의 원본 크기를 읽을 수 없습니다.");
        publish({url, width:size.width, height:size.height, name:file.name});
      } catch(error){
        if(current !== version) return;
        clear();
        reject(error);
      }
    },
  };
}

export function initRoiPhoto(segments){
  const params = new URLSearchParams(window.location.search);
  if(params.get("roi-photo") !== "1") return;
  const features = segments.features.filter(f => f.geometry?.type === "LineString" &&
    typeof f.properties?.seg_uid === "string");
  if(!features.length) return;
  const roads = new Map(features.map(f => [f.properties.seg_uid,f]));
  const panel = document.createElement("aside");
  panel.id = "roi-photo-panel";
  panel.setAttribute("aria-label","사진 측정 준비");
  panel.innerHTML = `
    <header class="roi-photo-head"><div><span class="roi-photo-tag">기획서 기반 · 사진 분석 준비</span>
      <h2>사진 기반 통행 폭 분석</h2></div><div class="roi-photo-head-actions"><button id="roi-photo-expand" type="button" aria-pressed="false">분석 크게 보기</button><a href="./">기본 지도 ↗</a><button id="roi-photo-close" class="roi-photo-close" type="button" aria-label="사진 AI 분석 닫기" title="닫기">×</button></div></header>
    <div class="roi-photo-body">
      <p class="roi-photo-note">새 AI 분석은 모델을 준비한 로컬 서버에서만 실행됩니다. 공개 지도에서는 사진과 저장한 분석 결과 JSON을 열어 확인할 수 있습니다.</p>
      <p class="roi-photo-flow">사진·기준 폭 → 도로·장애물 구분 → 연결 통로 폭 → 보정·통행 판정 → GIS·경로</p>
      <p class="roi-photo-intro">사진의 통로 비율에 선택한 도로의 GIS 폭을 적용해 추정합니다. 실측 폭이 있으면 선택해 비교할 수 있으며, 통행 판정은 아직 하지 않습니다.</p>
      <section class="roi-photo-road-section">
        <label for="roi-photo-road">1. 도로 위치 후보 · 현장 확인 전</label>
        <div class="roi-photo-road-row"><select id="roi-photo-road"></select>
          <button id="roi-photo-locate" type="button">위치 보기</button></div>
        <p class="roi-photo-caption">흰 테두리의 하늘색 점선은 위치 후보입니다. 주변 도로의 기존 색은 사진 분석 결과가 아닙니다.</p>
      </section>
      <section>
        <label for="roi-photo-file">2. 이 컴퓨터에서 사진 열기</label>
        <input id="roi-photo-file" type="file" accept="image/jpeg,image/png,image/webp">
        <p class="roi-photo-caption">사진은 이 탭에 표시됩니다. AI 분석 버튼을 누르면 이 컴퓨터의 서버 메모리로 전달하며, 외부 전송·자동 저장·원본 수정은 하지 않습니다.</p>
        <div class="roi-photo-photo-row"><p id="roi-photo-info" class="roi-photo-meta" aria-live="polite">사진 미선택</p>
          <button id="roi-photo-clear" type="button">사진 지우기</button></div>
        <div id="roi-photo-stage" class="roi-photo-stage">
          <p id="roi-photo-empty">사진을 열면 이곳에서 측정선을 고를 수 있어요.</p>
          <svg id="roi-photo-svg" xmlns="http://www.w3.org/2000/svg" role="img"
            aria-label="도로 영역과 측정선을 확인하고 수정할 원본 사진" preserveAspectRatio="xMidYMid meet" hidden>
            <image id="roi-photo-image"></image><g id="roi-photo-marks"></g>
          </svg>
        </div>
      </section>
      <section id="roi-photo-segmentation"></section>
      <section id="roi-photo-auto-draft" class="roi-photo-auto-draft" hidden aria-label="AI 자동 분석 초안">
        <h3>AI가 자동으로 찾은 통로 · 미확인 초안</h3>
        <p id="roi-photo-auto-draft-status" role="status"></p>
        <p class="roi-photo-caption">아래 값은 GIS 폭을 적용한 조건부 AI 추정입니다. 가려진 차도 끝은 자동 복원하지 못하며, 경계가 안쪽으로 잡히면 폭이 과대 추정될 수 있습니다. 전체 최소 폭·통행 판정이 아닙니다.</p>
        <label for="roi-photo-auto-draft-line">사진에서 볼 AI 측정선</label>
        <select id="roi-photo-auto-draft-line"></select>
        <div class="roi-photo-auto-table-wrap"><table class="roi-photo-auto-table"><thead><tr><th>측정선</th><th>통로 비율</th><th>조건부 폭</th><th>상태</th></tr></thead><tbody id="roi-photo-auto-draft-rows"></tbody></table></div>
        <button id="roi-photo-auto-draft-review" type="button">사진에서 경계·통로 확인하기</button>
      </section>
      <section class="roi-photo-manual">
        <h3>4. 선택한 측정선의 통로 폭 계산</h3>
        <div id="roi-photo-workspace-toolbar">
          <label for="roi-photo-measure-mode">측정선 설정 방식</label>
          <select id="roi-photo-measure-mode"><option value="roi">AI 도로 영역 초안 → 확인 후 자동 측정선</option><option value="mask">비교: 차도 양 끝을 직접 선택</option><option value="manual">비교: 네 점을 직접 선택</option></select>
        </div>
        <div id="roi-photo-roi-editor"></div>
        <p class="roi-photo-formula">추정 통행 폭 = 이어진 통로 픽셀 길이 ÷ 전체 차도 픽셀 길이 × 선택한 기준 폭</p>
        <p id="roi-photo-measure-help" class="roi-photo-caption">원본 사진에서 같은 측정선의 전체 차도 왼끝 → 오른끝을 누르세요.</p>
        <div class="roi-photo-measure-actions"><strong id="roi-photo-next">사진을 먼저 열어 주세요.</strong>
          <button id="roi-photo-undo" type="button">한 점 취소</button>
          <button id="roi-photo-reset" type="button">측정선 다시</button></div>
        <div id="roi-photo-auto-options">
          <label for="roi-photo-candidate">AI가 찾은 도로 영역 후보 · 직접 선택</label>
          <select id="roi-photo-candidate" disabled><option value="">측정선과 분할 결과가 필요합니다</option></select>
          <p id="roi-photo-auto-summary" class="roi-photo-caption"></p>
        </div>
        <label class="roi-photo-check"><input id="roi-photo-continuous" type="checkbox">
          <span>선택한 구간이 원본 사진에서도 장애물 없이 이어진 한 통로인지 확인했어요.</span></label>
        <label for="roi-photo-width-source">계산에 사용할 도로 폭</label>
        <select id="roi-photo-width-source" aria-describedby="roi-photo-reference-note">
          <option value="gis">GIS에 저장된 도로 폭 사용</option>
          <option value="measured">직접 잰 실측 폭 사용 · 선택 사항</option>
        </select>
        <div id="roi-photo-gis-reference" class="roi-photo-reference-card">
          <span>선택 도로의 GIS 폭</span><strong id="roi-photo-reference-gis-width">—</strong>
        </div>
        <div id="roi-photo-measured-reference" hidden>
          <label for="roi-photo-width">같은 측정 위치에서 잰 도로 전체 폭 (m)</label>
          <input id="roi-photo-width" type="number" min="0" step="any" inputmode="decimal" placeholder="실측값이 있을 때만 입력" disabled>
        </div>
        <p id="roi-photo-reference-note" class="roi-photo-caption"></p>
        <div class="roi-photo-result" aria-live="polite">
          <strong id="roi-photo-status">사진 미선택</strong>
          <dl><dt>계산에 사용한 기준 폭</dt><dd id="roi-photo-reference-used">—</dd>
            <dt>전체 차도 / 선택 통로</dt><dd id="roi-photo-pixel-lengths">—</dd>
            <dt>통로 / 전체 차도 픽셀 비율</dt><dd id="roi-photo-ratio">—</dd>
            <dt id="roi-photo-estimate-label">분할 기반 보정 전 추정 폭</dt><dd id="roi-photo-estimate">—</dd>
            <dt>사진의 통행 판정</dt><dd>미산출</dd></dl>
          <p id="roi-photo-calculation" class="roi-photo-formula"></p>
          <p id="roi-photo-reason"></p>
        </div>
        <p class="roi-photo-note">선택한 측정선에서 도로로 분류된 연속 구간만 계산합니다. AI가 사진 속 연결을 따라 만든 통로 초안은 실제로 이어지는지 확인해야 합니다. 작은 장애물 구간은 합치지 않으며, 오분류 검증·주차 보정·전체 최소 폭·통행 판정은 아직 남아 있습니다.</p>
        <details><summary>원본 사진의 측정점 좌표</summary><pre id="roi-photo-coordinates">측정점 없음</pre></details>
      </section>
      <details class="roi-photo-vehicle-experiment">
        <summary>별도 참고 실험: 차량 제원으로 비교하기</summary>
        <section class="roi-photo-vehicle-section">
        <p class="roi-photo-note">차량 유형 선택은 기획서의 사진 분석에 필수인 단계가 아닙니다. 아래 값은 별도 가정 계산이며, 위의 픽셀 비율 측정이나 통행 판정에 반영하지 않습니다.</p>
        <h3>차량 제원 기반 가정 계산</h3>
        <p class="roi-photo-caption">한쪽에 평행 주차한 차량 한 대 옆의 통로를 계산합니다. 사진을 보며 유형과 주차 조건을 직접 확인해 주세요.</p>
        <label for="roi-photo-vehicle-type">사진 속 차량 유형</label>
        <select id="roi-photo-vehicle-type"><option value="">차량 유형을 선택해 주세요</option></select>
        <div id="roi-photo-vehicle-profile" class="roi-photo-profile" hidden>
          <p id="roi-photo-vehicle-summary"></p>
          <p class="roi-photo-caption">대표값은 제원 표본의 중앙값입니다. 표본 범위는 이 차급 전체의 폭 한계나 정확도 범위가 아닙니다.</p>
          <details><summary>사용한 차량 제원과 출처</summary><ul id="roi-photo-vehicle-sources"></ul>
            <p id="roi-photo-vehicle-basis" class="roi-photo-caption"></p></details>
        </div>
        <div class="roi-photo-gis-width"><span>선택한 구간의 GIS 도로 폭</span><strong id="roi-photo-gis-width">—</strong></div>
        <p id="roi-photo-gis-note" class="roi-photo-caption"></p>
        <div class="roi-photo-input-grid">
          <div><label for="roi-photo-wall-gap">차량과 벽·도로 끝 사이의 틈 (m)</label>
            <input id="roi-photo-wall-gap" type="number" min="0" step="any" inputmode="decimal" placeholder="모르면 비워 두세요"></div>
          <div><label for="roi-photo-lateral-allowance">미러 등 추가로 점유한 폭 (m)</label>
            <input id="roi-photo-lateral-allowance" type="number" min="0" step="any" inputmode="decimal" placeholder="제원에 포함된 부분은 제외"></div>
        </div>
        <p class="roi-photo-caption">추가 점유 폭은 제원에 빠진 미러·돌출부 등으로 통로가 더 줄어드는 양입니다. 확인한 값이나 가정을 직접 입력하며, 빈칸을 0으로 간주하지 않습니다.</p>
        <label class="roi-photo-check"><input id="roi-photo-vehicle-confirm" type="checkbox">
          <span>사진과 지도 위치를 대조했으며, 한쪽에 평행 주차한 한 차량의 측정 위치에 이 GIS 폭과 입력값을 적용하는 것으로 가정합니다.</span></label>
        <div class="roi-photo-result roi-photo-vehicle-result" aria-live="polite">
          <strong id="roi-photo-vehicle-status">사진과 차량 유형을 선택해 주세요</strong>
          <dl><dt>대표 폭으로 계산한 통로</dt><dd id="roi-photo-vehicle-estimate">—</dd>
            <dt>제원 표본에 따른 통로 범위</dt><dd id="roi-photo-vehicle-range">—</dd>
            <dt>소방차 통행 판정</dt><dd>미산출</dd></dl>
          <p id="roi-photo-vehicle-formula" class="roi-photo-formula"></p>
          <p id="roi-photo-vehicle-reason" class="roi-photo-caption"></p>
        </div>
        <p class="roi-photo-note">차량 유형은 자동 인식 결과가 아닙니다. 다른 장애물·비스듬한 주차·맞은편 차량은 별도 확인이 필요하며, 이 계산을 골목 전체의 최소 폭이나 통과 보장으로 사용하지 않습니다.</p>
        </section>
      </details>
    </div>`;
  document.body.append(panel);
  document.body.classList.add("roi-photo-mode");
  const el = id => panel.querySelector("#roi-photo-"+id);
  const road = el("road"), svg = el("svg");
  let photo = null, points = [], photoError = "", activePhotoFile = null;
  let maskResult = null, candidateIndex = null;
  let automaticAnalysis = null, automaticLineIndex = null;
  const area = createRoadRoiEditor(el("roi-editor"),{
    onChange:() => {
      points = area.getSelection(); candidateIndex = null;
      const status = area.getStatus();
      if(!status.automaticDraft){ automaticAnalysis = null; automaticLineIndex = null; }
      else if(status.confirmed && automaticAnalysis){
        automaticLineIndex = status.selectedIndex;
        candidateIndex = automaticAnalysis.lines[status.selectedIndex]?.candidate_index ?? null;
      }
      el("width").value = ""; el("continuous").checked = false; render();
    },
    onShowPhoto:() => el("stage").scrollIntoView?.({block:"center",behavior:"smooth"}),
  });
  const segmentation = createSegmentationViewer(el("segmentation"),el("stage"),{onResult:(value,{automatic = false} = {}) => {
    maskResult = value; candidateIndex = null; el("continuous").checked = false;
    automaticAnalysis = null; automaticLineIndex = null;
    area.setContext(photo,value);
    if(automatic && value){
      automaticAnalysis = proposeAutomaticRoadAnalysis(value,gisReferenceWidth());
      automaticLineIndex = automaticAnalysis.selected_line_index;
      area.setAutomaticDraft(automaticAnalysis);
      el("measure-mode").value = "roi";
    }
    if(el("measure-mode").value === "roi"){points = []; el("width").value = "";}
    render();
  }});
  const compare = panel.querySelector("#roi-seg-compare");
  compare.before(el("auto-draft"),el("workspace-toolbar"),el("roi-editor"));
  panel.querySelector("#roi-seg-source-slot").previousElementSibling.textContent = "원본 사진 · 도로 영역·측정선";
  for(const f of features){
    const option = document.createElement("option");
    option.value = f.properties.seg_uid;
    const name = typeof f.properties.road_name === "string" && f.properties.road_name.trim()
      ? f.properties.road_name : "이름 없는 도로";
    const length = f.properties.length_m;
    const suffix = typeof length === "number" && Number.isFinite(length) && length > 0
      ? " · 약 "+Math.round(length)+" m 구간" : "";
    const width = f.properties.width_min_m;
    const widthSuffix = typeof width === "number" && Number.isFinite(width) && width > 0
      ? " · GIS 폭 "+width.toFixed(2)+" m" : "";
    option.textContent = name+suffix+widthSuffix;
    road.append(option);
  }
  const profiles = new Map(VEHICLE_WIDTH_CATALOG.profiles.map(profile => [profile.id,profile]));
  for(const profile of profiles.values()){
    const option = document.createElement("option");
    option.value = profile.id; option.textContent = profile.label;
    el("vehicle-type").append(option);
  }
  const requested = params.get("road");
  const initial = roads.get(requested) ||
    features.find(f => f.properties.road_name?.includes("백서로224번길")) || features[0];
  road.value = initial.properties.seg_uid;
  S.map.addSource(SOURCE,{type:"geojson",data:EMPTY()});
  S.map.addLayer({id:SOURCE+"-halo",type:"line",source:SOURCE,
    layout:{"line-cap":"round","line-join":"round"},
    paint:{"line-color":"#ffffff","line-width":13,"line-opacity":0.9}});
  S.map.addLayer({id:SOURCE+"-line",type:"line",source:SOURCE,
    paint:{"line-color":"#35d6ef","line-width":7,"line-dasharray":[2,1.5]}});
  const locate = () => {
    const feature = roads.get(road.value);
    S.map.getSource(SOURCE).setData({type:"FeatureCollection",features:[{
      type:"Feature",geometry:feature.geometry,properties:{road_id:road.value},
    }]});
    const bounds = feature.geometry.coordinates.reduce((b,[x,y]) => [
      [Math.min(b[0][0],x),Math.min(b[0][1],y)],
      [Math.max(b[1][0],x),Math.max(b[1][1],y)],
    ],[[Infinity,Infinity],[-Infinity,-Infinity]]);
    const wide = window.innerWidth > 900;
    const panelSize = panel.getBoundingClientRect();
    S.map.fitBounds(bounds,{pitch:0,bearing:0,maxZoom:19,duration:500,
      padding:{left:wide ? 50:25,top:50,
        right:wide ? Math.min(panelSize.width+45,window.innerWidth-150):25,
        bottom:wide ? 50:Math.min(panelSize.height+35,window.innerHeight-140)}});
  };
  const gisReferenceWidth = () => {
    const value = roads.get(road.value).properties.width_min_m;
    return typeof value === "number" && Number.isFinite(value) && value > 0 ? value : null;
  };
  const referenceWidth = () => {
    if(el("width-source").value === "gis") return gisReferenceWidth();
    if(el("width-source").value !== "measured") return NaN;
    const input = el("width");
    return input.validity.badInput ? NaN : input.value.trim() === "" ? null : Number(input.value);
  };
  const renderReference = () => {
    const usingGis = el("width-source").value === "gis";
    const usingMeasured = el("width-source").value === "measured";
    const gisWidth = gisReferenceWidth();
    el("gis-reference").hidden = !usingGis;
    el("measured-reference").hidden = !usingMeasured;
    el("width").disabled = !usingMeasured;
    el("reference-gis-width").textContent = gisWidth === null ? "폭 정보 없음" : gisWidth.toFixed(2)+" m";
    el("reference-note").textContent = usingGis
      ? gisWidth === null
        ? "선택한 도로에 유효한 GIS 폭이 없어 미터 폭은 계산하지 않습니다. 실측값이 있으면 위에서 실측 사용을 선택하세요."
        : "선택 도로 구간의 최소 표본 폭을 사진 측정선에 적용합니다. "+
          (roads.get(road.value).properties.width_verified === true ? "GIS 검증 표시가 있지만 사진 속 이 단면의 실측값이라는 뜻은 아닙니다." : "현장 미검증 GIS 자료이며 사진 속 이 단면의 실제 폭과 다를 수 있습니다.")
      : usingMeasured ? "같은 사진 측정선에서 잰 도로 전체 폭을 입력하세요. 입력하지 않으면 픽셀 비율만 표시합니다. 실측값이 없어도 GIS 폭을 선택해 추정할 수 있습니다."
      : "기준 폭의 출처를 선택해 주세요.";
    const width = referenceWidth();
    const valid = typeof width === "number" && Number.isFinite(width) && width > 0;
    el("reference-used").textContent = (usingGis ? "GIS 도로 폭" : usingMeasured ? "실측 기준 폭" : "출처 미선택")+
      " · "+(valid ? width.toFixed(2)+" m" : "미산출");
  };
  const numberInput = id => {
    const input = el(id);
    return input.validity.badInput ? NaN : input.value.trim() === "" ? null : Number(input.value);
  };
  let displayedProfileId = null;
  const renderVehicle = () => {
    const properties = roads.get(road.value).properties;
    const gisWidth = gisReferenceWidth();
    const validGisWidth = gisWidth !== null;
    el("gis-width").textContent = validGisWidth ? gisWidth.toFixed(2)+" m" : "폭 정보 없음";
    el("gis-note").textContent = validGisWidth
      ? "구간의 지도 단면에서 계산한 최소 표본 폭입니다. "+
        (properties.width_verified === true ? "GIS 검증 표시가 있어도 사진의 측정 위치와 같은 폭인지는 별도 확인해야 합니다." : "현장 미검증이며 사진 속 측정 위치의 폭과 다를 수 있습니다.")
      : "선택한 구간에 유효한 GIS 폭이 없어 계산할 수 없습니다.";
    const profile = profiles.get(el("vehicle-type").value);
    if(displayedProfileId !== (profile?.id ?? null)){
      displayedProfileId = profile?.id ?? null;
      el("vehicle-sources").replaceChildren();
      el("vehicle-profile").hidden = !profile;
      if(profile){
        try {
          const summary = summarizeVehicleProfile(profile);
          el("vehicle-summary").textContent = "대표 폭 "+summary.representative_m.toFixed(2)+" m · 표본 "+summary.min_m.toFixed(3)+"–"+summary.max_m.toFixed(3)+" m ("+summary.sample_count+"종)";
          for(const sample of profile.samples){
            const li = document.createElement("li"), link = document.createElement("a");
            link.textContent = sample.model+" · "+(sample.width_mm/1000).toFixed(3)+" m";
            link.href = sample.source_url; link.target = "_blank"; link.rel = "noopener noreferrer";
            li.append(link); el("vehicle-sources").append(li);
          }
          el("vehicle-basis").textContent = (profile.note || "")+" 제조사 전폭의 미러 포함 범위를 출처에서 확인하고, 이미 포함된 폭은 중복해서 빼지 마세요. 표본 확인: "+VEHICLE_WIDTH_CATALOG.version;
        } catch(error){
          el("vehicle-summary").textContent = error.message;
          el("vehicle-basis").textContent = "제원 자료를 확인할 수 없어 계산을 보류합니다.";
        }
      }
    }
    const measured = estimateVehicleCorridor({roadWidthM:validGisWidth ? gisWidth : null,
      profile,wallGapM:numberInput("wall-gap"),lateralAllowanceM:numberInput("lateral-allowance"),
      assumptionsConfirmed:el("vehicle-confirm").checked});
    const ready = photo && measured.status === "estimated";
    const names = {estimated:"GIS·차량 제원으로 추정 · 검증 전",assumptions_required:"적용 가정 확인 필요",
      input_required:"차량 유형과 주차 조건을 입력해 주세요",invalid:"입력과 적용 조건 확인 필요"};
    el("vehicle-status").textContent = photo ? names[measured.status] || "입력 확인 필요" : "사진을 먼저 열어 주세요";
    el("vehicle-estimate").textContent = ready ? measured.representative_m.toFixed(2)+" m" : "—";
    el("vehicle-range").textContent = ready ? measured.width_min_m.toFixed(2)+"–"+measured.width_max_m.toFixed(2)+" m" : "—";
    el("vehicle-formula").textContent = ready
      ? "GIS 폭 "+gisWidth.toFixed(2)+" − 차량 대표 폭 "+summarizeVehicleProfile(profile).representative_m.toFixed(2)+
        " − 벽 쪽 틈 "+numberInput("wall-gap").toFixed(2)+" − 추가 점유 "+numberInput("lateral-allowance").toFixed(2)+" (m)"
      : "도로 폭 − 차량 폭 − 벽 쪽 틈 − 추가 점유 폭";
    el("vehicle-reason").textContent = !photo ? "사진을 열고 차량과 도로 위치를 대조해 주세요."
      : ready ? "제원 표본의 폭 차이만 반영한 범위입니다. GIS 오차·분류 오류·입력값 오차까지 포함한 정확도 범위가 아닙니다." : measured.reason;
  };
  const resetVehicle = () => {
    el("vehicle-type").value = ""; el("wall-gap").value = ""; el("lateral-allowance").value = "";
    el("vehicle-confirm").checked = false;
  };
  const renderAutomaticDraft = () => {
    el("auto-draft").hidden = !automaticAnalysis;
    el("auto-draft-rows").replaceChildren(); el("auto-draft-line").replaceChildren();
    if(!automaticAnalysis) return;
    const gisWidth = gisReferenceWidth();
    el("auto-draft-status").textContent = "GIS 기준 폭: "+(gisWidth === null ? "정보 없음" : gisWidth.toFixed(2)+" m")+" · "+automaticAnalysis.reason;
    for(const row of automaticAnalysis.lines){
      const option = document.createElement("option"); option.value = String(row.index);
      option.textContent = "측정선 "+(row.index+1)+(row.index === automaticAnalysis.selected_line_index ? " · AI 대표선" : "");
      el("auto-draft-line").append(option);
      const tr = document.createElement("tr");
      if(row.index === automaticLineIndex) tr.className = "is-selected";
      const state = row.status === "draft" ? "AI 초안 · 미확인" : "추정 보류";
      const values = [String(row.index+1),row.ratio == null ? "—" : (row.ratio*100).toFixed(1)+"%",
        row.width_m == null ? "—" : row.width_m.toFixed(2)+" m",state];
      for(const value of values){const td = document.createElement("td"); td.textContent = value; tr.append(td);}
      tr.title = row.reason; el("auto-draft-rows").append(tr);
    }
    el("auto-draft-line").value = automaticLineIndex == null ? "" : String(automaticLineIndex);
    el("auto-draft-line").disabled = !automaticAnalysis.lines.length || area.getStatus().confirmed;
    el("auto-draft-review").disabled = !automaticAnalysis.roi?.points?.length;
  };
  el("auto-draft-line").addEventListener("change",()=>{
    const index = Number(el("auto-draft-line").value);
    if(!automaticAnalysis?.lines[index] || area.getStatus().confirmed) return;
    automaticLineIndex = index; area.selectDraftLine(index); render();
  });
  el("auto-draft-review").addEventListener("click",()=>{
    if(!automaticAnalysis) return;
    el("measure-mode").value = "roi"; render();
    el("stage").scrollIntoView?.({block:"center",behavior:"smooth"});
  });
  const render = () => {
    renderVehicle(); renderReference(); renderAutomaticDraft();
    const usingGis = el("width-source").value === "gis";
    const areaMode = el("measure-mode").value === "roi";
    const automatic = areaMode || el("measure-mode").value === "mask";
    area.setEnabled(areaMode);
    const areaStatus = area.getStatus();
    const maskLine = maskResult ? inspectMaskLine(maskResult,points.slice(0,2)) : null;
    const candidates = automatic && maskLine?.status === "ready" ? maskLine.candidates : [];
    if(candidateIndex !== null && !candidates[candidateIndex]) candidateIndex = null;
    el("auto-options").hidden = !automatic;
    el("measure-help").textContent = areaMode
      ? "위의 도로 영역을 확인하면 측정선 7개가 배치됩니다. 측정선을 고른 뒤 아래에서 통로 후보를 확인하세요. 여러 선의 최소 폭은 아직 계산하지 않습니다."
      : automatic ? "원본 사진에서 같은 측정선의 전체 차도 왼끝 → 오른끝을 누르세요. 차도 경계가 가려졌다면 정확한 위치를 확인하기 전 결과를 확정하지 마세요."
      : "전체 차도 왼끝 → 오른끝 → 같은 선의 빈 통로 왼끝 → 오른끝을 순서대로 누르세요. 떨어진 틈을 더하지 않습니다.";
    el("candidate").replaceChildren();
    const placeholder = document.createElement("option"); placeholder.value = "";
    placeholder.textContent = candidates.length ? "사진에서 확인할 후보 하나를 선택해 주세요" : "선택할 통로 후보 없음";
    el("candidate").append(placeholder);
    candidates.forEach((candidate,index) => {
      const option = document.createElement("option"); option.value = String(index);
      option.textContent = "후보 "+(index+1)+" · "+(candidate.ratio*100).toFixed(1)+"% · "+candidate.length_px.toFixed(1)+" px";
      el("candidate").append(option);
    });
    el("candidate").value = candidateIndex === null ? "" : String(candidateIndex);
    el("candidate").disabled = !candidates.length;
    el("auto-summary").textContent = !maskResult ? "3단계에서 ‘AI로 분석하기’ 또는 ‘저장한 결과 불러오기’를 사용해 주세요." :
      areaMode && !areaStatus.confirmed ? "원본의 도로 영역을 확인하면 선택한 측정선의 후보를 표시합니다." :
      maskLine?.status === "ready" ? candidates.length+"개 후보를 따로 찾았어요. 합산하거나 가장 넓은 후보를 자동 선택하지 않습니다." : maskLine?.reason || "";

    el("marks").replaceChildren();
    if(photo){
      const radius = Math.max(photo.width,photo.height)*0.007;
      const add = (tag,attrs) => {
        const node = document.createElementNS(NS,tag);
        for(const [key,value] of Object.entries(attrs)) node.setAttribute(key,String(value));
        el("marks").append(node); return node;
      };
      if(areaMode) area.draw(add,radius);
      const draftRow = automaticAnalysis?.lines[automaticLineIndex];
      if(areaMode && !areaStatus.confirmed && draftRow){
        const [start,end] = draftRow.points;
        add("line",{x1:start.x,y1:start.y,x2:end.x,y2:end.y,stroke:"#ffffff","stroke-width":radius*0.4,class:"roi-auto-draft-line"});
        const candidate = draftRow.line?.candidates?.[draftRow.candidate_index];
        if(candidate){
          add("line",{x1:candidate.start.x,y1:candidate.start.y,x2:candidate.end.x,y2:candidate.end.y,
            stroke:"#35d6ef","stroke-width":radius*0.7,class:"roi-auto-draft-candidate","stroke-dasharray":radius+" "+radius/2});
        }
        add("text",{x:start.x+radius*2,y:start.y-radius*2,fill:"#ffffff","font-size":radius*1.7,
          stroke:"#172033","stroke-width":radius/5,"paint-order":"stroke"}).textContent = "AI 측정선 "+(draftRow.index+1)+" · 미확인";
      }
      for(const [start,end,stroke] of [[0,1,"#ffffff"],[2,3,"#35d6ef"]]){
        if(!points[end]) continue;
        add("line",{x1:points[start].x,y1:points[start].y,x2:points[end].x,y2:points[end].y,
          stroke:"#142331","stroke-width":radius*0.85});
        add("line",{x1:points[start].x,y1:points[start].y,x2:points[end].x,y2:points[end].y,
          stroke,"stroke-width":radius*0.45});
      }
      if(automatic){
        candidates.forEach((candidate,index) => {
          const selected = index === candidateIndex, stroke = selected ? "#35d6ef" : "#f4c66d";
          add("line",{x1:candidate.start.x,y1:candidate.start.y,x2:candidate.end.x,y2:candidate.end.y,
            stroke,"stroke-width":radius*(selected ? 0.7:0.4)});
          add("text",{x:(candidate.start.x+candidate.end.x)/2,y:(candidate.start.y+candidate.end.y)/2-radius*1.4,
            "text-anchor":"middle",fill:stroke,stroke:"#142331","stroke-width":radius*0.08,
            "paint-order":"stroke","font-size":radius*1.2,"font-weight":"700"}).textContent = "후보 "+(index+1);
        });
      }
      points.forEach((point,index) => {
        add("circle",{cx:point.x,cy:point.y,r:radius,fill:index < 2 ? "#fff":"#35d6ef",
          stroke:"#142331","stroke-width":radius*0.2});
        add("text",{x:point.x,y:point.y+radius*0.34,"text-anchor":"middle",fill:"#142331",
          "font-size":radius*1.2,"font-weight":"700"}).textContent = String(index+1);
      });
    }
    const maxPoints = automatic ? 2 : 4;
    el("next").textContent = areaMode ? (!photo ? "사진을 먼저 열어 주세요." :
      areaStatus.confirmed ? "자동 측정선 "+(areaStatus.selectedIndex+1)+" / 7 · 후보와 원본 확인" : "도로 영역을 먼저 확인해 주세요.") : photo ? (points.length < maxPoints ?
      (points.length+1)+"/"+maxPoints+" · "+POINT_LABELS[points.length]+" 선택" :
      automatic ? "차도 양 끝 선택됨 · AI 후보와 원본 확인" : "네 점 선택됨 · 통로와 기준 폭 확인") :
      "사진을 먼저 열어 주세요.";
    el("undo").hidden = areaMode; el("reset").hidden = areaMode;
    el("undo").disabled = !points.length;
    el("reset").disabled = !points.length;
    el("continuous").disabled = automatic ? candidateIndex === null : points.length !== 4;
    let measured;
    if(!automatic) measured = measurePhotoLine(points,referenceWidth(),el("continuous").checked);
    else if(areaMode && !areaStatus.confirmed) measured = {status:"roi_required",reason:areaStatus.reason,ratio:null,width_m:null};
    else if(!maskResult) measured = {status:"mask_required",reason:"‘AI로 분석하기’ 또는 ‘저장한 결과 불러오기’를 사용해 주세요.",ratio:null,width_m:null};
    else measured = estimateMaskCandidate(maskLine,candidateIndex,referenceWidth(),el("continuous").checked);
    if(usingGis && measured.status === "scale_required") measured = {...measured,
      reason:"선택한 도로에 유효한 GIS 폭이 없어 픽셀 비율만 표시합니다. 실측값이 있다면 기준 폭 출처를 실측으로 바꿔 주세요."};
    const statusNames = {incomplete:"측정선 선택 중",invalid:"측정 입력 확인 필요",no_road:"도로 영역 후보 없음",
      roi_required:"도로 영역 확인 필요",mask_required:"분할 결과 필요",selection_required:"통로 후보 선택 필요",
      confirm_continuity:"원본에서 통로 확인 필요",scale_required:usingGis ? "GIS 폭 정보 없음" : "기준 폭 미입력",
      estimated:usingGis ? "GIS 기반 추정 · 보정 전" : "실측 기준 추정 · 보정 전"};
    el("status").textContent = !photo ? (photoError ? "사진 열기 실패":"사진 미선택") : statusNames[measured.status] || "입력 확인 필요";
    const totalPx = measured.total_px ?? maskLine?.total_px ?? null;
    el("pixel-lengths").textContent = photo && totalPx !== null
      ? totalPx.toFixed(1)+" / "+(measured.free_px == null ? "—" : measured.free_px.toFixed(1))+" px" : "—";
    el("ratio").textContent = photo && measured.ratio != null ? (measured.ratio*100).toFixed(1)+" %" : "—";
    el("estimate").textContent = photo && measured.width_m != null ? measured.width_m.toFixed(2)+" m" : "—";
    el("estimate-label").textContent = usingGis ? "GIS 기반 보정 전 추정 폭" : "실측 기준 보정 전 추정 폭";
    el("calculation").textContent = photo && measured.status === "estimated"
      ? referenceWidth().toFixed(2)+" m × "+(measured.ratio*100).toFixed(1)+"% ≈ "+measured.width_m.toFixed(2)+" m"
      : "";
    el("reason").textContent = !photo ? photoError || "사진을 열고 통로를 선택하면 기준 폭의 출처와 함께 결과를 표시합니다." :
      measured.status === "estimated" && usingGis ? "GIS 구간 폭을 적용한 보정 전 추정입니다. 사진 단면과 GIS 폭의 차이·분할 오류·주차 및 소방차 보정·통행 판정은 별도입니다." : measured.reason;
    el("coordinates").textContent = points.length ? points.map((p,i) =>
      (i+1)+". "+POINT_LABELS[i]+": ("+p.x.toFixed(1)+", "+p.y.toFixed(1)+") px").join("\n") : "측정점 없음";
  };
  const resetMeasurement = () => {
    automaticAnalysis = null; automaticLineIndex = null;
    area.setContext(photo,maskResult);
    points = []; candidateIndex = null; el("width").value = ""; el("continuous").checked = false;
    render();
  };
  const removePhoto = ({clearInput = true} = {}) => {
    segmentation.clear(); activePhotoFile = null;
    photo = null; photoError = ""; if(clearInput) el("file").value = ""; el("info").textContent = "사진 미선택";
    el("image").removeAttribute("href"); svg.hidden = true;
    svg.setAttribute("hidden",""); el("empty").hidden = false;
    loader.clear(); resetVehicle(); resetMeasurement();
  };
  const loader = createLocalPhotoLoader({
    createURL:file => URL.createObjectURL(file),
    revokeURL:url => URL.revokeObjectURL(url),
    decode:url => new Promise((resolve,reject) => {
      const image = new Image();
      image.onload = () => resolve({width:image.naturalWidth,height:image.naturalHeight});
      image.onerror = () => reject(new Error("사진을 읽을 수 없습니다. 다른 JPG, PNG 또는 WebP 파일을 선택해 주세요."));
      image.src = url;
    }),
    publish:value => {
      photo = value; photoError = "";
      segmentation.setPhoto(photo,activePhotoFile);
      svg.setAttribute("viewBox","0 0 "+photo.width+" "+photo.height);
      el("image").setAttribute("href",photo.url);
      el("image").setAttribute("width",photo.width);
      el("image").setAttribute("height",photo.height);
      svg.hidden = false; svg.removeAttribute("hidden"); el("empty").hidden = true;
      el("info").textContent = photo.name+" · "+photo.width+" × "+photo.height+" px";
      render();
    },
    reject:error => {photoError=error.message;el("info").textContent="사진 열기 실패";render();},
  });
  el("file").addEventListener("change",() => {
    const file = el("file").files?.[0];
    if(!file) return;
    removePhoto({clearInput:false}); activePhotoFile = file; el("info").textContent = "사진을 이 탭에서 여는 중…"; loader.load(file);
  });
  let pointerStart = null;
  svg.addEventListener("pointerdown",event => {pointerStart={x:event.clientX,y:event.clientY};});
  svg.addEventListener("pointercancel",() => {pointerStart=null;});
  svg.addEventListener("pointerup",event => {
    const areaMode = el("measure-mode").value === "roi";
    const maxPoints = el("measure-mode").value === "mask" ? 2 : 4;
    if(!photo || (!areaMode && points.length >= maxPoints) || !pointerStart) return;
    const moved = Math.hypot(event.clientX-pointerStart.x,event.clientY-pointerStart.y);
    pointerStart = null;
    if(moved > 8) return;
    const matrix = svg.getScreenCTM();
    if(!matrix) return;
    const point = svg.createSVGPoint();
    point.x = event.clientX; point.y = event.clientY;
    const original = point.matrixTransform(matrix.inverse());
    if(original.x < 0 || original.y < 0 || original.x > photo.width || original.y > photo.height) return;
    if(areaMode){area.handlePoint({x:original.x,y:original.y});return;}
    points.push({x:original.x,y:original.y}); candidateIndex = null;
    el("continuous").checked=false; render();
  });
  el("undo").addEventListener("click",() => {
    const previous = undoMeasurementPoint(points,el("width").value);
    points = previous.points; candidateIndex = null; el("width").value = previous.referenceWidth ?? "";
    el("continuous").checked=false; render();
  });
  el("reset").addEventListener("click",resetMeasurement);
  el("measure-mode").addEventListener("change",resetMeasurement);
  el("candidate").addEventListener("change",() => {
    candidateIndex = el("candidate").value === "" ? null : Number(el("candidate").value);
    el("continuous").checked = false; render();
  });
  el("vehicle-type").addEventListener("change",() => {el("vehicle-confirm").checked=false; render();});
  el("wall-gap").addEventListener("input",render);
  el("lateral-allowance").addEventListener("input",render);
  el("vehicle-confirm").addEventListener("change",render);
  el("width-source").addEventListener("change",render);
  el("width").addEventListener("input",render);
  el("continuous").addEventListener("change",render);
  el("expand").addEventListener("click",() => {
    const expanded = panel.classList.toggle("roi-photo-expanded");
    el("expand").setAttribute("aria-pressed",String(expanded));
    el("expand").textContent = expanded ? "지도 함께 보기" : "분석 크게 보기";
  });
  el("clear").addEventListener("click",removePhoto);
  el("locate").addEventListener("click",locate);
  road.addEventListener("change",() => {removePhoto();locate();});
  window.addEventListener("pagehide",removePhoto);
  /* X 닫기 — 페이지를 다시 읽지 않고 기본 지도로 돌아간다. 사진·blob 을 먼저
     정리하고 지도 위 후보 도로 강조를 비운 뒤 창과 body 모드를 거둔다.
     주소의 roi-photo·road 는 지워 새로고침해도 창이 다시 열리지 않게 한다.
     「기본 지도 ↗」 링크는 전체 재진입용으로 그대로 둔다. */
  const close = () => {
    removePhoto();
    window.removeEventListener("pagehide",removePhoto);
    S.map.getSource(SOURCE)?.setData(EMPTY());
    panel.remove();
    document.body.classList.remove("roi-photo-mode");
    const url = new URL(window.location.href);
    url.searchParams.delete("roi-photo"); url.searchParams.delete("road");
    window.history.replaceState(window.history.state,"",url);
  };
  el("close").addEventListener("click",close);
  locate(); render();
}
