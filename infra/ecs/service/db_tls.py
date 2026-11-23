"""Place the public Seoul RDS trust anchors in the existing non-root runtime directory."""

import os
import sys
from pathlib import Path

certfile = Path(os.environ["PGSSLROOTCERT"])
certfile.write_text(os.environ.pop("FIRELANE_RDS_CA_PEM"), encoding="ascii")
os.execv(sys.executable, [sys.executable, "/app/ecs-start.py"])
