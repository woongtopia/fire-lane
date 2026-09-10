"""파트가 늘어도 브랜치 도식의 노드가 잘리거나 겹치지 않는지 확인한다."""
from __future__ import annotations

import xml.etree.ElementTree as ET

import pytest
import render_figures


@pytest.mark.parametrize("parts", [("gis", "cv", "infra"), ("gis", "cv", "infra", "route")])
def test_branch_nodes_fit_without_overlap(tmp_path, monkeypatch, parts):
    """합성 팀 목록으로 기존 3파트와 새 4파트의 실제 SVG 배치를 검사한다."""
    github = tmp_path / ".github"
    github.mkdir()
    (github / "CODEOWNERS").write_text(
        "".join(f"/src/{part}/ @woongtopia/{part}\n" for part in parts),
        encoding="utf-8",
    )
    monkeypatch.setattr(render_figures, "ROOT", tmp_path)
    monkeypatch.setattr(render_figures, "_rulesets", lambda: [
        ("release", "refs/heads/main", "1"),
        ("trunk", "refs/heads/dev", "0"),
        ("part", "refs/heads/part/**", "0"),
    ])

    svg = ET.fromstring(render_figures.fig_branch())
    ns = {"svg": "http://www.w3.org/2000/svg"}
    labels = {node.text for node in svg.findall("svg:text", ns)}
    for part in parts:
        assert f"part/{part}" in labels
        assert f"feat/{part}-*" in labels

    _, _, width, height = map(float, svg.attrib["viewBox"].split())
    rows = {}
    for rect in svg.findall("svg:rect", ns):
        if "x" not in rect.attrib:  # 배경은 노드가 아니다.
            continue
        x, y, w, h = (float(rect.attrib[key]) for key in ("x", "y", "width", "height"))
        assert 0 <= x < x + w <= width
        assert 0 <= y < y + h <= height
        rows.setdefault(y, []).append((x, x + w))
    assert sorted(map(len, rows.values())) == [1, 1, len(parts), len(parts)]
    for row in rows.values():
        intervals = sorted(row)
        assert all(left[1] < right[0] for left, right in zip(intervals, intervals[1:], strict=False))
