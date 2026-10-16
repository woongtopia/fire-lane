/* 항공사진을 표시하는 두 모드는 지형을 끈다. 모드 하나가 종료되어도
   다른 항공 모드가 남아 있으면 평면을 유지하고 경로 레이어는 건드리지 않는다. */
import { CONFIG } from "./config-access.js";
import { S } from "./state.js";

export function syncTerrain(map = S.map){
  if(!map) return;
  const enabled = CONFIG.terrain.enabled && !S.orthoValidation && !S.apartmentOrtho;
  try {
    map.setTerrain(enabled ? {source:"dem", exaggeration:CONFIG.terrain.exaggeration} : null);
  } catch(error){
    console.warn("지형 표시 전환 실패", error);
  }
}
