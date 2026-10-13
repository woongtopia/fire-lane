"""합성 자료로 PU 실험의 레이블 의미와 폭 계산·평가 경계를 검사한다.

실제 주정차 유무를 관측한 자료가 아니며, 이 검사 통과는 존재 예측의
정확도나 현장 통행 가능성을 입증하지 않는다.
"""

import json
import shutil
import subprocess
import sys
from types import SimpleNamespace
from unittest.mock import Mock

import numpy as np
import pandas as pd
import parking_presence as presence
import pytest


@pytest.fixture
def synthetic_records():
    return pd.DataFrame({
        "road_name": ["합성A로", "합성A로", "합성A로", "합성B로", "제외할로"],
        "date": pd.to_datetime([
            "2022-01-01", "2022-01-01", "2022-01-01", "2022-01-02", "2022-01-02",
        ]),
        "위반시간": ["14:03:05", "14:03:05", "14:03:06", "09:10:11", "12:00:00"],
        "source_row": [2, 3, 4, 5, 6],
        "source_file": ["합성자료.csv"] * 5,
    })


@pytest.fixture
def synthetic_events(synthetic_records):
    return presence.make_positive_events(synthetic_records, ["합성A로", "합성B로"])


def test_positive_events_collapse_only_same_road_and_exact_timestamp(synthetic_records):
    before = synthetic_records.copy(deep=True)
    result = presence.make_positive_events(synthetic_records, ["합성A로", "합성B로"])
    pd.testing.assert_frame_equal(synthetic_records, before)
    assert len(result) == 3
    actual = result.set_index(["road_name", "event_at"])["source_record_count"].to_dict()
    assert actual == {
        ("합성A로", pd.Timestamp("2022-01-01 14:03:05")): 2,
        ("합성A로", pd.Timestamp("2022-01-01 14:03:06")): 1,
        ("합성B로", pd.Timestamp("2022-01-02 09:10:11")): 1,
    }
    assert result.label_status.eq("positive_record").all()
    assert result.event_at.dt.normalize().equals(result.date)
    assert result.weekday.tolist() == result.event_at.dt.dayofweek.astype(str).tolist()
    assert result.month.tolist() == result.event_at.dt.month.astype(str).tolist()
    assert result.hour.tolist() == result.event_at.dt.hour.astype(str).tolist()
    assert pd.api.types.is_integer_dtype(result.source_record_count)


def test_positive_events_keep_simultaneous_different_roads(synthetic_records):
    extra = synthetic_records.iloc[[0]].copy()
    extra["road_name"] = "합성B로"
    extra["source_row"] = 7
    frame = pd.concat([synthetic_records, extra], ignore_index=True)
    result = presence.make_positive_events(frame, ["합성A로", "합성B로"])
    simultaneous = result[result.event_at.eq(pd.Timestamp("2022-01-01 14:03:05"))]
    assert set(simultaneous.road_name) == {"합성A로", "합성B로"}
    assert len(result) == 4


def test_unlabeled_sampling_is_reproducible_unique_and_within_training_scope(synthetic_events):
    dates = pd.date_range("2022-01-01", periods=2)
    roads = ["합성A로", "합성B로"]
    before = synthetic_events.copy(deep=True)
    result = presence.sample_unlabeled(synthetic_events, dates, roads, n=200, seed=17)
    repeated = presence.sample_unlabeled(synthetic_events, dates, roads, n=200, seed=17)
    pd.testing.assert_frame_equal(result, repeated)
    pd.testing.assert_frame_equal(synthetic_events, before)
    assert len(result) == 200
    assert not result.duplicated(["road_name", "event_at"]).any()
    assert result.event_at.dt.normalize().isin(dates).all()
    assert set(result.road_name).issubset(roads)
    assert result.label_status.eq("unlabeled").all()
    assert (result.event_at.dt.microsecond == 0).all()
    positive_keys = set(zip(synthetic_events.road_name, synthetic_events.event_at, strict=True))
    unlabeled_keys = set(zip(result.road_name, result.event_at, strict=True))
    assert positive_keys.isdisjoint(unlabeled_keys)
    assert result.event_at.dt.normalize().equals(result.date)


def test_features_preserve_query_order_and_exclude_record_or_presence_labels(synthetic_events):
    frame = synthetic_events.iloc[[2, 0, 1, 0]].copy()
    frame["presence"] = [0, 1, 0, 1]
    before = frame.copy(deep=True)
    result = presence.feature_frame(frame)
    assert result.columns.tolist() == ["road_name", "weekday", "month", "hour"]
    assert result.index.tolist() == frame.index.tolist()
    assert all(isinstance(value, str) for value in result.to_numpy().ravel())
    assert result.road_name.tolist() == frame.road_name.tolist()
    pd.testing.assert_frame_equal(frame, before)
    frame["presence"] = 999
    frame["source_record_count"] = 999
    frame["label_status"] = "changed_target"
    pd.testing.assert_frame_equal(result, presence.feature_frame(frame))


def test_width_scenarios_keep_presence_unknown_and_distinguish_one_or_two_sides():
    result = presence.width_scenarios(6.0, 1.8)
    assert result["base_width_m"] == 6.0
    assert result["one_side_raw_m"] == pytest.approx(4.2)
    assert result["two_sides_raw_m"] == pytest.approx(2.4)
    assert result["one_side_remaining_m"] == pytest.approx(4.2)
    assert result["two_sides_remaining_m"] == pytest.approx(2.4)
    assert result["presence_state"] == "unknown"


def test_width_scenarios_do_not_silently_clamp_impossible_negative_widths():
    result = presence.width_scenarios(2.0, 1.8)
    assert result["one_side_remaining_m"] == pytest.approx(0.2)
    assert result["two_sides_raw_m"] == pytest.approx(-1.6)
    assert result["two_sides_remaining_m"] is None
    assert result["reason"]
    assert result["presence_state"] == "unknown"


@pytest.mark.parametrize("base", [None, 0, -1.0, np.nan, np.inf, -np.inf])
def test_invalid_base_widths_remain_unknown_with_a_reason(base):
    result = presence.width_scenarios(base, 1.8)
    assert result["one_side_remaining_m"] is None
    assert result["two_sides_remaining_m"] is None
    assert result["reason"]
    assert result["presence_state"] == "unknown"


@pytest.mark.parametrize("occupancy", [0, -1.0, np.nan, np.inf, -np.inf])
def test_invalid_assumed_vehicle_occupancy_is_rejected(occupancy):
    with pytest.raises(ValueError):
        presence.width_scenarios(6.0, occupancy)


def test_observation_metrics_exclude_unknown_and_incomplete_view_absence():
    frame = pd.DataFrame({
        "presence": [1, 1, 0, 0, 0, "unknown"],
        "full_segment_visible": [True, False, True, True, False, True],
    }, index=[19, 3, 7, 2, 24, 8])
    before = frame.copy(deep=True)
    result = presence.observation_metrics(frame, np.array([0.8, 0.1, 0.9, 0.2, 0.1, 0.8]), 0.5)
    pd.testing.assert_frame_equal(frame, before)
    assert {key: result[key] for key in ["tp", "tn", "fp", "fn"]} == {
        "tp": 1, "tn": 1, "fp": 1, "fn": 1,
    }
    assert result["evaluated_rows"] == 4
    assert result["excluded_rows"] == 2
    for metric in ["fnr", "for", "precision", "recall"]:
        assert result[metric] == pytest.approx(0.5)
    assert result["probability_metrics"] is None


def test_observation_metrics_distinguish_false_negative_and_false_omission_rates():
    frame = pd.DataFrame({"presence": [1, 1, 1, 0], "full_segment_visible": [True] * 4})
    result = presence.observation_metrics(frame, np.array([0.9, 0.8, 0.1, 0.2]), 0.5)
    assert result["fnr"] == pytest.approx(1 / 3)
    assert result["for"] == pytest.approx(1 / 2)
    assert result["precision"] == 1.0
    assert result["recall"] == pytest.approx(2 / 3)


def test_observation_metrics_do_not_report_accuracy_for_an_empty_ground_truth_set():
    frame = pd.DataFrame({
        "presence": ["unknown", 0], "full_segment_visible": [True, False],
    })
    result = presence.observation_metrics(frame, np.array([0.3, 0.9]), 0.5)
    assert result["evaluated_rows"] == 0
    assert result["excluded_rows"] == 2
    for metric in ["fnr", "for", "precision", "recall", "probability_metrics"]:
        assert result[metric] is None


@pytest.mark.parametrize("threshold", [-0.01, 1.01, np.nan, np.inf, -np.inf])
def test_observation_metrics_reject_invalid_threshold(threshold):
    frame = pd.DataFrame({"presence": [1, 0], "full_segment_visible": [True, True]})
    with pytest.raises(ValueError):
        presence.observation_metrics(frame, np.array([0.8, 0.1]), threshold)


def test_evaluate_rejects_same_observation_with_different_timestamp_spellings(tmp_path, monkeypatch):
    # .0과 .000은 문자열이 달라도 같은 실제 시각이다. 정답을 두 번 세지 않는다.
    rows = [{
        "observation_id": f"synthetic-{index}",
        "segment_id": "synthetic-segment",
        "road_name": "합성A로",
        "observed_at": timestamp,
        "presence": "1",
        "full_segment_visible": "true",
        "evidence_ref": f"synthetic-test-evidence-{index}",
        "observed_clear_width_m": "",
        "notes": "합성 회귀 검사이며 실제 현장 관측이 아님",
    } for index, timestamp in enumerate([
        "2026-10-14T14:00:00.0", "2026-10-14T14:00:00.000",
    ])]
    observations = tmp_path / "synthetic_observations.csv"
    pd.DataFrame(rows).to_csv(observations, index=False, encoding="utf-8-sig")
    model_dir = tmp_path / "synthetic_model"
    model_dir.mkdir()
    (model_dir / "width_scenarios.json").write_text(json.dumps([
        {"seg_uid": "synthetic-segment", "road_name": "합성A로"},
    ], ensure_ascii=False), encoding="utf-8")
    load_model = Mock(return_value={"fit_end": "2024-12-27"})
    monkeypatch.setitem(sys.modules, "joblib", SimpleNamespace(load=load_model))
    score_model = Mock(side_effect=AssertionError("Duplicate observations must not be scored"))
    monkeypatch.setattr(presence, "score_pu", score_model)
    args = SimpleNamespace(observations=observations, model_dir=model_dir, threshold=0.5)
    with pytest.raises(ValueError, match="after timestamp normalization"):
        presence.evaluate(args)
    load_model.assert_called_once_with(model_dir / "presence_pu.joblib")
    score_model.assert_not_called()


def test_evaluate_rejects_empty_collection_template_before_loading_a_model(tmp_path, monkeypatch):
    observations = tmp_path / "empty_observation_template.csv"
    pd.DataFrame(columns=presence.OBS_COLUMNS).to_csv(observations, index=False, encoding="utf-8-sig")
    load_model = Mock(side_effect=AssertionError("An empty template is not actual evaluation data"))
    monkeypatch.setitem(sys.modules, "joblib", SimpleNamespace(load=load_model))
    args = SimpleNamespace(observations=observations, model_dir=tmp_path, threshold=0.5)
    with pytest.raises(ValueError, match="empty template is not an evaluation"):
        presence.evaluate(args)
    load_model.assert_not_called()


@pytest.fixture
def field_evaluation(tmp_path, monkeypatch):
    """아래 평가 입력은 모두 합성 자료이며 실제 조사 결과가 아니다."""
    row = {
        "observation_id": "synthetic-1", "segment_id": "synthetic-segment", "road_name": "합성A로",
        "observed_at": "2026-10-14T14:00:00", "presence": "1", "full_segment_visible": "true",
        "evidence_ref": "synthetic-photo.jpg", "observed_clear_width_m": "", "notes": "합성 검사",
    }
    model_dir = tmp_path / "synthetic_model"
    model_dir.mkdir()
    (model_dir / "width_scenarios.json").write_text(json.dumps([
        {"seg_uid": "synthetic-segment", "road_name": "합성A로"},
    ], ensure_ascii=False), encoding="utf-8")
    load_model = Mock(return_value={"fit_end": "2024-12-27"})
    score_model = Mock(side_effect=lambda _, query: {"mean": np.full(len(query), 0.7)})
    monkeypatch.setitem(sys.modules, "joblib", SimpleNamespace(load=load_model))
    monkeypatch.setattr(presence, "score_pu", score_model)
    observations = tmp_path / "synthetic_observations.csv"

    def write_rows(rows):
        pd.DataFrame(rows).to_csv(observations, index=False, encoding="utf-8-sig")
        return SimpleNamespace(observations=observations, model_dir=model_dir, threshold=0.5)

    return SimpleNamespace(row=row, write_rows=write_rows, load_model=load_model, score_model=score_model)


def test_evaluate_accepts_legacy_csv_without_location_column(field_evaluation):
    fixture = field_evaluation
    result = presence.evaluate(fixture.write_rows([fixture.row]))
    assert result["evaluated_rows"] == result["tp"] == 1
    assert result["excluded_rows"] == result["unknown_rows"] == 0
    assert result["model_threshold_changed"] is False
    assert result["presence_probability"] is None


def test_evaluate_excludes_documented_unknown_without_evidence_from_whole_csv(field_evaluation):
    fixture = field_evaluation
    rows = [
        dict(fixture.row, observation_id="synthetic-1", presence="1", location_confirmed="TRUE"),
        dict(fixture.row, observation_id="synthetic-2", observed_at="2026-10-14T15:00:00", presence="0", location_confirmed="1"),
        dict(fixture.row, observation_id="synthetic-3", observed_at="2026-10-14T16:00:00", presence=" UNKNOWN ",
             full_segment_visible=" false ", evidence_ref="", notes="가림 때문에 차량 유무 확인 불가", location_confirmed=""),
        dict(fixture.row, observation_id="synthetic-4", observed_at="2026-10-14T17:00:00", presence="0",
             full_segment_visible="false", location_confirmed="true"),
    ]
    result = presence.evaluate(fixture.write_rows(rows))
    assert result["tp"] == result["fp"] == 1
    assert result["evaluated_rows"] == result["excluded_rows"] == 2
    assert result["unknown_rows"] == result["incomplete_view_absence_rows"] == 1


def test_evaluate_only_unknown_reports_no_presence_performance(field_evaluation):
    fixture = field_evaluation
    row = dict(fixture.row, presence="unknown", full_segment_visible="false", location_confirmed="false", evidence_ref="")
    result = presence.evaluate(fixture.write_rows([row]))
    assert result["evaluated_rows"] == 0
    assert result["excluded_rows"] == result["unknown_rows"] == 1
    assert result["precision"] is result["recall"] is result["fnr"] is result["for"] is None


@pytest.mark.parametrize(("changes", "error"), [
    ({"presence": "1", "evidence_ref": " "}, "evidence references"),
    ({"presence": "0", "evidence_ref": ""}, "evidence references"),
    ({"presence": "unknown", "evidence_ref": "", "notes": " "}, "Unknown observations need notes"),
    ({"presence": ""}, "unfinished collection rows"),
    ({"presence": "maybe"}, "Presence must be"),
    ({"full_segment_visible": "ture"}, "full_segment_visible"),
    ({"full_segment_visible": ""}, "full_segment_visible"),
    ({"location_confirmed": "false"}, "require location_confirmed=true"),
    ({"presence": "0", "location_confirmed": ""}, "require location_confirmed=true"),
    ({"location_confirmed": "ture"}, "location_confirmed must be"),
    ({"presence": "unknown", "location_confirmed": "maybe"}, "location_confirmed must be"),
    ({"observation_id": " "}, "IDs must be"),
    ({"segment_id": " "}, "need a segment, road and observation timestamp"),
    ({"road_name": " "}, "need a segment, road and observation timestamp"),
    ({"observed_at": " "}, "need a segment, road and observation timestamp"),
])
def test_evaluate_rejects_incomplete_or_malformed_field_rows_before_model_load(field_evaluation, changes, error):
    fixture = field_evaluation
    with pytest.raises(ValueError, match=error):
        presence.evaluate(fixture.write_rows([dict(fixture.row, **changes)]))
    fixture.load_model.assert_not_called()
    fixture.score_model.assert_not_called()


def test_evaluate_rejects_36_planned_rows_with_no_actual_observation(field_evaluation):
    fixture = field_evaluation
    rows = [dict(fixture.row, observation_id=f"planned-{index}", presence="", observed_at="", evidence_ref="") for index in range(36)]
    with pytest.raises(ValueError, match="observation timestamp"):
        presence.evaluate(fixture.write_rows(rows))
    fixture.load_model.assert_not_called()
    fixture.score_model.assert_not_called()


@pytest.mark.parametrize(("changes", "error"), [
    ({"observed_at": "2024-12-27T14:00:00"}, "later than the model training period"),
    ({"road_name": "잘못연결된로"}, "does not match the GIS cohort"),
])
def test_evaluate_retains_training_period_and_gis_pair_guards(field_evaluation, changes, error):
    fixture = field_evaluation
    with pytest.raises(ValueError, match=error):
        presence.evaluate(fixture.write_rows([dict(fixture.row, **changes)]))
    fixture.score_model.assert_not_called()


def test_evaluate_rejects_duplicate_ids_after_trimming(field_evaluation):
    fixture = field_evaluation
    rows = [fixture.row, dict(fixture.row, observation_id=" synthetic-1 ", observed_at="2026-10-14T15:00:00")]
    with pytest.raises(ValueError, match="IDs must be"):
        presence.evaluate(fixture.write_rows(rows))
    fixture.load_model.assert_not_called()


def test_evaluate_mixed_timezone_spelling_keeps_naive_timestamps_in_korea(field_evaluation):
    fixture = field_evaluation
    timestamps = ["2026-10-14T14:00:00", "2026-10-14T15:00:00+09:00", "2026-10-14T07:00:00Z"]
    rows = [dict(fixture.row, observation_id=f"synthetic-{index}", observed_at=value)
            for index, value in enumerate(timestamps)]
    result = presence.evaluate(fixture.write_rows(rows))
    query = fixture.score_model.call_args.args[1]
    assert query.event_at.dt.tz is None
    assert query.hour.tolist() == ["14", "15", "16"]
    assert query.date.eq(pd.Timestamp("2026-10-14")).all()
    assert result["evaluated_rows"] == 3


@pytest.mark.parametrize("other_spelling", ["2026-10-14T14:00:00+09:00", "2026-10-14T05:00:00Z"])
def test_evaluate_rejects_same_korean_time_across_offsets(field_evaluation, other_spelling):
    fixture = field_evaluation
    rows = [fixture.row, dict(fixture.row, observation_id="synthetic-2", observed_at=other_spelling)]
    with pytest.raises(ValueError, match="after timestamp normalization"):
        presence.evaluate(fixture.write_rows(rows))
    fixture.score_model.assert_not_called()


def test_evaluate_training_boundary_uses_korean_calendar_date(field_evaluation):
    fixture = field_evaluation
    # UTC로는 27일이지만 한국에서는 학습 종료 다음 날이다.
    row = dict(fixture.row, observed_at="2024-12-27T15:00:00Z")
    result = presence.evaluate(fixture.write_rows([row]))
    query = fixture.score_model.call_args.args[1]
    assert query.event_at.iloc[0] == pd.Timestamp("2024-12-28T00:00:00")
    assert result["evaluated_rows"] == 1


def test_actual_html_csv_export_evaluates_against_saved_synthetic_pu_model(tmp_path):
    """실제 HTML의 CSV 함수와 저장 모델을 연결한다. 관측값은 전부 합성이다."""
    pytest.importorskip("lightgbm")
    pytest.importorskip("sklearn")
    import joblib
    from parking_observation_view import _CORE_JS

    node = shutil.which("node")
    if node is None:
        pytest.skip("Node is required to execute the actual observation HTML export code")
    dates = pd.date_range("2022-01-01", periods=3)
    roads = ["합성A로", "합성B로"]
    training = pd.DataFrame([
        {"road_name": road, "date": day, "위반시간": "14:00:00"}
        for day in dates for road in roads
    ])
    bundle = presence.fit_pu(presence.make_positive_events(training, roads), dates, roads, bags=2, ratio=2)
    model_dir = tmp_path / "synthetic_model"
    model_dir.mkdir()
    joblib.dump(bundle, model_dir / "presence_pu.joblib")
    (model_dir / "width_scenarios.json").write_text(json.dumps([
        {"seg_uid": "synthetic-segment", "road_name": "합성A로"},
    ], ensure_ascii=False), encoding="utf-8")
    prototype = {
        "observation_id": "synthetic-1", "segment_id": "synthetic-segment", "road_name": "합성A로",
        "observed_at": "2026-10-13T14:00", "presence": "1", "full_segment_visible": True,
        "evidence_ref": "synthetic-photo.jpg", "observed_clear_width_m": None, "notes": "합성 통합 검사",
        "site_id": "SYNTHETIC-1", "parking_layout": "one_side", "location_confirmed": True,
        "recorded_at": "2026-10-13T18:00:00+09:00",
    }
    payload = {
        "records": [prototype,
                    dict(prototype, observation_id="synthetic-2", observed_at="2026-10-13T15:00", presence="0", parking_layout="none"),
                    dict(prototype, observation_id="synthetic-3", observed_at="2026-10-13T16:00", presence="unknown",
                         full_segment_visible=False, evidence_ref="", notes="합성 가림 사례", parking_layout="unknown")],
        "payload": {"sites": [{"site_id": "SYNTHETIC-1", "segment_id": "synthetic-segment", "road_name": "합성A로"}]},
        "now": "2026-10-13T19:00:00+09:00",
    }
    bridge = _CORE_JS + "\nconst fixture = JSON.parse(require('fs').readFileSync(0, 'utf8'));\n" \
        "process.stdout.write(ObservationCore.toCSV(ObservationCore.validateRecords(fixture.records, fixture.payload, Date.parse(fixture.now))));"
    exported = subprocess.run([node, "-e", bridge], input=json.dumps(payload), capture_output=True, text=True, encoding="utf-8", check=True)
    observations = tmp_path / "synthetic_html_export.csv"
    observations.write_text(exported.stdout, encoding="utf-8", newline="")
    exported_rows = pd.read_csv(observations, dtype=str, keep_default_na=False)
    assert exported_rows.observed_at.str.endswith("+09:00").all()
    result = presence.evaluate(SimpleNamespace(observations=observations, model_dir=model_dir, threshold=0.5))
    assert result["evaluated_rows"] == 2
    assert result["excluded_rows"] == result["unknown_rows"] == 1
    assert result["tp"] + result["fn"] == result["tn"] + result["fp"] == 1
    assert result["presence_probability"] is None
    assert result["model_threshold_changed"] is False


def test_tiny_pu_fit_uses_training_categories_and_keeps_duplicate_query_scores_equal():
    pytest.importorskip("lightgbm")
    pytest.importorskip("sklearn")
    dates = pd.date_range("2022-01-01", periods=10)
    roads = ["합성A로", "합성B로"]
    records = pd.DataFrame([
        {"road_name": road, "date": day, "위반시간": "14:05:00" if road == roads[0] else "09:00:00"}
        for day in dates for road in roads
    ])
    positives = presence.make_positive_events(records, roads)
    before = positives.copy(deep=True)
    bundle = presence.fit_pu(positives, dates, roads, bags=2, ratio=2, seed=42)
    pd.testing.assert_frame_equal(positives, before)
    assert bundle["roads"] == roads
    assert bundle["bags"] == 2
    assert bundle["ratio"] == 2
    assert len(bundle["models"]) == 2
    assert pd.Timestamp(bundle["fit_end"]).normalize() == dates.max()
    assert bundle["feature_columns"] == ["road_name", "weekday", "month", "hour"]
    # 미래 월의 질의는 학습 인코더 범주에 미리 들어가서는 안 된다.
    query = positives.iloc[[1, 0, 0]].copy()
    query["event_at"] = pd.Timestamp("2024-11-01 14:00:00")
    query["date"] = query.event_at.dt.normalize()
    query["month"] = "11"
    query["weekday"] = "4"
    query["hour"] = "14"
    prediction = presence.score_pu(bundle, query)
    for key in ["mean", "bag_std"]:
        assert prediction[key].shape == (3,)
        assert np.isfinite(prediction[key]).all()
        assert (prediction[key] >= 0).all()
    assert (prediction["mean"] <= 1).all()
    assert prediction["mean"][1] == pytest.approx(prediction["mean"][2])
    learned_months = set(map(str, bundle["encoder"].categories_[2]))
    assert "11" not in learned_months
    query["source_record_count"] = 9999
    query["label_status"] = "changed_label"
    repeated = presence.score_pu(bundle, query)
    np.testing.assert_allclose(repeated["mean"], prediction["mean"])
    np.testing.assert_allclose(repeated["bag_std"], prediction["bag_std"])
