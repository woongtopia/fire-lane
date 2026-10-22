"""Calibrated comparison regressions using synthetic scenes, not field accuracy labels."""
from __future__ import annotations

import hashlib
import importlib.util
import sys
import unittest
from pathlib import Path

import frame_change as fc
import numpy as np
from PIL import Image, ImageDraw

try:
    import cv2
except ModuleNotFoundError as exc:
    if exc.name != 'cv2':
        raise
    cv2 = None

if cv2 is not None:
    from frame_registration import register_background


def _load_fixture_module(filename, module_name):
    """Resolve sibling fixtures under unittest and pytest --import-mode=importlib."""
    spec = importlib.util.spec_from_file_location(module_name,
                                                Path(__file__).with_name(filename))
    if spec is None or spec.loader is None:
        raise ImportError(f'Cannot load test fixtures: {filename}')
    module = importlib.util.module_from_spec(spec)
    sys.modules[module_name] = module
    spec.loader.exec_module(module)
    return module


scenes = _load_fixture_module('test_frame_change.py', 'calibrated_change_test_fixtures')
registration_scenes = (_load_fixture_module('test_frame_registration.py',
                                           'calibrated_registration_test_fixtures')
                       if cv2 is not None else None)


class AlignedComparisonTest(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.reference = fc.prepare_frame(scenes.REF)
        cls.valid = np.ones(cls.reference.gray.shape, dtype=bool)
        _, watch = fc._roi_masks(scenes.ROI, cls.reference, fc.ChangeConfig())
        cls.static = ~watch

    def current(self, pixels, seed=100):
        return fc.prepare_frame(scenes.capture(pixels, seed))

    def compare(self, current, reference=None, valid=None, static=None, debug=None):
        return fc.compare_aligned_prepared(
            self.reference if reference is None else reference,
            current, scenes.ROI, debug=debug,
            valid_mask=self.valid if valid is None else valid,
            photometric_mask=self.static if static is None else static,
        )

    def assert_detected_near(self, result, bbox):
        self.assertEqual((result['status'], result['action']), ('changed', 'measure'), result)
        self.assertTrue(any(scenes.overlaps(region['bbox'], bbox)
                            for region in result['regions']), result)

    def test_sensor_noise_and_recompression_are_reused_after_alignment(self):
        result = self.compare(self.current(scenes.BASE))
        self.assertEqual((result['status'], result['action']), ('unchanged', 'reuse'), result)

    def test_small_far_cone_addition_is_kept(self):
        result = self.compare(self.current(scenes.add_far_cone(scenes.BASE), 101))
        self.assert_detected_near(result, [622, 410, 658, 458])

    def test_small_far_cone_removal_is_kept(self):
        with_cone = self.current(scenes.add_far_cone(scenes.BASE), 102)
        result = self.compare(self.current(scenes.BASE, 103), reference=with_cone)
        self.assert_detected_near(result, [622, 410, 658, 458])

    def test_distant_changes_outside_watch_are_ignored(self):
        result = self.compare(self.current(scenes.add_outside_changes(scenes.BASE), 104))
        self.assertEqual((result['status'], result['action']), ('unchanged', 'reuse'), result)

    def test_car_door_opening_inside_road_is_kept(self):
        closed = scenes.add_dark_car(scenes.BASE)
        opened = Image.fromarray(closed.astype(np.uint8))
        ImageDraw.Draw(opened).polygon([(515, 1000), (550, 1010), (550, 1120),
                                      (515, 1100)], fill=(48, 52, 60))
        result = self.compare(self.current(np.asarray(opened), 105),
                              reference=self.current(closed, 106))
        self.assert_detected_near(result, [515, 1000, 550, 1120])

    def test_single_changed_block_is_not_discarded(self):
        current = fc.PreparedFrame(self.reference.gray.copy(),
                                   self.reference.saturated.copy(),
                                   self.reference.chroma, self.reference.source_size,
                                   self.reference.scale, 'single-block-change')
        # One 8x8 work block well inside the lane; no area-count threshold is added.
        current.gray[400:408, 240:248] = 230
        debug = {}
        result = self.compare(current, debug=debug)
        self.assertEqual(result['status'], 'changed', result)
        self.assertGreaterEqual(result['metrics']['changed_blocks'], 1)
        self.assertLessEqual(result['metrics']['changed_blocks'], 4)
        self.assertTrue(debug['changed_blocks'][50, 30])

    def test_insufficient_valid_road_is_uncertain(self):
        valid = self.static.copy()
        result = self.compare(self.current(scenes.BASE, 107), valid=valid)
        self.assertEqual((result['status'], result['action']), ('uncertain', 'measure'), result)

    def test_absent_static_reference_is_uncertain(self):
        result = self.compare(self.current(scenes.BASE, 108),
                              static=np.zeros_like(self.static))
        self.assertEqual((result['status'], result['action']), ('uncertain', 'measure'), result)

    def test_textureless_photometric_reference_is_uncertain(self):
        ref = fc.PreparedFrame(np.full_like(self.reference.gray, 110),
                               np.zeros_like(self.reference.saturated), 20,
                               self.reference.source_size, self.reference.scale, 'flat-ref')
        cur = fc.PreparedFrame(np.full_like(self.reference.gray, 111),
                               np.zeros_like(self.reference.saturated), 20,
                               self.reference.source_size, self.reference.scale, 'flat-cur')
        result = self.compare(cur, reference=ref)
        self.assertEqual((result['status'], result['action']), ('uncertain', 'measure'), result)

    def test_monochrome_transition_is_uncertain(self):
        result = self.compare(self.current(scenes.to_infrared(scenes.BASE), 109))
        self.assertEqual((result['status'], result['code'], result['action']),
                         ('uncertain', 'color_mode_changed', 'measure'), result)

    def test_bad_mask_shape_is_rejected(self):
        with self.assertRaises(ValueError):
            self.compare(self.current(scenes.BASE, 110), valid=self.valid[:-1])

    def test_identical_pixels_cannot_override_missing_registration_coverage(self):
        result = self.compare(self.reference, valid=np.zeros_like(self.valid))
        self.assertEqual((result['status'], result['action']), ('uncertain', 'measure'), result)

    def test_identical_pixels_cannot_override_missing_static_reference(self):
        result = self.compare(self.reference, static=np.zeros_like(self.static))
        self.assertEqual((result['status'], result['action']), ('uncertain', 'measure'), result)


@unittest.skipIf(cv2 is None, 'Optional calibrated registration requires OpenCV (cv2).')
class RegistrationComparisonIntegrationTest(unittest.TestCase):
    def test_background_alignment_keeps_road_object_change(self):
        reference, static = registration_scenes.scene()
        changed = reference.copy()
        cv2.rectangle(changed, (205, 150), (225, 190), 225, -1)
        current, forward = registration_scenes.transformed(changed, angle=0.7,
                                                           dx=4.0, dy=-3.0)
        height, width = reference.shape
        current_static = cv2.warpAffine(static, forward, (width, height),
                                       flags=cv2.INTER_NEAREST, borderValue=0)
        registered = register_background(reference, current, static, current_static)
        self.assertTrue(registered['success'], registered)

        def prepared(gray):
            return fc.PreparedFrame(gray, np.zeros_like(gray, dtype=bool), 20,
                                    (width, height), 1.0,
                                    hashlib.sha256(gray.tobytes()).hexdigest())

        roi = [[145, 65], [210, 65], [280, height - 1], [70, height - 1]]
        result = fc.compare_aligned_prepared(
            prepared(reference), prepared(registered['aligned_gray']), roi,
            fc.ChangeConfig(work_width=width),
            valid_mask=registered['valid_mask'], photometric_mask=static.astype(bool))
        self.assertEqual((result['status'], result['action']), ('changed', 'measure'), result)
        self.assertTrue(any(scenes.overlaps(region['bbox'], [205, 150, 225, 190])
                            for region in result['regions']), result)


if __name__ == '__main__':
    unittest.main()
