#!/usr/bin/env python3
"""
test_decision_judge.py — ⑥ 차량별 통행 판정의 규칙을 고정한다.

★ 왜 필요한가.
  판정은 이 프로젝트의 결론 그 자체다. `seg/geom.py::verdict` 가 테스트 0개로
  오래 있었고, "표본 1개로 clear 를 주지 않는다" 같은 규칙이 주석으로만
  존재했다(`tests/test_seg_geom.py` 의 서술). 같은 자리를 다시 만들지 않는다.

여기서 고정하는 것은 값이 아니라 **비대칭**이다.

    막는 쪽    근거가 모자라도 낸다
    통과 쪽    근거가 모자라면 보류한다

미탐(막혔는데 통과 가능)은 소방차가 골목에 갇히는 오류이고, 오탐(뚫렸는데
막힘)은 돌아가는 오류다. 비용이 다르므로 규칙도 대칭이 아니다.

IN    src/api/decision/ · sources.yaml · src/firelane/seg/params.py
OUT   없음 (검사)
PARAM 없음
"""
from __future__ import annotations

import json
from dataclasses import asdict, replace
from datetime import datetime
from types import SimpleNamespace

import pytest

import api.decision.policy as policy_module
from api.decision.judge import EVIDENCE_KEYS, Measurement, judge
from api.decision.policy import (
    POLICIES,
    Coeff,
    Policy,
    SpecMissing,
    Vehicle,
    load_vehicle,
    load_vehicle_spec,
)

OBS = "DM-192402-284287-JFYG"
WHEN = "2026-09-10T14:03:00+09:00"


def _m(width: float, **kw) -> Measurement:
    kw.setdefault("passable_width_hard_m", width)
    kw.setdefault("observed_at", WHEN)
    return Measurement(seg_uid=OBS, passable_width_m=width, **kw)


def _vehicle(*, verified: bool = False, mirror: float | None = None) -> Vehicle:
    return Vehicle(
        kind="시험차",
        body=Coeff(2.5, "시험", verified),
        mirror=(Coeff(mirror, "시험", verified) if mirror is not None
                else Coeff(None, "미상")),
        clearance=Coeff(0.5, "시험", verified),
    )


def _ready_policy() -> Policy:
    """계수가 다 있는 가상의 정책. **저장소 정본에는 아직 없는 상태다.**

    ★ 이 값을 `POLICIES` 로 옮기지 마라. 실측 전에 계수를 확정하는 것이
      되고, 그것이 `policy.py` 가 금지하는 바로 그 일이다(PLAN #90).
    """
    return Policy(ver="test-ready", k=Coeff(2.0, "시험", True),
                  bias=Coeff(0.05, "시험", True), hold_band=0.30,
                  uses_sigma=True, note="시험 전용",
                  hold_band_source="시험 경계 비교용. 실측 계수 아님",
                  hold_band_verified=True)


# ── 막는 쪽 ────────────────────────────────────────────────────


def test_통과선_미달이면_blocked():
    d = judge(_m(1.8), _vehicle(), POLICIES["static-v0"])
    assert d.verdict == "blocked"
    assert d.pass_line_m == 3.0
    assert "1.80" in d.reason and "3.00" in d.reason


def test_계수가_미검증이어도_blocked_는_낸다():
    """★ 막는 쪽은 보류하지 않는다. 보류하면 미탐 방향으로 틀린다."""
    policy = POLICIES["static-v0"]
    assert not policy.coeffs_ready
    assert judge(_m(1.8), _vehicle(verified=False), policy).verdict == "blocked"


# ── 통과 쪽 ────────────────────────────────────────────────────


def test_계수가_준비되지_않으면_clear_대신_needs_cv():
    d = judge(_m(9.0), _vehicle(), POLICIES["static-v0"])
    assert d.verdict == "needs_cv"
    assert "확정하지 않는다" in d.reason


def test_모든_근거가_갖춰지면_clear():
    d = judge(_m(9.0, sigma_m=0.1), _vehicle(verified=True, mirror=0.2), _ready_policy())
    assert d.verdict == "clear"
    # 통과선 = 2.5 + 0.2 + 0.5 + (0.05 + 2.0×0.1) = 3.45
    assert d.pass_line_m == pytest.approx(3.45)
    assert d.sigma_term_m == pytest.approx(0.25)


def test_여유가_보류대_안이면_needs_cv():
    """통과선을 넘겨도 아슬아슬하면 확정하지 않는다."""
    d = judge(_m(3.5, sigma_m=0.1), _vehicle(verified=True, mirror=0.2), _ready_policy())
    assert d.verdict == "needs_cv"
    assert "보류대" in d.reason


# ── 모르는 쪽 ──────────────────────────────────────────────────


def test_품질_불합격이면_폭을_보지_않는다():
    """★ 교정 실패·정합 이탈에서는 유효한 폭이 만들어지지 않는다(PRD AC-05)."""
    d = judge(_m(9.0, quality_ok=False, invalid_reason="정합 이탈"),
              _vehicle(), POLICIES["static-v0"])
    assert d.verdict == "unknown"
    assert d.reason == "정합 이탈"
    assert d.pass_line_m is None


def test_차량_소요폭을_모르면_unknown():
    blind = Vehicle("시험차", Coeff(None, "미상"), Coeff(None, "미상"), Coeff(0.5, "시험"))
    assert judge(_m(9.0), blind, POLICIES["static-v0"]).verdict == "unknown"


# ── 계수와 근거 ────────────────────────────────────────────────


def test_계수가_없으면_0_으로_채우지_않는다():
    """★ 없는 것을 0 으로 채우면 '오차가 0' 이라는 주장이 된다."""
    for policy in POLICIES.values():
        assert not policy.k.known
        assert not policy.bias.known
    d = judge(_m(9.0, sigma_m=0.1), _vehicle(), POLICIES["dynamic-v1"])
    assert d.sigma_term_m is None
    assert d.pass_line_m == 3.0


def test_근거_8종이_빠짐없이_나온다():
    d = judge(_m(1.8, passable_width_hard_m=3.2), _vehicle(), POLICIES["static-v0"])
    assert tuple(d.evidence) == EVIDENCE_KEYS


def test_값이_없는_근거에는_사유가_있다():
    """★ 빈칸과 0 은 다르다. 모르면 왜 모르는지가 남아야 한다."""
    d = judge(_m(1.8), _vehicle(), POLICIES["static-v0"])
    for key, item in d.evidence.items():
        if item["value"] is None:
            assert item["unknown_reason"], f"{key} 에 값도 사유도 없다"


def test_두_폭의_차이가_근거에_남는다():
    """HARD 와 유효폭이 갈리는 근거가 소방청 기준 문구다(MASTER §19-1).

    ★ 차이를 남기는 것과 "치우면 뚫린다" 고 단정하는 것은 다르다.
      단정하지 않는 것은 `test_장애물_근거는_이동_가능성을_단정하지_않는다` 가 든다.
    """
    d = judge(_m(1.8, passable_width_hard_m=3.2), _vehicle(), POLICIES["static-v0"])
    assert d.evidence["3_장애물"]["value"]["차량점유_추정폭_m"] == pytest.approx(1.4)


# ── 정본 대조 ──────────────────────────────────────────────────


def test_대장의_소요폭이_GIS_임계값과_같다():
    """★ 판정 숫자의 정본은 하나다(MASTER §18-5 R3).

    `src/api/decision/` 은 `sources.yaml` 을 읽고 `src/firelane/seg/params.py`
    는 상수를 든다. 둘이 갈라지면 화면과 경로가 다른 임계값으로 말한다.
    한쪽을 고칠 때 다른 쪽이 안 따라오면 여기서 걸린다.
    """
    from firelane.seg.params import TRUCK

    assert load_vehicle().required_width_m == pytest.approx(TRUCK)


def test_대장의_미검증_표시가_판정까지_흐른다():
    """`verified: false` 인 값으로 통과를 확정하지 않는다(DECISIONS §81 · §86-5)."""
    vehicle = load_vehicle()
    assert not vehicle.verified
    assert not vehicle.components_separated
    d = judge(_m(9.0), vehicle, POLICIES["static-v0"])
    assert d.verdict == "needs_cv"
    assert d.evidence["7_확실도"]["value"]["vehicle_verified"] is False


# ── 2026-09-10 검토 반영 ────────────────────────────────────────
#
# 아래 넷은 기존 테스트가 놓쳤던 자리다. 전부 **모르는 것이 통과 쪽으로
# 유리하게 작용하던** 같은 종류의 결함이다.


def test_시그마가_없으면_통과를_확정하지_않는다():
    """★ 같은 폭인데 σ 를 안 주면 통과, 주면 차단이 되면 안 된다.

    종전에는 계수가 다 있어도 σ 가 없으면 오차항이 통째로 빠져 통과선이
    소요폭까지 내려갔다. 3.6m 가 σ 없으면 clear · σ=0.2 면 blocked 였다.
    **측정을 안 한 쪽이 유리해지는 것이 결함이다.**
    """
    vehicle = _vehicle(verified=True, mirror=0.2)
    policy = _ready_policy()
    without = judge(_m(3.6), vehicle, policy)
    with_sigma = judge(_m(3.6, sigma_m=0.2), vehicle, policy)
    assert with_sigma.verdict == "blocked"
    assert without.verdict != "clear"
    assert "σ" in without.reason


def test_미검증_계수로는_통과를_확정하지_않는다():
    """값이 있는 것과 검증된 것은 다르다."""
    unverified = Policy(ver="test-unverified", k=Coeff(2.0, "임시", False),
                        bias=Coeff(0.05, "임시", False), hold_band=0.30,
                        uses_sigma=True, note="시험", hold_band_source="시험",
                        hold_band_verified=True)
    assert not unverified.coeffs_ready
    d = judge(_m(9.0, sigma_m=0.1), _vehicle(verified=True, mirror=0.2), unverified)
    assert d.verdict == "needs_cv"


def test_미검증_미러폭으로는_통과를_확정하지_않는다():
    """`components_separated` 는 '갈려 있는가' 만 본다. '믿을 수 있는가' 는 별개다."""
    vehicle = Vehicle("시험차", Coeff(2.5, "시험", True), Coeff(0.2, "임시", False),
                      Coeff(0.5, "시험", True))
    assert vehicle.components_separated
    assert not vehicle.verified
    d = judge(_m(9.0, sigma_m=0.1), vehicle, _ready_policy())
    assert d.verdict == "needs_cv"
    assert "미검증" in d.reason


def test_장애물_근거는_이동_가능성을_단정하지_않는다():
    """★ 두 폭의 차이는 '차량으로 분류된 것이 차지한 폭' 이지 '치우면 뚫린다' 가
    아니다. 소유자·견인 가능 여부를 아는 자료가 없다."""
    d = judge(_m(1.8, passable_width_hard_m=3.2), _vehicle(), POLICIES["static-v0"])
    value = d.evidence["3_장애물"]["value"]
    assert value["차량점유_추정폭_m"] == pytest.approx(1.4)
    assert "미상" in value["이동가능_여부"]
    assert "치우면" not in value["설명"]


# ── 2026-09-10 검토 2차 반영 ────────────────────────────────────


def _ok_pair():
    return _vehicle(verified=True, mirror=0.2), _ready_policy()


@pytest.mark.parametrize("width,sigma,hint", [
    (2.0, -1.0, "하한"),          # 음수 σ 가 통과선을 끌어내렸다
    (float("nan"), 0.1, "유한"),   # 폭이 NaN 이면 모든 부등호가 거짓이 된다
    (2.0, float("nan"), "유한"),
    (2.0, float("inf"), "유한"),
    (-5.0, 0.1, "하한"),
    (61.0, 0.1, "상한"),          # contracts/vision.py 의 WIDTH_MAX_M
])
def test_유한하지_않거나_범위_밖인_입력은_통과시키지_않는다(width, sigma, hint):
    """★ **NaN 은 부등호로 못 막는다.**

    `NaN < line` 도 `NaN - line < band` 도 거짓이라 "막을 이유가 없다" 로
    읽힌다. σ=-1 은 통과선을 소요폭 아래로 끌어내린다. 둘 다 값이 판정에
    들어가기 전에 걸러야 한다.
    """
    vehicle, policy = _ok_pair()
    d = judge(_m(width, sigma_m=sigma), vehicle, policy)
    assert d.verdict == "unknown"
    assert hint in d.reason
    assert d.pass_line_m is None


def test_정상_입력은_그대로_판정된다():
    """검사가 멀쩡한 값까지 막으면 그것도 결함이다."""
    vehicle, policy = _ok_pair()
    assert judge(_m(4.0, sigma_m=0.1), vehicle, policy).verdict == "clear"
    assert judge(_m(2.0, sigma_m=0.1), vehicle, policy).verdict == "blocked"


def test_HARD_폭이_더_좁으면_판정하지_않는다():
    """두 값이 뒤바뀌면 넓은 쪽이 판정에 쓰여 미탐 방향으로 틀린다."""
    vehicle, policy = _ok_pair()
    d = judge(_m(3.0, passable_width_hard_m=2.0, sigma_m=0.1), vehicle, policy)
    assert d.verdict == "unknown"
    assert "뒤바뀌" in d.reason


def test_NaN_계수는_아는_값이_아니다():
    """계수가 NaN 이면 통과선이 통째로 NaN 이 되어 판정이 통과 쪽으로 샌다."""
    broken = Policy("test-nan", Coeff(float("nan"), "시험", True),
                    Coeff(0.05, "시험", True), 0.30, True, "시험",
                    hold_band_source="시험", hold_band_verified=True)
    assert not broken.k.known
    assert not broken.coeffs_ready
    d = judge(_m(9.0, sigma_m=0.1), _vehicle(verified=True, mirror=0.2), broken)
    # 결측과 잘못된 계수를 구분한다. NaN 정책은 계산에 쓰지 않고 unknown이다.
    assert d.verdict == "unknown"


def test_근거는_JSON_문법을_깨지_않는다():
    """★ `NaN` 은 JSON 이 아니다. 실려 나가면 화면이 통째로 빈다."""
    import json

    vehicle, policy = _ok_pair()
    d = judge(_m(float("nan"), sigma_m=float("nan")), vehicle, policy)
    json.dumps(d.evidence, ensure_ascii=False, allow_nan=False)  # 터지면 실패다
    assert d.evidence["1_유효통행폭"]["value"] is None
    assert d.evidence["1_유효통행폭"]["unknown_reason"]


def test_두_폭이_같아도_차량이_없다고_말하지_않는다():
    """★ 폭은 '이어지는 빈 구간 중 제일 긴 것' 이다(MASTER §19-5).

    차량이 이미 비어 있던 다른 자리에 서 있으면 최솟값이 안 움직인다.
    차이 0 이 말해 주는 것은 "차량이 최소 폭을 좁히지 않았다" 까지다.
    """
    d = judge(_m(3.0), _vehicle(), POLICIES["static-v0"])
    text = d.evidence["3_장애물"]["value"]["설명"]
    assert d.evidence["3_장애물"]["value"]["차량점유_추정폭_m"] == 0
    assert "차량이 없다는 뜻은 아니다" in text


@pytest.mark.parametrize("uid", ["DM00123", "1042", "DM-192402-284287-JFYG\n"])
def test_공유측정의_불량_구간키는_직접_판정에서도_거부한다(uid):
    vehicle, policy = _ok_pair()
    d = judge(replace(_m(9.0, sigma_m=0.1), seg_uid=uid), vehicle, policy)
    assert d.verdict == "unknown"
    assert d.reason_code == "invalid_measurement"
    assert "seg_uid" in d.reason


@pytest.mark.parametrize("when", ["", None, "2026-09-10T14:03:00", "bad-time"])
def test_관측시각이_없거나_시간대가_없으면_직접_판정도_미확인이다(when):
    vehicle, policy = _ok_pair()
    d = judge(_m(9.0, sigma_m=0.1, observed_at=when), vehicle, policy)
    assert d.verdict == "unknown"
    assert "시각" in d.reason


def test_HARD폭과_병목위치_생략을_측정값으로_채우지_않는다():
    m = Measurement(OBS, 1.8, observed_at=WHEN, source_kind="manual_demo")
    d = judge(m, _vehicle(), POLICIES["static-v0"])
    assert d.verdict == "blocked"  # 현재 soft 폭의 비교에는 HARD 폭이 필요 없다.
    assert d.evidence["1_유효통행폭"]["value"]["passable_width_hard_m"] is None
    for key in ("3_장애물", "4_병목위치"):
        assert d.evidence[key]["value"] is None
        assert d.evidence[key]["unknown_reason"]
    assert "실험 정책" in d.reason


@pytest.mark.parametrize("value", [-2.0, float("inf"), float("nan"), True, "2", 10**400])
def test_잘못된_k는_통과선을_낮추거나_판정을_만들지_못한다(value):
    policy = replace(_ready_policy(), k=Coeff(value, "시험", True))
    d = judge(_m(2.0, sigma_m=1.0), _vehicle(verified=True, mirror=0.2), policy)
    assert not policy.coeffs_ready
    assert d.verdict == "unknown"
    assert d.pass_line_m is None


def test_편향의_부호는_유지한다():
    policy = replace(_ready_policy(), bias=Coeff(-0.05, "시험", True))
    d = judge(_m(4.0, sigma_m=0.1), _vehicle(verified=True, mirror=0.2), policy)
    assert d.verdict == "clear"
    assert d.pass_line_m == pytest.approx(3.35)


@pytest.mark.parametrize("component,value", [
    ("body", -2.5), ("body", 0.0), ("body", True),
    ("mirror", -0.2), ("clearance", -0.5), ("clearance", float("nan")),
])
def test_차량_구성요소의_잘못된_값으로는_판정하지_않는다(component, value):
    vehicle = replace(_vehicle(verified=True, mirror=0.2),
                      **{component: Coeff(value, "시험", True)})
    d = judge(_m(4.0, sigma_m=0.1), vehicle, _ready_policy())
    assert d.verdict == "unknown"
    assert d.required_width_m is None


def test_오차항_계산의_오버플로도_미확인이다():
    policy = replace(_ready_policy(), k=Coeff(1e308, "시험", True))
    d = judge(_m(4.0, sigma_m=1e308), _vehicle(verified=True, mirror=0.2), policy)
    assert d.verdict == "unknown"
    json.dumps(asdict(d), allow_nan=False)


@pytest.mark.parametrize("value", ["false", "true", 1, 0, None])
def test_sigma_사용_여부는_bool만_허용한다(value):
    policy = replace(_ready_policy(), uses_sigma=value)
    d = judge(_m(9.0, sigma_m=0.1), _vehicle(verified=True, mirror=0.2), policy)
    assert not policy.coeffs_ready
    assert d.verdict == "unknown"
    assert d.reason_code == "invalid_policy"
    assert "bool" in d.reason


@pytest.mark.parametrize("value", [10**400, 10**308])
def test_차량_값이나_정수_합계가_표현범위를_넘어도_중단하지_않는다(value):
    huge = Coeff(value, "숫자 표현 범위 회귀시험", True)
    vehicle = Vehicle("시험차", huge, huge, huge)
    d = judge(_m(9.0, sigma_m=0.1), vehicle, _ready_policy())
    assert d.verdict == "unknown"
    assert d.reason_code == "invalid_vehicle"
    assert d.required_width_m is None
    json.dumps(asdict(d), allow_nan=False)


def test_기본_보류대는_미확정이며_실측값을_발명하지_않는다():
    assert all(p.hold_band is None and not p.hold_band_verified for p in POLICIES.values())
    policy = replace(_ready_policy(), hold_band_verified=False)
    assert not policy.coeffs_ready
    d = judge(_m(9.0, sigma_m=0.1), _vehicle(verified=True, mirror=0.2), policy)
    assert d.verdict == "needs_cv"


@pytest.fixture
def vehicle_ledger(monkeypatch):
    """대장 결측 게이트를 보는 합성 자료. 실제 제원이나 현장 검증 자료가 아니다."""
    spec = {"kind": "시험차", "width_m": 2.5, "clearance_m": 0.5,
            "source": "시험 제원표", "verified": False}
    source = SimpleNamespace(read_text=lambda **kw: json.dumps({"vehicle_spec": spec}))
    monkeypatch.setattr(policy_module, "SOURCES", source)
    return spec


@pytest.mark.parametrize("field", ["kind", "width_m", "clearance_m", "source"])
def test_대장_필수값이_없으면_새_API_로더도_거부한다(vehicle_ledger, field):
    vehicle_ledger.pop(field)
    with pytest.raises(SpecMissing):
        load_vehicle("시험차")


@pytest.mark.parametrize("value", [None, "", " \n "])
def test_대장_출처를_기본_문구로_메우지_않는다(vehicle_ledger, value):
    vehicle_ledger["source"] = value
    with pytest.raises(SpecMissing, match="source"):
        load_vehicle("시험차")


@pytest.mark.parametrize("field,value", [
    ("width_m", 0.0), ("width_m", -2.5), ("width_m", True),
    ("clearance_m", -0.5), ("clearance_m", float("inf")),
])
def test_대장_숫자의_물리범위도_검사한다(vehicle_ledger, field, value):
    vehicle_ledger[field] = value
    with pytest.raises(SpecMissing):
        load_vehicle("시험차")


def test_같은_대장_사본을_다시_읽지_않고_차량으로_전달한다(vehicle_ledger, monkeypatch):
    spec = load_vehicle_spec()
    monkeypatch.setattr(policy_module, "SOURCES", None)
    assert load_vehicle("시험차", spec=spec).required_width_m == 3.0


def test_같은_측정에서_정책만_교체하면_재측정_없이_결과가_바뀐다():
    m = _m(3.9, sigma_m=0.1)
    vehicle = _vehicle(verified=True, mirror=0.2)
    before = _ready_policy()
    after = replace(before, ver="test-ready-v2", k=Coeff(4.0, "시험", True))
    original_record = m.to_record()
    first, second = judge(m, vehicle, before), judge(m, vehicle, after)
    assert (first.verdict, second.verdict) == ("clear", "needs_cv")
    assert first.policy_ver != second.policy_ver
    assert first.pass_line_m == pytest.approx(3.45)
    assert second.pass_line_m == pytest.approx(3.65)
    assert m.to_record() == original_record


@pytest.mark.parametrize("current,expected", [
    ("2026-09-10T14:09:59+09:00", "clear"),
    ("2026-09-10T14:10:00+09:00", "unknown"),
    ("2026-09-10T14:10:01+09:00", "unknown"),
])
def test_기한_직전과_경계의_판정이_다르다(current, expected):
    vehicle, policy = _ok_pair()
    d = judge(_m(9.0, sigma_m=0.1), vehicle, policy,
              expires_at="2026-09-10T14:10:00+09:00", now=datetime.fromisoformat(current))
    assert d.verdict == expected
    if expected == "unknown":
        assert d.reason_code == "expired"
        assert d.evidence["7_확실도"]["value"]["종류"] == "미확인"


@pytest.mark.parametrize("expiry", ["bad-time", "2026-09-10T14:10:00", WHEN])
def test_잘못된_기한도_정상_판정으로_통과시키지_않는다(expiry):
    vehicle, policy = _ok_pair()
    d = judge(_m(9.0, sigma_m=0.1), vehicle, policy, expires_at=expiry)
    assert d.verdict == "unknown"
    assert d.reason_code == "invalid_expiry"


def test_자유_품질사유는_판정과_재생_기록에_복제하지_않는다():
    supplied = "홍길동 010-1234-5678 https://example.test/?signature=SECRET"
    m = _m(9.0, invalid_reason=supplied)
    d = judge(m, _vehicle(), POLICIES["static-v0"])
    combined = json.dumps([asdict(m), m.to_record(), asdict(d)], ensure_ascii=False)
    assert m.invalid_reason == "quality_unavailable"
    assert d.verdict == "unknown"
    for secret in ("홍길동", "010-1234-5678", "signature=SECRET"):
        assert secret not in combined


def test_숫자_오류_측정도_JSON에_기록하고_미확인으로_재생한다():
    m = _m(float("nan"), sigma_m=float("inf"))
    record = json.loads(json.dumps(m.to_record(), allow_nan=False))
    assert record["passable_width_m"] is None
    assert "passable_width_m" in record["invalid_numeric_fields"]
    restored = Measurement.from_record(record)
    vehicle, policy = _ok_pair()
    for value in (m, restored):
        d = judge(value, vehicle, policy)
        assert d.verdict == "unknown"
        assert d.reason_code == "invalid_measurement"


@pytest.mark.parametrize("field", ["passable_width_m", "passable_width_hard_m", "at_offset_m",
                                  "sigma_m", "confidence", "h_rms_px"])
def test_JSON_거대정수_측정도_오류로_기록하고_미확인으로_재생한다(field):
    # JSON에서는 정상 정수지만 float 계산 범위를 벗어나는 독립 회귀 입력이다.
    huge = json.loads("1" + "0" * 400)
    m = replace(_m(9.0, sigma_m=0.1), **{field: huge})
    vehicle, policy = _ok_pair()
    first = judge(m, vehicle, policy)
    record = json.loads(json.dumps(m.to_record(), allow_nan=False))
    assert record[field] is None
    assert field in record["invalid_numeric_fields"]
    replayed = judge(Measurement.from_record(record), vehicle, policy)
    assert first.verdict == replayed.verdict == "unknown"
    assert first.reason_code == replayed.reason_code == "invalid_measurement"
    # 정규화하지 않은 외부 기록은 OverflowError 대신 계약 오류로 거부한다.
    with pytest.raises(ValueError, match="유한한 숫자"):
        Measurement.from_record({**record, field: huge, "invalid_numeric_fields": []})


def test_측정기록에_판정_필드를_섞거나_오류표식을_위조하지_못한다():
    record = _m(9.0).to_record()
    with pytest.raises(ValueError, match="필드"):
        Measurement.from_record({**record, "verdict": "clear"})
    with pytest.raises(ValueError, match="표식"):
        Measurement.from_record({**record, "invalid_numeric_fields": ["observed_at"]})


@pytest.mark.parametrize("source,kind", [("manual_demo", "미확인"), ("cv", "관측"),
                                       ("unknown", "미확인")])
def test_근거가_측정출처와_계산방법을_구분한다(source, kind):
    d = judge(_m(1.8, source_kind=source), _vehicle(), POLICIES["static-v0"])
    assert d.evidence["6_자료출처"]["value"]["source_kind"] == source
    assert d.evidence["7_확실도"]["value"]["종류"] == kind
    assert "소요폭" in d.evidence["7_확실도"]["value"]["판정근거"]
