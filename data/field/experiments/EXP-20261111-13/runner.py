"""EXP13: measured processor/CPU inference using the frozen EXP12 engine unchanged."""
from __future__ import annotations

import argparse
import importlib.util
import json
import math
import os
import sys
import time
import traceback
from pathlib import Path

import numpy as np
from PIL import Image

HERE = Path(__file__).resolve().parent
PREVIOUS = HERE.parent / 'EXP-20261111-12'


def load_module(path, name):
    spec = importlib.util.spec_from_file_location(name, path)
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


base = load_module(PREVIOUS / 'runner.py', 'exp13_frozen_exp12_runner')
previous_evaluator = load_module(PREVIOUS / 'evaluate.py', 'exp13_frozen_exp12_evaluator')
segment, compare = base.segment, base.compare
read_json, write_json, array_hash = base.read_json, base.write_json, base.array_hash
IntegrityError = base.IntegrityError
EXPECTED_VARIANTS = (('square-512', 512, 512), ('native-768', 768, 432), ('native-896', 896, 504),
                     ('native-1024', 1024, 576), ('square-1024', 1024, 1024))


class TimedProcessor:
    """Time the actual processor call; metadata and tensor/RGB hashes happen later."""
    def __init__(self, wrapped, clock_ns=time.perf_counter_ns):
        self.wrapped = wrapped
        self.clock_ns = clock_ns
        self.calls = 0
        self.last_seconds = None

    def __getattr__(self, name):
        return getattr(self.wrapped, name)

    def __call__(self, *args, **kwargs):
        started = self.clock_ns()
        self.calls += 1
        try:
            return self.wrapped(*args, **kwargs)
        finally:
            self.last_seconds = (self.clock_ns() - started) / 1_000_000_000


def install_timers(engine, variants, *, clock_ns=time.perf_counter_ns):
    """Same processor creation as EXP12; recorder attaches to the real processor."""
    timers = {}
    for variant in variants:
        size = variant['width'], variant['height']
        processor = engine.processor_class.from_pretrained(
            str(engine.model_dir), local_files_only=True, do_resize=True,
            size={'height': size[1], 'width': size[0]}, do_reduce_labels=False,
        )
        captured = base.attach_resize_recorder(processor)
        timer = TimedProcessor(processor, clock_ns)
        engine.processors[size] = (timer, captured)
        timers[variant['id']] = timer
    return timers


def timed_infer(engine, timer, photo, size, *, on_forward=None):
    before_calls = timer.calls
    timer.last_seconds = None
    # No duplicated forward, interpolation, argmax, or model implementation.
    result = engine.infer(photo, size, on_forward=on_forward)
    if timer.calls != before_calls + 1:
        raise IntegrityError('Exactly one actual processor call is required for each forward')
    duration = timer.last_seconds
    inference = result['inference_seconds']
    if any(type(value) not in (int, float) or not math.isfinite(value) or value < 0 for value in (duration, inference)):
        raise IntegrityError('Invalid measured processor/inference duration')
    result['processor_call_seconds'] = duration
    result['measured_total_seconds'] = duration + inference
    result['preprocessing']['processor_class'] = type(timer.wrapped).__name__
    result['preprocessing']['timing_wrapper'] = type(timer).__name__
    result['preprocessing']['processor_call_seconds'] = duration
    return result


def validate_catalog(catalog, *, strict=True):
    cases, variants, repeats = catalog['cases'], catalog['variants'], catalog['repeats']
    if type(repeats) is not int or repeats < 1 or not cases or not variants:
        raise ValueError('Cases, variants and positive integer repeats are required')
    if len({c['id'] for c in cases}) != len(cases) or len({v['id'] for v in variants}) != len(variants):
        raise ValueError('Case and variant IDs must be unique')
    if catalog['warmup_case_id'] not in {c['id'] for c in cases}:
        raise ValueError('Warmup case must be one of the preserved full-frame photos')
    allowed = {name: (width, height) for name, width, height in EXPECTED_VARIANTS}
    for variant in variants:
        if variant['id'] not in allowed or any(type(variant[k]) is not int for k in ('width', 'height')):
            raise ValueError('Unregistered input setting')
        if (variant['width'], variant['height']) != allowed[variant['id']] or variant['mode'] != variant['id'].split('-')[0]:
            raise ValueError('Input dimensions or aspect mode differ from preregistration')
    for case in cases:
        if (case['crop_height'], case['original_height'], case['crop_top']) != (1080, 1080, 0):
            raise ValueError('EXP13 measures full1920x1080 images only')
        required_refs = {v['id'] for v in variants if v['id'] != 'native-896'}
        if set(case['references']) != required_refs:
            raise ValueError('Each existing input setting requires its EXP12 prediction reference')
    if strict:
        if [(v['id'], v['width'], v['height']) for v in variants] != list(EXPECTED_VARIANTS) or repeats != 3 or len(cases) != 10:
            raise ValueError('EXP13 requires the fixed 10 photos x 5 settings x 3 rounds')
        cameras = {c['camera'] for c in cases}
        if len(cameras) != 5 or {(c['condition'], c['camera']) for c in cases} != {(s, camera) for s in ('shadow-on', 'shadow-off') for camera in cameras}:
            raise ValueError('EXP13 requires both shadow conditions for the same five cameras')
        if catalog.get('planned_measured_runs', 150) != 150 or catalog.get('planned_warmup_runs', 5) != 5:
            raise ValueError('Preregistered denominators differ')
        if set(catalog['model_files_sha256']) != {'config.json', 'preprocessor_config.json', 'model.safetensors'}:
            raise ValueError('Three pinned local model-file hashes are required')
        if any(key not in catalog for key in ('reused_engine', 'previous_result')):
            raise ValueError('Frozen EXP12 engine and result provenance are required')


def make_schedule(catalog):
    variants = catalog['variants']
    measured = []
    for round_zero in range(catalog['repeats']):
        for case_zero, case in enumerate(catalog['cases']):
            shift = (case_zero + round_zero) % len(variants)
            order = variants[shift:] + variants[:shift]
            for position, variant in enumerate(order, 1):
                measured.append({'phase': 'MEASURED', 'run_index': len(measured) + 1, 'warmup_index': None,
                    'round_index': round_zero + 1, 'case_index': case_zero + 1, 'order_position': position,
                    'case_id': case['id'], 'condition': case['condition'], 'camera': case['camera'],
                    'variant_id': variant['id'], 'crop_height': 1080, 'status': 'NOT_RUN', 'reason': 'PENDING', 'inference_started': False})
    warmup_case = next(c for c in catalog['cases'] if c['id'] == catalog['warmup_case_id'])
    warmups = [{'phase': 'WARMUP', 'run_index': None, 'warmup_index': index + 1, 'round_index': None,
                'case_index': None, 'order_position': index + 1, 'case_id': warmup_case['id'],
                'condition': warmup_case['condition'], 'camera': warmup_case['camera'], 'variant_id': variant['id'],
                'crop_height': 1080, 'status': 'NOT_RUN', 'reason': 'PENDING', 'inference_started': False}
               for index, variant in enumerate(variants)]
    return measured, warmups


def update_counts(report):
    for prefix, rows in (('', report['results']), ('warmup_', report['warmup_results'])):
        report[prefix + 'attempted_runs'] = sum(row['inference_started'] for row in rows)
        for status, key in (('EVALUATED', 'successful_runs'), ('FAILED', 'failed_runs'), ('NOT_RUN', 'not_run_runs')):
            report[prefix + key] = sum(row['status'] == status for row in rows)
    report['actual_total_forward_calls'] = report['attempted_runs'] + report['warmup_attempted_runs']


def file_stats(paths):
    return {str(path.resolve()): [path.stat().st_size, path.stat().st_mtime_ns] for path in paths}


def run_experiment(catalog, output, *, catalog_path=None, engine_factory=None, strict=True):
    validate_catalog(catalog, strict=strict)
    output = Path(output).resolve()
    output.mkdir(parents=True, exist_ok=False)
    measured, warmups = make_schedule(catalog)
    report = {'schema': 'firelane-exp13-results-v1', 'experiment_id': catalog['experiment_id'], 'status': 'RUNNING',
        'started_at': base.utc(), 'planned_runs': len(measured), 'warmup_planned_runs': len(warmups),
        'planned_total_forward_calls': len(measured) + len(warmups), 'model_loads': 0, 'pid': os.getpid(),
        'timing_scopes': {
            'processor_call_seconds': 'actual processor(images,return_tensors=pt) call including existing RGB resize observation copy',
            'inference_seconds': 'unchanged EXP12 forward + bilinear logits interpolation + argmax',
            'measured_total_seconds': 'sum of two separately measured intervals: processor_call_seconds + inference_seconds',
            'excluded': 'photo decode/preload, processor/model creation, CPU dictionary no-op transfer/shape checks, RGB/tensor SHA, metadata, audit/checkpoints, file save, GT metrics',
            'legacy_preprocessing_seconds': 'EXP12 preprocessing_seconds includes SHA/metadata; retained for evidence and not used as a speed measure',
            'wall_seconds': 'whole run evidence handling and measurement, excluding final per-run/report checkpoint'},
        'retry_policy': 'No forward retry; only EXP12 bounded atomic JSON replacement retries',
        'warmup_policy': 'one recorded forward per setting on the fixed warmup photo; excluded from all measured timing/quality denominators',
        'warmup_failure_policy': 'failed warmup leaves measured slots for that setting NOT_RUN; other settings continue unless integrity fails',
        'order_policy': 'round outer, unchanged case order, rotate catalog variants left by (zero-based case + zero-based round) modulo 5',
        'reference_policy': 'four existing settings match EXP12 raw19 labels; repeated measurements match the first successful measured case/setting output',
        'integrity_policy': 'all watched SHA256 before/after; per-run size/mtime observation; changed stat triggers complete SHA comparison',
        'model_reuse': 'one unchanged EXP12 InferenceEngine CPU eval model; fresh actual processor and forward on every warmup/measurement',
        'runtime_before': base.runtime_versions(), 'numeric_settings_modified': False,
        'environment_modified': {k: os.environ.get(k) for k in ('HF_HUB_OFFLINE', 'TRANSFORMERS_OFFLINE', 'HF_HUB_DISABLE_TELEMETRY', 'PYTHONIOENCODING')},
        'inherited_numeric_environment': {k: os.environ.get(k) for k in ('OMP_NUM_THREADS', 'MKL_NUM_THREADS', 'OPENBLAS_NUM_THREADS', 'PYTHONHASHSEED', 'CUBLAS_WORKSPACE_CONFIG')},
        'results': measured, 'warmup_results': warmups, 'logging_errors': []}
    photos, references, first_measured, ready_variants = {}, {}, {}, set()
    watched, baseline_hashes, baseline_stats = [], None, None
    stop_reason = None

    def event(name, **fields):
        line = 'event=' + name + ' ' + ' '.join(f'{key}={json.dumps(value, ensure_ascii=True)}' for key, value in fields.items())
        try:
            with (output / 'events.log').open('a', encoding='utf8', newline='\n') as stream:
                stream.write(line.rstrip() + '\n'); stream.flush()
        except (OSError, UnicodeError) as error:
            report['logging_errors'].append(str(error))

    def human(message):
        try:
            with (output / 'progress.log').open('a', encoding='utf8', newline='\n') as stream:
                stream.write(message + '\n'); stream.flush()
            print(message, flush=True)
        except (OSError, UnicodeError) as error:
            report['logging_errors'].append(str(error))

    def save():
        update_counts(report)
        write_json(output / 'results.json', report)

    def checkpoint():
        nonlocal baseline_stats
        try:
            observed = file_stats(watched)
            if observed != baseline_stats:
                if base.fingerprint(watched) != baseline_hashes:
                    raise IntegrityError('Watched input/model/source changed')
                baseline_stats = observed
                event('file_stat_changed_sha_unchanged')
        except IntegrityError:
            raise
        except Exception as error:
            raise IntegrityError('Watched input/model/source became unavailable') from error

    try:
        save()
        model_dir = Path(catalog['model_dir']).resolve()
        watched = [Path(c[mapping][key]).resolve() for c in catalog['cases'] for mapping in ('input', 'source') for key in base.FILE_KEYS]
        for case in catalog['cases']:
            for ref in case['references'].values():
                watched.append(Path(ref['prediction']).resolve())
                if isinstance(ref.get('source'), str):
                    watched.append(Path(ref['source']).resolve())
        watched += [model_dir / name for name in ('config.json', 'preprocessor_config.json', 'model.safetensors')]
        watched += [PREVIOUS / 'runner.py', PREVIOUS / 'evaluate.py', base.TOOLS / 'segment_photo.py',
                    base.TOOLS / 'compare_scene3d_captures.py', Path(__file__).resolve(), Path(catalog['python']).resolve()]
        if catalog_path is not None:
            watched.append(Path(catalog_path).resolve())
        if 'previous_result' in catalog:
            watched.append(Path(catalog['previous_result']['path']).resolve())
        watched = list(dict.fromkeys(watched))
        baseline_hashes, baseline_stats = base.fingerprint(watched), file_stats(watched)
        report['fingerprints_before'], report['file_stats_before'] = dict(baseline_hashes), dict(baseline_stats)
        if Path(sys.executable).resolve() != Path(catalog['python']).resolve():
            raise IntegrityError('Python executable differs from catalog')
        segment.verify_model_files(model_dir)
        for name, digest in catalog.get('model_files_sha256', {}).items():
            if baseline_hashes[str((model_dir / name).resolve())] != digest:
                raise IntegrityError('Pinned model file differs from preregistered hash: ' + name)
        if 'reused_engine' in catalog:
            declared = catalog['reused_engine']
            if Path(declared['path']).resolve() != (PREVIOUS / 'runner.py').resolve() or baseline_hashes[str((PREVIOUS / 'runner.py').resolve())] != declared['sha256']:
                raise IntegrityError('Frozen EXP12 engine differs from preregistered version')
        if 'previous_result' in catalog:
            declared = catalog['previous_result']
            if baseline_hashes[str(Path(declared['path']).resolve())] != declared['sha256']:
                raise IntegrityError('Previous EXP12 result differs from preregistered version')
        expected_model = segment.build_preview({'sha256': '0' * 64, 'width': 1, 'height': 1}, [0], 0)['model']
        if catalog.get('expected_model', expected_model) != expected_model:
            raise IntegrityError('Pinned model identity differs from catalog')
        report['expected_model'] = expected_model
        for case in catalog['cases']:
            for key in base.FILE_KEYS:
                if any(baseline_hashes[str(Path(case[mapping][key]).resolve())] != case['sha256'][key] for mapping in ('input', 'source')):
                    raise IntegrityError('Case source/input hash mismatch: ' + case['id'] + '/' + key)
            photo, source = segment.load_photo(Path(case['input']['image']))
            photos[case['id']] = (photo, source)
            if photo.size != (1920, 1080):
                raise IntegrityError('Every input must be the original full1920x1080 image')
            with Image.open(case['input']['ground_truth']) as truth:
                if truth.size != photo.size:
                    raise IntegrityError('GT and full image dimensions differ')
            for variant in catalog['variants']:
                if variant['id'] not in case['references']:
                    continue
                ref = case['references'][variant['id']]
                if baseline_hashes[str(Path(ref['prediction']).resolve())] != ref['sha256']:
                    raise IntegrityError('Reference prediction SHA differs')
                if isinstance(ref.get('source'), str) and baseline_hashes[str(Path(ref['source']).resolve())] != ref['sha256']:
                    raise IntegrityError('Reference copy differs from original EXP12 prediction')
                labels = previous_evaluator.decode_experiment(read_json(ref['prediction']), source, expected_model,
                    (variant['width'], variant['height']), segment.mask_size(*photo.size), segment.LABELS)
                metrics = compare.road_metrics(labels, Path(case['input']['ground_truth']), road_value=255)
                for key, actual in (('previous_labels_sha256', array_hash(labels)),
                                    ('previous_road_sha256', array_hash((labels == 0).astype(np.uint8))), ('previous_metrics', metrics)):
                    if key in ref and ref[key] != actual:
                        raise IntegrityError('Reference evidence differs: ' + key)
                references[(case['id'], variant['id'])] = labels
        checkpoint()
        event('preflight_passed', preloaded_photos=len(photos), references=len(references), measured=len(measured), warmups=len(warmups))
        engine = (engine_factory or base.InferenceEngine)(model_dir)
        timers = install_timers(engine, catalog['variants'])
        report.update(model_loads=1, model_load_seconds=engine.model_load_seconds)
        for path in getattr(engine, 'source_paths', []):
            path = path.resolve()
            if path not in watched:
                watched.append(path)
                baseline_hashes[str(path)] = segment.sha256_file(path)
        baseline_stats = file_stats(watched)
        report['fingerprints_before'], report['file_stats_before'] = dict(baseline_hashes), dict(baseline_stats)
        save()
        for row in warmups + measured:
            if stop_reason is not None:
                row['reason'] = stop_reason
                continue
            if row['phase'] == 'MEASURED' and row['variant_id'] not in ready_variants:
                row['reason'] = 'WARMUP_FAILED_FOR_SETTING; no replacement warmup or measured forward'
                continue
            case = next(c for c in catalog['cases'] if c['id'] == row['case_id'])
            variant = next(v for v in catalog['variants'] if v['id'] == row['variant_id'])
            size = variant['width'], variant['height']
            directory = output / (f'warmup-{row["warmup_index"]:02d}' if row['phase'] == 'WARMUP' else f'run-{row["run_index"]:03d}')
            directory.mkdir()
            started = time.perf_counter()
            try:
                checkpoint()
                row.update(status='RUNNING', reason=None, started_at=base.utc(), requested_input_size={'width': size[0], 'height': size[1]})
                save()

                def on_forward(row=row, case=case, variant=variant):
                    # No fallible checkpoint write between this marker and actual forward.
                    row['inference_started'] = True
                    event('forward_started', phase=row['phase'], run_index=row['run_index'], warmup_index=row['warmup_index'],
                          case_id=case['id'], variant_id=variant['id'], round_index=row['round_index'])

                photo, source = photos[case['id']]
                result = timed_infer(engine, timers[variant['id']], photo, size, on_forward=on_forward)
                labels, rgb, prep = result['labels'], result['rgb'], result['preprocessing']
                if labels.dtype != np.uint8 or labels.shape != (576, 1024) or np.any(labels >= len(segment.LABELS)):
                    raise IntegrityError('Output labels must be uint8 Cityscapes on the common1024x576 grid')
                if prep['actual_input_shape'] != [1, 3, size[1], size[0]] or prep['size'] != {'width': size[0], 'height': size[1]}:
                    raise IntegrityError('Actual input tensor dimensions differ from setting')
                if rgb.dtype != np.uint8 or rgb.shape != (size[1], size[0], 3) or array_hash(rgb) != prep['rgb_raw_sha256']:
                    raise IntegrityError('Actual preprocessed RGB evidence differs')
                prediction_path = directory / 'prediction.json'
                payload = segment.build_preview(source, labels.ravel(), result['inference_seconds'])
                payload['schema'] = base.SCHEMA
                payload['model'].update(input_width=size[0], input_height=size[1])
                write_json(prediction_path, payload)
                road = (labels == 0).astype(np.uint8)
                label_path, road_path, rgb_path = directory / 'labels.png', directory / 'road.png', directory / 'processed-rgb.png'
                Image.fromarray(labels).save(label_path)
                Image.fromarray(road * 255).save(road_path)
                Image.fromarray(rgb).save(rgb_path)
                write_json(directory / 'preprocessing.json', prep)
                key = case['id'], variant['id']
                reference = references.get(key)
                first = first_measured.get(key) if row['phase'] == 'MEASURED' else None
                row.update(prediction_path=str(prediction_path), prediction_sha256=segment.sha256_file(prediction_path),
                    labels_path=str(label_path), labels_png_sha256=segment.sha256_file(label_path), labels_sha256=array_hash(labels),
                    road_path=str(road_path), road_png_sha256=segment.sha256_file(road_path), road_sha256=array_hash(road),
                    processed_rgb_path=str(rgb_path), processed_rgb_sha256=segment.sha256_file(rgb_path),
                    preprocessing_path=str(directory / 'preprocessing.json'), preprocessing=prep,
                    actual_input_shape=prep['actual_input_shape'], normalized_tensor_sha256=prep['normalized_tensor_sha256'],
                    processor_call_seconds=result['processor_call_seconds'], inference_seconds=result['inference_seconds'],
                    measured_total_seconds=result['measured_total_seconds'],
                    metrics=compare.road_metrics(labels, Path(case['input']['ground_truth']), road_value=255),
                    different_label_pixels_vs_reference=int(np.count_nonzero(labels != reference)) if reference is not None else None,
                    different_road_pixels_vs_reference=int(np.count_nonzero((labels == 0) != (reference == 0))) if reference is not None else None,
                    first_measured_run_index=(first[0] if first else row['run_index']) if row['phase'] == 'MEASURED' else None,
                    different_label_pixels_vs_first=int(np.count_nonzero(labels != first[1])) if first else (0 if row['phase'] == 'MEASURED' else None),
                    different_road_pixels_vs_first=int(np.count_nonzero((labels == 0) != (first[1] == 0))) if first else (0 if row['phase'] == 'MEASURED' else None))
                checkpoint()
                if reference is not None and row['different_label_pixels_vs_reference'] != 0:
                    raise IntegrityError('EXP12_REFERENCE_LABEL_MISMATCH')
                if first is not None and row['different_label_pixels_vs_first'] != 0:
                    raise IntegrityError('REPEATED_MEASUREMENT_LABEL_MISMATCH')
                row['status'] = 'EVALUATED'
                if row['phase'] == 'WARMUP':
                    ready_variants.add(variant['id'])
                elif first is None:
                    first_measured[key] = row['run_index'], labels.copy()
                event('inference_completed', phase=row['phase'], run_index=row['run_index'], warmup_index=row['warmup_index'],
                      case_id=case['id'], variant_id=variant['id'], measured_total_seconds=row['measured_total_seconds'])
            except Exception as error:
                row.update(status='FAILED', reason=str(error), error_type=type(error).__name__)
                (directory / 'traceback.log').write_text(traceback.format_exc(), encoding='utf8')
                event('inference_failed', phase=row['phase'], run_index=row['run_index'], warmup_index=row['warmup_index'],
                      error_type=type(error).__name__, reason=str(error))
                if isinstance(error, (IntegrityError, OSError)):
                    stop_reason = type(error).__name__ + ': ' + str(error)
            finally:
                row.update(wall_seconds=time.perf_counter() - started, finished_at=base.utc())
                write_json(directory / 'result.json', row)
                save()
                number = row['warmup_index'] if row['phase'] == 'WARMUP' else row['run_index']
                total = len(warmups) if row['phase'] == 'WARMUP' else len(measured)
                human(f'[{row["phase"]} {number}/{total}] {row["case_id"]} {row["variant_id"]}: {row["status"]} ({row["wall_seconds"]:.2f}s)')
    except Exception as error:
        stop_reason = type(error).__name__ + ': ' + str(error)
        report['error'] = stop_reason
        (output / 'traceback.log').write_text(traceback.format_exc(), encoding='utf8')
        event('experiment_failed', reason=stop_reason)
    finally:
        for row in warmups + measured:
            if row['status'] == 'NOT_RUN' and row['reason'] == 'PENDING':
                row['reason'] = stop_reason or 'NOT_REACHED'
        for photo, _ in photos.values():
            photo.close()
        report['runtime_after'] = base.runtime_versions()
        report['runtime_unchanged'] = report['runtime_after'] == report['runtime_before']
        try:
            report['fingerprints_after'] = base.fingerprint(watched)
            report['file_stats_after'] = file_stats(watched)
            report['integrity_unchanged'] = report['fingerprints_after'] == baseline_hashes
        except Exception as error:
            report['integrity_unchanged'] = False
            report['final_fingerprint_error'] = str(error)
        update_counts(report)
        passed = (report['successful_runs'] == len(measured) and report['warmup_successful_runs'] == len(warmups)
                  and report['integrity_unchanged'] and report['runtime_unchanged'])
        report.update(status='EVALUATED' if passed else 'FAILED', exit_code=0 if passed else 1, finished_at=base.utc())
        event('experiment_finished', status=report['status'], measured=report['successful_runs'], warmups=report['warmup_successful_runs'],
              actual_total_forward_calls=report['actual_total_forward_calls'])
        save()
    return report


def main(argv=None):
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--catalog', type=Path, default=HERE / 'catalog.json')
    parser.add_argument('--output', type=Path, default=HERE / 'attempt-01')
    args = parser.parse_args(argv)
    for key in ('HF_HUB_OFFLINE', 'TRANSFORMERS_OFFLINE', 'HF_HUB_DISABLE_TELEMETRY'):
        os.environ[key] = '1'
    os.environ['PYTHONIOENCODING'] = 'utf-8'
    try:
        return run_experiment(read_json(args.catalog), args.output, catalog_path=args.catalog)['exit_code']
    except Exception:
        traceback.print_exc()
        return 1


if __name__ == '__main__':
    raise SystemExit(main())
