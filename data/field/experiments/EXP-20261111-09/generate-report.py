"""Write the human report only from a completed, independently checked EXP09 summary.

No model execution, metric recalculation, source changes or expected-value updates.
Only EXP09/report.md is written; all local links are relative to that report.
"""
from __future__ import annotations

import argparse
import hashlib
import json
import os
import re
from pathlib import Path
from statistics import mean
from urllib.parse import quote

HERE = Path(__file__).resolve().parent
REPO = HERE.parents[3]
PRIMARY = ("F1080", "C810", "C540")
METRICS = ("iou", "precision", "recall")
LABELS = {"shadows": "그림자", "walls": "흰벽", "manholes": "맨홀"}
TITLES = {"F1080": "전체 1080 입력 · 전체 1080 채점", "C810": "아래 810 입력 · 아래 810 채점",
          "C540": "아래 540 입력 · 아래 540 채점"}


def read(path):
    return json.loads(Path(path).read_text(encoding="utf-8"))


def require(ok, message):
    if not ok:
        raise ValueError(message)


def sha(path):
    return hashlib.sha256(Path(path).read_bytes()).hexdigest()


def relative(path):
    path = Path(path).resolve()
    require(path.is_file(), f"Missing report evidence: {path}")
    return quote(Path(os.path.relpath(path, HERE)).as_posix(), safe="/.-_")


def link(label, path):
    return f"[{label}]({relative(path)})"


def picture(label, path):
    return f"![{label}]({relative(path)})"


def percent(value):
    return "정의 불가" if value is None else f"{value * 100:.2f}%"


def pp(value):
    return "정의 불가" if value is None else f"{value:+.2f}"


def triple(values):
    return " / ".join(percent(values[key]) for key in METRICS)


def switch(value):
    return "ON" if value else "OFF"


def fixed_title(values):
    return " · ".join(LABELS[key] + " " + switch(value) for key, value in values.items())


def make_report(summary_path):
    report = read(summary_path)
    audit = read(HERE / "independent-review.json")
    capture_review = read(HERE / "capture-condition-review.json")
    issues = read(HERE / "github-issues.json")
    require(report.get("status") == "EVALUATED", "Final EVALUATED summary required")
    require(audit.get("status") == "PASS" and audit.get("exit_code") == 0,
            "Completed independent metric review required")
    require(audit["root_summary"]["sha256"] == sha(summary_path), "Independent review is for a different summary")
    require(capture_review["status"] == "PASS", "Capture condition review must pass")
    require(audit.get("metric_row_count") == 240 and audit.get("prediction_payload_count") == 120
            and audit.get("new_successful_inference_runs") == 80 and audit.get("reused_successful_inference_runs") == 40,
            "Expected 240 metrics / 120 predictions / 80 new + 40 reused inference results")
    require(capture_review["new_capture_count"] == 20 and capture_review["reused_capture_count"] == 20,
            "Expected 20 new and 20 reused captures")
    catalog = report["condition_catalog"]
    require(len(catalog) == len(report["conditions"]) == 8, "Eight condition results required")
    require(report["validation"]["metric_row_count"] == 240, "Incomplete metric summary")
    require(all(len(report["factor_comparisons"][factor]) == 4 for factor in LABELS), "Four pairs per factor required")
    for condition in catalog:
        result = report["conditions"][condition["id"]]
        require(len(result["rows"]) == 5, "Five photos per condition required")
        for method in report["methods"]:
            require(all(result["aggregates"][method]["macro"]["valid_photo_counts"][key] == 5 for key in METRICS),
                    "This report assumes five valid values per metric")
    for figure in report["figures"]:
        require(sha(summary_path.parent / figure["file"]) == figure["sha256"], "Figure hash mismatch")
    product = read(HERE / "product-before.json")
    for name, expected in product["source_sha256"].items():
        require(sha(REPO / name) == expected, f"Product source differs from pre-experiment state: {name}")
    for filename, count in (("crop-810-tests-attempt-03.log", 6), ("runner-tests-attempt-01.log", 5)):
        content = (HERE / filename).read_text(encoding="utf-8")
        require(re.search(rf"Ran {count} tests", content) and re.search(r"\nOK\s*$", content),
                f"Expected passing test log: {filename}")

    results = report["conditions"]
    figure_dir = summary_path.parent
    ids = {item["id"]: f"조건 {index + 1}" for index, item in enumerate(catalog)}
    representative_id = next(item["id"] for item in catalog
                             if not item["shadows"] and item["walls"] and item["manholes"])
    representative = next(row for row in results[representative_id]["rows"] if row["camera"] == "GCTV100-2")
    example = representative["C810"]
    tp, fp, fn = (example[key] for key in ("true_positive", "false_positive", "false_negative"))
    same810_iou_deltas = [results[item["id"]]["same_region_macro_delta_percentage_points"]
                         ["same_810_full_to_crop810"]["iou"] for item in catalog]
    wall_common_decreases = sum(pair["common_road_recall"][method]["white_walls"]["macro_recall"]
                                < pair["common_road_recall"][method]["no_wall"]["macro_recall"]
                                for pair in report["factor_comparisons"]["walls"] for method in PRIMARY)
    manhole540_decreases = sum(pair["own_GT_macro_delta_percentage_points"]["C540"]["iou"] < 0
                               for pair in report["factor_comparisons"]["manholes"])
    lines = [
        "# EXP-20261111-09 도로 인식 비교 결과",
        "",
        "**그림자·흰벽·맨홀의 8가지 조합을 모두 비교했습니다.** 각 조합에서 전체 1080픽셀, 아래 810픽셀, 아래 540픽셀을 AI에 넣었습니다. 촬영 40장과 조건별 예측 기록 120개로 영역별 지표 240개를 계산했고 독립 검산을 통과했습니다. 같은 5곳을 반복한 자료이며 독립 표본 120개가 아닙니다. 일부 조건에서는 잘린 RGB가 완전히 같을 수도 있습니다.",
        "",
        "주표는 사용자가 요청한 각 입력의 전체 결과입니다. **1080·810·540의 채점 영역이 서로 다르므로 주표의 수치 차이를 그대로 ‘같은 도로에서 정확도가 오른 폭’이라고 읽지 않습니다.** 같은 영역으로 맞춘 보조비교를 함께 제공합니다. 이번 결과는 기존 합성 튜닝 5시점의 관찰이며 사전에 정한 품질 합격선은 없습니다.",
        "",
        f"- 같은 아래810 영역으로 채점하면, 810 입력은 전체 입력보다 8조건 중 {sum(d < 0 for d in same810_iou_deltas)}조건에서 IoU가 낮았습니다. 차이는 {pp(min(same810_iou_deltas))}~{pp(max(same810_iou_deltas))}%p입니다. 이 자료에서는 자르기가 일괄 개선으로 이어지지 않았습니다.",
        f"- 흰벽을 추가했을 때 공통으로 보이는 도로의 재현율은 네 조건 쌍×세 입력의 {wall_common_decreases}/12개 집계에서 낮아졌습니다. 과검출 감소와 도로 놓침 증가를 함께 봐야 합니다.",
        f"- 맨홀 추가는 아래540 입력에서 네 쌍 중 {manhole540_decreases}쌍의 IoU가 낮아졌습니다. 다른 입력·그림자·벽 조합에서는 효과가 달라 아래 표에 전부 남겼습니다.",
        "",
        "## 1. 무엇을 비교했나요?",
        "",
        "카메라는 GCTV3-1, GCTV2-1, GCTV100-2, GCTV59-2, GCTV93-2입니다. 같은 카메라 위치·방향, GIS 도로 기하, 빈 도로 배치, 맑은 낮 조건을 유지했습니다. 그림자는 투영 그림자 ON/OFF이며 태양 방향·빛의 세기는 유지했습니다. 흰벽은 기존 GIS 폭 6m 미만 도로의 높이 10m 시험 벽이고, 맨홀은 중심선 10m부터 20m 간격·지름 0.7m의 가상 포장 표시입니다. 벽·맨홀 수치는 현장 실측이 아닙니다. 벽 ON은 장면의 해당 폭 도로에 벽을 생성한다는 뜻으로, 모든 사진의 주도로에 벽이 생긴다는 뜻은 아닙니다. GCTV59-2의 주도로는 폭 7.85m여서 그 주도로에는 벽을 생성하지 않습니다.",
        "",
        "| 입력 | 원본에서 쓰는 범위 | 원본 입력 크기 | AI 전처리 | 결과·채점 크기 |",
        "|---|---|---|---|---|",
        "| 전체 1080 | y=0~1079 | 1920×1080 | 512×512 | 1024×576 |",
        "| 아래 810 | y=270~1079 | 1920×810 | 512×512 | 1024×432 |",
        "| 아래 540 | y=540~1079 | 1920×540 | 512×512 | 1024×288 |",
        "",
        "모든 입력은 같은 고정 SegFormer B2 가중치와 CPU 추론을 사용했습니다. 원본의 810행을 그대로 모델 해상도로 처리한 것이 아니라, 세 입력 모두 512×512로 전처리한 뒤 위 크기의 결과로 채점했습니다. 자르는 범위가 달라지면 보이는 문맥·물체의 상대 크기·정사각형 전처리 때의 종횡비 변화도 함께 달라집니다. 새 학습이나 확률 문턱 조절은 하지 않았으며 정답 그림은 AI 입력에 넣지 않았습니다.",
        "",
        picture("같은 원본의 810·540 자르기 위치", figure_dir / "GCTV100-2-original-crop-boundaries.png"),
        "",
        "## 2. 요청한 주비교 — 8가지 조합 × 3가지 입력",
        "",
        "각 값은 5장 각각의 지표를 구한 뒤 똑같은 비중으로 평균한 값(macro)입니다. P는 정밀도, R은 재현율입니다. 5장 모두 유효하며, 전체 픽셀을 합친 pooled 값은 원자료 JSON에서 별도로 확인할 수 있습니다.",
        ""
    ]
    for method in PRIMARY:
        lines += [f"### {TITLES[method]}", "",
                  "| 조건 | 그림자 | 흰벽 | 맨홀 | IoU | 정밀도 P | 재현율 R |",
                  "|---|---|---|---|---:|---:|---:|"]
        for item in catalog:
            value = results[item["id"]]["aggregates"][method]["macro"]
            lines.append("| " + " | ".join([ids[item["id"]], *[switch(item[key]) for key in LABELS],
                                           *[percent(value[key]) for key in METRICS]]) + " |")
        lines.append("")
    lines += [picture("8가지 조건의 주비교 요약표", figure_dir / "all-eight-conditions-primary-table.png"), "",
              "## 3. 같은 영역으로 맞춘 보조비교", "",
              "먼 도로를 잘라 평가 대상에서 없앤 효과와, 같은 도로를 AI가 다르게 읽은 효과를 구분합니다. 아래 표에서는 각 행의 세 열이 모두 원본의 아래 540픽셀이라는 동일 정답을 사용합니다. 각 칸은 **IoU / 정밀도 / 재현율**입니다.", "",
              "| 조건 | 전체 입력의 아래 540만 채점 F540 | 810 입력의 아래 540만 채점 C810on540 | 540 입력·540 채점 C540 |",
              "|---|---|---|---|"]
    for item in catalog:
        aggregates = results[item["id"]]["aggregates"]
        lines.append("| " + " | ".join([ids[item["id"]], *[triple(aggregates[m]["macro"])
                                                          for m in ("F540", "C810on540", "C540")]]) + " |")
    lines += ["", "아래 810픽셀도 같은 방식으로 비교했습니다. 전체 입력 결과의 아래 810만 채점한 F810과, 810 입력 결과를 채점한 C810은 같은 영역입니다.", "",
              "| 조건 | 전체 입력·810 채점 F810 (IoU / P / R) | 810 입력·810 채점 C810 (IoU / P / R) | IoU 차이 C810−F810 (%p) |",
              "|---|---|---|---:|"]
    for item in catalog:
        a = results[item["id"]]["aggregates"]
        delta = results[item["id"]]["same_region_macro_delta_percentage_points"]["same_810_full_to_crop810"]["iou"]
        lines.append(f"| {ids[item['id']]} | {triple(a['F810']['macro'])} | {triple(a['C810']['macro'])} | {pp(delta)} |")
    lines += ["", picture("그림자 OFF·흰벽 ON·맨홀 ON의 동일 하단540 비교", figure_dir / "no-shadows-white-walls-same540-three-inputs.png"), "",
              "## 4. 그림자·흰벽·맨홀 각각의 영향", "",
              "다른 두 요소는 고정하고 한 요소만 바꾼 네 쌍씩 비교했습니다. 아래는 5장 평균 IoU의 차이(%p)입니다. 양수는 상승, 음수는 하락입니다. 그림자는 **ON→OFF**, 흰벽·맨홀은 **OFF→ON** 방향입니다. 흰벽 차이는 가림으로 달라진 각 조건의 정답 기준이므로 같은 도로의 인식 개선만을 뜻하지 않습니다.", "",
              "| 바꾼 요소 | 고정한 두 요소 | 전→후 조건 | 전체1080 IoU 차이 | 아래810 IoU 차이 | 아래540 IoU 차이 |",
              "|---|---|---|---:|---:|---:|"]
    for factor in LABELS:
        for pair in report["factor_comparisons"][factor]:
            delta = pair["own_GT_macro_delta_percentage_points"]
            lines.append("| " + " | ".join([LABELS[factor] + (" ON→OFF" if factor == "shadows" else " OFF→ON"),
                                            fixed_title(pair["fixed_factors"]), ids[pair["before"]] + "→" + ids[pair["after"]],
                                            *[pp(delta[m]["iou"]) for m in PRIMARY]]) + " |")
    lines += ["", "네 쌍을 같은 비중으로 평균한 IoU 차이와 그 범위는 다음과 같습니다. **평균 하나로 모든 조합의 효과를 대신하지 않습니다.** 다른 요소의 상태에 따라 같은 변경의 효과가 달라지는 상호작용을 네 쌍과 범위로 확인합니다. 통계적 유의성 검정은 하지 않았습니다.", "",
              "| 변화 | 전체1080: 평균 [최소, 최대] %p | 아래810: 평균 [최소, 최대] %p | 아래540: 평균 [최소, 최대] %p |",
              "|---|---:|---:|---:|"]
    for factor in LABELS:
        cells = []
        for method in PRIMARY:
            values = [p["own_GT_macro_delta_percentage_points"][method]["iou"] for p in report["factor_comparisons"][factor]]
            cells.append(f"{pp(mean(values))} [{pp(min(values))}, {pp(max(values))}]")
        lines.append("| " + " | ".join([LABELS[factor] + (" OFF 효과" if factor == "shadows" else " 추가 효과"), *cells]) + " |")
    lines += ["", "### 벽 때문에 도로가 가려지는 영향", "",
              "그림자만 바꾸거나 맨홀만 바꾼 40개 사진 쌍은 도로 정답 픽셀이 같았습니다. 벽을 바꾸면 20개 사진 쌍 모두 정답이 달라졌습니다. 원본 1920×1080 기준 변화량은 시점에 따라 322~115,684픽셀입니다. 아래는 **벽 유무 양쪽에서 공통으로 보이는 도로만**의 재현율입니다. 이 비교는 숨겨진 도로를 정답에서 제거해서 점수가 오르는 효과를 분리해서 봅니다.", "",
              "| 고정 조건 | 전체1080 공통도로 R: 벽OFF→ON | 아래810 공통도로 R: 벽OFF→ON | 아래540 공통도로 R: 벽OFF→ON | 원본810 정답도로 중 벽으로 가려진 비율 평균 |",
              "|---|---|---|---|---:|"]
    for pair in report["factor_comparisons"]["walls"]:
        cells = []
        for method in PRIMARY:
            common = pair["common_road_recall"][method]
            cells.append(f"{percent(common['no_wall']['macro_recall'])}→{percent(common['white_walls']['macro_recall'])}")
        hidden = mean(r["ground_truth_changes"]["original_bottom810_1920x810"]["hidden_fraction_of_no_wall_road"] for r in pair["rows"])
        lines.append("| " + " | ".join([fixed_title(pair["fixed_factors"]), *cells, percent(hidden)]) + " |")
    lines += ["", "## 5. 퍼센트는 무슨 기준으로 정했나요?", "",
              "사람이 점수를 올리거나 감점한 것이 아닙니다. 같은 위치의 정답 그림과 AI 그림을 비교해 픽셀 수로 계산했습니다. 모델의 자신감·확률을 뜻하는 숫자도 아닙니다.", "",
              "정답은 카메라에서 **보이는 GIS 도로면**을 흰색 255, 나머지를 검은색 0으로 다시 렌더링한 `visible-road.binary.v2` 그림입니다. 도로 표시선·도로 그림자·맨홀 밑 포장면은 도로에 포함합니다. 벽·보도·차량·건물과 이들에 가려 보이지 않는 도로는 제외합니다. 실측 사진에 사람이 단 정답이 아니라 합성 장면 기하 정답입니다. 경계 주변을 따로 봐주는 허용 픽셀은 없습니다.", "",
              "| 지표 | 묻는 내용 | 계산 |",
              "|---|---|---|",
              "| 정밀도 P | AI가 도로라고 칠한 곳 중 얼마나 맞았나 | TP ÷ (TP+FP) ×100 |",
              "| 재현율 R | 정답 도로 중 얼마나 찾아냈나 | TP ÷ (TP+FN) ×100 |",
              "| IoU | 정답 도로와 예측 도로를 합친 곳 중 얼마나 겹치나 | TP ÷ (TP+FP+FN) ×100 |",
              "",
              "TP는 맞춘 도로, FP는 도로가 아닌데 도로라고 한 과검출, FN은 놓친 도로입니다. 비도로를 맞춘 TN은 위 세 식에 직접 들어가지 않으므로 사진 전체 정답률과 다릅니다. 정답 그림은 최근접 방식으로 AI 결과 크기에 맞추고, AI 라벨 0을 도로로 해석합니다(정답 그림의 0은 비도로이므로 구분). 분모가 0이면 임의 점수 대신 정의 불가로 남깁니다.", "",
              "### 실제 계산 사례: GCTV100-2 · 그림자 OFF · 흰벽 ON · 맨홀 ON · 아래810", "",
              f"아래 숫자는 **이번 저장 결과의 실제 값**입니다. 원본 아래810을 AI에 넣고, 정답과 결과를 {example['mask_width']}×{example['mask_height']} 평가 격자에서 비교했습니다. {example['mask_width'] * example['mask_height']:,}픽셀 전체를 세 식의 공통 분모로 쓰는 것은 아닙니다.", "",
              "| 항목 | 실제 픽셀 수 |", "|---|---:|",
              f"| 맞춘 도로 TP | {tp:,} |", f"| 과검출 FP | {fp:,} |", f"| 놓친 도로 FN | {fn:,} |", "",
              "| 지표 | 실제 계산 | 결과 |", "|---|---|---:|",
              f"| 정밀도 | {tp:,} ÷ ({tp:,}+{fp:,}) = {tp:,} ÷ {tp+fp:,} | {percent(example['precision'])} |",
              f"| 재현율 | {tp:,} ÷ ({tp:,}+{fn:,}) = {tp:,} ÷ {tp+fn:,} | {percent(example['recall'])} |",
              f"| IoU | {tp:,} ÷ ({tp:,}+{fp:,}+{fn:,}) = {tp:,} ÷ {tp+fp+fn:,} | {percent(example['iou'])} |", "",
              picture("실제810 입력·정답·AI 도로 예측·픽셀 오류", figure_dir / "GCTV100-2-white-walls-crop810-detail.png"), "",
              "초록은 TP, 빨강은 FP, 파랑은 FN을 설명하는 색입니다. 제품의 통행 가능·불가 판정색과는 별개입니다. 원본 RGB만 AI에 넣었고 정답은 채점에만 썼습니다.", "",
              "**5장 평균(macro)**은 사진별 지표를 먼저 계산한 뒤 평균합니다. **픽셀 합산(pooled)**은 5장의 TP·FP·FN을 합친 뒤 식을 한 번 적용합니다. 분모가 큰 사진의 영향이 달라 두 값은 같지 않을 수 있습니다. 값끼리 뺀 차이는 퍼센트포인트(%p)로 씁니다.", "",
              "## 6. 사진과 재현 증거", "",
              "각 조건의 비교 그림에는 5시점 원본과 전체1080·아래810·아래540 오류 그림이 들어 있습니다. 아래 RGB·정답·AI 링크는 GCTV100-2 대표 파일이고, 나머지 시점의 전체 경로와 해시는 평가 JSON에 있습니다. AI 도로사진은 흰색이 도로 예측인 그림이며 AI JSON은 저장된 원본 클래스 예측입니다.", "",
              "| 조건 | 5시점 원본·오류 그림 | 대표 RGB·정답·AI |", "|---|---|---|"]
    for item in catalog:
        row = next(r for r in results[item["id"]]["rows"] if r["camera"] == "GCTV100-2")
        files = row["files"]
        source_links = " · ".join([link("원본", files["original_rgb"]), link("정답", files["original_gt"]),
                                    link("810 입력", files["crop810_rgb"]), link("810 정답", files["crop810_gt"]),
                                    link("AI810 도로사진", Path(files["crop810_prediction"]).with_name("predicted-road.png")),
                                    link("AI810 JSON", files["crop810_prediction"])])
        lines.append(f"| {ids[item['id']]} | {link('그림 열기', figure_dir / (item['id'] + '-primary-original-and-errors.png'))} | {source_links} |")
    lines += ["", "## 7. 실행·확인 범위", "",
              "- 촬영: 새 20장 + 기존 20장 = 40장. 8조합×5시점입니다.",
              "- 조건별 모델 예측 기록: 새 80개 + 기존 40개 재사용 = 120개. 각 촬영의 전체·810·540 결과이며 입력 이미지가 모두 서로 다르다는 뜻은 아닙니다. 평가기가 별도 모델 추론을 실행한 것은 아닙니다.",
              "- 영역별 지표: 촬영별 6방식×40장 = 240개. 같은 예측을 다른 영역에서 채점한 항목을 새 추론으로 세지 않았습니다.",
              f"- 독립 검산: 저장 RLE를 별도 해독해 픽셀 수·지표·집계·좌표·요소별 비교를 대조했습니다. 총 {audit['total_checks']:,}개 확인을 통과했습니다. " + link("독립 검산 JSON", HERE / "independent-review.json"),
              "- 촬영 조건·소스 검토: 256개 증거 대조 통과. 임시 변경한 main/view/surface 세 파일은 기존 로컬 바이트로 복원됐고, 보고서 생성 전 촬영·분석 관련 원본 해시를 다시 확인했습니다. 현재 로컬 상태는 흰벽 ON·그림자 OFF·맨홀 ON입니다. " + link("조건·원복 검토", HERE / "capture-condition-review.json"),
              "- 자동 검사: crop810 6개, 실행 도구의 실패·시간초과 처리 5개 통과. 이는 구현 검사이며 AI 품질 합격 판정이 아닙니다. " + link("crop 검사", HERE / "crop-810-tests-attempt-03.log") + " · " + link("실행 도구 검사", HERE / "runner-tests-attempt-01.log"),
              "- 초기 crop 검사 실패와 후속 통과 로그를 모두 보존했습니다. 실패를 삭제하거나 통과 수에 넣지 않았습니다. " + link("초기 실패", HERE / "crop-810-tests-attempt-01.log") + " · " + link("후속 통과", HERE / "crop-810-tests-attempt-02.log"),
              "- 실제 Chrome/WebGL에서 촬영했습니다. pageerror는 없었지만 deployment.json 등의 404와 그림자 ON에서 PCFSoftShadowMap 대체 경고가 있어 콘솔·통신 무오류라고 보고하지 않습니다. 하드웨어 GPU 가속 여부는 별도 입증하지 않았습니다.",
              "- GitHub는 관련 이슈·댓글 조회만 했습니다. 이번 실험의 커밋·푸시·병합·배포·이슈 변경은 하지 않았습니다.", "",
              "## 8. 관련 GitHub 이슈와 완료 조건", "",
              "아래 상태는 2026-11-11 15:41 KST 조회 기록입니다. 문서 DECISIONS의 절 번호와 GitHub 이슈 번호는 서로 다릅니다.", "",
              "| 이슈 | 조회 상태·담당 | 이번 결과와의 관계 |", "|---|---|---|"]
    issue_lookup = {i["number"]: i for i in issues["issues"]}
    issue_notes = {
        440: "벽·주변 지면 B2 과검출의 직접 이슈. GCTV3-1/4-4의 정밀도·추정폭·대조 유지와 dev 반영 조건이 있어 이번 5시점 IoU/crop만으로 완료하지 않음.",
        423: "폭 기준에 따른 벽 표시 이슈. AI 정확도 개선과 별개의 조건이며 원격 본문은 미완료 체크 상태.",
        350: "실험 기록·폭 일치율·경로 성공률·처리시간 KPI. 이번 도로 픽셀 진단은 세 KPI 완료가 아님.",
        435: "최신 댓글은 먼 곳까지 측정하는 현재 방식을 유지하기로 한 종료. 하단 crop 실험을 정식 먼 도로 제외 적용으로 확대하지 않음.",
        437: "원근 보정·직선 맞춤·미학습 장애물·진한 그림자 후속 목록. 별도 착수·새 영상 검증 과제이며 이번 실험으로 완료 처리하지 않음."}
    for number in (440, 423, 350, 435, 437):
        issue = issue_lookup[number]
        owner = ", ".join("@" + a for a in issue["assignees"]) or "GitHub 미지정; 본문 " + issue["review"]["body_owner"]
        note = issue_notes[number]
        if number == 435:
            note += f" [종료 댓글]({issue['latest_comment_url']})"
        lines.append(f"| [#{number}]({issue['url']}) | {issue['state']} · {owner} | {note} |")
    lines += ["", link("전체 관련 이슈 15개와 최신 댓글", HERE / "github-issues.md") + " · " + link("조회 원문 JSON", HERE / "github-issues.json"), "",
              "## 9. 해석의 한계와 원자료", "",
              "기존에 개선 검토에 사용한 합성 5시점을 반복한 튜닝 진단입니다. 독립 현장 사진 검증, 실제 도로 폭·통행 가능 여부, 경로 성공률을 측정한 것이 아닙니다. 사전 품질 합격선이나 통계적 유의성 기준도 없습니다. 벽으로 가려진 정답 변화, crop으로 평가 범위가 줄어드는 효과, 같은 영역의 인식 변화는 구분해 읽어야 합니다. 특정 조합의 평균이 높다는 이유만으로 정식 제품 설정을 자동 변경하지 않았습니다.", "",
              link("사전 기대값과 범위 추가 기록", HERE / "inputs.md") + " · " + link("전체 지표·TP/FP/FN·파일 해시", summary_path)
              + " · " + link("촬영 조건 8개", HERE / "conditions.json") + " · " + link("추론 실행 기록", HERE / "inference-batch-events.log"), "",
              f"이 보고서가 참조한 최종 평가 JSON SHA-256: `{sha(summary_path)}`.", ""]
    return "\n".join(lines)


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--summary", type=Path, default=HERE / "evaluation-attempt-01/comparison-summary.json")
    args = parser.parse_args()
    summary_path = args.summary.resolve()
    require(summary_path.is_relative_to(HERE), "Summary must be inside EXP09")
    text = make_report(summary_path)
    output = HERE / "report.md"
    output.write_text(text, encoding="utf-8", newline="\n")
    print(json.dumps({"status": "WRITTEN", "report": str(output), "summary_sha256": sha(summary_path)}, ensure_ascii=False))


if __name__ == "__main__":
    main()
