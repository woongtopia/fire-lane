"""Start the released API using its existing secret-file and command-line contracts."""

import os
import sys
from pathlib import Path


def main() -> None:
    required = ["FIRELANE_DB_HOST", "FIRELANE_DB_PASSWORD", "FIRELANE_STORAGE_CONFIG_JSON",
                "FIRELANE_API_IDEMPOTENCY_WAIT_MS"]
    if os.environ.get("FIRE_LANE_API_PUBLIC_DEMO") != "true":
        required.append("FIRELANE_TOKEN_CONFIG_JSON")
    for name in required:
        if not os.environ.get(name):
            raise SystemExit(f"Missing ECS setting: {name}")

    os.umask(0o077)
    secret_dir = Path("/run/firelane")
    args = [sys.executable, "-m", "firelane_api", "--host", "127.0.0.1", "--port", "8001",
            "--db-host", os.environ["FIRELANE_DB_HOST"], "--db-port", os.environ.get("FIRELANE_DB_PORT", "5432"),
            "--idempotency-wait-ms", os.environ["FIRELANE_API_IDEMPOTENCY_WAIT_MS"],
            "--photo-camera-catalog", "/app/web/data/cctv.geojson",
            "--real-camera-sites", "/app/web/real-cctv-sites.geojson"]
    for name, filename, flag in (
        ("FIRELANE_DB_PASSWORD", "postgres_api_password", "--db-password-file"),
        ("FIRELANE_STORAGE_CONFIG_JSON", "storage.json", "--storage-config"),
        ("FIRELANE_TOKEN_CONFIG_JSON", "api_tokens.json", "--token-file"),
    ):
        value = os.environ.pop(name, None)
        if value:
            target = secret_dir / filename
            target.write_bytes(value.encode("utf-8"))
            args.extend((flag, str(target)))
    os.execv(sys.executable, args)


if __name__ == "__main__":
    main()
