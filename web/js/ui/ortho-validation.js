/* Fire-Lane · 항공영상 정합 검증 모드
   ════════════════════════════════════════════════════════════
   항공사진과 GIS 선을 비교할 때 원근·지형·3D 시설이 만드는 착시를 없앤다.

   켜기  현재 카메라와 레이어 표시 상태를 보관한다.
         정북·수직 시점으로 옮기고 항공사진과 판정선만 남긴다.
   끄기  보관한 카메라·레이어 표시 상태를 정확히 돌려놓는다.

   ★ GIS 형상이나 판정값은 건드리지 않는다. 이것은 검증용 표출만 바꾼다.
   ★ 숨길 레이어를 이름으로 나열하지 않는다. 새 보조 레이어가 생겨도
     검증 화면에 끼어들지 않도록, 항공사진·판정선·검색 핀만 허용한다.
   ════════════════════════════════════════════════════════════ */
import { CONFIG } from "../config-access.js";
import { restyleSegments } from "../layers/segments.js";
import { S } from "../state.js";

const KEEP = new Set(["bg", "base", "base-tint", "ortho", "seg-l", "q-pin-l"]);
/* MapLibre 는 256px 래스터를 화면 줌보다 한 단계 높은 타일에서 읽는다.
   화면 줌 18에서 z19(원본 25cm/px)를 사용한다. */
const MIN_REVIEW_ZOOM = 18;
let session = null;

const layerVisibility = map => (map.getStyle()?.layers || [])
  .filter(({id}) => !KEEP.has(id))
  .map(({id}) => [id, map.getLayoutProperty(id, "visibility") || "visible"]);

const setLayerVisibility = (map, id, visibility) => {
  if(map.getLayer(id)) map.setLayoutProperty(id, "visibility", visibility);
};

const terrainToggleOn = () =>
  document.querySelector('.row[data-t="terrain"] .tg')?.classList.contains("on");

function setTerrain(on){
  try {
    S.map.setTerrain(on ? {source:"dem", exaggeration:CONFIG.terrain.exaggeration} : null);
  } catch(e) {
    console.warn("항공 정합 검증 중 지형 전환 실패", e);
  }
}

export function setOrthoValidation(on){
  const map = S.map;
  if(!map || on === Boolean(session)) return;

  if(on){
    const c = map.getCenter();
    session = {
      camera:{center:[c.lng, c.lat], zoom:map.getZoom(),
              pitch:map.getPitch(), bearing:map.getBearing()},
      layers:layerVisibility(map),
    };
    S.orthoValidation = true;
    session.layers.forEach(([id]) => setLayerVisibility(map, id, "none"));
    setTerrain(false);
    restyleSegments();
    document.body.classList.add("ortho-validation");
    map.easeTo({pitch:0, bearing:0, zoom:Math.max(map.getZoom(), MIN_REVIEW_ZOOM),
                duration:550});
    return;
  }

  const previous = session;
  session = null;
  S.orthoValidation = false;
  previous.layers.forEach(([id, visibility]) => setLayerVisibility(map, id, visibility));
  setTerrain(Boolean(terrainToggleOn()));
  restyleSegments();
  document.body.classList.remove("ortho-validation");
  map.easeTo({...previous.camera, duration:550});
}
