import assert from "node:assert/strict";
import {readFileSync} from "node:fs";
import test from "node:test";
import {deriveRoadDirections} from "../scene3d/cctv/road-directions.js";
import {createRouteDirectionMatcher} from "../web/js/route-cctv-directions.js";

const point = (east, north) => [127 + east / 100000, 35 + north / 100000];
const start = point(0, 0);
const feature = (id, ...coordinates) => ({type:"Feature", properties:{seg_uid:id},
  geometry:{type:"LineString", coordinates}});
const route = (...features) => ({ok:true, features});
const match = (path, bearing, extra = {}) => createRouteDirectionMatcher(path, start)({
  siteId:"cctv", siteCoordinates:start, roadId:"road",
  photo:{viewBearingDeg:bearing, viewBearingBasis:"검수한 사진 방위", ...extra},
});
const actual = path => JSON.parse(readFileSync(new URL(path, import.meta.url)));

test("같은 도로의 실제 경로 구간이 촬영 방향 앞에 있으면 주행 방향이 반대여도 포함한다", () => {
  const east = point(24, 0), west = point(-24, 0);
  for (const coords of [[start, east], [east, start]]) {
    assert.equal(match(route(feature("road", ...coords)), 90), true);
    assert.equal(match(route(feature("road", ...coords)), 270), false);
  }
  const both = route(feature("road", west, east));
  assert.equal(match(both, 90), true);
  assert.equal(match(both, 270), true);
  assert.equal(match(route(feature("other", west, east)), 90), false);
});

test("같은 부모 도로도 목적지 150m 안에서 통과하는 부분과 분할표로만 연결한다", () => {
  const split = route(feature("piece", point(-20, 0), start));
  split.splitParents = {piece:"road"};
  assert.equal(match(split, 270), true);
  assert.equal(match(split, 90), false);
  // 반경 밖에서 같은 도로가 돌아와 설치점 동쪽을 지나도 근처 구간은 전부 서쪽이다.
  const bend = feature("road", point(-10,0), point(-10,250), point(50,250));
  assert.equal(match(route(bend), 270), true);
  assert.equal(match(route(bend), 90), false);
  assert.equal(match(route(feature("road", point(180,0), point(270,0))), 90), false);
  const untrusted = feature("piece", start, point(10,0));
  untrusted.properties.parent_seg_uid = "road";
  assert.equal(match(route(untrusted), 90), false);
});

test("카메라 위치·경계의 점 접촉과 도로가 확인되지 않은 360도·모호한 근거는 제외한다", () => {
  const path = route(feature("road", point(0,-10), point(0,10)));
  assert.equal(match(path, 90), false);
  assert.equal(match(route(feature("road", start, start)), 0), false);
  assert.equal(match(path, 0, {captureCoordinates:point(0,15)}), false);
  assert.equal(match(path, 0, {captureCoordinates:point(0,5)}), true);
  assert.equal(match(path, 360), false);
  assert.equal(match(path, 0, {viewBearingBasis:null}), false);
  assert.equal(match(path, 0, {shared:true, sourcePhotoRef:"original", version:2}), false);
  assert.equal(match({...path, ok:false}, 0), false);
});

test("3D 사진이 오기 전에도 같은 GIS 지점·원천 순번·도로로 매핑한 촬영 방향만 인정한다", () => {
  const matches = createRouteDirectionMatcher(route(feature("road", start, point(12,0))), start);
  const check = (direction, more = {}) => matches({siteId:"cctv", siteCoordinates:start, sourceFeatureIndex:4,
    roadId:"road", captureItem:{camera_id:"cctv", direction_id:direction, road_segment_id:"road", ...more}});
  assert.equal(check("gis-cctv-site-4:road:east"), true);
  assert.equal(check("gis-cctv-site-4:road:west"), false);
  for (const invalid of ["gis-cctv-site-5:road:east", "gis-cctv-site-4:other:east", "example-east",
    "gis-cctv-site-4:cardinal:east", "gis-cctv-site-4:road:east:branch-a"]) {
    assert.equal(check(invalid), false);
  }
  assert.equal(check("gis-cctv-site-4:road:east", {camera_id:"other"}), false);
});

test("팀 CCTV의 안정 ID 방향은 같은 지점·도로만 연결하고 잘못된 순번·지점·방위는 거절한다", () => {
  const siteId="CCTV-b2353ec753b15bbb98ab7609644b2641";
  const matches=createRouteDirectionMatcher(route(feature("road",start,point(12,0))),start);
  const check=(direction,more={})=>matches({siteId,siteCoordinates:start,sourceFeatureIndex:104,roadId:"road",
    captureItem:{camera_id:siteId,road_segment_id:"road",direction_id:direction,...more}});
  assert.equal(check(`${siteId}:road:east`),true);
  assert.equal(check(`${siteId}:road:west`),false);
  for(const invalid of ["CCTV-"+"f".repeat(32)+":road:east",`${siteId}:other:east`,`${siteId}:cardinal:east`,
    `${siteId}:road:east:branch-a`,"gis-cctv-site-103:road:east"]){
    assert.equal(check(invalid),false,invalid);
  }
  assert.equal(check(`${siteId}:road:east`,{camera_id:"CCTV-"+"f".repeat(32)}),false);
  assert.equal(check(`${siteId}:road:east`,{road_segment_id:"other"}),false);
});

test("현장 사진 18장과 실제 GCTV 4지점 13방향을 GIS 도로 자료에 연결한다", () => {
  const roadMap = new Map(actual("../web/data/segments.geojson").features.map(r => [r.properties.seg_uid, r]));
  const groups = actual("../web/demo-photo-sites.json").groups;
  const links = new Map(actual("../web/demo-road-photos.json").associations.map(a => [a.photo_url, a.road_id]));
  let photos = 0;
  for (const group of groups) {
    for (const photo of group.photos) {
      const roadId = links.get(photo.url);
      const matches = createRouteDirectionMatcher(route(roadMap.get(roadId)), group.coordinates);
      assert.equal(matches({siteId:group.siteId, siteCoordinates:group.coordinates, photo, roadId}), true, photo.filename);
      photos++;
    }
  }
  assert.equal(photos, 18);

  const cameras = actual("../scene3d/cctv/generated/cameras.json").cameras;
  const directions = deriveRoadDirections(cameras, actual("../scene3d/gis/generated/site.json"));
  const gis = actual("../web/data/cctv.geojson").features;
  const linked = new Set();
  for (const camera of cameras) {
    const index = camera.source_feature_index, siteId = gis[index].properties.cctv_site_id;
    for (const direction of directions.get(camera.id).directions) {
      const roadId = direction.source_road_ids[0], coordinates = gis[index].geometry.coordinates;
      const matches = createRouteDirectionMatcher(route(roadMap.get(roadId)), coordinates);
      assert.equal(matches({siteId, siteCoordinates:coordinates, sourceFeatureIndex:index, roadId,
        captureItem:{camera_id:siteId, direction_id:direction.id, road_segment_id:roadId}}), true, direction.id);
      linked.add(direction.id);
    }
  }
  assert.equal(linked.size, 13);
  // 실제 서북쪽을 보는 방향. 'west' 표기에 가상의 90도 화각을 씌우면 이 구간을 놓친다.
  assert.ok(linked.has("gis-cctv-site-52:DM-193296-283454-GO22:west"));
});

test("로컬 등록 사진은 원본 참조 없이도 자기 파일에 기록한 방향으로 대조한다(§434)", () => {
  const path = route(feature("road", start, point(24, 0))), sha = "b".repeat(64);
  const local = {shared:true, local:true, sha256:sha, viewBearingSha256:sha};
  assert.equal(match(path, 90, local), true);
  assert.equal(match(path, 270, local), false, "경로를 등진 방향은 뺀다");
  assert.equal(match(path, 90, {...local, viewBearingSha256:"c".repeat(64)}), false, "방향을 기록한 파일과 현재 파일이 다르면 쓰지 않는다");
  assert.equal(match(path, 90, {...local, local:false}), false, "서버 사진은 기존처럼 원본 참조가 있어야 한다");
});
