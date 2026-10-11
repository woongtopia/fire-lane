"""파트가 늘어도 브랜치 도식의 노드가 잘리거나 겹치지 않는지 확인한다."""
from __future__ import annotations

import xml.etree.ElementTree as ET

import pytest
import render_erd
import render_figures
import render_system_architecture
import render_workflow


@pytest.mark.parametrize("parts", [("nav", "roi", "3d", "infra"), ("gis", "cv", "infra", "route")])
def test_branch_nodes_fit_without_overlap(tmp_path, monkeypatch, parts):
    """합성 팀 목록으로 현재 네 파트와 다른 네 파트의 실제 SVG 배치를 검사한다."""
    docs = tmp_path / "docs"
    docs.mkdir()
    (docs / "MASTER.md").write_text(
        "".join(f"   ├ part/{part} ── 담당\n" for part in parts), encoding="utf-8",
    )
    monkeypatch.setattr(render_figures, "ROOT", tmp_path)
    monkeypatch.setattr(render_figures, "_rulesets", lambda: [
        ("release", "refs/heads/main", "1"),
        ("trunk", "refs/heads/dev", "0"),
        ("part", "refs/heads/part/**", "0"),
        *[(f"{part}-owner", f"refs/heads/part/{part}", "0") for part in parts],
    ])

    svg = ET.fromstring(render_figures.fig_branch())
    ns = {"svg": "http://www.w3.org/2000/svg"}
    labels = {node.text for node in svg.findall("svg:text", ns)}
    for part in parts:
        assert f"part/{part}" in labels
        assert f"feat/{part}-*" in labels

    assert "담당자만 직접 push · CI 알림" in labels
    assert "PR · 승인 0" not in labels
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


def test_workflow_branch_tree_keeps_digit_in_3d():
    """3d를 정규식에서 잘라내지 않고 네 파트 모두 계층 카드로 표시한다."""
    parts = ("nav", "roi", "3d", "infra")
    tree = "main ── 배포\n   dev ── 통합\n" + "\n".join(
        f"      ├ part/{part} ── 담당" for part in parts)
    rendered = render_workflow.as_tree(tree)
    assert rendered.startswith('<div class="tree">')
    for part in parts:
        assert f'<span class="tname">part/{part}</span>' in rendered


@pytest.mark.parametrize("generator, output", [
    (render_erd, render_erd.SVG),
    (render_system_architecture, render_system_architecture.OUTPUT),
])
def test_planning_svg_matches_documented_source(generator, output):
    """기획 도식을 실제로 재생성해 문서·생성기와 저장 SVG의 차이를 잡는다."""
    expected = generator.render()
    ET.fromstring(expected)
    assert output.read_text(encoding="utf-8") == expected, (
        f"{output.name} is stale; regenerate the planning diagram"
    )
