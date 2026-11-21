"""정본 항목이 늘어도 도식이 잘리거나 겹치지 않는지 확인한다."""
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


@pytest.mark.parametrize("include_reviewed_side_road", [False, True])
def test_unknown_reasons_fit_canvas(monkeypatch, include_reviewed_side_road):
    """기존 네 사유와 승인 제외를 더한 다섯 사유의 막대·글자가 모두 들어간다."""
    reasons = {"no_cctv_band": 183, "no_cctv_narrow": 118,
               "no_cctv_single": 13, "no_cctv_thin": 133}
    if include_reviewed_side_road:
        reasons["no_cctv_side_road"] = 1
    monkeypatch.setattr(render_figures, "_golden", lambda: {"unknown_reason": reasons})

    svg = ET.fromstring(render_figures.fig_unknown())
    ns = {"svg": "http://www.w3.org/2000/svg"}
    _, _, width, height = map(float, svg.attrib["viewBox"].split())
    bars = [rect for rect in svg.findall("svg:rect", ns) if "x" in rect.attrib]
    assert len(bars) == len(reasons)
    for rect in bars:
        x, y, w, h = (float(rect.attrib[key]) for key in ("x", "y", "width", "height"))
        assert 0 <= x < x + w <= width
        assert 0 <= y < y + h <= height
    for node in svg.findall("svg:text", ns):
        assert 0 <= float(node.attrib["y"]) <= height
    if include_reviewed_side_road:
        assert "별도 골목" in {node.text for node in svg.findall("svg:text", ns)}


def test_deploy_lists_all_eight_integrated_workflows(tmp_path, monkeypatch):
    """승인·충돌 워크플로를 합친 여덟 항목이 Actions 상자와 화면 안에 들어간다."""
    names = ("contract", "dev-pages", "dev-review-signal", "dev-review",
             "docs", "pages", "pr-conflict", "proposal")
    workflows = tmp_path / ".github/workflows"
    workflows.mkdir(parents=True)
    for name in names:
        (workflows / f"{name}.yml").write_text(f"name: {name}\n", encoding="utf-8")
    (tmp_path / "docker-compose.yml").write_text("services:\n  web:\n  etl:\n", encoding="utf-8")
    monkeypatch.setattr(render_figures, "ROOT", tmp_path)

    svg = ET.fromstring(render_figures.fig_deploy())
    ns = {"svg": "http://www.w3.org/2000/svg"}
    actions = svg.find("svg:rect[@x='20']", ns)
    assert actions is not None
    bottom = float(actions.attrib["y"]) + float(actions.attrib["height"])
    canvas_height = float(svg.attrib["viewBox"].split()[3])
    assert bottom <= canvas_height
    captions = {node.text: node for node in svg.findall("svg:text", ns)}
    for name in names:
        assert name in captions
        assert float(captions[name].attrib["y"]) < bottom
