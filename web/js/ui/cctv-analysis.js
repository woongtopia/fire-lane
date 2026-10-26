/* Selected CCTV photo → actual local segmentation → the existing GIS assessment.
   This panel never writes OD, moves the map, or persists photos/results. */
import {createLocalPhotoLoader} from "./roi-photo.js";
import {makeSegmentationRgba} from "../segmentation-preview.js";
import {validateRoadRoi} from "../road-roi.js";
import {collectRoutePhotos} from "./route-photos.js";

const NS = "http://www.w3.org/2000/svg";
const positive = value => typeof value === "number" && Number.isFinite(value) && value > 0;
const FIELDS = ["far-left","far-right","far-y","near-left","near-right","near-y"];
const CORNERS = ["먼 왼쪽", "먼 오른쪽 (먼 선 높이 고정)", "가까운 오른쪽", "가까운 왼쪽 (가까운 선 높이 고정)"];

// A photo's pending/result update may remove its own road from the route. Keep
// the chosen CCTV while that assessment refreshes; ordinary OD changes still
// perform the existing scoped-photo cleanup.
export function createCctvAnalysisRouting(photos,photoStore){
  let assessmentRefresh=0;
  return {
    photos:{...photos,closeScopedPhotos(){
      if(!assessmentRefresh || !photoStore.getSelection()?.roadId) photos.closeScopedPhotos();
    }},
    refresh(routing){
      assessmentRefresh++;
      try{return routing?.refresh({frame:false});}finally{assessmentRefresh--;}
    },
  };
}

export function roiFromPercent(values, source){
  if(!source || !positive(source.width) || !positive(source.height) || !Array.isArray(values) || values.length !== 6 ||
    values.some(value => value === "" || !Number.isFinite(Number(value)) || Number(value) < 0 || Number(value) > 100))
    return {status:"invalid",reason:"여섯 좌표를 원본 사진의 0~100% 범위로 입력해 주세요.",points:[]};
  const [fl,fr,fy,nl,nr,ny] = values.map(Number);
  return validateRoadRoi([{x:fl/100*source.width,y:fy/100*source.height},
    {x:fr/100*source.width,y:fy/100*source.height},
    {x:nr/100*source.width,y:ny/100*source.height},
    {x:nl/100*source.width,y:ny/100*source.height}],source);
}

export function roiToPercent(points,source){
  if(validateRoadRoi(points,source).status !== "ready") return null;
  const [tl,tr,br,bl] = points;
  return [tl.x/source.width*100,tr.x/source.width*100,tl.y/source.height*100,
    bl.x/source.width*100,br.x/source.width*100,bl.y/source.height*100];
}

export function analysisRoads(features){
  return features.filter(feature => feature?.geometry?.type === "LineString" &&
    typeof feature.properties?.seg_uid === "string" && feature.properties.kind !== "apartment_candidate")
    .map(feature => ({id:feature.properties.seg_uid,
      name:feature.properties.road_name || "이름 없는 도로",
      referenceWidth:positive(feature.properties.width_min_m) ? feature.properties.width_min_m : null}))
    .sort((a,b) => a.name.localeCompare(b.name,"ko") || a.id.localeCompare(b.id));
}

export function cctvRoadCandidates({cameraId,catalog,features=[],cctvFeatures=[],radiusM}={}){
  const roads=analysisRoads(features),known=new Map(roads.map(road=>[road.id,road]));
  if(!cameraId) return {kind:"empty",roads:[],suggestedId:null,reason:"CCTV를 선택해 주세요."};
  if(catalog?.status==="loading") return {kind:"loading",roads:[],suggestedId:null,reason:"등록 사진의 도로 연결을 확인하고 있습니다."};
  const group=catalog?.groups?.find(group=>group.siteId===cameraId);
  const ids=new Set((group?.photos || []).map(photo=>catalog.roadLinks?.get(photo.url)).filter(id=>known.has(id)));
  if(ids.size){
    const candidates=roads.filter(road=>ids.has(road.id));
    return {kind:"registered",roads:candidates,suggestedId:candidates.length===1?candidates[0].id:null,
      reason:candidates.length===1?"이 CCTV의 기존 등록 사진이 연결된 도로를 자동 선택했습니다.":
        `이 CCTV의 등록 사진이 ${candidates.length}개 도로를 향합니다. 지도 강조와 촬영 방향을 보고 선택해 주세요.`};
  }
  const camera=cctvFeatures.find(feature=>feature.properties?.cctv_site_id===cameraId);
  const site=collectRoutePhotos({ok:true,features:features.filter(feature=>known.has(feature.properties?.seg_uid))},
    catalog,{cctvFeatures:camera?[camera]:[],radiusM}).sites.find(site=>site.siteId===cameraId);
  const nearbyIds=new Set((site?.roads || []).map(road=>road.id));
  const candidates=roads.filter(road=>nearbyIds.has(road.id));
  return {kind:"nearby",roads:candidates,suggestedId:site?.primaryRoad?.id || null,
    reason:candidates.length?`설치 위치 ${radiusM}m 이내 실제 도로 중 가장 가까운 후보를 추천합니다. 촬영 도로는 미확인입니다. 사진과 지도에서 확인하거나 다른 도로를 눌러 주세요.`:
      "설치 위치 주변의 도로 후보가 없습니다. 지도에서 사진에 보이는 도로를 직접 눌러 주세요."};
}

export function registeredPhotoRegion(config,source,roadId){
  if(config?.schema!=="firelane.cctv-analysis-regions.v1" || config.kind!=="unverified_local_experiment" ||
    !Array.isArray(config.regions) || !source) return null;
  const matches=config.regions.filter(region=>region?.source_sha256===source.sha256 &&
    region.source_width===source.width && region.source_height===source.height);
  if(matches.length!==1 || matches[0].road_id!==roadId) return null;
  const region=matches[0],normalized=region.points;
  if(region.normalized!==true) return null;
  if(!Array.isArray(normalized) || normalized.length!==4 || normalized.some(point=>
    !point || !Number.isFinite(point.x) || !Number.isFinite(point.y) || point.x<0 || point.x>1 || point.y<0 || point.y>1)) return null;
  const checked=validateRoadRoi(normalized.map(point=>({x:point.x*source.width,y:point.y*source.height})),source);
  if(checked.status!=="ready") return null;
  if(Math.abs(checked.points[0].y-checked.points[1].y)>1e-8 ||
    Math.abs(checked.points[2].y-checked.points[3].y)>1e-8) return null;
  return {points:checked.points,basis:region.evidence || "등록된 실험 측정영역"};
}

async function loadRegisteredRegions(){
  const response=await fetch("./cctv-analysis-regions.json",{credentials:"same-origin",mode:"same-origin",cache:"no-store"});
  if(!response.ok) return null;
  const text=await response.text();
  return text.length<=128*1024?JSON.parse(text):null;
}

export function createCctvAnalysis({container,photos,photoStore,getFeatures,getCctvs,loadRegions=loadRegisteredRegions,
  getCandidateRadius=()=>0,onRoadSelection=()=>{},onPickRoad=()=>{}}={}){
  if(!container) return {destroy(){}};
  // A fixed child of the sidebar's backdrop-filter would remain clipped by it.
  const home=document.createComment("CCTV analysis panel position");container.before(home);
  container.innerHTML = `
    <h2>CCTV 첨부 사진 · 실제 AI</h2>
    <p id="ca-camera" class="ca-camera">지도나 경로 목록에서 CCTV를 선택해 주세요.</p>
    <button id="ca-registered" type="button" disabled>기존 등록 사진 보기</button>
    <p class="ca-note">출발·도착 유지 · 이 탭 메모리에서만 반영<br>사진·결과 DB 저장 안 됨 · 현장 정확도 검증 전</p>
    <label for="ca-road">1. 사진에 보이는 도로</label>
    <p id="ca-road-name" class="ca-road-name">CCTV 선택 전</p>
    <p id="ca-road-basis" class="ca-note">CCTV를 선택하면 연결 도로를 지도에 표시합니다.</p>
    <select id="ca-road" disabled><option value="">도로 선택</option></select>
    <button id="ca-road-pick" type="button" aria-pressed="false" disabled>지도에서 도로 직접 선택</button>
    <p id="ca-reference" class="ca-note">촬영 방향·대상 도로·전체 차도 경계를 확인해 주세요.</p>
    <label for="ca-file">2. 같은 CCTV 위치의 사진 선택</label>
    <input id="ca-file" type="file" accept="image/jpeg,image/png,image/webp" disabled>
    <p id="ca-file-info" class="ca-note">사진 미선택</p>
    <div class="ca-actions"><button id="ca-analyze" type="button" disabled>AI 분석 → 지도 반영</button>
      <button id="ca-expand" type="button" aria-pressed="false">사진 크게</button></div>
    <p id="ca-status" role="status" aria-live="polite">사진과 도로를 선택하면 실제 로컬 AI를 실행합니다.</p>
    <div id="ca-stage" class="ca-stage" hidden>
      <img id="ca-image" alt="선택한 CCTV 위치의 첨부 원본 사진">
      <canvas id="ca-mask" hidden aria-label="실제 SegFormer 분할 결과"></canvas>
      <svg id="ca-marks" xmlns="${NS}" preserveAspectRatio="none" aria-label="도로 영역과 최소 폭 측정 위치"></svg>
    </div>
    <label class="ca-check"><input id="ca-show-mask" type="checkbox" checked> 실제 분할 마스크 겹쳐 보기</label>
    <p class="ca-note">분할 색은 AI가 구분한 물체이며 통행 판정색이 아닙니다.</p>
    <div id="ca-result" class="ca-result" role="status">새 사진 분석 결과 없음</div>
    <p id="ca-region-source" class="ca-note">측정영역 미확인</p>
    <details id="ca-roi"><summary>도로 영역 확인·수정 (AI 재실행 없음)</summary>
      <p class="ca-note">차량 뒤에 가려진 차도 경계까지 포함한 전체 도로를 지정합니다. 사진 위 먼 왼쪽 → 먼 오른쪽 → 가까운 오른쪽 → 가까운 왼쪽 순서입니다. 위·아래 단면은 각각 수평입니다.</p>
      <button id="ca-roi-pick" type="button" disabled>사진에서 네 점 선택</button>
      <div class="ca-roi-grid">
        <span></span><span>왼쪽 X %</span><span>오른쪽 X %</span><span>높이 Y %</span>
        <span>먼 선</span><input id="ca-roi-far-left" aria-label="먼 선 왼쪽 X 퍼센트" type="number" min="0" max="100" step="any"><input id="ca-roi-far-right" aria-label="먼 선 오른쪽 X 퍼센트" type="number" min="0" max="100" step="any"><input id="ca-roi-far-y" aria-label="먼 선 높이 Y 퍼센트" type="number" min="0" max="100" step="any">
        <span>가까운 선</span><input id="ca-roi-near-left" aria-label="가까운 선 왼쪽 X 퍼센트" type="number" min="0" max="100" step="any"><input id="ca-roi-near-right" aria-label="가까운 선 오른쪽 X 퍼센트" type="number" min="0" max="100" step="any"><input id="ca-roi-near-y" aria-label="가까운 선 높이 Y 퍼센트" type="number" min="0" max="100" step="any">
      </div>
      <p class="ca-note">X는 왼쪽부터, Y는 위쪽부터의 비율입니다. 숫자를 바꾼 뒤 적용해 주세요.</p>
      <button id="ca-roi-apply" type="button" disabled>이 도로 영역으로 다시 계산·반영</button>
      <label class="ca-check"><input id="ca-reuse" type="checkbox" disabled> 다음 사진도 같은 CCTV·같은 촬영 구도임을 확인하고 이 영역 재사용</label>
    </details>
    <button id="ca-clear" type="button" disabled>첨부 분석 해제 · 기존 자료로 복귀</button>`;
  const byId = id => container.querySelector(`#ca-${id}`);
  const nodes = Object.fromEntries(["camera","registered","road","road-name","road-basis","road-pick","reference","file","file-info","analyze","expand","status",
    "stage","image","mask","marks","show-mask","result","region-source","roi","roi-pick","roi-apply","reuse","clear"]
    .map(id=>[id,byId(id)]));
  const fields = FIELDS.map(name=>byId(`roi-${name}`));
  let cameraId = null, roadId = null, file = null, image = null, decoded = null, latest = null;
  let busy = false, destroyed = false, version = 0, picking = false, picked = [], retained = null;
  let roiMode="none";
  let roadCandidates={kind:"empty",roads:[],suggestedId:null,reason:""},roadReason="",roadPicking=false;
  const registeredRegions=Promise.resolve().then(loadRegions).catch(()=>null);
  const listeners = [];
  const on = (node,type,callback) => {node.addEventListener(type,callback);listeners.push(()=>node.removeEventListener(type,callback));};
  const status = text => {nodes.status.textContent=text;};
  const selection = () => ({cameraId,roadId,referenceWidth:roads.find(road=>road.id===roadId)?.referenceWidth ?? null});
  const roads = analysisRoads(getFeatures?.() || []);
  const controls = () => {
    nodes.road.disabled = !cameraId;
    nodes["road-pick"].disabled = !cameraId;
    nodes.file.disabled = !cameraId || !roadId;
    nodes.analyze.disabled = busy || !file || !image || !roadId || !cameraId;
    nodes.analyze.textContent = busy ? "실제 AI 분석 중…" : "AI 분석 → 지도 반영";
    nodes["roi-pick"].disabled = busy || !image;
    nodes["roi-apply"].disabled = busy || !decoded;
    nodes.reuse.disabled = busy || roiFromPercent(fields.map(input=>input.value),image).status !== "ready";
    fields.forEach(input=>{input.disabled=busy || !image;});
    nodes.clear.disabled = !roadId || busy;
  };
  const loader = createLocalPhotoLoader({
    createURL:file=>URL.createObjectURL(file),revokeURL:url=>URL.revokeObjectURL(url),
    decode:async url=>{const img=new Image();img.src=url;await img.decode();return {width:img.naturalWidth,height:img.naturalHeight};},
    publish(value){
      if(destroyed) return;
      image=value;nodes.image.src=value.url;nodes.stage.hidden=false;
      nodes.marks.setAttribute("viewBox",`0 0 ${value.width} ${value.height}`);
      nodes["file-info"].textContent=`${value.name} · ${value.width} × ${value.height}`;
      if(retained) fields.forEach((input,index)=>{input.value=retained[index];});
      status(retained ? "동일 구도로 확인한 이전 도로 영역을 이 사진에 적용합니다. AI 분석을 눌러 주세요." : "사진과 도로 연결을 확인한 뒤 AI 분석을 눌러 주세요.");
      controls();draw();
    },
    reject(error){file=null;image=null;status(error.message);controls();},
  });

  function resetPhoto({keepRoi=false,invalidate=false}={}){
    version++;if(invalidate) photoStore.cancel();busy=false;loader.clear();
    retained=keepRoi ? fields.map(input=>input.value) : null;
    roiMode=retained?"reused":"none";
    file=null;image=null;decoded=null;latest=null;picking=false;picked=[];
    nodes.stage.hidden=true;nodes.mask.hidden=true;nodes.image.removeAttribute("src");nodes.marks.replaceChildren();
    nodes.result.textContent="새 사진 분석 결과 없음";nodes["file-info"].textContent="사진 미선택";
    delete nodes.result.dataset.status;
    nodes["region-source"].textContent=retained?"사용자가 같은 촬영 구도로 확인한 영역 재사용":"측정영역 미확인";
    if(!keepRoi){fields.forEach(input=>{input.value="";});nodes.reuse.checked=false;}
    controls();
  }

  // 전역 Option 생성자는 부팅 검사(tools/web_boot_check.mjs)에 없다. document로 만든다.
  const makeOption=(text,value)=>Object.assign(document.createElement("option"),{text,value});
  function updateRoads(){
    const catalog=photos.getCatalog?.(),group=catalog?.groups?.find(group=>group.siteId===cameraId);
    roadCandidates=cctvRoadCandidates({cameraId,catalog,features:getFeatures?.() || [],
      cctvFeatures:getCctvs?.() || [],radiusM:getCandidateRadius()});
    const choices=[...roadCandidates.roads];
    if(roadId && !choices.some(road=>road.id===roadId)){
      const selected=roads.find(road=>road.id===roadId);if(selected) choices.push(selected);
    }
    const placeholder=makeOption(roadCandidates.kind==="loading"?"연결 도로 확인 중…":"지도에서 강조된 도로 중 선택", "");
    placeholder.disabled=true;nodes.road.replaceChildren(placeholder);
    for(const [index,road] of choices.entries()){
      const label=`${road.name}${choices.filter(candidate=>candidate.name===road.name).length>1?` · 후보 ${index+1}`:""}${road.referenceWidth?` · GIS 폭 ${road.referenceWidth.toFixed(2)}m`:" · 폭 미확인"}`;
      nodes.road.add(makeOption(label,road.id));
    }
    nodes.road.value=roadId || "";
    nodes.road.hidden=choices.length<=1;
    nodes["road-basis"].textContent=roadReason || roadCandidates.reason;
    const feature=getCctvs?.().find(feature=>feature.properties?.cctv_site_id===cameraId);
    nodes.camera.textContent=cameraId ? `선택 CCTV · ${group?.label || feature?.properties?.소재지도로명주소 || cameraId}` : "지도나 경로 목록에서 CCTV를 선택해 주세요.";
    nodes.registered.disabled=!group?.photos?.length;
    controls();
    if(!roadId && roadCandidates.suggestedId) selectRoad(roadCandidates.suggestedId,{reason:roadCandidates.reason});
    else publishRoadSelection();
  }

  function publishRoadSelection(){
    const road=roads.find(road=>road.id===roadId);
    nodes["road-name"].textContent=road?road.name:cameraId?"지도에서 강조된 도로를 선택해 주세요.":"CCTV 선택 전";
    nodes["road-basis"].textContent=roadReason || roadCandidates.reason;
    const width=road?.referenceWidth;
    nodes.reference.textContent=width?`환산 기준: GIS 폭 ${width.toFixed(3)} m · 사진의 전체 차도 폭과 같은 위치인지 확인 필요`:
      roadId?"이 도로의 GIS 기준 폭이 없습니다. 미터 폭과 통행 색을 임의로 만들지 않습니다.":"촬영 방향·전체 차도 경계를 확인해 주세요.";
    onRoadSelection({...selection(),reason:roadReason || roadCandidates.reason,
      candidateRoadIds:roadCandidates.roads.map(road=>road.id)});
  }

  function setRoadPicking(active){
    roadPicking=Boolean(active && cameraId);
    nodes["road-pick"].setAttribute("aria-pressed",String(roadPicking));
    nodes["road-pick"].textContent=roadPicking?"지도에서 도로를 눌러 주세요 · 취소":"지도에서 도로 직접 선택";
    onPickRoad(roadPicking);
  }

  function selectRoad(id,{reason="지도에서 직접 선택"}={}){
    if(!cameraId || !roads.some(road=>road.id===id)) return false;
    setRoadPicking(false);
    if(id!==roadId){resetPhoto();roadId=id;nodes.file.value="";photoStore.setSelection(selection());}
    roadReason=reason;
    if(![...nodes.road.options].some(option=>option.value===id)){
      const road=roads.find(road=>road.id===id);nodes.road.add(makeOption(road.name,id));
    }
    nodes.road.value=id;publishRoadSelection();controls();
    status("지도에 표시된 도로와 촬영 방향을 확인한 뒤 사진을 열어 주세요.");
    return true;
  }

  function selectCamera(id){
    if(id===cameraId) return;
    resetPhoto();cameraId=id || null;roadId=null;roadReason="";nodes.file.value="";setRoadPicking(false);
    photoStore.setSelection(selection());updateRoads();
    status(cameraId ? roadId?"연결 도로를 지도에 표시했습니다. 촬영 방향을 확인하고 사진을 열어 주세요.":roadCandidates.reason : "지도나 경로 목록에서 CCTV를 선택해 주세요.");
    if(cameraId) container.scrollIntoView?.({block:"nearest",behavior:"smooth"});
  }

  function svg(tag,attributes){
    const node=document.createElementNS(NS,tag);
    for(const [key,value] of Object.entries(attributes)) node.setAttribute(key,value);
    nodes.marks.append(node);return node;
  }
  function draw(){
    nodes.marks.replaceChildren();
    if(!image) return;
    const roi=roiFromPercent(fields.map(input=>input.value),image),points=picking?picked:roi.points;
    if(points.length){
      svg(points.length===4?"polygon":"polyline",{points:points.map(p=>`${p.x},${p.y}`).join(" "),
        fill:points.length===4?"rgba(255,220,65,.08)":"none",stroke:"#ffe247","stroke-width":3,"vector-effect":"non-scaling-stroke"});
      points.forEach((point,index)=>{
        svg("circle",{cx:point.x,cy:point.y,r:image.width*.009,fill:"#ffe247",stroke:"#141922","stroke-width":1,"vector-effect":"non-scaling-stroke"});
        const text=svg("text",{x:point.x+image.width*.012,y:point.y-image.height*.012,fill:"#fff","font-size":image.width*.03,
          stroke:"#111","stroke-width":image.width*.0015,"paint-order":"stroke"});text.textContent=index+1;
      });
    }
    if(!picking && latest?.analysis?.bottleneck){
      const bottleneck=latest.analysis.bottleneck;
      for(const [key,color] of [["reference_line","#fff"],["free_line","#4bffff"]]){
        const line=bottleneck[key];if(line?.length===2) svg("line",{x1:line[0].x,y1:line[0].y,x2:line[1].x,y2:line[1].y,
          stroke:color,"stroke-width":key==="free_line"?5:2,"vector-effect":"non-scaling-stroke"});
      }
    }
    nodes.stage.classList.toggle("picking",picking);
  }

  function showResult(result){
    latest=result;decoded=result.decoded || decoded;
    if(decoded){
      const mask=nodes.mask;mask.width=decoded.width;mask.height=decoded.height;
      const context=mask.getContext("2d");
      const pixels=context.createImageData(decoded.width,decoded.height);pixels.data.set(makeSegmentationRgba(decoded));
      context.putImageData(pixels,0,0);mask.hidden=!nodes["show-mask"].checked;
    }
    const analysis=result.analysis,points=analysis?.scan?.roi_points;
    if(points && image){const percent=roiToPercent(points,image);if(percent) fields.forEach((input,index)=>{input.value=Number(percent[index].toFixed(5));});}
    const width=analysis?.width_m;
    nodes.result.textContent=positive(width)
      ? `실제 AI · 차감 전 추정 폭 ${width.toFixed(3)} m\n${analysis.reason || ""}\n지도 색·경로는 현재 선택 차량과 기존 단회 차감 정책으로 계산합니다.`
      : `폭 미산출 · ${result.reason || analysis?.reason || "도로 영역과 환산 기준을 확인해 주세요."}\n선택 도로는 미확인으로 반영됩니다.`;
    const estimated=analysis?.status==="estimated" && positive(width);
    nodes.result.dataset.status=estimated?"estimated":"unavailable";
    status(estimated ? "실제 AI 결과를 기존 GIS 도로와 현재 경로에 반영했습니다. 출발·도착은 유지됩니다." : "분할·폭 산출 결과는 미확인입니다. 도로 영역과 사유를 확인해 주세요.");
    draw();controls();
  }

  async function analyze(){
    if(nodes.analyze.disabled) return;
    const useExplicitRoi=roiMode==="manual" || nodes.reuse.checked;
    const reused=useExplicitRoi?roiFromPercent(fields.map(input=>input.value),image):null;
    if(reused && reused.status!=="ready"){status(reused.reason);return;}
    const stamp=++version;busy=true;decoded=null;latest=null;nodes.mask.hidden=true;controls();
    status("로컬 SegFormer·DaCUP으로 도로와 장애물을 분석하고 있습니다…");
    try {
      let result=await photoStore.analyze(file,{sourceSize:{width:image.width,height:image.height},
        roiPoints:reused?.status==="ready"?reused.points:null});
      if(destroyed || stamp!==version || result.stale) return;
      const registered=!useExplicitRoi && result.decoded?registeredPhotoRegion(await registeredRegions,result.decoded.source,roadId):null;
      if(destroyed || stamp!==version) return;
      if(registered){
        result=await photoStore.recalculate({roiPoints:registered.points,sourceSize:{width:image.width,height:image.height}});
        if(destroyed || stamp!==version || result.stale) return;
        roiMode="registered";
        nodes["region-source"].textContent="등록된 실험 측정영역 적용 · 원본 SHA·크기·도로 일치 · 수정 가능 · 정확도 검증 전";
      }else{
        roiMode=useExplicitRoi?"manual":"auto";
        nodes["region-source"].textContent=useExplicitRoi?"사용자가 지정·확인한 도로 영역 · 현장 정확도 검증 전":"AI 자동 도로 영역 초안 · 가려진 전체 경계를 확인·수정해 주세요.";
      }
      showResult(result);
    } catch(error){if(!destroyed && stamp===version) status(`AI 분석 실패 · ${error.message}`);}
    finally {if(!destroyed && stamp===version){busy=false;controls();}}
  }

  on(nodes.road,"change",()=>{
    if(nodes.road.value) selectRoad(nodes.road.value,{reason:roadCandidates.kind==="registered"?
      "이 CCTV의 등록 사진 연결 후보 중 촬영 방향을 확인하고 선택했습니다.":"CCTV 설치 위치 주변 후보 중 사용자가 선택했습니다. 실제 촬영 도로 확인이 필요합니다."});
  });
  on(nodes["road-pick"],"click",()=>setRoadPicking(!roadPicking));
  on(nodes.file,"change",()=>{
    const next=nodes.file.files?.[0],keep=nodes.reuse.checked && !nodes.reuse.disabled;
    resetPhoto({keepRoi:keep,invalidate:Boolean(next || file)});file=next || null;
    if(file) void loader.load(file);else status("사진을 선택해 주세요.");
  });
  on(nodes.analyze,"click",()=>void analyze());
  on(nodes.registered,"click",()=>{if(cameraId) photos.openSite(cameraId);});
  on(nodes.expand,"click",()=>{
    const expanded=container.classList.toggle("ca-expanded");nodes.expand.setAttribute("aria-pressed",String(expanded));
    nodes.expand.textContent=expanded?"지도 옆으로 접기":"사진 크게";
    if(expanded) document.body.append(container);else home.after(container);
  });
  on(nodes["show-mask"],"change",()=>{nodes.mask.hidden=!decoded || !nodes["show-mask"].checked;});
  on(nodes["roi-pick"],"click",()=>{
    picking=true;picked=[];nodes.roi.open=true;status(`사진에서 ${CORNERS[0]} 경계를 선택해 주세요.`);draw();
  });
  on(nodes.stage,"click",event=>{
    if(!picking || !image) return;
    const rect=nodes.stage.getBoundingClientRect();if(!rect.width || !rect.height) return;
    const point={x:Math.max(0,Math.min(image.width,(event.clientX-rect.left)/rect.width*image.width)),
      y:Math.max(0,Math.min(image.height,(event.clientY-rect.top)/rect.height*image.height))};
    if(picked.length===1) point.y=picked[0].y;
    if(picked.length===3) point.y=picked[2].y;
    picked.push(point);
    if(picked.length===4){
      const percent=roiToPercent(picked,image);picking=false;
      if(percent){roiMode="manual";fields.forEach((input,index)=>{input.value=Number(percent[index].toFixed(5));});status("네 경계를 확인한 뒤 '이 도로 영역으로 다시 계산·반영'을 눌러 주세요.");}
      else status(validateRoadRoi(picked,image).reason);
      controls();
    }else status(`사진에서 ${CORNERS[picked.length]} 경계를 선택해 주세요.`);
    draw();
  });
  fields.forEach(input=>on(input,"input",()=>{roiMode="manual";picking=false;draw();controls();}));
  on(nodes["roi-apply"],"click",async()=>{
    const checked=roiFromPercent(fields.map(input=>input.value),image);
    if(checked.status!=="ready"){status(checked.reason);return;}
    roiMode="manual";nodes["region-source"].textContent="사용자가 지정·확인한 도로 영역 · 현장 정확도 검증 전";
    const stamp=++version;busy=true;controls();
    try {
      const result=await photoStore.recalculate({roiPoints:checked.points,sourceSize:{width:image.width,height:image.height}});
      if(!destroyed && stamp===version && !result.stale) showResult(result);
    }catch(error){if(!destroyed && stamp===version) status(`영역 재계산 실패 · ${error.message}`);}
    finally{if(!destroyed && stamp===version){busy=false;controls();}}
  });
  on(nodes.clear,"click",()=>{
    const id=roadId;resetPhoto();nodes.file.value="";photoStore.clear(id);
    status("이 도로의 첨부 사진 분석을 해제했습니다. 기존 등록 사진·도면 자료를 사용합니다.");
  });
  const unsubscribeSelection=photos.subscribeSelection(selectCamera);
  const unsubscribeCatalog=photos.subscribeCatalog(updateRoads);
  selectCamera(photos.getSelectedSiteId());updateRoads();
  return {selectRoad,isPickingRoad:()=>roadPicking,cancelRoadPick:()=>setRoadPicking(false),destroy(){
    if(destroyed) return;destroyed=true;version++;photoStore.cancel();loader.clear();
    setRoadPicking(false);onRoadSelection({cameraId:null,roadId:null,referenceWidth:null,reason:"",candidateRoadIds:[]});
    unsubscribeSelection?.();unsubscribeCatalog?.();listeners.forEach(remove=>remove());
    home.after(container);home.remove();container.classList.remove("ca-expanded");container.replaceChildren();
  }};
}
