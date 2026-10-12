"""단면 검토 사유를 병합·명목폭 확정으로 잃지 않도록 검사한다."""
import pytest
from shapely.geometry import LineString, MultiPoint

from firelane.seg.cctv import CctvAssessor
from firelane.segments import classify_width_result, requires_width_review


def result(wmin=None, wmax=None, nreg=0, failure=None, drops=()):
    rows = [{"s": float(i), "w": None, "src": None, "drop": drop}
            for i, drop in enumerate(drops)]
    return (wmin, wmax, False, None, None, failure, ({}, len(rows), rows, nreg))


@pytest.mark.parametrize("failure", ["cross_section_intersection", "excluded_surface_alignment"])
@pytest.mark.parametrize("length", [2.0, 20.0])
def test_review_cannot_become_blocked_from_nominal_width_or_fragment(failure, length):
    geometry = LineString([(0, 0), (length, 0)])
    assessed = classify_width_result(
        geometry, result(failure=failure), "골목", 2.0,
        CctvAssessor(MultiPoint([(0, 0)]), exclusions=()),
    )
    assert assessed["verdict"] == "unknown"
    assert assessed["unknown_reason"] == "width"
    assert assessed["cv_feasible"] is True


def test_review_sample_survives_another_majority_failure():
    # all_xsec/범위 결손 등의 다수 사유가 교차부 관통의 증거를 숨기지 않는다.
    measured = result(failure="other_failure", drops=["cross_section_intersection", "xsec"])
    assert requires_width_review(measured)
    assert not requires_width_review(result(wmin=4.0, nreg=2, drops=["cross_section_intersection"]))
    assert not requires_width_review(result(failure="all_xsec", drops=["xsec"]))


@pytest.mark.parametrize("wmin,wmax,nreg,nominal,camera,expected,reason", [
    (8.0, 9.0, 3, 4.0, 1000, "clear", None),
    (8.0, 9.0, 1, 4.0, 1000, "unknown", "no_cctv_single"),
    (1.87, 2.25, 14, 6.0, 1000, "blocked", None),
    (2.0, 4.0, 5, 2.0, 1000, "unknown", "no_cctv_narrow"),
    (2.0, 4.0, 5, 6.0, 1000, "unknown", "no_cctv_thin"),
    (4.0, 6.0, 5, 4.0, 1000, "unknown", "no_cctv_band"),
    (4.0, 6.0, 5, 4.0, 0, "needs_cv", None),
    (None, None, 0, 2.0, 0, "blocked", None),
])
def test_existing_static_classification_is_preserved(
        wmin, wmax, nreg, nominal, camera, expected, reason):
    assessment = classify_width_result(
        LineString([(0, 0), (20, 0)]), result(wmin, wmax, nreg), "골목", nominal,
        CctvAssessor(MultiPoint([(0, camera)]), exclusions=()),
    )
    assert assessment["verdict"] == expected
    assert assessment["unknown_reason"] == reason
