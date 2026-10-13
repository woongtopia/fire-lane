"""합성 자료로 과거 단속 기록 예측의 집계·검증·추론 경계를 검사한다.

이 fixture는 실제 단속 기록이나 차량 존재의 정답 자료가 아니다.
"""

import hashlib
import json
from pathlib import Path

import enforcement_forecast
import numpy as np
import pandas as pd
import pytest
from enforcement_forecast import (
    baseline_predict,
    covered_dates,
    expected_counts,
    feature_frame,
    fit_baseline,
    load_records,
    make_model,
    make_panel,
    predict_from_bundle,
    split_panel,
)


@pytest.fixture
def source_audit():
    return {
        "source_audit": [
            {
                "file": "unused-edition.csv",
                "used": False,
                "date_min": "2023-11-01",
                "date_max": "2023-12-31",
                "zero_record_dates": [],
            },
            {
                "file": "synthetic-old.csv",
                "used": True,
                "date_min": "2022-12-22",
                "date_max": "2023-10-31",
                "zero_record_dates": ["2022-12-23"],
            },
            {
                "file": "synthetic-new.csv",
                "used": True,
                "date_min": "2024-01-01",
                "date_max": "2024-01-03",
                "zero_record_dates": ["2024-01-02"],
            },
        ],
    }


@pytest.fixture
def synthetic_records():
    return pd.DataFrame({
        "date": pd.to_datetime([
            "2022-12-22", "2022-12-22", "2022-12-22", "2022-12-22",
            "2022-12-22", "2022-12-24",
        ]),
        "hour": [0, 2, 3, 14, 23, 15],
        "road_name": ["합성A로", "합성A로", "합성A로", "합성B로", "합성B로", "합성A로"],
    })


@pytest.fixture
def synthetic_source_files(tmp_path, source_audit):
    records = pd.DataFrame({
        "source_file": ["synthetic-old.csv", "synthetic-old.csv"],
        "source_row": [2, 3],
        "위반일자": ["2022-12-22", "2022-12-22"],
        "위반시간": ["14:30:00", "14:30:00"],
        "위반장소명": ["합성 장소", "합성 장소"],
        "road_name": ["합성A로", "합성A로"],
    })
    source_audit.update({
        "scope_records": 2,
        "road_matched_records": 2,
        "road_unmatched_records": 0,
    })
    records_path = tmp_path / "synthetic-records.csv"
    audit_path = tmp_path / "synthetic-audit.json"
    records.to_csv(records_path, encoding="utf-8-sig", index=False)
    audit_path.write_text(json.dumps(source_audit, ensure_ascii=False), encoding="utf-8")
    return records_path, audit_path


@pytest.fixture
def synthetic_raw_source(synthetic_source_files):
    records_path, audit_path = synthetic_source_files
    prepared = pd.read_csv(records_path)
    original_path = records_path.parent / "synthetic-old.csv"
    prepared[["위반일자", "위반시간", "위반장소명"]].to_csv(
        original_path, encoding="cp949", index=False,
    )
    audit = json.loads(audit_path.read_text(encoding="utf-8"))
    source = next(s for s in audit["source_audit"] if s["file"] == original_path.name)
    source["path"] = str(original_path)
    source["sha256"] = hashlib.sha256(original_path.read_bytes()).hexdigest()
    audit_path.write_text(json.dumps(audit, ensure_ascii=False), encoding="utf-8")
    return records_path, audit_path, original_path


def test_loader_verifies_original_cp949_records(synthetic_raw_source):
    records_path, audit_path, _ = synthetic_raw_source
    records, _ = load_records(records_path, audit_path)
    assert len(records) == 2
    assert records["위반장소명"].tolist() == ["합성 장소", "합성 장소"]


def test_loader_rejects_original_file_changed_after_audit(synthetic_raw_source):
    records_path, audit_path, original_path = synthetic_raw_source
    original_path.write_bytes(original_path.read_bytes() + b"\r\n")
    with pytest.raises(ValueError, match="fingerprint changed"):
        load_records(records_path, audit_path)


def test_loader_rejects_prepared_time_that_disagrees_with_original(synthetic_raw_source):
    records_path, audit_path, _ = synthetic_raw_source
    prepared = pd.read_csv(records_path)
    prepared.loc[0, "위반시간"] = "15:30:00"
    prepared.to_csv(records_path, encoding="utf-8-sig", index=False)
    with pytest.raises(ValueError, match="differ from original"):
        load_records(records_path, audit_path)


def test_loader_preserves_distinct_source_rows_even_when_event_fields_repeat(
    synthetic_source_files,
):
    records, _ = load_records(*synthetic_source_files)
    assert len(records) == 2
    assert records["source_row"].tolist() == [2, 3]
    assert records["hour"].tolist() == [14, 14]
    assert (records["date"] == pd.Timestamp("2022-12-22")).all()


def test_loader_rejects_duplicate_source_row(synthetic_source_files):
    records_path, audit_path = synthetic_source_files
    records = pd.read_csv(records_path)
    records.loc[1, "source_row"] = records.loc[0, "source_row"]
    records.to_csv(records_path, encoding="utf-8-sig", index=False)
    with pytest.raises(ValueError):
        load_records(records_path, audit_path)


@pytest.mark.parametrize("column,value", [
    ("위반일자", "2022-02-30"),
    ("위반시간", "25:00:00"),
    ("위반시간", "12:60:00"),
    ("위반시간", "09:00:61"),
])
def test_loader_rejects_invalid_calendar_or_clock_values(synthetic_source_files, column, value):
    records_path, audit_path = synthetic_source_files
    records = pd.read_csv(records_path)
    records.loc[0, column] = value
    records.to_csv(records_path, encoding="utf-8-sig", index=False)
    with pytest.raises(ValueError):
        load_records(records_path, audit_path)


def test_covered_dates_excludes_unknown_days_gaps_and_unused_edition(source_audit):
    dates = covered_dates(source_audit)
    assert dates.is_unique
    assert dates.is_monotonic_increasing
    assert pd.Timestamp("2022-12-22") in dates
    assert pd.Timestamp("2023-10-31") in dates
    assert pd.Timestamp("2024-01-03") in dates
    for unknown in ("2022-12-23", "2023-11-01", "2023-12-31", "2024-01-02"):
        assert pd.Timestamp(unknown) not in dates


def test_panel_preserves_record_counts_and_three_hour_boundaries(synthetic_records):
    dates = pd.to_datetime(["2022-12-22", "2022-12-24"])
    panel = make_panel(synthetic_records, dates, ["합성A로", "합성B로"])
    assert len(panel) == 2 * 2 * 8
    assert panel["count"].sum() == len(synthetic_records)
    assert not panel.duplicated(["date", "road_name", "time_block"]).any()
    assert set(panel["time_block"]) == set(map(str, range(8)))
    counts = panel.set_index(["date", "road_name", "time_block"])["count"]
    day = pd.Timestamp("2022-12-22")
    assert counts.loc[(day, "합성A로", "0")] == 2
    assert counts.loc[(day, "합성A로", "1")] == 1
    assert counts.loc[(day, "합성B로", "4")] == 1
    assert counts.loc[(day, "합성B로", "7")] == 1
    assert counts.loc[(day, "합성A로", "7")] == 0
    assert set(panel.loc[panel.date.eq(day), "weekday"]) == {"3"}
    assert set(panel["month"]) == {"12"}


def test_panel_uses_only_requested_road_cohort(synthetic_records):
    panel = make_panel(
        synthetic_records,
        pd.to_datetime(["2022-12-22", "2022-12-24"]),
        ["합성A로"],
    )
    assert set(panel["road_name"]) == {"합성A로"}
    assert panel["count"].sum() == 4


def test_split_is_chronological_and_has_no_overlapping_dates():
    panel = pd.DataFrame({
        "date": pd.to_datetime([
            "2022-01-01", "2022-12-31", "2023-01-01", "2023-10-31",
            "2024-01-01", "2024-12-27",
        ]),
        "count": [1, 2, 3, 4, 5, 6],
    })
    split = split_panel(panel)
    assert set(split) == {"train", "validation", "test"}
    assert split["train"]["count"].tolist() == [1, 2]
    assert split["validation"]["count"].tolist() == [3, 4]
    assert split["test"]["count"].tolist() == [5, 6]
    assert split["train"].date.max() < split["validation"].date.min()
    assert split["validation"].date.max() < split["test"].date.min()


@pytest.mark.parametrize("with_time", [True, False])
def test_feature_frame_never_exposes_target_or_source_provenance(with_time):
    panel = pd.DataFrame({
        "date": pd.to_datetime(["2024-01-01"]),
        "road_name": ["합성A로"], "weekday": ["0"], "month": ["1"],
        "time_block": ["4"], "count": [91], "source_row": [999],
        "source_file": ["future.csv"],
    })
    original = panel.copy(deep=True)
    features = feature_frame(panel, with_time=with_time)
    expected = ["road_name", "weekday", "month"] + (["time_block"] if with_time else [])
    assert features.columns.tolist() == expected
    pd.testing.assert_frame_equal(panel, original)


def test_baseline_preserves_query_order_and_uses_fallback_for_unseen_group():
    table = pd.DataFrame({
        "road_name": ["합성A로", "합성B로"],
        "weekday": ["0", "1"],
        "prediction": [0.25, 2.0],
    })
    query = pd.DataFrame({
        "road_name": ["미등록로", "합성B로", "합성A로", "합성B로"],
        "weekday": ["0", "1", "0", "1"],
    }, index=[12, 3, 8, 4])
    result = baseline_predict(query, table, ["road_name", "weekday"], fallback=0.5)
    np.testing.assert_allclose(result, [0.5, 2.0, 0.25, 2.0])


def test_smoothed_baseline_retains_constant_training_rate():
    train = pd.DataFrame({
        "road_name": ["합성A로", "합성A로", "합성B로"],
        "weekday": ["0", "0", "1"],
        "count": [2, 2, 2],
    })
    table = fit_baseline(train, ["road_name", "weekday"], prior_strength=4)
    assert not table.duplicated(["road_name", "weekday"]).any()
    np.testing.assert_allclose(table["prediction"], 2.0)


def test_expected_counts_requests_exponent_exactly_once():
    class SyntheticModel:
        def __init__(self):
            self.calls = []

        def predict(self, frame, **kwargs):
            self.calls.append(kwargs)
            return np.array([0.25, 1.0, 4.0])

    model = SyntheticModel()
    result = expected_counts(model, pd.DataFrame({"road_name": ["A", "B", "C"]}))
    np.testing.assert_allclose(result, [0.25, 1.0, 4.0])
    assert len(model.calls) == 1
    assert model.calls[0]["prediction_type"] == "Exponent"


@pytest.mark.parametrize("bad", [-0.1, np.nan, np.inf, -np.inf])
def test_expected_counts_rejects_invalid_output(bad):
    class SyntheticModel:
        def predict(self, frame, **kwargs):
            return np.array([bad])

    with pytest.raises(ValueError):
        expected_counts(SyntheticModel(), pd.DataFrame({"road_name": ["A"]}))


@pytest.mark.parametrize("hour", [-1, 24, 14.5, "14", True])
def test_prediction_rejects_invalid_hour_before_reading_model(hour):
    with pytest.raises(ValueError):
        predict_from_bundle(Path("nonexistent-synthetic-bundle"), "2026-10-16", hour)


def test_prediction_rejects_unknown_road_instead_of_returning_zero(tmp_path):
    metadata = {"schema_version": 1, "block_hours": 3, "roads": ["합성A로"]}
    (tmp_path / "model_metadata.json").write_text(json.dumps(metadata), encoding="utf-8")
    with pytest.raises(ValueError, match="Unknown road"):
        predict_from_bundle(tmp_path, "2026-10-16", 14, road="미등록로")


@pytest.mark.parametrize("date,inside_span,used_in_training", [
    ("2026-10-16", False, False),
    ("2023-11-17", True, False),
    ("2024-01-05", True, True),
])
def test_prediction_keeps_count_units_and_distinguishes_coverage_from_span(
    tmp_path, monkeypatch, date, inside_span, used_in_training,
):
    metadata = {
        "schema_version": 1, "block_hours": 3, "roads": ["합성A로"],
        "selected_by_validation": "catboost_time", "trained_through": "2024-12-27",
        "train_range": ["2022-01-01", "2024-12-27"],
        "covered_dates": ["2024-01-05"],
        "support_records": {"합성A로": 12},
    }
    (tmp_path / "model_metadata.json").write_text(json.dumps(metadata), encoding="utf-8")
    seen_features = []

    class SyntheticModel:
        def load_model(self, path):
            pass

        def predict(self, frame, **kwargs):
            seen_features.append(frame.copy())
            return np.full(len(frame), 0.8)

    monkeypatch.setattr(enforcement_forecast, "make_model", lambda *args: SyntheticModel())
    result = predict_from_bundle(tmp_path, date, 14)
    assert result["period"] == "12:00–15:00"
    assert result["interval"] == "start inclusive, end exclusive"
    assert result["timezone"] == "Asia/Seoul"
    assert "기록 건" in result["unit"]
    assert result["inside_training_span"] is inside_span
    assert result["date_used_in_training"] is used_in_training
    assert (result["days_after_training"] > 0) is (not inside_span)
    assert result["roads"][0]["expected_records"] == 0.8
    assert result["roads"][0]["historical_support_records"] == 12
    assert seen_features[-1]["time_block"].tolist() == ["4"]
    assert seen_features[-1]["weekday"].tolist() == ["4"]


def test_main_audits_unexpected_training_failure(monkeypatch, capsys):
    class SyntheticTrainingError(Exception):
        """선택 의존 라이브러리의 예외를 모사한 합성 실패."""

    def fail_training(*args, **kwargs):
        raise SyntheticTrainingError("Synthetic estimator failure")

    monkeypatch.setattr(enforcement_forecast, "safe_stdout", lambda: None)
    monkeypatch.setattr(enforcement_forecast.sys, "argv", ["enforcement_forecast.py", "train"])
    monkeypatch.setattr(enforcement_forecast, "train_experiment", fail_training)
    assert enforcement_forecast.main() == 1
    captured = capsys.readouterr()
    assert "event=failed" in captured.err
    assert 'command="train"' in captured.err
    assert 'error_type="SyntheticTrainingError"' in captured.err
    assert "Synthetic estimator failure" in captured.err


def test_catboost_poisson_export_preserves_expected_counts(tmp_path):
    catboost = pytest.importorskip("catboost")
    features = pd.DataFrame({
        "road_name": ["합성A로", "합성B로"] * 8,
        "weekday": list(map(str, range(7))) * 2 + ["0", "1"],
        "month": ["1"] * 16,
        "time_block": ["3", "4"] * 8,
    })
    target = np.array([0, 1, 0, 2, 0, 1, 0, 3] * 2)
    model = make_model(iterations=5, with_time=True)
    model.fit(features, target)
    prediction = expected_counts(model, features)
    assert np.isfinite(prediction).all()
    assert (prediction >= 0).all()
    raw = model.predict(features, prediction_type="RawFormulaVal")
    np.testing.assert_allclose(prediction, np.exp(raw), rtol=1e-10)
    model_path = tmp_path / "synthetic-model.cbm"
    model.save_model(str(model_path))
    restored = catboost.CatBoostRegressor()
    restored.load_model(str(model_path))
    np.testing.assert_allclose(expected_counts(restored, features), prediction, rtol=1e-10)
