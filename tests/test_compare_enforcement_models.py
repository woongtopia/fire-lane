"""합성 자료로 단속 기록 모델 비교의 누수 방지와 평가 경계를 검사한다.

실제 단속 결과를 맞히도록 만든 fixture가 아니며 운영 정확도 증거가 아니다.
"""

import copy

import compare_enforcement_models as benchmark
import numpy as np
import pandas as pd
import pytest


@pytest.fixture
def synthetic_training_panel():
    dates = pd.date_range("2022-01-01", periods=14)
    rows = []
    for day in dates:
        for road, block in [("합성A로", "0"), ("합성A로", "4"), ("합성B로", "4")]:
            rows.append({
                "date": day,
                "road_name": road,
                "weekday": str(day.dayofweek),
                "month": str(day.month),
                "time_block": block,
                "count": int(road == "합성A로" and block == "4") + int(day.day % 5 == 0),
            })
    return pd.DataFrame(rows)


@pytest.fixture
def unseen_validation_panel(synthetic_training_panel):
    validation = synthetic_training_panel.iloc[:6].copy()
    validation["date"] = pd.Timestamp("2023-11-01")
    validation["month"] = "11"
    validation["road_name"] = "검증에만있는로"
    validation["count"] = [0, 1, 2, 0, 1, 0]
    return validation


@pytest.mark.parametrize("interactions", [False, True])
def test_features_exclude_targets_and_preserve_query_order(synthetic_training_panel, interactions):
    original = synthetic_training_panel.iloc[[5, 1, 3]].copy()
    original["source_row"] = [999, 222, 333]
    before = original.copy(deep=True)
    result = benchmark.prepare_features(original, interactions=interactions)
    assert result.index.tolist() == original.index.tolist()
    assert result["road_name"].tolist() == original["road_name"].tolist()
    assert set(result.columns) == {
        "road_name", "weekday", "month", "time_block",
    } | ({"road_time", "road_weekday", "weekday_time"} if interactions else set())
    assert all(isinstance(value, str) for value in result.to_numpy().ravel())
    pd.testing.assert_frame_equal(original, before)
    original["count"] = 987654
    original["source_row"] = -1
    pd.testing.assert_frame_equal(result, benchmark.prepare_features(original, interactions=interactions))


def test_interaction_features_distinguish_distinct_input_pairs(synthetic_training_panel):
    frame = synthetic_training_panel.iloc[[0, 1, 2]].copy()
    features = benchmark.prepare_features(frame, interactions=True)
    assert features["road_time"].nunique() == 3
    assert features["road_weekday"].nunique() == 2
    assert features["weekday_time"].nunique() == 2


@pytest.mark.parametrize("values,n", [
    ([-0.01, 0.1], 2),
    ([0.1, np.nan], 2),
    ([0.1, np.inf], 2),
    ([0.1, -np.inf], 2),
    ([[0.1], [0.2]], 2),
    ([0.1], 2),
    (0.1, 1),
])
def test_prediction_validation_rejects_invalid_counts_or_broadcastable_shapes(values, n):
    with pytest.raises(ValueError):
        benchmark.validate_prediction(values, n)


def test_prediction_validation_retains_count_units_and_order():
    np.testing.assert_array_equal(
        benchmark.validate_prediction([0, 0.8, 3], 3),
        np.array([0.0, 0.8, 3.0]),
    )


def test_selection_uses_validation_only_excludes_failures_and_has_stable_ties():
    candidates = [
        {"id": "a_better_test", "family": "synthetic_a", "status": "ok",
         "validation": {"mean_poisson_deviance": 2.0},
         "test": {"mean_poisson_deviance": 0.01}},
        {"id": "a_better_validation", "family": "synthetic_a", "status": "ok",
         "validation": {"mean_poisson_deviance": 1.0},
         "test": {"mean_poisson_deviance": 100.0}},
        {"id": "failed", "family": "synthetic_a", "status": "failed",
         "error": "Synthetic estimator failure"},
        {"id": "b_02", "family": "synthetic_b", "status": "ok",
         "validation": {"mean_poisson_deviance": 0.5}},
        {"id": "b_01", "family": "synthetic_b", "status": "ok",
         "validation": {"mean_poisson_deviance": 0.5}},
        {"id": "entire_family_failed", "family": "synthetic_failed", "status": "failed",
         "error": "Synthetic dependency failure"},
    ]
    original = copy.deepcopy(candidates)
    expected = {"synthetic_a": "a_better_validation", "synthetic_b": "b_01"}
    assert benchmark.choose_by_validation(candidates) == expected
    assert benchmark.choose_by_validation(list(reversed(candidates))) == expected
    assert candidates == original


def test_poisson_losses_use_counts_and_one_log_without_double_exponentiation():
    y = np.array([0.0, 1.0, 3.0])
    mu = np.array([0.25, 1.0, 2.0])
    expected = np.array([0.5, 0.0, 2 * (3 * np.log(1.5) - 1)])
    np.testing.assert_allclose(benchmark.poisson_losses(y, mu), expected)
    zeros = benchmark.poisson_losses(np.array([0.0, 1.0]), np.array([0.0, 0.0]))
    assert np.isfinite(zeros).all()
    assert (zeros >= 0).all()


def test_weekly_interval_compares_paired_calendar_weeks_with_unequal_sizes():
    # 같은 주 3칸, 다른 주 1칸: 전체 평균 차이는 주 평균의 단순 평균과 다르다.
    frame = pd.DataFrame({
        "date": pd.to_datetime(["2024-01-01", "2024-01-01", "2024-01-03", "2024-01-08"]),
        "count": [0, 0, 0, 0],
    })
    predictions = np.array([0.25, 0.25, 0.25, 1.5])
    baseline = np.full(4, 0.5)
    first = benchmark.weekly_difference_interval(frame, predictions, baseline, repeats=100, seed=42)
    repeated = benchmark.weekly_difference_interval(frame, predictions, baseline, repeats=100, seed=42)
    assert first == repeated
    assert first["n_weeks"] == 2
    assert first["mean_difference"] == pytest.approx(0.125)
    assert first["ci_low"] <= first["mean_difference"] <= first["ci_high"]
    same = benchmark.weekly_difference_interval(frame, baseline, baseline, repeats=100, seed=42)
    assert same["mean_difference"] == 0.0
    assert same["ci_low"] == 0.0
    assert same["ci_high"] == 0.0


@pytest.mark.parametrize("family_keyword", ["poisson", "hist"])
def test_fit_encoders_do_not_learn_validation_categories_and_predict_unknowns(
    synthetic_training_panel, unseen_validation_panel, family_keyword,
):
    pytest.importorskip("sklearn")
    specs = [spec for spec in benchmark.candidate_specs() if family_keyword in spec["family"]]
    assert specs, f"Missing configured estimator family: {family_keyword}"
    training_copy = synthetic_training_panel.copy(deep=True)
    bundle = benchmark.fit_candidate(specs[0], synthetic_training_panel, unseen_validation_panel)
    pd.testing.assert_frame_equal(synthetic_training_panel, training_copy)
    assert pd.Timestamp(bundle["fit_end"]) == training_copy.date.max()
    encoder = bundle["encoder"]
    assert encoder is not None
    learned_categories = {str(value) for category in encoder.categories_ for value in category}
    assert "검증에만있는로" not in learned_categories
    assert "11" not in learned_categories
    query = unseen_validation_panel.iloc[[5, 0, 2, 0]].copy()
    predictions = benchmark.predict_candidate(bundle, query)
    assert predictions.shape == (4,)
    assert np.isfinite(predictions).all()
    assert (predictions >= 0).all()
    assert predictions[1] == pytest.approx(predictions[3])
    changed_targets = query.copy()
    changed_targets["count"] = 10000
    np.testing.assert_allclose(benchmark.predict_candidate(bundle, changed_targets), predictions)
