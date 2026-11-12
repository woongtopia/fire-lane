"""Independent post-run EXP13 RLE, speed, repeat, and Pareto audit.

Run only after model timing and evaluation end. No product/runner/evaluator
implementation is imported, and no trained-model inference is performed.
"""
from __future__ import annotations

import argparse
import hashlib
import importlib.metadata
import json
import math
import os
import re
import sys
import traceback
from collections import Counter
from datetime import UTC, datetime
from pathlib import Path

import numpy as np
from PIL import Image, ImageOps

HERE = Path(__file__).resolve().parent
COUNTS = ("true_positive", "false_positive", "false_negative", "true_negative")
SCORES = ("iou", "precision", "recall")
VARIANTS = ("square-512", "native-768", "native-896", "native-1024", "square-1024")
TIMES = ("processor_call_seconds", "inference_seconds", "measured_total_seconds", "wall_seconds")
DIMS = ((512,512), (768,432), (896,504), (1024,576), (1024,1024))
CONDITIONS = ("all", "shadow-on", "shadow-off")


def read_json(path):
    return json.loads(Path(path).read_text(encoding="utf-8"))


def sha256(path):
    digest = hashlib.sha256()
    with Path(path).open("rb") as stream:
        for block in iter(lambda: stream.read(1024 * 1024), b""):
            digest.update(block)
    return digest.hexdigest()


def array_sha256(array):
    return hashlib.sha256(np.ascontiguousarray(array).tobytes()).hexdigest()


def artifact(path):
    path = Path(path).resolve()
    return {"path": str(path), "sha256": sha256(path)}


class Audit:
    def __init__(self):
        self.counts = Counter()

    def check(self, condition, message, category="general"):
        self.counts[category] += 1
        if not condition:
            raise AssertionError(message)

    def equal(self, actual, expected, message, category="general"):
        if isinstance(expected, float):
            valid = (type(actual) in (int, float) and math.isfinite(actual)
                     and math.isclose(actual, expected, rel_tol=1e-12, abs_tol=1e-12))
        else:
            valid = actual == expected
        self.check(valid, f"{message}: observed={actual!r}, expected={expected!r}", category)


def decode_rle(payload, audit, label):
    mask = payload["mask"]
    audit.check(type(mask["width"]) is int and type(mask["height"]) is int
                and mask["width"] == 1024 and mask["height"] in (576, 432, 288),
                label + " output size", "rle")
    runs = mask["runs"]
    audit.check(isinstance(runs, list) and 0 < len(runs) <= mask["width"] * mask["height"],
                label + " bounded runs", "rle")
    audit.check(all(isinstance(run, list) and len(run) == 2
                    and type(run[0]) is int and 0 <= run[0] < 19
                    and type(run[1]) is int and run[1] > 0 for run in runs),
                label + " RLE values", "rle")
    pairs = np.asarray(runs, dtype=np.int64)
    audit.equal(int(pairs[:, 1].sum()), mask["width"] * mask["height"],
                label + " run length", "rle")
    return np.repeat(pairs[:, 0], pairs[:, 1]).astype(np.uint8).reshape(mask["height"], mask["width"])


def counts_to_scores(counts):
    tp, fp, fn, _ = (counts[key] for key in COUNTS)
    return {"iou": tp / (tp + fp + fn) if tp + fp + fn else None,
            "precision": tp / (tp + fp) if tp + fp else None,
            "recall": tp / (tp + fn) if tp + fn else None}


def pixel_metrics(labels, actual_road):
    predicted_road = labels == 0
    tp = int(np.count_nonzero(predicted_road & actual_road))
    fp = int(np.count_nonzero(predicted_road & ~actual_road))
    fn = int(np.count_nonzero(~predicted_road & actual_road))
    tn = int(np.count_nonzero(~predicted_road & ~actual_road))
    counts = dict(zip(COUNTS, (tp, fp, fn, tn), strict=True))
    scores = counts_to_scores(counts)
    return {"status": "EVALUATED", "mask_width": labels.shape[1], "mask_height": labels.shape[0],
            **counts, **scores, "predicted_road_fraction": (tp + fp) / labels.size,
            "ground_truth_road_fraction": (tp + fn) / labels.size,
            "undefined_metrics": [key for key in SCORES if scores[key] is None]}


def assert_metrics(audit, actual, expected, label, *, category="metrics"):
    for key, value in expected.items():
        audit.equal(actual.get(key), value, label + "/" + key, category)


def statistics(values):
    """Independent sorted-linear quantiles; no evaluator/NumPy percentile reuse."""
    values = sorted(float(value) for value in values)
    if not values:
        return {"n": 0, **dict.fromkeys(("median", "p95", "mean", "min", "max", "q25", "q75", "iqr", "std")),
                "percentile_method": "linear", "std_ddof": 0}
    def quantile(fraction):
        position = (len(values) - 1) * fraction
        low, high = math.floor(position), math.ceil(position)
        return values[low] + (values[high] - values[low]) * (position - low)
    mean = sum(values) / len(values)
    q25, q75 = quantile(.25), quantile(.75)
    return {"n": len(values), "median": quantile(.5), "p95": quantile(.95), "mean": mean,
            "min": values[0], "max": values[-1], "q25": q25, "q75": q75, "iqr": q75-q25,
            "std": math.sqrt(sum((value-mean)**2 for value in values)/len(values)),
            "percentile_method": "linear", "std_ddof": 0}


def assert_fields(audit, actual, expected, label, category):
    for key, value in expected.items():
        audit.equal(actual[key], value, label + "/" + key, category)


def delta(before, after):
    return {key: 100*(after[key]-before[key]) if before[key] is not None and after[key] is not None else None for key in SCORES}


def review_inputs(catalog, audit):
    audit.equal(len(catalog["cases"]), 10, "full photo count", "inputs")
    audit.equal(tuple(v["id"] for v in catalog["variants"]), VARIANTS, "five fixed variants", "inputs")
    audit.equal(tuple((v["width"],v["height"]) for v in catalog["variants"]), DIMS, "actual input dimensions", "inputs")
    expected_cases = {(shadow,camera) for shadow in ("shadow-on","shadow-off")
                      for camera in ("GCTV3-1","GCTV2-1","GCTV100-2","GCTV59-2","GCTV93-2")}
    audit.equal({(c["condition"],c["camera"]) for c in catalog["cases"]},expected_cases,"fixed photo factors","inputs")
    truths, references, names = {}, {}, None
    for case in catalog["cases"]:
        cid=case["id"]
        audit.equal((case["crop_height"],case["original_height"],case["crop_top"]),(1080,1080,0),cid+" uncropped","inputs")
        for role,path in case["input"].items():
            audit.equal(sha256(path),case["sha256"][role],cid+" copy "+role,"inputs")
            audit.equal(sha256(case["source"][role]),case["sha256"][role],cid+" original "+role,"inputs")
        with Image.open(case["input"]["image"]) as image:
            audit.equal(image.size,(1920,1080),cid+" RGB size","inputs")
        with Image.open(case["input"]["ground_truth"]) as image:
            audit.equal(image.size,(1920,1080),cid+" GT size","inputs")
            audit.equal(image.mode,"L",cid+" GT mode","inputs")
            audit.check(set(np.unique(np.asarray(image))).issubset({0,255}),cid+" GT labels","inputs")
            truths[cid]=np.asarray(image.resize((1024,576),Image.Resampling.NEAREST))==255
        metadata=read_json(case["input"]["sidecar"])["metadata"]
        audit.equal(metadata["scene"]["roadside_walls"],None,cid+" no walls","inputs")
        audit.equal(metadata["scene"]["appearance_revision"],"weathered-road-v3-gis-surface",cid+" pre-manhole appearance","inputs")
        audit.equal(metadata["lighting"]["time_of_day"]["shadow"]["enabled"],case["condition"]=="shadow-on",cid+" shadows","inputs")
        audit.equal(set(case["references"]),set(VARIANTS)-{"native-896"},cid+" four references only","inputs")
        for variant,ref in case["references"].items():
            audit.equal(sha256(ref["prediction"]),ref["sha256"],cid+" reference copy "+variant,"inputs")
            audit.equal(sha256(ref["source"]),ref["sha256"],cid+" reference original "+variant,"inputs")
            payload=read_json(ref["prediction"])
            width,height=DIMS[VARIANTS.index(variant)]
            audit.equal(payload["source"],{"sha256":case["sha256"]["image"],"width":1920,"height":1080},cid+" reference source","inputs")
            audit.equal(payload["model"],{**catalog["model_identity"],"input_width":width,"input_height":height},cid+" reference model","inputs")
            labels=decode_rle(payload,audit,cid+" reference "+variant)
            references[(cid,variant)]=labels
            audit.equal(array_sha256(labels),ref["previous_labels_sha256"],cid+" reference label hash","inputs")
            audit.equal(array_sha256((labels==0).astype(np.uint8)),ref["previous_road_sha256"],cid+" reference road hash","inputs")
            assert_metrics(audit,ref["previous_metrics"],pixel_metrics(labels,truths[cid]),cid+" reference metrics",category="inputs")
            names=payload["labels"] if names is None else names
            audit.equal(payload["labels"],names,cid+" reference label names","inputs")
    return truths,references,names


def expected_schedule(catalog):
    schedule=[]
    for rnd in range(3):
        for idx,case in enumerate(catalog["cases"]):
            shift=(idx+rnd)%5
            order=VARIANTS[shift:]+VARIANTS[:shift]
            for position,variant in enumerate(order,1):
                schedule.append({"run_index":len(schedule)+1,"round_index":rnd+1,"case_index":idx+1,
                                 "order_position":position,"case_id":case["id"],"variant_id":variant})
    return schedule


def review_runs(catalog, report, summary, truths, references, names, audit):
    rows,warmups=report["results"],report["warmup_results"]
    for collection,prefix,expected in ((rows,"",150),(warmups,"warmup_",5)):
        audit.equal(len(collection),expected,prefix+"slot count","denominators")
        for key,value in {"planned_runs":expected,"attempted_runs":expected,"successful_runs":expected,"failed_runs":0,"not_run_runs":0}.items():
            audit.equal(report[prefix+key],value,prefix+key,"denominators")
        audit.check(all(r["status"]=="EVALUATED" and r["inference_started"] is True for r in collection),prefix+"all actual successes","denominators")
    audit.equal(report["actual_total_forward_calls"],155,"actual total forwards","denominators")
    audit.equal(report["planned_total_forward_calls"],155,"planned total forwards","denominators")
    audit.equal(report["model_loads"],1,"single model load","denominators")
    positions=Counter()
    for row,expected in zip(rows,expected_schedule(catalog), strict=True):
        assert_fields(audit,row,expected,"main schedule","schedule")
        audit.equal(row["phase"],"MEASURED","main phase","schedule")
        positions[(row["variant_id"],row["order_position"])]+=1
    audit.equal(set(positions.values()),{6},"each setting in every position six times","schedule")
    audit.equal(len(positions),25,"all 25 setting-position pairs","schedule")
    for index,row in enumerate(warmups,1):
        assert_fields(audit,row,{"warmup_index":index,"run_index":None,"round_index":None,"case_id":catalog["warmup_case_id"],
                                "phase":"WARMUP","variant_id":VARIANTS[index-1]},"warmup schedule","schedule")
    saved_main={r["run_index"]:r for r in summary["results"]}
    saved_warm={r["warmup_index"]:r for r in summary["warmups"]}
    audit.equal(len(saved_main),150,"evaluation main rows","denominators")
    audit.equal(len(saved_warm),5,"evaluation warmups","denominators")
    cases={c["id"]:c for c in catalog["cases"]}
    first,warm_labels,derived,samples={}, {}, [], {}
    for row in warmups+rows:
        case=cases[row["case_id"]];variant=row["variant_id"];key=(case["id"],variant)
        width,height=DIMS[VARIANTS.index(variant)]
        warm=row["phase"]=="WARMUP"
        label=f"{row['phase']}/{row['warmup_index'] if warm else row['run_index']}/{variant}"
        saved=saved_warm[row["warmup_index"]] if warm else saved_main[row["run_index"]]
        for field in ("run_index","warmup_index","round_index","case_index","order_position","case_id","variant_id","status","inference_started"):
            audit.equal(saved[field],row[field],label+" evaluated identity "+field,"evidence")
        audit.equal(row["actual_input_shape"],[1,3,height,width],label+" tensor shape","evidence")
        audit.equal(row["requested_input_size"],{"width":width,"height":height},label+" input dimensions","evidence")
        payload=read_json(row["prediction_path"])
        audit.equal(sha256(row["prediction_path"]),row["prediction_sha256"],label+" payload hash","evidence")
        audit.equal(payload["schema"],"firelane-exp11-segmentation-v1",label+" experiment payload schema","evidence")
        audit.equal(payload["source"],{"sha256":case["sha256"]["image"],"width":1920,"height":1080},label+" source","evidence")
        audit.equal(payload["model"],{**catalog["model_identity"],"input_width":width,"input_height":height},label+" model","evidence")
        audit.equal(payload["labels"],names,label+" class names","evidence")
        audit.equal(payload["width_m"],None,label+" no width result","evidence")
        audit.equal(payload["passability"],None,label+" no passability result","evidence")
        labels=decode_rle(payload,audit,label);road=(labels==0).astype(np.uint8)
        audit.equal(labels.shape,(576,1024),label+" fixed output grid","evidence")
        for role,hashkey in (("labels","labels_png_sha256"),("road","road_png_sha256"),("processed_rgb","processed_rgb_sha256")):
            audit.equal(sha256(row[role+"_path"]),row[hashkey],label+" "+role+" PNG hash","evidence")
        with Image.open(row["labels_path"]) as image:
            audit.check(np.array_equal(np.asarray(image),labels),label+" raw labels equal PNG","evidence")
        with Image.open(row["road_path"]) as image:
            audit.check(np.array_equal(np.asarray(image),road*255),label+" raw road equals PNG","evidence")
        with Image.open(row["processed_rgb_path"]) as image:
            rgb=np.asarray(image)
            audit.equal(image.mode,"RGB",label+" resized RGB mode","evidence")
            audit.equal(rgb.shape,(height,width,3),label+" resized RGB dimensions","evidence")
        audit.equal(array_sha256(labels),row["labels_sha256"],label+" label byte hash","evidence")
        audit.equal(array_sha256(road),row["road_sha256"],label+" road byte hash","evidence")
        prep=read_json(row["preprocessing_path"])
        audit.equal(prep,row["preprocessing"],label+" preprocessing record","evidence")
        assert_fields(audit,prep,{"size":{"width":width,"height":height},"actual_input_shape":[1,3,height,width],
                                 "input_pixels":width*height,"rgb_raw_sha256":array_sha256(rgb),
                                 "normalized_tensor_sha256":row["normalized_tensor_sha256"],
                                 "processor_call_seconds":row["processor_call_seconds"],"timing_wrapper":"TimedProcessor"},label+" preprocessing","evidence")
        metric=pixel_metrics(labels,truths[case["id"]])
        assert_metrics(audit,row["metrics"],metric,label+" runner metric")
        assert_metrics(audit,saved["metrics"],metric,label+" evaluation metric")
        for name in TIMES:
            audit.check(type(row[name]) in (int,float) and math.isfinite(row[name]) and row[name]>=0,label+" finite "+name,"timing")
            audit.equal(saved[name],row[name],label+" evaluated "+name,"timing")
        audit.equal(row["measured_total_seconds"],row["processor_call_seconds"]+row["inference_seconds"],label+" two-interval sum","timing")
        audit.check(abs(payload["inference_seconds"]-row["inference_seconds"])<=.00000051,label+" serialized timing rounding","timing")
        ref=references.get(key)
        expected_label_delta=int(np.count_nonzero(labels!=ref)) if ref is not None else None
        expected_road_delta=int(np.count_nonzero((labels==0)!=(ref==0))) if ref is not None else None
        assert_fields(audit,row,{"different_label_pixels_vs_reference":expected_label_delta,
                                 "different_road_pixels_vs_reference":expected_road_delta},label+" previous comparison","repeat")
        if ref is not None:
            audit.equal(expected_label_delta,0,label+" unchanged existing 19-class result","repeat")
            audit.equal(expected_road_delta,0,label+" unchanged existing road result","repeat")
        if warm:
            warm_labels[variant]=labels.copy()
        else:
            first.setdefault(key,(row["run_index"],labels.copy()))
            first_index,first_labels=first[key]
            assert_fields(audit,row,{"first_measured_run_index":first_index,
                                     "different_label_pixels_vs_first":int(np.count_nonzero(labels!=first_labels)),
                                     "different_road_pixels_vs_first":int(np.count_nonzero((labels==0)!=(first_labels==0)))},label+" first comparison","repeat")
            audit.check(np.array_equal(labels,first_labels),label+" exact repeated 19-class result","repeat")
            derived.append({**{k:row[k] for k in ("run_index","case_id","condition","camera","variant_id","round_index",*TIMES)},
                            "metric":metric,"labels_sha256":array_sha256(labels),"road_sha256":array_sha256(road)})
            samples.setdefault(variant,row)
        audit.equal(read_json(Path(row["prediction_path"]).parent/"result.json"),row,label+" final saved row","evidence")
    for variant,labels in warm_labels.items():
        audit.check(np.array_equal(labels,first[(catalog["warmup_case_id"],variant)][1]),variant+" warmup/main agreement","repeat")
    return derived,samples


def assert_tree(audit, actual, expected, label, category):
    if isinstance(expected,dict):
        for key,value in expected.items():
            assert_tree(audit,actual[key],value,label+"/"+str(key),category)
    elif isinstance(expected,list):
        audit.equal(len(actual),len(expected),label+" length",category)
        for index,(left,right) in enumerate(zip(actual,expected, strict=True)):
            assert_tree(audit,left,right,label+"/"+str(index),category)
    else:
        audit.equal(actual,expected,label,category)


def review_summary(catalog, summary, rows, audit):
    cells=[]
    by_key={(r["case_id"],r["variant_id"],r["round_index"]):r for r in rows}
    for case in catalog["cases"]:
        for variant in VARIANTS:
            selected=[by_key[(case["id"],variant,rnd)] for rnd in (1,2,3)]
            means={key:sum(row["metric"][key] for row in selected)/3
                   if all(row["metric"][key] is not None for row in selected) else None for key in SCORES}
            ranges={key:{"min":min(row["metric"][key] for row in selected),"max":max(row["metric"][key] for row in selected)}
                    if all(row["metric"][key] is not None for row in selected) else {"min":None,"max":None} for key in SCORES}
            cells.append({"case_id":case["id"],"condition":case["condition"],"camera":case["camera"],"variant_id":variant,
                          "planned_repeats":3,"successful_repeats":3,"complete":True,
                          "unique_labels_sha256":sorted({r["labels_sha256"] for r in selected}),
                          "unique_road_sha256":sorted({r["road_sha256"] for r in selected}),
                          "repeat_labels_identical":len({r["labels_sha256"] for r in selected})==1,
                          "repeat_road_identical":len({r["road_sha256"] for r in selected})==1,
                          "metrics_mean":means,"metrics_range":ranges,
                          "raw_counts_by_round":[{"round_index":r["round_index"],"run_index":r["run_index"],**{key:r["metric"][key] for key in COUNTS}} for r in selected]})
    assert_tree(audit,summary["quality_cells"],cells,"50 quality cells","quality")
    quality,timing,paired,photo_pairs={},{},{},{}
    for variant in VARIANTS:
        quality[variant],timing[variant],paired[variant]={},{},{}
        for condition in CONDITIONS:
            selected=[cell for cell in cells if cell["variant_id"]==variant and (condition=="all" or cell["condition"]==condition)]
            pooled={key:sum(raw[key] for cell in selected for raw in cell["raw_counts_by_round"]) for key in COUNTS}
            quality[variant][condition]={"planned_photos":len(selected),"complete_photos":len(selected),"complete":True,
                "macro":{key:sum(cell["metrics_mean"][key] for cell in selected)/len(selected)
                         if all(cell["metrics_mean"][key] is not None for cell in selected) else None for key in SCORES},
                "defined_photo_counts":{key:sum(cell["metrics_mean"][key] is not None for cell in selected) for key in SCORES},
                "pooled":{**pooled,"pixels":sum(pooled.values()),**counts_to_scores(pooled)},
                "all_repeat_labels_identical":all(cell["repeat_labels_identical"] for cell in selected),
                "all_repeat_road_identical":all(cell["repeat_road_identical"] for cell in selected)}
        for group in ("all","round-1","round-2","round-3"):
            selected=[r for r in rows if r["variant_id"]==variant and (group=="all" or r["round_index"]==int(group[-1]))]
            timing[variant][group]={"planned_runs":len(selected),"successful_runs":len(selected),
                                    **{key:statistics([r[key] for r in selected]) for key in TIMES}}
            pairs=[]
            for row in selected:
                baseline=by_key[(row["case_id"],"square-512",row["round_index"])]
                before,after=baseline["measured_total_seconds"],row["measured_total_seconds"]
                pairs.append({"case_id":row["case_id"],"round_index":row["round_index"],"baseline_run_index":baseline["run_index"],
                              "variant_run_index":row["run_index"],"baseline_seconds":before,"variant_seconds":after,
                              "ratio":after/before,"delta_seconds":after-before})
            paired[variant][group]={"planned_pairs":len(selected),"valid_pairs":len(pairs),"pairs":pairs,
                                    "ratio":statistics([p["ratio"] for p in pairs]),"delta_seconds":statistics([p["delta_seconds"] for p in pairs])}
        pairs=[]
        for case in catalog["cases"]:
            before=statistics([by_key[(case["id"],"square-512",rnd)]["measured_total_seconds"] for rnd in (1,2,3)])["median"]
            after=statistics([by_key[(case["id"],variant,rnd)]["measured_total_seconds"] for rnd in (1,2,3)])["median"]
            pairs.append({"case_id":case["id"],"condition":case["condition"],"camera":case["camera"],
                          "baseline_median_seconds":before,"variant_median_seconds":after,"ratio":after/before,"delta_seconds":after-before})
        photo_pairs[variant]={"planned_photos":10,"complete_pairs":10,"pairs":pairs,
                              "ratio":statistics([p["ratio"] for p in pairs]),"delta_seconds":statistics([p["delta_seconds"] for p in pairs])}
    assert_tree(audit,summary["quality"],quality,"quality N10/5","quality")
    assert_tree(audit,summary["timing"],timing,"timing including independent p95","timing_statistics")
    assert_tree(audit,summary["paired_timing"],paired,"paired same round","paired")
    assert_tree(audit,summary["paired_photo_medians"],photo_pairs,"paired photo medians","paired")
    cells_by_key={(cell["case_id"],cell["variant_id"]):cell for cell in cells}
    gates=[]
    for variant in VARIANTS[1:]:
        before,after=quality["square-512"]["all"],quality[variant]["all"]
        defined=all(before["defined_photo_counts"][key]==after["defined_photo_counts"][key]==10 for key in SCORES)
        checks={"all_photos_complete_and_defined":defined,
                "iou_increased":defined and after["macro"]["iou"]>before["macro"]["iou"],
                "precision_not_lower":defined and after["macro"]["precision"]>=before["macro"]["precision"],
                "recall_not_lower":defined and after["macro"]["recall"]>=before["macro"]["recall"]}
        checks["passes"]=all(checks.values())
        details=[{"case_id":case["id"],"condition":case["condition"],"camera":case["camera"],
                  "delta_percentage_points":delta(cells_by_key[(case["id"],"square-512")]["metrics_mean"],cells_by_key[(case["id"],variant)]["metrics_mean"])} for case in catalog["cases"]]
        gates.append({"variant_id":variant,"checks":checks,"macro_delta_percentage_points":delta(before["macro"],after["macro"]),
                      "per_case_deltas":details,"regression_counts":{key:sum(item["delta_percentage_points"][key] is not None and item["delta_percentage_points"][key]<0 for item in details) for key in SCORES}})
    assert_tree(audit,summary["quality_protection"],gates,"quality protection separate from Pareto","selection")
    points=[{"variant_id":variant,"median_seconds":timing[variant]["all"]["measured_total_seconds"]["median"],
             **quality[variant]["all"]["macro"]} for variant in VARIANTS]
    for point in points:
        dominated=[other["variant_id"] for other in points if other["variant_id"]!=point["variant_id"]
                   and other["median_seconds"]<=point["median_seconds"] and other["iou"]>=point["iou"]
                   and (other["median_seconds"]<point["median_seconds"] or other["iou"]>point["iou"])]
        point.update(dominated_by=sorted(dominated),on_frontier=not dominated)
    audit.equal(summary["pareto"]["protection_gate_used_to_filter"],False,"Pareto keeps P/R tradeoffs","selection")
    assert_tree(audit,summary["pareto"]["points"],points,"Pareto direct dominance check","selection")
    table=[]
    for variant,dimensions in zip(VARIANTS,DIMS, strict=True):
        time=timing[variant]["all"];q=quality[variant]["all"]["macro"]
        gate=next((g for g in gates if g["variant_id"]==variant),None)
        table.append({"variant_id":variant,"input_size":list(dimensions),"macro":q,
                      "median_seconds":time["measured_total_seconds"]["median"],"p95_seconds":time["measured_total_seconds"]["p95"],
                      "inference_median_seconds":time["inference_seconds"]["median"],
                      "delta_vs_square512_percentage_points":delta(quality["square-512"]["all"]["macro"],q),
                      "delta_vs_square1024_percentage_points":delta(quality["square-1024"]["all"]["macro"],q),
                      "time_reduction_vs_square1024_percent":100*(1-time["measured_total_seconds"]["median"]/timing["square-1024"]["all"]["measured_total_seconds"]["median"]),
                      "quality_protection_passes":gate["checks"]["passes"] if gate else None,
                      "on_pareto_frontier":next(p["on_frontier"] for p in points if p["variant_id"]==variant)})
    assert_tree(audit,summary["comparison_table"],table,"human table source numbers","selection")
    return {"quality_cells":len(cells),"quality_photos_per_setting":10,"timings_per_setting":30,
            "timing_groups":20,"statistic_bundles":80,"paired_photo_cells":50,"quality_gates":4,
            "pareto_frontier":[point["variant_id"] for point in points if point["on_frontier"]]}


def review_preprocessing(catalog, samples, audit):
    for key in ("HF_HUB_OFFLINE","TRANSFORMERS_OFFLINE","HF_HUB_DISABLE_TELEMETRY"):
        os.environ[key]="1"
    from transformers import SegformerImageProcessor
    cases={case["id"]:case for case in catalog["cases"]}
    checked=[]
    for variant in VARIANTS:
        row=samples[variant];case=cases[row["case_id"]];prep=row["preprocessing"]
        width,height=DIMS[VARIANTS.index(variant)]
        processor=SegformerImageProcessor.from_pretrained(catalog["model_dir"],local_files_only=True,
                    do_resize=True,size={"width":width,"height":height},do_reduce_labels=False)
        with Image.open(case["input"]["image"]) as original:
            photo=ImageOps.exif_transpose(original).convert("RGB")
        try:
            values=processor(images=photo,return_tensors="pt")["pixel_values"].detach().cpu().numpy()
            rgb=processor.resize(np.asarray(photo),size={"width":width,"height":height},resample=processor.resample,
                                 input_data_format="channels_last",data_format="channels_last")
        finally:
            photo.close()
        audit.equal(list(values.shape),[1,3,height,width],variant+" independent tensor dimensions","processor_sample")
        audit.equal(str(values.dtype),prep["tensor_dtype"],variant+" independent tensor dtype","processor_sample")
        audit.equal(array_sha256(values),prep["normalized_tensor_sha256"],variant+" normalized tensor hash","processor_sample")
        audit.equal(array_sha256(rgb),prep["rgb_raw_sha256"],variant+" resized RGB hash","processor_sample")
        for key in ("do_resize","do_rescale","rescale_factor","do_normalize","image_mean","image_std","do_reduce_labels"):
            audit.equal(getattr(processor,key),prep[key],variant+" processor "+key,"processor_sample")
        audit.equal(int(processor.resample),prep["resample"],variant+" resampling","processor_sample")
        checked.append({"variant_id":variant,"case_id":case["id"],"run_index":row["run_index"],
                        "actual_tensor_shape":list(values.shape),"status":"PASS"})
    return checked


def main(argv=None):
    parser=argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--catalog",type=Path,default=HERE/"catalog.json")
    parser.add_argument("--results",type=Path,default=HERE/"attempt-01/results.json")
    parser.add_argument("--summary",type=Path,default=HERE/"evaluation-attempt-01/comparison-summary.json")
    parser.add_argument("--output",type=Path,default=HERE/"independent-review.json")
    args=parser.parse_args(argv)
    if args.output.exists():
        raise FileExistsError("Preserve prior audits; select a new output rather than overwriting")
    for stream in (sys.stdout,sys.stderr):
        if hasattr(stream,"reconfigure"):
            stream.reconfigure(encoding="utf-8",errors="replace")
    audit=Audit()
    review={"status":"FAILED","exit_code":1,"created_at":datetime.now(UTC).isoformat(),
            "scope":"Independent saved-RLE/GT/repeat/timing-quantile/Pareto audit after inference ends. No model forward, product edit or evaluator import.",
            "reviewer":"wall_experiment_design; independent of runner and evaluator authors"}
    try:
        catalog,report,summary=(read_json(path) for path in (args.catalog,args.results,args.summary))
        review["experiment_id"]=catalog["experiment_id"]
        paths={"runner_results":args.results,"comparison_summary":args.summary,"catalog":args.catalog,
               "runner_script":HERE/"runner.py","evaluate_script":HERE/"evaluator.py",
               "independent_review_script":Path(__file__)}
        review["reviewed_artifacts"]={key:artifact(path) for key,path in paths.items()}
        audit.equal(report["status"],"EVALUATED","completed runner before audit","integrity")
        audit.equal(report["exit_code"],0,"runner exit0","integrity")
        audit.equal(summary["status"],"EVALUATED","completed evaluator before audit","integrity")
        for label,value in (("runner",report),("evaluator",summary)):
            audit.equal(value["experiment_id"],catalog["experiment_id"],label+" experiment ID","integrity")
        audit.equal(summary["catalog"]["sha256"],sha256(args.catalog),"evaluation catalog binding","integrity")
        audit.equal(summary["runner_report"]["sha256"],sha256(args.results),"evaluation runner binding","integrity")
        audit.equal(summary["script_sha256"],sha256(HERE/"evaluator.py"),"evaluation code binding","integrity")
        audit.equal(summary["primary_time"],"measured_total_seconds","registered primary timing axis","integrity")
        audit.equal(summary["timing_scopes"],report["timing_scopes"],"timing scope description","integrity")
        for prefix,number in (("",150),("warmup_",5)):
            for key,expected in {"planned_runs":number,"attempted_runs":number,"successful_runs":number,"failed_runs":0,"not_run_runs":0}.items():
                audit.equal(summary[prefix+key],expected,"evaluator "+prefix+key,"denominators")
        audit.equal(summary["actual_total_forward_calls"],155,"evaluator forward denominator","denominators")
        audit.equal(summary["model_loads"],1,"evaluator model loads","denominators")
        audit.equal(summary["model_load_seconds"],report["model_load_seconds"],"model load outside primary timing","timing")
        audit.equal(report["fingerprints_before"],report["fingerprints_after"],"source/model before-after hashes","integrity")
        audit.equal(report["integrity_unchanged"],True,"integrity flag","integrity")
        audit.equal(report["runtime_before"],report["runtime_after"],"runtime before-after","integrity")
        audit.equal(report["runtime_unchanged"],True,"runtime flag","integrity")
        audit.equal(report["numeric_settings_modified"],False,"no numeric settings changed","integrity")
        for path,expected in report["fingerprints_after"].items():
            audit.equal(sha256(path),expected,"current frozen artifact "+path,"integrity")
        prior=read_json(HERE/"preexecution-review.json")
        for name in ("runner.py","test_runner.py","catalog.json"):
            audit.equal(sha256(HERE/name),prior["reviewed_artifacts_sha256"][name],"pre-reviewed "+name,"integrity")
        product=read_json(HERE/"product-before.json")
        for path,expected in product["source_sha256"].items():
            audit.equal(sha256(HERE.parents[3]/path),expected,"product unchanged "+path,"integrity")
        for name,expected in catalog["model_files_sha256"].items():
            audit.equal(sha256(Path(catalog["model_dir"])/name),expected,"pinned model "+name,"integrity")
        for key in ("reused_engine","previous_result"):
            audit.equal(sha256(catalog[key]["path"]),catalog[key]["sha256"],"pinned "+key,"integrity")
        for package,expected in report["runtime_after"]["packages"].items():
            audit.equal(importlib.metadata.version(package),expected,"current package "+package,"integrity")
        audit.equal(Path(sys.executable).resolve(),Path(catalog["python"]).resolve(),"current Python executable","integrity")
        audit.equal(sys.version,report["runtime_after"]["python"],"current Python version","integrity")
        truths,references,names=review_inputs(catalog,audit)
        derived,samples=review_runs(catalog,report,summary,truths,references,names,audit)
        summary_review=review_summary(catalog,summary,derived,audit)
        sample_review=review_preprocessing(catalog,samples,audit)
        import torch
        numeric={"torch_num_threads":torch.get_num_threads(),"torch_num_interop_threads":torch.get_num_interop_threads(),
                 "deterministic_algorithms_enabled":torch.are_deterministic_algorithms_enabled(),"default_dtype":str(torch.get_default_dtype())}
        audit.equal(numeric,report["runtime_after"]["numeric_settings_observed_not_modified"],"current numeric runtime settings","integrity")
        lines=(args.results.parent/"events.log").read_text(encoding="utf-8").splitlines()
        forward_lines=[line for line in lines if line.startswith("event=forward_started ")]
        actual=[]
        for line in forward_lines:
            phase=re.search(r'phase="([^"]+)"',line).group(1)
            field="warmup_index" if phase=="WARMUP" else "run_index"
            actual.append((phase,int(re.search(field+r"=(\d+)",line).group(1))))
        audit.equal(actual,[("WARMUP",i) for i in range(1,6)]+[("MEASURED",i) for i in range(1,151)],
                    "exact ordered 155 actual forward events; no replay","denominators")
        ordered=report["warmup_results"]+report["results"]
        for before,after in zip(ordered,ordered[1:], strict=False):
            audit.check(datetime.fromisoformat(after["started_at"])>=datetime.fromisoformat(before["finished_at"]),
                        "sequential request timestamps","schedule")
        for figure in summary["figures"]:
            audit.equal(sha256(figure["path"]),figure["sha256"],"final figure hash "+figure["path"],"evidence")
        old=read_json(catalog["previous_result"]["path"])
        for item in summary["previous_single_run_reference"]["excluded_variants"]:
            selected=[r for r in old["results"] if r["crop_height"]==1080 and r["variant_id"]==item["variant_id"]]
            audit.equal(len(selected),10,"old reference separate denominator","previous_reference")
            audit.equal(item["photo_count"],10,"old reference photo count","previous_reference")
            audit.equal(item["repeats_per_photo"],1,"old reference repeat count","previous_reference")
            for key in SCORES:
                audit.equal(item["macro"][key],sum(r["metrics"][key] for r in selected)/10,"old reference "+key,"previous_reference")
            audit.equal(item["inference_mean_seconds"],sum(r["inference_seconds"] for r in selected)/10,"old timing excluded from new statistics","previous_reference")
        for key,item in review["reviewed_artifacts"].items():
            audit.equal(sha256(item["path"]),item["sha256"],"artifact remained unchanged during audit "+key,"integrity")
        review.update(status="PASS",exit_code=0,prediction_payload_count=155,measured_prediction_count=150,warmup_prediction_count=5,
                      metric_row_count=155,actual_total_forward_calls=155,quality_photo_count=10,quality_cell_count=50,
                      measured_existing_reference_comparisons=120,warmup_existing_reference_comparisons=4,
                      first_measurement_self_comparisons=50,subsequent_repeat_comparisons=100,new896_subsequent_repeat_comparisons=20,
                      different_reference_label_pixels=0,different_repeat_label_pixels=0,different_repeat_road_pixels=0,
                      summary_review=summary_review,preprocessing_samples=sample_review,current_numeric_settings=numeric,
                      product_files_unchanged=len(product["source_sha256"]),observed_fingerprint_count=len(report["fingerprints_after"]),
                      limitations=["155 actual forwards comprise5warmups and150measurements; warmups never enter primary timing or quality.",
                                   "Quality uses10condition photos from five existing synthetic views, not30independent photos per setting.",
                                   "p95 is a linear quantile of30observed measurements, not a certified service tail-latency bound.",
                                   "Two timed intervals include the existing resize RGB evidence copy and exclude hashes,GT,save,decode/model setup.",
                                   "PASS verifies records, computation and reproducibility; it does not establish field accuracy or a product/KPI acceptance threshold."])
    except Exception as error:
        review.update(error_type=type(error).__name__,error=str(error),traceback=traceback.format_exc())
    review.update(total_checks=sum(audit.counts.values()),check_counts=dict(audit.counts),finished_at=datetime.now(UTC).isoformat())
    with args.output.open("x",encoding="utf-8",newline="\n") as stream:
        json.dump(review,stream,ensure_ascii=False,indent=2,allow_nan=False);stream.write("\n")
    print(json.dumps({"status":review["status"],"exit_code":review["exit_code"],"total_checks":review["total_checks"],
                      "output":str(args.output.resolve()),"error":review.get("error")},ensure_ascii=False),flush=True)
    return review["exit_code"]


if __name__=="__main__":
    raise SystemExit(main())
