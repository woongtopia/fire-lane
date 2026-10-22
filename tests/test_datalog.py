"""대장 조회 검사가 현행 원천 스키마와 기존 산출물 계보를 함께 지킨다.

합성 대장·임시 파일만 사용한다. 원천 수집이나 파이프라인 실행은 하지 않는다.
"""
from copy import deepcopy
from datetime import date

import pytest
import yaml

from firelane import datalog


def dataset(kind="shp_zip"):
    return {
        "what": "검사용 원천 자료",
        "scope": "kr",
        "updated": "2026-10-01",
        "kind": kind,
        "schema": {"columns": ["value"]},
        "feeds": ["result"],
        "stem": "safety_fixture",
        "encoding": "utf-8",
        "crs_native": 5186,
    }


@pytest.fixture
def ledger(tmp_path, monkeypatch):
    monkeypatch.setattr(datalog, "ROOT", tmp_path)
    monkeypatch.setattr(datalog, "SOURCES", tmp_path / "sources.yaml")
    (tmp_path / "result.csv").write_bytes(b"value\n1\n")
    (tmp_path / "consumer.py").write_text("# synthetic consumer\n", encoding="utf-8")
    (tmp_path / "raw.bin").write_bytes(b"synthetic source bytes\x00\xff")
    return {
        "datasets": {"source": dataset()},
        "outputs": {"result": {
            "what": "검사용 산출물",
            "produced_by": "synthetic producer",
            "path": "result.csv",
            "inputs": ["source"],
            "consumers": ["consumer.py"],
            "verified": True,
        }},
    }


def run_check(ledger, capsys):
    datalog.SOURCES.write_text(
        yaml.safe_dump(ledger, allow_unicode=True, sort_keys=False), encoding="utf-8"
    )
    with pytest.raises(SystemExit) as raised:
        datalog.cmd_check()
    return raised.value.code, capsys.readouterr().out


def test_current_source_schema_needs_no_removed_metadata(ledger, capsys):
    entry = ledger["datasets"]["source"]
    assert not any(key in entry for key in ("provider", "acquired", "license", "vintage"))
    code, output = run_check(ledger, capsys)
    assert code == 0
    assert output.rstrip().endswith("OK")


@pytest.mark.parametrize("field", ["what", "scope", "updated", "kind", "schema", "feeds"])
def test_existing_ledger_required_fields_still_fail_when_missing(ledger, capsys, field):
    del ledger["datasets"]["source"][field]
    code, output = run_check(ledger, capsys)
    assert code == 1
    assert "FAIL [source]" in output
    assert f"필수 필드 없음: {field}" in output


@pytest.mark.parametrize("value", [None, "", "  ", "TODO"])
def test_empty_or_placeholder_source_description_is_not_valid(ledger, capsys, value):
    ledger["datasets"]["source"]["what"] = value
    code, output = run_check(ledger, capsys)
    assert code == 1
    assert "FAIL [source]" in output
    assert "what 가 비었거나 TODO" in output


@pytest.mark.parametrize("kind", [
    "shp_zip", "shp_zip_multi", "shp_dir", "ngii1k", "ngii_1k",
    "csv_points", "csv_point", "csv_points_in_zip", "json_points",
])
def test_spatial_kinds_and_legacy_aliases_need_source_crs(ledger, capsys, kind):
    entry = dataset(kind)
    del entry["crs_native"]
    ledger["datasets"]["source"] = entry
    code, output = run_check(ledger, capsys)
    assert code == 1
    assert "FAIL [source]" in output
    assert "crs_native" in output


@pytest.mark.parametrize("value", [
    None, "", "  ", "none", "null", "TODO", "미확인", 0, -1, True, False,
    [], [5186], {}, {"epsg": 5186}, "EPSG:", "EPSG:0", "EPSG:-1", 5186.0,
])
def test_spatial_crs_cannot_be_missing_a_placeholder_or_an_invalid_epsg(ledger, capsys, value):
    ledger["datasets"]["source"]["crs_native"] = value
    code, output = run_check(ledger, capsys)
    assert code == 1
    assert "FAIL [source]" in output
    assert "crs_native" in output


@pytest.mark.parametrize("value", [5186, "5186", "EPSG:5186", "epsg:4326"])
def test_existing_integer_and_string_crs_forms_remain_valid(ledger, capsys, value):
    ledger["datasets"]["source"]["crs_native"] = value
    code, output = run_check(ledger, capsys)
    assert code == 0, output


@pytest.mark.parametrize("kind", ["raw_only", "csv_table", "csv_table_multi", "dbf_in_zip"])
def test_nonspatial_kinds_need_no_artificial_crs(ledger, capsys, kind):
    entry = dataset(kind)
    del entry["crs_native"]
    if kind == "raw_only":
        del entry["schema"]
    ledger["datasets"]["source"] = entry
    code, output = run_check(ledger, capsys)
    assert code == 0, output
    assert "crs_native" not in output


def test_nonspatial_explicit_none_and_yaml_date_remain_valid(ledger, capsys):
    entry = dataset("csv_table")
    entry["crs_native"] = "none"
    entry["updated"] = date(2026, 10, 1)
    ledger["datasets"]["source"] = entry
    code, output = run_check(ledger, capsys)
    assert code == 0, output
    assert "WARN" not in output
    assert "2026-10-01" in datalog.SOURCES.read_text(encoding="utf-8")


@pytest.mark.parametrize("field,message", [
    ("stem", "실물 경로"),
    ("encoding", "encoding 선언이 없다"),
])
def test_source_path_and_text_encoding_guards_are_not_bypassed(ledger, capsys, field, message):
    entry = dataset("csv_points")
    del entry[field]
    ledger["datasets"]["source"] = entry
    code, output = run_check(ledger, capsys)
    assert code == 1
    assert "FAIL [source]" in output
    assert message in output


def test_ledger_warnings_do_not_become_failures(ledger, capsys):
    ledger["datasets"]["source"]["updated"] = "2026"
    code, output = run_check(ledger, capsys)
    assert code == 0
    assert "WARN [source]" in output
    assert "YYYY-MM-DD" in output
    assert output.rstrip().endswith("OK")


@pytest.mark.parametrize("field", ["produced_by", "inputs", "what"])
def test_output_required_metadata_is_not_weakened(ledger, capsys, field):
    del ledger["outputs"]["result"][field]
    code, output = run_check(ledger, capsys)
    assert code == 1
    assert f"outputs.result 에 {field} 없음" in output


def test_empty_consumers_is_explicit_but_absent_consumers_is_an_error(ledger, capsys):
    ledger["outputs"]["result"]["consumers"] = []
    code, output = run_check(ledger, capsys)
    assert code == 0
    assert "아직 소비자가 없다" in output
    del ledger["outputs"]["result"]["consumers"]
    code, output = run_check(ledger, capsys)
    assert code == 1
    assert "outputs.result 에 consumers 키 없음" in output


def test_empty_inputs_need_an_explicit_external_source(ledger, capsys):
    """사람이 저장소 밖 원천에서 옮겨 적은 산출물은 inputs 가 비지만, 그 원천을 적어야 한다."""
    ledger["outputs"]["result"]["inputs"] = []
    code, output = run_check(ledger, capsys)
    assert code == 1
    assert "outputs.result 에 inputs 없음" in output
    assert "external_source" in output

    ledger["outputs"]["result"]["external_source"] = "관리카드 PDF (저장소 밖)"
    code, output = run_check(ledger, capsys)
    assert code == 0
    assert "외부 수동 원천(관리카드 PDF (저장소 밖))이라 inputs 가 비어 있다" in output

    ledger["outputs"]["result"]["external_source"] = "   "
    code, output = run_check(ledger, capsys)
    assert code == 1
    assert "outputs.result 에 inputs 없음" in output

    del ledger["outputs"]["result"]["inputs"]
    code, output = run_check(ledger, capsys)
    assert code == 1, "external_source 가 있어도 inputs 키 자체는 있어야 한다"
    assert "outputs.result 에 inputs 없음" in output


def test_output_inputs_can_reference_sources_and_declared_outputs(ledger, capsys):
    ledger["outputs"]["derived"] = {
        **ledger["outputs"]["result"], "inputs": ["source", "result"], "path": "derived.csv",
    }
    (datalog.ROOT / "derived.csv").write_text("value\n2\n", encoding="utf-8")
    code, output = run_check(ledger, capsys)
    assert code == 0, output
    ledger["outputs"]["derived"]["inputs"].append("missing-source")
    code, output = run_check(ledger, capsys)
    assert code == 1
    assert "derived.inputs 의 'missing-source' 가 대장에 없다" in output


def test_missing_declared_output_still_fails(ledger, capsys):
    ledger["outputs"]["result"]["path"] = "missing.csv"
    code, output = run_check(ledger, capsys)
    assert code == 1
    assert "outputs.result.path 없음: missing.csv" in output


@pytest.mark.parametrize("verified", [False, None])
def test_unverified_outputs_warn_without_claiming_validation(ledger, capsys, verified):
    if verified is None:
        del ledger["outputs"]["result"]["verified"]
    else:
        ledger["outputs"]["result"]["verified"] = verified
    code, output = run_check(ledger, capsys)
    assert code == 0
    assert "미검증 산출물 1: result" in output
    assert "미검증 값을 검증된 값처럼 쓰지 마라" in output


@pytest.mark.parametrize("invalid", [False, True])
def test_check_never_changes_the_ledger_or_input_output_files(ledger, capsys, invalid):
    if invalid:
        ledger["outputs"]["result"]["inputs"] = ["unknown-source"]
    original = deepcopy(ledger)
    datalog.SOURCES.write_text(yaml.safe_dump(ledger, allow_unicode=True), encoding="utf-8")

    def snapshot():
        return {path.relative_to(datalog.ROOT).as_posix(): (path.read_bytes(), path.stat().st_mtime_ns)
                for path in datalog.ROOT.rglob("*") if path.is_file()}

    before = snapshot()
    with pytest.raises(SystemExit) as raised:
        datalog.cmd_check()
    assert raised.value.code == int(invalid)
    assert snapshot() == before
    assert ledger == original
    assert ("문제" in capsys.readouterr().out) == invalid
