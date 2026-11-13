/* CCTV 사진 편집 입력. 저장과 분석 요청은 호출자가 제공한 onSave 계약에 맡긴다. */
const MAX_FILE_BYTES = 20*1024*1024;
const IMAGE_TYPES = new Set(["image/jpeg","image/png","image/webp"]);
const FIELDS = ["file","label","capturedAt","viewBearingDeg","roadId","maskingStatus","privacyReviewRef"];
// 촬영 방향은 8방위로 받는다. 값은 북쪽 0°에서 시계 방향 방위각이다.
const BEARINGS = [["0","북"],["45","북동"],["90","동"],["135","남동"],["180","남"],["225","남서"],["270","서"],["315","북서"]];
let editorNumber = 0;

export const validDate = value => /^\d{4}-\d{2}-\d{2}$/.test(value)
  && Number.isFinite(Date.parse(`${value}T00:00:00Z`))
  && new Date(`${value}T00:00:00Z`).toISOString().slice(0,10) === value;

// supportsViewBearing이 참을 돌려주는 저장소(브라우저 로컬 저장)에서만 촬영 방향을 받는다(DECISIONS §434).
export function createCctvPhotoEditor({host,onSave,getRoads=()=>[],resolvePhotoSource=null,getStorageNotice=null,
  supportsViewBearing=null}={}){
  if(!host?.ownerDocument || typeof onSave !== "function")
    throw new TypeError("사진 편집 영역과 저장 함수가 필요합니다.");
  const document=host.ownerDocument, win=document.defaultView;
  const prefix=`cctv-photo-editor-${++editorNumber}`;
  const panel=document.createElement("section");
  panel.className="cctv-photo-editor";
  panel.setAttribute("aria-label","CCTV 사진 등록·수정");
  panel.hidden=true;
  panel.innerHTML=`
    <h3 class="cctv-photo-editor-title"></h3>
    <p class="cctv-photo-editor-site"></p>
    <p class="cctv-photo-editor-storage" role="status"></p>
    <form class="cctv-photo-editor-form" novalidate>
      <fieldset>
        <legend class="cctv-photo-sr-only">사진 정보</legend>
        <div class="cctv-photo-editor-file">
          <input id="${prefix}-file" name="file" type="file" accept="image/jpeg,image/png,image/webp" aria-label="사진 파일" aria-describedby="${prefix}-file-help ${prefix}-file-error" hidden>
          <button type="button" class="cctv-photo-editor-file-button">사진 파일 선택</button>
          <span class="cctv-photo-editor-filename"></span>
          <p id="${prefix}-file-help">JPEG·PNG·WebP, 최대 20 MiB</p>
          <p id="${prefix}-file-error" data-field-error="file" hidden></p>
        </div>
        <div class="cctv-photo-editor-preview"></div>
        <p class="cctv-photo-editor-preview-note"></p>
        <label for="${prefix}-label">사진 설명 <span aria-hidden="true">*</span></label>
        <textarea id="${prefix}-label" name="label" rows="2" required aria-describedby="${prefix}-label-error"></textarea>
        <p id="${prefix}-label-error" data-field-error="label" hidden></p>
        <label for="${prefix}-capturedAt">촬영일 (미상은 비워 두세요)</label>
        <input id="${prefix}-capturedAt" name="capturedAt" type="date" aria-describedby="${prefix}-capturedAt-error">
        <p id="${prefix}-capturedAt-error" data-field-error="capturedAt" hidden></p>
        <div class="cctv-photo-editor-bearing" hidden>
          <label for="${prefix}-viewBearingDeg">촬영 방향 (사진이 바라보는 쪽) <span aria-hidden="true">*</span></label>
          <select id="${prefix}-viewBearingDeg" name="viewBearingDeg" aria-describedby="${prefix}-viewBearingDeg-error"><option value="">촬영 방향 선택</option>${
            BEARINGS.map(([value,label])=>`<option value="${value}">${label}</option>`).join("")}</select>
          <p id="${prefix}-viewBearingDeg-error" data-field-error="viewBearingDeg" hidden></p>
        </div>
        <label for="${prefix}-roadId">연결 도로 <span aria-hidden="true">*</span></label>
        <select id="${prefix}-roadId" name="roadId" required aria-describedby="${prefix}-roadId-error"></select>
        <p id="${prefix}-roadId-error" data-field-error="roadId" hidden></p>
        <label for="${prefix}-maskingStatus">사진의 식별정보 처리 <span aria-hidden="true">*</span></label>
        <select id="${prefix}-maskingStatus" name="maskingStatus" required aria-describedby="${prefix}-maskingStatus-error"><option value="">처리 상태 선택</option><option value="masked">가림 처리함</option><option value="not_required">가릴 식별정보 없음</option></select>
        <p id="${prefix}-maskingStatus-error" data-field-error="maskingStatus" hidden></p>
        <label for="${prefix}-privacyReviewRef">확인 근거 <span aria-hidden="true">*</span></label>
        <input id="${prefix}-privacyReviewRef" name="privacyReviewRef" placeholder="예: 얼굴·차량번호 가림 확인" required aria-describedby="${prefix}-privacyReviewRef-error">
        <p id="${prefix}-privacyReviewRef-error" data-field-error="privacyReviewRef" hidden></p>
        <p>사진을 저장한 뒤 AI 분석을 시작합니다.</p>
        <button type="submit" class="cctv-photo-editor-save">사진 저장</button>
      </fieldset>
      <button type="button" class="cctv-photo-editor-cancel">취소</button>
      <button type="button" class="cctv-photo-editor-retry" hidden>AI 분석 다시 요청</button>
    </form>
    <p class="cctv-photo-editor-feedback" role="status" aria-live="polite"></p>`;
  host.append(panel);
  const find=selector=>panel.querySelector(selector);
  const form=find("form"), fieldset=find("fieldset");
  const inputs=Object.fromEntries(FIELDS.map(name=>[name,find(`[name="${name}"]`)]));
  const errors=Object.fromEntries(FIELDS.map(name=>[name,find(`[data-field-error="${name}"]`)]));
  const fileButton=find(".cctv-photo-editor-file-button"), saveButton=find(".cctv-photo-editor-save");
  const cancelButton=find(".cctv-photo-editor-cancel"), feedback=find(".cctv-photo-editor-feedback");
  const retryButton=find(".cctv-photo-editor-retry");
  const preview=find(".cctv-photo-editor-preview"), previewNote=find(".cctv-photo-editor-preview-note");
  const bearingField=find(".cctv-photo-editor-bearing");
  let context=null, selectedFile=null, previewUrl=null, currentImage=null;
  let pending=null, destroyed=false, completed=false;
  let previewRequest=null,releaseSharedSource=null,retryAnalysis=null;

  function roadOptions(){
    const source=getRoads(), features=Array.isArray(source) ? source : source?.features;
    const roads=new Map();
    for(const feature of features || []){
      const p=feature?.properties, id=p?.seg_uid;
      if(typeof id === "string" && id.trim() && !roads.has(id))
        roads.set(id,p.road_name || "도로명 미제공");
    }
    return roads;
  }

  function setError(name,message=""){
    errors[name].textContent=message;
    errors[name].hidden=!message;
    inputs[name].setAttribute("aria-invalid",String(Boolean(message)));
    if(name === "file") fileButton.setAttribute("aria-invalid",String(Boolean(message)));
  }

  function clearPreview(){
    previewRequest=null;releaseSharedSource?.();releaseSharedSource=null;
    currentImage?.remove();
    currentImage=null;
    if(previewUrl){win.URL.revokeObjectURL(previewUrl);previewUrl=null;}
    previewNote.textContent="";
  }

  function fileError(file){
    if(!file) return context?.photo ? "" : "사진 파일을 선택해 주세요.";
    if(!IMAGE_TYPES.has(file.type)) return "JPEG·PNG·WebP 사진을 선택해 주세요.";
    if(!Number.isFinite(file.size) || file.size <= 0) return "내용이 있는 사진 파일을 선택해 주세요.";
    if(file.size > MAX_FILE_BYTES) return "사진 파일은 20 MiB 이하여야 합니다.";
    return "";
  }

  function renderPreview(){
    clearPreview();
    let source=null;
    if(!selectedFile && context?.photo?.shared && resolvePhotoSource){
      const request={},photo=context.photo;previewRequest=request;
      Promise.resolve().then(()=>resolvePhotoSource(photo)).then(result=>{
        if(destroyed || previewRequest!==request){result?.release?.();return;}
        if(!result?.url?.startsWith("blob:")){result?.release?.();throw new Error("사진 주소를 확인할 수 없습니다.");}
        releaseSharedSource=result.release;displayPreview(result.url);
      }).catch(()=>{if(!destroyed && previewRequest===request)previewNote.textContent="기존 사진 미리보기를 불러오지 못했습니다.";});
      return;
    }
    if(selectedFile && !fileError(selectedFile)){
      try {source=previewUrl=win.URL.createObjectURL(selectedFile);} catch {
        previewNote.textContent="사진 미리보기를 표시할 수 없습니다.";
      }
    } else if(!selectedFile && context?.photo?.url){
      try {
        const page=win.location, url=new URL(context.photo.url,page.href);
        if(url.origin === page.origin && ["http:","https:"].includes(url.protocol)) source=url.href;
      } catch { /* 잘못된 사진 주소는 요청하지 않는다. */ }
      if(!source) previewNote.textContent="기존 사진 미리보기를 표시할 수 없습니다.";
    }
    if(!source) return;
    displayPreview(source);
  }

  function displayPreview(source){
    const image=document.createElement("img");
    currentImage=image;
    image.className="cctv-photo-editor-image";
    image.alt=selectedFile ? "선택한 사진 미리보기" : "기존 사진";
    image.addEventListener("error",()=>{
      if(currentImage !== image || destroyed) return;
      image.removeAttribute("src");image.hidden=true;
      previewNote.textContent="사진 미리보기를 불러오지 못했습니다.";
    });
    preview.append(image);
    image.src=source;
  }

  function busy(value){
    fieldset.disabled=value || completed;
    panel.setAttribute("aria-busy",String(value));
    saveButton.textContent=value ? "저장 중…" : "사진 저장";
    // 이미 시작한 저장은 서버에서 계속될 수 있으므로 닫기로 구분한다.
    cancelButton.textContent=value || completed ? "닫기" : "취소";
  }

  function hide(){
    pending=null;context=null;selectedFile=null;completed=false;
    retryAnalysis=null;retryButton.hidden=true;retryButton.disabled=false;
    clearPreview();form.reset();panel.hidden=true;busy(false);
    feedback.textContent="";
    FIELDS.forEach(name=>setError(name));
  }

  function onFileChange(){
    if(!context || pending || completed) return;
    selectedFile=inputs.file.files?.[0] ?? null;
    find(".cctv-photo-editor-filename").textContent=selectedFile?.name || (context.photo ? "기존 사진 유지" : "선택한 파일 없음");
    setError("file",fileError(selectedFile));
    feedback.textContent="";
    renderPreview();
  }

  async function submit(event){
    event.preventDefault();
    if(destroyed || !context || panel.hidden || pending || completed) return;
    feedback.textContent="";
    FIELDS.forEach(name=>setError(name));
    const label=inputs.label.value.trim(), capturedAt=inputs.capturedAt.value || null;
    const roadId=inputs.roadId.value;
    const maskingStatus=inputs.maskingStatus.value,privacyReviewRef=inputs.privacyReviewRef.value.trim();
    const problems={file:fileError(selectedFile)};
    const withBearing=!bearingField.hidden,bearingValue=inputs.viewBearingDeg.value;
    if(withBearing && !BEARINGS.some(([value])=>value===bearingValue))problems.viewBearingDeg="사진이 바라보는 방향을 선택해 주세요.";
    if(!label) problems.label="사진 설명을 입력해 주세요.";
    if(!["masked","not_required"].includes(maskingStatus))problems.maskingStatus="식별정보 처리 상태를 선택해 주세요.";
    if(!privacyReviewRef)problems.privacyReviewRef="사진을 확인한 근거를 입력해 주세요.";
    if(inputs.capturedAt.validity.badInput || (capturedAt && !validDate(capturedAt)))
      problems.capturedAt="올바른 촬영일을 입력하거나 미상이면 비워 주세요.";
    try {
      if(!roadId || !roadOptions().has(roadId)) problems.roadId="연결할 도로를 선택해 주세요.";
    } catch {problems.roadId="도로 목록을 확인하지 못했습니다. 다시 열어 주세요.";}
    for(const name of FIELDS) if(problems[name]) setError(name,problems[name]);
    const first=FIELDS.find(name=>problems[name]);
    if(first){(first === "file" ? fileButton : inputs[first]).focus();return;}
    const active=context, request={};
    pending=request;busy(true);
    let result;
    try {
      result=await onSave({siteId:active.siteId,photoId:active.photoId,expectedVersion:active.expectedVersion,
        file:selectedFile,label,capturedAt,roadId,maskingStatus,privacyReviewRef,
        ...(withBearing ? {viewBearingDeg:Number(bearingValue)} : {}),
        capturedTimestamp:!selectedFile && active.photo?.capturedTimestamp?.slice(0,10)===capturedAt ? active.photo.capturedTimestamp : null,
        sourceKind:active.photo?.sourceKind || "field_photo",
        sourcePhotoRef:active.photo?.sourcePhotoRef || (!active.photo?.shared ? active.photo?.url?.replace(/^\.\//,"") : null),
        sourcePhotoUrl:!active.photo?.shared ? active.photo?.url ?? null : null});
    } catch(error){result={ok:false,error:error?.message || "사진을 저장하지 못했습니다. 다시 시도해 주세요."};}
    // 취소·지점 변경·종료 후 응답은 현재 편집창을 덮거나 다시 열지 않는다.
    if(destroyed || pending !== request || context !== active || panel.hidden) return;
    pending=null;
    if(result?.ok === true){
      completed=true;
      feedback.textContent=result.message || "사진을 저장했습니다.";
      retryAnalysis=typeof result.retryAnalysis === "function" ? result.retryAnalysis : null;
      retryButton.hidden=!retryAnalysis;
    } else {
      feedback.textContent=typeof result?.error === "string" ? result.error : "사진을 저장하지 못했습니다. 다시 시도해 주세요.";
      for(const name of FIELDS) if(typeof result?.fieldErrors?.[name] === "string")
        setError(name,result.fieldErrors[name]);
    }
    busy(false);
  }

  const chooseFile=()=>{if(context && !pending && !completed) inputs.file.click();};
  async function retry(){
    if(!context || !retryAnalysis || pending || destroyed)return;
    const active=context,request={};pending=request;retryButton.disabled=true;
    try {
      await retryAnalysis();
      if(context===active && pending===request){feedback.textContent="사진을 유지하고 AI 분석을 다시 요청했습니다.";retryButton.hidden=true;}
    } catch(error){
      if(context===active && pending===request)feedback.textContent=`사진은 저장되어 있습니다. ${error.message || "AI 분석 요청에 실패했습니다."}`;
    } finally {if(context===active && pending===request){pending=null;retryButton.disabled=false;}}
  }
  const clearInputError=event=>{
    if(FIELDS.includes(event.target.name) && event.target.name !== "file") setError(event.target.name);
  };
  form.addEventListener("submit",submit);
  form.addEventListener("input",clearInputError);
  inputs.file.addEventListener("change",onFileChange);
  fileButton.addEventListener("click",chooseFile);
  cancelButton.addEventListener("click",hide);
  retryButton.addEventListener("click",retry);

  return {
    open({group,photo=null,roadId=null}={}){
      if(destroyed || typeof group?.siteId !== "string" || !group.siteId.trim()) return false;
      hide();
      context={siteId:group.siteId,photo,photoId:photo?.shared ? photo.photoId ?? photo.id ?? photo.photo_id ?? null : null,
        expectedVersion:photo?.shared ? photo.version ?? null : null};
      find(".cctv-photo-editor-title").textContent=photo ? "사진 수정" : "사진 등록";
      find(".cctv-photo-editor-site").textContent=group.label || group.address || "선택한 CCTV";
      fileButton.textContent=photo ? "교체할 사진 선택" : "사진 파일 선택";
      find(".cctv-photo-editor-filename").textContent=photo ? "기존 사진 유지" : "선택한 파일 없음";
      inputs.file.required=!photo;
      inputs.label.value=typeof photo?.label === "string" ? photo.label : "";
      inputs.maskingStatus.value=photo?.maskingStatus || "";
      inputs.privacyReviewRef.value=photo?.privacyReviewRef || "";
      const date=typeof photo?.capturedAt === "string" ? photo.capturedAt.slice(0,10) : "";
      inputs.capturedAt.value=validDate(date) ? date : "";
      inputs.roadId.replaceChildren();
      const placeholder=document.createElement("option");
      placeholder.value="";placeholder.textContent="연결 도로 선택";inputs.roadId.append(placeholder);
      try {
        for(const [value,label] of roadOptions()){
          const option=document.createElement("option");option.value=value;option.textContent=label;
          inputs.roadId.append(option);
        }
      } catch {setError("roadId","도로 목록을 확인하지 못했습니다. 다시 열어 주세요.");}
      inputs.roadId.value=roadId || "";
      panel.hidden=false;
      const active=context,storageNote=find(".cctv-photo-editor-storage");
      // 기존에 기록한 방향이 8방위 값이면 미리 채운다. 저장소가 방향을 받는지 확인되기 전에는 숨겨 둔다.
      bearingField.hidden=true;inputs.viewBearingDeg.required=false;
      inputs.viewBearingDeg.value=BEARINGS.some(([value])=>value===String(photo?.viewBearingDeg)) ? String(photo.viewBearingDeg) : "";
      if(supportsViewBearing)Promise.resolve().then(supportsViewBearing).then(supported=>{
        if(destroyed || context!==active || supported!==true)return;
        bearingField.hidden=false;inputs.viewBearingDeg.required=true;
      }).catch(()=>{ /* 확인하지 못하면 방향을 받지 않는다. */ });
      storageNote.textContent="";
      if(getStorageNotice)Promise.resolve().then(getStorageNotice).then(message=>{
        if(!destroyed && context===active)storageNote.textContent=message;
      }).catch(()=>{if(!destroyed && context===active)storageNote.textContent="사진 저장 위치를 확인하지 못했습니다.";});
      renderPreview();
      (photo ? inputs.label : fileButton).focus();
      return true;
    },
    hide,
    destroy(){
      if(destroyed) return;
      hide();destroyed=true;
      form.removeEventListener("submit",submit);form.removeEventListener("input",clearInputError);
      inputs.file.removeEventListener("change",onFileChange);
      fileButton.removeEventListener("click",chooseFile);cancelButton.removeEventListener("click",hide);
      retryButton.removeEventListener("click",retry);
      panel.remove();
    },
  };
}
