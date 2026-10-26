#!/usr/bin/env node
/* DOM-free adapter around the existing reviewed photo calculations.
   stdin: {preview, reference_width_m, fixed_roi?}; stdout: one firelane.photo-width.v2 record.
   It returns the minimum of a complete corridor inside the image ROI. */
import {resolve} from "node:path";
import {pathToFileURL} from "node:url";
import {decodeSegmentationPreview,decodeObstacles} from "../web/js/segmentation-preview.js";
import {estimateRoadMinimum} from "../web/js/road-minimum.js";

export {decodeObstacles} from "../web/js/segmentation-preview.js";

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
