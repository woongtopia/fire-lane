"""Narrow contract for automatic, unconfirmed photo ROI estimates.

This is not the confirmed vehicle/passability analysis-jobs contract. Results
retain photo-width.v2 evidence and must not subtract the 0.3 m allowance here.
"""
from __future__ import annotations

from typing import Any, Protocol


class PhotoWidthEngine(Protocol):
    def ensure_ready(self) -> None:
        """Raise when the configured model/worker cannot accept work."""
        ...

    def analyze(self, data: bytes, reference_width_m: float | None,
                expected_sha256: str) -> dict[str, Any]:
        """Return validated photo-width.v2 evidence for these exact bytes."""
        ...
