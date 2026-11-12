// Saved after the first diagnostic to reproduce the same existing-function check.
// Run: node posthoc_roi_diagnostic.mjs <repository-root> [output-json]
// This does not run inference or estimate metric width/passability.
import fs from 'node:fs';
import path from 'node:path';
import {pathToFileURL} from 'node:url';

const repo = path.resolve(process.argv[2] || process.cwd());
const {decodeSegmentationPreview} = await import(pathToFileURL(path.join(repo, 'web/js/segmentation-preview.js')));
const {proposeRoadRoi} = await import(pathToFileURL(path.join(repo, 'web/js/road-roi.js')));
const cases = [['EXP-20261111-14', ''], ['EXP-20261111-15', ''],
  ['EXP-20261111-03', 'walls'], ['EXP-20261111-03', 'no-walls']];
const records = [];
for (const [experiment, condition] of cases) {
  const root = path.join(repo, 'data/field/experiments', experiment, condition);
  const result = JSON.parse(fs.readFileSync(path.join(root, 'results.json'), 'utf8'));
  for (const item of result.results) {
    const payload = JSON.parse(fs.readFileSync(path.join(root, result.attempt, item.capture + '-segmentation.json'), 'utf8'));
    records.push({experiment, condition: condition || null, camera: item.capture,
      roi: proposeRoadRoi(decodeSegmentationPreview(payload)), source_sha256: item.source.sha256});
  }
}
const report = {scope: 'Post-hoc diagnostic of existing ROI proposer on already generated masks; no model rerun, no metric width or passability claim', records};
const output = JSON.stringify(report, null, 2) + '\n';
if (process.argv[3]) fs.writeFileSync(process.argv[3], output, {encoding: 'utf8', flag: 'wx'});
else process.stdout.write(output);
