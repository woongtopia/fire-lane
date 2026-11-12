"""EXP13 synthetic timing/scheduling/failure regressions; no trained-model forward."""
import copy
import importlib.util
import os
import sys
import tempfile
import unittest
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import patch

import numpy as np
from PIL import Image

HERE = Path(__file__).resolve().parent
SPEC = importlib.util.spec_from_file_location('exp13_runner_tested', HERE / 'runner.py')
runner = importlib.util.module_from_spec(SPEC)
SPEC.loader.exec_module(runner)
REAL_CATALOG = runner.read_json(HERE / 'catalog.json')
MODEL_DIR = Path(REAL_CATALOG['model_dir'])


class SchedulingAndTiming(unittest.TestCase):
    def test_registered_150_schedule_and_five_warmups_are_balanced(self):
        runner.validate_catalog(REAL_CATALOG)
        rows, warmups = runner.make_schedule(REAL_CATALOG)
        self.assertEqual(len(rows), 150)
        self.assertEqual(len(warmups), 5)
        self.assertEqual([r['run_index'] for r in rows], list(range(1, 151)))
        self.assertEqual([r['warmup_index'] for r in warmups], [1, 2, 3, 4, 5])
        self.assertEqual({r['case_id'] for r in warmups}, {REAL_CATALOG['warmup_case_id']})
        for round_index in (1, 2, 3):
            current = [r for r in rows if r['round_index'] == round_index]
            for variant in REAL_CATALOG['variants']:
                self.assertEqual([sum(r['variant_id'] == variant['id'] and r['order_position'] == position for r in current)
                                  for position in range(1, 6)], [2] * 5)
            self.assertEqual([r['case_id'] for r in current[::5]], [c['id'] for c in REAL_CATALOG['cases']])
        bad = copy.deepcopy(REAL_CATALOG)
        bad['variants'][2]['height'] = 512
        with self.assertRaises(ValueError):
            runner.validate_catalog(bad)

    def test_real_processor_and_frozen_infer_match_while_hash_delay_is_excluded(self):
        import torch
        from transformers import SegformerForSemanticSegmentation
        photo = Image.new('RGB', (1920, 1080), (70, 130, 190))
        clock = {'seconds': 0.0}
        calls = []

        class SyntheticModel:
            config = SimpleNamespace(id2label=dict(enumerate(runner.segment.LABELS)))
            def to(self, _):
                return self
            def eval(self):
                return self
            def __call__(self, **inputs):
                calls.append(tuple(inputs['pixel_values'].shape))
                clock['seconds'] += 3
                logits = torch.full((1, 19, 2, 3), -100.)
                logits[0, 0] = torch.tensor([[9., -1., 2.], [0., 5., -4.]])
                logits[0, 1] = torch.tensor([[0., 3., 0.], [8., 0., 6.]])
                return SimpleNamespace(logits=logits)

        class ProcessorCost:
            def __init__(self, wrapped):
                self.wrapped = wrapped
            def __getattr__(self, name):
                return getattr(self.wrapped, name)
            def __call__(self, *args, **kwargs):
                value = self.wrapped(*args, **kwargs)
                clock['seconds'] += 2
                return value

        real_hash = runner.base.array_hash
        def slow_hash(array):
            clock['seconds'] += 100
            return real_hash(array)

        with patch.object(SegformerForSemanticSegmentation, 'from_pretrained', return_value=SyntheticModel()):
            engine = runner.base.InferenceEngine(MODEL_DIR)
            direct = engine.infer(photo, (512, 512))
            variants = [REAL_CATALOG['variants'][0], REAL_CATALOG['variants'][2]]
            timers = runner.install_timers(engine, variants, clock_ns=lambda: int(clock['seconds'] * 1_000_000_000))
            for timer in timers.values():
                timer.wrapped = ProcessorCost(timer.wrapped)
            clock['seconds'] = 0
            with patch.object(runner.base.time, 'perf_counter', side_effect=lambda: clock['seconds']), \
                    patch.object(runner.base, 'array_hash', side_effect=slow_hash):
                measured = runner.timed_infer(engine, timers['square-512'], photo, (512, 512))
                self.assertEqual(measured['processor_call_seconds'], 2)
                self.assertEqual(measured['inference_seconds'], 3)
                self.assertEqual(measured['measured_total_seconds'], 5)
                self.assertEqual(measured['preprocessing']['preprocessing_seconds'], 202)
                self.assertEqual(clock['seconds'], 205)
                clock['seconds'] += 500  # synthetic later save/GT delay cannot enter recorded two-interval total.
                self.assertEqual(measured['measured_total_seconds'], 5)
                native = runner.timed_infer(engine, timers['native-896'], photo, (896, 504))
            self.assertTrue(np.array_equal(direct['labels'], measured['labels']))
            self.assertEqual(direct['preprocessing']['normalized_tensor_sha256'], measured['preprocessing']['normalized_tensor_sha256'])
            self.assertEqual(native['preprocessing']['actual_input_shape'], [1, 3, 504, 896])
            self.assertEqual(native['labels'].shape, (576, 1024))
            self.assertEqual(native['rgb'].shape, (504, 896, 3))
        self.assertEqual(calls, [(1, 3, 512, 512), (1, 3, 512, 512), (1, 3, 504, 896)])


class RunAccounting(unittest.TestCase):
    def setUp(self):
        self.temporary = tempfile.TemporaryDirectory(prefix='exp13-synthetic-', dir=os.environ['FIRELANE_TEST_TEMP_ROOT'])
        self.addCleanup(self.temporary.cleanup)
        self.root = Path(self.temporary.name)
        image, truth, baseline, sidecar = [self.root / name for name in ('rgb.png', 'gt.png', 'baseline.json', 'sidecar.json')]
        Image.new('RGB', (1920, 1080), (32, 96, 160)).save(image)
        gt = np.zeros((1080, 1920), dtype=np.uint8); gt[:, :960] = 255
        Image.fromarray(gt).save(truth)
        self.labels = np.ones((576, 1024), dtype=np.uint8); self.labels[:, :512] = 0
        photo, source = runner.segment.load_photo(image); photo.close()
        payload = runner.segment.build_preview(source, self.labels.ravel(), 0.25)
        runner.write_json(baseline, payload)
        runner.write_json(sidecar, {'role': 'SYNTHETIC_TEST_ONLY_NOT_CAPTURE'})
        reference = self.root / 'reference-square512.json'
        payload['schema'] = runner.base.SCHEMA
        runner.write_json(reference, payload)
        paths = dict(zip(runner.base.FILE_KEYS, map(str, (image, truth, baseline, sidecar)), strict=True))
        case = {'id': 'synthetic-case', 'condition': 'shadow-on', 'camera': 'synthetic-camera', 'crop_height': 1080,
            'original_height': 1080, 'crop_top': 0, 'source': dict(paths), 'input': dict(paths),
            'sha256': {key: runner.segment.sha256_file(Path(value)) for key, value in paths.items()},
            'references': {'square-512': {'prediction': str(reference), 'source': str(reference), 'sha256': runner.segment.sha256_file(reference),
                'previous_labels_sha256': runner.array_hash(self.labels), 'previous_road_sha256': runner.array_hash((self.labels == 0).astype(np.uint8)),
                'previous_metrics': runner.compare.road_metrics(self.labels, truth, road_value=255)}}}
        self.catalog = {'experiment_id': 'EXP13_SYNTHETIC_TEST_ONLY', 'model_dir': str(MODEL_DIR), 'python': sys.executable,
            'expected_model': payload['model'], 'repeats': 3, 'warmup_case_id': case['id'], 'cases': [case],
            'variants': [REAL_CATALOG['variants'][0], REAL_CATALOG['variants'][2]]}

    def factory(self, responses):
        responses = iter(responses)
        calls, created, photo_objects = [], [], []
        expected = self.labels

        class FakeProcessor:
            @classmethod
            def from_pretrained(cls, model_dir, **kwargs):
                return cls(kwargs['size'])
            def __init__(self, size):
                self.size = size
            def resize(self, image, size):
                return np.zeros((size['height'], size['width'], 3), dtype=np.uint8)
            def __call__(self, images, return_tensors):
                photo_objects.append(id(images))
                return self.resize(image=images, size=self.size)

        class FakeEngine:
            processor_class = FakeProcessor
            model_load_seconds = 0.01
            source_paths = []
            def __init__(self, model_dir):
                self.model_dir, self.processors = model_dir, {}
                created.append(self)
            def infer(self, photo, size, *, on_forward):
                processor, captured = self.processors[size]
                captured.clear()
                processor(images=photo, return_tensors='pt')
                on_forward()
                calls.append(size)
                value = next(responses)
                if callable(value):
                    value = value()
                if isinstance(value, Exception):
                    raise value
                labels = expected.copy() if value is None else value
                rgb = captured['rgb']
                return {'labels': labels, 'rgb': rgb, 'inference_seconds': 0.25,
                    'preprocessing': {'size': dict(processor.size), 'actual_input_shape': [1, 3, size[1], size[0]],
                                      'rgb_raw_sha256': runner.array_hash(rgb), 'normalized_tensor_sha256': '0' * 64,
                                      'tensor_dtype': 'float32', 'fixture': 'SYNTHETIC_NO_MODEL_FORWARD'}}
        return FakeEngine, calls, created, photo_objects

    def run_fixture(self, responses):
        factory, calls, created, photo_objects = self.factory(responses)
        report = runner.run_experiment(self.catalog, self.root / 'attempt', engine_factory=factory, strict=False)
        self.assertEqual(report, runner.read_json(self.root / 'attempt/results.json'))
        return report, calls, created, photo_objects

    def test_success_separates_warmups_fixed_measurements_and_preloads_rgb(self):
        report, calls, created, photos = self.run_fixture([None] * 8)
        self.assertEqual(report['status'], 'EVALUATED')
        self.assertEqual(report['exit_code'], 0)
        self.assertEqual((report['planned_runs'], report['attempted_runs'], report['successful_runs']), (6, 6, 6))
        self.assertEqual((report['warmup_planned_runs'], report['warmup_attempted_runs'], report['warmup_successful_runs']), (2, 2, 2))
        self.assertEqual(report['actual_total_forward_calls'], 8)
        self.assertEqual(len(created), 1)
        self.assertEqual(len(set(photos)), 1, 'Same decoded RGB object is preloaded once, not read per run')
        self.assertEqual(len(calls), 8)
        self.assertEqual([r['first_measured_run_index'] for r in report['results']], [1, 2, 2, 1, 1, 2])
        for row in report['results']:
            self.assertEqual(row['different_label_pixels_vs_first'], 0)
            self.assertEqual(row['measured_total_seconds'], row['processor_call_seconds'] + row['inference_seconds'])
        self.assertTrue(all(r['first_measured_run_index'] is None for r in report['warmup_results']))
        factory, _, _, _ = self.factory([])
        with self.assertRaises(FileExistsError):
            runner.run_experiment(self.catalog, self.root / 'attempt', engine_factory=factory, strict=False)

    def test_warmup_failure_keeps_slots_and_only_skips_that_setting(self):
        report, calls, _, _ = self.run_fixture([None, RuntimeError('synthetic failed warmup'), None, None, None])
        self.assertEqual([r['status'] for r in report['warmup_results']], ['EVALUATED', 'FAILED'])
        self.assertEqual([r['status'] for r in report['results']], ['EVALUATED', 'NOT_RUN', 'NOT_RUN', 'EVALUATED', 'EVALUATED', 'NOT_RUN'])
        self.assertEqual((report['successful_runs'], report['failed_runs'], report['not_run_runs']), (3, 0, 3))
        self.assertEqual(report['warmup_failed_runs'], 1)
        self.assertEqual(report['actual_total_forward_calls'], 5)
        self.assertEqual(len(calls), 5)
        self.assertEqual(report['status'], 'FAILED')

    def test_known_nonroad_label_difference_stops_even_when_road_matches(self):
        changed = self.labels.copy(); changed[0, 512] = 2
        report, calls, _, _ = self.run_fixture([changed])
        row = report['warmup_results'][0]
        self.assertEqual(row['different_label_pixels_vs_reference'], 1)
        self.assertEqual(row['different_road_pixels_vs_reference'], 0)
        self.assertEqual(row['status'], 'FAILED')
        self.assertEqual(report['not_run_runs'], 6)
        self.assertEqual(report['warmup_not_run_runs'], 1)
        self.assertEqual(len(calls), 1)

    def test_new896_repeat_difference_stops_with_first_measurement_reference(self):
        changed = self.labels.copy(); changed[0, 512] = 2
        report, calls, _, _ = self.run_fixture([None, None, None, None, changed])
        row = report['results'][2]
        self.assertEqual((row['run_index'], row['variant_id'], row['first_measured_run_index']), (3, 'native-896', 2))
        self.assertIsNone(row['different_label_pixels_vs_reference'])
        self.assertEqual(row['different_label_pixels_vs_first'], 1)
        self.assertEqual(row['different_road_pixels_vs_first'], 0)
        self.assertEqual((report['successful_runs'], report['failed_runs'], report['not_run_runs']), (2, 1, 3))
        self.assertEqual(len(calls), 5)

    def test_input_mutation_is_caught_despite_preloaded_photo(self):
        def mutate():
            path = Path(self.catalog['cases'][0]['input']['image'])
            path.write_bytes(path.read_bytes() + b'synthetic-source-change')
            return self.labels.copy()
        report, calls, _, _ = self.run_fixture([mutate])
        self.assertFalse(report['integrity_unchanged'])
        self.assertEqual(report['warmup_failed_runs'], 1)
        self.assertEqual(report['not_run_runs'], 6)
        self.assertEqual(len(calls), 1)

    def test_catalog_engine_hash_mismatch_prevents_any_forward(self):
        self.catalog['reused_engine'] = {'path': str(runner.PREVIOUS / 'runner.py'), 'sha256': '0' * 64}
        report, calls, created, _ = self.run_fixture([])
        self.assertEqual(report['status'], 'FAILED')
        self.assertEqual(report['actual_total_forward_calls'], 0)
        self.assertEqual((report['not_run_runs'], report['warmup_not_run_runs']), (6, 2))
        self.assertIn('preregistered version', report['error'])
        self.assertEqual(calls, [])
        self.assertEqual(created, [])


if __name__ == '__main__':
    unittest.main(verbosity=2)
