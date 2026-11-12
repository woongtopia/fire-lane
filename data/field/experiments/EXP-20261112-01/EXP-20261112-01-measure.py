"""#418 timing: old vs new worker through the real tools/serve.py LocalSegmentationService.

usage: python -I measure.py <repo_root> <mode: single|batch> <model_dir> <out.json> <photo>...
Runs one warm-up photo first (imports and first model load), then 3 timed rounds.
"""
import hashlib
import json
import sys
import time
from pathlib import Path

repo, mode, model_dir, out = Path(sys.argv[1]), sys.argv[2], Path(sys.argv[3]), Path(sys.argv[4])
photos = [Path(p).read_bytes() for p in sys.argv[5:]]
sys.path.insert(0, str(repo / "tools"))
import serve  # noqa: E402

service = serve.LocalSegmentationService(model_dir)
record = {"repo": str(repo), "mode": mode, "photos": [hashlib.sha256(p).hexdigest() for p in photos],
          "rounds": []}
try:
    started = time.perf_counter()
    service.analyze(photos[0])
    record["warmup_seconds"] = round(time.perf_counter() - started, 4)
    masks = None
    for _round in range(3):
        started = time.perf_counter()
        if mode == "single":
            per = []
            results = []
            for data in photos:
                one = time.perf_counter()
                results.append(service.analyze(data))
                per.append(round(time.perf_counter() - one, 4))
        else:
            results = service.analyze_many(photos)
            per = None
        total = round(time.perf_counter() - started, 4)
        assert all(isinstance(r, dict) for r in results), results
        record["rounds"].append({"total_seconds": total, "per_photo_seconds": per,
                                 "inference_seconds": [r["inference_seconds"] for r in results]})
        masks = [hashlib.sha256(json.dumps(r["mask"], sort_keys=True).encode()).hexdigest() for r in results]
    record["mask_sha256"] = masks
finally:
    service.close()
out.write_text(json.dumps(record, indent=2), encoding="utf-8")
print(json.dumps({k: record[k] for k in ("mode", "warmup_seconds")}),
      [r["total_seconds"] for r in record["rounds"]])
