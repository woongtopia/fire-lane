"""로컬 화면이 판정·결측을 정직하게 표시하고 출력 실패를 기록하는지 본다."""
from __future__ import annotations

import json
import logging
import re
import shutil
import subprocess
from pathlib import Path

import pytest

from api.demo import render
from api.obs import log
from api.route.graph import Edge, Graph
from contracts.decision import Decision

SEG = "DM-000000-000000-TEST"


def _input(verdict="unknown"):
    """산출물 조립 검사용 합성 도로 한 구간이다. 실제 측정 결과가 아니다."""
    points = {0: (126.9, 35.15), 1: (126.901, 35.151)}
    edge = Edge(SEG, 0, 1, 10.0, 10.0, "합성 구간", "clear", True,
                tuple(points.values()))
    graph = Graph({SEG: edge}, {0: [edge], 1: [edge]}, points)
    decision = Decision(verdict, "합성 검사", SEG, "test", "시험차", None, None, None,
                        {"관측": {"value": {"at_offset_m": None},
                                  "unknown_reason": "병목 위치를 측정하지 않았다"}})
    return graph, decision


def _write(out: Path, verdict="unknown"):
    graph, decision = _input(verdict)
    return render.write_all(out, graph, None, None, decision, 0, 1,
                            {"note": "합성 입력. 실측 아님"})


def test_outputs_are_utf8_lf_and_script_is_complete(tmp_path):
    paths = _write(tmp_path / "out")
    assert len(paths) == 5
    for path in paths:
        data = path.read_bytes()
        assert b"\r\n" not in data and not data.startswith(b"\xef\xbb\xbf")
        data.decode("utf-8")
    html = paths[-1].read_text(encoding="utf-8")
    assert render.MARK not in html
    assert "합성 입력. 실측 아님" in html


@pytest.mark.parametrize("failure,completed", [("mkdir", 0), ("template", 4)])
def test_output_failures_are_audited_without_private_error_details(
        tmp_path, monkeypatch, caplog, failure, completed):
    out = tmp_path / "out"
    if failure == "mkdir":
        def fail(*args, **kwargs):
            raise PermissionError("SYNTHETIC_PRIVATE_PATH")

        monkeypatch.setattr(Path, "mkdir", fail)
    else:
        monkeypatch.setattr(render, "TEMPLATE", tmp_path / "SYNTHETIC_PRIVATE_PATH")
    # pytest가 비전파 로거에도 캡처를 붙인다. 도중에 전파를 켜면 부모에서 중복 수집된다.
    with caplog.at_level(logging.INFO, logger=log.ROOT_LOGGER), pytest.raises(OSError):
        _write(out)
    messages = [record.getMessage() for record in caplog.records]
    assert any("산출물 쓰기 실패" in message for message in messages)
    audit = [message for message in messages if message.startswith("route.demo.failed ")]
    assert len(audit) == 1 and f"files={completed}" in audit[0]
    assert not any("route.demo.written" in message for message in messages)
    assert "SYNTHETIC_PRIVATE_PATH" not in "\n".join(messages)


NODE_DOM = r"""
const vm = require('node:vm');
const script = JSON.parse(require('node:fs').readFileSync(0, 'utf8'));
class Element {
  constructor() { this.children = []; this.attrs = {}; this.style = {}; }
  setAttribute(name, value) { this.attrs[name] = value; }
  appendChild(child) { this.children.push(child); }
  addEventListener() {}
}
const elements = {};
const document = {
  getElementById(id) { return elements[id] ||= new Element(); },
  createElementNS() { return new Element(); },
};
vm.runInNewContext(script, {document});
function all(element) { return [element, ...element.children.flatMap(all)]; }
const observed = all(elements.svg).find(x => x.attrs['aria-label']);
process.stdout.write(JSON.stringify({
  color: observed.attrs.stroke, evidence: elements.evidence.innerHTML,
  verdict: elements.verdict.textContent,
}));
"""


@pytest.mark.parametrize("verdict,color", [
    ("blocked", "var(--blocked)"), ("clear", "var(--clear)"),
    ("needs_cv", "var(--needs-cv)"), ("unknown", "var(--unknown)"),
])
def test_generated_page_uses_verdict_color_and_explains_missing_evidence(
        tmp_path, verdict, color):
    node = shutil.which("node")
    if node is None:
        pytest.skip("Node.js가 없어 생성 HTML의 JavaScript 실행을 확인할 수 없다")
    paths = _write(tmp_path / "out", verdict)
    html = paths[-1].read_text(encoding="utf-8")
    script = re.search(r"<script>(.*?)</script>", html, re.S).group(1)
    result = subprocess.run([node, "-e", NODE_DOM], input=json.dumps(script),
                            capture_output=True, text=True, encoding="utf-8", check=True)
    page = json.loads(result.stdout)
    assert page["verdict"] == verdict and page["color"] == color
    assert "미확인" in page["evidence"]
    assert "병목 위치를 측정하지 않았다" in page["evidence"]
    assert "null" not in page["evidence"]
