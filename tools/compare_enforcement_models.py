# /// script
# requires-python = ">=3.11,<3.14"
# dependencies = [
#   "catboost==1.2.10", "numpy>=1.26,<3", "pandas>=2.2,<3",
#   "scikit-learn>=1.6,<2", "lightgbm>=4.6,<5", "xgboost>=3,<4",
#   "joblib>=1.4,<2", "threadpoolctl>=3.5,<4",
# ]
# ///
"""같은 단속 기록으로 여섯 모델 계열을 평균 기준선과 비교한다.

실행: uv run --script tools/compare_enforcement_models.py
별도 의존 환경을 사용하며 운영 경로 모델이나 기존 결과를 변경하지 않는다.
2022 학습 -> 2023 선택 -> 2022+2023 재학습 -> 이미 살펴본 2024 비교.
2024는 새 독립 검증이 아니다. 결과를 보고 후보를 추가/조정하지 않는다.
목표는 도로명/날짜/3시간당 CSV 단속 기록 건수이며 차량 존재 확률이 아니다.
전처리, 대상 도로, 관측 불명 날짜 제외, 지표는 기존 도구를 재사용한다.
"""

from __future__ import annotations

import argparse
import importlib.metadata
import json
import time
import warnings
from pathlib import Path

import numpy as np
import pandas as pd
from console_output import safe_stdout
from enforcement_forecast import (
    BASELINE_KEYS,
    DEFAULT_INPUT,
    EPSILON,
    ROOT,
    audit_event,
    baseline_predict,
    covered_dates,
    fingerprint,
    fit_baseline,
    load_records,
    make_panel,
    score_predictions,
    split_panel,
    write_json,
)

DEFAULT_OUTPUT = ROOT / "data/interim/enforcement_model_comparison_20261013"
FEATURES = ["road_name", "weekday", "month", "time_block"]
BASELINE = "road_weekday_time_mean"
SEED = 42


def candidate_specs() -> list[dict]:
    """작은 탐색 범위를 결과 조회 전에 확정. 모든 모델이 같은 정보를 받는다."""
    return [
        {"id": "poisson_main", "family": "poisson", "interactions": False,
         "params": {"alpha": 0.001, "max_iter": 1000, "tol": 1e-7}},
        {"id": "poisson_interactions", "family": "poisson", "interactions": True,
         "params": {"alpha": 0.001, "max_iter": 1000, "tol": 1e-7}},
        {"id": "random_forest_regularized", "family": "random_forest", "interactions": False,
         "params": {"n_estimators": 120, "max_depth": 8, "min_samples_leaf": 100}},
        {"id": "random_forest_flexible", "family": "random_forest", "interactions": False,
         "params": {"n_estimators": 120, "max_depth": 12, "min_samples_leaf": 20}},
        {"id": "hist_gradient_boosting_small", "family": "hist_gradient_boosting", "interactions": False,
         "params": {"max_iter": 200, "max_leaf_nodes": 7, "l2_regularization": 1.0}},
        {"id": "hist_gradient_boosting_medium", "family": "hist_gradient_boosting", "interactions": False,
         "params": {"max_iter": 200, "max_leaf_nodes": 15, "l2_regularization": 1.0}},
        {"id": "lightgbm_small", "family": "lightgbm", "interactions": False,
         "params": {"n_estimators": 200, "num_leaves": 7, "reg_lambda": 5.0}},
        {"id": "lightgbm_medium", "family": "lightgbm", "interactions": False,
         "params": {"n_estimators": 400, "num_leaves": 15, "reg_lambda": 5.0}},
        {"id": "xgboost_shallow", "family": "xgboost", "interactions": False,
         "params": {"n_estimators": 250, "max_depth": 3, "reg_lambda": 5.0}},
        {"id": "xgboost_medium", "family": "xgboost", "interactions": False,
         "params": {"n_estimators": 250, "max_depth": 5, "reg_lambda": 5.0}},
        {"id": "catboost_shallow", "family": "catboost", "interactions": False,
         "params": {"iterations": 600, "depth": 3, "l2_leaf_reg": 5}},
        {"id": "catboost_reference", "family": "catboost", "interactions": False,
         "params": {"iterations": 600, "depth": 5, "l2_leaf_reg": 5}},
    ]


def prepare_features(frame: pd.DataFrame, interactions: bool = False) -> pd.DataFrame:
    features = frame[FEATURES].astype(str).copy()
    if interactions:
        # JSON 배열은 도로명 안 구분자와 충돌하지 않는 조합 표현이다.
        for name, columns in {
            "road_time": ["road_name", "time_block"],
            "road_weekday": ["road_name", "weekday"],
            "weekday_time": ["weekday", "time_block"],
        }.items():
            features[name] = [json.dumps(row, ensure_ascii=False) for row in features[columns].itertuples(index=False, name=None)]
    return features


def validate_prediction(values, n: int) -> np.ndarray:
    array = np.asarray(values, dtype=float)
    if array.shape != (n,) or not np.isfinite(array).all() or (array < 0).any():
        raise ValueError("Predictions must have shape (n,), be finite and nonnegative")
    return array


def fit_candidate(spec: dict, train: pd.DataFrame, validation: pd.DataFrame | None = None) -> dict:
    """전처리기는 train에만 적합. validation은 CatBoost의 트리 수 선택에만 사용."""
    from sklearn.preprocessing import OneHotEncoder, OrdinalEncoder
    from threadpoolctl import threadpool_limits

    features = prepare_features(train, spec["interactions"])
    y = train["count"].to_numpy(dtype=float)
    if train.empty or not np.isfinite(y).all() or (y < 0).any() or not (y > 0).any():
        raise ValueError("Training needs nonnegative counts and at least one positive count")
    family = spec["family"]
    encoder = None
    params = dict(spec["params"])
    if family in {"poisson", "random_forest", "xgboost"}:
        encoder = OneHotEncoder(handle_unknown="ignore", sparse_output=family != "random_forest", dtype=np.float32)
    elif family in {"hist_gradient_boosting", "lightgbm"}:
        encoder = OrdinalEncoder(handle_unknown="use_encoded_value", unknown_value=np.nan, dtype=np.float64)
    x = features if encoder is None else encoder.fit_transform(features)
    fit_options = {}
    if family == "poisson":
        from sklearn.linear_model import PoissonRegressor
        model = PoissonRegressor(**params)
    elif family == "random_forest":
        from sklearn.ensemble import RandomForestRegressor
        model = RandomForestRegressor(criterion="poisson", random_state=SEED, n_jobs=4, **params)
    elif family == "hist_gradient_boosting":
        from sklearn.ensemble import HistGradientBoostingRegressor
        model = HistGradientBoostingRegressor(
            loss="poisson", categorical_features=[True] * len(features.columns),
            learning_rate=0.05, early_stopping=False, random_state=SEED, **params,
        )
    elif family == "lightgbm":
        from lightgbm import LGBMRegressor
        model = LGBMRegressor(
            objective="poisson", learning_rate=0.05, min_child_samples=50,
            random_state=SEED, n_jobs=4, verbosity=-1, deterministic=True, force_col_wise=True, **params,
        )
        fit_options["categorical_feature"] = list(range(len(features.columns)))
    elif family == "xgboost":
        from xgboost import XGBRegressor
        model = XGBRegressor(
            objective="count:poisson", learning_rate=0.05, min_child_weight=5,
            tree_method="hist", random_state=SEED, n_jobs=4, **params,
        )
    elif family == "catboost":
        from catboost import CatBoostRegressor
        model = CatBoostRegressor(
            loss_function="Poisson", eval_metric="Poisson", learning_rate=0.05,
            cat_features=list(features.columns), random_seed=SEED, thread_count=4,
            allow_writing_files=False, verbose=False, **params,
        )
        if validation is not None:
            fit_options.update(
                eval_set=(prepare_features(validation, spec["interactions"]), validation["count"]),
                early_stopping_rounds=80, use_best_model=True,
            )
    else:
        raise ValueError(f"Unsupported family: {family}")
    with threadpool_limits(limits=4), warnings.catch_warnings(record=True) as messages:
        warnings.simplefilter("always")
        model.fit(x, y, **fit_options)
    iterations = int(model.tree_count_) if family == "catboost" else None
    return {
        "spec": spec, "model": model, "encoder": encoder, "columns": list(features.columns),
        "fit_end": pd.Timestamp(train.date.max()).date().isoformat(), "iterations": iterations,
        "warnings": sorted({str(message.message) for message in messages}),
    }


def predict_candidate(bundle: dict, frame: pd.DataFrame) -> np.ndarray:
    from threadpoolctl import threadpool_limits

    features = prepare_features(frame, bundle["spec"]["interactions"])
    if list(features.columns) != bundle["columns"]:
        raise ValueError("Feature columns changed")
    x = features if bundle["encoder"] is None else bundle["encoder"].transform(features)
    with threadpool_limits(limits=4):
        if bundle["spec"]["family"] == "catboost":
            values = bundle["model"].predict(x, prediction_type="Exponent")
        else:
            values = bundle["model"].predict(x)
    return validate_prediction(values, len(frame))


def choose_by_validation(results: list[dict]) -> dict[str, str]:
    winners = {}
    for result in sorted(results, key=lambda item: item["id"]):
        if result["status"] != "ok":
            continue
        metric = result["validation"]["mean_poisson_deviance"]
        if not np.isfinite(metric):
            continue
        family = result["family"]
        if family not in winners or metric < winners[family][0]:
            winners[family] = (metric, result["id"])
    return {family: values[1] for family, values in winners.items()}


def poisson_losses(y, mu) -> np.ndarray:
    y = np.asarray(y, dtype=float)
    if y.ndim != 1 or not np.isfinite(y).all() or (y < 0).any():
        raise ValueError("Observed counts must be a finite nonnegative vector")
    mu = np.maximum(validate_prediction(mu, len(y)), EPSILON)
    positive = y > 0
    term = np.zeros_like(y)
    term[positive] = y[positive] * np.log(y[positive] / mu[positive])
    return np.maximum(2 * (term - y + mu), 0)


def weekly_difference_interval(frame: pd.DataFrame, pred, baseline, repeats: int = 1000, seed: int = SEED) -> dict:
    """짝지은 주별 재표집. 주 안 모든 도로/시간과 부분 주의 행 수 가중치를 보존."""
    if frame.empty or repeats < 1:
        raise ValueError("Need nonempty frame and positive repeats")
    delta = poisson_losses(frame["count"], pred) - poisson_losses(frame["count"], baseline)
    grouped = pd.DataFrame({"week": pd.to_datetime(frame.date).dt.to_period("W-SUN"), "delta": delta})
    weeks = grouped.groupby("week").delta.agg(["sum", "size"])
    rng = np.random.default_rng(seed)
    draws = rng.integers(0, len(weeks), size=(repeats, len(weeks)))
    values = weeks["sum"].to_numpy()[draws].sum(axis=1) / weeks["size"].to_numpy()[draws].sum(axis=1)
    low, high = np.quantile(values, [0.025, 0.975])
    return {"mean_difference": float(delta.mean()), "ci_low": float(low), "ci_high": float(high), "n_weeks": len(weeks)}


def _baseline_predictions(train: pd.DataFrame, target: pd.DataFrame) -> dict[str, np.ndarray]:
    mean = float(train["count"].mean())
    return {
        BASELINE: baseline_predict(target, fit_baseline(train, BASELINE_KEYS), BASELINE_KEYS, mean),
        "road_weekday_mean": baseline_predict(
            target, fit_baseline(train, ["road_name", "weekday"]), ["road_name", "weekday"], mean,
        ),
        "constant_train_mean": np.full(len(target), mean),
    }


def run_comparison(records_path: Path, audit_path: Path, outdir: Path) -> dict:
    import joblib

    if outdir.exists() and any(outdir.iterdir()):
        raise ValueError("Output directory must be empty; preserve previous runs with a new --output")
    records, audit = load_records(records_path, audit_path)
    matched = records[records.road_name.ne("")].copy()
    roads = sorted(matched.loc[matched.date.dt.year.eq(2022), "road_name"].unique())
    panel = make_panel(matched, covered_dates(audit), roads)
    parts = split_panel(panel)
    if any(part.empty or part["count"].sum() == 0 for part in parts.values()):
        raise ValueError("Each split needs positive records")
    train, validation, test = (parts[key] for key in ["train", "validation", "test"])
    development = pd.concat([train, validation], ignore_index=True)
    specs = candidate_specs()
    outdir.mkdir(parents=True, exist_ok=True)
    plan = {
        "protocol": "Retrospective exploratory comparison; 2024 results were already inspected before this experiment.",
        "target": "CSV enforcement records per road name, date and 3-hour cell; NOT vehicle presence or passability.",
        "selection": "2023 mean Poisson deviance only; one candidate per family. 2024 never tunes or selects parameters.",
        "fit_periods": {"train": "2022", "validation": "2023-01..2023-10", "comparison": "2024-01-01..2024-12-27"},
        "features": FEATURES, "candidate_specs": specs, "roads": roads,
        "baseline_prior_strength": 4, "seed": SEED, "bootstrap_repeats": 1000,
        "bootstrap_caveat": "Paired calendar-week resampling, 95% intervals; no multiple-comparison correction or future guarantee.",
        "input_files": [{"path": str(path.resolve()), "sha256": fingerprint(path)} for path in [records_path, audit_path]],
        "split_counts": {key: {"dates": int(part.date.nunique()), "grid_cells": len(part),
                                "records": int(part["count"].sum()), "positive_cells": int(part["count"].gt(0).sum())}
                         for key, part in parts.items()},
        "mapped_records": len(matched), "selected_records": len(records),
        "excluded_unseen_road_records_by_year": {
            str(year): int(((matched.date.dt.year == year) & ~matched.road_name.isin(roads)).sum())
            for year in [2022, 2023, 2024]
        },
        "limitations": [
            "2024 was already seen: exploratory retrospective comparison, not a new independent holdout.",
            "Grid zeros mean no CSV record, not a field observation that no vehicle was parked.",
            "Enforcement schedules and time field semantics are unverified; source-wide empty days excluded as unknown.",
            "Historical places matched with 2026 addresses at road-name resolution; unresolved places excluded.",
            "Only roads observed in 2022 are evaluated; new-road records excluded.",
            "Only two prespecified candidates per family; this is not an exhaustive best-model search.",
        ],
    }
    # 학습 전에 후보·대상·평가 규칙을 기록한다.
    write_json(outdir / "experiment_plan.json", plan)
    audit_event("comparison_plan_saved", candidates=len(specs), roads=len(roads), grid_cells=len(panel))
    results = []
    for spec in specs:
        audit_event("candidate_training_started", model=spec["id"], period="2022")
        start = time.monotonic()
        try:
            bundle = fit_candidate(spec, train, validation)
            metrics = score_predictions(validation, predict_candidate(bundle, validation))
            result = {"id": spec["id"], "family": spec["family"], "status": "ok", "validation": metrics,
                      "iterations": bundle["iterations"], "warnings": bundle["warnings"],
                      "elapsed_seconds": time.monotonic() - start}
        except Exception as exc:
            result = {"id": spec["id"], "family": spec["family"], "status": "error", "error": f"{type(exc).__name__}: {exc}"}
        results.append(result)
        write_json(outdir / "validation_candidates.json", results)
        audit_event("candidate_training_finished", model=spec["id"], status=result["status"],
                    deviance=result.get("validation", {}).get("mean_poisson_deviance"))
    winners = choose_by_validation(results)
    val_baselines = {key: score_predictions(validation, values) for key, values in _baseline_predictions(train, validation).items()}
    valid_results = {result["id"]: result for result in results if result["status"] == "ok"}
    validation_scores = {**val_baselines, **{key: valid_results[key]["validation"] for key in winners.values()}}
    chosen = min(validation_scores, key=lambda key: (validation_scores[key]["mean_poisson_deviance"], key))
    selection = {"family_winners": winners, "selected_using_2023": chosen, "validation_scores": validation_scores,
                 "warning": "Selection saved before 2024 predictions. Previously seen 2024 cannot be called a new holdout."}
    write_json(outdir / "selection_before_2024.json", selection)
    audit_event("validation_selection_frozen", selected=chosen, families=len(winners))
    predictions = _baseline_predictions(development, test)
    fit_baseline(development, BASELINE_KEYS).to_csv(outdir / "evaluation_road_weekday_time_mean.csv", index=False, encoding="utf-8-sig")
    refits = {}
    for family, label in winners.items():
        spec = next(item for item in specs if item["id"] == label)
        spec = {**spec, "params": dict(spec["params"])}
        if family == "catboost":
            spec["params"]["iterations"] = valid_results[label]["iterations"]
        audit_event("comparison_refit_started", model=label, period="2022+2023")
        start = time.monotonic()
        try:
            bundle = fit_candidate(spec, development)
            pred = predict_candidate(bundle, test)
            path = outdir / f"evaluation_{label}.joblib"
            joblib.dump(bundle, path, compress=3)
            # 방금 생성한 파일만 읽는다. 임의의 외부 pickle/joblib은 로드하지 않는다.
            sample = test.iloc[:64]
            if not np.allclose(predict_candidate(joblib.load(path), sample), pred[:64], rtol=1e-12, atol=1e-12):
                raise ValueError("Saved model predictions changed after reload")
            predictions[label] = pred
            refits[label] = {"status": "ok", "fit_end": bundle["fit_end"], "iterations": bundle["iterations"],
                             "warnings": bundle["warnings"], "elapsed_seconds": time.monotonic() - start,
                             "model_file": path.name, "sha256": fingerprint(path)}
        except Exception as exc:
            refits[label] = {"status": "error", "error": f"{type(exc).__name__}: {exc}"}
        write_json(outdir / "refit_status.json", refits)
        audit_event("comparison_refit_finished", model=label, status=refits[label]["status"])
    scores = {key: score_predictions(test, validate_prediction(values, len(test))) for key, values in predictions.items()}
    intervals = {key: weekly_difference_interval(test, pred, predictions[BASELINE]) for key, pred in predictions.items()}
    quarters = {}
    for quarter in sorted(test.date.dt.to_period("Q").unique()):
        mask = test.date.dt.to_period("Q").eq(quarter).to_numpy()
        quarters[str(quarter)] = {key: score_predictions(test.loc[mask], pred[mask]) for key, pred in predictions.items()}
    ranking = sorted(scores, key=lambda key: (scores[key]["mean_poisson_deviance"], key))
    table = pd.DataFrame([
        {"model": key, "selected_using_2023": key == chosen, **scores[key],
         "deviance_reduction_vs_average_pct": 100 * (1 - scores[key]["mean_poisson_deviance"] / scores[BASELINE]["mean_poisson_deviance"]),
         **{f"weekly_delta_{name}": value for name, value in intervals[key].items()}}
        for key in ranking
    ])
    table.to_csv(outdir / "comparison_2024.csv", index=False, encoding="utf-8-sig")
    pd.DataFrame([{ "model": item["id"], "family": item["family"], "status": item["status"],
                    **item.get("validation", {}), "iterations": item.get("iterations"), "error": item.get("error", "")}
                  for item in results]).to_csv(outdir / "validation_2023.csv", index=False, encoding="utf-8-sig")
    output = test[["date", "road_name", "weekday", "month", "time_block", "count"]].copy()
    for key, pred in predictions.items():
        output[key] = pred
    output.to_csv(outdir / "predictions_2024.csv.gz", index=False, encoding="utf-8-sig", compression="gzip")
    summary = {"plan": plan, "selection": selection, "validation_candidates": results, "refits": refits,
               "comparison_2024": scores, "posthoc_2024_ranking": ranking, "weekly_difference_vs_average": intervals,
               "quarter_scores": quarters,
               "versions": {name: importlib.metadata.version(name) for name in ["numpy", "pandas", "scikit-learn", "catboost", "lightgbm", "xgboost"]}}
    for source in plan["input_files"]:
        if fingerprint(Path(source["path"])) != source["sha256"]:
            raise ValueError("Prepared inputs changed during experiment")
    write_json(outdir / "comparison.json", summary)
    audit_event("comparison_complete", models=len(scores), selected_using_2023=chosen, posthoc_2024_best=ranking[0])
    return summary


def main() -> int:
    safe_stdout()
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--records", type=Path, default=DEFAULT_INPUT / "dongmyeong_records.csv")
    parser.add_argument("--audit", type=Path, default=DEFAULT_INPUT / "analysis.json")
    parser.add_argument("--output", type=Path, default=DEFAULT_OUTPUT)
    args = parser.parse_args()
    try:
        result = run_comparison(args.records, args.audit, args.output)
    except Exception as exc:
        audit_event("comparison_failed", error_type=type(exc).__name__, message=str(exc))
        raise
    print(json.dumps({"output": str(args.output.resolve()), "selection": result["selection"]["selected_using_2023"],
                      "comparison": result["comparison_2024"]}, ensure_ascii=False, indent=2))
    failed = any(item["status"] != "ok" for item in result["validation_candidates"]) or any(item["status"] != "ok" for item in result["refits"].values())
    return int(failed)


if __name__ == "__main__":
    raise SystemExit(main())
