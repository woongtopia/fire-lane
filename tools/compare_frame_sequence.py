"""저장된 5초 프레임 실험을 고정 ROI/배경 정합으로 재검사하는 로컬 도구.

python tools/compare_frame_sequence.py --baseline-json <results.json> \
    --regions <regions.json> --output <new-directory>

numpy/Pillow와 로컬 실험용 OpenCV가 필요하다. 모델 추론·폭 산출·서버 등록은 하지 않는다.
원본 해시를 대조하며 새 출력 디렉터리만 생성한다. 기존 결과 덮어쓰기는 거절한다.
"""
from __future__ import annotations

import argparse
import hashlib
import json
import sys
import time
from collections import Counter
from dataclasses import asdict, replace
from datetime import UTC, datetime
from pathlib import Path

import cv2
import frame_change as fc
import frame_registration as fr
import numpy as np
from PIL import Image, ImageDraw, ImageFont


def digest(path):
    return hashlib.sha256(Path(path).read_bytes()).hexdigest()


def mask_from_polygons(polygons, shape):
    height, width = shape
    mask = np.zeros(shape, dtype=np.uint8)
    for polygon in polygons:
        xy = np.asarray(polygon, dtype=float)
        if xy.ndim != 2 or xy.shape[0] < 3 or xy.shape[1] != 2:
            raise ValueError("다각형에는 최소 세 개의 x,y 좌표가 필요합니다.")
        if not np.isfinite(xy).all() or (xy < 0).any() or (xy > 1).any():
            raise ValueError("영역 좌표는 유한한 0~1 정규화 좌표여야 합니다.")
        points = np.rint(xy * [width - 1, height - 1]).astype(np.int32)
        cv2.fillPoly(mask, [points], 1)
    return mask.astype(bool)


def source_roi(polygon, size):
    width, height = size
    return [[float(x) * (width - 1), float(y) * (height - 1)] for x, y in polygon]


def warp(array, matrix, shape, flags=cv2.INTER_LINEAR):
    return cv2.warpAffine(array, matrix, shape[::-1], flags=flags,
                          borderMode=cv2.BORDER_CONSTANT, borderValue=0)


def overlay(rgb, debug, watch, static):
    canvas = np.asarray(rgb, dtype=np.float32).copy()
    if debug:
        b = debug['block']
        blocks = np.kron(debug['changed_blocks'], np.ones((b, b), dtype=bool))
        blocks = blocks[:canvas.shape[0], :canvas.shape[1]]
        canvas[debug['excluded']] = canvas[debug['excluded']] * .55 + [27, 63, 104]
        canvas[blocks] = canvas[blocks] * .45 + [126.5, 22, 22]
    for mask, color in [(static, [40, 150, 255]), (watch, [20, 220, 100])]:
        edge = cv2.morphologyEx(mask.astype(np.uint8), cv2.MORPH_GRADIENT,
                               np.ones((3, 3), dtype=np.uint8)).astype(bool)
        canvas[edge] = color
    return Image.fromarray(canvas.clip(0, 255).astype(np.uint8))


def serial_registration(reg):
    return {'success': bool(reg['success']), 'code': reg['code'],
            'metrics': reg.get('metrics', {}),
            'matrix_current_to_anchor': (np.asarray(reg['matrix']).tolist()
                                         if reg.get('matrix') is not None else None)}


def run(args):
    cv2.setNumThreads(1)
    cv2.setRNGSeed(0)
    baseline_path = Path(args.baseline_json).resolve()
    baseline = json.loads(baseline_path.read_text(encoding='utf-8'))
    region_path = Path(args.regions).resolve()
    region_doc = json.loads(region_path.read_text(encoding='utf-8'))
    by_id = {s['id']: s for s in region_doc['sequences']}
    output = Path(args.output).resolve()
    if output.exists():
        raise FileExistsError(f"기존 결과를 덮어쓰지 않습니다: {output}")
    all_frames = [f for s in baseline['sequences'] for f in s['input_frames']]
    for f in all_frames:
        if digest(f['path']) != f['sha256']:
            raise ValueError(f"기준 실행 뒤 원본이 달라졌습니다: {f['path']}")
    output.mkdir(parents=True)
    (output/'assets').mkdir()
    config = replace(fc.ChangeConfig(**baseline['config']), roi_margin_ratio=0.0)
    registration_config = fr.RegistrationConfig()
    font_path = args.font or r'C:\Windows\Fonts\malgun.ttf'
    font = ImageFont.truetype(font_path, 20)
    small = ImageFont.truetype(font_path, 15)
    result = {
        'schema': 'firelane.frame-calibration-experiment.v2',
        'created_at': datetime.now(UTC).isoformat(),
        'baseline_path': str(baseline_path), 'baseline_sha256': digest(baseline_path),
        'baseline_source': baseline['source'],
        'code_sha256': {p.name: digest(p) for p in [Path(__file__), Path(fc.__file__), Path(fr.__file__)]},
        'runtime': {'python': sys.version, 'numpy': np.__version__, 'opencv': cv2.__version__},
        'config': asdict(config), 'registration_config': asdict(registration_config),
        'regions': region_doc, 'regions_sha256': digest(region_path),
        'policy': {'sampling': baseline['sampling'], 'interval_seconds': 5,
                   'comparison': '직전 선택 사진과 비교; 모든 사진은 각 영상 첫 사진 좌표로 정합',
                   'roi_margin': '다각형에 차량 차체·도로 여유를 명시 포함하므로 자동 팽창 0',
                   'change_rule': '밝기/경계 변화 블록이 하나라도 있으면 changed; 크기 문턱 상향 없음',
                   'failure': '정합 실패는 uncertain/measure, 기존 폭 재사용하지 않음',
                   'scope': 'pair 비교 실험; AI 분할·통행폭·시간 확인·성공 측정 기준 교체는 미실행',
                   'evidence': '같은 자료로 보정 및 재확인; 독립 정확도 검증 아님'},
        'sequences': []}
    for seq in baseline['sequences']:
        region = by_id[seq['id']]
        sid = seq['id']
        selected = seq['selected_frames']
        rgbs = [fc.load_rgb(f['path']) for f in selected]
        prepared = [fc.prepare_frame(im, config) for im in rgbs]
        shape = prepared[0].gray.shape
        roi = source_roi(region['watch_roi'], rgbs[0].size)
        watch = mask_from_polygons([region['watch_roi']], shape)
        static = mask_from_polygons(region['static_polygons'], shape)
        core = mask_from_polygons([region['core_roi']], shape)
        approach = mask_from_polygons([region['approach_roi']], shape)
        # Static structure and the change watch region must remain separate.
        static &= ~watch
        regs, aligned, rendered = [], [], []
        out_seq = {'id': sid, 'name': seq['name'], 'selected_frames': [], 'pairs': [],
                   'input_count': seq['input_count'], 'selected_count': len(selected),
                   'excluded_tail_seconds': seq['excluded_tail_seconds']}
        for i, (f, prep, rgb) in enumerate(zip(selected, prepared, rgbs, strict=True)):
            start = time.perf_counter()
            if i == 0:
                reg = {'success': True, 'code': 'anchor', 'metrics': {},
                       'matrix': np.eye(2, 3), 'aligned_gray': prep.gray,
                       'valid_mask': np.ones(shape, dtype=bool)}
            elif prep.source_size != prepared[0].source_size:
                reg = {'success': False, 'code': 'size_mismatch', 'metrics': {}}
            else:
                reg = fr.register_background(prepared[0].gray, prep.gray,
                       static & ~prepared[0].saturated,
                       static & ~prep.saturated, config=registration_config)
            raw_rgb = np.asarray(rgb.resize(shape[::-1], Image.Resampling.BILINEAR))
            if reg['success']:
                sat = warp(prep.saturated.astype(np.float32), reg['matrix'], shape) > .01
                aligned.append(replace(prep, gray=reg['aligned_gray'], saturated=sat))
                rendered.append(warp(raw_rgb, reg['matrix'], shape))
            else:
                aligned.append(None)
                rendered.append(raw_rgb)
            regs.append(reg)
            entry = {k: f[k] for k in ['name', 'path', 'second', 'sha256']}
            entry['registration'] = serial_registration(reg)
            entry['registration_ms'] = round((time.perf_counter()-start)*1000, 2)
            entry['preview'] = f'assets/v{sid}_t{f["second"]:02d}_raw.jpg'
            entry['aligned_preview'] = f'assets/v{sid}_t{f["second"]:02d}_aligned.jpg'
            if not args.no_assets:
                Image.fromarray(raw_rgb).save(output/entry['preview'], quality=90)
                Image.fromarray(rendered[-1]).save(output/entry['aligned_preview'], quality=90)
            out_seq['selected_frames'].append(entry)
        guide = overlay(rendered[0], {}, watch, static)
        out_seq['region_guide'] = f'assets/v{sid}_regions.png'
        if not args.no_assets:
            guide.save(output/out_seq['region_guide'])
        for j in range(1, len(selected)):
            previous = seq['pairs'][j-1]
            debug = {}
            start = time.perf_counter()
            if aligned[j-1] is None or aligned[j] is None:
                change = fc._result('uncertain', 'scene_mismatch')
                change.update(code='registration_failed', reason='고정 배경 정합 품질이 부족해 비교를 보류합니다.')
                change['metrics']['registration_failures'] = [
                    {'second': selected[k]['second'], 'code': regs[k]['code']}
                    for k in [j-1,j] if not regs[k]['success']]
            else:
                valid = regs[j-1]['valid_mask'] & regs[j]['valid_mask']
                change = fc.compare_aligned_prepared(aligned[j-1], aligned[j], roi, config,
                          debug, valid_mask=valid, photometric_mask=static)
            elapsed = (time.perf_counter()-start)*1000
            change['method'] = 'static-background-roi-block-diff-v2'
            # A separate ROI-only arm helps distinguish the two corrections.
            roi_only = fc.compare_prepared(prepared[j-1], prepared[j], roi, config)
            record = {'from_second': selected[j-1]['second'], 'to_second': selected[j]['second'],
                      'reference': selected[j-1]['name'], 'current': selected[j]['name'],
                      'baseline_result': previous['result'], 'roi_only_result': roi_only,
                      'result': change, 'compare_aligned_ms': round(elapsed, 2),
                      'baseline_comparison_path': str(baseline_path.parent/previous['comparison']),
                      'baseline_overlay_path': str(baseline_path.parent/previous['overlay']),
                      'comparison': f'assets/v{sid}_{selected[j-1]["second"]:02d}_{selected[j]["second"]:02d}_compare.jpg',
                      'overlay': f'assets/v{sid}_{selected[j-1]["second"]:02d}_{selected[j]["second"]:02d}_overlay.png'}
            if debug:
                b = debug['block']
                core_blocks = fc._block_mean(core, b) > 0
                approach_blocks = fc._block_mean(approach, b) > 0
                change['metrics']['core_changed_blocks'] = int((debug['changed_blocks'] & core_blocks).sum())
                change['metrics']['approach_changed_blocks'] = int((debug['changed_blocks'] & approach_blocks).sum())
            else:
                change['metrics']['core_changed_blocks'] = None
                change['metrics']['approach_changed_blocks'] = None
            if not args.no_assets:
                view = (overlay(rendered[j], debug, watch, static) if regs[j]['success']
                        else Image.fromarray(rendered[j]))
                view.save(output/record['overlay'])
                panel = Image.new('RGB', (960, 680), (248, 249, 251))
                draw = ImageDraw.Draw(panel)
                label = {'changed':'변화 검출','unchanged':'변화 미검출','uncertain':'비교 보류','identical':'동일 사진'}[change['status']]
                draw.text((12,6), f'영상 {sid} · {record["from_second"]}초 → {record["to_second"]}초 · 보정 후 {label}', font=font, fill=(20,24,35))
                before_title = '이전 사진 · 기준 좌표' if regs[j-1]['success'] else '이전 사진 · 정합 실패 원본'
                after_title = '현재 사진 · 정합 후' if regs[j]['success'] else '현재 사진 · 정합 실패 원본'
                overlay_title = '변화 영역 · 정합 좌표' if debug else f'{label} · 변화 마스크 없음'
                for k, (arr, title) in enumerate([(rendered[j-1], before_title), (rendered[j], after_title), (np.asarray(view), overlay_title)]):
                    im = Image.fromarray(arr); im.thumbnail((310,552))
                    panel.paste(im, (k*320+5,65))
                    draw.text((k*320+8,38), title, font=small, fill=(30,34,45))
                draw.text((12,622), '초록: 감시영역 / 파란 테두리: 정합용 고정 배경 / 빨강: 변화 블록', font=small, fill=(40,45,55))
                draw.text((12,647), '같은 자료로 보정·재확인한 결과이며 AI 분할·폭 계산은 실행하지 않음', font=small, fill=(40,45,55))
                panel.save(output/record['comparison'], quality=91)
            out_seq['pairs'].append(record)
        out_seq['counts'] = {key: dict(Counter(p[key]['status'] for p in out_seq['pairs']))
                             for key in ['baseline_result','roi_only_result','result']}
        result['sequences'].append(out_seq)
        print(json.dumps({'video':sid,'counts':out_seq['counts'],
                          'registration_failures':[{'second':f['second'],**f['registration']} for f in out_seq['selected_frames'] if not f['registration']['success']]},ensure_ascii=False), flush=True)
    result['summary'] = {'inputs': len(all_frames), 'selected':sum(s['selected_count'] for s in result['sequences']),
                         'pairs': sum(len(s['pairs']) for s in result['sequences']),
                         'counts': {key: dict(Counter(p[key]['status'] for s in result['sequences'] for p in s['pairs']))
                                    for key in ['baseline_result','roi_only_result','result']}}
    result['input_integrity'] = {'count':len(all_frames),
        'matches_baseline_after_run':all(digest(f['path'])==f['sha256'] for f in all_frames)}
    (output/'results.json').write_text(json.dumps(result,ensure_ascii=False,indent=2),encoding='utf-8')
    (output/'regions.json').write_bytes(region_path.read_bytes())
    print(json.dumps(result['summary'],ensure_ascii=False))
    if not result['input_integrity']['matches_baseline_after_run']:
        raise RuntimeError('실행 중 원본 해시가 달라졌습니다.')
    if not args.no_assets:
        from render_frame_comparison import render_report
        render_report(output)


def main():
    if hasattr(sys.stdout, 'reconfigure'):
        sys.stdout.reconfigure(encoding='utf-8')
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--baseline-json', required=True)
    parser.add_argument('--regions', required=True)
    parser.add_argument('--output', required=True)
    parser.add_argument('--font')
    parser.add_argument('--no-assets', action='store_true', help='계산 검토용: 이미지는 만들지 않음')
    run(parser.parse_args())


if __name__ == '__main__':
    main()
