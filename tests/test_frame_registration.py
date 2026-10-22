"""Synthetic checks for quality-gated static-background registration."""
from __future__ import annotations

import unittest

import numpy as np

try:
    import cv2
except ModuleNotFoundError as exc:
    if exc.name != "cv2":
        raise
    cv2 = None

if cv2 is not None:
    from frame_registration import register_background


HEIGHT, WIDTH = 280, 360


def scene(seed: int = 7) -> tuple[np.ndarray, np.ndarray]:
    rng = np.random.default_rng(seed)
    background = rng.normal(125, 30, (HEIGHT, WIDTH)).clip(0, 255).astype(np.float32)
    background = cv2.GaussianBlur(background, (5, 5), 0.9)
    static = np.ones((HEIGHT, WIDTH), dtype=np.uint8)
    road = np.array([[145, 65], [210, 65], [280, 279], [70, 279]], np.int32)
    cv2.fillPoly(static, [road], 0)
    cv2.fillPoly(background, [road], 105)
    for x in range(15, WIDTH, 35):
        for y in range(15, HEIGHT, 35):
            if static[y, x]:
                cv2.rectangle(background, (x, y), (x + 6, y + 6), 35 + (x + y) % 150, 1)
    cv2.rectangle(background, (145, 165), (195, 225), 35, -1)
    return cv2.GaussianBlur(background, (3, 3), 0.7), static


def transformed(reference: np.ndarray, angle: float = 0.7,
                dx: float = 4.0, dy: float = -3.0) -> tuple[np.ndarray, np.ndarray]:
    forward = cv2.getRotationMatrix2D((WIDTH / 2, HEIGHT / 2), angle, 1.0)
    forward[:, 2] += (dx, dy)
    current = cv2.warpAffine(reference, forward, (WIDTH, HEIGHT),
                             flags=cv2.INTER_LINEAR, borderValue=120)
    return current.astype(np.float32), forward


@unittest.skipIf(cv2 is None, "OpenCV is optional for frame registration")
class RegistrationTest(unittest.TestCase):
    def test_current_to_reference_aligns_static_background_despite_road_vehicle(self):
        reference, static = scene()
        current, forward = transformed(reference)
        cv2.rectangle(current, (205, 150), (245, 215), 230, -1)
        current_static = cv2.warpAffine(static, forward, (WIDTH, HEIGHT),
                                        flags=cv2.INTER_NEAREST, borderValue=0)
        result = register_background(reference, current, static, current_static)
        self.assertTrue(result["success"], result["metrics"])
        self.assertEqual(result["code"], "registered")
        self.assertEqual(result["metrics"]["matrix_direction"], "current_to_reference")
        self.assertEqual(result["matrix"].shape, (2, 3))
        self.assertEqual(result["aligned_gray"].shape, reference.shape)
        self.assertEqual(result["valid_mask"].shape, reference.shape)
        self.assertEqual(result["valid_mask"].dtype, np.bool_)
        expected = cv2.invertAffineTransform(forward)
        points = np.array([[30, 30], [WIDTH / 2, HEIGHT / 2], [WIDTH - 30, HEIGHT - 30]],
                          np.float64)
        fitted = points @ result["matrix"][:, :2].T + result["matrix"][:, 2]
        known = points @ expected[:, :2].T + expected[:, 2]
        self.assertLess(float(np.max(np.linalg.norm(fitted - known, axis=1))), 1.4)
        stable = (static > 0) & result["valid_mask"]
        self.assertLess(float(np.median(np.abs(reference[stable]
                                            - result["aligned_gray"][stable]))), 5.0)
        self.assertGreater(result["metrics"]["background_ncc"], 0.85)

    def test_three_spread_static_cells_are_sufficient(self):
        reference, static = scene()
        current, _ = transformed(reference)
        three_cells = np.zeros_like(static)
        three_cells[12:82, 12:105] = 1
        three_cells[12:82, 255:345] = 1
        three_cells[195:275, 12:100] = 1
        three_cells &= static
        result = register_background(reference, current, three_cells)
        self.assertTrue(result["success"], result["metrics"])
        self.assertEqual(result["metrics"]["occupied_grid_cells"], 3)
        self.assertGreaterEqual(result["metrics"]["hull_area_fraction"], 0.03)

    def test_unrelated_scene_is_not_registered(self):
        reference, static = scene(7)
        unrelated, _ = scene(91)
        result = register_background(reference, unrelated, static)
        self.assertFalse(result["success"])
        self.assertIsNone(result["matrix"])

    def test_textureless_background_is_rejected(self):
        gray = np.full((HEIGHT, WIDTH), 110, dtype=np.float32)
        static = np.ones_like(gray, dtype=np.uint8)
        result = register_background(gray, gray.copy(), static)
        self.assertFalse(result["success"])
        self.assertEqual(result["code"], "insufficient_features")

    def test_small_static_patch_cannot_define_whole_frame_transform(self):
        reference, _ = scene()
        current, _ = transformed(reference)
        patch = np.zeros_like(reference, dtype=np.uint8)
        patch[5:125, 5:115] = 1
        result = register_background(reference, current, patch)
        self.assertFalse(result["success"])
        self.assertIn(result["code"], {"poor_coverage", "insufficient_features",
                                       "tracking_failed"})

    def test_large_camera_move_is_not_forced_into_success(self):
        reference, static = scene()
        current, _ = transformed(reference, angle=0, dx=26, dy=0)
        result = register_background(reference, current, static)
        self.assertFalse(result["success"])
        self.assertIn(result["code"], {"transform_out_of_range", "tracking_failed",
                                       "low_inlier_support", "poor_coverage"})

    def test_invalid_config_returns_code_without_calling_opencv(self):
        reference, static = scene()
        for config in (
            {"mask_erode_px": -1},
            {"lk_window_px": 0},
            {"lk_window_px": 20},
            {"quality_level": float("nan")},
            {"max_corners": 0},
            {"min_scale": 1.1, "max_scale": 1.0},
            {"ransac_threshold_px": -1},
            {"min_inlier_fraction": "many"},
        ):
            with self.subTest(config=config):
                result = register_background(reference, reference, static,
                                             config=config)
                self.assertFalse(result["success"])
                self.assertEqual(result["code"], "invalid_config")
                self.assertIsNone(result["matrix"])

    def test_invalid_shapes_masks_and_nonfinite_pixels(self):
        reference, static = scene()
        current, _ = transformed(reference)
        self.assertEqual(register_background(reference, current[:-1], static)["code"],
                         "invalid_input")
        self.assertEqual(register_background(reference, current, static[:-1])["code"],
                         "invalid_mask")
        self.assertEqual(register_background(reference, current, static,
                                             static[:-1])["code"], "invalid_mask")
        bad = current.copy()
        bad[0, 0] = np.nan
        self.assertEqual(register_background(reference, bad, static)["code"],
                         "invalid_input")
        self.assertEqual(register_background(reference, current,
                                             np.zeros_like(static))["code"],
                         "insufficient_background")


if __name__ == "__main__":
    unittest.main()

