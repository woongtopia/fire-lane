"""동명동 현장 관측용 독립 HTML. 지도·원본 기록은 모두 파일 안에 둔다.

계획과 실제 관측은 분리한다. 시작 상태는 항상 실제 관측 0건이며,
같은 키트의 사용자가 직접 저장한 브라우저 기록만 복원한다.
"""

from __future__ import annotations

import html
import json
import math
from pathlib import Path

# DOM 없이 검사할 수 있는 입력·백업·CSV 규칙. 테스트가 이 문자열을 그대로 실행한다.
_CORE_JS = r"""
"use strict";
const FIELDS = ["observation_id", "segment_id", "road_name", "observed_at", "presence",
  "full_segment_visible", "evidence_ref", "observed_clear_width_m", "notes",
  "site_id", "parking_layout", "location_confirmed", "recorded_at"];
const BACKUP_FIELDS = ["schema_version", "kit_id", "exported_at", "records"];
function isObject(value) { return value !== null && typeof value === "object" && !Array.isArray(value); }
function exactKeys(value, keys) {
  return isObject(value) && Object.keys(value).length === keys.length && keys.every(key => Object.hasOwn(value, key));
}
function normalizeTime(value) {
  if (typeof value !== "string") throw new Error("관측 시각을 입력하세요.");
  const m = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2})(?::(\d{2}))?(?:\+09:00)?$/.exec(value);
  if (!m) throw new Error("관측 시각은 한국 현지 날짜와 시각으로 입력하세요.");
  const [year, month, day, hour, minute, second] = m.slice(1).map(v => Number(v || 0));
  const check = new Date(0);
  check.setUTCFullYear(year, month - 1, day); check.setUTCHours(hour, minute, second, 0);
  if (year < 1970 || check.getUTCFullYear() !== year || check.getUTCMonth() !== month - 1 ||
      check.getUTCDate() !== day || check.getUTCHours() !== hour || check.getUTCMinutes() !== minute || check.getUTCSeconds() !== second) {
    throw new Error("실제로 존재하는 날짜와 시각을 입력하세요.");
  }
  return `${m[1]}-${m[2]}-${m[3]}T${m[4]}:${m[5]}:${String(second).padStart(2, "0")}+09:00`;
}
function localNow(now = Date.now()) {
  return new Date(now + 9 * 3600000).toISOString().slice(0, 19);
}
function textField(value, field, max = 4000) {
  if (typeof value !== "string" || value.length > max || value.includes("\u0000")) throw new Error(`${field} 형식 또는 길이가 잘못됐습니다.`);
}
function validateRecord(record, payload, now = Date.now()) {
  if (!exactKeys(record, FIELDS)) throw new Error("관측 기록의 열 구성이 다릅니다.");
  for (const field of ["observation_id", "segment_id", "road_name", "evidence_ref", "notes", "site_id"]) textField(record[field], field);
  if (!/^[A-Za-z0-9_-]{1,100}$/.test(record.observation_id)) throw new Error("관측 ID 형식이 잘못됐습니다.");
  const site = payload.sites.find(s => s.segment_id === record.segment_id);
  if (!site || site.site_id !== record.site_id || site.road_name !== record.road_name) throw new Error("선택한 구간·도로·현장 번호가 키트와 일치하지 않습니다.");
  const normalized = normalizeTime(record.observed_at);
  const recorded = normalizeTime(record.recorded_at);
  if (Date.parse(normalized) > now || Date.parse(recorded) > now) throw new Error("미래 시각은 실제 관측으로 저장할 수 없습니다.");
  if (Date.parse(normalized) > Date.parse(recorded)) throw new Error("관측 시각이 기록 저장 시각보다 뒤입니다.");
  if (!["1", "0", "unknown"].includes(record.presence)) throw new Error("주정차 차량 유무를 선택하세요.");
  if (typeof record.full_segment_visible !== "boolean") throw new Error("전 구간 확인 여부를 선택하세요.");
  if (typeof record.location_confirmed !== "boolean") throw new Error("현장 구간 확인 여부 형식이 잘못됐습니다.");
  if (record.presence !== "unknown" && !record.location_confirmed) throw new Error("있음·없음 기록 전에 현장에서 시작점과 끝점을 확인해야 합니다.");
  if (record.presence === "0" && !record.full_segment_visible) throw new Error("전 구간을 확인하지 못했으면 ‘없음’으로 기록할 수 없습니다. ‘확인 불가’를 선택하세요.");
  if (record.presence !== "unknown" && !record.evidence_ref.trim()) throw new Error("있음·없음 기록에는 사진 또는 영상 파일명이 필요합니다.");
  if (record.presence === "unknown" && !record.notes.trim()) throw new Error("확인 불가 사유를 메모에 남겨 주세요.");
  if (!["", "none", "one_side", "two_sides", "other", "unknown"].includes(record.parking_layout)) throw new Error("주차 배치 값이 잘못됐습니다.");
  if (record.presence === "0" && !["", "none", "unknown"].includes(record.parking_layout)) throw new Error("차량 없음과 주차 배치가 모순됩니다.");
  if (record.presence === "1" && record.parking_layout === "none") throw new Error("차량 있음에 ‘주차 없음’ 배치를 사용할 수 없습니다.");
  if (record.observed_clear_width_m !== null && (typeof record.observed_clear_width_m !== "number" ||
      !Number.isFinite(record.observed_clear_width_m) || record.observed_clear_width_m < 0)) throw new Error("직접 측정한 남은 폭은 0 이상 숫자로 입력하거나 비워 두세요.");
  return Object.fromEntries(FIELDS.map(key => [key, key === "observed_at" ? normalized : key === "recorded_at" ? recorded : record[key]]));
}
function recordKey(record) { return `${record.segment_id}\u0000${normalizeTime(record.observed_at)}`; }
function validateRecords(records, payload, now = Date.now()) {
  if (!Array.isArray(records) || records.length > 100000) throw new Error("관측 배열이 없거나 너무 큽니다.");
  const ids = new Set(), times = new Set();
  return records.map(record => {
    const value = validateRecord(record, payload, now), key = recordKey(value);
    if (ids.has(value.observation_id) || times.has(key)) throw new Error("관측 ID 또는 같은 구간·시각이 중복됐습니다.");
    ids.add(value.observation_id); times.add(key); return value;
  });
}
function mergeBackup(current, backup, payload, now = Date.now()) {
  if (!exactKeys(backup, BACKUP_FIELDS) || backup.schema_version !== 1 || backup.kit_id !== payload.kit_id) throw new Error("같은 키트의 버전 1 JSON 백업만 가져올 수 있습니다.");
  normalizeTime(backup.exported_at);
  const existing = validateRecords(current, payload, now), incoming = validateRecords(backup.records, payload, now);
  const byId = new Map(existing.map(record => [record.observation_id, record]));
  const times = new Set(existing.map(recordKey));
  let added = 0;
  for (const record of incoming) {
    if (byId.has(record.observation_id)) {
      if (JSON.stringify(byId.get(record.observation_id)) !== JSON.stringify(record)) throw new Error("같은 관측 ID에 서로 다른 내용이 있습니다. 원본을 보존하기 위해 가져오기를 중단했습니다.");
      continue;
    }
    if (times.has(recordKey(record))) throw new Error("다른 ID로 같은 구간·시각이 기록됐습니다. 원본을 확인하세요.");
    times.add(recordKey(record)); byId.set(record.observation_id, record); added++;
  }
  return {records: [...byId.values()], added};
}
function csvCell(value) {
  let str = value === null ? "" : String(value);
  if (/^\s*[=+@-]|^[\t\r\n]/.test(str)) str = "'" + str;
  return `"${str.replace(/"/g, '""')}"`;
}
function toCSV(records) {
  return "\ufeff" + [FIELDS.join(","), ...records.map(record => FIELDS.map(field => csvCell(record[field])).join(","))].join("\r\n") + "\r\n";
}
globalThis.ObservationCore = {FIELDS, normalizeTime, localNow, validateRecord, validateRecords, mergeBackup, csvCell, toCSV};
"""


_HTML = r"""<!doctype html>
<html lang="ko"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; img-src data:; connect-src 'none'; base-uri 'none'; form-action 'none'">
<title>동명동 현장 관측 기록</title><style>
:root{font-family:system-ui,-apple-system,'Malgun Gothic',sans-serif;color:#18302f;background:#edf2ed;line-height:1.6;font-size:16px}
*{box-sizing:border-box}body{margin:0}main{max-width:1120px;margin:auto;padding:28px 24px 60px}h1{font-size:clamp(1.8rem,4vw,2.8rem);letter-spacing:-.04em;line-height:1.25;margin:10px 0 16px}h2{font-size:1.25rem;margin:0 0 14px}h3{font-size:1rem;margin:18px 0 8px}p{margin:8px 0}.eyebrow{color:#3c6255;letter-spacing:.14em;font-size:.8rem;font-weight:750}.lead{color:#42615a;max-width:850px}.bar,.actions{display:flex;gap:10px;align-items:center;flex-wrap:wrap}.bar{justify-content:space-between;margin:22px 0}.pill{border:1px solid #c5d9ca;background:#e0ebdf;border-radius:999px;padding:6px 13px;font-weight:650}.grid{display:grid;grid-template-columns:1fr 1fr;gap:20px}.card{background:#fff;border:1px solid #d3dfd4;border-radius:17px;padding:22px;margin-bottom:20px;box-shadow:0 4px 12px #22382705}.notice{background:#f7ecd4;border-left:4px solid #af7a21;padding:12px 15px;border-radius:6px;margin:16px 0}.muted,small{color:#5e716b}small{display:block;font-size:.85rem}label{display:block;font-weight:650;margin:16px 0 7px}input,select,textarea,button{font:inherit}input,select,textarea{width:100%;border:1px solid #aabdb0;border-radius:9px;padding:12px;background:#fff;color:#18302f;min-height:48px}textarea{min-height:95px;resize:vertical}button{background:#fff;border:1px solid #92ad9b;color:#1c4c38;border-radius:9px;padding:10px 14px;min-height:46px;cursor:pointer;font-weight:650}button:hover{background:#e7efe8}button.primary{background:#245d45;color:#fff;border-color:#245d45}button:disabled{opacity:.45;cursor:not-allowed}input:focus,select:focus,textarea:focus,button:focus{outline:3px solid #bfd8c3;outline-offset:2px}.check{display:flex;align-items:flex-start;gap:10px;font-weight:500}.check input{width:23px;min-height:23px;flex-shrink:0;margin-top:3px}.required{font-size:.8rem;color:#84601f;font-weight:600}.coord{font-family:ui-monospace,Consolas,monospace;overflow-wrap:anywhere;font-size:.85rem}.map{display:block;width:100%;height:300px;background:#f5f7f0;border:1px solid #d9e1d3;border-radius:10px}.map-actions{margin-bottom:8px}.map text{font:600 13px system-ui;paint-order:stroke;stroke:#f5f7f0;stroke-width:4px;stroke-linejoin:round}.map .context{stroke:#c1cbbf;stroke-width:2;fill:none}.map .site{stroke:#668276;stroke-width:4;fill:none;cursor:pointer}.map .selected{stroke:#175c40;stroke-width:7}.status{padding:12px 14px;border-radius:8px;background:#edf3eb;margin:12px 0;overflow-wrap:anywhere}.status.error{background:#fff0df;color:#803c0b}.status:empty{display:none}.table-wrap{overflow:auto}table{border-collapse:collapse;width:100%;font-size:.87rem}th,td{padding:10px 9px;border-bottom:1px solid #dce5dc;text-align:left;vertical-align:top}th{background:#f2f6ef;white-space:nowrap}td{overflow-wrap:anywhere}details{margin-top:14px}summary{cursor:pointer;font-weight:650}dl{display:grid;grid-template-columns:100px 1fr;gap:5px 12px;margin:12px 0}dt{color:#62776c}dd{margin:0;overflow-wrap:anywhere}.summary-box{border:1px dashed #91ae98;border-radius:10px;background:#f4f8f0;padding:14px;margin-top:18px;white-space:pre-wrap;overflow-wrap:anywhere}.footer{font-size:.82rem;color:#5d7168;margin-top:24px}.print-only{display:none}.plan-table td{min-width:120px}.field-row{display:grid;grid-template-columns:1fr 1fr;gap:12px}[hidden]{display:none!important}
@media(max-width:760px){main{padding:20px 12px 40px}.grid{grid-template-columns:1fr}.card{padding:17px}.map{height:270px}.field-row{grid-template-columns:1fr}.actions button{flex:1 1 140px}h1{font-size:2rem}dl{grid-template-columns:75px 1fr}.bar{align-items:flex-start}}
@media print{body{background:white;font-size:10pt}main{max-width:none;padding:0}.no-print,.grid,#record-list-section,#storage-area{display:none!important}.print-only{display:block}.card{break-inside:avoid;border:0;box-shadow:none;padding:10px 0;margin:0}.notice{background:white;border:1px solid #bbb}.bar{margin:8px 0}.plan-table td{min-width:0}th,td{padding:6px}h1{font-size:22pt}.footer{font-size:8pt}}
</style></head><body><main>
<header><div class="eyebrow">DONGMYEONG · FIELD OBSERVATION</div><h1>같은 구간, 정해진 시각에<br>차량 있음과 없음을 함께 기록</h1><p class="lead">차량을 찾은 곳만 기록하지 않고, 미리 정한 구간을 반복해서 확인합니다. 이 파일은 현장에서 직접 확인한 사실만 저장합니다.</p></header>
<div class="bar"><span class="pill" id="count">실제 관측 0건</span><span class="muted" id="kit-label"></span></div>
<noscript><div class="notice">이 미리보기에서는 기록 기능을 사용할 수 없습니다. 파일을 PC의 Chrome 또는 Edge 브라우저에서 열거나 아래 인쇄용 조사표를 사용하세요.</div></noscript>
<div class="notice">첫 답사에서 구간의 시작·끝과 보행 접근 가능 여부를 확인한 뒤 조사 구간을 고정하세요. 차량이 많거나 없다는 이유로 구간을 바꾸지 않습니다. 도식은 GIS 위치 참고용이며 실제 도로 경계·통행 허가를 보증하지 않습니다.</div>
<div class="grid no-print"><section class="card"><h2>1. 관측할 구간 확인</h2><label for="site">현장 번호 · 구간</label><select id="site"></select><dl><dt>도로 / 구간</dt><dd id="site-name"></dd><dt>GIS 길이</dt><dd id="site-length"></dd><dt>시작점 A</dt><dd class="coord" id="start"></dd><dt>끝점 B</dt><dd class="coord" id="end"></dd></dl>
<div class="actions map-actions"><button type="button" id="zoom-site">선택 구간 확대</button><button type="button" id="zoom-all">전체 구간 보기</button></div><svg id="map" class="map" role="img" aria-label="선택 관측 구간의 시작점 A와 끝점 B를 표시한 GIS 도식" viewBox="0 0 800 420"></svg><small>북쪽 ↑ · 진한 녹색: 선택 구간 · A/B: 시작과 끝 · 회색: 주변 도로선. 지도 타일·GPS·외부 접속을 사용하지 않습니다.</small>
<h3>전 구간을 확인하는 방법</h3><p>안전한 보행 위치에서 시작점 A부터 끝점 B까지 도로 양쪽을 확인합니다. 가림·접근 제한 때문에 일부를 확인하지 못했다면 그 사실을 기록합니다. 구간을 찾지 못한 경우에는 ‘확인 불가’로 남깁니다.</p><p class="muted">‘있음’은 관측 시각에 이 구간의 도로 공간을 점유한 정차·주차 차량을 직접 확인한 경우입니다. 주행 중·신호 대기·사유지 안 주차는 제외합니다. 구별할 수 없으면 ‘확인 불가’로 기록하며, 위법 여부를 판단하는 조사는 아닙니다.</p>
<details><summary>사진·영상과 현장 메모</summary><p>구간을 확인할 수 있도록 위치와 도로 상태가 드러나는 장면을 남기고 원본 파일명을 적으세요. 번호판·사람의 이름을 조사표에 옮기지 않습니다. 화면은 사진을 업로드하거나 복사하지 않으므로 원본 파일은 별도 보관해야 합니다.</p></details></section>
<section class="card"><h2>2. 직접 확인한 사실 기록</h2><form id="form" novalidate>
<label for="observed-at">관측 시각 · 한국 시간 <span class="required">필수</span></label><input id="observed-at" type="datetime-local" step="1"><button type="button" id="now" style="margin-top:8px">지금 시각 입력</button><small>계획한 시간이 아닌, 실제로 확인한 시각을 적습니다. 시작일·시간은 미정이므로 자동 입력하지 않습니다.</small>
<label class="check"><input id="location" type="checkbox"><span>현장에서 이 구간의 시작점과 끝점을 확인했습니다. <span class="required">있음·없음 저장 시 필수</span></span></label>
<label for="presence">정차·주차 차량 유무 <span class="required">필수</span></label><select id="presence"><option value="">선택하세요</option><option value="1">있음 — 정차·주차 차량 1대 이상 확인</option><option value="0">없음 — 전 구간 양쪽을 확인했고 0대</option><option value="unknown">확인 불가 — 가림·미방문·구간 못 찾음 등</option></select>
<label for="visible">전 구간 양쪽을 확인했나요? <span class="required">필수</span></label><select id="visible"><option value="">선택하세요</option><option value="true">예 — 시작부터 끝까지 모두 확인</option><option value="false">아니요 — 일부 또는 전체를 확인 못 함</option></select><small>일부만 봤어도 정차·주차 차량을 확인했다면 ‘있음’ 기록은 가능합니다. ‘없음’은 전 구간 확인이 필요합니다.</small>
<label for="evidence">증거 사진·영상 파일명 <span class="required">있음·없음 필수</span></label><input id="evidence" type="text" maxlength="1000" placeholder="예: P01_20261020_082500.jpg"><small>여러 파일은 세미콜론(;)으로 구분하세요. 확인 불가는 생략할 수 있습니다.</small>
<div class="field-row"><div><label for="layout">주차 배치 · 선택</label><select id="layout"><option value="">선택하지 않음</option><option value="none">주차 없음</option><option value="one_side">한쪽</option><option value="two_sides">양쪽</option><option value="other">그 외 배치</option><option value="unknown">모름</option></select><small>양쪽에 차가 있어도 같은 단면을 동시에 막는다고 단정하지 않습니다. 실제 위치는 사진과 메모에 남기세요.</small></div><div><label for="width">직접 측정한 남은 폭 (m)</label><input id="width" type="number" min="0" step="any" placeholder="측정하지 않았다면 빈칸"><small>눈대중·자동 계산값을 넣지 않습니다. 빈칸은 0m와 다릅니다.</small></div></div>
<label for="notes">메모 · 확인 불가 사유</label><textarea id="notes" maxlength="4000" placeholder="가림·접근 제한·구간 식별 문제, 트럭·버스 등 승용차 외 차종을 적어 주세요."></textarea>
<div class="summary-box" id="preview" aria-live="polite">시각과 관측 결과를 입력하면 저장할 내용을 여기에서 확인할 수 있습니다.</div><button class="primary" type="submit" style="width:100%;margin-top:12px">확인한 내용으로 기록 저장</button><div id="form-status" class="status" role="status" aria-live="polite"></div></form></section></div>
<section class="card no-print" id="storage-area"><h2>3. 파일로 백업</h2><p>수정 전 파일을 열어 둔 창은 모두 닫고 이 파일을 다시 여세요. 안전한 임시 저장을 지원하지 않는 환경에서는 JSON 백업을 안내합니다. 브라우저 임시 보관만으로는 안전하게 보존되지 않습니다. 답사나 관측을 마칠 때마다 <strong>JSON 원본과 CSV를 모두 다운로드</strong>하고, 사진·영상 원본과 함께 보관하세요.</p><div id="storage-status" class="status" role="status"></div><div class="actions"><button type="button" id="download-json">원본 JSON 백업</button><button type="button" id="download-csv">관측 전체 CSV</button><button type="button" id="test-download">다운로드 시험</button><button type="button" id="import-button">JSON 백업 가져오기</button><input id="import" type="file" accept="application/json,.json" hidden></div><div id="file-status" class="status" role="status"></div><small>전체 CSV에는 확인 불가도 남깁니다. CSV와 JSON에는 사진 파일명만 저장되며 사진 원본은 포함되지 않습니다. CSV에서 수식으로 해석될 수 있는 문자는 보호 처리하며 원본 텍스트는 JSON에 보존됩니다.</small><p class="muted">사용 전 ‘다운로드 시험’을 눌러 실제 파일이 저장되는지 확인하세요. 모바일 파일 미리보기에서 버튼이 작동하지 않으면 PC 브라우저를 사용하거나 아래 조사표를 인쇄하세요. 다운로드 요청 성공은 기기에 파일이 저장됐다는 확인을 대신하지 않습니다.</p></section>
<section class="card no-print" id="record-list-section"><h2>최근 저장한 실제 관측</h2><p id="empty-list" class="muted">아직 현장에서 저장한 관측이 없습니다. 아래 관측 계획은 이 목록에 자동으로 추가되지 않습니다.</p><div class="table-wrap"><table><thead><tr><th>현장</th><th>실제 관측 시각</th><th>결과</th><th>전체 확인</th><th>증거 파일</th></tr></thead><tbody id="records"></tbody></table></div><small>최신 20건을 표시하며 백업에는 전체 기록이 포함됩니다. 저장한 원본을 바꾸거나 삭제하는 기능은 없습니다. 오기록은 원본을 보존하고 정정 사유를 별도 메모로 관리하세요.</small></section>
<section class="card"><h2>시작 전 체크 · 인쇄용 조사 계획</h2><p>시작일과 정확한 시각은 <strong>미정</strong>입니다. 첫 답사에서 구간 식별과 접근을 확인한 뒤, 아래 6회차의 날짜·시각을 정하고 같은 구간을 반복 관측하세요. 차량 유무에 관계없이 한 회차의 모든 구간을 기록합니다.</p><p id="plan-count"></p><div class="actions no-print"><button type="button" id="print">조사 계획·빈 조사표 인쇄</button></div><div class="table-wrap"><table class="plan-table"><thead><tr><th>회차 제안</th><th>관측 날짜</th><th>시작·종료 시각</th></tr></thead><tbody><tr><td>평일 아침</td><td>미정 / ________</td><td>________</td></tr><tr><td>평일 점심</td><td>미정 / ________</td><td>________</td></tr><tr><td>평일 저녁</td><td>미정 / ________</td><td>________</td></tr><tr><td>주말 아침</td><td>미정 / ________</td><td>________</td></tr><tr><td>주말 점심</td><td>미정 / ________</td><td>________</td></tr><tr><td>주말 저녁</td><td>미정 / ________</td><td>________</td></tr></tbody></table></div>
<h3>사전 선정 구간 · 첫 답사에서 경계 확인</h3><div class="table-wrap"><table><thead><tr><th>현장</th><th>도로 / 구간</th><th>시작 A · 위도, 경도</th><th>끝 B · 위도, 경도</th></tr></thead><tbody id="print-sites">__PRINT_SITES__</tbody></table></div><p class="muted">이번 소규모 조사는 기록 방법·반복 가능성·자료 품질을 확인하는 예비조사입니다. 이 횟수만으로 모델 정확도가 보장되지 않으며, 임계값 조정에 사용한 자료와 후일 평가 자료는 분리해야 합니다.</p>
<div class="print-only"><h3>빈 현장 조사표 · 한 회차마다 이 표를 사용</h3><p>회차: __________ 실제 날짜: __________ 관측자: __________ 사진·영상 보관 위치: __________</p><table><thead><tr><th>현장</th><th>실제 시각</th><th>시작·끝 확인</th><th>차량 유무<br>1 / 0 / 모름</th><th>전체 확인<br>예 / 아니요</th><th>증거 파일·사유·배치·측정폭</th></tr></thead><tbody id="paper-rows">__PAPER_ROWS__</tbody></table><p>0은 전 구간 양쪽 확인 시에만 기록. 1/0은 구간 경계 확인·증거 파일 필수. 확인 불가는 사유 필수. 측정하지 않은 폭은 빈칸.</p></div></section>
<p class="footer" id="footer"></p></main><script id="payload" type="application/json">__PAYLOAD__</script><script id="observation-core">__CORE__</script><script>
"use strict";
const DATA = JSON.parse(document.getElementById("payload").textContent);
const C = ObservationCore, $ = id => document.getElementById(id);
const storageKey = `parking-observation:${DATA.kit_id}:v1`;
let records = [], pending = null, mapMode = "site", storageWritable = true, storageBlocked = false, saving = false;
const labels = {"1":"있음", "0":"없음", "unknown":"확인 불가"};
const layoutLabels = {"":"미기록", "none":"주차 없음", "one_side":"한쪽", "two_sides":"양쪽", "other":"그 외", "unknown":"모름"};
function status(id, message, error = false) { $(id).textContent = message; $(id).classList.toggle("error", error); }
function backup(values = records) { return {schema_version:1, kit_id:DATA.kit_id, exported_at:C.normalizeTime(C.localNow()), records:values}; }
function mergeStored(values) {
  const stored = localStorage.getItem(storageKey);
  const existing = stored === null ? [] : C.mergeBackup([], JSON.parse(stored), DATA).records;
  const result = C.mergeBackup(existing, backup(values), DATA);
  return {records:C.validateRecords(result.records, DATA), storedAll:result.added === 0};
}
function refreshRecords() {
  try {
    const result = mergeStored(records);
    records = result.records;
    storageWritable = result.storedAll;
    if (!storageWritable) status("storage-status", "현재 기록 중 임시 저장소에 없는 기록이 있습니다. 해당 기록은 이 화면에만 남아 있으니 창을 닫기 전에 JSON으로 백업하세요.", true);
    else status("storage-status", records.length ? "이 브라우저에 임시 보관 중입니다. 파일을 이동하거나 브라우저 데이터를 지우면 복원되지 않을 수 있습니다." : "아직 저장된 실제 관측이 없습니다. 첫 기록 후 임시 저장 상태를 확인하세요.");
    renderRecords(); return true;
  }
  catch (error) {
    storageWritable = false;
    status("storage-status", `기존 임시 기록을 합치지 못했습니다: ${error.message} 현재 화면의 기록은 유지했습니다. JSON으로 백업하고 다른 창의 기록도 확인하세요.`, true);
    return false;
  }
}
function setSaving(value) {
  saving = value;
  for (const element of document.querySelectorAll("#form input, #form select, #form textarea, #form button, #site, #import-button, #import")) element.disabled = value;
}
async function persist(values) {
  storageWritable = false;
  if (storageBlocked) { status("storage-status", "기존 임시 기록을 읽지 못해 덮어쓰기를 막았습니다. 새 기록은 이 화면에서만 유지됩니다. 지금 JSON으로 백업하세요.", true); return false; }
  try {
    if (typeof navigator.locks?.request !== "function") throw new Error("이 환경에서는 여러 창의 안전한 임시 저장을 지원하지 않습니다.");
    // 같은 키트의 읽기·병합·쓰기를 함께 잠근다. 읽기 후 잠그면 다른 탭의 기록을 잃는다.
    await navigator.locks.request(storageKey, () => {
      const merged = mergeStored(values).records;
      localStorage.setItem(storageKey, JSON.stringify(backup(merged)));
      records = merged;
    });
    storageWritable = true;
    status("storage-status", "이 브라우저에 임시 보관 중입니다. 파일을 이동하거나 브라우저 데이터를 지우면 복원되지 않을 수 있습니다."); return true;
  } catch (error) { status("storage-status", `임시 저장 실패: ${error.message} 기존 임시 기록은 덮어쓰지 않았습니다. 새 기록은 현재 화면에만 있으니 창을 닫거나 새로고침하기 전에 JSON을 다운로드하세요.`, true); return false; }
}
function selectedSite() { return DATA.sites.find(site => site.segment_id === $("site").value); }
function coords(lat, lon) { return `${Number(lat).toFixed(6)}, ${Number(lon).toFixed(6)}`; }
function svgNode(tag, attributes = {}, text = "") { const node = document.createElementNS("http://www.w3.org/2000/svg", tag); for (const [key, value] of Object.entries(attributes)) node.setAttribute(key, String(value)); node.textContent = text; return node; }
function drawMap() {
  const site = selectedSite(), svg = $("map"); svg.replaceChildren();
  const extent = mapMode === "site" ? site.coordinates : DATA.sites.flatMap(s => s.coordinates);
  const latitude = extent.reduce((sum, p) => sum + p[1], 0) / extent.length;
  const cos = Math.cos(latitude * Math.PI / 180), origin = extent[0];
  const projected = point => [(point[0] - origin[0]) * cos, point[1] - origin[1]];
  const points = extent.map(projected), xs = points.map(p => p[0]), ys = points.map(p => p[1]);
  const left = Math.min(...xs), right = Math.max(...xs), bottom = Math.min(...ys), top = Math.max(...ys);
  const width = Math.max(right - left, .00045), height = Math.max(top - bottom, .00035);
  const scale = Math.min(660 / width, 290 / height), cx = (left + right) / 2, cy = (bottom + top) / 2;
  const project = point => { const p = projected(point); return [400 + (p[0] - cx) * scale, 210 - (p[1] - cy) * scale]; };
  const line = (coordinates, css) => svgNode("polyline", {points:coordinates.map(p => project(p).join(",")).join(" "), class:css});
  for (const segment of DATA.context) svg.append(line(segment.coordinates, "context"));
  for (const other of DATA.sites.filter(s => s.segment_id !== site.segment_id)) { const poly = line(other.coordinates, "site"); poly.addEventListener("click", () => { if (saving) return; $("site").value = other.segment_id; changeSite(); }); svg.append(poly); if (mapMode === "all") { const p = project(other.coordinates[Math.floor(other.coordinates.length / 2)]); svg.append(svgNode("text", {x:p[0]+8,y:p[1]-7},other.site_id)); } }
  svg.append(line(site.coordinates, "site selected"));
  [[site.coordinates[0], "A 시작"], [site.coordinates[site.coordinates.length - 1], "B 끝"]].forEach(([point, label], index) => { const p = project(point); svg.append(svgNode("circle", {cx:p[0],cy:p[1],r:7,fill:index ? "#b57227" : "#175c40",stroke:"#fff","stroke-width":2})); svg.append(svgNode("text", {x:p[0]+12,y:p[1]+(index ? 22 : -12)},label)); });
  svg.append(svgNode("text", {x:25,y:30},"북 ↑")); svg.append(svgNode("text", {x:25,y:395},`${site.site_id} · ${site.road_name} · ${mapMode === "site" ? "선택 구간 확대" : "전체 선정 구간"}`));
}
function resetInputs() { for (const id of ["observed-at", "presence", "visible", "evidence", "notes", "layout", "width"]) $(id).value = ""; $("location").checked = false; pending = null; renderPreview(); }
function changeSite() { if (saving) return; const site = selectedSite(); $("site-name").textContent = `${site.road_name} / ${site.seg_label}`; $("site-length").textContent = `${Number(site.length_m).toFixed(1)}m (GIS 값)`; $("start").textContent = coords(site.start_lat, site.start_lon); $("end").textContent = coords(site.end_lat, site.end_lon); resetInputs(); status("form-status", "구간을 바꾸면 이전 구간의 미저장 입력이 초기화됩니다."); drawMap(); }
function newId() { if (globalThis.crypto && typeof crypto.randomUUID === "function") return "OBS_" + crypto.randomUUID(); return "OBS_" + Date.now().toString(36) + "_" + Math.random().toString(36).slice(2, 12); }
function collectRecord() { const site = selectedSite(); return {
  observation_id:newId(), segment_id:site.segment_id, road_name:site.road_name, observed_at:$("observed-at").value,
  presence:$("presence").value, full_segment_visible:$("visible").value === "" ? null : $("visible").value === "true",
  evidence_ref:$("evidence").value, observed_clear_width_m:$("width").value === "" ? null : Number($("width").value), notes:$("notes").value,
  site_id:site.site_id, parking_layout:$("layout").value, location_confirmed:$("location").checked, recorded_at:C.normalizeTime(C.localNow())}; }
function renderPreview() { const site = selectedSite(); $("preview").textContent = `${site.site_id} · ${site.road_name} / ${site.seg_label}\n관측 시각: ${$("observed-at").value.replace("T", " ") || "미입력"} (한국 시간)\n차량: ${labels[$("presence").value] || "미선택"} · 전체 확인: ${$("visible").value === "" ? "미선택" : $("visible").value === "true" ? "예" : "아니요"}\n현장 경계 확인: ${$("location").checked ? "예" : "미확인"}\n증거: ${$("evidence").value || "미입력"}\n배치: ${layoutLabels[$("layout").value]} · 측정폭: ${$("width").value === "" ? "미측정" : $("width").value + "m"}\n메모: ${$("notes").value || "없음"}`; }
function renderRecords() { $("count").textContent = `실제 관측 ${records.length}건`; $("empty-list").hidden = records.length > 0; $("records").replaceChildren(); for (const record of records.slice(-20).reverse()) { const row = document.createElement("tr"); [record.site_id, record.observed_at.replace("T", " ").replace("+09:00", ""), labels[record.presence], record.full_segment_visible ? "예" : "아니요", record.evidence_ref || "사유만 기록"].forEach(value => { const td = document.createElement("td"); td.textContent = value; row.append(td); }); $("records").append(row); } }
function download(filename, text, type) { if (typeof Blob === "undefined" || !globalThis.URL || typeof URL.createObjectURL !== "function" || !("download" in document.createElement("a"))) throw new Error("이 환경에서는 다운로드 기능을 사용할 수 없습니다. PC 브라우저에서 열거나 인쇄용 조사표를 사용하세요."); const url = URL.createObjectURL(new Blob([text], {type})), anchor = document.createElement("a"); anchor.href = url; anchor.download = filename; document.body.append(anchor); anchor.click(); anchor.remove(); setTimeout(() => URL.revokeObjectURL(url), 30000); status("file-status", `‘${filename}’ 다운로드를 요청했습니다. 기기의 다운로드 폴더에서 파일을 확인하세요.`); }
function fileAction(callback) { try { callback(); } catch (error) { status("file-status", error.message, true); } }
function exportRecords(format) {
  if (saving) { status("file-status", "저장·가져오기가 끝난 뒤 백업하세요. 처리 중인 기록을 빠뜨리지 않도록 내보내기를 기다립니다.", true); return; }
  const complete = refreshRecords();
  fileAction(() => {
    if (format === "json") download(`${DATA.kit_id}_observations.json`, JSON.stringify(backup(), null, 2), "application/json;charset=utf-8");
    else download(`${DATA.kit_id}_all.csv`, C.toCSV(records), "text/csv;charset=utf-8");
    if (!complete) status("file-status", "기존 임시 기록을 합치지 못해 현재 화면의 기록만 내보냈습니다. 이 파일을 보존하고 다른 창의 기록도 별도로 백업하세요.", true);
  });
}
for (const site of DATA.sites) { const option = document.createElement("option"); option.value = site.segment_id; option.textContent = `${site.site_id} · ${site.road_name} / ${site.seg_label}`; $("site").append(option); }
$("kit-label").textContent = `${DATA.sites.length}개 고정 후보 구간 · 첫 답사 후 확정`;
$("plan-count").textContent = `예비조사 제안: ${DATA.sites.length}개 구간 × 6회 = ${DATA.sites.length * 6}개 관측 계획. 계획은 실제 관측 기록에 포함되지 않습니다.`;
$("footer").textContent = `키트 ${DATA.kit_id} · 원천 GIS 기반 위치 도식 · 모델 점수와 과거 빈도를 관측 화면에 표시하지 않음 · 네트워크 연결 및 위치 수집 없음`;
try { const stored = localStorage.getItem(storageKey); if (stored !== null) records = C.mergeBackup([], JSON.parse(stored), DATA).records; status("storage-status", stored === null ? "아직 저장된 실제 관측이 없습니다. 첫 기록 후 임시 저장 상태를 확인하세요." : "이 브라우저에서 이전 실제 관측 기록을 복원했습니다. 원본 JSON도 별도 보관하세요."); }
catch { storageBlocked = true; storageWritable = false; status("storage-status", "이전 임시 기록에 접근하지 못했거나 형식이 달라 복원하지 못했습니다. 기존 값을 덮어쓰지 않습니다. 새 기록은 반드시 JSON 파일로 백업하세요.", true); }
$("site").addEventListener("change", changeSite); $("zoom-site").addEventListener("click", () => {mapMode="site";drawMap();}); $("zoom-all").addEventListener("click", () => {mapMode="all";drawMap();});
$("now").addEventListener("click", () => {$("observed-at").value=C.localNow();renderPreview();}); $("form").addEventListener("input", renderPreview); $("form").addEventListener("change", renderPreview);
$("form").addEventListener("submit", async event => {
  event.preventDefault(); if (saving) return;
  try {
    pending = C.validateRecord(collectRecord(), DATA);
    records = C.validateRecords([...records, pending], DATA);
    const id = pending.observation_id;
    setSaving(true); renderRecords(); status("form-status", "기록을 임시 저장하는 중입니다. 창을 닫지 마세요.");
    const saved = await persist(records);
    resetInputs(); renderRecords();
    status("form-status", `${saved ? "기록 저장 완료" : "화면에만 기록됨 · 지금 JSON 백업 필요"} · ${id}`, !saved);
  } catch (error) { status("form-status", error.message, true); }
  finally { setSaving(false); }
});
$("download-json").addEventListener("click", () => exportRecords("json"));
$("download-csv").addEventListener("click", () => exportRecords("csv"));
$("test-download").addEventListener("click", () => fileAction(() => download(`${DATA.kit_id}_download_test.txt`, "다운로드 시험 파일입니다. 실제 관측 자료가 아닙니다.\n", "text/plain;charset=utf-8")));
$("import-button").addEventListener("click", () => $("import").click());
$("import").addEventListener("change", async () => {
  if (saving) return;
  try {
    const file = $("import").files[0]; if (!file) return;
    if (file.size > 30000000) throw new Error("30MB 이하의 JSON 백업을 선택하세요.");
    setSaving(true);
    const result = C.mergeBackup(records, JSON.parse(await file.text()), DATA);
    records = result.records;
    const saved = await persist(records);
    renderRecords(); status("file-status", `${result.added}건을 새로 가져왔습니다. 같은 내용의 기존 ID는 중복 저장하지 않았습니다.${saved ? "" : " 임시 보관 실패: 합친 JSON을 지금 백업하세요."}`, !saved);
  } catch (error) { status("file-status", `가져오기 실패: ${error.message}`, true); }
  finally { $("import").value = ""; setSaving(false); }
});
window.addEventListener("storage", event => { if (!saving && (event.key === storageKey || event.key === null)) refreshRecords(); });
$("print").addEventListener("click", () => window.print()); window.addEventListener("beforeunload", event => { if (saving || (records.length && !storageWritable)) {event.preventDefault();event.returnValue="";} });
changeSite(); status("form-status", ""); renderRecords();
</script></body></html>
"""


def write_view(outdir: Path, payload: dict) -> Path:
    """이미 준비한 관측 구간으로 오프라인 기록 파일을 만든다."""
    if not isinstance(payload, dict) or not payload.get("kit_id"):
        raise ValueError("kit_id가 필요합니다")
    sites = payload.get("sites")
    if not isinstance(sites, list) or not sites:
        raise ValueError("실제 GIS 관측 구간이 필요합니다")
    needed = {
        "site_id", "segment_id", "road_name", "seg_label", "length_m",
        "coordinates", "start_lat", "start_lon", "end_lat", "end_lon",
    }
    if any(not needed.issubset(site) for site in sites):
        raise ValueError("관측 구간 정보가 부족합니다")
    if len({site["site_id"] for site in sites}) != len(sites) or len({site["segment_id"] for site in sites}) != len(sites):
        raise ValueError("현장 번호 또는 GIS 구간 ID가 중복됐습니다")

    def valid_line(line):
        return isinstance(line, list) and len(line) >= 2 and all(
            isinstance(point, list) and len(point) == 2
            and all(isinstance(v, (int, float)) and math.isfinite(v) for v in point)
            and -180 <= point[0] <= 180 and -90 <= point[1] <= 90
            for point in line
        )

    if any(not valid_line(site["coordinates"]) for site in sites):
        raise ValueError("관측 구간의 WGS84 선 좌표가 잘못됐습니다")
    if any(not valid_line(row["coordinates"]) for row in payload.get("context", [])):
        raise ValueError("배경 도로선의 WGS84 좌표가 잘못됐습니다")
    # 점수·빈도 등 다른 payload 필드는 HTML에 포함하지 않는다.
    safe = {
        "kit_id": str(payload["kit_id"]),
        "sites": [{key: site[key] for key in needed} for site in sites],
        "context": [
            {"road_name": row["road_name"], "coordinates": row["coordinates"]}
            for row in payload.get("context", [])
        ],
    }
    encoded = json.dumps(safe, ensure_ascii=False, allow_nan=False).replace("<", "\\u003c")
    print_rows, paper_rows = [], []
    for site in sites:
        cells = [
            site["site_id"], f'{site["road_name"]} / {site["seg_label"]}',
            f'{site["start_lat"]:.6f}, {site["start_lon"]:.6f}',
            f'{site["end_lat"]:.6f}, {site["end_lon"]:.6f}',
        ]
        print_rows.append("<tr>" + "".join(f"<td>{html.escape(str(cell))}</td>" for cell in cells) + "</tr>")
        paper_rows.append(
            f'<tr><td>{html.escape(str(site["site_id"]))}</td>'
            '<td>________</td><td>□ 확인</td><td>________</td><td>________</td><td>________________</td></tr>'
        )
    target = outdir / "observation_recorder.html"
    result = (_HTML.replace("__PAYLOAD__", encoded).replace("__CORE__", _CORE_JS)
              .replace("__PRINT_SITES__", "".join(print_rows)).replace("__PAPER_ROWS__", "".join(paper_rows)))
    target.write_text(result, encoding="utf-8")
    return target
