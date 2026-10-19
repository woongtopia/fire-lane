"""후행 단계의 정상 갱신과 미기록·낡은 파일 복원을 구분한다."""
from __future__ import annotations

import json
from dataclasses import dataclass
from pathlib import Path

import pytest

from firelane import lineage


@dataclass(frozen=True)
class Step:
    name: str
    reads: tuple[Path, ...] = ()
    writes: tuple[Path, ...] = ()
    mutates: tuple[Path, ...] = ()

    @property
    def produces(self):
        return self.writes + self.mutates

    @property
    def consumes(self):
        return self.reads + self.mutates


def expand(paths):
    return list(paths)


@pytest.fixture
def rig(tmp_path):
    path = tmp_path / "fire_station.geojson"
    ingest = Step("ingest", writes=(path,))
    segments = Step("segments", reads=(path,))
    terrain = Step("terrain", mutates=(path,))
    steps = [ingest, segments, terrain]
    path.write_text('{"station":1}', encoding="utf-8")
    lineage.record(tmp_path, tmp_path, ingest, expand)
    lineage.record(tmp_path, tmp_path, segments, expand)
    path.write_text('{"station":1,"z":10}', encoding="utf-8")
    lineage.record(tmp_path, tmp_path, terrain, expand)
    records = lineage.load(tmp_path)
    for index, step in enumerate(steps):
        records[step.name]["at"] = f"2026-10-19T10:00:0{index}+09:00"

    class Rig:
        def save(self):
            (tmp_path / lineage.LINEAGE).write_text(json.dumps(records), encoding="utf-8")

        def verify(self, fresh=()):
            self.save()
            lineage.verify(tmp_path, tmp_path, segments, expand, steps, fresh=set(fresh))

    value = Rig()
    value.path, value.steps, value.records = path, steps, records
    return value


def test_segments_accepts_only_last_recorded_terrain_output(rig, capsys):
    before = rig.path.read_bytes()
    rig.verify()
    assert "후행 갱신 확인 fire_station.geojson ← terrain 마지막 산출물" in capsys.readouterr().out
    assert rig.path.read_bytes() == before


def test_unrecorded_edit_after_terrain_still_blocks(rig):
    rig.path.write_text('{"station":2,"z":10}', encoding="utf-8")
    with pytest.raises(lineage.LineageError):
        rig.verify()


@pytest.mark.parametrize("missing", ["record", "output", "time"])
def test_missing_terrain_evidence_cannot_authorize_changed_input(rig, missing):
    if missing == "record":
        del rig.records["terrain"]
    elif missing == "output":
        rig.records["terrain"]["outputs"].clear()
    else:
        del rig.records["terrain"]["at"]
    with pytest.raises(lineage.LineageError):
        rig.verify()


@pytest.mark.parametrize("at", ["invalid", None, "2026-10-19T10:00:02", "2026-10-19T10:00:00+09:00"])
def test_invalid_naive_or_tied_writer_time_blocks(rig, at):
    rig.records["terrain"]["at"] = at
    with pytest.raises(lineage.LineageError):
        rig.verify()


def test_old_terrain_output_cannot_replace_newer_ingest(rig):
    rig.records["ingest"]["at"] = "2026-10-19T10:00:03+09:00"
    with pytest.raises(lineage.LineageError):
        rig.verify()


def test_current_upstream_output_needs_no_terrain_exception(rig, capsys):
    rig.path.write_text('{"station":1}', encoding="utf-8")
    rig.records["ingest"]["at"] = "2026-10-19T10:00:03+09:00"
    rig.verify()
    assert "후행 갱신 확인" not in capsys.readouterr().out


def test_fresh_upstream_continues_existing_pipeline_behavior(rig, capsys):
    rig.path.write_text('{"station":2}', encoding="utf-8")
    rig.records["ingest"]["at"] = "2026-10-19T10:00:03+09:00"
    rig.records["ingest"]["outputs"][rig.path.name] = lineage.fingerprint(rig.path)
    rig.verify(fresh=("ingest",))
    assert "후행 갱신 확인" not in capsys.readouterr().out


def test_later_writes_declaration_is_not_a_mutation(rig):
    rig.steps[-1] = Step("terrain", writes=(rig.path,))
    with pytest.raises(lineage.LineageError):
        rig.verify()


def test_latest_mutator_must_match_not_any_older_matching_record(rig):
    rig.steps.append(Step("other", mutates=(rig.path,)))
    rig.records["other"] = {
        "at": "2026-10-19T10:00:03+09:00",
        "outputs": {rig.path.name: {"kind": "bytes", "sha256": "changed"}},
    }
    with pytest.raises(lineage.LineageError):
        rig.verify()


def test_latest_mutator_with_matching_output_and_timezone_is_accepted(rig, capsys):
    rig.steps.append(Step("other", mutates=(rig.path,)))
    rig.records["other"] = {
        "at": "2026-10-19T01:00:03+00:00",
        "outputs": {rig.path.name: lineage.fingerprint(rig.path)},
    }
    rig.verify()
    assert "← other 마지막 산출물" in capsys.readouterr().out


def test_unknown_latest_writer_time_does_not_fall_back_to_older_match(rig):
    rig.steps.append(Step("other", mutates=(rig.path,)))
    rig.records["other"] = {"outputs": {rig.path.name: lineage.fingerprint(rig.path)}}
    with pytest.raises(lineage.LineageError):
        rig.verify()
