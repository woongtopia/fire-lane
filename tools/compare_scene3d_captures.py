"""Compare paired synthetic captures using the existing offline SegFormer worker.

Ground truth stays in this evaluator; the worker receives RGB only. Metrics measure
visible road segmentation, never physical width accuracy or vehicle passability.
"""
from __future__ import annotations

import argparse
import json
import math
import os
import re
import subprocess
import sys
import tempfile
import uuid
from datetime import UTC, datetime
from pathlib import Path

import numpy as np
import segment_photo as segmentation
from PIL import Image

SCHEMA = "firelane.synthetic-road-comparison.v1"
CAPTURE_SCHEMAS = {"firelane.local-cctv-capture.v1", "firelane.local-cctv-capture.v2"}
ROAD_MASK_VALUES = {"firelane.visible-road.binary.v1": 1, "firelane.visible-road.binary.v2": 255}
SCENE_KEYS = ("kind", "version", "frame", "bounds", "sources", "appearance_mode",
              "base_site_sha256", "base_cameras_sha256", "gis_expansion_sha256", "scope_sha256")
LEGACY_WEATHER_REVISION = "synthetic-weather-v1"
SURFACE_WEATHER_REVISION = "synthetic-weather-v2"
LEGACY_LIGHTING_CONDITION = "DEFAULT_STATIC_DAY_NO_TIME_CONTROL"


class ComparisonError(ValueError):
    """Invalid local evidence; no inference should be claimed for this input."""


def read_json(path: Path, max_bytes: int = 16 * 1024 * 1024) -> dict:
    if not path.is_file() or path.stat().st_size > max_bytes:
        raise ComparisonError("JSON_FILE_MISSING_OR_TOO_LARGE")
    try:
        value = json.loads(path.read_text(encoding="utf-8"))
        json.dumps(value, allow_nan=False)
    except (ValueError, UnicodeError) as exc:
        raise ComparisonError("INVALID_JSON") from exc
    if not isinstance(value, dict):
        raise ComparisonError("JSON_OBJECT_REQUIRED")
    return value


def sibling_file(sidecar: Path, name: str) -> Path:
    if not isinstance(name, str) or not name or Path(name).name != name or "\\" in name:
        raise ComparisonError("CAPTURE_FILENAME_MUST_BE_A_SIBLING")
    result = (sidecar.parent / name).resolve()
    if result.parent != sidecar.parent.resolve() or not result.is_file():
        raise ComparisonError("CAPTURE_FILE_MISSING_OR_OUTSIDE_FOLDER")
    return result


def fault_condition(metadata: dict, *, camera: dict | None = None) -> dict:
    """Compare visual fault inputs while preserving compatibility with older normal captures."""
    if "fault_simulation" not in metadata:
        return {"mode": "normal"}
    fault = metadata["fault_simulation"]
    if not isinstance(fault, dict):
        raise ComparisonError("INVALID_CCTV_FAULT_METADATA")
    if camera is not None:
        # Older site-wide snapshots omitted direction_id or used null. Keep those readable,
        # but a scoped snapshot must identify the exact camera screen, including normal mode.
        for key in ("site_id", "direction_id"):
            if key not in fault or (key == "direction_id" and fault[key] is None):
                continue
            value = fault[key]
            if not isinstance(value, str) or not value or value.strip() != value:
                raise ComparisonError("INVALID_CCTV_FAULT_IDENTITY")
            if value != camera.get(key):
                raise ComparisonError(f"CCTV_FAULT_{key.removesuffix('_id').upper()}_MISMATCH")
        if fault.get("direction_id") is not None and "site_id" not in fault:
            raise ComparisonError("INVALID_CCTV_FAULT_IDENTITY")
    mode = fault.get("mode")
    if mode == "normal" and fault.get("effect") is None:
        return {"mode": "normal"}
    if mode == "camera_offline":
        raise ComparisonError("OFFLINE_CAMERA_CAPTURE_HAS_NO_INPUT")
    effect = fault.get("effect")
    if mode != "lens_obscured" or not isinstance(effect, dict):
        raise ComparisonError("INVALID_CCTV_FAULT_METADATA")
    if (effect.get("kind") != "LENS_OBSCURATION"
            or any(not isinstance(effect.get(key), str) or not effect[key].strip()
                   for key in ("revision", "basis", "road_mask_semantics"))):
        raise ComparisonError("INVALID_CCTV_FAULT_EFFECT")
    opaque = effect.get("opaque_radius")
    regions = effect.get("regions_normalized")
    if (type(opaque) not in (int, float) or not math.isfinite(opaque) or not 0 < opaque <= 1
            or not isinstance(regions, list) or not regions):
        raise ComparisonError("INVALID_CCTV_FAULT_EFFECT")
    for region in regions:
        if (not isinstance(region, dict)
                or any(type(region.get(key)) not in (int, float)
                       or not math.isfinite(region[key]) for key in ("x", "y", "rx", "ry"))
                or not 0 <= region["x"] <= 1 or not 0 <= region["y"] <= 1
                or region["rx"] <= 0 or region["ry"] <= 0):
            raise ComparisonError("INVALID_CCTV_FAULT_EFFECT")
    # Keep the complete effect so new preset fields cannot silently compare as identical.
    return {"mode": mode, "effect": effect}


def roadside_wall_condition(scene: dict) -> dict | None:
    """Absent legacy walls mean none; physical occluders must match before inference."""
    walls = scene.get("roadside_walls")
    if walls is None:
        return None
    if (not isinstance(walls, dict)
            or any(not isinstance(walls.get(key), str) or not walls[key].strip()
                   for key in ("revision", "basis"))
            or walls.get("geometry") != "DOUBLE_SIDED_VERTICAL_SURFACE"
            or not isinstance(walls.get("color"), str)
            or re.fullmatch(r"#[0-9a-fA-F]{6}", walls["color"]) is None
            or type(walls.get("height_m")) not in (int, float)
            or not math.isfinite(walls["height_m"]) or walls["height_m"] <= 0
            or type(walls.get("thickness_m")) not in (int, float)
            or not math.isfinite(walls["thickness_m"]) or walls["thickness_m"] != 0):
        raise ComparisonError("INVALID_ROADSIDE_WALL_CONDITION")
    # Keep every field so a changed appearance/geometry contract cannot compare as identical.
    return walls


def weather_condition(metadata: dict) -> dict:
    """Legacy captures use clear weather; nonclear conditions include the exact frozen preset."""
    clear = {"mode": "clear", "revision": LEGACY_WEATHER_REVISION}
    if "weather" not in metadata:
        return clear
    weather = metadata["weather"]
    # Nested visual parameters must be valid JSON too, including direct callers that
    # did not pass through read_json. Never compare two nonfinite/opaque presets.
    try:
        json.dumps(weather, allow_nan=False)
    except (TypeError, ValueError) as exc:
        raise ComparisonError("INVALID_WEATHER_METADATA") from exc
    if (not isinstance(weather, dict) or weather.get("schema") != "firelane.virtual-weather.v1"
            or weather.get("source_kind") != "SIMULATION" or weather.get("is_mock") is not True
            or weather.get("is_measured") is not False):
        raise ComparisonError("INVALID_WEATHER_METADATA")
    mode, strength, phase = (weather.get(key) for key in ("mode", "strength", "phase_s"))
    if (mode not in ("clear", "overcast", "rain", "snow", "fog")
            or type(strength) not in (int, float) or not math.isfinite(strength) or not 0 <= strength <= 1
            or type(phase) not in (int, float) or not math.isfinite(phase) or phase < 0
            or any(not isinstance(weather.get(key), str) or not weather[key].strip()
                   for key in ("revision", "basis", "mask_semantics"))
            or type(weather.get("seed")) is not int or weather["seed"] < 0
            or not isinstance(weather.get("preset"), dict) or not weather["preset"]):
        raise ComparisonError("INVALID_WEATHER_METADATA")
    if ((mode not in ("rain", "snow") or strength == 0) and phase != 0) or (mode == "clear" and strength != 0):
        raise ComparisonError("INVALID_WEATHER_METADATA")
    preset = weather["preset"]
    numeric_keys = ("fog_density_per_m", "sun_intensity_scale", "sky_intensity_scale",
                    "road_darkening", "road_snow_tint", "precipitation_max_alpha")
    if (any(type(preset.get(key)) not in (int, float) or not math.isfinite(preset[key])
            or preset[key] < 0 for key in numeric_keys)
            or type(preset.get("background_tint")) is not int or not 0 <= preset["background_tint"] <= 0xFFFFFF
            or type(preset.get("precipitation_count")) is not int or preset["precipitation_count"] < 0
            or any(preset[key] >= 1 for key in ("road_darkening", "road_snow_tint", "precipitation_max_alpha"))
            or "road_roughness" not in preset
            or (preset["road_roughness"] is not None
                and (type(preset["road_roughness"]) not in (int, float)
                     or not math.isfinite(preset["road_roughness"]) or not 0 <= preset["road_roughness"] <= 1))):
        raise ComparisonError("INVALID_WEATHER_METADATA")
    if weather["revision"] == SURFACE_WEATHER_REVISION or "surface" in weather:
        validate_weather_surface(weather.get("surface"), mode, strength)
        # Keep all surface fields, even for clear, so a later rendering baseline or
        # parameter revision cannot silently compare as the same input condition.
        return weather
    if mode == "clear":
        # A clear preset has no animated effect. Its revision still separates later visual baselines.
        return {**clear, "revision": weather["revision"]}
    return weather


def validate_weather_surface(surface: dict, mode: str, strength: float) -> None:
    """Validate reproducible visual surface settings without asserting real rainfall/depth."""
    if (not isinstance(surface, dict)
            or any(not isinstance(surface.get(key), str) or not surface[key].strip()
                   for key in ("revision", "basis", "mask_semantics"))
            or type(surface.get("seed")) is not int or surface["seed"] < 0
            or any(surface.get(key) is not False
                   for key in ("changes_gis_geometry", "models_drainage", "models_snow_depth"))):
        raise ComparisonError("INVALID_WEATHER_SURFACE")
    for key, distribution, active_mode in (("snow", "EDGE_INWARD", "snow"),
                                            ("puddles", "FIXED_SEEDED_PATCHES", "rain")):
        effect = surface.get(key)
        if (not isinstance(effect, dict) or effect.get("distribution") != distribution
                or type(effect.get("strength")) not in (int, float)
                or not math.isfinite(effect["strength"])
                or effect["strength"] != (strength if mode == active_mode else 0)):
            raise ComparisonError("INVALID_WEATHER_SURFACE")
    parameters = surface.get("parameters")
    required = ("snow_edge_fraction_min", "snow_edge_fraction_gain", "snow_strength_exponent",
                "snow_ragged_min", "snow_segment_m", "snow_noise_wavelength_m", "visual_elevation_m", "puddle_spacing_m",
                "puddle_lateral_width_fraction", "puddle_long_radius_min_m", "puddle_long_radius_max_m",
                "puddle_cross_width_fraction", "puddle_cross_radius_min_m", "puddle_cross_radius_max_m",
                "puddle_strength_exponent", "puddle_outline_vertices", "puddle_outline_wobble",
                "puddle_outline_lobes", "puddle_center_alpha", "puddle_edge_alpha", "puddle_inner_radius_fraction")
    if (not isinstance(parameters, dict)
            or any(type(parameters.get(key)) not in (int, float)
                   or not math.isfinite(parameters[key]) or parameters[key] <= 0 for key in required)
            or any(parameters[key] > 1 for key in ("snow_edge_fraction_min", "snow_edge_fraction_gain",
                                                  "snow_ragged_min", "puddle_lateral_width_fraction",
                                                  "puddle_cross_width_fraction", "puddle_outline_wobble",
                                                  "puddle_center_alpha", "puddle_edge_alpha"))
            or parameters["puddle_edge_alpha"] > parameters["puddle_center_alpha"]
            or parameters["puddle_inner_radius_fraction"] >= 1
            or parameters["snow_edge_fraction_min"] + parameters["snow_edge_fraction_gain"] > 0.5
            or parameters["puddle_long_radius_min_m"] > parameters["puddle_long_radius_max_m"]
            or parameters["puddle_cross_radius_min_m"] > parameters["puddle_cross_radius_max_m"]
            or type(parameters["puddle_outline_vertices"]) is not int or parameters["puddle_outline_vertices"] < 3
            or type(parameters["puddle_outline_lobes"]) is not int):
        raise ComparisonError("INVALID_WEATHER_SURFACE")
    if surface["revision"] == "road-surface-weather-v2":
        detail_keys = ("snow_bank_height_m", "snow_bank_ridge_fraction", "snow_melt_start_fraction",
                       "snow_edge_noise_scale_per_m", "snow_edge_feather_fraction", "puddle_wet_outer_scale",
                       "puddle_wet_alpha", "ripple_cell_m", "ripple_period_s", "ripple_ring_width_fraction",
                       "ripple_height_m", "ripple_brightness")
        fractions = ("snow_bank_ridge_fraction", "snow_melt_start_fraction", "snow_edge_feather_fraction",
                     "puddle_wet_alpha", "ripple_ring_width_fraction", "ripple_brightness")
        if (any(type(parameters.get(key)) not in (int, float)
                or not math.isfinite(parameters[key]) or parameters[key] <= 0 for key in detail_keys)
                or any(parameters[key] >= 1 for key in fractions)
                or parameters["snow_bank_ridge_fraction"] >= parameters["snow_melt_start_fraction"]
                or parameters["puddle_wet_outer_scale"] <= 1):
            raise ComparisonError("INVALID_WEATHER_SURFACE")


def lighting_condition(metadata: dict) -> dict:
    """Old fixed daylight differs from controlled day; compare complete render snapshots."""
    if "lighting" not in metadata:
        return {"mode": LEGACY_LIGHTING_CONDITION}
    lighting = metadata["lighting"]
    try:
        encoded = json.dumps(lighting, allow_nan=False)
    except (TypeError, ValueError) as exc:
        raise ComparisonError("INVALID_LIGHTING_METADATA") from exc
    if not isinstance(lighting, dict):
        raise ComparisonError("INVALID_LIGHTING_METADATA")
    time, lamps = lighting.get("time_of_day"), lighting.get("streetlights")
    if not isinstance(time, dict) or not isinstance(lamps, dict):
        raise ComparisonError("INVALID_LIGHTING_METADATA")
    validate_time_lighting(time)
    validate_streetlight_condition(lamps, time)
    # Preserve additional finite render fields too: ignoring them can create false matches.
    return json.loads(encoded)


def lighting_number(value, minimum=-math.inf, maximum=math.inf) -> bool:
    return type(value) in (int, float) and math.isfinite(value) and minimum <= value <= maximum


def lighting_integer(value, minimum=0, maximum=2**53 - 1) -> bool:
    return type(value) is int and minimum <= value <= maximum


def lighting_vector(value, length) -> bool:
    return isinstance(value, list) and len(value) == length and all(lighting_number(item) for item in value)


def validate_time_lighting(time: dict) -> None:
    weather = time.get("weather")
    if (time.get("schema") != "firelane.time-of-day.v1"
            or not isinstance(time.get("revision"), str) or not time["revision"].strip()
            or time.get("period") not in ("morning", "day", "evening", "night")
            or time.get("source_kind") != "SIMULATION" or time.get("is_measured") is not False
            or time.get("basis") != "ILLUSTRATIVE_PRESET_NOT_ASTRONOMICAL"
            or time.get("weather_coupling") != "TIME_BASELINE_THEN_WEATHER"
            or not lighting_number(time.get("exposure"), 0) or time["exposure"] == 0
            or time.get("streetlights_enabled") is not (time["period"] in ("evening", "night"))
            or not isinstance(weather, dict) or weather.get("mode") not in ("clear", "overcast", "rain", "snow", "fog")
            or not lighting_number(weather.get("strength"), 0, 1)
            or (weather["mode"] == "clear" and weather["strength"] != 0)):
        raise ComparisonError("INVALID_LIGHTING_TIME")
    sun, sky, shadow, atmosphere = (time.get(key) for key in ("sun", "sky", "shadow", "atmosphere"))
    if not all(isinstance(item, dict) for item in (sun, sky, shadow, atmosphere)):
        raise ComparisonError("INVALID_LIGHTING_SUN_SHADOW")
    camera = shadow.get("camera")
    if (not lighting_number(sun.get("azimuth_deg"), 0, 360)
            or not lighting_number(sun.get("elevation_deg"), -90, 90)
            or not lighting_integer(sun.get("color"), 0, 0xFFFFFF)
            or not lighting_number(sun.get("intensity"), 0)
            or any(not lighting_integer(sky.get(key), 0, 0xFFFFFF)
                   for key in ("background_color", "color", "ground_color"))
            or not lighting_number(sky.get("intensity"), 0)
            or not lighting_number(sky.get("weather_tint_scale"), 0, 1)
            or not lighting_integer(atmosphere.get("background_color"), 0, 0xFFFFFF)
            or "fog_color" not in atmosphere
            or (atmosphere["fog_color"] is not None and not lighting_integer(atmosphere["fog_color"], 0, 0xFFFFFF))
            or any(not lighting_number(atmosphere.get(key), 0)
                   for key in ("fog_density_per_m", "sun_intensity", "sky_intensity", "exposure"))
            or atmosphere["exposure"] == 0
            or not lighting_integer(shadow.get("map_size"), 1)
            or not lighting_number(shadow.get("half_extent_m"), 0) or shadow["half_extent_m"] == 0
            or not lighting_number(shadow.get("bias"))
            or any(not lighting_number(shadow.get(key), 0) for key in ("normal_bias", "radius"))
            or ("requested_enabled" in shadow and type(shadow["requested_enabled"]) is not bool)
            or shadow.get("enabled") is not (shadow.get("requested_enabled", True) and sun["intensity"] > 0)
            or not lighting_vector(shadow.get("focus_m"), 2)
            or not lighting_vector(shadow.get("sun_position_world_m"), 3)
            or not isinstance(camera, dict)
            or any(not lighting_number(camera.get(key)) for key in ("left", "right", "bottom", "top", "near", "far"))
            or camera["left"] >= camera["right"] or camera["bottom"] >= camera["top"]
            or camera["near"] <= 0 or camera["far"] <= camera["near"]):
        raise ComparisonError("INVALID_LIGHTING_SUN_SHADOW")


def validate_streetlight_condition(lamps: dict, time: dict) -> None:
    if (lamps.get("schema") != "firelane.gis-streetlights.v1"
            or not isinstance(lamps.get("revision"), str) or not lamps["revision"].strip()
            or lamps.get("source_kind") != "GIS_POSITION_WITH_SIMULATED_LIGHTS"
            or lamps.get("position_status") != "GIS_SOURCE_NO_SNAP" or lamps.get("is_measured") is not False
            or lamps.get("period") != time["period"] or lamps.get("enabled") is not time["streetlights_enabled"]):
        raise ComparisonError("INVALID_LIGHTING_STREETLIGHTS")
    source, frame, params = (lamps.get(key) for key in ("source", "frame", "parameters"))
    if not all(isinstance(item, dict) for item in (source, frame, params)):
        raise ComparisonError("INVALID_LIGHTING_STREETLIGHTS")
    ids = lamps.get("active_ids")
    if (source.get("path") != "web/data/lightpoles.geojson"
            or not isinstance(source.get("sha256"), str) or not re.fullmatch(r"[a-f0-9]{64}", source["sha256"])
            or not lighting_integer(source.get("count"))
            or frame.get("metric_crs") != "EPSG:5186" or frame.get("units") != "m"
            or frame.get("ground_axes") != ["east", "north"] or not lighting_vector(frame.get("origin"), 2)
            or not lighting_integer(lamps.get("rendered_count")) or not lighting_integer(lamps.get("outside_count"))
            or lamps["rendered_count"] + lamps["outside_count"] != source["count"]
            or any(not lighting_number(params.get(key), 0) or params[key] == 0 for key in (
                "height_m", "arm_length_m", "pole_radius_m", "light_intensity_cd", "light_distance_m",
                "light_angle_rad", "light_decay", "selection_radius_m"))
            or params["light_angle_rad"] > math.pi / 2 or not lighting_number(params.get("light_penumbra"), 0, 1)
            or not lighting_integer(params.get("max_active_lights"), 1) or params.get("cast_shadow") is not False
            or params.get("orientation_basis") != "NEAREST_GIS_ROAD_DISPLAY_CENTERLINE"
            or not isinstance(ids, list) or len(ids) > params["max_active_lights"] or len(ids) > lamps["rendered_count"]
            or (not lamps["enabled"] and ids)
            or any(not isinstance(item, str) or not re.fullmatch(r"lightpole-record:(0|[1-9][0-9]*)", item)
                   or not lighting_integer(int(item.split(":")[1]), 0, source["count"] - 1) for item in ids)
            or len(set(ids)) != len(ids)):
        raise ComparisonError("INVALID_LIGHTING_STREETLIGHTS")


def load_capture(path: Path) -> dict:
    path = path.expanduser().resolve()
    document = read_json(path, 512 * 1024)
    if document.get("schema") not in CAPTURE_SCHEMAS or document.get("source_kind") != "simulation":
        raise ComparisonError("SYNTHETIC_CAPTURE_SIDECAR_REQUIRED")
    image = sibling_file(path, document.get("filename"))
    photo, source = segmentation.load_photo(image)
    photo.close()
    if (source["sha256"] != document.get("image_sha256")
            or (source["width"], source["height"]) != (document.get("width"), document.get("height"))):
        raise ComparisonError("CAPTURE_IMAGE_HASH_OR_SIZE_MISMATCH")
    metadata = document.get("metadata", {})
    if not isinstance(metadata, dict):
        raise ComparisonError("CAPTURE_METADATA_REQUIRED")
    camera, scene, placements = (metadata.get(key) for key in ("camera", "scene", "placement_snapshot"))
    if (not isinstance(camera, dict) or not camera.get("config") or not camera.get("pose")
            or not isinstance(scene, dict) or any(key not in scene for key in SCENE_KEYS)
            or not isinstance(placements, dict) or not isinstance(placements.get("placements"), list)):
        raise ComparisonError("REPRODUCIBLE_CAMERA_SCENE_AND_PLACEMENTS_REQUIRED")
    # Screen numbering/names do not change physical camera or scene conditions.
    comparison_camera = {key: value for key, value in camera.items()
                         if key not in {"direction_number", "display_label"}}
    condition = {"camera": comparison_camera, "scene": {key: scene[key] for key in SCENE_KEYS},
                 "placement_snapshot": placements, "image_size": [source["width"], source["height"]],
                 "fault_simulation": fault_condition(metadata, camera=camera),
                 "weather": weather_condition(metadata), "lighting": lighting_condition(metadata),
                 "roadside_walls": roadside_wall_condition(scene)}
    result = {"sidecar": str(path), "sidecar_sha256": segmentation.sha256_file(path),
              "image": str(image), "source": source, "conditions": condition, "road_mask": None,
              "appearance_revision": scene.get("appearance_revision")}
    mask_info = document.get("road_mask")
    if mask_info is not None:
        label_space = mask_info.get("label_space") if isinstance(mask_info, dict) else None
        road_value = ROAD_MASK_VALUES.get(label_space) if isinstance(label_space, str) else None
        labels = mask_info.get("labels") if isinstance(mask_info, dict) else None
        if (not isinstance(mask_info, dict)
                or road_value is None
                or mask_info.get("encoding") != "PNG_UINT8"
                or not isinstance(labels, dict) or labels != {"nonroad": 0, "road": road_value}
                or any(type(value) is not int for value in labels.values())
                or mask_info.get("visibility") != "VISIBLE_ONLY"
                or mask_info.get("paired_image_sha256") != source["sha256"]):
            raise ComparisonError("UNSUPPORTED_OR_UNPAIRED_GROUND_TRUTH")
        mask = sibling_file(path, mask_info.get("filename"))
        if segmentation.sha256_file(mask) != mask_info.get("sha256"):
            raise ComparisonError("GROUND_TRUTH_HASH_MISMATCH")
        with Image.open(mask) as opened:
            if (opened.format != "PNG" or opened.mode != "L"
                    or opened.size != (source["width"], source["height"])
                    or opened.size != (mask_info.get("width"), mask_info.get("height"))
                    or any(value not in (0, road_value) for value in np.unique(np.asarray(opened)))):
                encoding_name = "ZERO_ONE" if road_value == 1 else "ZERO_255"
                raise ComparisonError(f"GROUND_TRUTH_MUST_BE_SAME_SIZE_UINT8_{encoding_name}_PNG")
        result["road_mask"] = {"path": str(mask), "sha256": mask_info["sha256"],
                               "label_space": label_space, "road_value": road_value}
    return result


def decode_prediction(payload: dict, source: dict) -> np.ndarray:
    expected = segmentation.build_preview({"sha256": "0" * 64, "width": 1, "height": 1}, [0], 0)
    seconds = payload.get("inference_seconds")
    if (set(payload) != set(expected)
            or payload.get("schema") != segmentation.SCHEMA or payload.get("source") != source
            or payload.get("model") != expected["model"]
            or payload.get("labels") != list(segmentation.LABELS)
            or payload.get("width_m", "missing") is not None
            or payload.get("passability", "missing") is not None
            or type(seconds) not in (float, int) or not math.isfinite(seconds) or seconds < 0):
        raise ComparisonError("PREDICTION_CONTRACT_OR_IMAGE_IDENTITY_MISMATCH")
    mask = payload.get("mask", {})
    size = segmentation.mask_size(source["width"], source["height"])
    if not isinstance(mask, dict) or (mask.get("width"), mask.get("height")) != size:
        raise ComparisonError("PREDICTION_MASK_SIZE_MISMATCH")
    runs = mask.get("runs")
    if not isinstance(runs, list) or not 1 <= len(runs) <= size[0] * size[1]:
        raise ComparisonError("INVALID_PREDICTION_RUNS")
    labels = np.empty(size[0] * size[1], dtype=np.uint8)
    cursor = 0
    for run in runs:
        if (not isinstance(run, list) or len(run) != 2
                or any(type(value) is not int for value in run)
                or not 0 <= run[0] < len(segmentation.LABELS) or run[1] < 1
                or cursor + run[1] > labels.size):
            raise ComparisonError("INVALID_PREDICTION_RUNS")
        labels[cursor:cursor + run[1]] = run[0]
        cursor += run[1]
    if cursor != labels.size:
        raise ComparisonError("INCOMPLETE_PREDICTION_RUNS")
    return labels.reshape(size[1], size[0])


def road_metrics(prediction: np.ndarray, mask_path: Path, *, road_value: int = 1) -> dict:
    # Keep legacy direct callers while requiring explicit v2 decoding from its JSON contract.
    if type(road_value) is not int or road_value not in ROAD_MASK_VALUES.values():
        raise ComparisonError("UNSUPPORTED_GROUND_TRUTH_ROAD_VALUE")
    with Image.open(mask_path) as truth:
        if (truth.format != "PNG" or truth.mode != "L"
                or any(value not in (0, road_value) for value in np.unique(np.asarray(truth)))):
            raise ComparisonError("GROUND_TRUTH_PIXELS_DO_NOT_MATCH_DECLARED_LABELS")
        # Match the worker's aspect-preserving output, without creating intermediate labels.
        resized = truth.resize((prediction.shape[1], prediction.shape[0]), Image.Resampling.NEAREST)
        actual = np.asarray(resized) == road_value
    predicted = prediction == 0  # Cityscapes road trainId, distinct from binary truth background=0.
    tp = int(np.count_nonzero(actual & predicted))
    fp = int(np.count_nonzero(~actual & predicted))
    fn = int(np.count_nonzero(actual & ~predicted))
    pixels = int(actual.size)
    return {"status": "EVALUATED", "mask_width": prediction.shape[1], "mask_height": prediction.shape[0],
            "true_positive": tp, "false_positive": fp, "false_negative": fn,
            "true_negative": pixels - tp - fp - fn,
            "iou": tp / (tp + fp + fn) if tp + fp + fn else None,
            "precision": tp / (tp + fp) if tp + fp else None,
            "recall": tp / (tp + fn) if tp + fn else None,
            "predicted_road_fraction": (tp + fp) / pixels,
            "ground_truth_road_fraction": (tp + fn) / pixels,
            "undefined_metrics": [name for name, denominator in
                                  (("iou", tp + fp + fn), ("precision", tp + fp), ("recall", tp + fn))
                                  if not denominator]}


def run_worker(command: list[str], timeout: float) -> subprocess.CompletedProcess:
    return subprocess.run(command, capture_output=True, timeout=timeout, check=False,
                          env={**os.environ, "PYTHONDONTWRITEBYTECODE": "1", "HF_HUB_OFFLINE": "1",
                               "TRANSFORMERS_OFFLINE": "1", "HF_HUB_DISABLE_TELEMETRY": "1"})


def worker_diagnostic(stderr: bytes) -> dict | None:
    """Keep only segment_photo's safe failure record, never arbitrary stderr/tracebacks."""
    for line in stderr.decode("utf-8", errors="replace").splitlines():
        for field in ("reason", "error_type"):
            prefix = f"segmentation_preview_failed {field}="
            if not line.startswith(prefix):
                continue
            value = line[len(prefix):]
            if field == "error_type" and not re.fullmatch(r"[A-Za-z][A-Za-z0-9_]{0,63}", value):
                continue
            # Existing PreviewError messages are path-free validation text.
            return {field: "".join(char for char in value if char.isprintable())[:400]}
    return None


def compare(before: Path, after: Path, model_dir: Path, worker: list[str],
            output: Path, timeout: float) -> dict:
    report = {"schema": SCHEMA, "created_at": datetime.now(UTC).isoformat(), "status": "NOT_RUN",
              "purpose": "SYNTHETIC_VISIBLE_ROAD_SEGMENTATION_REGRESSION",
              "width_accuracy": None, "passability": None, "cases": {},
              "label_mapping": {"prediction_road_train_id": 0,
                                "ground_truth_road_value_path": "cases.<case>.road_mask.road_value",
                                "ground_truth_nonroad_value": 0, "resize": "NEAREST"},
              "model": {"id": segmentation.MODEL_ID, "revision": segmentation.MODEL_REVISION,
                        "weights_sha256": segmentation.WEIGHTS_SHA256},
              "required_runtime_packages": ["torch", "transformers", "safetensors", "Pillow", "numpy"],
              "limitations": ["Synthetic visible road, not real-world ground truth.",
                              "Before/after tuning evidence is not an independent accuracy evaluation.",
                              "Road segmentation metrics do not establish width accuracy or passability."],
              "requested_inputs": {"before": str(before.resolve()), "after": str(after.resolve())}}
    script = str(Path(segmentation.__file__).resolve())
    evidence_dir = output.with_name(output.stem + "_evidence")
    try:
        captures = {name: load_capture(path) for name, path in (("before", before), ("after", after))}
        for name, capture in captures.items():
            report["cases"][name] = {**capture, "inference_status": "NOT_RUN", "metrics": {
                "status": "NOT_EVALUATED", "reason": "INFERENCE_NOT_RUN"},
                "replay_argv": [*worker, script, "--photo", capture["image"], "--model-dir", str(model_dir),
                                "--output", str(evidence_dir / f"{name}.json")]}
        differences = [key for key in captures["before"]["conditions"]
                       if captures["before"]["conditions"][key] != captures["after"]["conditions"][key]]
        report["conditions"] = {"status": "MATCH" if not differences else "MISMATCH",
                                "different_fields": differences}
        if differences:
            report["reason"] = "CAMERA_SCENE_OR_PLACEMENTS_CHANGED"
            return report
        try:
            segmentation.verify_model_files(model_dir)
        except (OSError, ValueError, TypeError, AttributeError):
            report["reason"] = "PINNED_LOCAL_MODEL_MISSING_OR_INVALID"
            report["required_model_files"] = ["config.json", "preprocessor_config.json", "model.safetensors"]
            report["missing_model_files"] = [name for name in report["required_model_files"]
                                             if not (model_dir / name).is_file()]
            return report
        try:
            ready = run_worker([*worker, script, "--check-runtime"], min(timeout, 15))
            if ready.returncode or json.loads(ready.stdout).get("available") is not True:
                report["reason"] = "PYTHON_RUNTIME_DEPENDENCIES_UNAVAILABLE"
                return report
        except (OSError, subprocess.TimeoutExpired, ValueError, AttributeError):
            report["reason"] = "PYTHON_RUNTIME_CHECK_FAILED"
            return report
        evidence_dir.mkdir()  # Exclusive: preserve existing evidence, including a prior failed run.
        for name, case in report["cases"].items():
            try:
                completed = run_worker(case["replay_argv"], timeout)
                if completed.returncode:
                    case.update(inference_status="FAILED", reason="SEGFORMER_WORKER_FAILED",
                                worker_exit_code=completed.returncode)
                    diagnostic = worker_diagnostic(completed.stderr)
                    if diagnostic:
                        case["worker_diagnostic"] = diagnostic
                    continue
                prediction_path = evidence_dir / f"{name}.json"
                payload = read_json(prediction_path)
                prediction = decode_prediction(payload, case["source"])
                if segmentation.sha256_file(Path(case["image"])) != case["source"]["sha256"]:
                    raise ComparisonError("CAPTURE_CHANGED_DURING_INFERENCE")
                if segmentation.sha256_file(Path(case["sidecar"])) != case["sidecar_sha256"]:
                    raise ComparisonError("CAPTURE_METADATA_CHANGED_DURING_INFERENCE")
                case.update(inference_status="COMPLETED", prediction=str(prediction_path),
                            prediction_sha256=segmentation.sha256_file(prediction_path),
                            inference_seconds=payload.get("inference_seconds"))
                if case["road_mask"]:
                    mask = Path(case["road_mask"]["path"])
                    if segmentation.sha256_file(mask) != case["road_mask"]["sha256"]:
                        raise ComparisonError("GROUND_TRUTH_CHANGED_DURING_INFERENCE")
                    case["metrics"] = road_metrics(prediction, mask, road_value=case["road_mask"]["road_value"])
                else:
                    case["metrics"] = {"status": "NOT_EVALUATED", "reason": "GROUND_TRUTH_NOT_CAPTURED"}
            except subprocess.TimeoutExpired:
                case.update(inference_status="FAILED", reason="SEGFORMER_WORKER_TIMEOUT", timeout_seconds=timeout)
            except (OSError, ValueError) as exc:
                case.update(inference_status="FAILED", reason=str(exc) if isinstance(exc, ComparisonError)
                            else "INFERENCE_OUTPUT_UNAVAILABLE")
        success = sum(case["inference_status"] == "COMPLETED" for case in report["cases"].values())
        report["status"] = "COMPLETED" if success == 2 else "PARTIAL" if success else "FAILED"
        metrics = [report["cases"][name]["metrics"] for name in ("before", "after")]
        if all(item["status"] == "EVALUATED" for item in metrics):
            report["after_minus_before"] = {
                key: metrics[1][key] - metrics[0][key]
                if metrics[0][key] is not None and metrics[1][key] is not None else None
                for key in ("iou", "precision", "recall", "predicted_road_fraction")}
    except (OSError, ValueError) as exc:
        report["reason"] = str(exc) if isinstance(exc, ComparisonError) else "LOCAL_INPUT_OR_EVIDENCE_IO_FAILED"
    return report


def main(argv: list[str] | None = None) -> int:
    from serve import model_directory, worker_python

    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--before", type=Path, required=True, help="Original saved capture JSON sidecar")
    parser.add_argument("--after", type=Path, required=True, help="Changed saved capture JSON sidecar")
    parser.add_argument("--model-dir", type=Path, help="Existing pinned SegFormer model directory")
    parser.add_argument("--python", help="Existing AI Python executable, one path rather than shell arguments")
    parser.add_argument("--timeout", type=float, default=120, help="Maximum seconds per CPU inference")
    parser.add_argument("--output", type=Path, help="New report JSON outside repository; defaults to OS temp")
    args = parser.parse_args(argv)
    if not math.isfinite(args.timeout) or args.timeout <= 0:
        parser.error("--timeout must be finite and positive")
    output = args.output or Path(tempfile.gettempdir()) / f"firelane-capture-comparison-{uuid.uuid4().hex}.json"
    try:
        output = segmentation.validate_output(output)
        report = compare(args.before, args.after, model_directory(args.model_dir),
                         [args.python] if args.python else worker_python(), output, args.timeout)
        # A replay needs a fresh output because this tool never overwrites prior evidence.
        report["replay_argv"] = [sys.executable, str(Path(__file__).resolve()),
                                 "--before", str(args.before.resolve()), "--after", str(args.after.resolve()),
                                 "--model-dir", str(model_directory(args.model_dir)),
                                 "--timeout", str(args.timeout),
                                 "--output", str(output.with_name(output.stem + "_rerun.json"))]
        if args.python:
            report["replay_argv"].extend(["--python", args.python])
        segmentation.write_preview(output, report)
    except (OSError, ValueError):
        print("capture_comparison_failed reason=REPORT_OUTPUT_UNAVAILABLE", file=sys.stderr)
        return 2
    print(f"capture_comparison_written status={report['status']} output={output}")
    return 0 if report["status"] == "COMPLETED" else 2


if __name__ == "__main__":
    raise SystemExit(main())
