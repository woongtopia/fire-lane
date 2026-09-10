"""⑥ 측정 하나에 차량·정책을 적용하고 같은 판정 근거를 경로와 화면에 전달한다.

판정 통과선 = 차량 소요폭 + (편향 + k × σ). PRD FL-06 · MASTER §19-1b.
미검증 계수로 clear를 확정하지 않는다. 소요폭만으로 낸 blocked는 실험 정책의
차단이며 현장 통행 불가 확인이 아니다. 미측정 계수를 임의로 확정하지 않는다.

IN    contracts.decision.Measurement · sources.yaml (차량) · Policy
OUT   contracts.decision.Decision
PARAM 없음
"""
from __future__ import annotations

import math
from datetime import datetime

from api.decision.policy import Policy, Vehicle
from api.obs import clock
from contracts.decision import EVIDENCE_KEYS as EVIDENCE_KEYS
from contracts.decision import (
    SOURCE_KINDS,
    Decision,
    Measurement,
    finite_number,
)
from contracts.decision import Verdict as Verdict
from contracts.vision import SEG_UID_RE, parse_aware_timestamp


def _ev(value=None, unknown_reason: str = "") -> dict:
    """근거는 일부 값이 있는 경우에도 결측 사유를 함께 전달한다."""
    if value is None and not unknown_reason:
        unknown_reason = "이 근거를 확인할 자료가 없다"
    return {"value": value, "unknown_reason": unknown_reason or None}


def _time_value(value) -> str | None:
    try:
        parse_aware_timestamp(value, field_name="시각")
    except ValueError:
        return None
    return value


def _evidence(m: Measurement, v: Vehicle, p: Policy, line: float | None,
              expires_at: str | None, basis: str, *, measurement_valid: bool) -> dict:
    """PRD FL-03의 8종. 측정 출처·추정·미확인과 판정식 설명을 구분한다."""
    wide = finite_number(m.passable_width_m) if measurement_valid else None
    hard = finite_number(m.passable_width_hard_m) if measurement_valid else None
    offset = finite_number(m.at_offset_m) if measurement_valid else None
    gap = None if wide is None or hard is None or hard < wide else round(hard - wide, 2)
    observed, expiry = _time_value(m.observed_at), _time_value(expires_at)
    source = m.source_kind if m.source_kind in SOURCE_KINDS else "unknown"
    source_label = {
        "manual_demo": "수동 연결 시연 입력. 실제 관측·실측이 아니다",
        "cv": "CV 측정으로 전달된 값",
        "unknown": "측정의 자료 출처가 제공되지 않았다",
    }[source]
    uncertainty = {
        "sigma_m": finite_number(m.sigma_m) if measurement_valid else None,
        "confidence": finite_number(m.confidence) if measurement_valid else None,
        "h_rms_px": finite_number(m.h_rms_px) if measurement_valid else None,
    }
    missing = [name for name, value in uncertainty.items() if value is None]
    return {
        "1_유효통행폭": _ev(
            {"passable_width_m": wide, "passable_width_hard_m": hard} if wide is not None else None,
            ("HARD 폭이 없다. 장애물 비교는 미확인" if hard is None else "")
            if wide is not None else "쓸 수 있는 폭 값이 없다"),
        "2_판정통과선": _ev({
            "pass_line_m": None if line is None else round(line, 2),
            "required_width_m": finite_number(v.required_width_m),
            "bias_m": finite_number(p.bias.value),
            "k": finite_number(p.k.value),
            "sigma_m": uncertainty["sigma_m"],
            "hold_band_m": finite_number(p.hold_band),
        }, "오차 계수·보류 범위가 미검증이거나 결측이다" if not p.coeffs_ready else
           "판정에 쓸 측정값 또는 통과선이 없다" if line is None else ""),
        "3_장애물": _ev(
            {"차량점유_추정폭_m": gap,
             "설명": ("HARD 폭과 유효통행폭의 차이다. 차량으로 분류된 것이 그만큼 "
                    "최소 폭을 좁혔다는 뜻이며, 이동 가능 여부는 판정하지 않는다"
                    if gap else "두 폭이 같다. 차량이 최소 폭을 좁히지 않았다는 "
                                "뜻이며, 차량이 없다는 뜻은 아니다"),
             "이동가능_여부": "미상. 소유자·견인 가능 여부를 아는 자료가 없다"}
            if gap is not None else None,
            "" if gap is not None else "비교할 HARD 폭 또는 유효통행폭이 없다"),
        "4_병목위치": _ev(
            {"at_offset_m": offset, "설명": "구간 시점에서 측정한 병목까지의 거리"}
            if offset is not None else None,
            "" if offset is not None else "병목 위치가 제공되지 않았거나 측정이 무효다"),
        "5_관측시각": _ev({"observed_at": observed, "expires_at": expiry},
                        "관측 시각이 유효하지 않다" if observed is None else
                        "유효기한이 설정되지 않았거나 형식이 유효하지 않다" if expiry is None else ""),
        "6_자료출처": _ev({
            "source_kind": source, "measurement": source_label,
            "vehicle": v.body.source, "clearance": v.clearance.source,
            "policy": f"{p.ver}: {p.note}", "k": p.k.source, "bias": p.bias.source,
            "hold_band": p.hold_band_source,
        }, "측정 출처 미확인" if source == "unknown" else ""),
        "7_확실도": _ev({
            "종류": "관측" if source == "cv" and measurement_valid else "미확인",
            "설명": source_label,
            "판정근거": basis,
            "vehicle_verified": v.verified,
            "components_separated": v.components_separated,
            "policy_uses_sigma": p.uses_sigma,
            "policy_coeffs_ready": p.coeffs_ready,
        }),
        "8_측정오차": _ev(uncertainty if any(v is not None for v in uncertainty.values()) else None,
                        "측정 오차·품질 항목 미확인: " + ", ".join(missing) if missing else ""),
    }


def judge(m: Measurement, vehicle: Vehicle, policy: Policy,
          expires_at: str | None = None, *, now: datetime | None = None) -> Decision:
    """공유 측정을 재실행하지 않고 판정한다. 기한을 주면 경계시각부터 만료다.

    expires_at은 호출자가 제공한 소스 정책이다. 임의 TTL을 만들지 않는다.
    now는 시험에서 고정할 수 있고 생략하면 api.obs.clock의 현재 UTC를 쓴다.
    """
    if not isinstance(m, Measurement):
        raise TypeError("판정 입력은 contracts.decision.Measurement여야 한다")
    need = vehicle.required_width_m
    uid = m.seg_uid if isinstance(m.seg_uid, str) and SEG_UID_RE.fullmatch(m.seg_uid) else ""

    def unknown(reason: str, code: str, *, valid: bool = False) -> Decision:
        return Decision("unknown", reason, uid, policy.ver, vehicle.kind, None, need, None,
                        _evidence(m, vehicle, policy, None, expires_at, reason,
                                  measurement_valid=valid),
                        reason_code=code)

    bad = m.validation_error()
    if bad:
        return unknown(f"측정값을 쓸 수 없다: {bad}", "invalid_measurement")
    if not m.quality_ok:
        return unknown(m.quality_reason, m.invalid_reason or "quality_unavailable")

    if expires_at is not None:
        try:
            expiry = parse_aware_timestamp(expires_at, field_name="유효기한")
            observed = parse_aware_timestamp(m.observed_at, field_name="관측 시각")
            current = (clock.parse_utc_timestamp(clock.utc_now_iso(), field_name="현재 시각")
                       if now is None else now)
            if (not isinstance(current, datetime) or current.tzinfo is None
                    or current.utcoffset() is None):
                raise ValueError("현재 시각에 시간대가 없다")
            if expiry <= observed:
                raise ValueError("유효기한이 관측 시각 이후가 아니다")
        except ValueError as exc:
            return unknown(str(exc), "invalid_expiry")
        if current >= expiry:
            return unknown("관측 유효기한이 지났다. 현재 상태는 미확인이다", "expired")

    bad = vehicle.validation_error()
    if bad:
        return unknown(bad, "invalid_vehicle", valid=True)
    if need is None:
        if vehicle.body.known and vehicle.clearance.known:
            return unknown("차량 소요폭 합계가 유한한 수로 표현되지 않는다",
                           "invalid_vehicle", valid=True)
        return unknown("차량 소요폭을 구할 수 없다. 차체 폭 또는 운행 여유가 비었다",
                       "vehicle_missing", valid=True)
    bad = policy.validation_error()
    if bad:
        return unknown(bad, "invalid_policy", valid=True)

    sigma_term = None
    if (policy.uses_sigma and policy.k.known and policy.bias.known
            and m.sigma_m is not None):
        sigma_term = float(policy.bias.value) + float(policy.k.value) * float(m.sigma_m)
        if not math.isfinite(sigma_term):
            return unknown("오차항 계산 결과가 유한하지 않다", "invalid_policy", valid=True)
    # 오차항이 없다는 상태는 None으로 남긴다. 소요폭 비교만 했음을 근거에 표시한다.
    line = need + (sigma_term if sigma_term is not None else 0.0)
    if not math.isfinite(line) or line <= 0:
        return unknown("판정 통과선의 값 범위가 올바르지 않다", "invalid_policy", valid=True)
    basis = "소요폭+편향+k×σ" if sigma_term is not None else "소요폭만(오차항 없음)"
    ev = _evidence(m, vehicle, policy, line, expires_at, basis, measurement_valid=True)
    if m.passable_width_m < line:
        reason = f"유효통행폭 {m.passable_width_m:.2f}m 가 판정통과선 {line:.2f}m 에 못 미친다"
        if not vehicle.verified or not policy.coeffs_ready:
            reason += " (실험 정책의 차단이며 현장 확인이 아니다)"
        return Decision("blocked", reason, uid, policy.ver, vehicle.kind,
                        line, need, sigma_term, ev, reason_code="below_threshold")

    holds = []
    if not policy.coeffs_ready:
        holds.append(f"정책 {policy.ver} 의 오차 계수·보류 범위가 준비되지 않았다")
    if policy.uses_sigma and m.sigma_m is None:
        holds.append("측정 오차 σ 가 오지 않아 오차항을 계산할 수 없다")
    if not vehicle.verified:
        holds.append("차량 제원이 미검증이다")
    if not vehicle.components_separated:
        holds.append("차체 폭과 미러 포함 폭이 분리되지 않았다")
    margin = m.passable_width_m - line
    reason_code = "uncalibrated"
    if not holds and policy.hold_band is not None and margin < policy.hold_band:
        holds.append(f"여유 {margin:.2f}m 가 보류대 {policy.hold_band:.2f}m 안이다")
        reason_code = "within_hold_band"
    if holds:
        return Decision("needs_cv", "통과를 확정하지 않는다: " + " · ".join(holds),
                        uid, policy.ver, vehicle.kind, line, need, sigma_term, ev,
                        reason_code=reason_code)
    return Decision("clear",
                    f"유효통행폭 {m.passable_width_m:.2f}m 가 판정통과선 {line:.2f}m 를 "
                    f"{margin:.2f}m 넘는다",
                    uid, policy.ver, vehicle.kind, line, need, sigma_term, ev,
                    reason_code="clear")
