"""Render an offline Korean comparison report from an existing v2 experiment.

Usage: python tools/render_frame_comparison.py --output <experiment-directory>
Only results.json and its existing image assets are read; no model inference runs.
The baseline comparison previews are copied into this report's assets directory.
"""
from __future__ import annotations

import argparse
import csv
import hashlib
import html
import json
import re
import shutil
from collections import Counter
from pathlib import Path

ARMS = [('baseline_result', '보정 전'), ('roi_only_result', '감시영역만 조정'),
        ('result', '감시영역 + 정합 보정')]
STATUSES = [('changed', '변화 검출'), ('unchanged', '변화 미검출'),
            ('uncertain', '비교 보류'), ('identical', '동일 사진'), ('invalid', '입력 오류')]


def _asset(output: Path, value: str) -> str:
    path = (output / value).resolve()
    if not path.is_relative_to((output / 'assets').resolve()) or not path.is_file():
        raise ValueError(f'보고서 이미지가 assets 안에 없거나 읽을 수 없습니다: {value}')
    return path.relative_to(output).as_posix()


def _copy_baseline(output: Path, source: str, stem: str) -> str:
    original = Path(source)
    if not original.is_file() or original.suffix.lower() not in {'.jpg', '.jpeg', '.png'}:
        raise ValueError(f'보정 전 비교 이미지를 읽을 수 없습니다: {source}')
    target = output / 'assets' / (stem + original.suffix.lower())
    if target.exists():
        if hashlib.sha256(target.read_bytes()).digest() != hashlib.sha256(original.read_bytes()).digest():
            raise FileExistsError(f'다른 내용의 기존 보고서 이미지를 덮어쓰지 않습니다: {target}')
    else:
        shutil.copy2(original, target)
    return target.relative_to(output).as_posix()


def _counts(pairs, arm):
    return Counter(pair[arm]['status'] for pair in pairs)


def _count_table(pairs, caption):
    headings = ''.join(f'<th scope="col">{title}</th>' for _, title in STATUSES)
    rows = []
    for arm, title in ARMS:
        counts = _counts(pairs, arm)
        cells = ''.join(f'<td>{counts[status]}</td>' for status, _ in STATUSES)
        rows.append(f'<tr><th scope="row">{title}</th>{cells}</tr>')
    return (f'<div class="scroll"><table><caption>{html.escape(caption)}</caption>'
            f'<thead><tr><th scope="col">설정</th>{headings}</tr></thead>'
            '<tbody>' + ''.join(rows) + '</tbody></table></div>')


def _write_csv(output, sequences):
    columns = ['video', 'from_second', 'to_second', 'reference', 'current']
    for arm, _ in ARMS:
        columns.extend([f'{arm}_status', f'{arm}_code', f'{arm}_changed_blocks'])
    columns.extend(['current_registration_success', 'current_registration_code',
                    'registration_inliers', 'registration_median_residual_px',
                    'registration_background_ncc', 'core_changed_blocks',
                    'approach_changed_blocks', 'compare_aligned_ms'])
    with (output / 'comparisons.csv').open('w', encoding='utf-8-sig', newline='') as stream:
        writer = csv.DictWriter(stream, fieldnames=columns)
        writer.writeheader()
        for sequence in sequences:
            for pair in sequence['pairs']:
                registration = pair['current_frame']['registration']
                metrics = registration.get('metrics', {})
                row = {'video': sequence['id'], **{key: pair[key] for key in
                       ['from_second', 'to_second', 'reference', 'current']}}
                for arm, _ in ARMS:
                    result = pair[arm]
                    row.update({f'{arm}_status': result['status'],
                                f'{arm}_code': result['code'],
                                f'{arm}_changed_blocks': result.get('metrics', {}).get('changed_blocks')})
                row.update(current_registration_success=registration['success'],
                           current_registration_code=registration['code'],
                           registration_inliers=metrics.get('inliers'),
                           registration_median_residual_px=metrics.get('median_residual_px'),
                           registration_background_ncc=metrics.get('background_ncc'),
                           core_changed_blocks=pair['result'].get('metrics', {}).get('core_changed_blocks'),
                           approach_changed_blocks=pair['result'].get('metrics', {}).get('approach_changed_blocks'),
                           compare_aligned_ms=pair.get('compare_aligned_ms'))
                writer.writerow(row)


def render_report(output_dir: Path) -> Path:
    """Create index.html and comparisons.csv, returning the local HTML path."""
    output = Path(output_dir).resolve()
    result = json.loads((output / 'results.json').read_text(encoding='utf-8'))
    if result.get('schema') != 'firelane.frame-calibration-experiment.v2':
        raise ValueError('지원하는 결과 형식은 firelane.frame-calibration-experiment.v2입니다.')
    if not result.get('sequences'):
        raise ValueError('보고서를 만들 비교 영상이 없습니다.')

    sequences, archive, per_video = [], [], []
    for sequence in result['sequences']:
        sid = int(sequence['id'])
        frames = {frame['second']: frame for frame in sequence['selected_frames']}
        title = re.sub(r'^영상\d+_', '', sequence['name']).removesuffix('_1초간격').replace('_', ' ')
        entry = {'id': sid, 'title': title, 'pairs': [],
                 'region_guide': _asset(output, sequence['region_guide'])}
        for pair in sequence['pairs']:
            start, end = int(pair['from_second']), int(pair['to_second'])
            item = {key: pair[key] for key in ['from_second', 'to_second', 'reference', 'current',
                    'baseline_result', 'roi_only_result', 'result', 'compare_aligned_ms']}
            item['comparison'] = _asset(output, pair['comparison'])
            item['overlay'] = _asset(output, pair['overlay'])
            item['baseline_comparison'] = _copy_baseline(
                output, pair['baseline_comparison_path'], f'baseline_v{sid}_{start:02d}_{end:02d}_compare')
            item['baseline_overlay'] = _copy_baseline(
                output, pair['baseline_overlay_path'], f'baseline_v{sid}_{start:02d}_{end:02d}_overlay')
            for second, name in [(start, 'reference_frame'), (end, 'current_frame')]:
                frame = frames[second]
                item[name] = {'second': second, 'name': frame['name'],
                              'registration': frame['registration'],
                              'preview': _asset(output, frame['preview']),
                              'aligned_preview': _asset(output, frame['aligned_preview'])}
            entry['pairs'].append(item)
        if not entry['pairs']:
            raise ValueError(f'영상 {sid}에 비교 쌍이 없습니다.')
        entry['counts'] = {arm: dict(_counts(entry['pairs'], arm)) for arm, _ in ARMS}
        sequences.append(entry)
        per_video.append(_count_table(entry['pairs'], f'영상 {sid} · {title}'))
        links = []
        for pair in entry['pairs']:
            label = f'{pair["from_second"]}→{pair["to_second"]}초'
            status = dict(STATUSES).get(pair['result']['status'], pair['result']['status'])
            links.append(f'<a href="{html.escape(pair["comparison"], quote=True)}" target="_blank" rel="noopener">'
                         f'<img loading="lazy" src="{html.escape(pair["comparison"], quote=True)}" '
                         f'alt="영상 {sid} {label} 보정 비교"><span>{label} · {html.escape(status)}</span></a>')
        archive.append(f'<h3>영상 {sid} · {html.escape(title)}</h3><div class="archive">'
                       + ''.join(links) + '</div>')

    pairs = [pair for sequence in sequences for pair in sequence['pairs']]
    inputs = sum(sequence['input_count'] for sequence in result['sequences'])
    selected = sum(len(sequence['selected_frames']) for sequence in result['sequences'])
    totals = _counts(pairs, 'result')
    integrity = result.get('input_integrity', {})
    verified = integrity.get('matches_baseline_after_run') is True
    hash_note = (f'원본 {integrity.get("count", inputs)}장: 실행 후 SHA-256이 보정 전 기록과 모두 같습니다.'
                 if verified else '원본 해시의 일치가 확인되지 않았습니다. results.json의 input_integrity를 확인하세요.')
    dataset = json.dumps({'sequences': sequences}, ensure_ascii=False, separators=(',', ':'))
    dataset = dataset.replace('<', '\\u003c').replace('>', '\\u003e').replace('&', '\\u0026')
    replacements = {
        '@@INPUTS@@': str(inputs), '@@SELECTED@@': str(selected), '@@PAIRS@@': str(len(pairs)),
        '@@CHANGED@@': str(totals['changed']), '@@UNCHANGED@@': str(totals['unchanged']),
        '@@UNCERTAIN@@': str(totals['uncertain']), '@@HASH_NOTE@@': html.escape(hash_note),
        '@@HASH_CLASS@@': 'verified' if verified else 'unverified',
        '@@SUMMARY_TABLE@@': _count_table(pairs, f'전체 {len(pairs)}쌍 · 같은 사진의 설정별 결과'),
        '@@VIDEO_TABLES@@': ''.join(per_video), '@@ARCHIVE@@': ''.join(archive),
        '@@DATASET@@': dataset,
        '@@CREATED@@': html.escape(str(result.get('created_at', '기록 없음'))),
    }
    document = TEMPLATE
    for marker, value in replacements.items():
        document = document.replace(marker, value)
    review_path = output / 'review.json'
    if review_path.is_file():
        review = json.loads(review_path.read_text(encoding='utf-8'))
        items = ''.join('<li>' + html.escape(str(item)) + '</li>'
                        for item in review.get('observations', []))
        panel = '<section class="panel"><h2>육안 재확인과 남은 부분</h2><ul>' + items + '</ul></section>'
        document = document.replace('<section class="panel"', panel + '<section class="panel"', 1)
    _write_csv(output, sequences)
    target = output / 'index.html'
    target.write_text(document, encoding='utf-8')
    return target


TEMPLATE = r'''<!doctype html>
<html lang="ko"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>FireLane · 이미지 비교 보정 결과</title>
<style>
:root{color-scheme:light;--ink:#1b2a39;--muted:#526373;--bg:#f1f4f6;--paper:#fff;--line:#d7e0e6;--blue:#164f78;--red:#a92e3a;--green:#176745;--amber:#895512}
*{box-sizing:border-box}body{margin:0;background:var(--bg);color:var(--ink);font:15px/1.65 "Malgun Gothic",system-ui,sans-serif}main{max-width:1380px;margin:auto;padding:28px 24px 50px}h1{font-size:28px;line-height:1.4;margin:0 0 12px}h2{font-size:21px;margin:0 0 15px}h3{font-size:17px;margin:16px 0 10px}p{margin:8px 0 14px}a{color:var(--blue)}.muted{color:var(--muted)}.eyebrow{font-size:13px;color:var(--blue);font-weight:700}.intro{max-width:1020px}.panel{background:var(--paper);border:1px solid var(--line);border-radius:10px;padding:22px;margin-top:20px}.stats{display:grid;grid-template-columns:repeat(4,1fr);gap:10px;margin-top:20px}.stat{background:white;border:1px solid var(--line);border-radius:8px;padding:14px}.stat strong{display:block;font-size:24px;line-height:1.4}.stat span{font-size:13px;color:var(--muted)}button,select{font:inherit;font-size:14px;color:var(--ink);background:white;border:1px solid var(--line);border-radius:7px;padding:8px 12px;cursor:pointer}button:hover,select:hover{border-color:var(--blue)}button:focus-visible,a:focus-visible,select:focus-visible{outline:3px solid #5e9fd1;outline-offset:2px}button:disabled{opacity:.45;cursor:default}button[aria-pressed=true]{background:var(--blue);border-color:var(--blue);color:white}.videos{display:flex;flex-wrap:wrap;gap:8px}.videos button{flex:1;min-width:185px;text-align:left;line-height:1.5}.videos small{display:block;margin-top:5px;font-size:12px}.controls{display:flex;flex-wrap:wrap;align-items:center;gap:9px;margin:16px 0 10px}.timeline{display:flex;flex-wrap:wrap;gap:7px;margin:14px 0 18px}.timeline button{min-width:86px;font-size:13px;padding:7px}.timeline small{display:block;font-size:11px}.timeline .changed{background:#fff0f0;color:var(--red)}.timeline .unchanged,.timeline .identical{background:#ecf7f0;color:var(--green)}.timeline .uncertain,.timeline .invalid{background:#fff4df;color:var(--amber)}.timeline button[aria-pressed=true]{outline:2px solid var(--blue);outline-offset:1px;font-weight:700}.badges{display:flex;flex-wrap:wrap;gap:8px;margin:10px 0 12px}.badge{font-size:13px;padding:5px 9px;border-radius:5px;background:#f1f4f6}.badge.changed{background:#fff0f0;color:var(--red)}.badge.unchanged,.badge.identical{background:#ecf7f0;color:var(--green)}.badge.uncertain,.badge.invalid{background:#fff4df;color:var(--amber)}.views{display:flex;gap:7px;flex-wrap:wrap;margin:14px 0}.frames{display:grid;grid-template-columns:repeat(2,minmax(0,1fr));gap:16px}.frames.single{grid-template-columns:1fr;max-width:540px;margin:auto}.frames.portrait{max-width:950px;margin:auto}.frames figure{margin:0;min-width:0}.frames figcaption{font-size:14px;font-weight:700;margin-bottom:6px}.frames a{display:block}.frames img{display:block;width:100%;height:auto;background:#e9edf0;border:1px solid var(--line);border-radius:5px}.frames.portrait img{max-height:720px;object-fit:contain}.frames .caption-note{font-size:12px;font-weight:400;color:var(--muted);display:block}.explain{font-size:14px;background:#f2f6f9;border-left:3px solid var(--blue);padding:12px 15px;margin-top:16px}.metrics{font-size:13px;color:var(--muted);overflow-wrap:anywhere}.legend{font-size:12px;color:var(--muted);margin:10px 0}.downloads{display:flex;gap:18px;flex-wrap:wrap;margin-top:16px;font-size:14px}.scroll{overflow-x:auto}table{border-collapse:collapse;width:100%;font-size:14px;margin-bottom:18px}caption{text-align:left;font-weight:700;padding:0 0 9px}th,td{border-bottom:1px solid var(--line);padding:10px;white-space:nowrap;text-align:right}th:first-child{text-align:left}thead{background:#f3f6f8}tbody th{font-weight:500}details summary{font-size:17px;font-weight:700;cursor:pointer}details[open] summary{margin-bottom:14px}li{margin:7px 0}.archive{display:grid;grid-template-columns:repeat(2,minmax(0,1fr));gap:14px}.archive a{text-decoration:none;font-size:13px}.archive img{width:100%;display:block;border:1px solid var(--line)}.archive span{display:block;margin-top:5px}.verified{color:var(--green)}.unverified{color:var(--red);font-weight:700}pre{white-space:pre-wrap;overflow-wrap:anywhere;font-size:12px;background:#f4f6f8;padding:12px;max-height:400px;overflow:auto}.footer{font-size:12px;color:var(--muted);margin-top:20px}.noscript{padding:12px;background:#fff4df}
@media(max-width:750px){main{padding:20px 12px 40px}h1{font-size:24px}.panel{padding:15px}.stats{grid-template-columns:repeat(2,1fr)}.frames{grid-template-columns:1fr}.frames.portrait{grid-template-columns:repeat(2,minmax(0,1fr));gap:8px}.videos button{min-width:150px}.archive{grid-template-columns:1fr}.frames figcaption{font-size:13px}}
@media print{body{background:white}main{padding:0}.controls,.videos,.timeline,.views,.downloads{display:none}.panel{break-inside:avoid}.frames{grid-template-columns:repeat(2,minmax(0,1fr))}}
</style></head><body><main>
<header><p class="eyebrow">FIRELANE · 로컬 프레임 비교 실험</p><h1>감시영역과 흔들림 보정 결과</h1><p class="intro">1초 간격 캡처에서 <strong>0·5·10…초</strong>를 골라 직전 선택 사진과 비교했습니다. 감시영역을 조정하고, 고정된 배경으로 사진 위치를 맞춘 결과를 보정 전과 대조합니다.</p><p class="muted intro">같은 자료로 보정하고 다시 확인한 결과입니다. 객체별 정답 정확도나 통행폭 정확도를 검증한 것은 아닙니다.</p></header>
<div class="stats"><div class="stat"><strong>@@INPUTS@@장 → @@SELECTED@@장</strong><span>원본 캡처 → 선택 사진 · @@PAIRS@@쌍</span></div><div class="stat"><strong>@@CHANGED@@쌍</strong><span>보정 후 변화 검출</span></div><div class="stat"><strong>@@UNCHANGED@@쌍</strong><span>보정 후 변화 미검출</span></div><div class="stat"><strong>@@UNCERTAIN@@쌍</strong><span>보정 후 비교 보류</span></div></div>
<section class="panel" aria-labelledby="viewer-title"><h2 id="viewer-title">사진으로 비교하기</h2><noscript><p class="noscript">화면 조작에는 JavaScript가 필요합니다. 아래 전체 비교 이미지와 표는 JavaScript 없이 볼 수 있습니다.</p></noscript><div class="videos" id="videos" aria-label="영상 선택"></div><div class="controls"><button id="prev" type="button">← 이전</button><button id="play" type="button" aria-pressed="false">5초마다 넘기기</button><button id="next" type="button">다음 →</button><span id="position" class="muted"></span><span class="metrics">저장된 결과를 넘깁니다. 분석을 다시 실행하지 않습니다.</span></div><div class="timeline" id="timeline" aria-label="비교 구간 선택"></div><h3 id="pair-title"></h3><div class="badges" id="badges"></div>
<div class="views" aria-label="보기 선택"><button type="button" data-view="comparison" aria-pressed="true">보정 전·후 비교</button><button type="button" data-view="overlay" aria-pressed="false">변화 표시 확대</button><button type="button" data-view="alignment" aria-pressed="false">현재 사진 정합 확인</button><button type="button" data-view="regions" aria-pressed="false">감시·고정 배경 영역</button></div><div class="frames" id="frames"></div><p class="legend" id="legend"></p><p class="explain" id="reason" aria-live="polite"></p><p class="metrics" id="metrics"></p><p class="metrics" id="registration"></p><details><summary>선택 구간의 수치와 정합 기록</summary><pre id="record"></pre></details></section>
<section class="panel"><h2>설정별 결과</h2>@@SUMMARY_TABLE@@<p class="muted">변화 미검출은 이 감시영역과 설정에서 변화 블록이 남지 않았다는 뜻입니다. 작은 변화나 가려진 물체까지 없음을 보장하지 않습니다. 변화 검출도 차량·주차·통행폭 변화의 확정 판정은 아닙니다.</p><details><summary>영상별 수치</summary>@@VIDEO_TABLES@@</details><p class="@@HASH_CLASS@@">@@HASH_NOTE@@</p><div class="downloads"><a href="results.json" download>입력·설정·원본 결과 JSON</a><a href="comparisons.csv" download>비교 수치 CSV</a><a href="regions.json" download>고정 영역 좌표 JSON</a></div></section>
<section class="panel"><h2>읽는 방법과 범위</h2><ul><li><strong>고정 좌표:</strong> 각 영상 첫 사진을 기준으로 모든 사진을 정합했습니다. 보정 후 감시영역·변화 블록·좌표는 이 기준 사진의 좌표입니다. 현재 원본 사진 좌표와 다를 수 있습니다.</li><li><strong>정합 품질:</strong> 고정 배경의 대응점 수·분포·잔차·변환 크기 등을 확인합니다. 품질 검사를 통과하지 못한 쌍은 비교를 보류하며, 변화 미검출로 처리하지 않습니다. 보류 화면의 빨간 표시가 없다고 변화가 없는 것은 아닙니다.</li><li><strong>변화 기준:</strong> 보정 후에도 변화 블록이 하나라도 남으면 검출합니다. 단순히 작은 변화 블록을 일괄 삭제하는 보정은 적용하지 않았습니다. 그림자·사람·잔차가 포함될 수 있습니다.</li><li><strong>비교 기준:</strong> 이번 결과는 직전 5초 선택 사진과의 비교입니다. 마지막으로 정상 폭을 계산한 사진을 기준으로 유지하는 운영 정책은 실행하지 않았습니다.</li><li><strong>실행 범위:</strong> AI 이미지 분할, 통행폭 계산, 실제 폭 재사용, 서비스 등록은 실행하지 않았습니다. 결과의 measure/reuse는 비교기의 후속 동작 제안입니다.</li><li><strong>검증 범위:</strong> 같은 자료를 보정과 재확인에 사용했습니다. 독립 검증·오검출률·정확도·실시간 5초 처리 성능을 평가한 결과는 아닙니다.</li><li>파일명의 상대 시각을 사용했습니다. 5초 배수가 아닌 마지막 잔여 구간은 제외했습니다. 촬영 시계의 절대 정확도는 검증하지 않았습니다.</li></ul></section>
<section class="panel"><details><summary>전체 보정 비교 이미지 · @@PAIRS@@쌍</summary>@@ARCHIVE@@</details></section><p class="footer">결과 생성 시각: @@CREATED@@ · 이 화면은 결과 폴더 안의 자료만 읽으며 외부 네트워크를 사용하지 않습니다.</p>
</main><script id="dataset" type="application/json">@@DATASET@@</script><script>
'use strict';
const data=JSON.parse(document.getElementById('dataset').textContent);
const el=id=>document.getElementById(id);
const statusName={changed:'변화 검출',unchanged:'변화 미검출',uncertain:'비교 보류',identical:'동일 사진',invalid:'입력 오류'};
const arms=[['baseline_result','보정 전'],['roi_only_result','영역만 조정'],['result','영역 + 정합']];
let sequenceIndex=0,pairIndex=0,view='comparison',timer=null;
function stop(){if(timer!==null)clearInterval(timer);timer=null;el('play').textContent='5초마다 넘기기';el('play').setAttribute('aria-pressed','false');}
function selectVideo(index){stop();sequenceIndex=index;pairIndex=0;render();}
function selectPair(index){stop();pairIndex=index;render();}
function addFrame(title,path,note){const figure=document.createElement('figure');const caption=document.createElement('figcaption');caption.textContent=title;const small=document.createElement('span');small.className='caption-note';small.textContent=note;caption.append(small);const link=document.createElement('a');link.href=path;link.target='_blank';link.rel='noopener';const image=document.createElement('img');image.src=path;image.alt=title;link.append(image);figure.append(caption,link);el('frames').append(figure);}
function renderImages(sequence,pair){el('frames').replaceChildren();el('frames').className='frames';const current=pair.current_frame;const registered=current.registration.success;
 if(view==='comparison'){addFrame('보정 전',pair.baseline_comparison,'이전 사진 · 현재 사진 · 기존 변화 표시');addFrame('보정 후',pair.comparison,'기준 좌표에 맞춘 사진과 변화 표시 · 클릭하면 확대');}
 else if(view==='overlay'){el('frames').classList.add('portrait');addFrame('보정 전 변화 표시',pair.baseline_overlay,'원본 현재 사진 좌표');addFrame('보정 후 변화 표시',pair.overlay,'첫 사진의 기준 좌표 · 비교 보류일 때는 변화 판정 없음');}
 else if(view==='alignment'){el('frames').classList.add('portrait');addFrame(`현재 ${current.second}초 · 원본`,current.preview,current.name);addFrame(registered?`현재 ${current.second}초 · 정합 후`:`현재 ${current.second}초 · 정합 실패`,current.aligned_preview,registered?'이 영상 첫 사진의 고정 배경에 위치를 맞춘 사진':'정합 결과가 없어 원본을 표시합니다.');}
 else {el('frames').classList.add('single');addFrame('첫 사진에 고정한 영역',sequence.region_guide,'초록: 감시영역 · 파랑: 정합용 고정 배경');}
 el('legend').textContent=view==='alignment'?'정합은 작은 이동·회전·스케일을 보정합니다. 빈 가장자리는 비교 가능한 공통 영역에서 제외합니다.':'보정 후 초록: 감시영역 / 파란 테두리: 고정 배경 / 빨강: 변화 블록 / 파란 채움: 과노출·정합 가장자리 등 비교 제외. 보정 전 노란 테두리는 기존 여유영역입니다.';
 document.querySelectorAll('[data-view]').forEach(button=>button.setAttribute('aria-pressed',String(button.dataset.view===view)));
}
function render(){const sequence=data.sequences[sequenceIndex],pair=sequence.pairs[pairIndex],result=pair.result,metrics=result.metrics||{};
 el('videos').replaceChildren();data.sequences.forEach((item,index)=>{const button=document.createElement('button');button.type='button';button.setAttribute('aria-pressed',String(index===sequenceIndex));button.textContent=`영상 ${item.id} · ${item.title}`;const small=document.createElement('small');const counts=item.counts.result;small.textContent=`변화 ${counts.changed||0} · 미검출 ${counts.unchanged||0} · 보류 ${counts.uncertain||0}`;button.append(small);button.onclick=()=>selectVideo(index);el('videos').append(button);});
 el('timeline').replaceChildren();sequence.pairs.forEach((item,index)=>{const button=document.createElement('button');button.type='button';button.className=item.result.status;button.setAttribute('aria-pressed',String(index===pairIndex));button.textContent=`${item.from_second}→${item.to_second}초`;const small=document.createElement('small');small.textContent=statusName[item.result.status]||item.result.status;button.append(small);button.onclick=()=>selectPair(index);el('timeline').append(button);});
 el('pair-title').textContent=`영상 ${sequence.id} · ${pair.from_second}초 → ${pair.to_second}초`;
 el('badges').replaceChildren();arms.forEach(([key,title])=>{const badge=document.createElement('span');badge.className='badge '+pair[key].status;badge.textContent=`${title}: ${statusName[pair[key].status]||pair[key].status}`;el('badges').append(badge);});
 el('position').textContent=`${pairIndex+1} / ${sequence.pairs.length}쌍`;el('prev').disabled=pairIndex===0;el('next').disabled=pairIndex===sequence.pairs.length-1;
 const explanations={changed:'감시영역에 밝기·경계 변화가 남았습니다. 차량뿐 아니라 사람·그림자·정합 잔차가 포함될 수 있어, 후속 분석 대상으로 제안합니다.',unchanged:'이 감시영역에서 설정 기준을 넘는 변화 블록이 남지 않았습니다. 후속 분석 생략 후보이며, 실제 폭 재사용을 실행한 것은 아닙니다.',uncertain:'정합 또는 비교 품질이 충분하지 않아 판정을 보류했습니다. 변화 미검출로 간주하지 않으며 후속 분석을 제안합니다.',identical:'원본 픽셀이 같은 사진입니다. 영상 정지 가능성은 별도로 확인해야 합니다.',invalid:'입력을 읽을 수 없어 이 쌍의 비교를 완료하지 못했습니다.'};
 el('reason').textContent=explanations[result.status]||'세부 기록에서 상태를 확인하세요.';
 const number=value=>value===undefined||value===null?'—':String(value);
 el('metrics').textContent=`변화 블록 ${number(metrics.changed_blocks)} / 감시 블록 ${number(metrics.roi_blocks)} · 주요 통행구간 ${number(metrics.core_changed_blocks)} · 접근구간 ${number(metrics.approach_changed_blocks)} · 비교 ${number(pair.compare_aligned_ms)}ms (AI 처리시간 아님)`;
 const registration=pair.current_frame.registration,rm=registration.metrics||{},previousRegistration=pair.reference_frame.registration;
 const registrationLabel=registration=>registration.code==='anchor'?'기준 사진':registration.success?'통과':`보류 (${registration.code})`;
 el('registration').textContent=`이전 사진 정합: ${registrationLabel(previousRegistration)} / 현재 사진 정합: ${registrationLabel(registration)}`+(registration.success?` · 현재 대응점 ${number(rm.inliers)} · 중앙 잔차 ${number(rm.median_residual_px)}px · 고정 배경 상관 ${number(rm.background_ncc)}`:'');
 el('record').textContent=JSON.stringify({reference:pair.reference,current:pair.current,baseline:pair.baseline_result,roi_only:pair.roi_only_result,calibrated:pair.result,reference_registration:pair.reference_frame.registration,current_registration:pair.current_frame.registration},null,2);
 renderImages(sequence,pair);
}
el('prev').onclick=()=>selectPair(Math.max(0,pairIndex-1));el('next').onclick=()=>selectPair(Math.min(data.sequences[sequenceIndex].pairs.length-1,pairIndex+1));
el('play').onclick=()=>{if(timer!==null){stop();return;}if(pairIndex===data.sequences[sequenceIndex].pairs.length-1){pairIndex=0;render();}el('play').textContent='일시정지';el('play').setAttribute('aria-pressed','true');timer=setInterval(()=>{if(pairIndex>=data.sequences[sequenceIndex].pairs.length-1){stop();return;}pairIndex+=1;render();if(pairIndex===data.sequences[sequenceIndex].pairs.length-1)stop();},5000);};
document.querySelectorAll('[data-view]').forEach(button=>{button.onclick=()=>{view=button.dataset.view;renderImages(data.sequences[sequenceIndex],data.sequences[sequenceIndex].pairs[pairIndex]);};});
document.addEventListener('visibilitychange',()=>{if(document.hidden)stop();});window.addEventListener('pagehide',stop);render();
</script></body></html>'''


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--output', required=True, type=Path)
    args = parser.parse_args()
    print(render_report(args.output))


if __name__ == '__main__':
    main()
