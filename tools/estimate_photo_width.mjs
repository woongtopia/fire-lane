#!/usr/bin/env node
/* DOM-free adapter around the existing reviewed photo calculations.
   stdin: {preview, reference_width_m, fixed_roi?}; stdout: one firelane.photo-width.v2 record.
   It returns the minimum of a complete corridor inside the image ROI. */
import {resolve} from "node:path";
import {pathToFileURL} from "node:url";
import {decodeSegmentationPreview} from "../web/js/segmentation-preview.js";
import {estimateRoadMinimum} from "../web/js/road-minimum.js";

export const PHOTO_WIDTH_SCHEMA = "firelane.photo-width.v2";
export const MAX_INPUT_BYTES = 16 * 1024 * 1024;
const record = value => value !== null && typeof value === "object" && !Array.isArray(value);
const positiveNumber = value => typeof value === "number" && Number.isFinite(value) && value > 0;

export function estimatePhotoWidth(input){
  if(!record(input)) throw new Error("Photo width input must be an object.");
  const referenceWidth = input.reference_width_m ?? null;
  if(referenceWidth !== null && !positiveNumber(referenceWidth))
    throw new Error("reference_width_m must be a finite positive number or null.");
  const decoded = decodeSegmentationPreview(input.preview);
  if(input.obstacles !== undefined) decoded.obstacles = decodeObstacles(input.obstacles,decoded);
  return {
    schema:PHOTO_WIDTH_SCHEMA,
    source:{...decoded.source},
    reference_width_m:referenceWidth,
    ...estimateRoadMinimum(decoded,referenceWidth,{roiPoints:input.fixed_roi ?? null}),
  };
}

export function decodeObstacles(raw,decoded){
  if(raw?.schema !== "firelane.obstacle-mask.v1" || raw.model !== "DaCUP-woinpaint"
    || raw.threshold !== .5 || raw.source?.sha256 !== decoded.source.sha256
    || raw.source.width !== decoded.source.width || raw.source.height !== decoded.source.height
    || raw.mask?.width !== decoded.width || raw.mask.height !== decoded.height)
    throw new Error("Obstacle identity or grid mismatch.");
  const size=decoded.width*decoded.height, mask=new Uint8Array(size);
  if(!Array.isArray(raw.mask.runs) || !raw.mask.runs.length || raw.mask.runs.length>size)
    throw new Error("Invalid obstacle runs.");
  let offset=0;
  for(const run of raw.mask.runs){
    if(!Array.isArray(run) || run.length!==2 || ![0,1].includes(run[0])
      || !Number.isSafeInteger(run[1]) || run[1]<=0 || offset+run[1]>size)
      throw new Error("Invalid obstacle run.");
    mask.fill(run[0],offset,offset+run[1]); offset+=run[1];
  }
  if(offset!==size) throw new Error("Incomplete obstacle mask.");
  return mask;
}

export async function readJsonInput(stream,maxBytes = MAX_INPUT_BYTES){
  if(!Number.isSafeInteger(maxBytes) || maxBytes < 1)
    throw new Error("The input byte limit must be a positive integer.");
  const chunks = [];
  let bytes = 0;
  for await(const chunk of stream){
    const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    bytes += buffer.length;
    if(bytes > maxBytes) throw new Error("Photo width input exceeds the byte limit.");
    chunks.push(buffer);
  }
  try {
    return JSON.parse(Buffer.concat(chunks,bytes).toString("utf8"));
  } catch {
    // Do not echo input fragments, filenames or other caller-provided metadata.
    throw new Error("Photo width input must be valid JSON.");
  }
}

const direct = process.argv[1] && pathToFileURL(resolve(process.argv[1])).href === import.meta.url;
if(direct){
  try {
    if(process.argv.length !== 2) throw new Error("Use stdin JSON; command-line arguments are not supported.");
    const result = estimatePhotoWidth(await readJsonInput(process.stdin));
    process.stdout.write(`${JSON.stringify(result)}\n`);
  } catch(error) {
    process.stderr.write(`photo_width_failed: ${error.message}\n`);
    process.exitCode = 1;
  }
}
