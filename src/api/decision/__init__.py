"""⑥ 차량별 통행 판정.

CV 는 폭만 준다. **차량 임계값과 판정은 여기서만 만든다**(MASTER §19 · §19-1b).
임계값이 두 군데 박히면 실측 후 한쪽만 바뀌어 화면과 데이터가 어긋난다.

    policy.py   차량 제원과 정책 계수. 계수 하나에 출처 하나
    judge.py    측정 하나를 판정 하나로. 근거 8종을 함께 낸다

IN    없음
OUT   없음 (형)
PARAM 없음
"""
from __future__ import annotations

from contracts.decision import Decision, Measurement, Verdict

from .policy import POLICIES, Coeff, Policy, Vehicle, load_vehicle, load_vehicle_spec

__all__ = ["POLICIES", "Coeff", "Decision", "Measurement", "Policy", "Vehicle",
           "Verdict", "load_vehicle", "load_vehicle_spec"]

# ★ `judge` 함수를 여기서 내보내지 않는다. 모듈 `api.decision.judge` 와
#   이름이 겹쳐 패키지 속성이 함수로 덮인다. 함수는 그 모듈에서 가져온다.
