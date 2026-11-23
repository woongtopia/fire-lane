"""ECS API container readiness using the dependencies configured in this deployment."""

import json
import sys
from urllib.error import HTTPError
from urllib.request import Request, urlopen

request = Request("http://127.0.0.1:8001/api/v1/health", headers={"X-Dataset-Id": "simulation"})
try:
    response = urlopen(request, timeout=40)
except HTTPError as error:
    if error.code != 503:
        raise SystemExit(1) from None
    response = error

with response:
    statuses = json.load(response)["dependencies"]
required = ("api", "db", "storage", "model")
sys.exit(0 if all(statuses.get(name) == "ready" for name in required) else 1)
