/* Local-only inference and saved-result preview. No remote service or implicit disk writes. */
import {CITYSCAPES_CLASSES, decodeSegmentationPreview, makeSegmentationRgba} from "../segmentation-preview.js";

const MAX_RESULT_BYTES = 16*1024*1024;
const MAX_PHOTO_BYTES = 40*1024*1024;

export function createSegmentationViewer(container, sourceStage, {onResult = () => {}} = {}){
  const localInference = ["127.0.0.1","localhost","[::1]"].includes(window.location.hostname);
  container.classList.add("roi-segmentation");
  container.innerHTML = [
    '<h3>3. AI 도로·장애물 분할 확인</h3>',
    '<p class="roi-photo-caption">사진을 선택한 뒤 AI로 분석하면 도로·장애물과 도로 경계·통로 초안을 함께 만듭니다. 사진은 이 컴퓨터의 로컬 서버 메모리에서 처리하고 외부로 전송하거나 저장하지 않습니다.</p>',
    '<div class="roi-seg-actions"><button id="roi-seg-run" type="button" disabled>AI로 분석하기</button><button id="roi-seg-download" type="button" hidden>분석 결과 JSON 저장</button></div>',
    '<details id="roi-seg-saved"><summary>저장한 결과 불러오기</summary>',
      '<label for="roi-seg-file">이 사진의 분석 결과 열기</label>',
      '<input id="roi-seg-file" type="file" accept=".json,application/json" disabled>',
    '</details>',
    '<p id="roi-seg-status" class="roi-photo-caption" role="status">사진을 먼저 열어 주세요.</p>',
    '<div id="roi-seg-compare" class="roi-seg-compare">',
      '<figure><figcaption>원본 사진 · 수동 측정점 선택</figcaption><div id="roi-seg-source-slot"></div></figure>',
      '<figure id="roi-seg-result" hidden><figcaption>AI 분할 영역 · 검증 전</figcaption>',
        '<div class="roi-seg-stage"><img id="roi-seg-background" alt="분석 영역과 비교할 원본 사진">',
          '<img id="roi-seg-overlay" alt="SegFormer가 추정한 분할 영역"></div></figure>',
    '</div>',
    '<div id="roi-seg-controls" hidden>',
      '<label for="roi-seg-opacity">분할 색상 겹침 정도 <output id="roi-seg-opacity-value">60%</output></label>',
      '<input id="roi-seg-opacity" type="range" min="0" max="100" step="5" value="60">',
      '<p class="roi-photo-caption">0%는 원본, 100%는 분할 색상만 표시합니다. 색상은 통행 가능·불가 판정이 아닙니다.</p>',
      '<ul id="roi-seg-legend" class="roi-seg-legend" aria-label="사진에서 검출된 분할 클래스"></ul>',
      '<p class="roi-photo-note">도로로 표시된 곳에도 장애물이 있을 수 있어요. 쓰레기 전용 분류는 없으며 차량도 잘못 구분될 수 있습니다. 분할 색상만으로 실제 폭이나 통행 가능 여부를 확정할 수 없습니다.</p>',
      '<details><summary>분석 모델과 실행 정보</summary><p id="roi-seg-meta" class="roi-photo-caption"></p></details>',
    '</div>',
  ].join("");
  const el = id => container.querySelector("#roi-seg-"+id);
  el("source-slot").append(sourceStage);
  let photo = null, photoFile = null, version = 0, maskURL = null;
  let request = null, busy = false, resultData = null;
  const canAnalyze = () => photo && photoFile && photoFile.size <= MAX_PHOTO_BYTES &&
    photo.width*photo.height <= 40000000;
  const updateActions = () => {
    el("run").disabled = !localInference || !canAnalyze() || busy;
    el("run").textContent = busy ? "도로·장애물 분석 중…" : localInference ? "AI로 분석하기" : "AI 실행 · 로컬 서버 전용";
    el("file").disabled = !canAnalyze() || busy;
    el("download").hidden = !resultData;
    container.setAttribute("aria-busy",String(busy));
  };
  const cancelRequest = () => { request?.abort(); request = null; busy = false; };
  const emptyResult = () => {
    if(maskURL) URL.revokeObjectURL(maskURL);
    maskURL = null; resultData = null; el("download").hidden = true;
    el("result").hidden = true; el("controls").hidden = true;
    el("compare").classList.remove("has-result");
    el("overlay").removeAttribute("src"); el("background").removeAttribute("src");
    el("legend").replaceChildren(); el("meta").textContent = "";
    el("opacity").value = "60"; el("opacity-value").textContent = "60%";
    el("overlay").style.opacity = "0.6";
    onResult(null);
  };
  const clear = () => {
    version++; cancelRequest(); photo = null; photoFile = null;
    emptyResult(); el("file").value = ""; updateActions();
    el("status").textContent = "사진을 먼저 열어 주세요.";
  };
  const setPhoto = (value,file) => {
    clear(); photo = value; photoFile = file;
    const tooLarge = !file || file.size > MAX_PHOTO_BYTES || value.width*value.height > 40000000;
    updateActions();
    el("status").textContent = tooLarge ? "분할 비교는 40 MiB·4,000만 픽셀 이하 사진을 지원합니다." :
      localInference ? "사진을 열었어요. ‘AI로 분석하기’를 누르면 이 사진에 맞는 결과가 자동으로 연결됩니다." :
      "공개 지도에서는 AI를 실행할 수 없습니다. ‘저장한 결과 불러오기’로 이 사진의 JSON을 열어 주세요.";
  };
  const opacity = () => {
    el("overlay").style.opacity = String(Number(el("opacity").value)/100);
    el("opacity-value").textContent = el("opacity").value+"%";
  };
  el("opacity").addEventListener("input",opacity);
  const showResult = async (raw,current,source,sourceFile,automatic) => {
      const decoded = decodeSegmentationPreview(raw);
      if(decoded.source.width !== source.width || decoded.source.height !== source.height)
        throw new Error("사진 크기·방향이 분석 결과와 다릅니다. 분석에 사용한 원본 사진을 선택해 주세요.");
      if(!window.crypto?.subtle)
        throw new Error("사진 일치 검사를 사용할 수 없습니다. localhost 개발 서버에서 열어 주세요.");
      const hashBytes = await window.crypto.subtle.digest("SHA-256",await sourceFile.arrayBuffer());
      if(current !== version) return;
      const hash = Array.from(new Uint8Array(hashBytes),v=>v.toString(16).padStart(2,"0")).join("");
      if(hash !== decoded.source.sha256)
        throw new Error("다른 사진의 분석 결과입니다. ‘AI로 분석하기’를 누르면 지금 사진에 맞는 결과를 새로 만듭니다.");
      const canvas = document.createElement("canvas");
      canvas.width = decoded.width; canvas.height = decoded.height;
      const ctx = canvas.getContext("2d");
      if(!ctx) throw new Error("이 브라우저에서 분할 결과를 그릴 수 없습니다.");
      const pixels = ctx.createImageData(decoded.width,decoded.height);
      pixels.data.set(makeSegmentationRgba(decoded));
      ctx.putImageData(pixels,0,0);
      const blob = await new Promise(resolve=>canvas.toBlob(resolve,"image/png"));
      if(current !== version) return;
      if(!blob) throw new Error("분할 이미지를 만들 수 없습니다. 결과 파일을 다시 열어 주세요.");
      maskURL = URL.createObjectURL(blob);
      el("overlay").src = maskURL; el("background").src = source.url;
      el("result").hidden = false; el("controls").hidden = false;
      el("compare").classList.add("has-result"); opacity();
      for(const item of CITYSCAPES_CLASSES){
        if(!decoded.counts[item.id]) continue;
        const li = document.createElement("li"), swatch = document.createElement("span");
        swatch.className = "roi-seg-swatch"; swatch.style.backgroundColor = "rgb("+item.color.join(",")+")";
        swatch.setAttribute("aria-hidden","true");
        li.append(swatch,document.createTextNode(item.label)); el("legend").append(li);
      }
      el("status").textContent = "분할 결과 표시 완료 · 원본 파일 일치 확인 · 통행 판정 미산출";
      el("meta").textContent = decoded.model.id+" · CPU · 입력 "+
        decoded.model.input_width+" × "+decoded.model.input_height+" px · 표시 "+
        decoded.width+" × "+decoded.height+" px · 추론·마스크 변환 "+
        decoded.inferenceSeconds.toFixed(3)+"초 (전체 처리시간 아님). 가중치: SFconvertbot PR #4 변환본, main 미병합. 연구·평가용 첫 실험입니다.";
    resultData = raw; updateActions();
    onResult(decoded,{automatic});
  };
  const showFailure = error => {
    emptyResult();
    el("status").textContent = error instanceof SyntaxError ?
      "결과 JSON을 읽을 수 없습니다. 올바른 분석 결과 파일을 선택해 주세요." :
      "분할 결과 표시 실패: "+error.message;
  };
  el("file").addEventListener("change",async () => {
    const resultFile = el("file").files?.[0];
    if(!resultFile || !photo || !photoFile || busy) return;
    const current = ++version, source = photo, sourceFile = photoFile;
    emptyResult();
    el("status").textContent = "분석 결과와 사진이 일치하는지 확인하는 중…";
    try {
      if(resultFile.size > MAX_RESULT_BYTES)
        throw new Error("결과 파일이 너무 큽니다. 16 MiB 이하의 SegFormer 결과를 선택해 주세요.");
      const raw = JSON.parse(await resultFile.text());
      if(current !== version) return;
      await showResult(raw,current,source,sourceFile,false);
    } catch(error){
      if(current === version) showFailure(error);
    }
  });
  el("run").addEventListener("click",async () => {
    if(!canAnalyze() || busy) return;
    const current = ++version, source = photo, sourceFile = photoFile;
    cancelRequest(); request = new AbortController(); const controller = request;
    busy = true; emptyResult(); updateActions();
    el("status").textContent = "도로·장애물 분석 중… 처음 실행은 모델을 읽는 시간이 걸립니다.";
    try {
      if(!localInference)
        throw new Error("AI 실행은 이 컴퓨터의 localhost 개발 서버에서만 사용할 수 있습니다.");
      const response = await fetch("/api/local-segmentation",{
        method:"POST",headers:{"Content-Type":"application/octet-stream"},body:sourceFile,
        signal:controller.signal,redirect:"error",credentials:"same-origin",
      });
      if(current !== version) return;
      if(Number(response.headers.get("content-length")) > MAX_RESULT_BYTES)
        throw new Error("분석 응답이 너무 큽니다. 로컬 서버를 확인해 주세요.");
      const text = await response.text();
      if(current !== version) return;
      if(text.length > MAX_RESULT_BYTES) throw new Error("분석 응답이 너무 큽니다.");
      let raw;
      try { raw = JSON.parse(text); } catch {
        throw new Error("AI 실행 서버를 찾지 못했습니다. VS Code에서 기존 서버를 종료하고 tools/serve.py를 다시 실행해 주세요.");
      }
      if(!response.ok) throw new Error(raw.message || raw.error || "로컬 AI 분석에 실패했습니다. 서버 상태를 확인해 주세요.");
      await showResult(raw,current,source,sourceFile,true);
    } catch(error){
      if(current !== version || error.name === "AbortError") return;
      showFailure(error instanceof TypeError ? new Error("로컬 AI 서버에 연결하지 못했습니다. VS Code에서 tools/serve.py를 다시 실행해 주세요.") : error);
    } finally {
      if(current === version){request = null; busy = false; updateActions();}
    }
  });
  el("download").addEventListener("click",() => {
    if(!resultData || !photoFile) return;
    const url = URL.createObjectURL(new Blob([JSON.stringify(resultData)],{type:"application/json"}));
    const link = document.createElement("a"); link.href = url;
    link.download = photoFile.name.replace(/\.[^.]+$/,"")+"_segformer.json";
    document.body.append(link); link.click(); link.remove();
    setTimeout(()=>URL.revokeObjectURL(url),0);
  });
  updateActions();
  return {setPhoto,clear};
}
