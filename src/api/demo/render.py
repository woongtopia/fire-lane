"""산출물 조립. GeoJSON 셋 · decision.json · 자립 HTML 한 장을 쓴다.

★ HTML 은 **데이터를 안에 넣어서** 낸다. 파일 하나만 열면 보이고, 서버도
  CDN 도 인터넷도 필요 없다. `fetch` 로 옆 파일을 읽게 하면 `file://` 에서
  CORS 로 막혀 "왜 빈 화면이냐" 로 시연이 끝난다.

★ 지도 타일을 쓰지 않는다. 배경은 이 동네 도로 구간 자체다. 외부 타일은
  이용 조건 확인이 선행이고(AGENTS §7) 이 MVP 에 필요하지도 않다.

IN    src/api/demo/index.html (서식)
OUT   <out>/route_before.geojson · route_after.geojson · obstacle.geojson
      <out>/decision.json · demo.html
PARAM 없음
"""
from __future__ import annotations

import json
from dataclasses import asdict
from pathlib import Path

from api.obs import log
from api.route.detour import Route
from api.route.graph import Graph
from contracts.decision import Decision

_log = log.get_logger("demo")

TEMPLATE = Path(__file__).with_name("index.html")
MARK = "/*__FIRE_LANE_DATA__*/"


def _coords(graph: Graph, route: Route) -> list[list[list[float]]]:
    """경로를 구간별 좌표열로. 이어붙이지 않는다 — 구간 경계가 보여야 한다."""
    return [[[round(x, 6), round(y, 6)] for x, y in graph.edges[u].coords]
            for u in route.seg_uids]


def route_feature(graph: Graph, route: Route | None, props: dict) -> dict:
    """경로 하나를 MultiLineString Feature 로."""
    lines = _coords(graph, route) if route is not None else []
    return {
        "type": "Feature",
        "properties": {
            **props,
            # ★ 경로가 없는 것(None)과 길이 0 인 경로는 다르다. 뒤섞으면
            #   출발지 == 목적지가 "도달 불가" 로 보인다(2026-09-10).
            "reachable": route is not None,
            "seg_count": len(route) if route is not None else None,
            "length_m": route.length_m if route is not None else None,
            "cost": route.cost if route is not None else None,
            "seg_uids": list(route.seg_uids) if route is not None else [],
        },
        "geometry": ({"type": "MultiLineString", "coordinates": lines}
                     if route is not None else None),
    }


def _obstacle_feature(graph: Graph, decision: Decision) -> dict:
    edge = graph.edges.get(decision.seg_uid)
    coords = [[round(x, 6), round(y, 6)] for x, y in edge.coords] if edge else []
    return {
        "type": "Feature",
        "properties": {
            "seg_uid": decision.seg_uid,
            "seg_label": edge.label if edge else None,
            "verdict": decision.verdict,
            "reason": decision.reason,
            "pass_line_m": decision.pass_line_m,
        },
        "geometry": {"type": "LineString", "coordinates": coords} if coords else None,
    }


def _fc(features: list[dict]) -> dict:
    return {"type": "FeatureCollection", "features": features}


# ★ `<script>` 안에 JSON 을 넣을 때 그냥 넣으면 안 된다. 값에 `</script>` 가
#   들어 있으면 브라우저가 **문자열이 아니라 태그로** 읽어 스크립트를 거기서
#   끊는다. 그 뒤는 임의 스크립트가 된다. 입력이 사람 손으로 들어오는
#   `--invalid-reason` 하나만으로도 성립한다(2026-09-10 확인).
#   JSON 문법을 지키면서 막는 방법은 `\uXXXX` 이스케이프다 - 파서가
#   되돌려 읽으므로 값은 그대로다.
_HTML_UNSAFE = {"<": "\\u003c", ">": "\\u003e", "&": "\\u0026",
                " ": "\\u2028", " ": "\\u2029"}


def to_script_json(value) -> str:
    """`<script>` 안에 넣어도 안전한 JSON 문자열."""
    text = json.dumps(value, ensure_ascii=False, separators=(",", ":"), allow_nan=False)
    for char, escaped in _HTML_UNSAFE.items():
        text = text.replace(char, escaped)
    return text


def _page_data(graph: Graph, before: Route | None, after: Route | None,
               decision: Decision, src, dst, meta: dict) -> dict:
    """HTML 한 장이 그리는 데 필요한 최소 데이터."""
    background = [
        {"c": [[round(x, 5), round(y, 5)] for x, y in e.coords],
         "p": 1 if e.passable else 0}
        for e in graph.edges.values()
    ]
    return {
        "background": background,
        "before": _coords(graph, before) if before is not None else [],
        "after": _coords(graph, after) if after is not None else [],
        "obstacle": ([[round(x, 6), round(y, 6)]
                      for x, y in graph.edges[decision.seg_uid].coords]
                     if decision.seg_uid in graph.edges else []),
        "src": list(graph.point[src]),
        "dst": list(graph.point[dst]),
        "decision": asdict(decision),
        "meta": meta,
    }


def write_all(out_dir: Path, graph: Graph, before: Route | None, after: Route | None,
              decision: Decision, src, dst, meta: dict) -> list[Path]:
    """산출물 전부. 쓴 파일 목록을 돌려준다.

    ★ `log.step` 으로 감싼다. 파일 다섯을 차례로 쓰므로 도중에 죽으면 일부만
      남는데, 종전에는 성공했을 때만 기록해 "셋만 쓰고 죽었다" 는 사실이
      어디에도 남지 않았다(2026-09-10 재현). 실패도 기록이다.
    """
    written: list[Path] = []

    try:
        return _write_all(out_dir, graph, before, after, decision, src, dst, meta, written)
    except Exception as exc:
        log.audit("route.demo.failed", files=len(written), error=type(exc).__name__,
                  verdict=decision.verdict, seg_uid=decision.seg_uid)
        raise


def _write_all(out_dir: Path, graph: Graph, before: Route | None, after: Route | None,
               decision: Decision, src, dst, meta: dict, written: list[Path]) -> list[Path]:
    with log.step(_log, "산출물 쓰기", error_detail=False,
                  verdict=decision.verdict, seg_uid=decision.seg_uid) as done:
        out_dir.mkdir(parents=True, exist_ok=True)
        files = {
            "route_before.geojson": _fc([route_feature(
                graph, before, {"name": "원경로", "role": "before"})]),
            "route_after.geojson": _fc([route_feature(
                graph, after, {"name": "판정 반영 경로", "role": "after"})]),
            "obstacle.geojson": _fc([_obstacle_feature(graph, decision)]),
            "decision.json": {**asdict(decision), "meta": meta},
        }
        for name, body in files.items():
            path = out_dir / name
            path.write_text(
                json.dumps(body, ensure_ascii=False, indent=1, allow_nan=False) + "\n",
                encoding="utf-8", newline="\n")
            written.append(path)

        if not TEMPLATE.exists():
            raise FileNotFoundError(f"{TEMPLATE} 서식이 없다.")
        template = TEMPLATE.read_text(encoding="utf-8")
        if MARK not in template:
            raise ValueError(f"{TEMPLATE} 에 주입 자리 {MARK} 가 없다.")
        data = _page_data(graph, before, after, decision, src, dst, meta)
        page = out_dir / "demo.html"
        page.write_text(template.replace(MARK, to_script_json(data)),
                        encoding="utf-8", newline="\n")
        written.append(page)
        done["files"] = len(written)

    log.audit("route.demo.written", files=len(written),
              verdict=decision.verdict, seg_uid=decision.seg_uid)
    return written
