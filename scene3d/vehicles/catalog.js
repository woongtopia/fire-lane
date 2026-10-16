/* 차량 진입점에서 같은 자산과 실험 역할을 연결한다. 치수는 각 생성 프로필을 읽는다. */
import { formatMillimeters } from './display-units.js';

export const DEFAULT_FIRE_ENGINE_MODEL_ID = 'fire-engine-medium-pump-v1';
export const VEHICLE_CATALOG = Object.freeze([
  {previewKey:'sportage',modelId:'sportage-2020-simplified-v1',profileFile:'model-info.json',
    asset:'sportage-2020.glb',role:'obstruction',label:'스포티지 2020'},
  {previewKey:'fire-engine',modelId:DEFAULT_FIRE_ENGINE_MODEL_ID,profileFile:'fire-engine-info.json',
    asset:'fire-engine.glb',role:'fire_engine',label:'중형 소방펌프차'},
  {previewKey:'fire-engine-light-pump',modelId:'fire-engine-light-pump-v1',profileFile:'fire-engine-light-pump-info.json',
    asset:'fire-engine-light-pump.glb',role:'fire_engine',label:'경형 소방펌프차 · 규격 상한'},
  {previewKey:'fire-engine-articulated-50',modelId:'fire-engine-articulated-50-v1',profileFile:'fire-engine-articulated-50-info.json',
    asset:'fire-engine-articulated-50.glb',role:'fire_engine',label:'50m급 이상 굴절차 · 규격 상한'},
].map(Object.freeze));

export function isFireEngineProfile(profile) {
  return (profile?.object_role ?? VEHICLE_CATALOG.find((item) => item.modelId === profile?.model_id)?.role) === 'fire_engine';
}

/** 전폭 표현 방식과 제원 근거는 별개다. 미러 생략만으로 중형 대표 제원이라 판단하지 않는다. */
export function vehicleSourceSummary(profile) {
  const source = profile.source ?? {};
  const upperLimits = source.dimension_status === 'SPECIFICATION_UPPER_LIMITS';
  const representative = source.dimension_status === 'DOCUMENT_REPRESENTATIVE_VALUES';
  const bodyOnly = profile.size_basis === 'BODY_ONLY';
  const basis = bodyOnly
    ? `${upperLimits ? '제작규격 상한 치수 · ' : ''}미러 없는 모형 · 출처 전폭의 미러 포함 범위 미확인`
    : `미러 포함 ${formatMillimeters(profile.dimensions_m.mirror_width)} mm · 임시 모델값`;
  const title = source.document_title || source.file_name;
  const authority = source.authority || (source.kind === 'USER_DOCUMENT' ? '사용자 제공' : '');
  const description = [authority, title ? `「${title}」` : '제원 출처 미확인',
    source.document_date ? `(${source.document_date})` : '',
    Number.isInteger(source.page) && source.page > 0 ? `${source.page}쪽` : ''].filter(Boolean).join(' ');
  const status = upperLimits ? '등록 제작규격 상한 · 실측·대표값 아님'
    : representative ? '대표 제원' : source.kind === 'USER_DOCUMENT' ? '사용자 제공 제원' : '';
  const verified = source.source_hash_reverified === false ? '원문 재검증 전'
    : source.source_hash_reverified === true ? '원문 해시 대조' : '';
  return {basis, source:[description, status, verified].filter(Boolean).join(' · ')};
}
