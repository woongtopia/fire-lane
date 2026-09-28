/* Prototype for one parallel-parked vehicle on one side of a straight road.
   This estimates a dimension range from catalog samples; it never issues a verdict.
   Source assertions are verified when maintaining the catalog, not by this calculator. */

const presentText = value => typeof value === "string" && value.trim().length > 0;
const missing = value => value === null || value === undefined || value === "";
const positiveNumber = value => typeof value === "number" && Number.isFinite(value) && value > 0;
const nonnegativeNumber = value => typeof value === "number" && Number.isFinite(value) && value >= 0;

function validatedWidths(profile){
  if(!profile || typeof profile !== "object" || !Array.isArray(profile.samples) || !profile.samples.length)
    throw new Error("차량 유형에 유효한 제원 표본이 없습니다.");
  const widths = [];
  for(const [index,sample] of profile.samples.entries()){
    const label = (index+1)+"번째 차량 표본";
    if(!sample || typeof sample !== "object" || !presentText(sample.model))
      throw new Error(label+"의 모델명이 없습니다.");
    if(!positiveNumber(sample.width_mm))
      throw new Error(label+"의 전폭은 양수의 mm 숫자여야 합니다.");
    if(!presentText(sample.source_url) || !presentText(sample.source_title))
      throw new Error(label+"의 제원 출처가 없습니다.");
    try {
      const url = new URL(sample.source_url);
      if(!["http:","https:"].includes(url.protocol) || !url.hostname || url.username || url.password)
        throw new Error("invalid source");
    } catch {
      throw new Error(label+"의 제원 출처 주소가 유효하지 않습니다.");
    }
    if(!presentText(sample.width_basis))
      throw new Error(label+"의 전폭 기준 설명이 없습니다.");
    widths.push(sample.width_mm);
  }
  return widths.sort((a,b) => a-b);
}

function summarizeWidths(widths){
  const middle = Math.floor(widths.length/2);
  const medianMm = widths.length%2 ? widths[middle] :
    widths[middle-1]+(widths[middle]-widths[middle-1])/2;
  return {min_m:widths[0]/1000,max_m:widths.at(-1)/1000,
    representative_m:medianMm/1000,sample_count:widths.length};
}

/* Range is the observed catalog sample range, not a statistical confidence interval. */
export function summarizeVehicleProfile(profile){
  return summarizeWidths(validatedWidths(profile));
}

export function estimateVehicleCorridor(input = {}){
  const empty = {status:"input_required",reason:"",reason_code:"",
    width_min_m:null,width_max_m:null,representative_m:null,color:null};
  const failure = (status,reason_code,reason) => ({...empty,status,reason_code,reason});
  if(!input || typeof input !== "object" || Array.isArray(input))
    return failure("invalid","invalid_input","폭 계산에 필요한 입력 형식을 확인해 주세요.");
  const {roadWidthM,profile,wallGapM,lateralAllowanceM,assumptionsConfirmed = false} = input;
  if(missing(profile))
    return failure("input_required","missing_profile","차량 유형을 선택해 주세요.");
  let widths, summary;
  try {
    widths = validatedWidths(profile);
    summary = summarizeWidths(widths);
  } catch(error){
    return failure("invalid","invalid_profile",error.message);
  }
  if(missing(roadWidthM))
    return failure("input_required","missing_road_width","선택한 구간의 유효한 GIS 도로 폭이 필요합니다.");
  if(missing(wallGapM))
    return failure("input_required","missing_wall_gap","차량과 벽 사이의 간격을 입력해 주세요. 0 m도 직접 입력해야 합니다.");
  if(missing(lateralAllowanceM))
    return failure("input_required","missing_lateral_allowance","미러 등을 포함한 추가 횡방향 점유 폭을 입력해 주세요. 0 m도 직접 입력해야 합니다.");
  if(!positiveNumber(roadWidthM))
    return failure("invalid","invalid_road_width","차도 폭은 양수의 유한한 m 숫자여야 합니다.");
  if(!nonnegativeNumber(wallGapM) || !nonnegativeNumber(lateralAllowanceM))
    return failure("invalid","invalid_additional_width","벽 간격과 추가 점유 폭은 0 이상인 유한한 m 숫자여야 합니다.");
  if(assumptionsConfirmed !== true)
    return failure("assumptions_required","assumptions_unconfirmed","직선 도로의 한쪽에 차량 한 대가 평행 주차한 조건인지 확인해 주세요.");

  // Work in the catalog's millimetres to avoid common decimal-metre cancellation.
  // Do not clamp a negative remainder: even one wider sample failing invalidates this range.
  const remainingMm = roadWidthM*1000-wallGapM*1000-lateralAllowanceM*1000;
  const minMm = remainingMm-widths.at(-1), maxMm = remainingMm-widths[0];
  const representativeMm = remainingMm-summary.representative_m*1000;
  if(![minMm,maxMm,representativeMm].every(Number.isFinite))
    return failure("invalid","nonfinite_result","입력 치수로 유한한 폭을 계산할 수 없습니다.");
  if(minMm < 0 || maxMm < 0 || representativeMm < 0)
    return failure("invalid","vehicle_does_not_fit","일부 차량 표본과 간격이 차도 폭 안에 들어맞지 않습니다. 입력과 주차 조건을 확인해 주세요.");
  return {...empty,status:"estimated",reason_code:"sample_range_estimate",
    reason:"제원 표본으로 계산한 남은 폭 범위입니다. 통행 가능 판정이나 정확도 보장 범위가 아닙니다.",
    width_min_m:minMm/1000,width_max_m:maxMm/1000,representative_m:representativeMm/1000,
    sample_count:summary.sample_count,
    vehicle_min_m:summary.min_m,vehicle_max_m:summary.max_m,
    vehicle_representative_m:summary.representative_m};
}
