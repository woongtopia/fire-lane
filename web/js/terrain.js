/* 항공 정합 검증에서는 공통 정사영상과 아파트 항공사진을 평면에서 표시한다.
   종료하면 기본 지형 설정으로 복원하며 경로 레이어는 건드리지 않는다. */
import { CONFIG } from "./config-access.js";
import { S } from "./state.js";

export function syncTerrain(map = S.map){
  if(!map) return;
  const enabled = CONFIG.terrain.enabled && !S.orthoValidation;
  try {
    map.setTerrain(enabled ? {source:"dem", exaggeration:CONFIG.terrain.exaggeration} : null);
  } catch(error){
    console.warn("지형 표시 전환 실패", error);
  }
}
