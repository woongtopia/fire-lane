# /// script
# requires-python = ">=3.11,<3.14"
# dependencies = ["catboost>=1.2.8,<2", "numpy>=1.26,<3", "pandas>=2.2,<3"]
# ///
"""동명동의 과거 단속 기록 건수를 예측하는 독립 연구용 CLI.

실행 (저장소 루트, uv가 별도 학습 환경을 준비함):
  uv run tools/enforcement_forecast.py train
  uv run tools/enforcement_forecast.py predict --date 2026-10-16 --hour 14

예측 단위: 도로명 하나 × 날짜 하루 × 3시간 구간 [시작, 끝).
정답은 CSV에 남은 기록의 건수다. 차량 존재 확률·통행 가능 판정이 아니다.
파일 범위 안 빈 칸은 '기록 0건'일 뿐 현장 부재 관측이 아니다.
동구 전체 기록이 없는 날은 관측 상태 불명으로 제외한다(누락 확정 아님).
2026년 주소로 과거 위치를 연결했고, 위반시간 의미·단속 일정은 미검증이다.
기존 MASTER의 시간 분석 제한을 변경하거나 운영 경로 모델에 연결하지 않는다.

2022: 학습 / 2023년 1~10월: 조정 / 2024: 최종 비교 평가.
평가 모델은 2022년에 기록이 있던 도로만 사용한다. 2024 평가는 그 범위에 한한다.
마지막에 같은 도로 범위를 전체 기간으로 다시 학습해 추론용 모델을 별도 저장한다.
2024 평가는 '전체 기간 재학습 모델'의 독립 평가가 아니다.
"""

from __future__ import annotations

import argparse
import hashlib
import importlib.metadata
import json
import re
import sys
from pathlib import Path

import numpy as np
import pandas as pd
from console_output import safe_stdout

ROOT = Path(__file__).resolve().parents[1]
DEFAULT_INPUT = ROOT / "data/interim/parking_weekday_20261013"
DEFAULT_OUTPUT = ROOT / "data/interim/enforcement_forecast_20261013"
BLOCK_HOURS = 3
BASE_FEATURES = ["road_name", "weekday", "month"]
BASELINE_KEYS = ["road_name", "weekday", "time_block"]
EPSILON = 1e-12  # log(0) 방지용 수치 하한. 통행 판단의 임계값이 아니다.


def audit_event(event: str, **fields) -> None:
    """실패를 포함한 기계용 감사 로그. 로그 실패는 분석을 중단시키지 않는다."""
    line = " ".join([f"event={event}"] + [f"{k}={json.dumps(v, ensure_ascii=True)}" for k, v in fields.items()])
    try:
        print(line, file=sys.stderr, flush=True)
    except (OSError, ValueError):
        pass


def fingerprint(path: Path) -> str:
    return hashlib.sha256(path.read_bytes()).hexdigest()


def write_json(path: Path, value) -> None:
    path.write_text(json.dumps(value, ensure_ascii=False, indent=2, allow_nan=False), encoding="utf-8")


def load_records(records_path: Path, audit_path: Path) -> tuple[pd.DataFrame, dict]:
    frame = pd.read_csv(records_path, encoding="utf-8-sig", keep_default_na=False)
    required = {"source_file", "source_row", "위반일자", "위반시간", "road_name"}
    if not required.issubset(frame.columns):
        raise ValueError(f"Missing columns: {sorted(required - set(frame.columns))}")
    if frame.duplicated(["source_file", "source_row"]).any():
        raise ValueError("Duplicate source_file/source_row: repeated source records")
    if not frame["위반일자"].str.fullmatch(r"\d{4}-\d{2}-\d{2}").all():
        raise ValueError("Dates must use YYYY-MM-DD")
    if not frame["위반시간"].str.fullmatch(r"(?:[01]\d|2[0-3]):[0-5]\d:[0-5]\d").all():
        raise ValueError("Times must use valid HH:MM:SS values")
    row_numbers = pd.to_numeric(frame["source_row"], errors="raise")
    if not (np.isfinite(row_numbers) & row_numbers.ge(2) & row_numbers.eq(np.floor(row_numbers))).all():
        raise ValueError("source_row must be an integer CSV row number >= 2")
    frame["source_row"] = row_numbers.astype(int)
    frame["date"] = pd.to_datetime(frame["위반일자"], format="%Y-%m-%d", errors="raise")
    frame["hour"] = pd.to_datetime(frame["위반시간"], format="%H:%M:%S", errors="raise").dt.hour
    audit = json.loads(audit_path.read_text(encoding="utf-8"))
    if "scope_records" in audit and len(frame) != audit["scope_records"]:
        raise ValueError("Record count does not match the input audit")
    used = [s for s in audit["source_audit"] if s["used"]]
    if len({s["file"] for s in used}) != len(used):
        raise ValueError("Duplicate source edition in audit")
    if not set(frame.source_file).issubset({s["file"] for s in used}):
        raise ValueError("Records include a source excluded by the audit")
    for source in used:
        rows = frame[frame.source_file.eq(source["file"])]
        if not rows.date.between(source["date_min"], source["date_max"]).all():
            raise ValueError("Record outside source coverage")
        if "path" in source and "sha256" in source:
            original_path = Path(source["path"])
            if fingerprint(original_path) != source["sha256"]:
                raise ValueError("Original source fingerprint changed")
            original = pd.read_csv(original_path, encoding="cp949", dtype=str, keep_default_na=False)
            positions = rows.source_row.to_numpy() - 2
            if (positions >= len(original)).any():
                raise ValueError("source_row outside original CSV")
            compare = ["위반일자", "위반시간"]
            if "위반장소명" in rows and "위반장소명" in original:
                compare.append("위반장소명")
            if not rows[compare].reset_index(drop=True).equals(original.iloc[positions][compare].reset_index(drop=True)):
                raise ValueError("Prepared records differ from original source rows")
    if not frame.date.isin(covered_dates(audit)).all():
        raise ValueError("A record is present on a date marked unknown in the source audit")
    return frame, audit


def covered_dates(audit: dict) -> pd.DatetimeIndex:
    """자료가 있는 기간만 구성. 소스 전체에 기록 없는 날은 보수적으로 제외."""
    dates = pd.DatetimeIndex([])
    for source in audit["source_audit"]:
        if source["used"]:
            period = pd.date_range(source["date_min"], source["date_max"])
            period = period.difference(pd.to_datetime(source.get("zero_record_dates", [])))
            dates = dates.union(period)
    if dates.empty:
        raise ValueError("No covered dates")
    return dates.sort_values()


def make_panel(records: pd.DataFrame, dates: pd.DatetimeIndex, roads: list[str]) -> pd.DataFrame:
    """도로·날짜·시간 격자. 생성된 0칸은 새 관측자료가 아니다."""
    if not roads or len(set(roads)) != len(roads):
        raise ValueError("Road cohort must be nonempty and unique")
    rows = records[records.road_name.isin(roads) & records.date.isin(dates)].copy()
    rows["time_block"] = (rows.hour // BLOCK_HOURS).astype(str)
    index = pd.MultiIndex.from_product(
        [dates, roads, [str(n) for n in range(24 // BLOCK_HOURS)]],
        names=["date", "road_name", "time_block"],
    )
    counts = rows.groupby(["date", "road_name", "time_block"]).size()
    panel = counts.reindex(index, fill_value=0).rename("count").reset_index()
    panel["weekday"] = panel.date.dt.dayofweek.astype(str)
    panel["month"] = panel.date.dt.month.astype(str)
    if int(panel["count"].sum()) != len(rows):
        raise ValueError("Panel aggregation lost records")
    return panel


def feature_frame(panel: pd.DataFrame, with_time: bool = True) -> pd.DataFrame:
    columns = BASE_FEATURES + (["time_block"] if with_time else [])
    return panel[columns].astype(str)


def split_panel(panel: pd.DataFrame) -> dict[str, pd.DataFrame]:
    return {
        "train": panel[panel.date.between("2022-01-01", "2022-12-31")].copy(),
        "validation": panel[panel.date.between("2023-01-01", "2023-10-31")].copy(),
        "test": panel[panel.date.between("2024-01-01", "2024-12-27")].copy(),
    }


def fit_baseline(train: pd.DataFrame, keys: list[str], prior_strength: float = 4) -> pd.DataFrame:
    """희소한 칸의 평균을 도로 평균 쪽으로 완화. 4칸은 사전 고정한 실험값."""
    stats = train.groupby(keys)["count"].agg(["sum", "size"]).reset_index()
    road_mean = train.groupby("road_name")["count"].mean()
    prior = stats.road_name.map(road_mean).fillna(train["count"].mean())
    stats["prediction"] = (stats["sum"] + prior_strength * prior) / (stats["size"] + prior_strength)
    return stats[keys + ["prediction"]]


def baseline_predict(frame: pd.DataFrame, table: pd.DataFrame, keys: list[str], fallback: float) -> np.ndarray:
    values = frame[keys].merge(table, on=keys, how="left", validate="many_to_one", sort=False)
    return values.prediction.fillna(fallback).to_numpy(dtype=float)


def make_model(iterations: int = 600, with_time: bool = True):
    # 도구를 읽거나 전처리 검사만 할 때는 CatBoost 설치가 필요 없다.
    from catboost import CatBoostRegressor

    return CatBoostRegressor(
        loss_function="Poisson",  # 0 이상 기록 건수의 평균을 학습
        eval_metric="Poisson",
        iterations=iterations,
        depth=5,
        learning_rate=0.05,
        l2_leaf_reg=5,
        cat_features=BASE_FEATURES + (["time_block"] if with_time else []),
        random_seed=42,
        thread_count=4,
        allow_writing_files=False,
        verbose=False,
    )


def expected_counts(model, features: pd.DataFrame) -> np.ndarray:
    # Poisson 예측은 이미 exp 변환된다. np.exp를 한 번 더 적용하지 않는다.
    result = np.asarray(model.predict(features, prediction_type="Exponent"), dtype=float)
    if not np.isfinite(result).all() or (result < 0).any():
        raise ValueError("Non-finite or negative predicted record count")
    return result


def score_predictions(frame: pd.DataFrame, predictions: np.ndarray) -> dict:
    y = frame["count"].to_numpy(dtype=float)
    mu = np.maximum(predictions, EPSILON)
    positive = y > 0
    term = np.zeros_like(y)
    term[positive] = y[positive] * np.log(y[positive] / mu[positive])
    ranked = frame[["date", "time_block", "road_name", "count"]].assign(prediction=predictions)
    ranked = ranked.sort_values(["date", "time_block", "prediction", "road_name"], ascending=[True, True, False, True])
    top = ranked.groupby(["date", "time_block"], sort=False).head(5)
    actual = float(y.sum())
    return {
        "mean_poisson_deviance": float(np.mean(2 * (term - y + mu))),
        "mae_records_per_3h_cell": float(np.mean(np.abs(y - predictions))),
        "actual_records": int(actual),
        "predicted_records_total": float(np.sum(predictions)),
        "top5_observed_record_share": float(top["count"].sum() / actual) if actual else None,
        "grid_cells": len(frame),
        "positive_cells": int(positive.sum()),
    }


def train_experiment(records_path: Path, audit_path: Path, outdir: Path, iterations: int = 600) -> dict:
    if outdir.exists() and any(outdir.iterdir()):
        raise ValueError("Output directory must be empty; use a new --output to preserve prior runs")
    records, audit = load_records(records_path, audit_path)
    matched = records[records.road_name.ne("")].copy()
    # 미래 평가 자료로 모델의 대상 도로를 고르지 않는다.
    roads = sorted(matched.loc[matched.date.dt.year.eq(2022), "road_name"].unique())
    dates = covered_dates(audit)
    panel = make_panel(matched, dates, roads)
    parts = split_panel(panel)
    if any(p.empty or p["count"].sum() == 0 for p in parts.values()):
        raise ValueError("Every temporal split needs covered dates and positive records")
    audit_event("input_validated", source_records=len(records), matched_records=len(matched), roads=len(roads), grid_cells=len(panel))
    train, validation, test = (parts[k] for k in ["train", "validation", "test"])
    development = pd.concat([train, validation], ignore_index=True)
    outdir.mkdir(parents=True, exist_ok=True)
    candidates = {}
    scores = {"validation": {}, "test": {}}
    best_iterations = {}
    test_output = test[["date", "road_name", "weekday", "time_block", "count"]].copy()

    # 시간 포함/제외 모델을 사전 지정한다. 최종 평가 결과로 조정하지 않는다.
    for label, with_time in [("catboost_calendar", False), ("catboost_time", True)]:
        model = make_model(iterations=iterations, with_time=with_time)
        audit_event("training_started", model=label, period="2022")
        model.fit(
            feature_frame(train, with_time), train["count"],
            eval_set=(feature_frame(validation, with_time), validation["count"]),
            early_stopping_rounds=60,
            use_best_model=True,
        )
        best_iterations[label] = model.tree_count_
        scores["validation"][label] = score_predictions(validation, expected_counts(model, feature_frame(validation, with_time)))
        # 2024를 보지 않고 결정한 나무 개수로 2022+2023을 다시 학습한다.
        evaluation_model = make_model(model.tree_count_, with_time)
        evaluation_model.fit(feature_frame(development, with_time), development["count"])
        prediction = expected_counts(evaluation_model, feature_frame(test, with_time))
        scores["test"][label] = score_predictions(test, prediction)
        test_output[label] = prediction
        evaluation_model.save_model(str(outdir / f"evaluation_{label}.cbm"))
        candidates[label] = with_time
        audit_event("evaluation_completed", model=label, iterations=model.tree_count_)

    baseline_definitions = {
        "road_weekday_mean": ["road_name", "weekday"],
        "road_weekday_time_mean": BASELINE_KEYS,
    }
    for split_name, fit_frame, eval_frame in [("validation", train, validation), ("test", development, test)]:
        for name, keys in baseline_definitions.items():
            table = fit_baseline(fit_frame, keys)
            pred = baseline_predict(eval_frame, table, keys, float(fit_frame["count"].mean()))
            scores[split_name][name] = score_predictions(eval_frame, pred)
            if split_name == "test":
                test_output[name] = pred
        mean_pred = np.full(len(eval_frame), fit_frame["count"].mean())
        scores[split_name]["constant_mean"] = score_predictions(eval_frame, mean_pred)
        scores[split_name]["all_zero_mae_reference"] = {
            "mae_records_per_3h_cell": float(eval_frame["count"].mean()),
            "note": "0만 예측해도 MAE가 작을 수 있음; Poisson 모델 선택 후보에서 제외",
        }
    # 선택은 오직 2023 검증 자료에서 한다. 2024 결과는 정직하게 보고만 한다.
    eligible = list(candidates) + list(baseline_definitions) + ["constant_mean"]
    selected = min(eligible, key=lambda k: scores["validation"][k]["mean_poisson_deviance"])
    final_support = matched[matched.road_name.isin(roads)].groupby("road_name").size().to_dict()
    metadata = {
        "schema_version": 1,
        "purpose": "experimental_record_count_forecast",
        "target": "CSV에 남은 도로별 하루 3시간 구간의 단속 기록 건수",
        "not_targets": ["차량 존재 확률", "실제 주정차 대수", "소방차 통행 가능 여부"],
        "block_hours": BLOCK_HOURS,
        "selected_by_validation": selected,
        "roads": roads,
        "support_records": {k: int(v) for k, v in final_support.items()},
        "trained_through": str(panel.date.max().date()),
        "train_range": [str(panel.date.min().date()), str(panel.date.max().date())],
        "covered_dates": [str(d.date()) for d in dates],
        "best_iterations": best_iterations,
        "full_history_refit_is_not_independently_tested": True,
        "temporal_extrapolation_is_unverified": True,
        "time_field_semantics_verified": False,
        "spatial_reference_year": 2026,
        "prior_strength": 4,
        "source_sha256": {"records": fingerprint(records_path), "audit": fingerprint(audit_path)},
        "training_code_sha256": fingerprint(Path(__file__)),
        "dependencies": {p: importlib.metadata.version(p) for p in ["catboost", "pandas", "numpy"]},
        "catboost_time_test_better_than_time_mean": scores["test"]["catboost_time"]["mean_poisson_deviance"] < scores["test"]["road_weekday_time_mean"]["mean_poisson_deviance"],
    }
    # 요청한 CatBoost 모델 둘 다 저장하고, 검증으로 선택한 모델을 명시한다.
    for label, with_time in candidates.items():
        final_model = make_model(best_iterations[label], with_time)
        final_model.fit(feature_frame(panel, with_time), panel["count"])
        final_model.save_model(str(outdir / f"{label}.cbm"))
        reloaded = make_model(1, with_time)
        reloaded.load_model(str(outdir / f"{label}.cbm"))
        sample = feature_frame(panel.iloc[:64], with_time)
        if not np.allclose(expected_counts(final_model, sample), expected_counts(reloaded, sample), rtol=1e-12):
            raise ValueError("Saved model predictions differ after reload")
    for name, keys in baseline_definitions.items():
        fit_baseline(panel, keys).to_csv(outdir / f"{name}.csv", index=False, encoding="utf-8-sig")
    metadata["constant_mean"] = float(panel["count"].mean())
    excluded = matched[~matched.road_name.isin(roads)]
    summary = {
        "metadata": metadata,
        "input_records": len(records),
        "mapped_records": len(matched),
        "cohort_records": int(panel["count"].sum()),
        "unmapped_records": int(records.road_name.eq("").sum()),
        "excluded_unseen_road_records_by_year": {str(k): int(v) for k, v in excluded.groupby(excluded.date.dt.year).size().items()},
        "split_summary": {
            k: {"dates": p.date.nunique(), "cells": len(p), "records": int(p["count"].sum()), "start": str(p.date.min().date()), "end": str(p.date.max().date())}
            for k, p in parts.items()
        },
        "source_coverage": audit["source_audit"],
        "scores": scores,
        "selection_metric": "2023 validation mean Poisson deviance (lower is better)",
        "ranking_metric": "각 날짜·3시간대에서 예측 상위 5개 도로에 포함된 실제 단속 기록 비율. 차량 존재 정확도가 아님",
        "limitations": [
            "파일 내 빈 칸은 기록 0건이며 차량 부재 관측이 아님",
            "동구 전체 기록 없는 날은 관측 상태 불명으로 제외; 실제 자료 누락을 확인한 것은 아님",
            "2023년 11~12월은 자료가 없어 학습·평가에서 제외",
            "2026년 지도에 과거 주소를 연결했으므로 과거 현장 위치는 미검증",
            "단속 시각의 의미와 단속 노출을 모름; 14시 집중 원인은 미확인",
            "도로 집계이며 소방차 통행 판정·세그먼트별 위험·차량 존재 확률로 사용할 수 없음",
            "2024 독립 비교 평가는 2022에 관측된 도로만 포함; 현재 시점 정확도는 미검증",
            "검증 자료로 조정했으므로 validation 수치는 독립 성능이 아님",
        ],
    }
    test_output.to_csv(outdir / "test_predictions.csv", index=False, encoding="utf-8-sig")
    write_json(outdir / "model_metadata.json", metadata)
    write_json(outdir / "evaluation.json", summary)
    audit_event("training_completed", selected=selected, roads=len(roads), actual_test_records=int(test["count"].sum()))
    return summary


def predict_from_bundle(model_dir: Path, date: str, hour: int, road: str | None = None) -> dict:
    if isinstance(hour, bool) or not isinstance(hour, int) or not 0 <= hour <= 23:
        raise ValueError("hour must be an integer from 0 through 23")
    if not isinstance(date, str) or not re.fullmatch(r"\d{4}-\d{2}-\d{2}", date):
        raise ValueError("date must use YYYY-MM-DD")
    when = pd.to_datetime(date, format="%Y-%m-%d", errors="raise")
    if pd.isna(when) or when.tzinfo is not None or when != when.normalize():
        raise ValueError("date must be a local calendar date, YYYY-MM-DD")
    meta = json.loads((model_dir / "model_metadata.json").read_text(encoding="utf-8"))
    if meta["schema_version"] != 1 or meta["block_hours"] != BLOCK_HOURS:
        raise ValueError("Unsupported model metadata")
    roads = meta["roads"] if road is None else [road]
    if not set(roads).issubset(meta["roads"]):
        raise ValueError("Unknown road: no validated cohort support; do not substitute zero")
    block = hour // BLOCK_HOURS
    features = pd.DataFrame({"road_name": roads, "weekday": str(when.dayofweek), "month": str(when.month), "time_block": str(block)})
    forecasts = {}
    for name, with_time in [("catboost_calendar", False), ("catboost_time", True)]:
        model = make_model(1, with_time)
        model.load_model(str(model_dir / f"{name}.cbm"))
        forecasts[name] = expected_counts(model, feature_frame(features, with_time))
    selected = meta["selected_by_validation"]
    if selected in forecasts:
        values = forecasts[selected]
    elif selected == "constant_mean":
        values = np.full(len(features), meta["constant_mean"])
    else:
        keys = BASELINE_KEYS if selected == "road_weekday_time_mean" else ["road_name", "weekday"]
        table = pd.read_csv(model_dir / f"{selected}.csv", dtype={k: str for k in keys})
        values = baseline_predict(features, table, keys, meta["constant_mean"])
    results = features[["road_name"]].copy()
    results["expected_records"] = values
    results["catboost_expected_records"] = forecasts["catboost_time"]
    results["historical_support_records"] = results.road_name.map(meta["support_records"])
    results = results.sort_values(["expected_records", "road_name"], ascending=[False, True])
    return {
        "date": str(when.date()), "timezone": "Asia/Seoul",
        "period": f"{block * BLOCK_HOURS:02d}:00–{(block + 1) * BLOCK_HOURS:02d}:00",
        "interval": "start inclusive, end exclusive",
        "unit": "CSV 단속 기록 건 / 도로 / 해당 날짜의 3시간",
        "selected_model": selected,
        "trained_through": meta["trained_through"],
        "days_after_training": max(0, (when - pd.Timestamp(meta["trained_through"])).days),
        "inside_training_span": pd.Timestamp(meta["train_range"][0]) <= when <= pd.Timestamp(meta["train_range"][1]),
        "date_used_in_training": str(when.date()) in meta.get("covered_dates", []),
        "catboost_time_test_better_than_time_mean": meta.get("catboost_time_test_better_than_time_mean"),
        "warning": "현재 현장 정확도 미검증. 차량 존재 확률·통행 판단 아님. CatBoost 자체 예측도 함께 표시.",
        "roads": results.to_dict("records"),
    }


def main() -> int:
    safe_stdout()
    parser = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    sub = parser.add_subparsers(dest="command", required=True)
    train = sub.add_parser("train", help="시간 순서로 검증하고 전체 기간 실험 모델 저장")
    train.add_argument("--records", type=Path, default=DEFAULT_INPUT / "dongmyeong_records.csv")
    train.add_argument("--audit", type=Path, default=DEFAULT_INPUT / "analysis.json")
    train.add_argument("--output", type=Path, default=DEFAULT_OUTPUT)
    train.add_argument("--iterations", type=int, default=600)
    predict = sub.add_parser("predict", help="저장된 실험 모델로 도로별 기록 건수 추론")
    predict.add_argument("--model-dir", type=Path, default=DEFAULT_OUTPUT)
    predict.add_argument("--date", required=True, help="YYYY-MM-DD, 한국 달력 날짜")
    predict.add_argument("--hour", required=True, type=int, help="0~23; 포함된 3시간 구간을 예측")
    predict.add_argument("--road", help="생략하면 학습 대상 도로 전체")
    args = parser.parse_args()
    try:
        if args.command == "train":
            if args.iterations < 1:
                raise ValueError("iterations must be positive")
            summary = train_experiment(args.records, args.audit, args.output, args.iterations)
            print(json.dumps({"output": str(args.output), "selected": summary["metadata"]["selected_by_validation"], "test": summary["scores"]["test"]}, ensure_ascii=False, indent=2))
        else:
            print(json.dumps(predict_from_bundle(args.model_dir, args.date, args.hour, args.road), ensure_ascii=False, indent=2))
    except Exception as exc:
        audit_event("failed", command=args.command, error_type=type(exc).__name__)
        print(f"오류: {exc}", file=sys.stderr)
        return 1
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
