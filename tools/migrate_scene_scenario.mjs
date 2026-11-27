/* 장면 지문이 다른 3D 저장 시나리오를 현재 장면 자료로 옮길 수 있는지 검사하고,
   통과하면 지문만 현재 값으로 바꾼 새 파일을 만든다. 원본 파일과 서버 저장본은 바꾸지 않는다.
   검사는 3D 통합 화면의 복원(restoreSceneState)과 같은 모듈을 쓴다. 날씨·시간대·시점처럼
   자료와 무관한 화면 설정은 3D 「파일 불러오기」가 지문과 함께 다시 검사한다.
   결과 파일을 3D에서 불러와 「서버에 저장」해야 새 시나리오가 생기며 3D의 지문 차단은 그대로다. */
import {createHash,randomUUID} from 'node:crypto';
import {lstat,mkdir,open,readFile,realpath,unlink} from 'node:fs/promises';
import {basename,dirname,relative,resolve} from 'node:path';
import {pathToFileURL} from 'node:url';
import {loadSceneReview,SCENE_VERSION_PATH} from './build_scene_version.mjs';
import {sceneFingerprint} from '../scene3d/integrated/scene-fingerprint.js';
import {readScenario,scenarioDocument,MAX_SCENARIO_BYTES} from '../scene3d/integrated/scenario-session.js';
import {virtualCameraView} from '../scene3d/integrated/virtual-camera-editor.js';
import {createTrialState} from '../scene3d/vehicles/playground/state.js';
import {createVirtualCameraState} from '../scene3d/cctv/virtual-camera-state.js';
import {createCctvFaultSimulation} from '../scene3d/cctv/fault-simulation.js';

export const MIGRATION_REPORT_FORMAT='firelane.scene3d-scenario-migration';
const FIELDS=['format','version','saved_at','placements','virtual_cameras','environment','view','faults','selection','panels'];
const sha256=bytes=>createHash('sha256').update(bytes).digest('hex');
const canonical=value=>JSON.stringify(value,(_key,item)=>item && typeof item==='object' && !Array.isArray(item)
  ? Object.fromEntries(Object.keys(item).sort().map(key=>[key,item[key]])) : item);

// 3D 복원은 첫 실패에서 멈춘다. 고칠 목록이 필요하므로 실패한 기록을 빼고 다시 검사해 모두 모은다.
function restoreFailures(prepare,values) {
  const failures=[];let rest=[...values];
  while(true) {
    const result=prepare(rest);
    if(result.ok)return {failures,result};
    const empty=prepare([]);
    if(!empty.ok) {
      // 기록과 무관한 실패(도로면 자체 등)는 기록을 빼도 풀리지 않는다.
      failures.push({record_id:null,code:empty.code,reason:empty.reason});
      return {failures,result:null};
    }
    let index=result.record_id===undefined ? -1 : rest.findIndex(item=>item?.id===result.record_id);
    if(index<0) {
      // 3D는 치수·ID 오류에 기록 ID를 붙이지 않는다. 앞에서부터 처음 실패하는 위치를 찾는다.
      let low=1,high=rest.length;
      while(low<high) {
        const middle=(low+high)>>1;
        if(prepare(rest.slice(0,middle)).ok)low=middle+1;else high=middle;
      }
      index=low-1;
    }
    failures.push({record_id:rest[index]?.id ?? null,index:values.indexOf(rest[index]),code:result.code,reason:result.reason});
    rest=rest.filter((_item,position)=>position!==index);
  }
}

/** 저장본의 배치·가상 CCTV·선택·결함이 현재 장면 자료에서 3D 복원 조건을 통과하는지 본다. */
export function checkScenarioOnScene(document,{site,profiles,cameras,roadSites}) {
  const roads=site.roads;
  const placements=restoreFailures(values=>createTrialState({site,profiles}).prepareRestore(values,{roads}),document.placements);
  const cameraState=()=>createVirtualCameraState({roads,firstNumber:cameras.length+1,sessionId:randomUUID(),
    bounds:site.bounds,buildings:site.buildings});
  const virtualCameras=restoreFailures(values=>cameraState().prepareRestore(values,{roads}),document.virtual_cameras);
  const directions=new Map();
  for(const camera of cameras)for(const direction of roadSites.get(camera.id)?.directions ?? [])directions.set(direction.id,camera.id);
  for(const record of virtualCameras.result?.records ?? []) {
    directions.set(virtualCameraView(record).roadSite.directions[0].id,record.id);
  }
  const selection=[],faults=[];
  const {direction_id:directionId,object_id:objectId}=document.selection;
  if(directionId!==null && !directions.has(directionId)) {
    selection.push({field:'direction_id',code:'UNKNOWN_DIRECTION',reason:'저장된 CCTV 방향이 현재 장면에 없습니다.'});
  }
  if(objectId!==null && !document.placements.some(record=>record?.id===objectId)) {
    selection.push({field:'object_id',code:'UNKNOWN_OBJECT',reason:'저장된 선택 객체가 없습니다.'});
  }
  const seen=new Set();
  const faultSimulation=createCctvFaultSimulation();
  for(const fault of document.faults) {
    let reason=null;
    if(!fault || directions.get(fault.direction_id)!==fault.site_id || seen.has(fault.direction_id)) {
      reason='저장된 CCTV 장애 설정이 현재 CCTV 방향과 맞지 않습니다.';
    } else {
      try{faultSimulation.set(fault.site_id,fault.direction_id,fault.mode);}
      catch(error){reason=error.message;}
    }
    if(reason)faults.push({direction_id:fault?.direction_id ?? null,code:'INVALID_FAULT',reason});
    else seen.add(fault.direction_id);
  }
  const part=(checked,failures)=>({ok:failures.length===0,checked,failures});
  const checks={
    placements:part(document.placements.length,placements.failures),
    virtual_cameras:part(document.virtual_cameras.length,virtualCameras.failures),
    selection:part(2,selection),
    faults:part(document.faults.length,faults),
  };
  return {ok:Object.values(checks).every(check=>check.ok),checks};
}

/** 원본 문자열 또는 UTF-8 파일을 현재 장면용 문서로 옮기고, 받은 원본의 해시를 기록한다. */
export async function migrateScenario(contents,options={}) {
  const text=Buffer.isBuffer(contents) ? new TextDecoder('utf-8',{fatal:true}).decode(contents) : contents;
  if(typeof text!=='string')throw new Error('시나리오 원문은 문자열 또는 UTF-8 파일이어야 합니다.');
  let input;
  try{input=JSON.parse(text);}catch{throw new Error('저장본 JSON을 읽을 수 없습니다.');}
  const stored=input?.scene_fingerprint;
  if(typeof stored!=='string' || !/^[0-9a-f]{64}$/.test(stored))throw new Error('저장본의 장면 지문을 읽을 수 없습니다.');
  // readScenario는 알 수 없는 필드를 제거하고 시각을 ISO UTC로 정규화한다.
  // 이 도구는 지문만 바꾸므로 읽기 단계에서 값이 달라지는 입력을 거절한다.
  if(Object.keys(input).some(key=>key!=='scene_fingerprint' && !FIELDS.includes(key))) {
    throw new Error('저장본에 지원하지 않는 최상위 필드가 있습니다.');
  }
  // 형식·크기·목록 검사는 3D 불러오기와 같은 함수로 하고, 지문만 저장본 자신의 값으로 맞춘다.
  const original=readScenario(text,stored);
  if(original.saved_at!==input.saved_at)throw new Error('저장 시각은 3D 내보내기의 ISO UTC 형식이어야 합니다.');
  const review=await loadSceneReview(options);
  options.signal?.throwIfAborted();
  const current=await sceneFingerprint(review.inputs);
  let server=null;
  if(options.baseUrl!==undefined) {
    server=await readServerVersion(options);
    if(server!==current)throw new Error('서버 scene-version.json과 이 도구가 계산한 지문이 다릅니다. 서버와 같은 커밋의 도구로 실행해 주세요.');
  }
  const source={scene_fingerprint:stored,saved_at:original.saved_at,document_sha256:sha256(contents),
    placements:original.placements.length,virtual_cameras:original.virtual_cameras.length,faults:original.faults.length};
  const scene={scene_fingerprint:current,inputs:options.baseUrl===undefined ? 'local' : 'remote',
    server_version_match:server===null ? null : true,roadside_walls:review.inputs.roadsideWalls?.revision ?? null};
  const report={format:MIGRATION_REPORT_FORMAT,version:1,status:null,source,scene,checks:null,output:null};
  if(stored===current)return {report:{...report,status:'already_current'},document:null};
  const {ok,checks}=checkScenarioOnScene(original,{site:review.inputs.site,profiles:review.inputs.profiles,
    cameras:review.cameras,roadSites:review.roadSites});
  if(!ok)return {report:{...report,status:'blocked',checks},document:null};
  const document=scenarioDocument(original,current,new Date(original.saved_at));
  const changed=FIELDS.filter(key=>canonical(document[key])!==canonical(input[key]));
  if(changed.length)throw new Error(`지문 외 항목이 바뀌었습니다: ${changed.join(', ')}`);
  return {report:{...report,status:'migrated',checks,output:{unchanged_fields:FIELDS}},document};
}

async function readServerVersion({baseUrl,fetchImpl=(...args)=>globalThis.fetch(...args),signal}) {
  const base=new URL(baseUrl);
  if(!base.pathname.endsWith('/'))base.pathname+='/';
  let response;
  try{response=await fetchImpl(new URL(SCENE_VERSION_PATH,base).href,{cache:'no-store',redirect:'error',signal});}
  catch{signal?.throwIfAborted();throw new Error('서버 scene-version.json을 읽지 못했습니다.');}
  if(!response.ok)throw new Error(`서버 scene-version.json이 없습니다 (HTTP ${response.status}).`);
  const value=await response.json().catch(()=>null);
  if(value?.format!=='firelane.scene3d-version' || value.version!==1 || !/^[0-9a-f]{64}$/.test(value.scene_fingerprint ?? '')) {
    throw new Error('서버 scene-version.json 형식이 올바르지 않습니다.');
  }
  return value.scene_fingerprint;
}

const summary=report=>{
  const failed=Object.entries(report.checks ?? {}).flatMap(([name,check])=>check.failures.map(item=>
    `${name}:${item.record_id ?? item.field ?? item.direction_id ?? '-'}:${item.code}`));
  return [`scenario_migration ${report.status}`,
    `from ${report.source.scene_fingerprint.slice(0,12)} to ${report.scene.scene_fingerprint.slice(0,12)}`,
    `placements=${report.source.placements} virtual_cameras=${report.source.virtual_cameras} faults=${report.source.faults}`,
    ...failed.slice(0,20),...(failed.length>20 ? [`... ${failed.length-20} more failures in report`] : [])].join('\n');
};

async function main(args) {
  if(args.length===1 && args[0]==='--help') {
    process.stdout.write('node tools/migrate_scene_scenario.mjs --input <saved.json> --output <new.json> '
      +'[--base-url <https://server/>] [--report <report.json>]\n');
    return 0;
  }
  const values={},flags=['--input','--output','--base-url','--report'];
  for(let index=0;index<args.length;index+=2) {
    const flag=args[index],value=args[index+1];
    if(!flags.includes(flag) || flag in values || !value || value.startsWith('--'))throw new Error('Invalid option');
    values[flag]=value;
  }
  if(!values['--input'] || !values['--output'])throw new Error('Invalid option');
  const input=resolve(values['--input']),output=resolve(values['--output']);
  const reportPath=values['--report'] ? resolve(values['--report']) : null;
  const paths=[await realpath(input)];
  for(const destination of [output, reportPath].filter(Boolean)) {
    await mkdir(dirname(destination),{recursive:true});
    const canonicalPath=resolve(await realpath(dirname(destination)),basename(destination));
    if(paths.some(path=>relative(path,canonicalPath)===''))throw new Error('Input, output and report must be different files');
    paths.push(canonicalPath);
    // 거부된 입력에 오래된 결과가 남아 이번 출력처럼 보이지 않도록 먼저 확인한다.
    try {
      await lstat(destination);
      throw new Error('Output and report must be new files');
    } catch(error) {
      if(error.code!=='ENOENT')throw error;
    }
  }
  const bytes=await readFile(input);
  if(bytes.length>MAX_SCENARIO_BYTES)throw new Error('Input over 2 MiB');
  const {report,document}=await migrateScenario(bytes,{baseUrl:values['--base-url'],signal:AbortSignal.timeout(120000)});
  const results=[];
  if(document) {
    const text=`${JSON.stringify(document,null,2)}\n`;
    if(Buffer.byteLength(text)>MAX_SCENARIO_BYTES)throw new Error('Output over 2 MiB');
    results.push({path:output,text});
    report.output={...report.output,bytes:Buffer.byteLength(text),sha256:sha256(Buffer.from(text,'utf8'))};
  }
  if(reportPath)results.push({path:reportPath,text:`${JSON.stringify(report,null,2)}\n`});
  // wx는 동시 실행·하드 링크·심볼릭 링크도 덮어쓰지 않는다. 한쪽이라도 실패하면
  // 이 실행에서 직접 만든 파일만 정리해 완성되지 않은 결과가 남지 않게 한다.
  const created=[];
  try {
    for(const {path,text} of results) {
      const handle=await open(path,'wx');
      created.push(path);
      try {await handle.writeFile(text,'utf8');}
      finally {await handle.close();}
    }
  } catch(error) {
    await Promise.all(created.map(path=>unlink(path)));
    throw error;
  }
  // Windows 콘솔에서도 읽히도록 요약은 ASCII로 쓰고 한국어 사유는 보고서 파일에 둔다.
  process.stdout.write(`${summary(report)}\n`);
  if(report.scene.inputs==='local')process.stdout.write('note: local inputs; use the same machine\'s 3D page\n');
  return report.status==='blocked' ? 2 : 0;
}

if(process.argv[1] && pathToFileURL(resolve(process.argv[1])).href===import.meta.url) {
  try{process.exitCode=await main(process.argv.slice(2));}
  catch(error){
    // 오류 문구는 이 도구와 장면 로더의 고정 문장이다. 원문 시나리오나 인증 값을 출력하지 않는다.
    process.stderr.write(`scenario_migration_failed: ${error?.message ?? 'unknown error'}\n`);
    process.exitCode=1;
  }
}
