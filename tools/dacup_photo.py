"""Offline DaCUP obstacle worker. Original semantic labels remain unchanged."""
from __future__ import annotations

import contextlib
import io
import json
import os
import sys
from pathlib import Path

import segment_photo

PIPELINE = "segformer-dacup-image-minimum-v1"
THRESHOLD = 0.5
# Worker exit code when the DaCUP Python lacks a package; inference failures exit with 2.
EXIT_MISSING_PACKAGE = 3
HASHES = {
    "checkpoint-best_woinpaint.pth": "1372f3ecce55738a07b13bf640364836a5baec331f36b3228ad00b1b3ab8fea5",
    "checkpoint-segmentation.pth": "e50e25fef19043d31e11419a5d719efb7d0e2073ce695389e6e7906a72dc9fe3",
}

def runtime_root():
    return Path(os.environ.get("FIRE_LANE_DACUP_RUNTIME", Path(__file__).resolve().parents[2] / "dacup-trial"))

def signature():
    root = runtime_root()
    files = [root / "DaCUP/parameters.yaml", root / "DaCUP/code/ReconAnom.py",
             root / "DaCUP/code/net/models.py", Path(__file__)]
    files += [root / "weights" / name for name in HASHES]
    return [(str(p), p.stat().st_mtime_ns, p.stat().st_size) if p.exists() else (str(p), None, None) for p in files]

def analyze(data, preview, run_worker):
    root = runtime_root()
    python = os.environ.get("FIRE_LANE_DACUP_PYTHON", str(root / ".venv/Scripts/python.exe"))
    code, output = run_worker([python, "-B", str(Path(__file__).resolve())], data, timeout=180, max_output=16*1024*1024,
                              env={"PYTHONPATH": str(root / "DaCUP/code")})
    if code == EXIT_MISSING_PACKAGE:
        raise OSError("DaCUP runtime is missing a package")
    if code:
        raise ValueError("DaCUP inference failed")
    result = json.loads(output)
    if (result.get("schema") != "firelane.obstacle-mask.v1" or result.get("source") != preview["source"]
            or result.get("model") != "DaCUP-woinpaint" or result.get("threshold") != THRESHOLD
            or result.get("weights") != HASHES):
        raise ValueError("DaCUP source or model mismatch")
    mask = result["mask"]
    if (mask["width"], mask["height"]) != (preview["mask"]["width"], preview["mask"]["height"]):
        raise ValueError("DaCUP mask grid mismatch")
    return result

def infer(data):
    os.environ["TORCH_FORCE_NO_WEIGHTS_ONLY_LOAD"] = "1"
    import numpy as np
    import torch
    import yaml
    from PIL import Image
    root = runtime_root()
    for name, digest in HASHES.items():
        if segment_photo.sha256_file(root / "weights" / name) != digest:
            raise ValueError("Unverified DaCUP weights")
    config = yaml.safe_load((root / "DaCUP/parameters.yaml").read_text(encoding="utf-8"))
    if config["MODEL"]["NET"] != "DeepLabEmbeddingGlobalOnlySegmFullRes":
        raise ValueError("Unexpected DaCUP architecture")
    expected = [(config["EXPERIMENT"]["RESUME_CHECKPOINT"], "checkpoint-best_woinpaint.pth"),
                (config["MODEL"]["RECONSTRUCTION"]["SEGM_MODEL"], "checkpoint-segmentation.pth")]
    for configured, name in expected:
        if Path(configured).resolve() != (root / "weights" / name).resolve():
            raise ValueError("Unexpected configured checkpoint")
    if (root / "DaCUP/code/checkpoints/checkpoint-best.pth").exists():
        raise ValueError("Unexpected checkpoint override")
    from ReconAnom import ReconAnom
    torch.set_num_threads(8)
    model = ReconAnom(exp_dir=str(root / "DaCUP"))
    for name in ("zeros", "ones"):
        original = getattr(torch, name)
        def wrapped(*args, _original=original, **kwargs):
            if kwargs.get("device") == -1:
                kwargs["device"] = "cpu"
            return _original(*args, **kwargs)
        setattr(torch, name, wrapped)
    photo, source = segment_photo.load_photo_bytes(data)
    width, height = segment_photo.mask_size(photo.width, photo.height)
    iw, ih = max(16, round(width/16)*16), max(16, round(height/16)*16)
    image = np.array(photo.resize((iw, ih), Image.Resampling.BILINEAR))
    photo.close()
    tensor = torch.from_numpy(image).permute(2, 0, 1).float()[None]/255
    with torch.inference_mode():
        score = model.evaluate(tensor).cpu().numpy()[0]
    if not np.isfinite(score).all():
        raise ValueError("Invalid anomaly scores")
    score = np.array(Image.fromarray(score).resize((width, height), Image.Resampling.BILINEAR))
    blocked = (score > THRESHOLD).astype(np.uint8)
    return {"schema":"firelane.obstacle-mask.v1", "source":source, "model":"DaCUP-woinpaint",
            "threshold":THRESHOLD, "weights":HASHES, "mask":{"width":width,"height":height,
            "runs":segment_photo.encode_runs(blocked.ravel(), width=width, height=height)}}

if __name__ == "__main__":
    try:
        data = sys.stdin.buffer.read(segment_photo.MAX_PHOTO_BYTES+1)
        with contextlib.redirect_stdout(io.StringIO()):
            result = infer(data)
        sys.stdout.write(json.dumps(result, separators=(",", ":")))
    except ImportError:
        sys.stderr.write("dacup_package_missing\n")
        sys.exit(EXIT_MISSING_PACKAGE)
    except Exception:
        sys.stderr.write("dacup_inference_failed\n")
        sys.exit(2)
