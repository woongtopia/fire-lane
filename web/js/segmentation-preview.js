/* Strict, offline decoding of the local SegFormer preview JSON.
   These class masks contain no width or passability result. */
const MODEL_ID = "nvidia/segformer-b0-finetuned-cityscapes-1024-1024";
const MODEL_REVISION = "a8df754056355c08d3d8c9c4f5b5988e4bd2f676";
const WEIGHTS_SHA256 = "1ed65f56d8c76fc7e11988ed5b7b4302e1c78706ea86583a54c1c9e07133c1d5";
const MAX_SOURCE_PIXELS = 100_000_000;
const MAX_MASK_SIDE = 1024;

export const CITYSCAPES_CLASSES = Object.freeze([
  ["road","차도",[128,64,128]],
  ["sidewalk","보도",[244,35,232]],
  ["building","건물",[70,70,70]],
  ["wall","벽",[102,102,156]],
  ["fence","울타리",[190,153,153]],
  ["pole","기둥",[153,153,153]],
  ["traffic light","신호등",[250,170,30]],
  ["traffic sign","교통표지",[220,220,0]],
  ["vegetation","식생",[107,142,35]],
  ["terrain","지형",[152,251,152]],
  ["sky","하늘",[70,130,180]],
  ["person","사람",[220,20,60]],
  ["rider","탑승자",[255,0,0]],
  ["car","승용차",[0,0,142]],
  ["truck","트럭",[0,0,70]],
  ["bus","버스",[0,60,100]],
  ["train","열차",[0,80,100]],
  ["motorcycle","오토바이",[0,0,230]],
  ["bicycle","자전거",[119,11,32]],
].map(([name,label,color],id) => Object.freeze({id,name,label,color:Object.freeze(color)})));

const record = value => value !== null && typeof value === "object" && !Array.isArray(value);
const positiveInteger = value => Number.isSafeInteger(value) && value > 0;
const validHash = value => typeof value === "string" && /^[0-9a-f]{64}$/i.test(value);
const validMaskSize = (width,height) => positiveInteger(width) && positiveInteger(height) &&
  width <= MAX_MASK_SIDE && height <= MAX_MASK_SIDE;

export function decodeSegmentationPreview(raw){
  if(!record(raw) || raw.schema !== "firelane.segmentation-preview.v1")
    throw new Error("지원하는 사진 분할 결과 JSON이 아닙니다.");
  if(raw.width_m !== null || raw.passability !== null)
    throw new Error("분할 미리보기에 실제 폭이나 통행 판정을 넣을 수 없습니다.");
  const source = raw.source;
  if(!record(source) || !validHash(source.sha256) ||
     !positiveInteger(source.width) || !positiveInteger(source.height) ||
     source.width > MAX_SOURCE_PIXELS/source.height)
    throw new Error("원본 사진의 해시 또는 크기를 확인할 수 없습니다.");
  const model = raw.model;
  if(!record(model) || model.id !== MODEL_ID || model.revision !== MODEL_REVISION ||
     model.weights_sha256 !== WEIGHTS_SHA256 || model.input_width !== 512 ||
     model.input_height !== 512 || model.device !== "cpu" ||
     typeof model.weights_provenance !== "string" || !model.weights_provenance.trim())
    throw new Error("분할 모델의 버전·가중치·실행 설정이 맞지 않습니다.");
  if(!Array.isArray(raw.labels) || raw.labels.length !== CITYSCAPES_CLASSES.length ||
     !CITYSCAPES_CLASSES.every(({id,name}) => raw.labels[id] === name))
    throw new Error("도로·차량 등을 구분하는 19개 분류표가 맞지 않습니다.");
  if(typeof raw.inference_seconds !== "number" || !Number.isFinite(raw.inference_seconds) ||
     raw.inference_seconds < 0)
    throw new Error("사진 분석 시간 형식이 올바르지 않습니다.");
  const mask = raw.mask;
  if(!record(mask) || !validMaskSize(mask.width,mask.height))
    throw new Error("분할 그림의 가로·세로는 1~1024 픽셀이어야 합니다.");
  // Allow at most one preview pixel of aspect-ratio rounding on the shorter side.
  const aspectError = source.width >= source.height
    ? Math.abs(mask.height-mask.width*source.height/source.width)
    : Math.abs(mask.width-mask.height*source.width/source.height);
  if(aspectError > 1)
    throw new Error("분할 그림과 원본 사진의 가로·세로 비율이 맞지 않습니다.");
  const pixels = mask.width*mask.height;
  if(!Array.isArray(mask.runs) || !mask.runs.length || mask.runs.length > pixels)
    throw new Error("분할 그림의 압축 픽셀 목록이 올바르지 않습니다.");
  let total = 0;
  const counts = Array(CITYSCAPES_CLASSES.length).fill(0);
  for(const run of mask.runs){
    if(!Array.isArray(run) || run.length !== 2 ||
       !Number.isInteger(run[0]) || run[0] < 0 || run[0] >= CITYSCAPES_CLASSES.length ||
       !positiveInteger(run[1]))
      throw new Error("분할 그림에 잘못된 분류 번호나 픽셀 길이가 있습니다.");
    total += run[1];
    if(total > pixels)
      throw new Error("분할 그림의 픽셀 수가 지정된 크기보다 큽니다.");
    counts[run[0]] += run[1];
  }
  if(total !== pixels)
    throw new Error("분할 그림의 픽셀 수가 지정된 크기와 다릅니다.");
  const labels = new Uint8Array(pixels);
  let offset = 0;
  for(const [label,count] of mask.runs){
    labels.fill(label,offset,offset+count);
    offset += count;
  }
  return {
    source:{sha256:source.sha256.toLowerCase(),width:source.width,height:source.height},
    model:{id:model.id,revision:model.revision,weights_sha256:model.weights_sha256,
      input_width:model.input_width,input_height:model.input_height,
      device:model.device,weights_provenance:model.weights_provenance},
    width:mask.width,height:mask.height,labels,counts,inferenceSeconds:raw.inference_seconds,
  };
}

// Bind DaCUP pixels to the already verified SegFormer photo and mask grid.
// Shared by the browser attachment flow and the Node photo-width adapter.
export function decodeObstacles(raw,decoded){
  if(raw?.schema !== "firelane.obstacle-mask.v1" || raw.model !== "DaCUP-woinpaint"
    || raw.threshold !== .5 || raw.source?.sha256 !== decoded.source.sha256
    || raw.source.width !== decoded.source.width || raw.source.height !== decoded.source.height
    || raw.mask?.width !== decoded.width || raw.mask.height !== decoded.height)
    throw new Error("DaCUP 장애물 결과의 사진·크기·격자가 분할 결과와 다릅니다.");
  const size=decoded.width*decoded.height, mask=new Uint8Array(size);
  if(!Array.isArray(raw.mask.runs) || !raw.mask.runs.length || raw.mask.runs.length>size)
    throw new Error("DaCUP 장애물 픽셀 목록이 올바르지 않습니다.");
  let offset=0;
  for(const run of raw.mask.runs){
    if(!Array.isArray(run) || run.length!==2 || ![0,1].includes(run[0])
      || !Number.isSafeInteger(run[1]) || run[1]<=0 || offset+run[1]>size)
      throw new Error("DaCUP 장애물 픽셀 길이·값이 올바르지 않습니다.");
    mask.fill(run[0],offset,offset+run[1]); offset+=run[1];
  }
  if(offset!==size) throw new Error("DaCUP 장애물 픽셀 수가 지정된 크기와 다릅니다.");
  return mask;
}

export function makeSegmentationRgba(decoded){
  if(!record(decoded) || !validMaskSize(decoded.width,decoded.height) ||
     !(decoded.labels instanceof Uint8Array) ||
     decoded.labels.length !== decoded.width*decoded.height)
    throw new Error("색상으로 표시할 분할 픽셀을 확인할 수 없습니다.");
  const rgba = new Uint8ClampedArray(decoded.labels.length*4);
  for(let pixel=0;pixel<decoded.labels.length;pixel++){
    const category = CITYSCAPES_CLASSES[decoded.labels[pixel]];
    if(!category) throw new Error("색상표에 없는 분류 번호입니다.");
    const offset = pixel*4;
    rgba[offset]=category.color[0];
    rgba[offset+1]=category.color[1];
    rgba[offset+2]=category.color[2];
    rgba[offset+3]=255;
  }
  return rgba;
}
