# /// script
# requires-python = ">=3.12,<3.14"
# dependencies = [
#   "catboost==1.2.10", "lightgbm==4.7.0", "numpy==2.5.4",
#   "pandas==2.3.3", "scikit-learn==1.9.1", "joblib==1.6.0",
#   "threadpoolctl==3.7.0",
# ]
# ///
"""도로·요일·1시간별 CSV 단속 기록 발생 확률을 비교하고 조회한다.

실행 (저장소 루트):
  uv run --script tools/enforcement_probability.py train
  uv run --script tools/enforcement_probability.py predict --road 동명로 --date 2026-10-13 --hour 14
  uv run --script tools/enforcement_probability.py predict --road 동명로 --weekday 1 --month 10 --hour 14

weekday: 월=0, 화=1, ..., 일=6. hour=14는 [14:00,15:00) 기록 발생이다.
정답은 해당 칸의 CSV 기록 >= 1. 기록 0은 현장에서 확인한 차량 부재가 아니다.
시간 필드 의미는 미확인이다. 이 연구는 MASTER의 시간대 분석 제한을 해제하지 않는다.
파일별 날짜 최솟값~최댓값 합집합을 분모로 쓰며 파일 밖 기간을 0으로 채우지 않는다.
전구 무기록 날짜도 파일상 0으로 포함한다. 파일 완전성/순찰 여부는 확인되지 않았다.

2022 AI 학습 -> 2023.1~5 보정 -> 2023.6~10 보정 방법 선택 -> 2024 회고 평가.
비율 기준선은 학습+보정 기간의 k/n. AI와 이용 가능한 정답 기간을 맞춘다.
2024는 이전 실험에서 이미 본 자료이며 새로운 독립 검증이 아니다.
2024 결과로 재학습/재선택하지 않고 평가에 사용한 26도로 모델을 그대로 저장한다.
models.joblib은 직접 생성한 신뢰할 수 있는 파일만 불러온다.
"""

from __future__ import annotations

import argparse
import importlib.metadata
import json
import re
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

DEFAULT_OUTPUT = ROOT / "data/interim/enforcement_probability_20261013"
FEATURES = ["road_name", "weekday", "hour", "month"]
RATIO_KEYS = ["road_name", "weekday", "hour"]
SEED = 42
LOG_EPS = 1e-12  # log(0) 수치 보호만 한다. 화면 확률을 이 값으로 바꾸지 않는다.
SMOOTHING = 4.0  # 해당 도로 전체 비율을 4일분 더한 보조 기준선. 주 기준선은 k/n.
SPLITS = {
    "train": ("2022-01-01", "2022-12-31"),
    "calibration": ("2023-01-01", "2023-05-31"),
    "selection": ("2023-06-01", "2023-10-31"),
    "test": ("2024-01-01", "2024-12-27"),
}
MODEL_PARAMS = {
    "lightgbm": {"n_estimators": 250, "num_leaves": 7, "max_depth": 3,
                 "min_child_samples": 100, "learning_rate": 0.04, "reg_lambda": 5.0},
    "catboost": {"iterations": 400, "depth": 4, "learning_rate": 0.04,
                 "l2_leaf_reg": 5.0},
}
WARNINGS = [
    "CSV 위반시간 필드 기준의 1시간 기록 발생 추정이다. 지정 순간의 차량 존재 확률이 아니다.",
    "기록 시각 의미와 14시 집중 원인은 미확인이다. 기존 시간 분석 제한은 유지된다.",
    "파일 날짜 범위 안의 0은 파일상 기록 없음이다. 자료 완전성/현장 부재/순찰을 보증하지 않는다.",
    "2024는 이미 살펴본 자료다. 기간을 분리한 회고 평가이며 새로운 독립 검증이 아니다.",
    "도로명 단위 후보 매칭이다. GIS 세부 구간의 주차 상태나 소방차 통행을 예측하지 않는다.",
    "현재에 적용하려면 과거의 단속 및 자료 생성 패턴이 이어진다는 가정이 필요하다.",
]


def calendar_dates(audit: dict) -> pd.DatetimeIndex:
    """기록 존재 여부로 날짜를 걸러내지 않는 파일 포괄기간의 달력 합집합."""
    dates = pd.DatetimeIndex([])
    for source in audit["source_audit"]:
        if source["used"]:
            start, end = pd.Timestamp(source["date_min"]), pd.Timestamp(source["date_max"])
            if pd.isna(start) or pd.isna(end) or start > end:
                raise ValueError("Invalid file date bounds")
            dates = dates.union(pd.date_range(start, end))
    if dates.empty:
        raise ValueError("No file calendar dates")
    return dates.sort_values()


def make_hourly_panel(records: pd.DataFrame, dates: pd.DatetimeIndex,
                      roads: list[str]) -> pd.DataFrame:
    """한 행 = 도로명 × 달력일 × [hour, hour+1). 여러 기록도 정답은 한 번의 1."""
    if not roads or len(set(roads)) != len(roads) or any(not str(r).strip() for r in roads):
        raise ValueError("Road cohort must be nonempty and unique")
    if dates.empty or dates.has_duplicates or not dates.equals(dates.normalize()):
        raise ValueError("Dates must be unique calendar midnights")
    rows = records[records.road_name.isin(roads) & records.date.isin(dates)].copy()
    hours = pd.to_numeric(rows.hour, errors="raise")
    if not (np.isfinite(hours) & hours.between(0, 23) & hours.eq(np.floor(hours))).all():
        raise ValueError("Hour must be an integer from 0 to 23")
    rows["hour"] = hours.astype(int)
    index = pd.MultiIndex.from_product([dates, roads, range(24)],
                                       names=["date", "road_name", "hour"])
    counts = rows.groupby(["date", "road_name", "hour"]).size()
    panel = counts.reindex(index, fill_value=0).rename("count").reset_index()
    panel["has_record"] = panel["count"].gt(0).astype(np.int8)
    panel["weekday"] = panel.date.dt.dayofweek
    panel["month"] = panel.date.dt.month
    if panel["count"].sum() != len(rows):
        raise ValueError("Hourly aggregation lost source rows")
    return panel


def temporal_parts(panel: pd.DataFrame) -> dict[str, pd.DataFrame]:
    return {name: panel[panel.date.between(*bounds)].copy()
            for name, bounds in SPLITS.items()}


def valid_probability(values, n: int) -> np.ndarray:
    p = np.asarray(values, dtype=float)
    if p.shape != (n,) or not np.isfinite(p).all() or ((p < 0) | (p > 1)).any():
        raise ValueError("Probabilities must be finite, shape (n,), and in [0, 1]")
    return p


def binary_target(frame: pd.DataFrame) -> np.ndarray:
    y = frame.has_record.to_numpy(dtype=float)
    if not len(y) or not np.isfinite(y).all() or not np.isin(y, [0, 1]).all():
        raise ValueError("Nonempty binary has_record target required")
    return y.astype(np.int8)


def fit_ratio(train: pd.DataFrame, prior_strength: float = 0.0) -> dict:
    binary_target(train)
    if not np.isfinite(prior_strength) or prior_strength < 0:
        raise ValueError("Nonnegative finite prior strength required")
    table = train.groupby(RATIO_KEYS, observed=True).has_record.agg(["sum", "size"]).reset_index()
    road_rate = train.groupby("road_name").has_record.mean()
    prior = table.road_name.map(road_rate)
    table["prediction"] = (table["sum"] + prior_strength * prior) / (table["size"] + prior_strength)
    return {"family": "ratio", "table": table, "fallback": float(train.has_record.mean()),
            "prior_strength": prior_strength}


def predict_ratio(bundle: dict, frame: pd.DataFrame) -> np.ndarray:
    joined = frame[RATIO_KEYS].merge(bundle["table"][RATIO_KEYS + ["prediction"]],
                                     how="left", on=RATIO_KEYS, sort=False, validate="many_to_one")
    return valid_probability(joined.prediction.fillna(bundle["fallback"]).to_numpy(), len(frame))


def fit_classifier(family: str, train: pd.DataFrame) -> dict:
    """전체 격자를 동일 가중치로 학습. 음성 추출/클래스 가중치로 비율을 바꾸지 않는다."""
    from threadpoolctl import threadpool_limits

    y = binary_target(train)
    if len(np.unique(y)) != 2:
        raise ValueError("Classifier training needs both target classes")
    x = train[FEATURES].astype(str)
    encoder = None
    if family == "lightgbm":
        from lightgbm import LGBMClassifier
        from sklearn.preprocessing import OrdinalEncoder

        encoder = OrdinalEncoder(handle_unknown="use_encoded_value", unknown_value=-1)
        x = pd.DataFrame(encoder.fit_transform(x), columns=FEATURES)
        model = LGBMClassifier(objective="binary", random_state=SEED, n_jobs=4,
                               verbosity=-1, deterministic=True, force_col_wise=True,
                               **MODEL_PARAMS[family])
        options = {"categorical_feature": list(range(len(FEATURES)))}
    elif family == "catboost":
        from catboost import CatBoostClassifier

        model = CatBoostClassifier(loss_function="Logloss", cat_features=FEATURES,
                                    random_seed=SEED, thread_count=4, verbose=False,
                                    allow_writing_files=False, **MODEL_PARAMS[family])
        options = {}
    else:
        raise ValueError(f"Unknown classifier: {family}")
    with threadpool_limits(limits=4):
        model.fit(x, y, **options)
    return {"family": family, "model": model, "encoder": encoder}


def classifier_predict(bundle: dict, frame: pd.DataFrame) -> np.ndarray:
    x = frame[FEATURES].astype(str)
    if bundle["encoder"] is not None:
        x = pd.DataFrame(bundle["encoder"].transform(x), columns=FEATURES)
    return valid_probability(bundle["model"].predict_proba(x)[:, 1], len(frame))


def logit_feature(probabilities) -> np.ndarray:
    p = valid_probability(probabilities, len(probabilities))
    p = np.clip(p, 1e-6, 1 - 1e-6)
    return np.log(p / (1 - p)).reshape(-1, 1)


def fit_calibrator(frame: pd.DataFrame, predictions: np.ndarray):
    from sklearn.linear_model import LogisticRegression

    y = binary_target(frame)
    if len(np.unique(y)) != 2:
        raise ValueError("Calibration needs both target classes")
    p = valid_probability(predictions, len(frame))
    model = LogisticRegression(C=1.0, solver="lbfgs", max_iter=1000, random_state=SEED)
    model.fit(logit_feature(p), y)
    return model


def apply_calibration(calibrator, predictions: np.ndarray) -> np.ndarray:
    if calibrator is None:
        return valid_probability(predictions, len(predictions))
    return valid_probability(calibrator.predict_proba(logit_feature(predictions))[:, 1],
                             len(predictions))


def reliability_table(frame: pd.DataFrame, predictions: np.ndarray) -> list[dict]:
    y = binary_target(frame)
    p = valid_probability(predictions, len(frame))
    # 양성이 드물어 0~10% 전체를 한 칸에 숨기지 않는다. 구간은 평가 전 고정.
    edges = [0, .001, .005, .01, .02, .05, .1, .2, .4, .6, .8, 1.0]
    rows = []
    for i, (low, high) in enumerate(zip(edges[:-1], edges[1:], strict=True)):
        mask = (p >= low) & (p <= high if i == len(edges) - 2 else p < high)
        if mask.any():
            rows.append({"low": low, "high": high, "n": int(mask.sum()),
                         "positive_cells": int(y[mask].sum()),
                         "mean_probability": float(p[mask].mean()),
                         "observed_rate": float(y[mask].mean())})
    return rows


def score_probability(frame: pd.DataFrame, predictions: np.ndarray) -> dict:
    from sklearn.metrics import average_precision_score, log_loss, roc_auc_score

    y = binary_target(frame)
    p = valid_probability(predictions, len(frame))
    both_classes = len(np.unique(y)) == 2
    bins = reliability_table(frame, p)
    return {
        "cells": len(y), "positive_cells": int(y.sum()), "observed_rate": float(y.mean()),
        "mean_probability": float(p.mean()), "brier_score": float(np.mean((p - y) ** 2)),
        "log_loss": float(log_loss(y, np.clip(p, LOG_EPS, 1 - LOG_EPS), labels=[0, 1])),
        "average_precision": float(average_precision_score(y, p)) if both_classes else None,
        "roc_auc": float(roc_auc_score(y, p)) if both_classes else None,
        "ece_fixed_bins": float(sum(r["n"] * abs(r["mean_probability"] - r["observed_rate"])
                                     for r in bins) / len(y)),
    }


def model_predictions(model: dict, frame: pd.DataFrame) -> np.ndarray:
    if model["family"] == "ratio":
        return predict_ratio(model, frame)
    return apply_calibration(model.get("calibrator"), classifier_predict(model, frame))


def subset_scores(frame: pd.DataFrame, predictions: dict[str, np.ndarray]) -> dict:
    masks = {"hour_14": frame.hour.eq(14), "other_hours": frame.hour.ne(14)}
    masks.update({str(q): frame.date.dt.to_period("Q").eq(q)
                  for q in sorted(frame.date.dt.to_period("Q").unique())})
    return {label: {name: score_probability(frame.loc[mask], p[mask.to_numpy()])
                    for name, p in predictions.items()} for label, mask in masks.items() if mask.any()}


def train_experiment(records_path: Path, audit_path: Path, output: Path) -> dict:
    import joblib

    if output.exists() and any(output.iterdir()):
        raise ValueError("Output must be empty; use a new --output to preserve prior runs")
    records, audit = load_records(records_path, audit_path)
    matched = records[records.road_name.ne("")].copy()
    roads = sorted(matched.loc[matched.date.dt.year.eq(2022), "road_name"].unique())
    dates = calendar_dates(audit)
    panel = make_hourly_panel(matched, dates, roads)
    parts = temporal_parts(panel)
    for name, part in parts.items():
        if len(np.unique(binary_target(part))) != 2:
            raise ValueError(f"Both classes are required in {name}")
    if sum(len(p) for p in parts.values()) != len(panel):
        raise ValueError("Source dates outside the declared experiment splits")
    output.mkdir(parents=True, exist_ok=True)
    plan = {
        "target": "CSV road-name/date/hour cell has >=1 enforcement record",
        "window_hours": 1, "splits": SPLITS, "classifier_parameters": MODEL_PARAMS,
        "ratio_fit_period": "train + calibration (2022 through 2023-05)",
        "ratio_keys": RATIO_KEYS, "smoothed_ratio_prior_strength": SMOOTHING,
        "calibration_candidates": ["raw", "sigmoid"],
        "selection_rule": "2023 selection Brier ascending, then log_loss; no 2024 selection/refit",
        "class_weights": None, "negative_sampling": False, "seed": SEED,
        "calendar_policy": "union of used file min/max spans; include source-wide zero-record days",
        "calendar_dates": len(dates), "calendar_dates_without_sourcewide_records":
            dates.difference(covered_dates(audit)).strftime("%Y-%m-%d").tolist(),
        "records_sha256": fingerprint(records_path), "audit_sha256": fingerprint(audit_path),
        "roads": roads, "unsupported_matched_roads": sorted(set(matched.road_name) - set(roads)),
        "warnings": WARNINGS,
    }
    write_json(output / "experiment_plan.json", plan)  # 평가 결과를 보기 전에 선택 절차 저장.
    audit_event("probability_input_validated", source_rows=len(records), matched_rows=len(matched),
                roads=len(roads), calendar_dates=len(dates), cells=len(panel))
    train, calibration, selection, test = (parts[n] for n in SPLITS)
    ratio_train = pd.concat([train, calibration], ignore_index=True)
    models = {"simple_ratio": fit_ratio(ratio_train),
              "smoothed_ratio": fit_ratio(ratio_train, SMOOTHING)}
    selection_scores = {name: {"raw": score_probability(selection, predict_ratio(m, selection))}
                        for name, m in models.items()}
    selected_calibration = {name: "raw" for name in models}
    for family in MODEL_PARAMS:
        audit_event("probability_training_started", model=family, period="2022")
        fitted = fit_classifier(family, train)
        calibrator = fit_calibrator(calibration, classifier_predict(fitted, calibration))
        raw = classifier_predict(fitted, selection)
        scores = {"raw": score_probability(selection, raw),
                  "sigmoid": score_probability(selection, apply_calibration(calibrator, raw))}
        choice = min(scores, key=lambda k: (scores[k]["brier_score"], scores[k]["log_loss"]))
        fitted["calibrator"] = calibrator if choice == "sigmoid" else None
        fitted["calibration_method"] = choice
        models[family] = fitted
        selection_scores[family] = scores
        selected_calibration[family] = choice
        audit_event("probability_training_completed", model=family, calibration=choice)
    selection_best = min(models, key=lambda k: (
        selection_scores[k][selected_calibration[k]]["brier_score"],
        selection_scores[k][selected_calibration[k]]["log_loss"]))
    selected = {"calibration_by_model": selected_calibration, "best_by_2023_selection": selection_best,
                "scores": selection_scores}
    write_json(output / "selection_before_2024.json", selected)
    test_predictions = {name: model_predictions(model, test) for name, model in models.items()}
    scores = {name: score_probability(test, p) for name, p in test_predictions.items()}
    constant = np.full(len(test), ratio_train.has_record.mean())
    diagnostic = {"constant_training_rate": score_probability(test, constant),
                  "always_zero": score_probability(test, np.zeros(len(test)))}
    test_output = test[["date", "road_name", "weekday", "hour", "month", "count", "has_record"]].copy()
    for name, p in test_predictions.items():
        test_output[name] = p
    test_output.to_csv(output / "predictions_2024.csv.gz", index=False, compression="gzip")
    reliability = {name: reliability_table(test, p) for name, p in test_predictions.items()}
    calendar_only_mask = test.date.isin(covered_dates(audit)).to_numpy()
    report = {
        "schema_version": 1, "purpose": "retrospective_record_occurrence_probability",
        "plan": plan, "selection": selected, "scores_2024": scores,
        "diagnostic_baselines_2024": diagnostic, "reliability_2024": reliability,
        "subsets_2024": subset_scores(test, test_predictions),
        "source_active_days_only_2024": {name: score_probability(test.loc[calendar_only_mask], p[calendar_only_mask])
                                          for name, p in test_predictions.items()},
        "source_active_days_note": "Same frozen predictions, changed evaluation denominator only; conditional on source-wide record activity.",
        "split_counts": {name: {"dates": int(p.date.nunique()), "cells": len(p),
                                 "positive_cells": int(p.has_record.sum()), "records": int(p["count"].sum())}
                         for name, p in parts.items()},
        "versions": {name: importlib.metadata.version(name)
                     for name in ["numpy", "pandas", "scikit-learn", "lightgbm", "catboost", "joblib"]},
    }
    historical = fit_ratio(panel)["table"].rename(columns={"sum": "record_days", "size": "calendar_days",
                                                           "prediction": "historical_record_day_ratio"})
    historical.to_csv(output / "historical_record_day_ratios.csv", index=False, encoding="utf-8-sig")
    metadata = {"schema_version": 1, "target": plan["target"], "window_hours": 1,
                "roads": roads, "unsupported_matched_roads": plan["unsupported_matched_roads"],
                "base_model_fit_end": SPLITS["train"][1], "calibration_end": SPLITS["calibration"][1],
                "ratio_fit_end": SPLITS["calibration"][1],
                "selection_end": SPLITS["selection"][1], "latest_source_date": str(dates.max().date()),
                "refit_after_test": False, "best_by_2023_selection": selection_best,
                "calibration_by_model": selected_calibration, "warnings": WARNINGS,
                "presence_probability": None, "operational_routing_enabled": False}
    bundle = {"metadata": metadata, "models": models, "historical": historical}
    joblib.dump(bundle, output / "models.joblib")
    write_json(output / "model_metadata.json", metadata)
    write_json(output / "evaluation.json", report)
    pd.DataFrame.from_dict(scores, orient="index").rename_axis("model").to_csv(
        output / "comparison_2024.csv", encoding="utf-8-sig")
    # 저장 후 같은 모델/보정기/범주 변환기로 읽히는지 실제 표본에서 확인한다.
    restored = joblib.load(output / "models.joblib")
    probe = test.iloc[::997]
    for name in models:
        np.testing.assert_allclose(model_predictions(restored["models"][name], probe),
                                   model_predictions(models[name], probe), rtol=0, atol=1e-12)
    write_json(output / "verification.json", {"serialization_prediction_match": True,
                                              "probe_cells": len(probe), "field_validation": False})
    audit_event("probability_experiment_completed", models=len(models), test_cells=len(test),
                selection_best=selection_best)
    return report


def predict_bundle(bundle: dict, road: str, date: str | None, hour: int,
                   weekday: int | None = None, month: int | None = None) -> dict:
    metadata = bundle["metadata"]
    if road not in metadata["roads"]:
        raise ValueError(f"Road was not in the 2022 training cohort: {road}")
    if not isinstance(hour, int) or isinstance(hour, bool) or not 0 <= hour <= 23:
        raise ValueError("Hour must be an integer from 0 to 23")
    if date is not None:
        if weekday is not None or month is not None:
            raise ValueError("Use --date OR --weekday/--month")
        if not re.fullmatch(r"\d{4}-\d{2}-\d{2}", date):
            raise ValueError("Date must use YYYY-MM-DD")
        target = pd.Timestamp(date)
        weekday, month = target.dayofweek, target.month
    if (not isinstance(weekday, int) or isinstance(weekday, bool) or weekday not in range(7)
            or not isinstance(month, int) or isinstance(month, bool) or month not in range(1, 13)):
        raise ValueError("Provide weekday 0..6 and month 1..12, or a valid date")
    frame = pd.DataFrame([{"road_name": road, "weekday": weekday, "hour": hour, "month": month}])
    probabilities = {name: float(model_predictions(model, frame)[0])
                     for name, model in bundle["models"].items()}
    historical = bundle["historical"]
    h = historical[(historical.road_name == road) & (historical.weekday == weekday)
                   & (historical.hour == hour)].iloc[0]
    return {"road_name": road, "date": date, "weekday": weekday, "month": month,
            "window": f"{hour:02d}:00-{hour + 1:02d}:00", "timezone": "Asia/Seoul",
            "target": metadata["target"], "estimated_record_probabilities": probabilities,
            "estimated_record_percentages": {k: 100 * v for k, v in probabilities.items()},
            "historical_all_source_period": {"record_days": int(h.record_days),
                                              "calendar_days": int(h.calendar_days),
                                              "ratio": float(h.historical_record_day_ratio),
                                              "note": "All available months combined; descriptive only, not a test prediction."},
            "beyond_latest_source_date": bool(date and pd.Timestamp(date) > pd.Timestamp(metadata["latest_source_date"])),
            "metadata": metadata}


def main() -> None:
    import joblib

    safe_stdout()
    parser = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    commands = parser.add_subparsers(dest="command", required=True)
    train = commands.add_parser("train", help="Fit, calibrate, compare and save frozen models")
    train.add_argument("--input", type=Path, default=DEFAULT_INPUT)
    train.add_argument("--output", type=Path, default=DEFAULT_OUTPUT)
    predict = commands.add_parser("predict", help="Compare model probabilities for one hourly window")
    predict.add_argument("--model-dir", type=Path, default=DEFAULT_OUTPUT)
    predict.add_argument("--road", required=True)
    predict.add_argument("--date")
    predict.add_argument("--hour", type=int, required=True)
    predict.add_argument("--weekday", type=int)
    predict.add_argument("--month", type=int)
    predict.add_argument("--output", type=Path)
    args = parser.parse_args()
    try:
        if args.command == "train":
            report = train_experiment(args.input / "dongmyeong_records.csv", args.input / "analysis.json", args.output)
            print(json.dumps(report["scores_2024"], ensure_ascii=False, indent=2))
        else:
            bundle = joblib.load(args.model_dir / "models.joblib")
            result = predict_bundle(bundle, args.road, args.date, args.hour, args.weekday, args.month)
            if args.output:
                if args.output.exists():
                    raise ValueError("Prediction output already exists; choose a new path")
                write_json(args.output, result)
            print(json.dumps(result, ensure_ascii=False, indent=2))
    except Exception as exc:
        audit_event("probability_command_failed", command=args.command, error_type=type(exc).__name__)
        parser.exit(1, f"{type(exc).__name__}: {str(exc).encode('ascii', 'backslashreplace').decode()}\n")


if __name__ == "__main__":
    main()
