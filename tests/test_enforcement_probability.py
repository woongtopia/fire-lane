"""합성 자료로 단속 기록 발생 확률의 분모·레이블·시간 분리를 검사한다.

현장 주차 유무나 실제 예측 정확도를 입증하는 검사가 아니다.
"""

import enforcement_probability as probability
import numpy as np
import pandas as pd
import pytest


def synthetic_binary_frame(labels, *, road="합성A로", start="2022-01-04", hour=13):
    """매주 같은 요일·시간에 만든 합성 입력. 실제 단속 자료가 아니다."""
    dates = pd.date_range(start, periods=len(labels), freq="7D")
    return pd.DataFrame({
        "date": dates,
        "road_name": road,
        "weekday": dates.dayofweek,
        "month": dates.month,
        "hour": hour,
        "count": labels,
        "has_record": labels,
    })


def test_calendar_denominator_includes_file_zero_days_and_excludes_unprovided_gap():
    audit = {"source_audit": [
        {"used": True, "date_min": "2022-01-01", "date_max": "2022-01-03",
         "zero_record_dates": ["2022-01-02"]},
        {"used": True, "date_min": "2022-01-03", "date_max": "2022-01-04",
         "zero_record_dates": []},
        {"used": True, "date_min": "2024-01-01", "date_max": "2024-01-02",
         "zero_record_dates": []},
        {"used": False, "date_min": "2022-01-05", "date_max": "2023-12-31",
         "zero_record_dates": []},
    ]}
    result = probability.calendar_dates(audit)
    assert result.tolist() == pd.to_datetime([
        "2022-01-01", "2022-01-02", "2022-01-03", "2022-01-04",
        "2024-01-01", "2024-01-02",
    ]).tolist()
    assert result.is_unique
    assert result.is_monotonic_increasing


def test_hourly_panel_counts_many_tickets_as_one_record_positive_cell():
    dates = pd.date_range("2022-01-04", periods=2)
    records = pd.DataFrame({
        "road_name": ["합성A로", "합성A로", "합성A로", "합성B로", "제외도로"],
        "date": pd.to_datetime(["2022-01-04"] * 3 + ["2022-01-05"] * 2),
        "hour": [13, 13, 14, 23, 13],
    })
    before = records.copy(deep=True)
    result = probability.make_hourly_panel(records, dates, ["합성A로", "합성B로"])
    pd.testing.assert_frame_equal(records, before)
    assert len(result) == 2 * 2 * 24
    assert result["count"].sum() == 4
    assert result.has_record.sum() == 3
    assert result.has_record.tolist() == result["count"].gt(0).astype(int).tolist()
    assert not result.duplicated(["road_name", "date", "hour"]).any()
    selected = result[
        result.road_name.eq("합성A로")
        & result.date.eq(pd.Timestamp("2022-01-04"))
        & result.hour.astype(int).eq(13)
    ].iloc[0]
    assert selected["count"] == 2
    assert selected.has_record == 1
    assert result.weekday.astype(int).tolist() == result.date.dt.dayofweek.tolist()
    assert result.month.astype(int).tolist() == result.date.dt.month.tolist()


def test_temporal_parts_keep_model_fit_calibration_selection_and_test_separate():
    dates = pd.to_datetime([
        "2022-01-01", "2022-12-31", "2023-01-01", "2023-05-31",
        "2023-06-01", "2023-10-31", "2024-01-01", "2024-12-27",
    ])
    panel = pd.DataFrame({"date": dates, "has_record": [0, 1] * 4})
    before = panel.copy(deep=True)
    parts = probability.temporal_parts(panel)
    pd.testing.assert_frame_equal(panel, before)
    expected = {
        "train": dates[:2],
        "calibration": dates[2:4],
        "selection": dates[4:6],
        "test": dates[6:8],
    }
    assert set(parts) == set(expected)
    for name, period in expected.items():
        assert parts[name].date.tolist() == period.tolist()
    ordered = [parts[name] for name in expected]
    for earlier, later in zip(ordered, ordered[1:], strict=False):
        assert earlier.date.max() < later.date.min()
    assert len(set().union(*(set(part.index) for part in parts.values()))) == len(panel)


def test_unsmoothed_ratio_is_seven_record_days_out_of_ten_calendar_days():
    train = synthetic_binary_frame([1] * 7 + [0] * 3)
    query = train.iloc[[8, 1]].copy()
    query["date"] = pd.Timestamp("2026-10-13")
    query["month"] = 10
    query["count"] = [999, 0]
    query["has_record"] = [0, 1]
    model = probability.fit_ratio(train, prior_strength=0.0)
    result = probability.predict_ratio(model, query)
    np.testing.assert_allclose(result, [0.7, 0.7])
    query["has_record"] = [1, 0]
    query["count"] = [-100, 900]
    np.testing.assert_array_equal(result, probability.predict_ratio(model, query))


def test_unsmoothed_ratio_preserves_zero_one_and_query_order():
    low = synthetic_binary_frame([0, 0], road="합성B로")
    high = synthetic_binary_frame([1, 1], road="합성A로")
    train = pd.concat([low, high], ignore_index=True)
    query = train.iloc[[2, 0, 3]].copy()
    query.index = [90, 2, 11]
    result = probability.predict_ratio(probability.fit_ratio(train, prior_strength=0), query)
    np.testing.assert_array_equal(result, [1, 0, 1])


def test_ratio_smoothing_uses_only_training_road_prior_and_handles_unseen_groups():
    seen = synthetic_binary_frame([1, 0, 0, 0], hour=13)
    other_hour = synthetic_binary_frame([1, 1], hour=14)
    train = pd.concat([seen, other_hour], ignore_index=True)
    bundle = probability.fit_ratio(train, prior_strength=2)
    query = train.iloc[[0, 4, 0, 0]].copy()
    query.iloc[2, query.columns.get_loc("hour")] = 23
    query.iloc[3, query.columns.get_loc("road_name")] = "미학습도로"
    prediction = probability.predict_ratio(bundle, query)
    np.testing.assert_allclose(prediction, [1 / 3, 3 / 4, 1 / 2, 1 / 2])


def test_probability_metrics_use_binary_labels_and_keep_exact_zero_one_finite():
    pytest.importorskip("sklearn")
    frame = synthetic_binary_frame([0, 1, 0, 1])
    pred = np.array([0.0, 1.0, 0.25, 0.75])
    result = probability.score_probability(frame, pred)
    assert result["brier_score"] == pytest.approx(0.03125)
    assert result["log_loss"] == pytest.approx(-np.log(0.75) / 2)
    assert result["average_precision"] == pytest.approx(1.0)
    changed_counts = frame.copy()
    changed_counts["count"] = [0, 100, 0, 999]
    assert probability.score_probability(changed_counts, pred) == result


@pytest.mark.parametrize("pred", [
    [0.1, 1.01], [-0.01, 0.5], [np.nan, 0.5], [np.inf, 0.5],
    [0.1], [[0.1], [0.5]], 0.5,
])
def test_probability_metrics_reject_invalid_probabilities_and_broadcasting(pred):
    pytest.importorskip("sklearn")
    with pytest.raises(ValueError):
        probability.score_probability(synthetic_binary_frame([0, 1]), pred)


@pytest.mark.parametrize("labels", [[], [0, 2], [0, -1], [0, np.nan], [0, np.inf]])
def test_invalid_binary_targets_are_rejected(labels):
    with pytest.raises(ValueError):
        probability.fit_ratio(synthetic_binary_frame(labels))


def test_reliability_bins_account_for_every_row_once_including_zero_one_and_edges():
    frame = synthetic_binary_frame([0, 1, 0, 1, 1, 1])
    pred = np.array([0, 0.001, 0.4, 0.5, 0.8, 1])
    result = probability.reliability_table(frame, pred)
    assert [row["n"] for row in result] == [1, 1, 2, 2]
    assert sum(row["n"] for row in result) == len(frame)
    assert sum(row["positive_cells"] for row in result) == frame.has_record.sum()
    np.testing.assert_allclose([row["mean_probability"] for row in result], [0, .001, .45, .9])
    np.testing.assert_allclose([row["observed_rate"] for row in result], [0, 1, .5, 1])
    assert result[-1]["high"] == 1
    assert all(row["n"] > 0 for row in result)


@pytest.mark.parametrize("labels", [[0, 0], [1, 1]])
def test_single_class_evaluation_does_not_invent_ranking_metrics(labels):
    pytest.importorskip("sklearn")
    result = probability.score_probability(synthetic_binary_frame(labels), [.2, .8])
    assert result["average_precision"] is None
    assert result["roc_auc"] is None
    assert np.isfinite(result["brier_score"])
    assert np.isfinite(result["log_loss"])


@pytest.mark.parametrize("family", ["lightgbm", "catboost"])
def test_classifier_and_calibrator_save_restore_predictions_without_query_label_leakage(
        family, tmp_path, monkeypatch):
    # 작은 합성 모델도 실제 라이브러리로 학습·보정·직렬화한다.
    # 학습 라이브러리는 도구 스크립트 전용 의존성이라 없으면 건너뛴다.
    pytest.importorskip("sklearn")
    pytest.importorskip("threadpoolctl")
    pytest.importorskip(family)
    small = ({"n_estimators": 8, "num_leaves": 4, "max_depth": 2,
              "min_child_samples": 2, "learning_rate": .1, "reg_lambda": 1}
             if family == "lightgbm" else
             {"iterations": 8, "depth": 2, "learning_rate": .1, "l2_leaf_reg": 1})
    monkeypatch.setitem(probability.MODEL_PARAMS, family, small)
    train = pd.concat([
        synthetic_binary_frame([1, 1, 1, 0] * 8, road="합성A로", hour=13),
        synthetic_binary_frame([0, 0, 0, 1] * 8, road="합성B로", hour=14),
    ], ignore_index=True)
    before = train.copy(deep=True)
    fitted = probability.fit_classifier(family, train)
    pd.testing.assert_frame_equal(train, before)
    calibration = synthetic_binary_frame([0, 1] * 8, start="2023-01-03")
    calibrator = probability.fit_calibrator(calibration, probability.classifier_predict(fitted, calibration))
    fitted["calibrator"] = calibrator
    query = train.iloc[[33, 0, 1, 35]].copy()
    query.index = [19, 7, 91, 5]
    query["date"] = pd.Timestamp("2026-11-03")
    query["month"] = 11  # 학습에 없는 범주도 조회할 수 있다.
    query["road_name"] = ["미학습도로", "합성A로", "합성A로", "합성B로"]
    expected = probability.model_predictions(fitted, query)
    assert expected.shape == (len(query),)
    assert np.isfinite(expected).all()
    assert ((expected >= 0) & (expected <= 1)).all()
    query["has_record"] = [7, -1, 2, 9]
    query["count"] = [999, -100, 800, 777]
    np.testing.assert_array_equal(probability.model_predictions(fitted, query), expected)
    # 범주 변환기와 보정기를 함께 저장해야 같은 확률을 재현한다.
    # joblib 은 도구 스크립트의 의존성이라 프로젝트 기본 환경에는 없을 수 있다.
    joblib = pytest.importorskip("joblib")
    destination = tmp_path / f"synthetic_{family}.joblib"
    joblib.dump(fitted, destination)
    restored = joblib.load(destination)
    np.testing.assert_allclose(probability.model_predictions(restored, query), expected, rtol=0, atol=1e-12)
    np.testing.assert_allclose(probability.model_predictions(restored, query.iloc[::-1]), expected[::-1])


@pytest.fixture
def synthetic_prediction_bundle():
    train = synthetic_binary_frame([1] * 7 + [0] * 3)
    historical = probability.fit_ratio(train)["table"].rename(columns={
        "sum": "record_days", "size": "calendar_days", "prediction": "historical_record_day_ratio",
    })
    return {
        "metadata": {
            "roads": ["합성A로"], "target": "synthetic CSV record occurrence",
            "latest_source_date": "2024-12-27", "presence_probability": None,
            "operational_routing_enabled": False,
        },
        "models": {"simple_ratio": probability.fit_ratio(train)},
        "historical": historical,
    }


def test_prediction_bundle_distinguishes_hourly_record_probability_from_presence(synthetic_prediction_bundle):
    result = probability.predict_bundle(synthetic_prediction_bundle, "합성A로", "2026-10-13", 13)
    assert result["weekday"] == 1
    assert result["month"] == 10
    assert result["window"] == "13:00-14:00"
    assert result["timezone"] == "Asia/Seoul"
    assert result["estimated_record_probabilities"] == {"simple_ratio": .7}
    assert result["estimated_record_percentages"] == {"simple_ratio": 70}
    assert result["historical_all_source_period"]["record_days"] == 7
    assert result["historical_all_source_period"]["calendar_days"] == 10
    assert result["beyond_latest_source_date"] is True
    assert result["metadata"]["presence_probability"] is None
    assert result["metadata"]["operational_routing_enabled"] is False
    by_weekday = probability.predict_bundle(
        synthetic_prediction_bundle, "합성A로", None, 13, weekday=1, month=10,
    )
    assert by_weekday["estimated_record_probabilities"] == result["estimated_record_probabilities"]


@pytest.mark.parametrize("overrides", [
    {"road": "미학습도로"}, {"hour": -1}, {"hour": 24}, {"hour": 13.5}, {"hour": True},
    {"date": "2026-2-3"}, {"date": "2026-02-30"},
    {"weekday": 1}, {"month": 10},
    {"date": None, "weekday": 7, "month": 10},
    {"date": None, "weekday": 1, "month": 0},
    {"date": None, "weekday": 1.0, "month": 10},
    {"date": None, "weekday": True, "month": 10},
    {"date": None, "weekday": 1, "month": 10.0},
    {"date": None, "weekday": 1, "month": True},
    {"date": None, "weekday": 1},
])
def test_prediction_bundle_rejects_unsupported_or_ambiguous_queries(synthetic_prediction_bundle, overrides):
    args = {"road": "합성A로", "date": "2026-10-13", "hour": 13}
    args.update(overrides)
    with pytest.raises(ValueError):
        probability.predict_bundle(synthetic_prediction_bundle, **args)

