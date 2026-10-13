"""실험용 주정차 점수와 GIS 폭 가정을 외부 연결 없는 HTML로 저장한다.

점수는 도로명 단위이며 존재 확률/구간 관측/통행 판정으로 바꾸지 않는다.
실제 모델 점수 계산과 폭 시나리오 준비는 호출자가 담당한다.
"""

from __future__ import annotations

import json
import math
from pathlib import Path

import pandas as pd


def _finite_or_none(value):
    if value is None or pd.isna(value):
        return None
    number = float(value)
    if not math.isfinite(number):
        raise ValueError("폭 시나리오에 무한대가 있습니다")
    return round(number, 5)


def _make_payload(lookup: pd.DataFrame, scenarios: list[dict], meta: dict) -> dict:
    required = {"road_name", "month", "weekday", "hour", "pu_score", "bag_std"}
    if not required.issubset(lookup.columns) or lookup.empty:
        raise ValueError("점수 조회표의 필수 열 또는 행이 없습니다")
    if lookup.road_name.isna().any() or not lookup.road_name.map(
        lambda value: isinstance(value, str) and bool(value.strip())
    ).all():
        raise ValueError("도로명은 비어 있지 않은 문자열이어야 합니다")
    roads = sorted(lookup.road_name.unique().tolist())
    road_index = {road: index for index, road in enumerate(roads)}
    scores = [[None] * 2016 for _ in roads]
    spreads = [[None] * 2016 for _ in roads]
    columns = ["road_name", "month", "weekday", "hour", "pu_score", "bag_std"]
    for road, month, weekday, hour, score, spread in lookup[columns].itertuples(
        index=False, name=None
    ):
        coordinates = []
        for name, value, low, high in (
            ("month", month, 1, 12), ("weekday", weekday, 0, 6),
            ("hour", hour, 0, 23),
        ):
            number = float(value)
            if not math.isfinite(number) or not number.is_integer() or not low <= number <= high:
                raise ValueError(f"조회표 {name} 범위가 잘못됐습니다")
            coordinates.append(int(number))
        month, weekday, hour = coordinates
        score, spread = float(score), float(spread)
        if not math.isfinite(score) or not 0 <= score <= 1:
            raise ValueError("PU 점수는 유한한 0~1 값이어야 합니다")
        if not math.isfinite(spread) or spread < 0:
            raise ValueError("모델 간 표준편차는 유한한 음수 아닌 값이어야 합니다")
        road_id = road_index[road]
        cell = ((month - 1) * 7 + weekday) * 24 + hour
        if scores[road_id][cell] is not None:
            raise ValueError("도로/월/요일/시간 조회표가 중복됐습니다")
        scores[road_id][cell] = round(score, 5)
        spreads[road_id][cell] = round(spread, 5)
    if any(value is None for row in scores for value in row):
        raise ValueError("도로별 12개월 × 7요일 × 24시간 조회표가 완전하지 않습니다")
    widths = []
    seen = set()
    for scenario in scenarios:
        uid = str(scenario["seg_uid"])
        if not uid or uid in seen:
            raise ValueError("폭 시나리오의 구간 키가 비었거나 중복됐습니다")
        seen.add(uid)
        widths.append({
            "uid": uid,
            "label": str(scenario.get("seg_label") or uid),
            "road": str(scenario["road_name"]),
            "base": _finite_or_none(scenario.get("base_width_m")),
            "source": str(scenario.get("width_src") or "미산출"),
            "verified": bool(scenario.get("width_verified", False)),
            "reason": str(scenario.get("reason") or ""),
        })
    occupancy = float(meta["occupancy_width_m"])
    if not math.isfinite(occupancy) or occupancy <= 0:
        raise ValueError("점유 폭 가정은 0보다 큰 유한한 값이어야 합니다")
    return {
        "roads": roads, "scores": scores, "spreads": spreads,
        "widths": widths, "meta": {
            "train_end": str(meta["train_end"]),
            "positive_events": int(meta["positive_events"]),
            "source_records": int(meta["source_records"]),
            "occupancy_width_m": occupancy,
            "default_date": str(meta.get("default_date", "2026-10-13")),
            "limitations": [str(item) for item in meta.get("limitations", [])],
        },
    }


def write_view(outdir: Path, lookup: pd.DataFrame, scenarios: list[dict], meta: dict) -> Path:
    """완전한 월/요일/시간 조회표를 포함한 standalone HTML 경로를 반환한다."""
    payload = _make_payload(lookup, scenarios, meta)
    serialized = json.dumps(payload, ensure_ascii=False, allow_nan=False, separators=(",", ":"))
    # HTML parser는 application/json도 </script>로 닫으므로 < 자체를 이스케이프한다.
    serialized = serialized.replace("&", "\\u0026").replace("<", "\\u003c").replace(
        ">", "\\u003e"
    ).replace("\u2028", "\\u2028").replace("\u2029", "\\u2029")
    outdir = Path(outdir)
    outdir.mkdir(parents=True, exist_ok=True)
    target = outdir / "presence_explorer.html"
    target.write_text(_HTML.replace("__MODEL_PAYLOAD__", serialized), encoding="utf-8")
    return target


_HTML = r'''<!doctype html>
<html lang="ko">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; connect-src 'none'; img-src data:; base-uri 'none'; form-action 'none'">
<title>동명동 주정차 추정 실험</title>
<style>
:root{color-scheme:light;--ink:#172b42;--muted:#52657a;--line:#d9e3ed;--blue:#245e9c;--pale:#edf4fc;--paper:#fff}
*{box-sizing:border-box}body{margin:0;background:#f5f7fa;color:var(--ink);font:15px/1.65 system-ui,-apple-system,"Malgun Gothic",sans-serif}
main{max-width:1120px;margin:auto;padding:34px 24px 48px}h1,h2,p{margin:0}h1{font-size:clamp(25px,4vw,36px);line-height:1.35;letter-spacing:-.035em;margin:10px 0}h2{font-size:19px;margin-bottom:14px;letter-spacing:-.02em}
.eyebrow{color:var(--blue);font-size:12px;font-weight:750;letter-spacing:.13em}.intro{max-width:780px;color:var(--muted)}
.notice{margin:22px 0;background:var(--pale);border:1px solid #cbdcf0;border-radius:12px;padding:17px 20px}.notice strong{display:block;margin-bottom:4px}.notice p{font-size:14px}
.card{background:var(--paper);border:1px solid var(--line);border-radius:14px;padding:22px}.controls{display:grid;grid-template-columns:1fr 1fr 2fr;gap:16px}
label{display:block;font-size:13px;font-weight:650;margin-bottom:6px}input,select,button{font:inherit}input,select{width:100%;min-width:0;padding:10px 12px;border:1px solid #acbccd;border-radius:8px;background:#fff;color:var(--ink);min-height:46px}
input:focus-visible,select:focus-visible,button:focus-visible,summary:focus-visible{outline:3px solid #6aa2dd;outline-offset:3px}.hint{color:var(--muted);font-size:13px;margin-top:10px}
.grid{display:grid;grid-template-columns:1fr 1fr;gap:18px;margin:18px 0}.metric{display:flex;align-items:baseline;gap:10px;margin:10px 0}.metric b{font-size:42px;line-height:1.2;color:var(--blue);font-variant-numeric:tabular-nums}.metric span{color:var(--muted);font-size:13px}
.selected-road{font-size:21px;font-weight:700;overflow-wrap:anywhere}.small{font-size:13px;color:var(--muted)}.state{margin:16px 0 10px;border-top:1px solid var(--line);padding-top:12px;font-weight:650}.rank-list{list-style:none;padding:0;margin:0}
.rank-list li+li{border-top:1px solid #edf0f4}.rank-button{border:0;background:transparent;width:100%;padding:9px 0;display:grid;grid-template-columns:24px 1fr auto;gap:10px;text-align:left;color:var(--ink);cursor:pointer;align-items:center}
.rank-button:hover{color:var(--blue)}.rank-number{color:var(--muted);font-size:12px}.rank-road{overflow-wrap:anywhere}.rank-score{font-variant-numeric:tabular-nums;color:var(--blue)}.rank-button[aria-current="true"]{font-weight:750}
.width-head{display:flex;align-items:flex-start;justify-content:space-between;gap:18px}.occupancy{width:185px;flex-shrink:0}.table-wrap{overflow:auto;max-height:540px;margin-top:18px;border:1px solid var(--line);border-radius:9px}table{border-collapse:collapse;width:100%;font-size:13px}th,td{text-align:left;padding:11px 12px;border-bottom:1px solid #e8edf3;vertical-align:top}th{position:sticky;top:0;background:#edf3fa;color:#374f68;white-space:nowrap;font-size:12px;z-index:1}td:nth-child(n+2){font-variant-numeric:tabular-nums;white-space:nowrap}td:first-child{min-width:150px;max-width:260px;overflow-wrap:anywhere}tr:last-child td{border-bottom:0}td small{display:block;color:var(--muted);white-space:normal;font-size:11px}code{font-size:10px;overflow-wrap:anywhere;color:var(--muted)}.exceeds{font-size:11px;color:#536075;display:block;white-space:normal}
.error{color:#6c3f27;min-height:22px;font-size:13px;margin-top:6px}details{margin-top:18px}summary{cursor:pointer;font-weight:650;padding:5px 0}details ul{padding-left:21px;margin:12px 0}details li+li{margin-top:6px}.footer{margin-top:20px;font-size:12px;color:var(--muted)}
@media(max-width:650px){main{padding:24px 14px 32px}.card{padding:17px}.controls{grid-template-columns:1fr 1fr;gap:12px}.road-control{grid-column:1/-1}.grid{grid-template-columns:1fr}.width-head{display:block}.occupancy{width:100%;margin-top:16px}.notice{padding:15px}.metric b{font-size:36px}th,td{padding:9px}input,select{font-size:16px}}
</style>
</head>
<body><main>
<header><div class="eyebrow">DONGMYEONG · RESEARCH PREVIEW</div><h1>주정차 추정과 도로폭 가정</h1><p class="intro">과거 단속 기록에서 배운 도로명별 점수를 살펴보고, 차량이 있다고 가정했을 때 남는 폭을 비교합니다.</p></header>
<aside class="notice" aria-label="실험의 해석"><strong>점수는 차량 존재 확률이 아닙니다. 현재 차량 유무는 미확인입니다.</strong><p>2022~2024년 기록을 이용한 실험입니다. 도로명 점수가 같아도 개별 구간에 차가 있다는 뜻은 아닙니다. GIS 폭은 실측 검증 전이며, 이 화면은 통행 가능 여부를 판정하지 않습니다.</p></aside>
<section class="card" aria-labelledby="conditions"><h2 id="conditions">조회 조건</h2><div class="controls">
<div><label for="date">날짜 · 월과 요일 반영</label><input id="date" type="date" required></div>
<div><label for="time">시각 · 한 시간 단위</label><input id="time" type="time" value="14:00" step="60" required></div>
<div class="road-control"><label for="road">도로명</label><select id="road"></select></div></div>
<p class="hint">입력한 시각의 ‘시’만 사용합니다. 같은 월·요일·시간이면 연도와 분이 달라도 점수가 같습니다. 실시간 정보가 아닙니다.</p><p id="query-error" class="error" role="alert"></p></section>
<div class="grid"><section class="card" aria-labelledby="score-title"><h2 id="score-title">선택 도로의 추정 점수</h2><div id="score-content" aria-live="polite" aria-atomic="true"><p id="selected-road" class="selected-road"></p><div class="metric"><b id="score">—</b><span>0~1 범위 · 확률 아님</span></div><p id="selected-rank" class="small"></p><p id="spread" class="small"></p><p class="state">현재 존재 여부: 미확인</p><p class="small">점수가 높을수록 이 모델이 학습한 단속 기록의 특성과 가깝습니다. 점수로 ‘있음 / 없음’을 확정하지 않습니다.</p></div></section>
<section class="card" aria-labelledby="ranking-title"><h2 id="ranking-title">이 조건의 상위 5개 도로</h2><ol id="ranking" class="rank-list"></ol><p class="hint">도로명을 누르면 해당 도로를 선택합니다. 낮은 순위도 ‘차량 없음’의 증거가 아닙니다.</p></section></div>
<section class="card" aria-labelledby="width-title"><div class="width-head"><div><h2 id="width-title">선택 도로의 구간별 폭 시나리오</h2><p class="small">현재 상태를 하나로 결정하지 않고 세 가정을 나란히 표시합니다.</p><p id="width-summary" class="hint"></p></div><div class="occupancy"><label for="occupancy">한쪽 점유 폭 가정 (m)</label><input id="occupancy" type="number" min="0.1" step="0.1" required inputmode="decimal"></div></div>
<p class="hint">기본 점유 폭은 기존 GIS 설정의 가정값입니다. 실제 승용차 평균 전폭이나 현장 측정값이 아닙니다. 한쪽·양쪽 모두 도로 가장자리의 평행주차를 가정합니다.</p><p id="width-error" class="error" role="alert"></p>
<div class="table-wrap" tabindex="0" role="region" aria-label="구간별 폭 표, 좁은 화면에서 가로로 이동 가능"><table><thead><tr><th scope="col">구간 · GIS 소스</th><th scope="col">무주차 가정</th><th scope="col">한쪽 주차</th><th scope="col">양쪽 주차</th></tr></thead><tbody id="width-body"></tbody></table></div>
<p class="hint">계산: GIS 최소폭 − 점유 폭 × 주차 면 수. 차감 결과가 음수면 ‘가정 초과’로 표시하고 남은 폭은 산출하지 않습니다. 0m는 차감 결과가 정확히 0일 때만 표시합니다.</p></section>
<details class="card"><summary>자료 범위와 해석의 한계</summary><p id="metadata" class="hint"></p><ul id="limitations"></ul><p class="small">조회표 점수는 소수 다섯 자리로 반올림했습니다. 모델 간 표준편차는 반복 학습 점수의 차이이며, 존재 확률의 신뢰구간이 아닙니다.</p></details>
<p class="footer">외부 지도·API·분석 서버를 호출하지 않는 로컬 보고서입니다. 조회 조건과 점유 폭을 바꿔도 원본 데이터나 모델은 변경되지 않습니다.</p>
<noscript><p class="notice">이 보고서의 조회 기능에는 브라우저 JavaScript가 필요합니다. 외부 연결은 사용하지 않습니다.</p></noscript>
</main><script id="model-data" type="application/json">__MODEL_PAYLOAD__</script>
<script>
"use strict";
const data=JSON.parse(document.getElementById("model-data").textContent);
const el=id=>document.getElementById(id);
const weekdays=["월","화","수","목","금","토","일"];
const number=value=>Number(value).toLocaleString("ko-KR");
function textNode(tag,text,className){const node=document.createElement(tag);node.textContent=text;if(className)node.className=className;return node;}
for(const road of data.roads){const option=document.createElement("option");option.value=road;option.textContent=road;el("road").append(option);}
el("date").value=data.meta.default_date;el("occupancy").value=data.meta.occupancy_width_m;
el("metadata").textContent=`학습 자료 종료: ${data.meta.train_end} · 원천 기록 ${number(data.meta.source_records)}행 · 양성 사건 ${number(data.meta.positive_events)}개 · ${data.roads.length}개 도로. 점유 폭 기본 가정 ${data.meta.occupancy_width_m}m.`;
const fixedLimits=["단속 기록이 없는 시점은 ‘없음’으로 관측한 정답이 아닙니다.","존재 여부의 현장 검증 자료가 없어 현재 차량 유무에 대한 정확도를 확인하지 못했습니다.","점수는 도로명 단위입니다. 같은 점수를 연결한 여러 구간에 차량이 동시에 있다는 뜻이 아닙니다.","과거 기록의 주소와 현재 GIS 구간이 정확히 일치하는지 현장 확인하지 않았습니다."];
for(const limitation of [...new Set([...fixedLimits,...data.meta.limitations])])el("limitations").append(textNode("li",limitation));
function query(){
 const value=el("date").value,time=el("time").value;
 if(!/^\d{4}-\d{2}-\d{2}$/.test(value)||!/^\d{2}:\d{2}/.test(time))return null;
 const date=new Date(value+"T00:00:00Z"),hour=Number(time.slice(0,2));
 if(!Number.isFinite(date.getTime())||hour<0||hour>23)return null;
 const month=date.getUTCMonth()+1,weekday=(date.getUTCDay()+6)%7;
 return {month,weekday,hour,index:((month-1)*7+weekday)*24+hour};
}
function ordered(q){return data.roads.map((road,index)=>({road,index,score:data.scores[index][q.index]})).sort((a,b)=>b.score-a.score||a.road.localeCompare(b.road,"ko"));}
function widthCell(raw){
 const td=document.createElement("td");
 if(raw===null){td.textContent="미산출";return td;}
 if(raw<0){const negative=raw>-.01?raw.toPrecision(2):raw.toFixed(2);td.append(document.createTextNode("가정 초과"),textNode("span",`차감 결과 ${negative}m · 남은 폭 미산출`,"exceeds"));return td;}
 td.append(document.createTextNode(raw>0&&raw<.01?"0.01 m 미만":raw.toFixed(2)+" m"));
 return td;
}
function renderWidths(){
 const occupancy=Number(el("occupancy").value),valid=el("occupancy").value!==""&&Number.isFinite(occupancy)&&occupancy>0;
 el("width-error").textContent=valid?"":"점유 폭은 0보다 큰 숫자로 입력해 주세요.";
 el("width-body").replaceChildren();
 const rows=data.widths.filter(row=>row.road===el("road").value).sort((a,b)=>a.label.localeCompare(b.label,"ko")||a.uid.localeCompare(b.uid));
 const missing=rows.filter(row=>row.base===null).length;
 el("width-summary").textContent=`${rows.length}개 연결 구간 · GIS 폭 미산출 ${missing}개 · 구간별 현재 차량 유무 미확인`;
 if(!valid)return;
 if(rows.length===0){const tr=document.createElement("tr"),td=textNode("td","이 도로명에 연결된 GIS 구간이 없습니다.");td.colSpan=4;tr.append(td);el("width-body").append(tr);return;}
 for(const row of rows){
  const tr=document.createElement("tr"),name=textNode("td",row.label);
  name.append(textNode("small",`${row.source} · ${row.verified?"검증 표시 있음":"실측 미검증"}`),textNode("code",row.uid));
  if(row.base===null)name.append(textNode("small","GIS 기준폭 미산출"));
  tr.append(name,widthCell(row.base),widthCell(row.base===null?null:row.base-occupancy),widthCell(row.base===null?null:row.base-2*occupancy));el("width-body").append(tr);
 }
}
function render(){
 const q=query();el("query-error").textContent=q?"":"유효한 날짜와 시각을 입력해 주세요.";
 if(!q){el("score").textContent="—";el("selected-rank").textContent="조회 조건을 확인해 주세요.";el("spread").textContent="";el("ranking").replaceChildren();renderWidths();return;}
 const ranking=ordered(q),index=data.roads.indexOf(el("road").value),rank=ranking.findIndex(row=>row.index===index)+1;
 el("selected-road").textContent=data.roads[index];el("score").textContent=data.scores[index][q.index].toFixed(5);
 el("selected-rank").textContent=`${q.month}월 · ${weekdays[q.weekday]}요일 · ${String(q.hour).padStart(2,"0")}시: ${data.roads.length}개 도로 중 ${rank}위`;
 el("spread").textContent=`반복 모델 간 점수 표준편차 ${data.spreads[index][q.index].toFixed(5)}`;
 el("ranking").replaceChildren();
 for(const [position,row] of ranking.slice(0,5).entries()){
  const li=document.createElement("li"),button=document.createElement("button");button.type="button";button.className="rank-button";button.setAttribute("aria-current",row.index===index?"true":"false");
  button.setAttribute("aria-label",`${position+1}위 ${row.road}, 점수 ${row.score.toFixed(5)}, 이 도로 선택`);
  button.append(textNode("span",String(position+1),"rank-number"),textNode("span",row.road,"rank-road"),textNode("span",row.score.toFixed(5),"rank-score"));
  button.addEventListener("click",()=>{el("road").value=row.road;render();});li.append(button);el("ranking").append(li);
 }
 renderWidths();
}
const initial=query();if(initial)el("road").value=ordered(initial)[0].road;
for(const id of ["date","time","road"])el(id).addEventListener("change",render);
el("occupancy").addEventListener("input",renderWidths);render();
</script></body></html>
'''
