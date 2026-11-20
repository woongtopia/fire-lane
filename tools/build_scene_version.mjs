/* Build the GIS compatibility descriptor from the exact integrated 3D inputs.
   Run the copy of this tool inside the release snapshot, after both expansions exist. */
import {readFile,mkdir,writeFile,rename,rm} from 'node:fs/promises';
import {dirname,resolve} from 'node:path';
import {fileURLToPath,pathToFileURL} from 'node:url';
import {randomUUID} from 'node:crypto';
import {loadExpandedCctvReview} from '../scene3d/cctv/expansion-review.js';
import {VEHICLE_CATALOG} from '../scene3d/vehicles/catalog.js';
import {ROAD_SIDE_WALL_SPEC} from '../scene3d/gis/roadside-walls.js';
import {sceneVersionDocument} from '../scene3d/integrated/scene-fingerprint.js';

export const SCENE_VERSION_PATH='scene3d/integrated/scene-version.json';
const SOURCE_ROOT=resolve(dirname(fileURLToPath(import.meta.url)),'..');
const object=value=>value && typeof value==='object' && !Array.isArray(value);
const decode=(bytes,label)=>{
  try{return JSON.parse(new TextDecoder('utf-8',{fatal:true}).decode(bytes));}
  catch{throw new Error(`장면 입력 JSON을 읽을 수 없습니다: ${label}`);}
};

/** Read-only adapter for release generation and explicit old/new input comparisons.
 * Local root selects input files; loader code and default catalog/walls belong to this
 * tool's source revision. Pass the old catalog/wall object explicitly for comparisons.
 * baseUrl is a repository-style root containing scene3d/, not the integrated page URL.
 */
export async function loadSceneFingerprintInputs(options={}) {
  return (await loadSceneReview(options)).inputs;
}

/** Same loader, plus the expanded CCTV list and road directions that 3D restore checks use. */
export async function loadSceneReview({root=SOURCE_ROOT,baseUrl,
  fetchImpl=(...args)=>globalThis.fetch(...args),signal,catalog=VEHICLE_CATALOG,
  roadsideWalls=ROAD_SIDE_WALL_SPEC}={}) {
  signal?.throwIfAborted();
  if(!Array.isArray(catalog) || !catalog.length || catalog.some(item=>!object(item)
    || typeof item.modelId!=='string' || !/^[A-Za-z0-9_-]+\.json$/.test(item.profileFile ?? ''))
    || new Set(catalog.map(item=>item.profileFile)).size!==catalog.length) {
    throw new Error('장면 지문에 사용할 차량 카탈로그가 올바르지 않습니다.');
  }
  let base;
  if(baseUrl!==undefined) {
    base=new URL(baseUrl);
    if(!['http:','https:'].includes(base.protocol) || base.username || base.password || base.search || base.hash) {
      throw new Error('원격 장면 자료 주소는 인증정보·쿼리 없는 HTTP(S) 기준 주소여야 합니다.');
    }
    if(!base.pathname.endsWith('/'))base.pathname+='/';
  }
  const read=async path=>{
    signal?.throwIfAborted();
    let bytes;
    if(base) {
      let response;
      try{response=await fetchImpl(new URL(path,base).href,{cache:'no-store',redirect:'error',signal});}
      catch{signal?.throwIfAborted();throw new Error(`장면 입력을 읽지 못했습니다: ${path}`);}
      if(!response.ok)throw new Error(`장면 입력이 없습니다 (HTTP ${response.status}): ${path}`);
      bytes=new Uint8Array(await response.arrayBuffer());
    } else {
      try{bytes=await readFile(resolve(root,path),{signal});}
      catch{signal?.throwIfAborted();throw new Error(`장면 입력 파일을 읽지 못했습니다: ${path}`);}
    }
    signal?.throwIfAborted();return bytes;
  };
  const profilePaths=catalog.map(item=>`scene3d/vehicles/generated/${item.profileFile}`);
  const [siteBytes,cameraBytes,...profileBytes]=await Promise.all([
    read('scene3d/gis/generated/site.json'),read('scene3d/cctv/generated/cameras.json'),...profilePaths.map(read),
  ]);
  const profiles=profileBytes.map((bytes,index)=>decode(bytes,profilePaths[index]));
  if(profiles.some((profile,index)=>!object(profile) || profile.model_id!==catalog[index].modelId)) {
    throw new Error('차량 카탈로그와 장면 프로필의 모델 ID가 다릅니다.');
  }
  // Existing loader checks exact base bytes, expansion provenance, IDs and directions.
  const expanded=await loadExpandedCctvReview({siteBytes,cameraBytes,
    gisExpansionUrl:'scene3d/gis/generated/expansion.json',
    cameraExpansionUrl:'scene3d/cctv/generated/camera-expansion.json',
    fetcher:async path=>new Response(await read(path)),
  });
  signal?.throwIfAborted();
  return {inputs:{site:expanded.site,cameraData:expanded.data,profiles,roadsideWalls},
    cameras:expanded.cameras,roadSites:expanded.roadSites};
}

export async function buildSceneVersion(options={}) {
  const inputs=await loadSceneFingerprintInputs(options);
  options.signal?.throwIfAborted();
  const document=await sceneVersionDocument(inputs);
  options.signal?.throwIfAborted();
  return {document,inputs};
}

export async function writeSceneVersion(output,document) {
  const path=resolve(output),temporary=`${path}.${randomUUID()}.tmp`;
  await mkdir(dirname(path),{recursive:true});
  try {
    await writeFile(temporary,`${JSON.stringify(document,null,2)}\n`,{encoding:'utf8',flag:'wx'});
    await rename(temporary,path);
  } finally {await rm(temporary,{force:true});}
}

async function main(args) {
  if(args.length===1 && args[0]==='--help') {
    process.stdout.write('node tools/build_scene_version.mjs [--root <same-source-root>] [--output <json>] [--check | --stdout]\n');
    return;
  }
  let root=SOURCE_ROOT,output,check=false,stdout=false;
  const seen=new Set();
  for(let index=0;index<args.length;index++) {
    const flag=args[index];
    if(seen.has(flag))throw new Error('Duplicate option');
    seen.add(flag);
    if(flag==='--check')check=true;
    else if(flag==='--stdout')stdout=true;
    else if(['--root','--output'].includes(flag) && args[index+1] && !args[index+1].startsWith('--')) {
      if(flag==='--root')root=resolve(args[++index]);else output=resolve(args[++index]);
    } else throw new Error('Invalid option');
  }
  if(resolve(root)!==SOURCE_ROOT || check && stdout || stdout && output)throw new Error('Mixed source root or output modes');
  output??=resolve(root,SCENE_VERSION_PATH);
  const {document}=await buildSceneVersion({root,signal:AbortSignal.timeout(60000)});
  if(check) {
    const stored=decode(await readFile(output),'scene-version.json');
    if(!object(stored) || Object.keys(stored).length!==3 || Object.entries(document).some(([key,value])=>stored[key]!==value)) {
      throw new Error('Stored scene version differs from release inputs');
    }
  } else if(stdout)process.stdout.write(`${JSON.stringify(document)}\n`);
  else await writeSceneVersion(output,document);
  if(!stdout)process.stdout.write(`scene_version ${check ? 'verified' : 'written'} ${document.scene_fingerprint}\n`);
}

if(process.argv[1] && pathToFileURL(resolve(process.argv[1])).href===import.meta.url) {
  try{await main(process.argv.slice(2));}
  catch{
    // Sources can contain private paths; keep CLI failures bounded and non-sensitive.
    process.stderr.write('scene_version_failed: use this release snapshot tool and verify its scene inputs, output and options.\n');
    process.exitCode=1;
  }
}
