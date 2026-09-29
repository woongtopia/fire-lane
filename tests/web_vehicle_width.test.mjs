import assert from "node:assert/strict";
import test from "node:test";
import {estimateVehicleCorridor, summarizeVehicleProfile} from "../web/js/vehicle-width.js";

const sample = (width_mm,model="시험 모델") => ({model,width_mm,
  source_url:"https://manufacturer.example/specification",
  source_title:"검사용 제원 출처",width_basis:"manufacturer_overall_unspecified"});
const profile = (...widths) => ({id:"test-profile",samples:widths.map((w,i)=>sample(w,"시험 모델 "+i))});
const args = extra => ({roadWidthM:4,profile:profile(1800,1900,2000),
  wallGapM:0.1,lateralAllowanceM:0.2,assumptionsConfirmed:true,...extra});
const assertEmpty = result => {
  assert.equal(result.width_min_m,null);
  assert.equal(result.width_max_m,null);
  assert.equal(result.representative_m,null);
  assert.equal(result.color,null);
};

test("profile summary uses sample extremes and a median without mutating input",() => {
  const odd=profile(2000,1800,1900), before=structuredClone(odd);
  assert.deepEqual(summarizeVehicleProfile(odd),{
    min_m:1.8,max_m:2,representative_m:1.9,sample_count:3,
  });
  assert.deepEqual(odd,before);
  assert.equal(summarizeVehicleProfile(profile(1800,1900)).representative_m,1.85);
  assert.deepEqual(summarizeVehicleProfile(profile(1860,1860)),{
    min_m:1.86,max_m:1.86,representative_m:1.86,sample_count:2,
  });
});
test("missing or malformed source data is rejected rather than quietly dropping a sample",() => {
  for(const extra of [
    {model:""}, {width_mm:0}, {width_mm:-1}, {width_mm:Infinity}, {width_mm:"1800"}, {width_mm:true},
    {source_title:" "}, {source_url:""}, {source_url:"not a url"}, {source_url:42},
    {source_url:"file:///local/spec.pdf"}, {source_url:"javascript:alert(1)"},
    {source_url:"https://user:password@manufacturer.example/spec"}, {width_basis:null},
  ]){
    const bad={samples:[sample(1800),{...sample(2000),...extra}]};
    assert.throws(()=>summarizeVehicleProfile(bad));
    const result=estimateVehicleCorridor(args({profile:bad}));
    assert.equal(result.reason_code,"invalid_profile");
    assertEmpty(result);
  }
  for(const bad of [{}, {samples:[]}, {samples:[null]}, {samples:new Array(1)}])
    assert.throws(()=>summarizeVehicleProfile(bad));
});
test("the wider vehicle produces the smaller corridor and the representative uses the median",() => {
  const input=args(), before=structuredClone(input);
  const result=estimateVehicleCorridor(input);
  assert.equal(result.status,"estimated");
  assert.equal(result.width_min_m,1.7);
  assert.equal(result.width_max_m,1.9);
  assert.equal(result.representative_m,1.8);
  assert.equal(result.sample_count,3);
  assert.equal(result.color,null);
  assert.deepEqual(input,before);
});
test("empty widths never become implicit zero, while explicit zero gaps are allowed",() => {
  for(const field of ["roadWidthM","wallGapM","lateralAllowanceM"]){
    for(const value of [null,undefined,""]){
      const result=estimateVehicleCorridor(args({[field]:value}));
      assert.equal(result.status,"input_required");
      assertEmpty(result);
    }
  }
  const zero=estimateVehicleCorridor(args({wallGapM:0,lateralAllowanceM:0}));
  assert.equal(zero.status,"estimated");
  assert.equal(zero.width_min_m,2);
  assert.equal(zero.width_max_m,2.2);
});
test("zero residual width is valid arithmetic but still has no traffic verdict",() => {
  const result=estimateVehicleCorridor(args({roadWidthM:2.5,profile:profile(2000),
    wallGapM:0.2,lateralAllowanceM:0.3}));
  assert.equal(result.status,"estimated");
  assert.equal(result.width_min_m,0);
  assert.equal(result.width_max_m,0);
  assert.equal(result.representative_m,0);
  assert.equal(result.color,null);
  const decimal=estimateVehicleCorridor(args({roadWidthM:3,profile:profile(2200),
    wallGapM:0.8,lateralAllowanceM:0}));
  assert.equal(decimal.width_min_m,0);
});
test("one sample that cannot fit invalidates the whole range without clamping it to zero",() => {
  const result=estimateVehicleCorridor(args({roadWidthM:1.99,profile:profile(1800,2000),
    wallGapM:0,lateralAllowanceM:0}));
  assert.equal(result.reason_code,"vehicle_does_not_fit");
  assert.equal(result.status,"invalid");
  assertEmpty(result);
});
test("negative, infinite, boolean, and string dimensions are not coerced to numbers",() => {
  for(const field of ["roadWidthM","wallGapM","lateralAllowanceM"]){
    for(const value of [-0.1,Infinity,NaN,true,false,"2","0"," "]){
      const result=estimateVehicleCorridor(args({[field]:value}));
      assert.equal(result.status,"invalid");
      assertEmpty(result);
    }
  }
  assertEmpty(estimateVehicleCorridor(args({roadWidthM:0})));
  assertEmpty(estimateVehicleCorridor(args({roadWidthM:Number.MAX_VALUE})));
});
test("only an explicit boolean true confirms the restricted parking assumptions",() => {
  for(const value of [undefined,null,false,"true",1]){
    const result=estimateVehicleCorridor(args({assumptionsConfirmed:value}));
    assert.equal(result.status,"assumptions_required");
    assertEmpty(result);
  }
  assert.equal(estimateVehicleCorridor(args()).status,"estimated");
});
test("absent profile or omitted arguments produce a clear missing-input state",() => {
  for(const value of [null,undefined,""]){
    const result=estimateVehicleCorridor(args({profile:value}));
    assert.equal(result.reason_code,"missing_profile");
    assertEmpty(result);
  }
  assert.equal(estimateVehicleCorridor().status,"input_required");
});

test("malformed argument containers fail clearly without throwing",() => {
  for(const value of [null,false,5,"",[]]){
    const result=estimateVehicleCorridor(value);
    assert.equal(result.reason_code,"invalid_input");
    assertEmpty(result);
  }
});