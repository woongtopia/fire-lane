import fs from 'node:fs';
import path from 'node:path';
import {pathToFileURL} from 'node:url';
import {createHash} from 'node:crypto';
const [root, capturePath, out] = process.argv.slice(2);
const mod = rel => import(pathToFileURL(path.join(root, rel)).href);
const read = rel => fs.readFileSync(path.join(root, rel));
const sha = b => createHash('sha256').update(b).digest('hex');
const metadata = JSON.parse(fs.readFileSync(capturePath)).metadata;
const siteBytes = read('scene3d/gis/generated/site.json');
const expansionBytes = read('scene3d/gis/generated/expansion.json');
if (sha(siteBytes) !== metadata.scene.base_site_sha256 || sha(expansionBytes) !== metadata.scene.gis_expansion_sha256) throw Error('Capture geometry hash mismatch');
const {mergeGisExpansion} = await mod('scene3d/gis/expansion.js');
const {buildJunctionDisplay} = await mod('scene3d/gis/junction-display.js');
const {getRoadDisplayWidth, hasDisplayWidth} = await mod('scene3d/gis/road-width-review.js');
const site = mergeGisExpansion(JSON.parse(siteBytes), JSON.parse(expansionBytes), sha(siteBytes));
const display = buildJunctionDisplay(site);
const roads = site.roads.map(r => ({id:r.id, source_id:r.source_id, selected:r.selected,
  lift:r.selected ? 0.005 : 0.001, width:getRoadDisplayWidth(r), source_properties:r.source_properties}));
const sourceFiles = ['scene3d/gis/generated/site.json','scene3d/gis/generated/expansion.json',
  'scene3d/gis/expansion.js','scene3d/gis/junction-display.js','scene3d/gis/road-width-review.js',
  'scene3d/gis/objects.js','scene3d/gis/appearance.js','scene3d/cctv/capture-frame.js',
  'scene3d/data/junction-display/geometry.generated.js'];
fs.writeFileSync(out, JSON.stringify({source_root:root, hashes:Object.fromEntries(sourceFiles.map(p=>[p,sha(read(p))])),
  frame:site.frame, patches:display.patches, skipped:display.skipped,
  roads:roads.filter(r=>hasDisplayWidth(r.width)),
  patch_sources:roads.filter(r=>display.patches.some(p=>p.source_id===r.source_id))},null,2));
console.log(JSON.stringify({patches:display.patches.length, roads:roads.length, capture_hashes_match:true}));
