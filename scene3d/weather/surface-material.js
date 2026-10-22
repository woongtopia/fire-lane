/* Repeatable surface detail only. No measured snow depth, drainage, or scene reflection. */
import { ROAD_SURFACE_REVISION, SURFACE_PARAMETERS as P } from "./surface-spec.js";

const f = (value) => Number(value).toFixed(8);

const common = `
varying vec4 vWeatherDetail;
varying vec3 vWeatherWorld;
uniform float weatherSurfacePhase;
uniform float weatherSurfaceSeed;
float weatherHash(vec2 p) {
  return fract(sin(dot(p, vec2(127.1, 311.7)) + weatherSurfaceSeed) * 43758.5453);
}
float weatherNoise(vec2 p) {
  vec2 i = floor(p), u = fract(p);
  u = u * u * (3.0 - 2.0 * u);
  return mix(mix(weatherHash(i), weatherHash(i + vec2(1.0, 0.0)), u.x),
    mix(weatherHash(i + vec2(0.0, 1.0)), weatherHash(i + vec2(1.0, 1.0)), u.x), u.y);
}
`;

const snowColor = `
float weatherGrain = weatherNoise(vWeatherWorld.xz * ${f(P.snow_edge_noise_scale_per_m)});
float weatherClumps = weatherNoise(vWeatherWorld.xz * 0.85);
float weatherAcross = abs(vWeatherDetail.y);
float weatherSnowEdge = 0.77 + 0.20 * weatherGrain;
float weatherSnow = 1.0 - smoothstep(${f(P.snow_melt_start_fraction)}, weatherSnowEdge, weatherAcross);
float weatherCover = 1.0 - smoothstep(weatherSnowEdge - ${f(P.snow_edge_feather_fraction)}, 1.0, weatherAcross);
vec3 weatherSnowTint = mix(vec3(0.64, 0.69, 0.71), vec3(0.98, 0.99, 1.0), 0.65 + 0.35 * weatherClumps);
vec3 weatherSlushTint = vec3(0.15, 0.18, 0.19) * (0.80 + 0.35 * weatherGrain);
diffuseColor.rgb *= mix(weatherSlushTint, weatherSnowTint, weatherSnow);
diffuseColor.a *= weatherCover * mix(0.52, 1.0, weatherSnow);
if (diffuseColor.a < 0.015) discard;
`;

const rainCommon = `
float weatherRipples(vec2 position) {
  vec2 p = position / ${f(P.ripple_cell_m)}, base = floor(p - 0.5);
  float wave = 0.0;
  for (int x = 0; x < 2; x++) {
    for (int y = 0; y < 2; y++) {
      vec2 cell = base + vec2(float(x), float(y));
      vec2 center = cell + 0.22 + 0.56 * vec2(weatherHash(cell), weatherHash(cell + 19.37));
      float age = fract(weatherSurfacePhase / ${f(P.ripple_period_s)} + weatherHash(cell + 4.81));
      float radius = 0.035 + age * 0.42;
      float ring = (length(p - center) - radius) / ${f(P.ripple_ring_width_fraction)};
      float envelope = sin(age * 3.14159265);
      wave += exp(-ring * ring) * envelope * envelope;
    }
  }
  return wave;
}
`;

const rainColor = `
float weatherAngle = atan(vWeatherDetail.y, vWeatherDetail.x);
float weatherOutline = 1.0 + ${f(P.puddle_outline_wobble)} * sin(weatherAngle * ${f(P.puddle_outline_lobes)} + vWeatherDetail.z);
float weatherRadius = length(vWeatherDetail.xy) / weatherOutline;
float weatherWater = 1.0 - smoothstep(0.88, 1.0, weatherRadius);
float weatherRim = 1.0 - smoothstep(1.0, ${f(P.puddle_wet_outer_scale)}, weatherRadius);
float weatherWave = weatherRipples(vWeatherWorld.xz) * weatherWater;
float weatherWetGrain = weatherNoise(vWeatherWorld.xz * 4.0);
diffuseColor.rgb *= mix(vec3(0.12, 0.14, 0.15) * (0.85 + weatherWetGrain * 0.2),
  vec3(0.47, 0.52, 0.55), weatherWater);
diffuseColor.rgb += vec3(${f(P.ripple_brightness)}) * weatherWave;
diffuseColor.a *= weatherRim * mix(${f(P.puddle_wet_alpha)}, ${f(P.puddle_center_alpha)}, weatherWater);
if (diffuseColor.a < 0.012) discard;
`;

/** The uniform object is shared across renderers, including the isolated capture renderer. */
export function decorateRoadSurfaceMaterial(material, { snow, seed, phase_s = 0 }) {
  const phase = { value: 0 }, seedUniform = { value: seed % 65521 };
  const updatePhase = (value) => {
    if (!Number.isFinite(value) || value < 0) throw new Error("도로 잔물결 시간이 유효하지 않습니다.");
    phase.value = value;
  };
  updatePhase(phase_s);
  material.onBeforeCompile = (shader) => {
    shader.uniforms.weatherSurfacePhase = phase;
    shader.uniforms.weatherSurfaceSeed = seedUniform;
    shader.vertexShader = shader.vertexShader.replace("#include <common>", `#include <common>
attribute vec4 weatherDetail;
varying vec4 vWeatherDetail;
varying vec3 vWeatherWorld;`).replace("#include <begin_vertex>", `#include <begin_vertex>
vWeatherDetail = weatherDetail;
vWeatherWorld = (modelMatrix * vec4(transformed, 1.0)).xyz;`);
    shader.fragmentShader = shader.fragmentShader.replace("#include <common>",
      `#include <common>\n${common}\n${snow ? "" : rainCommon}`)
      .replace("#include <color_fragment>", `#include <color_fragment>\n${snow ? snowColor : rainColor}`)
      .replace("#include <roughnessmap_fragment>", `#include <roughnessmap_fragment>
roughnessFactor = ${snow ? "mix(0.35, 0.94, weatherSnow)" : "mix(0.48, 0.12, weatherWater)"};`);
    if (!snow) shader.fragmentShader = shader.fragmentShader.replace("#include <normal_fragment_maps>",
      `#include <normal_fragment_maps>
normal = perturbNormalArb(-vViewPosition, normal,
  vec2(dFdx(weatherWave), dFdy(weatherWave)) * ${f(P.ripple_height_m)}, faceDirection);`);
  };
  material.customProgramCacheKey = () => `${ROAD_SURFACE_REVISION}:${snow ? "snow" : "rain"}`;
  return { updatePhase };
}
