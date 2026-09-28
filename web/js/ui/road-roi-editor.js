/* A local, explicitly confirmed road-area draft; never a passability verdict. */
import {proposeRoadRoi, validateRoadRoi, makeRoiMeasurementLines, DEFAULT_ROI_LINE_COUNT} from "../road-roi.js";

const CORNERS = ["A · 먼쪽 왼끝", "B · 먼쪽 오른끝", "C · 가까운 오른끝", "D · 가까운 왼끝"];
const copyPoint = point => ({x:point.x,y:point.y});
const copyLine = line => ({...line,start:copyPoint(line.start),end:copyPoint(line.end),
  points:line.points.map(copyPoint)});

export function createRoadRoiEditor(container, {onChange = () => {}, onShowPhoto = () => {}} = {}){
  container.classList.add("roi-area-editor");
  container.innerHTML = [
    '<h4>전체 도로 영역 확인 → 측정선 자동 배치</h4>',
    '<p class="roi-photo-caption">사진 안에서 분석할 도로 범위를 네 모서리로 잡습니다. 차량에 가려진 차도도 포함하고, 확인할 수 없는 먼 곳은 제외하세요.</p>',
    '<div class="roi-area-actions">',
      '<button id="roi-area-propose" type="button">AI 경계 초안 만들기</button>',
      '<button id="roi-area-manual" type="button">직접 네 모서리 지정</button>',
      '<button id="roi-area-locate-photo" type="button">사진에서 보기</button>',
    '</div>',
    '<p class="roi-photo-note">SegFormer 도로 마스크로 만든 초안입니다. 차량에 가려진 도로 끝은 직접 확인·수정하세요.</p>',
    '<label for="roi-area-corner">고칠 모서리</label>',
    '<select id="roi-area-corner"><option value="">모서리를 선택한 뒤 원본 사진을 클릭</option>',
      ...CORNERS.map((label,index)=>'<option value="'+index+'">'+label+'</option>'),
    '</select>',
    '<label class="roi-photo-check"><input id="roi-area-confirm" type="checkbox"> A–D가 분석할 차도의 전체 경계인지 원본 사진에서 확인했어요.</label>',
    '<label for="roi-area-line">자동 배치한 측정선</label>',
    '<select id="roi-area-line" disabled><option value="">도로 영역 확인 후 선택</option></select>',
    '<p id="roi-area-status" class="roi-photo-caption" role="status" aria-live="polite"></p>',
    '<p class="roi-photo-caption">AI는 사진에서 도로로 분류된 영역의 연결을 따라 통로 초안을 만듭니다. 실제로 같은 통로인지와 측정선이 지면에 직각인지는 확인이 필요하며, 전체 최소 폭은 계산하지 않습니다.</p>',
  ].join("");
  const el = id => container.querySelector("#roi-area-"+id);
  let photo = null, mask = null, points = [], lines = [], selectedIndex = null;
  let confirmed = false, manual = false, enabled = true, notice = "";
  let automaticDraft = false, draftLineIndex = null;
  const geometry = () => validateRoadRoi(points,photo);
  const sourceValid = () => photo && Number.isFinite(photo.width) && photo.width > 0 &&
    Number.isFinite(photo.height) && photo.height > 0;
  const clearConfirmation = () => {
    confirmed = false; lines = []; selectedIndex = null;
  };
  const clearDraft = () => {
    points = []; manual = false; notice = ""; automaticDraft = false; draftLineIndex = null;
    el("corner").value = ""; clearConfirmation();
  };
  const reason = () => {
    if(!sourceValid()) return "사진을 먼저 열어 주세요.";
    if(notice) return notice;
    if(manual) return "원본 사진에서 "+CORNERS[points.length]+"을 찍어 주세요. 네 점을 순서대로 지정합니다.";
    if(points.length === 0) return mask ?
      "AI 경계 초안을 만들거나 네 모서리를 직접 지정하세요." :
      "‘AI로 분석하기’ 또는 ‘저장한 결과 불러오기’를 사용해 주세요. 모서리를 직접 지정할 수도 있습니다.";
    const validation = geometry();
    if(validation.status !== "ready") return validation.reason;
    if(el("corner").value !== "") return CORNERS[Number(el("corner").value)]+"의 새 위치를 원본 사진에서 찍어 주세요.";
    if(!confirmed) return "노란 영역은 확인 전 초안입니다. A–D를 수정하고 전체 차도 경계를 확인해 주세요.";
    return "측정선 "+(selectedIndex+1)+" / "+lines.length+" 선택 · 차도 양 끝을 자동 배치했어요. 아래에서 이 선의 통로 후보를 확인하세요.";
  };
  const render = () => {
    const hasPhoto = sourceValid(), valid = points.length === 4 && geometry().status === "ready";
    el("propose").disabled = !hasPhoto || !mask;
    el("manual").disabled = !hasPhoto;
    el("locate-photo").disabled = !hasPhoto;
    el("corner").disabled = !hasPhoto || points.length !== 4;
    el("confirm").disabled = !hasPhoto || !valid || manual || el("corner").value !== "";
    el("confirm").checked = confirmed;
    el("line").replaceChildren();
    if(!confirmed){
      const option = document.createElement("option");
      option.value = ""; option.textContent = "도로 영역 확인 후 선택";
      el("line").append(option);
    } else {
      lines.forEach((line,index)=>{
        const option = document.createElement("option");
        option.value = String(index);
        option.textContent = "측정선 "+(index+1)+(index === 0 ? " · 먼쪽" : index === lines.length-1 ? " · 가까운쪽" : "");
        el("line").append(option);
      });
      el("line").value = String(selectedIndex);
    }
    el("line").disabled = !confirmed;
    el("status").textContent = reason();
    container.dataset.confirmed = String(confirmed);
  };
  const changed = () => { render(); onChange(); };

  el("propose").addEventListener("click",()=>{
    if(!sourceValid() || !mask) return;
    clearDraft();
    if(mask.source?.width !== photo.width || mask.source?.height !== photo.height){
      notice = "사진과 분할 결과의 크기가 달라 경계 초안을 만들 수 없습니다.";
    } else {
      const proposal = proposeRoadRoi(mask);
      if(proposal.status === "ready"){
        points = proposal.points.map(copyPoint);
      } else notice = proposal.reason;
    }
    changed();
    if(points.length === 4) onShowPhoto();
  });
  el("manual").addEventListener("click",()=>{
    if(!sourceValid()) return;
    clearDraft(); manual = true; changed(); onShowPhoto();
  });
  el("locate-photo").addEventListener("click",()=>{ if(sourceValid()) onShowPhoto(); });
  el("corner").addEventListener("change",()=>{
    notice = "";
    if(el("corner").value !== "") clearConfirmation();
    changed();
    if(el("corner").value !== "") onShowPhoto();
  });
  el("confirm").addEventListener("change",()=>{
    const requested = el("confirm").checked;
    clearConfirmation(); notice = "";
    if(requested && !manual && el("corner").value === "" && geometry().status === "ready"){
      const result = makeRoiMeasurementLines(points,photo,DEFAULT_ROI_LINE_COUNT);
      if(result.status === "ready" && result.lines.length){
        lines = result.lines.map(copyLine);
        selectedIndex = Number.isInteger(draftLineIndex) && lines[draftLineIndex] ? draftLineIndex : Math.floor(lines.length/2); confirmed = true;
      } else notice = result.reason;
    }
    changed();
  });
  el("line").addEventListener("change",()=>{
    if(!confirmed) return;
    const value = el("line").value, index = Number(value);
    if(value === "" || !Number.isInteger(index) || index < 0 || index >= lines.length) return;
    selectedIndex = index; notice = ""; changed();
  });

  const handlePoint = point => {
    if(!enabled || !sourceValid() || (!manual && el("corner").value === "")) return false;
    if(!point || !Number.isFinite(point.x) || !Number.isFinite(point.y) ||
       point.x < 0 || point.y < 0 || point.x > photo.width || point.y > photo.height){
      notice = "원본 사진 안의 위치를 찍어 주세요.";
      changed(); return true;
    }
    notice = ""; clearConfirmation(); automaticDraft = false; draftLineIndex = null;
    if(manual){
      points.push(copyPoint(point));
      if(points.length === 4) manual = false;
    } else {
      const index = Number(el("corner").value);
      if(Number.isInteger(index) && index >= 0 && index < points.length) points[index] = copyPoint(point);
      el("corner").value = "";
    }
    changed(); return true;
  };
  const draw = (add,radius) => {
    if(!enabled || !sourceValid() || !points.length) return;
    const size = Number.isFinite(radius) && radius > 0 ? radius : 6;
    const valid = points.length === 4 && geometry().status === "ready";
    add(points.length === 4 ? "polygon" : "polyline",{
      points:points.map(point=>point.x+","+point.y).join(" "),
      class:"roi-area-polygon"+(valid ? "" : " is-incomplete"),
      fill:valid ? "rgba(250,204,21,0.12)" : "none", stroke:"#facc15", "stroke-width":size/2,
      "stroke-dasharray":confirmed ? "none" : size*1.5+" "+size,
    });
    if(valid){
      const preview = confirmed ? {status:"ready",lines} : makeRoiMeasurementLines(points,photo,DEFAULT_ROI_LINE_COUNT);
      if(preview.status === "ready") preview.lines.forEach((line,index)=>{
        if(confirmed && index === selectedIndex) return;
        add("line",{x1:line.start.x,y1:line.start.y,x2:line.end.x,y2:line.end.y,
          class:"roi-area-scan-line",stroke:"#facc15","stroke-width":size/3,
          "stroke-dasharray":size+" "+size,opacity:confirmed ? 0.7 : 0.4});
      });
    }
    if(confirmed && lines[selectedIndex]){
      const line = lines[selectedIndex];
      add("text",{x:line.start.x+size*2,y:line.start.y+size*2.4,
        class:"roi-area-selected-line-label",fill:"#ffffff","font-size":size*1.5,
        "font-weight":"700",stroke:"#172033","stroke-width":size/5,"paint-order":"stroke",
      }).textContent = "측정선 "+(selectedIndex+1);
    }
    points.forEach((point,index)=>{
      add("circle",{cx:point.x,cy:point.y,r:size,class:"roi-area-corner",fill:"#facc15",stroke:"#172033","stroke-width":size/4});
      const label = add("text",{
        x:Math.max(size,Math.min(photo.width-size*3,point.x+size*1.5)),
        y:Math.max(size*2,point.y-size*1.5),class:"roi-area-corner-label",fill:"#fef08a",
        "font-size":size*2.2,"font-weight":"700",stroke:"#172033","stroke-width":size/5,"paint-order":"stroke",
      });
      label.textContent = String.fromCharCode(65+index);
    });
  };
  render();
  return {
    setContext(value,decoded){ photo = value; mask = decoded; clearDraft(); render(); },
    setEnabled(value){ enabled = Boolean(value); container.hidden = !enabled; },
    setAutomaticDraft(proposal){
      clearDraft();
      if(proposal?.roi?.status === "ready" && validateRoadRoi(proposal.roi.points,photo).status === "ready"){
        points = proposal.roi.points.map(copyPoint); automaticDraft = true;
        draftLineIndex = proposal.selected_line_index;
      } else notice = proposal?.reason || "도로 경계 초안을 만들 수 없습니다.";
      render();
    },
    selectDraftLine(index){
      if(!automaticDraft || confirmed || !Number.isInteger(index)) return;
      draftLineIndex = index;
    },
    reset(){ clearDraft(); changed(); },
    getSelection(){ return confirmed && lines[selectedIndex] ? lines[selectedIndex].points.map(copyPoint) : []; },
    getStatus(){ return {confirmed,automaticDraft,hasDraft:points.length > 0,reason:reason(),selectedIndex,lines:lines.map(copyLine)}; },
    handlePoint,draw,
  };
}
