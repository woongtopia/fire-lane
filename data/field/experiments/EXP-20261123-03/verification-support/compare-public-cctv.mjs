// Compare prepared baseline/candidate inputs through the production scene loader.
// This checks data and derived direction preservation, not field visibility.
import {createHash} from 'node:crypto';
import {execFileSync} from 'node:child_process';
import {mkdir,readFile,writeFile} from 'node:fs/promises';
import {dirname,join,resolve} from 'node:path';
import {pathToFileURL} from 'node:url';

const [baselineArg,candidateArg,outputArg]=process.argv.slice(2);
if(!baselineArg || !candidateArg || !outputArg) {
  throw new Error('Usage: node compare-public-cctv.mjs BASELINE_REPO CANDIDATE_REPO OUTPUT_JSON');
}
const baseline=resolve(baselineArg),candidate=resolve(candidateArg),output=resolve(outputArg);
const {loadExpandedCctvReview}=await import(pathToFileURL(join(candidate,'scene3d/cctv/expansion-review.js')));
const inputPaths={site:'scene3d/gis/generated/site.json',cameras:'scene3d/cctv/generated/cameras.json',
  gisExpansion:'scene3d/gis/generated/expansion.json',cameraExpansion:'scene3d/cctv/generated/camera-expansion.json'};
const sha256=bytes=>createHash('sha256').update(bytes).digest('hex');
async function load(root) {
  const bytes=Object.fromEntries(await Promise.all(Object.entries(inputPaths).map(async([key,path])=>[key,await readFile(join(root,path))])));
  const byPath=new Map(Object.entries(inputPaths).map(([key,path])=>[path,bytes[key]]));
  const scene=await loadExpandedCctvReview({siteBytes:bytes.site,cameraBytes:bytes.cameras,
    gisExpansionUrl:inputPaths.gisExpansion,cameraExpansionUrl:inputPaths.cameraExpansion,
    fetcher:async path=>({ok:true,arrayBuffer:async()=>byPath.get(path)})});
  return {scene,head:execFileSync('git',['-C',root,'rev-parse','HEAD'],{encoding:'utf8'}).trim(),
    hashes:Object.fromEntries(Object.entries(inputPaths).map(([key,path])=>[path,sha256(bytes[key])]))};
}
const [before,after]=await Promise.all([load(baseline),load(candidate)]);
const same=(a,b)=>JSON.stringify(a)===JSON.stringify(b);
const changedRecords=before.scene.cameras.filter((camera,index)=>!same(camera,after.scene.cameras[index])).map(camera=>camera.id);
const changedRoadSites=before.scene.cameras.filter(camera=>!same(before.scene.roadSites.get(camera.id),after.scene.roadSites.get(camera.id))).map(camera=>camera.id);
const team=after.scene.cameras[104],teamSite=after.scene.roadSites.get(team?.id);
const counts=scene=>({sites:scene.cameras.length,directions:[...scene.roadSites.values()].reduce((sum,site)=>sum+site.directions.length,0)});
const expectedTeam='CCTV-b2353ec753b15bbb98ab7609644b2641';
const report={
  experiment_id:'EXP-20261123-03',checked_at:new Date().toISOString(),
  scope:'Prepared inputs and production-loader derived directions; not field visibility or image AI accuracy.',
  command:[process.execPath,...process.argv.slice(1)],
  baseline:{repo:baseline,head:before.head,input_sha256:before.hashes,...counts(before.scene)},
  candidate:{repo:candidate,head:after.head,worktree_changes_used:true,input_sha256:after.hashes,...counts(after.scene)},
  comparison:{public_camera_records_changed:changedRecords.length,public_road_sites_changed:changedRoadSites.length,
    changed_camera_ids:changedRecords,changed_road_site_ids:changedRoadSites,
    public_display_order_preserved:same(before.scene.cameras.map(camera=>camera.id),after.scene.cameras.slice(0,104).map(camera=>camera.id))},
  added_team_camera:{gctv_number:105,id:team?.id,lonlat:team?.lonlat,source_position_m:team?.position,
    trial_position_m:teamSite?.trial_position,directions:(teamSite?.directions ?? []).map(direction=>{
      const roadId=direction.id.split(':')[1],road=after.scene.site.roads.find(road=>road.id===roadId);
      return {id:direction.id,heading_deg:direction.heading_deg,direct_road_id:roadId,width_m:road?.width_display?.width_m};
    })},
  passed:before.scene.cameras.length===104 && after.scene.cameras.length===105
    && changedRecords.length===0 && changedRoadSites.length===0 && team?.id===expectedTeam && teamSite?.directions.length===4,
};
await mkdir(dirname(output),{recursive:true});
await writeFile(output,JSON.stringify(report,null,2)+'\n','utf8');
console.log(JSON.stringify({passed:report.passed,before:report.baseline.sites,after:report.candidate.sites,
  changed_public_records:changedRecords.length,changed_public_road_sites:changedRoadSites.length,output}));
if(!report.passed)process.exitCode=1;
