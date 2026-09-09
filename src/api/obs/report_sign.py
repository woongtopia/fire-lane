#!/usr/bin/env python3
"""로컬 통합 테스트용 privacy report HMAC 서명기.

운영에서는 이 도구와 공유 HMAC 키 대신 별도 verifier 역할의 AWS KMS Sign과
finalize 역할의 KMS Verify 권한 분리를 사용한다.
"""

from __future__ import annotations

import argparse
import json
import os
from pathlib import Path

from api.obs.privacy import sign_privacy_report_hmac


def main(argv: list[str] | None = None) -> None:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("input", type=Path, help="signature가 없는 privacy report JSON")
    parser.add_argument("--output", type=Path, required=True)
    args = parser.parse_args(argv)

    secret = os.environ.get("FIRE_LANE_PRIVACY_REPORT_HMAC_KEY", "")
    try:
        report = json.loads(args.input.read_text(encoding="utf-8"))
        if not isinstance(report, dict):
            raise ValueError(f"JSON 최상위 값은 객체여야 한다: {args.input}")
        signed = sign_privacy_report_hmac(report, secret=secret)
    except (ValueError, OSError, json.JSONDecodeError) as exc:
        raise SystemExit(str(exc)) from exc
    args.output.write_text(
        json.dumps(signed, ensure_ascii=False, indent=2, sort_keys=True),
        encoding="utf-8",
    )
    print(f"서명 완료: {args.output}")


if __name__ == "__main__":
    main()
