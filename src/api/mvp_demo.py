"""로컬 MVP 진입점 — 사진 대신 폭 하나를 받아 우회를 보여준다.

    uv run python -m api.mvp_demo --seg-uid DM-192402-284287-JFYG --width 1.8

무엇을 하는가

    ① `web/data/` 로 통행 그래프를 만든다            api.route.graph
    ② 관측 하나를 ⑥ 차량별 판정에 넣는다             api.decision.judge
    ③ blocked 면 그 구간을 빼고 경로를 다시 낸다      api.route.detour
    ④ 원경로·우회경로·판정 근거를 한 장으로 낸다      api.demo.render

CV는 아직 붙지 않았다. 사진·프레임을 받지 않고 수동 입력으로 연결을
시연한다. 자유입력 무효 사유는 공통 계약에서 제한된 코드로 바꾼다.
실측·개인정보 처리 전환(PLAN #84)의 완료 증거가 아니다.

★ 출발지는 119안전센터다. 기본값이 대인인 이유는 **지산이 통행 불가
  415구간을 빼면 3노드짜리 섬에 갇히기 때문이다**. 대인은 최대 성분
  (587노드)에 그대로 붙는다. 섬이면 최대 성분으로 옮겨 시연하되 **옮겼다는
  사실과 거리를 남긴다**(지산 125m). 덮지 않고 드러낸다.

  ★ 2026-09-10 정정. 종전에는 대인도 2노드 섬으로 나왔는데 그것은 데이터가
    아니라 격자 반올림 접합의 결함이었다(`route/graph.py`). 접합을 고치니
    사라졌다. **"데이터 사실" 이라고 부르기 전에 계산부터 의심할 것.**

IN    web/data/segments.geojson · route_vehicle.json · stations.geojson
      sources.yaml (vehicle_spec)
OUT   <out>/route_before.geojson · route_after.geojson · obstacle.geojson
      <out>/decision.json · demo.html
PARAM --seg-uid · --width · --hard-width · --to · --from · --policy · --out
"""
from __future__ import annotations

import argparse
import json
import tempfile
import unicodedata
from dataclasses import asdict
from datetime import datetime
from pathlib import Path

from api.decision.judge import judge
from api.decision.policy import DEFAULT_POLICY, POLICIES, load_vehicle, load_vehicle_spec
from api.demo import history
from api.demo.render import write_all
from api.obs import clock, log
from api.route import detour as R  # 모듈이다. 함수 detour 와 이름이 겹친다
from api.route.graph import Graph, Node, load, meters
from contracts.decision import Decision, Measurement, finite_number
from contracts.vision import parse_aware_timestamp

_log = log.get_logger("mvp")

ROOT = Path(__file__).resolve().parents[2]
# ★ 시각의 정본은 `api.obs.clock` 이다. KST 를 여기서 다시 정의하지 않는다.


def _stations(data_dir: Path) -> dict[str, tuple[float, float]]:
    """`stations.geojson` 에서 119안전센터를 읽는다.

    ★ 좌표를 상수로 박지 않는다. 정본은 GIS 대장이고 여기는 사본을 읽는
      자리다 — 박아두면 대장이 바뀌어도 이 파일만 옛 좌표로 남는다.
    """
    body = json.loads((data_dir / "stations.geojson").read_text(encoding="utf-8"))
    out: dict[str, tuple[float, float]] = {}
    for feature in body["features"]:
        prop = feature["properties"]
        if prop.get("kind") != "center":
            continue
        name = str(prop.get("소방서 및 안전센터명") or prop.get("name") or "")
        lon, lat = feature["geometry"]["coordinates"][:2]
        out[name] = (float(lon), float(lat))
    if not out:
        raise ValueError(f"{data_dir/'stations.geojson'} 에 119안전센터가 없다.")
    return out


def _pick_station(stations: dict[str, tuple[float, float]], want: str) -> str:
    hits = [n for n in stations if want in n]
    if not hits:
        raise ValueError(f"{want!r} 에 맞는 안전센터가 없다. 있는 것: {list(stations)}")
    return hits[0]


def _farthest(graph: Graph, src: Node, pool: set[Node]) -> tuple[Node, R.Route]:
    """비용이 제일 큰 목적지. 우회가 보이려면 경로가 길어야 한다."""
    best: tuple[Node, R.Route] | None = None
    for node in pool:
        if node == src:
            continue
        path = R.route(graph, src, node)
        if path and (best is None or path.cost > best[1].cost):
            best = (node, path)
    if best is None:
        raise ValueError("출발지에서 갈 수 있는 곳이 없다.")
    return best


def _dst_of(graph: Graph, seg_uid: str, reachable: set[Node]) -> Node:
    edge = graph.edges.get(seg_uid)
    if edge is None:
        raise ValueError(f"목적지 구간 {seg_uid} 가 그래프에 없다.")
    for node in (edge.a, edge.b):
        if node in reachable:
            return node
    raise ValueError(f"목적지 구간 {seg_uid} 는 출발지에서 도달할 수 없다.")


def _pad(text: str, width: int = 8) -> str:
    """콘솔 표의 왼쪽 칸. 한글은 두 칸을 차지하므로 글자 수로 맞추면 어긋난다."""
    used = sum(2 if unicodedata.east_asian_width(c) in "WF" else 1 for c in text)
    return text + " " * max(1, width - used)


def _row(label: str, text: str) -> None:
    log.safe_print(_pad(label) + text)


def _report(graph: Graph, decision: Decision, before: R.Route | None,
            after: R.Route | None, station: str, on_route: bool) -> None:
    """콘솔 보고. 통과·실패·미실행을 섞지 않는다."""
    edge = graph.edges.get(decision.seg_uid)
    line = "─" * 62
    log.safe_print(line)
    _row("관측", f"{decision.seg_uid}  {edge.label if edge else '?'}")
    _row("판정", f"{decision.verdict}  |  {decision.reason}")
    _row("", f"차량 {decision.vehicle_kind} · 소요폭 {decision.required_width_m}m"
             f" · 정책 {decision.policy_ver}")
    log.safe_print(line)
    _row("출발", station)
    if before is None:
        _row("원경로", "없음. 출발지에서 목적지로 가는 길이 없다")
    else:
        _row("원경로", f"{len(before):3d}구간 · {before.length_m:,.0f}m"
                     f" · 비용 {before.cost:,.0f}")
    rerouted = decision.verdict == "blocked" and on_route
    if decision.verdict != "blocked":
        _row("반영", "경로를 바꾸지 않는다. blocked 만 그래프에서 뺀다")
    elif not on_route:
        _row("반영", "이 구간은 원경로 위에 없다. 우회가 일어날 이유가 없다")
    label = "우회" if rerouted else "반영 후"
    if after is None:
        _row(label, "★ 도달 불가. 막힌 길을 빼면 끊긴다")
    else:
        _row(label, f"{len(after):3d}구간 · {after.length_m:,.0f}m"
                    f" · 비용 {after.cost:,.0f}")
        if before is not None:
            _row("차이", f"{after.length_m - before.length_m:+,.0f}m"
                       f" · 비용 {after.cost - before.cost:+,.0f}")
    log.safe_print(line)
    log.safe_print("근거 8종")
    for key, item in decision.evidence.items():
        value = item["value"]
        text = ("(없음) " + str(item["unknown_reason"]) if value is None
                else json.dumps(value, ensure_ascii=False) if isinstance(value, dict)
                else str(value))
        log.safe_print("  " + _pad(key, 16) + text)
    log.safe_print(line)


def _args(argv: list[str] | None) -> argparse.Namespace:
    p = argparse.ArgumentParser(
        prog="api.mvp_demo",
        description="장애물 하나를 넣고 우회 경로가 나오는지 보여준다.")
    saved = p.add_mutually_exclusive_group()
    saved.add_argument("--replay", type=Path, help="저장된 decision.json의 측정만 다시 판정")
    saved.add_argument("--history", type=Path, help="폴더의 저장 결과를 계산 없이 조회")
    p.add_argument("--seg-uid", help="관측한 구간(seg_uid)")
    p.add_argument("--width", type=float,
                   help="유효통행폭(m). 지금 상태로 지나갈 폭")
    p.add_argument("--hard-width", type=float, default=None,
                   help="차량을 제외한 가정 공간의 폭(m). 생략하면 미확인")
    p.add_argument("--at-offset", type=float, default=None, help="병목 위치(m). 생략하면 미확인")
    p.add_argument("--observed-at", default=None, help="관측 시각(ISO 8601 + 오프셋)")
    p.add_argument("--expires-at", default=None, help="유효기한(ISO 8601 + 오프셋). 생략하면 미설정")
    p.add_argument("--sigma", type=float, default=None, help="측정 표준편차(m)")
    p.add_argument("--invalid-reason", default=None,
                   help="측정 무효 사유. 알려진 사유만 코드로 보존하며 자유 원문은 저장하지 않음")
    p.add_argument("--policy", default=DEFAULT_POLICY, choices=sorted(POLICIES))
    p.add_argument("--from", dest="station", default="대인", help="출발 119안전센터")
    p.add_argument("--to", default=None, help="목적지 구간(seg_uid). 생략하면 최장 경로")
    p.add_argument("--data-dir", type=Path, default=ROOT / "web" / "data")
    # ★ 기본 출력은 OS 임시 폴더다. 저장소 안 `.work/` 는 파이프라인의
    #   압축 해제 자리이고 `tools/tidy.py --yes` 가 정리 대상으로 든다 —
    #   보관용으로 부적합하다. 남기려면 --out 을 준다.
    p.add_argument("--out", type=Path, help="새 산출물 폴더. 기본은 실행마다 다른 OS 임시 폴더")
    args = p.parse_args(argv)
    manual = (args.seg_uid, args.width, args.hard_width, args.at_offset,
              args.observed_at, args.expires_at, args.sigma, args.invalid_reason)
    if args.replay or args.history:
        if any(value is not None for value in manual):
            p.error("저장된 기록의 조회·재판정에는 측정 입력을 함께 줄 수 없다.")
    elif args.seg_uid is None or args.width is None:
        p.error("--seg-uid와 --width가 필요하다.")
    return args


def _input(a: argparse.Namespace) -> tuple[Measurement, str | None, str, str | None]:
    if a.replay:
        measurement, expiry, time_source, saved = history.read(a.replay)
        return measurement, expiry, time_source, saved["result_id"]
    observed = a.observed_at if a.observed_at is not None else clock.utc_now_iso()
    parse_aware_timestamp(observed, field_name="--observed-at")
    expiry = a.expires_at
    if expiry is not None:
        parse_aware_timestamp(expiry, field_name="--expires-at")
    if a.hard_width is not None and a.hard_width < a.width:
        raise ValueError("--hard-width가 --width보다 작다. 두 폭을 확인하라.")
    measurement = Measurement(
        seg_uid=a.seg_uid, passable_width_m=a.width,
        passable_width_hard_m=a.hard_width, at_offset_m=a.at_offset,
        observed_at=observed, sigma_m=a.sigma,
        quality_ok=a.invalid_reason is None, invalid_reason=a.invalid_reason,
        source_kind="manual_demo")
    return measurement, expiry, "provided" if a.observed_at else "demo_clock", None


def _run(argv: list[str] | None) -> None:
    a = _args(argv)
    log.configure()
    if a.history:
        for saved in history.list_records(a.history):
            log.safe_print(json.dumps(saved, ensure_ascii=False))
        return
    measurement, expiry, time_source, parent_result_id = _input(a)
    measurement.to_record()  # 식별자·시각 검증. 숫자 오류는 기록 가능한 unknown으로 유지한다.
    spec = load_vehicle_spec()
    vehicle = load_vehicle(spec=spec)
    graph = load(a.data_dir, vehicle_spec=spec)
    # ★ 관측 구간이 그래프에 있는지 **판정 전에** 본다. 종전에는 blocked 일 때만
    #   `apply_obstacle` 이 그래프를 봐서, 오타 난 seg_uid 가 needs_cv 로 끝까지
    #   가 산출물 5개가 멀쩡히 나왔다(2026-09-10 재현). 조용히 넘기지 않는다.
    if measurement.seg_uid not in graph.edges:
        raise ValueError(
            f"관측 구간 {measurement.seg_uid} 가 그래프에 없다.\n"
            "  seg_uid 를 확인하라. seg_id 는 실행마다 번호가 밀린다(MASTER §11).\n"
            "  비용이 없거나 자기루프로 제외된 구간도 여기 걸린다.")
    stations = _stations(a.data_dir)
    name = _pick_station(stations, a.station)
    lon, lat = stations[name]

    # ★ 먼저 제약 없이 붙인다. 통행 불가 구간을 빼고 나면 안전센터 옆
    #   노드가 몇 개짜리 섬일 수 있는데(지산이 그렇다), 처음부터 최대
    #   성분에서만 찾으면 그 사실이 조용히 덮인다. 드러내고 옮긴다.
    src = graph.snap(lon, lat)
    if src is None:
        raise ValueError("출발지를 그래프에 붙이지 못했다.")
    island = ""
    pool = graph.largest_component()
    if src not in pool:
        moved = graph.snap(lon, lat, pool)
        if moved is None:
            raise ValueError("출발지를 연결할 통행 가능 성분이 없다.")
        island = (f"{name} 최근접 노드는 {len(graph.component(src))}개짜리 섬이다. "
                  f"통행 불가 구간을 빼면 거기서는 아무 데도 못 간다. "
                  f"최대 성분({len(pool)}노드)의 노드로 "
                  f"{meters((lon, lat), graph.point[moved]):.0f}m 옮겨 시연한다.")
        _log.warning("%s", island)
        src = moved
    reachable = graph.component(src)
    _log.info("출발 %s · 도달 가능 노드 %d / %d", name, len(reachable), len(graph.adj))

    if a.to:
        dst = _dst_of(graph, a.to, reachable)
        before = R.route(graph, src, dst)
    else:
        dst, before = _farthest(graph, src, reachable)

    policy = POLICIES[a.policy]
    evaluated = clock.utc_now_iso()
    decision = judge(measurement, vehicle, policy, expires_at=expiry,
                     now=datetime.fromisoformat(evaluated.replace("Z", "+00:00")))

    after = R.route(R.apply_obstacle(graph, decision), src, dst)
    on_route = R.on_route(before, measurement.seg_uid)
    _report(graph, decision, before, after, name, on_route)

    edge = graph.edges.get(measurement.seg_uid)
    meta = {
        "seg_label": edge.label if edge else None,
        # ★ 유한하지 않은 폭은 None 으로 낸다. 판정은 unknown 으로 사유를 남기지만
        #   메타에 NaN 이 그대로 실리면 decision.json 쓰기에서 죽어 파일 셋만
        #   남았다(2026-09-10 재현). JSON 에는 NaN 이 없다.
        "passable_width_m": (measurement.passable_width_m
                             if finite_number(measurement.passable_width_m) is not None else None),
        "observed_at": measurement.observed_at,
        "expires_at": expiry,
        "from": name,
        "before": ({"seg_count": len(before), "length_m": before.length_m}
                   if before is not None else None),
        "after": ({"seg_count": len(after), "length_m": after.length_m}
                  if after is not None else None),
        "delta_m": (round(after.length_m - before.length_m, 1)
                    if (before is not None and after is not None) else None),
        "note": ("CV 미연결. 폭은 손으로 넣은 값이고 실측이 아니다. "
                 "차량 제원·오차 계수 미검증(PLAN #90)."
                 + (" 관측 시각은 수동 시연 입력을 받은 시각이다."
                    if time_source == "demo_clock" else "")
                 + (" 유효기한 미설정으로 운영 최신성을 보장하지 않는다."
                    if expiry is None else "")
                 + (" " + island if island else "")),
        "graph": asdict(graph.provenance) if graph.provenance is not None else None,
        **history.context(measurement, vehicle, policy, expires_at=expiry,
                          time_source=time_source, evaluated_at=evaluated,
                          parent_result_id=parent_result_id),
    }
    if a.out is None:
        a.out = Path(tempfile.mkdtemp(prefix="fire-lane-mvp-"))
    elif a.out.exists() and (not a.out.is_dir() or any(a.out.iterdir())):
        raise ValueError("출력 폴더가 비어 있지 않다. 이전 결과를 보존하도록 새 폴더를 지정하라.")
    for path in write_all(a.out, graph, before, after, decision, src, dst, meta):
        log.safe_print(f"  → {path}")
    log.safe_print(f"\n{(a.out / 'demo.html')} 를 브라우저로 열면 지도로 보인다.")


def main(argv: list[str] | None = None) -> None:
    try:
        _run(argv)
    except (ValueError, KeyError, RuntimeError, OSError) as exc:
        log.audit("route.mvp.failed", error=type(exc).__name__)
        # ★ KeyError 는 str() 이 repr 을 돌려줘 따옴표와 `\n` 이 글자로 찍힌다.
        msg = exc.args[0] if isinstance(exc, KeyError) and exc.args else str(exc)
        raise SystemExit(msg) from exc


if __name__ == "__main__":
    main()
