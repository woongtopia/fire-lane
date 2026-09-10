"""Run synthetic width scenarios without a camera, model, or Streamlit server."""
import json

from cv.measurement.synthetic import evaluate_scenarios


def main() -> int:
    rows = evaluate_scenarios()
    print(json.dumps({"synthetic_only": True, "passed": sum(row["matched"] for row in rows),
                      "total": len(rows), "results": rows}, ensure_ascii=False, indent=2))
    return 0 if all(row["matched"] for row in rows) else 1


if __name__ == "__main__":
    raise SystemExit(main())
