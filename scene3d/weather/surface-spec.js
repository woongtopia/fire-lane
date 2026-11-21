/* Fixed visual assumptions, shared by the renderer and capture metadata. No measured weather. */
export const ROAD_SURFACE_REVISION = "road-surface-weather-v2";
export const ROAD_SURFACE_SEED = 82917;
export const SURFACE_PARAMETERS = Object.freeze({
  snow_edge_fraction_min: 0.02,
  snow_edge_fraction_gain: 0.44,
  snow_strength_exponent: 1.5,
  snow_ragged_min: 0.78,
  snow_segment_m: 2,
  snow_noise_wavelength_m: 8,
  snow_bank_height_m: 0.11,
  snow_bank_ridge_fraction: 0.38,
  snow_melt_start_fraction: 0.68,
  snow_edge_noise_scale_per_m: 3.8,
  snow_edge_feather_fraction: 0.14,
  // Render-layer elevation above the scene ground, not physical snow depth or puddle depth.
  visual_elevation_m: 0.078,
  puddle_spacing_m: 18,
  puddle_lateral_width_fraction: 0.28,
  puddle_long_radius_min_m: 1.1,
  puddle_long_radius_max_m: 2.8,
  puddle_cross_width_fraction: 0.38,
  puddle_cross_radius_min_m: 0.45,
  puddle_cross_radius_max_m: 1.25,
  puddle_strength_exponent: 0.5,
  puddle_outline_vertices: 32,
  puddle_outline_wobble: 0.08,
  puddle_outline_lobes: 3,
  puddle_center_alpha: 0.68,
  puddle_edge_alpha: 0.08,
  puddle_inner_radius_fraction: 0.72,
  puddle_wet_outer_scale: 1.22,
  puddle_wet_alpha: 0.38,
  ripple_cell_m: 0.85,
  ripple_period_s: 1.45,
  ripple_ring_width_fraction: 0.025,
  ripple_height_m: 0.004,
  ripple_brightness: 0.085,
});

export function describeRoadSurface(mode, strength) {
  return Object.freeze({
    revision: ROAD_SURFACE_REVISION, seed: ROAD_SURFACE_SEED,
    basis: "ARBITRARY_VISUAL_SURFACE_NOT_MEASURED",
    snow: Object.freeze({ distribution: "EDGE_INWARD", strength: mode === "snow" ? strength : 0,
      appearance: "LOW_VISUAL_BANKS_WITH_MELTED_EDGES" }),
    puddles: Object.freeze({ distribution: "FIXED_SEEDED_PATCHES", strength: mode === "rain" ? strength : 0,
      appearance: "WET_RIM_AND_SEEDED_RAIN_RIPPLES", animation: "WEATHER_PHASE_S" }),
    parameters: SURFACE_PARAMETERS,
    changes_gis_geometry: false, models_drainage: false, models_snow_depth: false,
    mask_semantics: "UNDERLYING_GEOMETRIC_ROAD",
  });
}
