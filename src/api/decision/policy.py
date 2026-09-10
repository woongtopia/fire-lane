"""판정 정책. **계수 하나에 출처 하나**가 단일 책임이다.

    판정 통과선 = 차량 소요폭 + (편향 + k × σ)
                  └ 차체·미러·여유    └ 측정 오차. 백진욱이 평가한다

원설계 WBS-135 · MASTER §19-1b · PRD FL-06 · PLAN #90.

★ **계수를 여기서 발명하지 않는다.** 실측이 아직 없으므로 k·편향은 값이
  없다. 없는 것을 0 으로 채우면 "오차가 0 이다" 라고 주장하는 것이 된다.
  `judge()` 가 그 상태에서 통과를 확정하지 않는 근거가 이것이다.

★ **정책은 버전으로 든다.** 같은 측정에 정책만 갈아끼워 다시 판정하는 것이
  PRD AC-06 의 시험 항목이다. 계수를 모듈 상수로 박으면 그 시험을 못 만든다.

★ **차량 제원의 정본은 `sources.yaml::vehicle_spec` 이다.**
  `web/data/vehicle_spec.json` 은 화면 표시용 사본이라 판정 입력으로 쓰지
  않는다. `src/firelane/seg/vehicle.py` 가 같은 대장을 읽지만, `src/api/` 는
  `src/firelane/` 을 import 하지 않으므로(MASTER §19 · CODEOWNERS §4) 값을
  대장에서 직접 읽는다. **읽는 곳이 둘이어도 정본은 하나다.**

★ 기본값을 두지 않는다. 대장에 없으면 죽는다. 기본값이 있으면 아무도
  채우지 않고 그 값이 판정에 들어간다.

IN    sources.yaml (vehicle_spec)
OUT   없음 (형)
PARAM POLICIES · DEFAULT_POLICY · DEFAULT_KIND
"""
from __future__ import annotations

import math
from dataclasses import dataclass
from pathlib import Path

import yaml

from contracts.decision import finite_number

ROOT = Path(__file__).resolve().parents[3]
SOURCES = ROOT / "sources.yaml"

DEFAULT_KIND = "중형펌프차"
DEFAULT_POLICY = "static-v0"


class SpecMissing(RuntimeError):
    """차량 제원이 대장에 없다."""


@dataclass(frozen=True)
class Coeff:
    """계수 하나 + 그 값이 어디서 왔는가.

    ★ `value=None` 은 결측이지 0 이 아니다. 두 상태를 같은 자리에 담으면
      "안 재봤다" 와 "재봤더니 0 이다" 가 구분되지 않는다.
    """

    value: float | None
    source: str
    verified: bool = False

    @property
    def known(self) -> bool:
        """★ `NaN` 은 값이 아니다.

        `value is not None` 만 보면 `NaN` 이 '아는 값' 으로 통과하고, 그러면
        통과선이 통째로 `NaN` 이 되어 어떤 부등호와 비교해도 거짓이 된다 —
        판정이 조용히 통과 쪽으로 샌다(2026-09-10).
        """
        return finite_number(self.value) is not None

    @property
    def sourced(self) -> bool:
        return isinstance(self.source, str) and bool(self.source.strip())


@dataclass(frozen=True)
class Vehicle:
    """차량 소요폭의 구성 요소. **중복 합산하지 않는다**(PRD FL-06).

    차체 폭 · 미러 포함 추가폭 · 운행 여유는 서로 다른 것이다. 하나로 뭉친
    3.0m 를 쓰면 나중에 미러를 확인해도 어디에 더할지 알 수 없다.
    """

    kind: str
    body: Coeff
    mirror: Coeff
    clearance: Coeff

    def validation_error(self) -> str | None:
        for name, coeff, positive in (("차체 폭", self.body, True),
                                      ("미러 추가폭", self.mirror, False),
                                      ("운행 여유", self.clearance, False)):
            if coeff.value is None:
                continue
            if not coeff.known or (coeff.value <= 0 if positive else coeff.value < 0):
                return f"{name}의 값 범위가 올바르지 않다"
            if not coeff.sourced:
                return f"{name}의 출처가 없다"
        return None

    @property
    def components_separated(self) -> bool:
        """차체와 미러가 갈려 있는가. 아니면 통과를 확정하지 않는다."""
        return self.mirror.known

    @property
    def required_width_m(self) -> float | None:
        """차량 소요폭. 차체와 여유를 모르면 구할 수 없다.

        ★ 모르는 항목은 **더하지 않는다.** 그러면 소요폭이 작게 나오고
          그것은 미탐 방향이다. 대신 `components_separated` 가 false 로
          남아 `judge()` 가 통과를 확정하지 못한다.
        """
        if self.validation_error() or not self.body.known or not self.clearance.known:
            return None
        parts = [c.value for c in (self.body, self.mirror, self.clearance) if c.known]
        # 각 항목은 known 검사로 float 범위를 확인했다. 큰 정수의 합계를
        # 한 번에 float로 바꾸면 OverflowError가 나므로 항목별로 변환한다.
        total = sum(float(value) for value in parts)
        return total if math.isfinite(total) else None

    @property
    def verified(self) -> bool:
        """**값이 있는 항목이 전부 검증됐는가.**

        ★ 2026-09-10 정정. 종전에는 차체와 여유만 봤다. 미러 폭이 미검증인
          채로 들어오면 그 값으로 통과를 확정하게 된다 - `components_separated`
          는 "갈려 있는가" 만 보고 "믿을 수 있는가" 는 안 본다. 둘은 다르다.
        """
        return (self.validation_error() is None and self.body.known and self.clearance.known
                and all(c.verified is True for c in (self.body, self.mirror, self.clearance)
                        if c.known))


@dataclass(frozen=True)
class Policy:
    """오차 항을 어떻게 다룰지의 정본. 버전으로 든다."""

    ver: str
    k: Coeff
    bias: Coeff
    hold_band: float | None
    uses_sigma: bool
    note: str
    hold_band_source: str = ""
    hold_band_verified: bool = False

    def validation_error(self) -> str | None:
        if not isinstance(self.uses_sigma, bool):
            return "정책 uses_sigma는 bool이어야 한다"
        for name, coeff in (("k", self.k), ("편향", self.bias)):
            if coeff.value is None:
                continue
            if not coeff.known or (name == "k" and coeff.value < 0):
                return f"정책 {name}의 값 범위가 올바르지 않다"
            if not coeff.sourced:
                return f"정책 {name}의 출처가 없다"
        if self.hold_band is not None:
            if finite_number(self.hold_band) is None or self.hold_band < 0:
                return "보류대의 값 범위가 올바르지 않다"
            if not isinstance(self.hold_band_source, str) or not self.hold_band_source.strip():
                return "보류대의 출처가 없다"
        return None

    @property
    def coeffs_ready(self) -> bool:
        """**통과를 확정해도 되는 상태인가.**

        ★ σ 를 안 보는 정책은 준비된 것이 아니다. 오차를 무시한 채 `clear`
          를 내면 "측정 오차가 0" 이라고 주장하는 것과 같다. `blocked` 는
          그래도 낸다 — 막는 쪽과 통과시키는 쪽은 틀렸을 때의 비용이 다르다.

        ★ 2026-09-10 정정. 종전에는 `known` 만 봤다. **값이 있는 것과 검증된
          것은 다르다** — 누가 임시로 넣은 k 가 있으면 그 값으로 통과를
          확정하게 된다. 차량 제원에 `verified` 를 요구하는 것과 같은 이유다.
        """
        if not self.uses_sigma or self.validation_error():
            return False
        return (self.k.known and self.k.verified is True
                and self.bias.known and self.bias.verified is True
                and self.hold_band is not None and self.hold_band_verified is True)


POLICIES: dict[str, Policy] = {
    # 지금 저장소가 실제로 할 수 있는 것. 오차 항이 없다.
    "static-v0": Policy(
        ver="static-v0",
        k=Coeff(None, "미실측. σ 평가는 백진욱 · PLAN #90"),
        bias=Coeff(None, "미실측. 계통오차 보정은 ArUco 실측 뒤 · MASTER §19-3"),
        hold_band=None,
        uses_sigma=False,
        note="정적 소요폭만 본다. 통과는 확정하지 않고 needs_cv 로 내린다.",
        hold_band_source="미확정. 보류 범위 실측 검증 전 · PLAN #90",
    ),
    # 계수가 채워지면 켜지는 자리. **값을 지금 넣지 마라.**
    "dynamic-v1": Policy(
        ver="dynamic-v1",
        k=Coeff(None, "미확정. 적용 범위와 계수 검증이 선행 · PLAN #90"),
        bias=Coeff(None, "미확정. 측정 편향은 차량 여유와 분리한다 · MASTER §19-1b"),
        hold_band=None,
        uses_sigma=True,
        note="소요폭 + (편향 + k×σ). 계수가 채워질 때까지 static-v0 과 같게 동작한다.",
        hold_band_source="미확정. 보류 범위 실측 검증 전 · PLAN #90",
    ),
}


def _validate_spec(spec) -> dict:
    if not isinstance(spec, dict) or not spec:
        raise SpecMissing("sources.yaml 에 vehicle_spec 이 없다")
    for name in ("kind", "source"):
        value = spec.get(name)
        if not isinstance(value, str) or not value.strip():
            raise SpecMissing(f"vehicle_spec 에 {name} 가 비었다")
    for name in ("width_m", "clearance_m"):
        value = spec.get(name)
        if finite_number(value) is None:
            raise SpecMissing(f"vehicle_spec.{name} 는 유한한 숫자여야 한다")
        if value <= 0 if name == "width_m" else value < 0:
            raise SpecMissing(f"vehicle_spec.{name} 의 값 범위가 올바르지 않다")
    if "verified" in spec and not isinstance(spec["verified"], bool):
        raise SpecMissing("vehicle_spec.verified 는 bool이어야 한다")
    return dict(spec)


def load_vehicle_spec() -> dict:
    """대장을 한 번 읽고 검증한다. 그래프와 판정이 같은 사본을 공유할 수 있다."""
    raw = yaml.safe_load(SOURCES.read_text(encoding="utf-8")) or {}
    if not isinstance(raw, dict):
        raise SpecMissing("sources.yaml 대장의 형식이 올바르지 않다")
    return _validate_spec(raw.get("vehicle_spec"))


def load_vehicle(kind_note: str = DEFAULT_KIND, *, spec: dict | None = None) -> Vehicle:
    """검증한 대장 사본으로 차량 소요폭을 구성한다. 미측정 미러는 None이다."""
    spec = load_vehicle_spec() if spec is None else _validate_spec(spec)
    kind = spec["kind"]
    if kind_note and kind != kind_note:
        raise SpecMissing(
            f"대장의 차종이 {kind!r} 인데 {kind_note!r} 로 판정하려 한다.\n"
            "  차종이 다르면 소요폭이 다르다. 대장을 먼저 맞춘다.")
    source = spec["source"].strip().splitlines()[0]
    verified = spec.get("verified", False)
    return Vehicle(
        kind=kind,
        body=Coeff(float(spec["width_m"]), source, verified),
        # ★ 미러 포함 폭은 대장에 없다. 규격(KFS-1-0073 §3.3)이 전폭만 정한다.
        #   0 으로 채우지 않는다 — 그러면 "미러가 안 튀어나온다" 는 주장이 된다.
        mirror=Coeff(None, "미러 포함 폭이 대장에 없다. 차체와 분리 필요 · PRD FL-06"),
        clearance=Coeff(float(spec["clearance_m"]),
                        f"{source} (여유는 추정. D-30 동부소방서 인터뷰로 확정)",
                        False),
    )
