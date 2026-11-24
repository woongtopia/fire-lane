import assert from "node:assert/strict";
import {readFileSync} from "node:fs";
import {tmpdir} from "node:os";
import {Readable} from "node:stream";
import {spawnSync} from "node:child_process";
import {fileURLToPath} from "node:url";
import test from "node:test";
import {estimatePhotoWidth,readJsonInput,MAX_INPUT_BYTES} from "../tools/estimate_photo_width.mjs";
import {CITYSCAPES_CLASSES,decodeSegmentationPreview} from "../web/js/segmentation-preview.js";
import {estimateRoadMinimum} from "../web/js/road-minimum.js";

const cli = new URL("../tools/estimate_photo_width.mjs",import.meta.url);
// Synthetic masks for the unit cases; recorded simulation fixtures are loaded separately below.
const labels = () => new Uint8Array(40*40).fill(2);
const paint = (pixels,x0,y0,x1,y1,label=0) => {
  for(let y=y0;y<y1;y++) pixels.fill(label,y*40+x0,y*40+x1);
  return pixels;
};
const road = () => paint(labels(),4,4,36,36);
function preview(pixels=road()){
  const runs=[];
  for(const label of pixels){
    if(runs.at(-1)?.[0]===label) runs.at(-1)[1]++;
    else runs.push([label,1]);
  }
  return {
    schema:"firelane.segmentation-preview.v1",
    source:{sha256:"A".repeat(64),width:400,height:400},
    model:{id:"nvidia/segformer-b0-finetuned-cityscapes-1024-1024",
      revision:"a8df754056355c08d3d8c9c4f5b5988e4bd2f676",
      weights_sha256:"1ed65f56d8c76fc7e11988ed5b7b4302e1c78706ea86583a54c1c9e07133c1d5",
      input_width:512,input_height:512,device:"cpu",weights_provenance:"synthetic contract test"},
    mask:{width:40,height:40,runs},labels:CITYSCAPES_CLASSES.map(item=>item.name),
    inference_seconds:0.1,width_m:null,passability:null,
  };
}
const input = (pixels=road(),width=6) => ({preview:preview(pixels),reference_width_m:width});
const runCli = (text,args=[]) => spawnSync(process.execPath,[fileURLToPath(cli),...args],
  {input:text,encoding:"utf8",cwd:tmpdir(),timeout:10000});

function assertDraftContract(result){
  assert.equal(result.schema,"firelane.photo-width.v2");
  assert.equal(result.method,"connected-road-minimum-v1");
  assert.equal(result.human_confirmed,false);
  assert.equal(result.review_required,true);
  assert.equal(result.whole_road_minimum_width_m,null);
  assert.equal(result.passability,null);
  assert.ok(result.reason.length>0);
  for(const name of ["mask","model","labels","lines","roi","filename","path","photo"])
    assert.equal(Object.hasOwn(result,name),false,name);
}

test("backend adapter returns the complete-corridor minimum without DOM or mask payload",()=>{
  const request=input(),before=structuredClone(request),result=estimatePhotoWidth(request);
  assertDraftContract(result);
  assert.equal(result.status,"estimated");assert.equal(result.width_m,6);
  assert.equal(result.ratio,1);assert.ok(result.scan.rows_checked>7);
  assert.equal(result.measurement_kind,"image_roi_minimum");
  assert.equal(result.selection_policy,"widest_complete_corridor");
  assert.deepEqual(result.source,{sha256:"a".repeat(64),width:400,height:400});
  assert.deepEqual(request,before);
  request.preview.source.width=10;
  assert.equal(result.source.width,400);
});

test("pipeline uses the dense corridor minimum instead of the previous centre row",()=>{
  const pixels=paint(paint(road(),4,18,12,22,13),4,25,20,26,13);
  const request=input(pixels),result=estimatePhotoWidth(request);
  const minimum=estimateRoadMinimum(decodeSegmentationPreview(request.preview),6);
  assert.equal(result.width_m,3);
  assert.ok(result.width_m<4.5); // The prior central-row result was 4.5 m.
  assert.equal(result.width_m,minimum.width_m);
  assertDraftContract(result);
});

test("the same pixels scale with reference width without changing line or ratio",()=>{
  const pixels=paint(road(),4,18,12,22,13);
  const first=estimatePhotoWidth(input(pixels,4)),second=estimatePhotoWidth(input(pixels,8));
  assert.equal(second.width_m,first.width_m*2);
  assert.deepEqual(second.bottleneck,first.bottleneck);
  assert.equal(second.ratio,first.ratio);
});

test("missing reference remains unavailable with no invented metric width",()=>{
  for(const reference of [null,undefined]){
    const request=input();request.reference_width_m=reference;
    const result=estimatePhotoWidth(request);
    assert.equal(result.status,"unavailable");assert.equal(result.width_m,null);
    assert.equal(result.reference_width_m,null);assert.equal(result.ratio,1);
    assert.match(result.reason,/기준 도로 폭/);assertDraftContract(result);
  }
});

test("nonnumeric, nonpositive and nonfinite reference widths are rejected without coercion",()=>{
  for(const width of ["6","",0,-1,NaN,Infinity,-Infinity,true,[],{}])
    assert.throws(()=>estimatePhotoWidth(input(road(),width)),/reference_width_m/);
  for(const request of [null,[],"{}",6])
    assert.throws(()=>estimatePhotoWidth(request),/object/);
});

test("no road and clipped boundaries return unavailable instead of zero",()=>{
  for(const pixels of [labels(),paint(labels(),0,0,40,40)]){
    const result=estimatePhotoWidth(input(pixels));
    assert.equal(result.status,"unavailable");assert.equal(result.width_m,null);
    assert.equal(result.bottleneck,null);assert.equal(result.ratio,null);
    assertDraftContract(result);
  }
});

test("a choice of side gaps returns reviewable pixel evidence without a metric width",()=>{
  const result=estimatePhotoWidth(input(paint(road(),17,12,25,30,13)));
  assert.equal(result.status,"unavailable");
  assert.equal(result.width_m,null);
  assert.equal(result.reference_width_m,6);
  // The 32-pixel road has gaps of 13 and 11 pixels on this mask.
  assert.equal(result.ratio,13/32);
  assert.equal(result.bottleneck.ratio,result.ratio);
  assert.match(result.reason,/옆 통로/);
  assertDraftContract(result);
});

for(const [scene,previousWidth] of [["g2",2.181],["g7",3.438]]){
  test(`recorded simulation ${scene.toUpperCase()} retains the side bottleneck without a publishable width`,()=>{
    const fixture=JSON.parse(readFileSync(new URL(`fixtures/road-minimum-${scene}.json`,import.meta.url),"utf8"));
    // Use the fixture's geometry, original scale and road/non-road pixels
    // with the test preview envelope. No inference or source photo is needed.
    const raw=preview();
    Object.assign(raw.source,fixture.source);
    raw.mask=fixture.mask;
    const result=estimatePhotoWidth({preview:raw,reference_width_m:fixture.reference_width_m});
    assert.equal(result.status,"unavailable");
    assert.equal(result.width_m,null);
    assertDraftContract(result);
    assert.equal(result.ratio,result.bottleneck.ratio);
    // Former PR result, rounded to three decimals in the experiment record.
    assert.equal(Number((result.ratio*fixture.reference_width_m).toFixed(3)),previousWidth);
  });
}

test("strict preview validation runs before any width can be returned",()=>{
  for(const change of [raw=>{raw.source.sha256="bad";},raw=>{raw.model.revision="other";},
    raw=>{raw.mask.runs=[[0,1601]];},raw=>{raw.width_m=3;},
    raw=>{raw.source.height=800;},raw=>{raw.labels[0]="pavement";}]){
    const request=input();change(request.preview);
    assert.throws(()=>estimatePhotoWidth(request));
  }
});

test("stdin reader enforces byte counts across chunks and never echoes malformed input",async()=>{
  assert.equal(MAX_INPUT_BYTES,16*1024*1024);
  const json=JSON.stringify({value:"도로"});
  const bytes=Buffer.from(json);
  assert.deepEqual(await readJsonInput(Readable.from([bytes.subarray(0,5),bytes.subarray(5)]),bytes.length),
    {value:"도로"});
  await assert.rejects(readJsonInput(Readable.from([bytes]),bytes.length-1),/byte limit/);
  await assert.rejects(readJsonInput(Readable.from(["private-photo.jpg"])),error=>
    /valid JSON/.test(error.message)&&!error.message.includes("private-photo"));
  await assert.rejects(readJsonInput(Readable.from([])),/valid JSON/);
});

test("CLI accepts stdin outside the repository and writes exactly one compact contract record",()=>{
  const result=runCli(JSON.stringify(input()));
  assert.equal(result.error,undefined);assert.equal(result.status,0,result.stderr);
  assert.equal(result.stderr,"");assert.equal(result.stdout.trim().split("\n").length,1);
  assert.deepEqual(JSON.parse(result.stdout),estimatePhotoWidth(input()));
});

test("CLI input errors exit unsuccessfully with no partial result on stdout",()=>{
  for(const text of ["", "not-json", JSON.stringify(input(road(),"6")), JSON.stringify({preview:{}})]){
    const result=runCli(text);
    assert.equal(result.status,1);assert.equal(result.stdout,"");
    assert.match(result.stderr,/^photo_width_failed:/);
  }
  const result=runCli(JSON.stringify(input()),["unexpected"]);
  assert.equal(result.status,1);assert.equal(result.stdout,"");
});

test("importing the adapter never reads stdin or writes a result",()=>{
  const result=spawnSync(process.execPath,["--input-type=module","--eval",`await import(${JSON.stringify(cli.href)})`],
    {encoding:"utf8",cwd:tmpdir(),input:"not-json",timeout:10000});
  assert.equal(result.status,0,result.stderr);assert.equal(result.stdout,"");assert.equal(result.stderr,"");
});

test("published contract keeps the adapter fields and mandatory unconfirmed semantics",()=>{
  const schema=JSON.parse(readFileSync(new URL("../src/contracts/photo_width.schema.json",import.meta.url),"utf8"));
  const result=estimatePhotoWidth(input());
  assert.deepEqual([...schema.required].sort(),Object.keys(result).sort());
  assert.deepEqual(Object.keys(schema.properties).sort(),Object.keys(result).sort());
  assert.equal(schema.additionalProperties,false);
  for(const key of ["schema","method","human_confirmed","review_required","whole_road_minimum_width_m","passability"])
    assert.equal(schema.properties[key].const,result[key]);
  assert.deepEqual(schema.properties.status.enum,["estimated","unavailable"]);
  assert.deepEqual(schema.allOf[0].else.properties.width_m,{const:null});
  assert.equal(schema.allOf[0].then.properties.bottleneck.$ref,"#/$defs/bottleneck");
  assert.deepEqual(schema.properties.source.required,["sha256","width","height"]);
});
