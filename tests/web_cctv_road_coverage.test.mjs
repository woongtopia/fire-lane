/* 합성 거리 경계와 실제 발행 도로를 사용한다. 촬영 화각·현장 시야를 검증하는 검사는 아니다. */
import assert from "node:assert/strict";
import {readFileSync} from "node:fs";
import test from "node:test";
import {clipRoadsToCctvRadius} from "../web/js/ui/cctv-road-coverage.js";

const scale = 111320;
const fromMeters = ([x,y],center=[0,0]) =>
  [center[0]+x/(scale*Math.cos(center[1]*Math.PI/180)),center[1]+y/scale];
const toMeters = ([lng,lat],center=[0,0]) =>
  [(lng-center[0])*scale*Math.cos(center[1]*Math.PI/180),(lat-center[1])*scale];
const road = (points,properties={seg_uid:"synthetic-road",road_name:"합성 도로"},center=[0,0]) =>
  ({type:"Feature",properties,geometry:{type:"LineString",coordinates:points.map(point=>fromMeters(point,center))}});
const pieces = (collection,center=[0,0]) => collection.features.map(feature=>
  feature.geometry.coordinates.map(point=>toMeters(point,center)));
const close = (actual,expected,tolerance=1e-6) => {
  assert.equal(actual.length,expected.length);
  for(let i=0;i<actual.length;i++){
    if(Array.isArray(expected[i])) close(actual[i],expected[i],tolerance);
    else assert.ok(Math.abs(actual[i]-expected[i])<=tolerance,`${actual[i]} ≈ ${expected[i]}`);
  }
};
const lengthM = (line,center) => line.slice(1).reduce((sum,point,index)=>{
  const a=toMeters(line[index],center),b=toMeters(point,center);
  return sum+Math.hypot(b[0]-a[0],b[1]-a[1]);
},0);

test("양 끝점이 반경 밖인 긴 도로도 원 교차점에서 자르고 CCTV 설치 위도로 축척을 정한다",()=>{
  for(const center of [[0,0],[126.915051,35.15459]]){
    const feature=road([[-100,15],[100,15]],undefined,center);
    const result=clipRoadsToCctvRadius([feature],center,25);
    close(pieces(result,center),[[[-20,15],[20,15]]]);
    assert.ok(lengthM(result.features[0].geometry.coordinates,center)<lengthM(feature.geometry.coordinates,center));
  }
});

test("반경 안의 꺾인 경로 꼭짓점과 진행 방향을 보존하고 입력·속성 객체를 바꾸지 않는다",()=>{
  const feature=road([[-40,0],[-10,0],[-10,10],[0,10],[0,40]],
    {seg_uid:"bent-road",road_name:"제봉로222번길",status:"unknown"});
  const before=JSON.stringify(feature);
  const result=clipRoadsToCctvRadius([feature],[0,0],25);
  close(pieces(result),[[[-25,0],[-10,0],[-10,10],[0,10],[0,25]]]);
  assert.deepEqual(result.features[0].properties,feature.properties);
  assert.notEqual(result.features[0].properties,feature.properties);
  result.features[0].properties.road_name="표시용 이름";
  result.features[0].geometry.coordinates[1][0]=0;
  assert.equal(JSON.stringify(feature),before);
});

test("원을 나갔다 다시 들어오는 경로는 떨어진 조각으로 반환하고 역방향에서도 순서를 유지한다",()=>{
  const points=[[-40,0],[0,0],[40,0],[40,40],[0,40],[0,0],[0,-40]];
  const expected=[[[-25,0],[0,0],[25,0]],[[0,25],[0,0],[0,-25]]];
  close(pieces(clipRoadsToCctvRadius([road(points)],[0,0],25)),expected);
  close(pieces(clipRoadsToCctvRadius([road([...points].reverse())],[0,0],25)),
    [...expected].reverse().map(piece=>[...piece].reverse()));
});

test("별개의 도로와 같은 ID의 재통과도 합치지 않고 각 원본 속성과 순서를 유지한다",()=>{
  const features=[road([[-40,0],[40,0]],{seg_uid:"same",road_name:"제봉로222번길"}),
    road([[0,40],[0,-40]],{seg_uid:"next",road_name:"제봉로212번길"}),
    road([[40,0],[-40,0]],{seg_uid:"same",road_name:"제봉로222번길"})];
  const result=clipRoadsToCctvRadius(features,[0,0],25);
  assert.deepEqual(result.features.map(feature=>feature.properties),features.map(feature=>feature.properties));
  close(pieces(result),[[[-25,0],[25,0]],[[0,25],[0,-25]],[[25,0],[-25,0]]]);
});

test("경계 안의 선은 포함하지만 접점·밖의 선·길이 없는 선분은 제외한다",()=>{
  const features=[road([[-25,0],[0,0],[0,0],[25,0]]),
    road([[-40,25],[40,25]]),road([[-40,26],[40,26]]),road([[0,0],[0,0]]),
    road([[-40,0],[-25,0]]),road([[25,0],[40,0]])];
  close(pieces(clipRoadsToCctvRadius(features,[0,0],25)),[[[-25,0],[0,0],[25,0]]]);
  close(pieces(clipRoadsToCctvRadius([road([[-40,0],[-40,0],[0,0],[0,0],[40,0]])],[0,0],25)),
    [[[-25,0],[0,0],[25,0]]]);
});

test("유효하지 않은 입력과 반경은 빈 컬렉션이며 잘못된 도로를 건너뛴다",()=>{
  const valid=road([[-10,0],[10,0]]),empty={type:"FeatureCollection",features:[]};
  for(const coordinates of [null,[],[0],[0,0,0],[NaN,0],[0,Infinity],[181,0],[0,91],["0",0]])
    assert.deepEqual(clipRoadsToCctvRadius([valid],coordinates,25),empty);
  for(const radius of [undefined,null,0,-1,NaN,Infinity,"25"])
    assert.deepEqual(clipRoadsToCctvRadius([valid],[0,0],radius),empty);
  for(const features of [undefined,null,{},"roads"])
    assert.deepEqual(clipRoadsToCctvRadius(features,[0,0],25),empty);
  const invalid=[null,{}, {geometry:{type:"Point",coordinates:[0,0]}},
    {geometry:{type:"LineString",coordinates:[[0,0]]}},
    {geometry:{type:"LineString",coordinates:[[0,0],["0",0]]}}];
  assert.deepEqual(clipRoadsToCctvRadius(invalid,[0,0],25),empty);
  assert.equal(clipRoadsToCctvRadius([...invalid,valid],[0,0],25).features.length,1);
});

test("실제 제봉로212번길 CCTV는 인접한 212·222번길 중 25m 안의 부분만 반환한다",()=>{
  const read=path=>JSON.parse(readFileSync(new URL(`../web/data/${path}`,import.meta.url),"utf8"));
  const cameras=read("cctv.geojson").features,segments=read("segments.geojson").features;
  const camera=cameras.find(feature=>feature.properties.cctv_site_id==="CCTV-044f6e95550e5510a4b988b20abdff8f");
  assert.equal(camera.properties.소재지도로명주소,"동구 제봉로212번길 2");
  const coordinates=camera.geometry.coordinates;
  const ids=["DM-192213-284293-5ICV","DM-192283-284240-CYSW"];
  const features=ids.map(id=>segments.find(feature=>feature.properties.seg_uid===id));
  assert.ok(features.every(Boolean));
  const before=JSON.stringify(features),result=clipRoadsToCctvRadius(features,coordinates,25);
  assert.deepEqual(result.features.map(feature=>feature.properties.seg_uid),ids);
  assert.deepEqual(result.features.map(feature=>feature.properties.road_name),["제봉로222번길","제봉로212번길"]);
  for(let i=0;i<features.length;i++){
    const clipped=result.features[i].geometry.coordinates,original=features[i].geometry.coordinates;
    assert.ok(lengthM(clipped,coordinates)>0);
    assert.ok(lengthM(clipped,coordinates)<lengthM(original,coordinates),"가까운 도로 전체를 촬영 범위로 표시하지 않는다");
    for(const point of clipped) assert.ok(Math.hypot(...toMeters(point,coordinates))<=25+1e-6);
    const boundary=i===0 ? clipped[0] : clipped.at(-1);
    assert.ok(Math.abs(Math.hypot(...toMeters(boundary,coordinates))-25)<1e-6,"원 경계에 교차점을 추가한다");
  }
  assert.equal(JSON.stringify(features),before);
});

test("같은 도로를 양쪽으로 찍는 CCTV는 고른 촬영 방위의 앞쪽 구간만 남긴다",async()=>{
  const {clipRoadToCctvBearing}=await import("../web/js/ui/cctv-road-coverage.js");
  for(const center of [[0,0],[126.926428,35.148349]]){
    const feature=road([[2,-50],[2,-10],[2,30],[2,80]],undefined,center);
    close(pieces(clipRoadToCctvBearing(feature,center,0),center),[[[2,0],[2,30],[2,80]]],1e-4);
    close(pieces(clipRoadToCctvBearing(feature,center,180),center),[[[2,-50],[2,-10],[2,0]]],1e-4);
    assert.deepEqual(clipRoadToCctvBearing(feature,center,0).features[0].properties,feature.properties);
    // 도로와 나란한 방위에는 앞쪽 구간이 없다. 호출한 쪽이 도로 전체 표시로 되돌린다.
    assert.equal(clipRoadToCctvBearing(feature,center,270).features.length,0);
  }
  // 굽은 도로가 경계를 나갔다 다시 들어오면 조각끼리 직선으로 잇지 않는다.
  close(pieces(clipRoadToCctvBearing(road([[-20,10],[0,-10],[20,10]]),[0,0],0)),[[[-20,10],[-10,0]],[[10,0],[20,10]]],1e-4);
  for(const [value,origin,bearing] of [[null,[0,0],0],[road([[0,0],[0,10]]),null,0],[road([[0,0],[0,10]]),[0,0],360],
    [road([[0,0],[0,10]]),[0,0],null],[{type:"Feature",properties:{},geometry:{type:"Point",coordinates:[0,0]}},[0,0],0]])
    assert.equal(clipRoadToCctvBearing(value,origin,bearing).features.length,0);
});
