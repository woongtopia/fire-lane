# /// script
# requires-python = ">=3.11,<3.14"
# dependencies = [
#   "numpy>=1.26,<3", "pandas>=2.2,<3", "scikit-learn>=1.6,<2",
#   "lightgbm>=4.6,<5", "joblib>=1.4,<2", "threadpoolctl>=3.5,<4",
# ]
# ///
"""단속 양성 + 미관측 배경으로 학습하는 독립 주정차 존재 추정 실험.

  uv run --script tools/parking_presence.py train
  uv run --script tools/parking_presence.py predict --at 2026-10-13T14:00:00
  uv run --script tools/parking_presence.py evaluate --observations 실제관측.csv --threshold 0.2

P = 도로명 × 정확한 기록 시각의 유일 조합. 차량 수나 1시간 점유 정답이 아니다.
U = 자료 기간 내 무작위 도로명/시각. 학습상의 임시 0은 실제 차량 부재가 아니다.
Bagging PU 개념을 LightGBM 분류기에 적용한다. SCAR 가정은 확인되지 않았고
임의 배경을 만든 case-control 표본이므로 c 보정/존재 확률/자동 임계값은 없다.
https://arxiv.org/abs/1010.0772
https://cseweb.ucsd.edu/~elkan/posonly.pdf

현재 입력은 도로명 해상도와 미검증 기록 시각이다. 구간 존재 정답으로 복제하지
않는다. 각 구간의 GIS 폭은 독립적인 주차 가정 시나리오로만 연결한다.
MASTER의 시간 분석 제한을 변경하지 않으며 운영 경로/통행 판정에 연결하지 않는다.
"""

from __future__ import annotations

import argparse
import importlib.metadata
import json
import math
import os
from pathlib import Path

import numpy as np
import pandas as pd
from console_output import safe_stdout
from enforcement_forecast import (
    DEFAULT_INPUT,
    ROOT,
    audit_event,
    covered_dates,
    fingerprint,
    load_records,
    write_json,
)

DEFAULT_OUTPUT = ROOT / "data/interim/parking_presence_20261013"
FEATURES = ["road_name", "weekday", "month", "hour"]
OBS_COLUMNS = ["observation_id", "segment_id", "road_name", "observed_at", "presence", "full_segment_visible", "evidence_ref", "observed_clear_width_m", "notes"]


def _with_features(frame: pd.DataFrame) -> pd.DataFrame:
    result = frame.copy()
    result["event_at"] = pd.to_datetime(result["event_at"], errors="raise")
    if result.event_at.isna().any() or result.event_at.dt.tz is not None:
        raise ValueError("Use valid, timezone-naive Korean local timestamps")
    result["date"] = result.event_at.dt.normalize()
    result["weekday"] = result.event_at.dt.dayofweek.astype(str)
    result["month"] = result.event_at.dt.month.astype(str)
    result["hour"] = result.event_at.dt.hour.astype(str)
    return result


def make_positive_events(records: pd.DataFrame, roads: list[str] | None = None) -> pd.DataFrame:
    rows = records[records.road_name.ne("")].copy()
    if roads is not None:
        rows = rows[rows.road_name.isin(roads)].copy()
    rows["event_at"] = pd.to_datetime(rows.date).dt.normalize() + pd.to_timedelta(rows["위반시간"])
    events = rows.groupby(["road_name", "event_at"], sort=True).size().rename("source_record_count").reset_index()
    events["label_status"] = "positive_record"
    return _with_features(events).sort_values(["event_at", "road_name"]).reset_index(drop=True)


def sample_unlabeled(positives: pd.DataFrame, dates: pd.DatetimeIndex, roads: list[str], n: int, seed: int) -> pd.DataFrame:
    """도로×날짜×초의 균등 배경. 알려진 정확한 양성 시각만 제외한다."""
    dates = pd.DatetimeIndex(dates).normalize().unique().sort_values()
    if not len(dates) or not roads or len(roads) != len(set(roads)) or not isinstance(n, int) or n < 1:
        raise ValueError("Need covered dates, unique roads and a positive integer sample size")
    if dates.tz is not None or dates.isna().any():
        raise ValueError("Dates must be valid Korean local calendar dates")
    day_index = {pd.Timestamp(day): i for i, day in enumerate(dates)}
    road_index = {road: i for i, road in enumerate(roads)}
    blocked = set()
    for row in positives.itertuples():
        point = pd.Timestamp(row.event_at)
        day = point.normalize()
        if day in day_index and row.road_name in road_index and point.microsecond == 0 and point.nanosecond == 0:
            second = point.hour * 3600 + point.minute * 60 + point.second
            blocked.add((day_index[day] * len(roads) + road_index[row.road_name]) * 86400 + second)
    population = len(dates) * len(roads) * 86400
    if n > population - len(blocked):
        raise ValueError("Not enough unique unlabeled timestamps")
    rng = np.random.default_rng(seed)
    selected = set()
    while len(selected) < n:
        draw = rng.integers(0, population, size=max(32, 2 * (n - len(selected))))
        for value in draw:
            key = int(value)
            if key not in blocked:
                selected.add(key)
                if len(selected) == n:
                    break
    keys = np.array(sorted(selected), dtype=np.int64)
    seconds = keys % 86400
    indices = keys // 86400
    result = pd.DataFrame({
        "road_name": np.array(roads)[indices % len(roads)],
        "event_at": dates[indices // len(roads)] + pd.to_timedelta(seconds, unit="s"),
        "label_status": "unlabeled",
    })
    return _with_features(result)


def feature_frame(events: pd.DataFrame) -> pd.DataFrame:
    return events[FEATURES].astype(str).copy()


def fit_pu(positives: pd.DataFrame, dates: pd.DatetimeIndex, roads: list[str], bags: int = 10, ratio: int = 5, seed: int = 42) -> dict:
    from lightgbm import LGBMClassifier
    from sklearn.preprocessing import OrdinalEncoder
    from threadpoolctl import threadpool_limits

    if positives.empty or bags < 1 or ratio < 1 or not isinstance(bags, int) or not isinstance(ratio, int):
        raise ValueError("Positive examples, bags and U/P ratio must be nonempty/positive")
    if not positives.road_name.isin(roads).all() or not positives.date.isin(dates).all():
        raise ValueError("Positive labels fall outside the training road/date cohort")
    if positives.duplicated(["road_name", "event_at"]).any():
        raise ValueError("Positive event keys must be unique")
    first_u = sample_unlabeled(positives, dates, roads, len(positives) * ratio, seed)
    encoder = OrdinalEncoder(handle_unknown="use_encoded_value", unknown_value=np.nan)
    encoder.fit(pd.concat([feature_frame(positives), feature_frame(first_u)], ignore_index=True))
    positive_x = encoder.transform(feature_frame(positives))
    models = []
    for bag in range(bags):
        background = first_u if bag == 0 else sample_unlabeled(positives, dates, roads, len(positives) * ratio, seed + bag)
        x = np.concatenate([positive_x, encoder.transform(feature_frame(background))])
        # 이 0은 U의 학습용 코드이며 '차 없음'의 정답이 아니다.
        y = np.concatenate([np.ones(len(positives), dtype=int), np.zeros(len(background), dtype=int)])
        model = LGBMClassifier(
            objective="binary", n_estimators=180, num_leaves=7, learning_rate=0.05,
            min_child_samples=20, reg_lambda=5, n_jobs=4, random_state=seed + bag,
            deterministic=True, force_col_wise=True, verbosity=-1,
        )
        with threadpool_limits(limits=4):
            model.fit(x, y, categorical_feature=list(range(len(FEATURES))))
        models.append(model)
        audit_event("presence_bag_fitted", bag=bag + 1, bags=bags, positive=len(positives), unlabeled=len(background))
    return {
        "models": models, "encoder": encoder, "roads": roads, "fit_end": pd.Timestamp(dates.max()).date().isoformat(),
        "bags": bags, "ratio": ratio, "seed": seed, "feature_columns": FEATURES,
        "score_kind": "uncalibrated_ranking", "presence_probability": None, "threshold": None,
        "prediction_resolution": "road_name", "presence_state": "unknown",
    }


def score_pu(bundle: dict, queries: pd.DataFrame) -> dict:
    from threadpoolctl import threadpool_limits

    if not queries.road_name.isin(bundle["roads"]).all():
        raise ValueError("Query contains a road outside the fitted cohort")
    x = bundle["encoder"].transform(feature_frame(queries))
    with threadpool_limits(limits=4):
        matrix = np.array([model.predict_proba(x)[:, 1] for model in bundle["models"]])
    if matrix.shape != (len(bundle["models"]), len(queries)) or not np.isfinite(matrix).all() or ((matrix < 0) | (matrix > 1)).any():
        raise ValueError("Invalid PU ranking scores")
    return {"mean": matrix.mean(axis=0), "bag_std": matrix.std(axis=0)}


def width_scenarios(base_width, occupancy: float) -> dict:
    if isinstance(occupancy, bool) or not isinstance(occupancy, (int, float)) or not math.isfinite(occupancy) or occupancy <= 0:
        raise ValueError("Occupancy width must be a finite positive number")
    result = {
        "base_width_m": None, "occupancy_width_m": float(occupancy),
        "one_side_remaining_m": None, "two_sides_remaining_m": None,
        "one_side_raw_m": None, "two_sides_raw_m": None,
        "reason": None, "presence_state": "unknown", "passability": None,
    }
    if isinstance(base_width, bool) or not isinstance(base_width, (int, float)) or not math.isfinite(base_width) or base_width <= 0:
        result["reason"] = "missing_or_invalid_gis_width"
        return result
    result["base_width_m"] = float(base_width)
    for label, count in [("one_side", 1), ("two_sides", 2)]:
        raw = float(base_width - count * occupancy)
        result[f"{label}_raw_m"] = raw
        result[f"{label}_remaining_m"] = raw if raw >= 0 else None
    if result["one_side_raw_m"] < 0:
        result["reason"] = "one_and_two_sides_occupancy_exceed_base"
    elif result["two_sides_raw_m"] < 0:
        result["reason"] = "two_sides_occupancy_exceeds_base"
    return result


def load_scenarios(segments_path: Path, schema_path: Path, roads: list[str]) -> tuple[list[dict], float]:
    schema = json.loads(schema_path.read_text(encoding="utf-8"))
    occupancy = schema["params"]["park_occupancy_m"]
    width_scenarios(None, occupancy)  # 점유폭 설정부터 검증한다.
    source = json.loads(segments_path.read_text(encoding="utf-8"))
    rows, seen = [], set()
    for feature in source["features"]:
        props = feature["properties"]
        if props.get("in_emd") is not True or props.get("road_name") not in roads:
            continue
        uid = props.get("seg_uid")
        if not uid or uid in seen:
            raise ValueError("GIS segment IDs must be nonempty and unique")
        seen.add(uid)
        rows.append({
            "seg_uid": uid, "seg_label": props.get("seg_label") or props["road_name"], "road_name": props["road_name"],
            "width_src": props.get("width_src"), "width_verified": props.get("width_verified") is True,
            "prediction_resolution": "road_name", "segment_presence_unknown": True,
            "cctv_candidate": props.get("cv_feasible"),
            **width_scenarios(props.get("width_min_m"), occupancy),
        })
    return rows, occupancy


def fit_frequency_reference(positives: pd.DataFrame, dates: pd.DatetimeIndex, roads: list[str]) -> pd.DataFrame:
    """요일/시각의 과거 기록 빈도 기준선. 실제 존재 빈도로 이름 붙이지 않는다."""
    index = pd.MultiIndex.from_product([roads, [str(i) for i in range(7)], [str(i) for i in range(24)]], names=["road_name", "weekday", "hour"])
    hits = positives.groupby(["road_name", "weekday", "hour"]).size().reindex(index, fill_value=0).rename("record_events").reset_index()
    counts = pd.Series(dates.dayofweek.astype(str)).value_counts()
    exposures = hits.weekday.map(counts).fillna(0).to_numpy()
    road_prior = positives.groupby("road_name").size().reindex(roads, fill_value=0) / (len(dates) * 24)
    hits["reference_score"] = (hits.record_events + 4 * hits.road_name.map(road_prior)) / (exposures + 4)
    return hits[["road_name", "weekday", "hour", "reference_score"]]


def positive_retrieval(bundle: dict, heldout: pd.DataFrame, reference: pd.DataFrame) -> dict:
    """동일 기록 시각에서 도로 순위만 평가. 존재 recall/accuracy로 해석 불가."""
    roads = bundle["roads"]
    points = heldout.event_at.drop_duplicates().sort_values()
    queries = _with_features(pd.MultiIndex.from_product([points, roads], names=["event_at", "road_name"]).to_frame(index=False))
    scores = score_pu(bundle, queries)
    queries["pu_score"] = scores["mean"]
    queries = queries.merge(reference, on=["road_name", "weekday", "hour"], validate="many_to_one", sort=False)
    marks = heldout[["event_at", "road_name"]].assign(observed_positive=1)
    queries = queries.merge(marks, on=["event_at", "road_name"], how="left", validate="one_to_one", sort=False)
    queries["observed_positive"] = queries.observed_positive.fillna(0)
    output = {"positive_events": len(heldout), "query_times": len(points), "roads": len(roads),
              "metric_kind": "heldout_record_positive_retrieval_not_presence_accuracy"}
    for field in ["pu_score", "reference_score"]:
        ranked = queries.sort_values(["event_at", field, "road_name"], ascending=[True, False, True])
        output[field] = {f"top{k}_record_positive_share": float(ranked.groupby("event_at").head(k).observed_positive.sum() / len(heldout))
                         for k in [1, 5, 10]}
    return output


def observation_metrics(frame: pd.DataFrame, scores, threshold: float) -> dict:
    if not isinstance(threshold, (int, float)) or not math.isfinite(threshold) or not 0 <= threshold <= 1:
        raise ValueError("Threshold must be between 0 and 1")
    scores = np.asarray(scores, dtype=float)
    if scores.shape != (len(frame),) or not np.isfinite(scores).all() or ((scores < 0) | (scores > 1)).any():
        raise ValueError("Scores must be a finite [0,1] vector aligned with observations")
    labels = frame.presence.astype(str).str.lower().str.strip()
    visible = frame.full_segment_visible.astype(str).str.lower().str.strip().isin(["true", "1"])
    eligible = labels.eq("1") | (labels.eq("0") & visible)
    if not labels.isin(["1", "0", "unknown", ""]).all():
        raise ValueError("Presence must be 0, 1 or unknown")
    actual = labels[eligible].eq("1").to_numpy()
    predicted = scores[eligible.to_numpy()] >= threshold
    tp = int((actual & predicted).sum()); tn = int((~actual & ~predicted).sum())
    fp = int((~actual & predicted).sum()); fn = int((actual & ~predicted).sum())
    ratio = lambda a, b: a / b if b else None
    return {"tp": tp, "tn": tn, "fp": fp, "fn": fn, "fnr": ratio(fn, tp + fn), "for": ratio(fn, tn + fn),
            "precision": ratio(tp, tp + fp), "recall": ratio(tp, tp + fn), "specificity": ratio(tn, tn + fp),
            "evaluated_rows": int(eligible.sum()), "excluded_rows": int((~eligible).sum()),
            "threshold": threshold, "probability_metrics": None, "evaluation_kind": "exploratory_segment_labels_against_road_level_score"}


def _query(at: str, roads: list[str]) -> pd.DataFrame:
    point = pd.Timestamp(at)
    if point.tzinfo is not None:
        point = point.tz_convert("Asia/Seoul").tz_localize(None)
    return _with_features(pd.DataFrame({"road_name": roads, "event_at": point}))


def _lookup(bundle: dict) -> pd.DataFrame:
    table = pd.MultiIndex.from_product([bundle["roads"], [str(i) for i in range(1, 13)], [str(i) for i in range(7)], [str(i) for i in range(24)]], names=["road_name", "month", "weekday", "hour"]).to_frame(index=False)
    values = score_pu(bundle, table)
    return table.assign(pu_score=values["mean"], bag_std=values["bag_std"])


def train(args) -> dict:
    import joblib
    from parking_presence_view import write_view

    out = args.output
    if out.exists() and any(out.iterdir()):
        raise ValueError("Use an empty output directory to preserve previous runs")
    records, audit = load_records(args.records, args.audit)
    dates = covered_dates(audit)
    all_events = make_positive_events(records)
    eval_roads = sorted(all_events.loc[all_events.event_at.dt.year.eq(2022), "road_name"].unique())
    full_roads = sorted(all_events.road_name.unique())
    split_ranges = {"train": ("2022-01-01", "2022-12-31"), "validation": ("2023-01-01", "2023-10-31"), "test": ("2024-01-01", "2024-12-27")}
    splits = {name: all_events[all_events.date.between(*period) & all_events.road_name.isin(eval_roads)].copy() for name, period in split_ranges.items()}
    split_dates = {name: dates[(dates >= period[0]) & (dates <= period[1])] for name, period in split_ranges.items()}
    if any(frame.empty for frame in splits.values()):
        raise ValueError("Temporal splits need positive records")
    scenarios, occupancy = load_scenarios(args.segments, args.schema, full_roads)
    if not scenarios:
        raise ValueError("No real GIS segments matched the road names")
    inputs = [args.records, args.audit, args.segments, args.schema]
    plan = {
        "purpose": "Road-level PU ranking for presence research plus separate parking width scenarios; no operational integration.",
        "label_definition": "Unique road_name and exact source timestamp; duplicate incident rows retained in source_record_count.",
        "unlabeled_definition": "Uniform road/date/second samples over covered source dates, excluding exact recorded positive keys.",
        "score_definition": "Case-control bagging PU score, not calibrated vehicle presence probability; no c correction or threshold.",
        "features": FEATURES, "seed": 42, "bags": 10, "unlabeled_to_positive_ratio": 5,
        "estimator": {"family": "LightGBM binary bagging PU variant", "n_estimators": 180, "num_leaves": 7, "learning_rate": 0.05, "min_child_samples": 20, "reg_lambda": 5},
        "evaluation_roads": eval_roads, "full_fit_roads": full_roads,
        "split_positive_events": {key: len(value) for key, value in splits.items()},
        "split_source_rows": {key: int(value.source_record_count.sum()) for key, value in splits.items()},
        "input_files": [{"path": str(path.resolve()), "sha256": fingerprint(path)} for path in inputs],
        "code_sha256": {str(path.name): fingerprint(path) for path in [Path(__file__), Path(__file__).with_name("enforcement_forecast.py")]},
        "occupancy_width_m": occupancy, "occupancy_source": f"{args.schema}:params.park_occupancy_m",
        "presence_accuracy": None,
        "limitations": [
            "기록 시각이 실제 차량 관측 시각인지는 미검증. MASTER의 시간 분석 제한을 해제하지 않음.",
            "도로명 수준의 양성. 각 구간의 존재 정답으로 복제하지 않음.",
            "미관측 표본의 학습 코드 0은 실제 차 없음이 아님. 단속 선택 편향과 체류 시간은 미해결.",
            "점수는 존재 확률이 아님. bag 표준편차는 표본추출 변동이며 실제 오차/확률 신뢰구간이 아님.",
            "hour만 특징으로 사용하므로 같은 날짜/시간 안의 분·초에는 같은 점수를 반환함. 시간대 전체 점유를 뜻하지 않음.",
            "2024 자료는 이미 본 자료. 과거 기록 포착률 비교는 실제 존재 정확도나 새 독립 검증이 아님.",
            "새 기간의 실제 존재/부재, 새로운 구간의 일반화는 미검증. 학습 종료 이후 경과와 환경 변화에 대한 보정 없음.",
            "GIS 노면 최소폭은 독립 실측 전 값. 승용차 점유폭은 기존 가정이며 평균 실측 전폭이 아님.",
            "폭은 무주차/한쪽 평행주차/같은 단면 양쪽 주차 시나리오. 실제 폭·통행 가능 판정이 아님.",
        ],
    }
    out.mkdir(parents=True, exist_ok=True)
    write_json(out / "experiment_plan.json", plan)
    all_events.to_csv(out / "positive_events.csv.gz", index=False, encoding="utf-8-sig", compression="gzip")
    audit_event("presence_plan_saved", positive_events=len(all_events), source_rows=int(all_events.source_record_count.sum()), full_roads=len(full_roads))
    train_bundle = fit_pu(splits["train"], split_dates["train"], eval_roads)
    validation = positive_retrieval(train_bundle, splits["validation"], fit_frequency_reference(splits["train"], split_dates["train"], eval_roads))
    write_json(out / "validation_record_retrieval.json", validation)
    # 설정 선택/변경 없이 처음 고정한 한 방식으로 2024를 비교한다.
    dev = pd.concat([splits["train"], splits["validation"]], ignore_index=True)
    dev_dates = split_dates["train"].union(split_dates["validation"])
    eval_bundle = fit_pu(dev, dev_dates, eval_roads)
    comparison = positive_retrieval(eval_bundle, splits["test"], fit_frequency_reference(dev, dev_dates, eval_roads))
    joblib.dump(eval_bundle, out / "evaluation_pu.joblib", compress=3)
    full_bundle = fit_pu(all_events, dates, full_roads)
    joblib.dump(full_bundle, out / "presence_pu.joblib", compress=3)
    sample = _query("2026-10-13T14:00:00", full_roads)
    reloaded = joblib.load(out / "presence_pu.joblib")  # 방금 생성한 자체 파일만 로드한다.
    if not np.allclose(score_pu(full_bundle, sample)["mean"], score_pu(reloaded, sample)["mean"], rtol=1e-12, atol=1e-12):
        raise ValueError("Saved model differs after reloading")
    lookup = _lookup(full_bundle)
    lookup.to_csv(out / "score_lookup.csv.gz", index=False, encoding="utf-8-sig", compression="gzip")
    pd.DataFrame(scenarios).to_csv(out / "width_scenarios.csv", index=False, encoding="utf-8-sig")
    write_json(out / "width_scenarios.json", scenarios)
    pd.DataFrame(columns=OBS_COLUMNS).to_csv(out / "observation_template.csv", index=False, encoding="utf-8-sig")
    metadata = {"train_end": full_bundle["fit_end"], "positive_events": len(all_events),
                "source_records": int(all_events.source_record_count.sum()), "occupancy_width_m": occupancy,
                "fit_roads": full_roads, "default_date": "2026-10-13", "limitations": plan["limitations"],
                "score_kind": "uncalibrated_ranking", "presence_probability": None, "presence_state": "unknown", "threshold": None,
                "road_segment_count": len(scenarios), "segments_missing_width": sum(item["base_width_m"] is None for item in scenarios),
                "source_period": "2022-01-01..2024-12-27, source coverage gaps excluded", "field_observation_count": 0}
    write_json(out / "model_metadata.json", metadata)
    write_json(out / "evaluation.json", {"validation_record_retrieval": validation, "comparison_2024_record_retrieval": comparison,
               "presence_accuracy": None, "absence_accuracy": None, "evaluation_status": "actual_presence_labels_missing",
               "versions": {name: importlib.metadata.version(name) for name in ["numpy", "pandas", "lightgbm", "scikit-learn"]}})
    write_json(out / "observation_instructions.json", {
        "unit": "seg_uid 하나의 구간을 특정 한국 현지 시각에 관측. 도로 전체로 확대하지 않음.",
        "presence": "1=구간 안 차량 1대 이상 확인, 0=구간 전체를 확인하고 0대, unknown=보이지 않음/미확인.",
        "full_segment_visible": "true/false. 시야가 불완전한 0은 평가에서 제외.",
        "evidence_ref": "원본 사진/영상의 참조를 기록. 비어 있는 실제 자료 평가는 거절.",
        "evaluation": "관측 계획을 미리 정하고 차량 유무에 관계없이 기록. 임계값 조정 자료와 후일 평가 자료를 분리.",
        "cli": "uv run --script tools/parking_presence.py evaluate --observations REAL.csv --threshold VALUE",
        "warning": "현재 임계값 미검증. evaluate는 탐색적 비교이며 모델 임계값이나 운영 판정을 변경하지 않음.",
    })
    write_view(out, lookup, scenarios, metadata)
    for entry in plan["input_files"]:
        if fingerprint(Path(entry["path"])) != entry["sha256"]:
            raise ValueError("Inputs changed during experiment")
    audit_event("presence_training_complete", roads=len(full_roads), segments=len(scenarios), presence_accuracy=None)
    return {"output": str(out.resolve()), "metadata": metadata, "comparison": comparison}


def predict(args) -> dict:
    import joblib

    bundle = joblib.load(args.model_dir / "presence_pu.joblib")
    roads = [args.road] if args.road else bundle["roads"]
    rows = _query(args.at, roads)
    result = score_pu(bundle, rows)
    scenarios = json.loads((args.model_dir / "width_scenarios.json").read_text(encoding="utf-8"))
    records = [{"road_name": road, "pu_score": float(score), "bag_std": float(sd), "score_kind": "uncalibrated_ranking",
                "presence_probability": None, "presence_state": "unknown", "prediction_resolution": "road_name",
                "threshold": None, "segment_presence_unknown": True}
               for road, score, sd in zip(roads, result["mean"], result["bag_std"], strict=True)]
    return {"at_kst": rows.event_at.iloc[0].isoformat(), "fit_end": bundle["fit_end"],
            "roads": sorted(records, key=lambda item: (-item["pu_score"], item["road_name"])),
            "width_scenarios": [item for item in scenarios if item["road_name"] in roads],
            "operational_routing_enabled": False}


def evaluate(args) -> dict:
    import joblib

    frame = pd.read_csv(args.observations, dtype=str, keep_default_na=False, encoding="utf-8-sig")
    if frame.empty or not set(OBS_COLUMNS).issubset(frame.columns):
        raise ValueError("Actual observations required; empty template is not an evaluation")
    for column in OBS_COLUMNS:
        frame[column] = frame[column].str.strip()
    if frame.observation_id.eq("").any() or frame.observation_id.duplicated().any():
        raise ValueError("Observation IDs must be nonempty and unique")
    if frame[["segment_id", "road_name", "observed_at"]].eq("").any().any():
        raise ValueError("Actual observations need a segment, road and observation timestamp")
    frame["presence"] = frame.presence.str.lower()
    if not frame.presence.isin(["0", "1", "unknown"]).all():
        raise ValueError("Presence must be 0, 1 or unknown; unfinished collection rows are not observations")
    known = frame.presence.isin(["0", "1"])
    if frame.loc[known, "evidence_ref"].eq("").any():
        raise ValueError("Actual 0/1 observations need evidence references")
    if frame.loc[~known, "notes"].eq("").any():
        raise ValueError("Unknown observations need notes explaining why presence could not be established")
    if frame.duplicated(["segment_id", "observed_at"]).any():
        raise ValueError("Duplicate segment and observation timestamp")
    frame["full_segment_visible"] = frame.full_segment_visible.str.lower()
    if not frame.full_segment_visible.isin(["true", "false", "1", "0"]).all():
        raise ValueError("full_segment_visible must be true/false")
    if "location_confirmed" in frame:
        confirmed = frame.location_confirmed.str.strip().str.lower()
        if not confirmed.isin(["true", "false", "1", "0", ""]).all():
            raise ValueError("location_confirmed must be true/false or blank for unknown observations")
        if not confirmed[known].isin(["true", "1"]).all():
            raise ValueError("Actual 0/1 observations require location_confirmed=true when that column is supplied")
    bundle = joblib.load(args.model_dir / "presence_pu.joblib")
    scenarios = json.loads((args.model_dir / "width_scenarios.json").read_text(encoding="utf-8"))
    mapping = {item["seg_uid"]: item["road_name"] for item in scenarios}
    if not frame.segment_id.map(mapping).eq(frame.road_name).all():
        raise ValueError("Observation segment/road pairing does not match the GIS cohort")
    query = frame.rename(columns={"observed_at": "event_at"}).copy()
    # 현장 HTML은 +09:00을 내보낸다. 오프셋 없는 기존 CSV는 한국 현지
    # 시각으로 보존하고, 오프셋이 있는 값만 한국 시각으로 변환한다.
    normalized_times = []
    for value in query.event_at:
        point = pd.Timestamp(value)
        if pd.isna(point):
            raise ValueError("Use valid observation timestamps")
        if point.tzinfo is not None:
            point = point.tz_convert("Asia/Seoul").tz_localize(None)
        normalized_times.append(point)
    query["event_at"] = normalized_times
    query = _with_features(query)
    if query.duplicated(["segment_id", "event_at"]).any():
        raise ValueError("Duplicate segment/timestamp after timestamp normalization")
    if not (query.date > pd.Timestamp(bundle["fit_end"])).all():
        raise ValueError("Use observations later than the model training period")
    metrics = observation_metrics(frame, score_pu(bundle, query)["mean"], args.threshold)
    return {**metrics, "observation_sha256": fingerprint(args.observations),
            "unknown_rows": int((~known).sum()),
            "incomplete_view_absence_rows": int((frame.presence.eq("0") & ~frame.full_segment_visible.isin(["true", "1"])).sum()),
            "claim": "Exploratory check only; independence from threshold selection must be established separately.",
            "presence_probability": None, "model_threshold_changed": False}


def main() -> int:
    safe_stdout()
    parser = argparse.ArgumentParser(description=__doc__)
    sub = parser.add_subparsers(dest="command", required=True)
    training = sub.add_parser("train")
    training.add_argument("--records", type=Path, default=DEFAULT_INPUT / "dongmyeong_records.csv")
    training.add_argument("--audit", type=Path, default=DEFAULT_INPUT / "analysis.json")
    training.add_argument("--segments", type=Path, default=ROOT / "data/processed/segments.geojson")
    training.add_argument("--schema", type=Path, default=ROOT / "data/processed/segments.schema.json")
    training.add_argument("--output", type=Path, default=DEFAULT_OUTPUT)
    prediction = sub.add_parser("predict")
    prediction.add_argument("--model-dir", type=Path, default=DEFAULT_OUTPUT)
    prediction.add_argument("--at", required=True, help="Korean local timestamp or ISO timestamp with timezone")
    prediction.add_argument("--road")
    evaluation = sub.add_parser("evaluate")
    evaluation.add_argument("--model-dir", type=Path, default=DEFAULT_OUTPUT)
    evaluation.add_argument("--observations", required=True, type=Path)
    evaluation.add_argument("--threshold", required=True, type=float, help="Explicit exploratory threshold; never installed into model")
    for command in [prediction, evaluation]:
        command.add_argument("--output", type=Path)
    args = parser.parse_args()
    try:
        audit_event("presence_command_started", command=args.command, data_root_configured=bool(os.environ.get("FIRE_LANE_DATA")))
        if args.command != "train" and args.output is not None and args.output.exists():
            raise ValueError("Output file exists; choose a new path")
        result = {"train": train, "predict": predict, "evaluate": evaluate}[args.command](args)
        if args.command != "train" and args.output is not None:
            write_json(args.output, result)
            print(str(args.output.resolve()))
        else:
            print(json.dumps(result, ensure_ascii=False, allow_nan=False, indent=2))
    except Exception as exc:
        audit_event("presence_command_failed", command=args.command, error_type=type(exc).__name__, message=str(exc))
        raise
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
