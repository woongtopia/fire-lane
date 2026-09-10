"""측정과 차량별 판정의 공유 계약. 계산은 api.decision.judge가 담당한다.

Measurement는 불완전한 측정도 보존한다. validation_error()를 판정 전에
호출하여 식별자·시간대·폭 관계를 검사하고, 실패는 사유가 있는 unknown으로
반환한다. VisionResult에서 넘어올 때는 from_vision()이 전송 계약도 검사한다.

IN    없음
OUT   없음 (형)
PARAM EVIDENCE_KEYS · QUALITY_REASONS · SOURCE_KINDS
"""
from __future__ import annotations

import math
from dataclasses import dataclass, field, fields
from typing import Literal

from .vision import SEG_UID_RE, WIDTH_MAX_M, VisionResult, parse_aware_timestamp

Verdict = Literal["clear", "needs_cv", "blocked", "unknown"]
SourceKind = Literal["manual_demo", "cv", "unknown"]
SOURCE_KINDS = ("manual_demo", "cv", "unknown")
EVIDENCE_KEYS = ("1_유효통행폭", "2_판정통과선", "3_장애물", "4_병목위치",
                 "5_관측시각", "6_자료출처", "7_확실도", "8_측정오차")

# 외부 자유 문장을 로그·산출물·재판정 기록에 복제하지 않는다. 기존 CLI의
# 짧은 품질 사유는 호환하되 등록되지 않은 문자열은 아래 공통 코드로 바꾼다.
QUALITY_REASONS = {
    "calibration_failed": "교정 실패",
    "alignment_failed": "정합 이탈",
    "low_quality": "측정 품질 미달",
    "out_of_coverage": "관측 범위 밖",
    "quality_unavailable": "측정 품질 불합격. 등록된 품질 사유가 없다",
}
_QUALITY_ALIASES = {
    "교정 실패": "calibration_failed", "정합 이탈": "alignment_failed",
    "저품질 사진": "low_quality", "측정 품질 미달": "low_quality",
    "관측 범위 밖": "out_of_coverage",
}
_NUMERIC_FIELDS = frozenset({
    "passable_width_m", "passable_width_hard_m", "at_offset_m", "sigma_m",
    "confidence", "h_rms_px",
})


def finite_number(value) -> float | int | None:
    """JSON으로 전달할 수 있는 유한한 숫자만 남긴다. bool은 숫자가 아니다."""
    if isinstance(value, bool) or not isinstance(value, int | float):
        return None
    try:
        return value if math.isfinite(value) else None
    except OverflowError:
        # JSON 정수는 Python float보다 클 수 있다. 계산에 쓸 수 없는 크기도
        # 다른 숫자 오류처럼 보존하여 unknown 판정·기록 재생이 중단되지 않게 한다.
        return None


def number_error(name: str, value, low: float = 0.0,
                 high: float | None = None) -> str | None:
    """잘못된 값의 원문을 되풀이하지 않고 검사 실패의 종류만 전달한다."""
    number = finite_number(value)
    if number is None:
        return f"{name}: 유한한 숫자가 아니다"
    if number < low:
        return f"{name}: 하한 미만"
    if high is not None and number > high:
        return f"{name}: 상한 초과"
    return None


@dataclass(frozen=True)
class Measurement:
    """차량 중립 측정. 생략한 HARD 폭·병목 위치는 0으로 채우지 않는다."""

    seg_uid: str
    passable_width_m: float | None
    passable_width_hard_m: float | None = None
    at_offset_m: float | None = None
    observed_at: str = ""
    sigma_m: float | None = None
    confidence: float | None = None
    h_rms_px: float | None = None
    quality_ok: bool = True
    invalid_reason: str | None = None
    source_kind: SourceKind = "unknown"

    def __post_init__(self) -> None:
        if self.invalid_reason is not None or self.quality_ok is False:
            supplied = self.invalid_reason
            code = supplied if isinstance(supplied, str) and supplied in QUALITY_REASONS else None
            if code is None and isinstance(supplied, str):
                code = _QUALITY_ALIASES.get(supplied)
            object.__setattr__(self, "invalid_reason", code or "quality_unavailable")
            object.__setattr__(self, "quality_ok", False)

    @property
    def quality_reason(self) -> str:
        return QUALITY_REASONS.get(self.invalid_reason, QUALITY_REASONS["quality_unavailable"])

    def validation_error(self) -> str | None:
        """판정 시 호출하는 공유 검사. 불완전한 측정을 정상 판정하지 않는다."""
        if not isinstance(self.seg_uid, str) or not SEG_UID_RE.fullmatch(self.seg_uid):
            return "seg_uid 형식이 아니다"
        try:
            parse_aware_timestamp(self.observed_at, field_name="관측 시각")
        except ValueError as exc:
            return str(exc)
        if self.source_kind not in SOURCE_KINDS:
            return "등록되지 않은 측정 출처다"
        if not isinstance(self.quality_ok, bool):
            return "측정 품질 상태가 bool이 아니다"
        if not self.quality_ok:
            return None  # 품질 실패는 폭 null을 허용하고 판정이 unknown으로 처리한다.
        if self.passable_width_m is None:
            return "유효통행폭이 없다"
        bad = number_error("유효통행폭", self.passable_width_m, high=WIDTH_MAX_M)
        if bad:
            return bad
        for name, value, high in (
            ("HARD 폭", self.passable_width_hard_m, WIDTH_MAX_M),
            ("병목 위치", self.at_offset_m, None),
            ("측정 표준편차 σ", self.sigma_m, None),
            ("확실도", self.confidence, 1.0),
            ("호모그래피 오차", self.h_rms_px, None),
        ):
            if value is not None:
                bad = number_error(name, value, high=high)
                if bad:
                    return bad
        if (self.passable_width_hard_m is not None
                and self.passable_width_hard_m < self.passable_width_m):
            return "HARD 폭이 유효통행폭보다 좁다. 두 값이 뒤바뀌었다"
        return None

    def to_record(self) -> dict:
        """재판정용 JSON 값. 비유한 입력은 null과 제한된 필드명 목록으로 보존한다."""
        if not isinstance(self.seg_uid, str) or not SEG_UID_RE.fullmatch(self.seg_uid):
            raise ValueError("기록할 측정의 seg_uid 형식이 아니다")
        parse_aware_timestamp(self.observed_at, field_name="기록할 관측 시각")
        if self.source_kind not in SOURCE_KINDS or not isinstance(self.quality_ok, bool):
            raise ValueError("기록할 측정의 출처·품질 상태가 올바르지 않다")
        record = {f.name: getattr(self, f.name) for f in fields(self)}
        invalid = []
        for name in sorted(_NUMERIC_FIELDS):
            if record[name] is not None and finite_number(record[name]) is None:
                record[name] = None
                invalid.append(name)
        record["invalid_numeric_fields"] = invalid
        return record

    @classmethod
    def from_record(cls, record: dict) -> Measurement:
        """허용 필드만 재생한다. 숫자 오류 표식을 복원하여 unknown이 통과로 바뀌지 않는다."""
        expected = {f.name for f in fields(cls)} | {"invalid_numeric_fields"}
        if not isinstance(record, dict) or set(record) != expected:
            raise ValueError("측정 기록의 필드 집합이 계약과 다르다")
        invalid = record["invalid_numeric_fields"]
        if (not isinstance(invalid, list)
                or any(not isinstance(name, str) or name not in _NUMERIC_FIELDS for name in invalid)
                or len(invalid) != len(set(invalid))):
            raise ValueError("측정 기록의 숫자 오류 표식이 올바르지 않다")
        values = {key: value for key, value in record.items() if key != "invalid_numeric_fields"}
        for name in _NUMERIC_FIELDS:
            if values[name] is not None and finite_number(values[name]) is None:
                raise ValueError("측정 기록에는 유한한 숫자 또는 null만 허용한다")
        for name in invalid:
            if values[name] is not None:
                raise ValueError("숫자 오류 표식과 값이 충돌한다")
            values[name] = float("nan")
        reason = values["invalid_reason"]
        if reason is not None and (not isinstance(reason, str) or reason not in QUALITY_REASONS):
            raise ValueError("측정 기록에 등록되지 않은 품질 사유가 있다")
        measurement = cls(**values)
        measurement.to_record()  # 식별자·시각 및 직렬화 가능한 형식도 대조한다.
        return measurement

    @classmethod
    def from_vision(cls, result: VisionResult | dict) -> Measurement:
        """CV 전송 계약을 다시 검증한 뒤 측정 필드만 판정 경계로 넘긴다."""
        payload = result.model_dump() if isinstance(result, VisionResult) else result
        validated = VisionResult.model_validate(payload)
        return cls(
            seg_uid=validated.seg_uid,
            passable_width_m=validated.passable_width_m,
            passable_width_hard_m=validated.passable_width_hard_m,
            at_offset_m=validated.at_offset_m,
            observed_at=validated.observed_at,
            sigma_m=getattr(validated, "sigma_m", None),
            confidence=validated.confidence,
            h_rms_px=validated.h_rms_px,
            quality_ok=getattr(validated, "quality_ok", True),
            invalid_reason=getattr(validated, "invalid_reason", None),
            source_kind="cv",
        )


@dataclass(frozen=True)
class Decision:
    """판정과 그 근거. 경로·화면도 이 공유 형식을 소비한다."""

    verdict: Verdict
    reason: str
    seg_uid: str
    policy_ver: str
    vehicle_kind: str
    pass_line_m: float | None
    required_width_m: float | None
    sigma_term_m: float | None
    evidence: dict = field(default_factory=dict)
    reason_code: str | None = None
