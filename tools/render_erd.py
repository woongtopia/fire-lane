#!/usr/bin/env python3
"""Render the planning ERD from the documented PostgreSQL schema.

    python tools/render_erd.py
    python tools/render_erd.py --check
    python tools/render_erd.py --png --node <node.exe> --sharp-module <sharp path>

The diagram is a readable key/FK overview, not executable DDL. All 20 tables,
displayed columns and 44 FK definitions are checked against the Markdown source.
PNG rendering uses the optional Node sharp package; SVG generation is stdlib-only.

IN    outputs/03_데이터베이스설계서.md
OUT   outputs/ERD.svg · outputs/ERD.png (--png)
PARAM --check · --png · --node · --sharp-module
"""
from __future__ import annotations

import argparse
import html
import re
import subprocess
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
SOURCE = ROOT / "outputs" / "03_데이터베이스설계서.md"
SVG = ROOT / "outputs" / "ERD.svg"
PNG = ROOT / "outputs" / "ERD.png"
W, H = 3280, 2490
CARD_W, CARD_H, TOP, STEP = 730, 352, 246, 376
COLORS = ["#176d83", "#385aa6", "#26795f", "#7b558e"]
NEW = {"analysis_job", "manual_judgment", "road_status", "api_request"}
GROUPS = [
    ("01", "도로와 사진 입력", "기존 GIS ID와 출처를 보존", [
        ("road_node", ["id", "longitude", "latitude"], "도로 연결점 · 좌표 미확인은 NULL"),
        ("road_segment", ["id", "from_node_id", "to_node_id", "length_m", "reference_width_m"], "도로 구간 · 기존 seg_uid 대응 확인"),
        ("camera", ["id", "road_segment_id", "entry_node_id", "kind", "cctv_site_id"], "실제 CCTV / 수동 시점 / 가상 카메라"),
        ("photo", ["id", "road_segment_id", "camera_id", "source_kind", ("object_key", "object_version_id"), ("scenario_id", "scene_version"), "experiment_manifest_key", "storage_status"], "실제·가상 사진 · 파일은 비공개 S3"),
        ("vehicle_profile", ["id", "input_width_m", "width_basis", "source_ref"], "통행 대상 차량 · 제원과 미러 범위 확인"),
    ]),
    ("02", "분석과 독립 폭 평가", "추정값·판정값·정답을 구분", [
        ("analysis_config", ["id", "algorithm_version", "passage_deduction_m", "yellow_upper_m"], "불변 설정 버전 · 차감과 노랑 기준은 별개"),
        ("analysis_job", ["id", "photo_id", "config_id", "vehicle_profile_id", "client_run_id", "input_sequence", "publish_base_version", "status"], "비동기 작업 · 중복 수령과 역순 게시 제어"),
        ("analysis_result", ["id", "analysis_job_id", "photo_id", "config_id", "vehicle_profile_id", "raw_free_width_m", "free_width_m", "publication_status"], "AI 원본 보존 · 작업·차량별 결과 최대 1개"),
        ("analysis_measurement", ["analysis_result_id", "line_no", ("road_px", "free_px"), "reference_width_m", "raw_free_width_m"], "측정선별 환산 근거 · 복합 PK"),
        ("validation_sample", ["id", "photo_id", "analysis_result_id", "measured_free_width_m", "measurement_ref", "method", "dataset_role"], "가상·현실 독립 정답 · 각각 평균 95% 이상"),
    ]),
    ("03", "유효 판단과 경로 조회", "AI 원본과 사람 판단을 분리", [
        ("manual_judgment", ["id", "road_segment_id", "vehicle_profile_id", "based_on_analysis_result_id", "based_on_status_version", "decision", "expires_at", "status"], "사람 판단 · 사유·기한·철회 이력 보존"),
        ("road_status", ["road_segment_id", "vehicle_profile_id", "analysis_result_id", "baseline_photo_id", "active_manual_judgment_id", "version", "latest_input_sequence"], "도로×차량 현재본 · 원본 이력과 별도"),
        ("control_session", ["id", "created_by", "selection_version", "selection_status"], "GIS 관제 세션 · 과거 navigation_session"),
        ("route_query", ["id", "control_session_id", "origin_node_id", "destination_node_id", "vehicle_profile_id", "analysis_request_id", "state_snapshot_key", "road_graph_version"], "같은 상태·차량·그래프 버전의 경로 조회"),
        ("route_candidate", ["id", "query_id", "guidance_end_node_id", "distance_m", "status", "policy_version"], "조회당 단일 우회 후보 · ETA는 후속"),
    ]),
    ("04", "선택·추적·파일 근거", "재현과 재전송을 위한 기록", [
        ("route_segment", ["route_candidate_id", "sequence_no", "road_segment_id", "analysis_result_id", "manual_judgment_id", "road_status_version", "effective_passability"], "후보의 순서 있는 도로 · 복합 PK"),
        ("route_selection", ["control_session_id", "selection_version", "query_id", "route_candidate_id", "selected_at"], "GIS 선택 이력 · 버전 증가를 한 트랜잭션으로"),
        ("processing_event", ["id", "client_run_id", "query_id", "analysis_job_id", "analysis_result_id", "duration_ms", "client_outcome"], "접수 전 실패부터 GIS 표시까지 실행 추적"),
        ("evidence", ["id", "photo_id", "analysis_result_id", "query_id", "object_key", "storage_status"], "사진·결과·경로 근거 · 파일은 비공개 S3"),
        ("api_request", ["actor_id", "operation", "request_key", "request_fingerprint", "resource_id", "state"], "재전송 중복 방지 · resource_id는 일반 FK 아님"),
    ]),
]

# Representative FK lines only; every displayed FK also names its parent table.
# All remaining FK and composite constraints are in the source's section 4.
EDGES = [
    ("road_node", "road_segment", "N"),
    ("road_segment", "camera", "N"),
    ("camera", "photo", "N?"),
    ("photo", "analysis_job", "N"),
    ("analysis_config", "analysis_job", "N"),
    ("analysis_job", "analysis_result", "0..N"),
    ("analysis_result", "analysis_measurement", "N"),
    ("analysis_result", "road_status", "N?"),
    ("manual_judgment", "road_status", "N?"),
    ("control_session", "route_query", "N"),
    ("route_query", "route_candidate", "0..1"),
    ("route_candidate", "route_segment", "N"),
]


def read_schema():
    text = SOURCE.read_text(encoding="utf-8")
    tables = {}
    current = None
    for line in text.splitlines():
        heading = re.match(r"### 3\.\d+ ([a-z_]+) —", line)
        if heading:
            current = heading[1]
            tables[current] = {}
        elif line.startswith("## 4."):
            current = None
        elif current and re.match(r"\| [a-z_]+ \|", line):
            parts = [p.strip() for p in line.strip("|").split("|")]
            if len(parts) == 4:
                tables[current][parts[0]] = (parts[1], parts[2], parts[3])
    fks = []
    pattern = re.compile(r"\| (F\d+) \| ([a-z_]+) \(([^)]+)\) \| ([a-z_]+) \(([^)]+)\) \| ([^|]+) \| (필수|선택) \|")
    for match in pattern.finditer(text):
        number, parent, parent_columns, child, child_columns, cardinality, requirement = match.groups()
        parent_columns = [s.strip() for s in parent_columns.split(",")]
        child_columns = [s.strip() for s in child_columns.split(",")]
        if len(parent_columns) != len(child_columns):
            raise ValueError(f"{number}: mismatched composite FK")
        for table, columns in ((parent, parent_columns), (child, child_columns)):
            if table not in tables or not set(columns) <= tables[table].keys():
                raise ValueError(f"{number}: missing table/column: {table} {columns}")
        fks.append((number, parent, parent_columns, child, child_columns, cardinality.strip(), requirement))
    expected = {name for _, _, _, cards in GROUPS for name, _, _ in cards}
    if set(tables) != expected or len(tables) != 20:
        raise ValueError("Diagram layout must contain exactly the documented 20 tables")
    if [fk[0] for fk in fks] != [f"F{i:02}" for i in range(1, 45)]:
        raise ValueError("Expected FK definitions F01–F44")
    for _, _, _, cards in GROUPS:
        for name, fields, _ in cards:
            for field in fields:
                for key in (field if isinstance(field, tuple) else (field,)):
                    if key not in tables[name]:
                        raise ValueError(f"Diagram references missing {name}.{key}")
    for parent, child, _ in EDGES:
        if not any(fk[1] == parent and fk[3] == child for fk in fks):
            raise ValueError(f"Diagram references nonexistent FK: {parent} -> {child}")
    return tables, fks


def render():
    tables, fks = read_schema()
    parts = [f'<svg xmlns="http://www.w3.org/2000/svg" width="{W}" height="{H}" viewBox="0 0 {W} {H}" role="img" aria-labelledby="title description">',
             '<title id="title">FireLane PostgreSQL 20개 테이블 목표 ERD</title>',
             '<desc id="description">2026-10-08 목표 설계. DDL 및 실행 DB 미구현. 핵심 PK와 FK, 비공개 S3 참조, 실제·가상 독립 평가를 표시한다. 전체 제약은 데이터베이스 설계서 3·4절에 있다.</desc>',
             '<defs><marker id="arrow" markerWidth="8" markerHeight="8" refX="7" refY="4" orient="auto"><path d="M0,0 L8,4 L0,8" fill="#9aabb8"/></marker></defs>',
             '<style>text{font-family:"Malgun Gothic","Noto Sans KR",sans-serif;fill:#193141}.field{font-family:Consolas,"DejaVu Sans Mono",monospace;font-size:21px}.label{font-size:22px;fill:#526b7c}.small{font-size:20px;fill:#607487}</style>',
             f'<rect width="{W}" height="{H}" fill="#f4f7fa"/>']

    def text(x, y, value, size=24, weight=400, fill=None, cls=None):
        attrs = f' x="{x}" y="{y}" font-size="{size}" font-weight="{weight}"'
        if fill:
            attrs += f' style="fill:{fill}"'
        if cls:
            attrs += f' class="{cls}"'
        parts.append(f'<text{attrs}>{html.escape(value)}</text>')

    text(52, 70, "FireLane  데이터 관계도", 46, 700)
    text(54, 112, "PostgreSQL · 20개 테이블 · 핵심 PK / FK · 2026-10-08", 25)
    parts.append('<rect x="2590" y="36" width="636" height="59" rx="14" fill="#fff0d5"/>')
    text(2620, 75, "목표 설계  |  DDL·실행 DB 미구현", 26, 700, "#8c5811")
    text(54, 157, "PK 기본키  ·  FK → 참조 테이블  ·  ? NULL 허용  ·  연결선은 대표 관계(부모 → 자식)  ·  전체 44개 FK는 본문 §4.2", 22)
    text(2130, 157, "녹색 추가 표시: 기존 16개에 더한 4개 테이블", 22, 600, "#26795f")
    positions = {}
    for col, (_, _, _, cards) in enumerate(GROUPS):
        for row, (name, _, _) in enumerate(cards):
            positions[name] = (54 + col * 810, TOP + row * STEP)

    # Lines stay in the spaces between cards. FK column names carry the full
    # relationship; overview lines intentionally omit the remaining cross-links.
    for parent, child, cardinality in EDGES:
        sx, sy = positions[parent]
        dx, dy = positions[child]
        if sx == dx:
            path = f"M {sx + CARD_W / 2} {sy + CARD_H} V {dy}"
            tx, ty = sx + CARD_W / 2 + 14, sy + CARD_H + 18
        else:
            bus = sx + CARD_W + 40
            path = f"M {sx + CARD_W} {sy + 48} H {bus} V {dy + 48} H {dx}"
            tx, ty = bus + 8, dy + 36
        parts.append(f'<path d="{path}" fill="none" stroke="#9aabb8" stroke-width="2.5" marker-end="url(#arrow)"/>')
        text(tx, ty, cardinality, 17, 600, "#758996")

    for col, (number, title, subtitle, cards) in enumerate(GROUPS):
        x = 54 + col * 810
        color = COLORS[col]
        text(x, 204, f"{number}  {title}", 29, 700, color)
        text(x, 232, subtitle, 20, 400, "#607487")
        for row, (name, fields, caption) in enumerate(cards):
            y = TOP + row * STEP
            parts.append(f'<rect x="{x}" y="{y}" width="{CARD_W}" height="{CARD_H}" rx="14" fill="#fff" stroke="#d2dde5" stroke-width="1.5"/>')
            parts.append(f'<path d="M {x + 14} {y} H {x + CARD_W - 14} Q {x + CARD_W} {y} {x + CARD_W} {y + 14} V {y + 70} H {x} V {y + 14} Q {x} {y} {x + 14} {y}" fill="{color}"/>')
            text(x + 20, y + 45, name, 30, 700, "#fff")
            if name in NEW:
                parts.append(f'<rect x="{x + CARD_W - 86}" y="{y + 20}" width="66" height="31" rx="8" fill="#d5f4e5"/>')
                text(x + CARD_W - 73, y + 43, "추가", 20, 700, "#196847")
            text(x + 20, y + 100, caption, 22, 400, "#526b7c")
            for i, field in enumerate(fields):
                if isinstance(field, tuple):
                    value = " · ".join(
                        key + ("?" if tables[name][key][1] == "Y" else "")
                        for key in field
                    )
                else:
                    _, nullable, meaning = tables[name][field]
                    primary = field == "id" or "복합 PK" in meaning or "PRIMARY KEY" in meaning
                    # A composite FK is represented on its leading column;
                    # companion columns are not standalone references to that table.
                    refs = [fk[1] for fk in fks if fk[3] == name and field == fk[4][0]]
                    refs = list(dict.fromkeys(refs))
                    tag = "PK/FK" if primary and refs else "PK" if primary else "FK" if refs else ""
                    tag += "?" if nullable == "Y" else ""
                    value = f"{tag:5} {field}"
                    if refs:
                        value += " → " + ", ".join(refs)
                if len(value) > 60:
                    raise ValueError(f"Field row too long: {name}: {value}")
                text(x + 20, y + 135 + i * 27, value, cls="field")

    footer = 2170
    parts.append(f'<rect x="54" y="{footer}" width="3162" height="138" rx="14" fill="#e9f1f7" stroke="#99adbf" stroke-dasharray="9 6"/>')
    text(76, footer + 39, "비공개 S3  |  PostgreSQL 테이블 밖의 파일 저장소", 28, 700)
    text(76, footer + 77, "photo.object_key / object_version_id · photo.experiment_manifest_key · evidence.object_key · route_query.state_snapshot_key", 23)
    text(76, footer + 113, "파일 키는 DB 외래키가 아닌 객체 참조다. API 권한 확인 · 파일/DB 부분 실패 · 보관/파기 상태 · 백업 복구를 함께 관리한다.", 23)
    text(54, 2353, "평가: 가상 폭 평균 ≥95% / 현실 폭 평균 ≥95% / 3D 경로 성공률 ≥95% — 자료와 분모를 각각 분리", 26, 700)
    text(54, 2395, "폭 일치율 = 100 − |차감 전 AI 폭 − 독립 정답 폭| ÷ 독립 정답 폭 × 100  ·  ±30cm 통과율 아님  ·  추가 학습 없음", 24)
    text(54, 2437, "실제/가상 고정 데이터셋 분리 · simulation이면 시나리오/장면/manifest 필수 · 미산출은 NULL+사유 · 세부 열/복합 FK/제약은 03 §3·4", 23)
    parts.append("</svg>\n")
    return "\n".join(parts)


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--check", action="store_true", help="check source and saved SVG without editing")
    parser.add_argument("--png", action="store_true", help="also render PNG using Node sharp")
    parser.add_argument("--node", default="node", help="Node executable")
    parser.add_argument("--sharp-module", default="sharp", help="sharp module name or absolute package path")
    args = parser.parse_args()
    svg = render()
    if args.check:
        if not SVG.exists() or SVG.read_text(encoding="utf-8") != svg:
            raise SystemExit("ERD.svg differs from source; run tools/render_erd.py")
        print("ERD: 20 tables, displayed columns, 44 FK definitions and saved SVG agree")
        return
    SVG.write_text(svg, encoding="utf-8", newline="\n")
    if args.png:
        js = "require(process.argv[1])(process.argv[2]).png().toFile(process.argv[3]).catch(e=>{console.error(e);process.exit(1)})"
        subprocess.run([args.node, "-e", js, args.sharp_module, str(SVG), str(PNG)], check=True)
    print(f"Wrote {SVG.name}" + (f" and {PNG.name}" if args.png else ""))


if __name__ == "__main__":
    main()
