/* 건물 라벨과 클릭 상세. 입주업체는 같은 주소 기록만 연결한다. */
import { S } from "../state.js";
import { buildingPlaces, buildingDetails, buildingAddressKey, buildingsByAddress,
  tenantFloorLabel, buildingNameSourceUrl } from "../building-places.js";

const textNode = (tag, text) => {
  const node = document.createElement(tag);
  node.textContent = text;
  return node;
};

export function buildingDetailContent(detail, tenants, {ambiguous=false, available=true}={}){
  const root = document.createElement("section");
  root.className = "pop building-detail";
  Object.assign(root.style, {maxHeight:"min(55vh, 380px)", overflowY:"auto", paddingRight:"6px"});
  const title = textNode("h3", detail.name || "건물 정보");
  // 오른쪽 위 닫기 버튼(32px)에 제목이 가리지 않게 비운다.
  Object.assign(title.style, {fontSize:"15px", margin:"0 0 8px", paddingRight:"30px"});
  root.append(title);
  const facts = document.createElement("dl");
  Object.assign(facts.style, {display:"grid", gridTemplateColumns:"auto 1fr", gap:"4px 10px", margin:"0"});
  for(const [label, value] of [["주소", detail.addr || "주소 미제공"],
    ["등록 건물명", detail.registeredNames.join(" · ") ||
      (detail.registeredNameExcluded ? "표시할 명칭 없음" : "미제공")], ["용도", detail.use],
    ["지상층수", detail.floorLabel],
    ["출처", `도로명주소 전자지도${detail.sourceDate ? ` · ${detail.sourceDate}` : ""}`]]){
    const key = textNode("dt", label), valueNode = textNode("dd", value);
    key.style.opacity = ".75"; valueNode.style.margin = "0";
    facts.append(key, valueNode);
  }
  if(detail.roomInfo){
    const info = detail.roomInfo;
    const households = info.households == null ? "미제공" : info.households === 0
      ? "0세대 (원자료 값 · 확인 필요)" : `${info.households}세대`;
    for(const [label, value] of [["현황자료 명칭", info.name || "표시할 명칭 없음"],
      ["지번주소", info.lot_address], ["세대수", households],
      ["현황자료 출처", `동구 원룸및오피스텔현황 · ${info.source_date}`]]){
      const key = textNode("dt", label), valueNode = textNode("dd", value);
      key.style.opacity = ".75"; valueNode.style.margin = "0";
      facts.append(key, valueNode);
    }
  }
  if(detail.nameInfo){
    const info = detail.nameInfo;
    for(const [label, value] of [["보충 건물명", info.name],
      ["대조 지번주소", info.lot_address], ["대조 도로명주소", info.road_address],
      ["명칭 출처", info.source], ["자료판", info.source_version],
      ...(info.source_date ? [["명칭 자료 기준일", info.source_date]] : [])]){
      const key = textNode("dt", label), valueNode = textNode("dd", value);
      key.style.opacity = ".75"; valueNode.style.margin = "0";
      const sourceUrl = label === "명칭 출처" && buildingNameSourceUrl(info.source_url);
      if(sourceUrl){
        valueNode.textContent = "";
        const link = textNode("a", value);
        link.href = sourceUrl; link.target = "_blank"; link.rel = "noopener noreferrer";
        valueNode.append(link);
      }
      facts.append(key, valueNode);
    }
  }
  root.append(facts);
  const locationNote = detail.hasRepresentativePoint ? "건물 대표점 · 출입구 미확인"
    : "건물 대표점 미제공 · 출입구 미확인";
  for(const note of [detail.evidence, detail.floorNote, locationNote].filter(Boolean)){
    const line = textNode("p", note); line.style.margin = "7px 0"; root.append(line);
  }
  const heading = textNode("h4", ambiguous ? "같은 주소의 입주업체 기록" : "입주업체 기록");
  heading.style.margin = "12px 0 6px"; root.append(heading);
  if(ambiguous) root.append(textNode("p", "같은 주소에 건물이 여러 동 있어 입주한 건물동은 미확인입니다."));
  if(!detail.addr){
    root.append(textNode("p", "건물 주소가 없어 입주업체 기록을 연결할 수 없습니다."));
  } else if(!available){
    root.append(textNode("p", "입주업체 자료를 불러오지 못했습니다."));
  } else if(!tenants.length){
    root.append(textNode("p", "현재 상가자료에 같은 주소의 업체 기록이 없습니다. 공실이라는 뜻은 아닙니다."));
  } else {
    const list = document.createElement("ul");
    Object.assign(list.style, {margin:"0", paddingLeft:"18px"});
    for(const tenant of tenants){
      const row = document.createElement("li"); row.style.margin = "0 0 9px";
      row.append(textNode("strong", tenant.name));
      row.append(textNode("div", [tenantFloorLabel(tenant.floor), tenant.sub || tenant.cat].filter(Boolean).join(" · ")));
      if(tenant.source_date) row.append(textNode("div", `자료 기준 ${tenant.source_date}`));
      if(!ambiguous && detail.floors != null && tenant.floor > detail.floors){
        row.append(textNode("div", `층수 자료 불일치: 건물 ${detail.floors}층 · 업체 ${tenant.floor}층. 확인이 필요합니다.`));
      }
      list.append(row);
    }
    root.append(list);
    root.append(textNode("p", "출처: 소상공인시장진흥공단 상가정보 · 현재 입주·영업 여부는 미확인입니다."));
  }
  return root;
}

export function addBuildingPlaces(buildings){
  const places = buildingPlaces(buildings?.features), byId = new Map(places.map(place => [place.id, place]));
  // MapLibre는 중첩 속성을 문자열로 반환할 수 있어 유일한 원본 건물에서 상세를 읽는다.
  const buildingKey = feature => {
    const p = feature?.properties;
    return p?.BUL_MAN_NO != null && p.road_address
      ? JSON.stringify([String(p.BUL_MAN_NO), p.road_address]) : null;
  };
  const originalByKey = new Map();
  for(const feature of buildings?.features || []){
    const key = buildingKey(feature);
    if(key) originalByKey.set(key, originalByKey.has(key) ? null : feature);
  }
  const addressIndex = buildingsByAddress(buildings?.features);
  const tenantsByAddress = new Map(), tenantIds = new Set();
  for(const feature of S.DATA.tenantRaw || []){
    const p = feature.properties || {}, key = buildingAddressKey(p.addr);
    if(!key || !p.name) continue;
    const identity = p.store_id || JSON.stringify([p.name, key, p.floor, p.sub]);
    if(tenantIds.has(identity)) continue;
    tenantIds.add(identity);
    const entries = tenantsByAddress.get(key) || [];
    entries.push(p); tenantsByAddress.set(key, entries);
  }
  const features = places.filter(place => ["원룸", "원룸 후보"].includes(place.kind) ||
    place.roomInfo?.name || place.nameInfo?.name)
    .map((place, order) => ({type:"Feature", properties:{place_id:place.id, name:place.name,
      label:place.label, addr:place.addr,
      kind:place.kind, evidence:place.evidence, order},
      geometry:{type:"Point", coordinates:place.c}}));

  const map = S.map;
  if(features.length){
    map.addSource("building-places", {type:"geojson", data:{type:"FeatureCollection", features}});
    map.addLayer({id:"building-place-dot", type:"circle", source:"building-places", minzoom:16,
      layout:{"circle-sort-key":["-", 0, ["get", "order"]]},
      paint:{"circle-radius":3.5, "circle-color":"#c4b5fd",
        "circle-stroke-color":"#151a25", "circle-stroke-width":1}});
    map.addLayer({id:"building-place-label", type:"symbol", source:"building-places", minzoom:17,
      layout:{"text-field":["get", "label"], "text-size":12,
        "text-offset":[0, 0.9], "text-anchor":"top", "text-allow-overlap":false,
        "text-padding":3, "symbol-sort-key":["get", "order"]},
      paint:{"text-color":"#e9ddff", "text-halo-color":"#151a25", "text-halo-width":1.5}});
  }

  // 열린 창의 건물을 한 번 더 누르면 닫는다(2026-11-17 사용자 요청).
  let popup = null, openId = null;
  const showDetail = (event, polygon=false) => {
    if(S.od?.picking || S.orthoValidation) return;
    // 건물 위의 CCTV·업체·다른 장소 표지를 클릭했다면 그 표지의 동작을 우선한다.
    if(polygon && event.point && map.queryRenderedFeatures?.(event.point).some(hit =>
      hit.layer?.id !== "bld-3d" && (["symbol", "circle"].includes(hit.layer?.type)
        || hit.layer?.id === "mk-3d"))) return;
    const feature = event.features?.[0];
    const detail = polygon ? buildingDetails(originalByKey.get(buildingKey(feature)) || feature)
      : byId.get(feature?.properties?.place_id);
    if(!detail) return;
    // 대표점 없는 폴리곤은 타일에 잘린 첫 꼭짓점을 위치 근거로 쓰지 않는다.
    const location = polygon && !detail.hasRepresentativePoint ? event.lngLat : detail.c;
    if(!location) return;
    const sameBuilding = popup && openId === detail.id;
    popup?.remove();
    if(sameBuilding) return;
    const key = buildingAddressKey(detail.addr);
    openId = detail.id;
    const opened = popup = new maplibregl.Popup({closeButton:true, maxWidth:"360px"})
      .setLngLat(location)
      .setDOMContent(buildingDetailContent(detail, tenantsByAddress.get(key) || [], {
        ambiguous:(addressIndex.get(key)?.length || 0) > 1,
        available:Array.isArray(S.DATA.tenantRaw),
      })).addTo(map);
    opened.on?.("close", () => { if(popup === opened){ popup = null; openId = null; } });
  };
  for(const id of ["bld-3d", ...(features.length ? ["building-place-dot", "building-place-label"] : [])]){
    map.on("click", id, event => showDetail(event, id === "bld-3d"));
    map.on("mouseenter", id, () => { map.getCanvas().style.cursor = "pointer"; });
    map.on("mouseleave", id, () => { map.getCanvas().style.cursor = ""; });
  }
  map.on("remove", () => popup?.remove());
}
