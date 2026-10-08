/* 공통 마커 클릭 확장과 실제 데모 사진 목록의 지점 연결을 확인한다. */
import assert from "node:assert/strict";
import {readFileSync} from "node:fs";
import test from "node:test";
import vm from "node:vm";

const read = path => readFileSync(new URL(`../web/${path}`,import.meta.url),"utf8");
globalThis.CONFIG = vm.runInNewContext(read("config.js")+"\nCONFIG;");
const {S} = await import("../web/js/state.js");
const {bindMarkerPopups} = await import("../web/js/layers/markers.js");
const manifest = JSON.parse(read("demo-photo-sites.json"));

test("실제 사진 목록은 고유한 CCTV 설치 지점과 파일명에 연결된다",() => {
  const ids = new Set(JSON.parse(read("data/cctv.geojson")).features.map(f => f.properties.cctv_site_id));
  const names = new Set();
  assert.equal(manifest.groups.length,3);
  assert.deepEqual(manifest.groups.map(group => group.photos.length),[2,4,1]);
  for(const group of manifest.groups){
    assert.ok(ids.has(group.siteId),group.label);
    assert.equal(new Set(group.photos.map(photo => photo.label)).size,group.photos.length,
      "같은 지점의 같은 제목은 대표 사진 한 장만 제공한다");
    for(const photo of group.photos){
      assert.ok(!names.has(photo.filename),"중복 파일명을 조용히 선택하지 않는다");
      names.add(photo.filename);
      assert.match(photo.filename,/^[^/\\]+\.JPG$/);
      assert.match(photo.capturedAt,/^\d{4}-\d{2}-\d{2}$/);
    }
  }
  assert.equal(names.size,7);
});

test("사진 확장은 CCTV 표지판·3D 마커 모두 받고 기본/미등록 팝업을 보존한다",() => {
  const events = new Map(), popups = [];
  S.map = {on:(type,layer,fn) => events.set(`${type}:${layer}`,fn)};
  globalThis.maplibregl = {Popup:class {
    setLngLat(){return this;}
    setHTML(html){this.html=html;return this;}
    addTo(){popups.push(this.html);return this;}
  }};
  const seen=[];
  bindMarkerPopups({onMarkerClick:ctx => {
    seen.push(ctx);
    return ctx.spec?.id === "m-cctv" && ctx.properties.cctv_site_id === manifest.groups[0].siteId;
  }});
  const fire = (layer,properties) => events.get(`click:${layer}`)({features:[{properties}],lngLat:{lng:126.92,lat:35.15}});
  fire("m-cctv-sign",{cctv_site_id:manifest.groups[0].siteId});
  fire("mk-3d",{kind:"m-cctv",cctv_site_id:manifest.groups[0].siteId});
  assert.equal(seen.length,2);
  assert.equal(popups.length,0,"사진 모달과 기본 팝업을 겹치지 않는다");
  fire("m-cctv-sign",{카메라대수:3});
  fire("m-hyd-sign",{시설번호:"H-1"});
  assert.equal(popups.length,2);
  bindMarkerPopups();
  fire("m-cctv-sign",{cctv_site_id:manifest.groups[0].siteId,카메라대수:3});
  assert.equal(popups.length,3,"확장이 없는 원본 GIS는 기존 팝업 사용");
});
