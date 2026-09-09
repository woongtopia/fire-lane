"""Regression tests for schema evidence retained by the ingest manifest."""

from firelane.ingest import preserve_missing_evidence


def test_missing_source_keeps_last_observed_schema():
    previous = [{
        "key": "nfa_dispatch_119",
        "status": "OK",
        "resolved": "nfa_dispatch_119.csv",
        "source_sha256": "abc123",
        "source_crs": "EPSG:4326",
        "features": 183,
        "columns": ["EMD_NM", "DCLR_PSTN_LAT"],
    }]
    current = [{
        "key": "nfa_dispatch_119",
        "status": "MISSING",
        "files": ["**/nfa_dispatch_119_*"],
    }]

    [result] = preserve_missing_evidence(current, previous)

    assert result["status"] == "MISSING"
    assert result["last_observed"]["columns"] == [
        "EMD_NM",
        "DCLR_PSTN_LAT",
    ]
    assert result["last_observed"]["resolved"] == "nfa_dispatch_119.csv"


def test_repeated_missing_run_keeps_existing_evidence():
    previous = [{
        "key": "nfa_dispatch_119",
        "status": "MISSING",
        "files": ["**/nfa_dispatch_119_*"],
        "last_observed": {
            "resolved": "nfa_dispatch_119.csv",
            "columns": ["EMD_NM", "DCLR_PSTN_LAT"],
        },
    }]
    current = [{
        "key": "nfa_dispatch_119",
        "status": "MISSING",
        "files": ["**/nfa_dispatch_119_*"],
    }]

    [result] = preserve_missing_evidence(current, previous)

    assert result["last_observed"] == previous[0]["last_observed"]
