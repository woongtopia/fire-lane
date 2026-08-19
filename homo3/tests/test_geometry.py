import unittest
from io import BytesIO

import numpy as np
from PIL import Image

from road_width.aruco_calibration import calibrate_aruco_scale
from road_width.config import MeasurementConfig
from road_width.geometry import ProjectedObstacle, measure_passage
from road_width.image_utils import (
    make_display_preview,
    prepare_image,
    preview_points_to_original,
)
from road_width.homography import build_manual_homography, estimate_road_homography


class PassageMeasurementTests(unittest.TestCase):
    def setUp(self) -> None:
        self.mask = np.zeros((100, 100), dtype=np.uint8)
        self.mask[:, 10:90] = 1

    def test_metric_corridor_between_two_obstacles(self) -> None:
        obstacles = [
            ProjectedObstacle("자동차", 0.9, 10, 30, 70),
            ProjectedObstacle("전봇대", 0.8, 70, 90, 70),
        ]
        result = measure_passage(self.mask, obstacles, 0.1, 2.5)
        self.assertTrue(result.metric_available)
        self.assertAlmostEqual(result.road_width_m, 7.9)
        self.assertAlmostEqual(result.passage_width_m, 4.0)
        self.assertEqual(result.left_obstacle, "자동차")
        self.assertEqual(result.right_obstacle, "전봇대")
        self.assertTrue(result.can_pass)
        self.assertEqual(result.road_line_x1_px, 10)
        self.assertEqual(result.road_line_x2_px, 89)
        self.assertEqual(result.passage_line_x1_px, 30)
        self.assertEqual(result.passage_line_x2_px, 70)
        self.assertIsNotNone(result.line_y_px)

    def test_assumed_road_width_produces_provisional_metric_scale(self) -> None:
        result = measure_passage(self.mask, [], assumed_road_width_m=5.0)
        self.assertTrue(result.metric_available)
        self.assertAlmostEqual(result.road_width_m, 5.0)
        self.assertEqual(result.metric_scale_source, "provisional")
        self.assertIsNotNone(result.can_pass)

    def test_no_scale_is_still_supported_for_library_callers(self) -> None:
        result = measure_passage(self.mask, [])
        self.assertFalse(result.metric_available)
        self.assertIsNone(result.road_width_m)


class ConfigTests(unittest.TestCase):
    def test_homography_is_scaled_for_input_resolution(self) -> None:
        config = MeasurementConfig.from_dict(
            {
                "camera_matrix": [[1000, 0, 500], [0, 1000, 250], [0, 0, 1]],
                "dist_coeffs": [0, 0, 0, 0, 0],
                "homography": np.eye(3).tolist(),
                "image_size": [1000, 500],
                "output_size": [500, 500],
                "meters_per_pixel": 0.02,
            }
        )
        scaled = config.homography_for_size((500, 250))
        np.testing.assert_allclose(scaled, np.diag([2.0, 2.0, 1.0]))


class ImageRotationTests(unittest.TestCase):
    def setUp(self) -> None:
        image = Image.new("RGB", (3, 2), "black")
        image.putpixel((0, 0), (255, 0, 0))
        buffer = BytesIO()
        image.save(buffer, format="PNG")
        self.image_bytes = buffer.getvalue()

    def test_clockwise_90_rotation(self) -> None:
        rotated = prepare_image(self.image_bytes, 90)
        self.assertEqual(rotated.size, (2, 3))
        self.assertEqual(rotated.getpixel((1, 0)), (255, 0, 0))

    def test_invalid_rotation_is_rejected(self) -> None:
        with self.assertRaises(ValueError):
            prepare_image(self.image_bytes, 45)

    def test_display_preview_limits_both_dimensions(self) -> None:
        portrait = Image.new("RGB", (3000, 4000), "white")
        preview = make_display_preview(portrait)
        self.assertEqual(preview.size, (450, 600))
        self.assertEqual(portrait.size, (3000, 4000))

    def test_preview_points_are_scaled_to_original(self) -> None:
        points = preview_points_to_original(
            [(45, 60), (405, 540)], (450, 600), (3000, 4000)
        )
        self.assertEqual(points, [(300.0, 400.0), (2700.0, 3600.0)])


class HomographyTests(unittest.TestCase):
    def test_trapezoid_road_is_rectified(self) -> None:
        mask = np.zeros((600, 800), dtype=np.uint8)
        source = np.array([[330, 120], [470, 120], [700, 580], [100, 580]], np.int32)
        import cv2

        cv2.fillConvexPoly(mask, source, 1)
        estimate = estimate_road_homography(mask)
        warped = cv2.warpPerspective(mask, estimate.matrix, estimate.output_size, flags=cv2.INTER_NEAREST)
        top = np.flatnonzero(warped[80])
        bottom = np.flatnonzero(warped[720])
        self.assertGreater(len(top), 580)
        self.assertGreater(len(bottom), 580)
        self.assertLess(abs(len(top) - len(bottom)), 20)

    def test_manual_points_map_to_bev_corners(self) -> None:
        source = np.asarray(
            [[330, 120], [470, 120], [700, 580], [100, 580]], dtype=np.float32
        )
        estimate = build_manual_homography(source)
        import cv2

        mapped = cv2.perspectiveTransform(source.reshape(1, 4, 2), estimate.matrix)[0]
        expected = np.asarray([[50, 0], [649, 0], [649, 799], [50, 799]], dtype=np.float32)
        np.testing.assert_allclose(mapped, expected, atol=0.01)

    def test_manual_points_require_correct_order(self) -> None:
        with self.assertRaises(ValueError):
            build_manual_homography(
                np.asarray([[470, 120], [330, 120], [700, 580], [100, 580]])
            )


class ArucoCalibrationTests(unittest.TestCase):
    def test_repeated_marker_frames_recover_metric_scale(self) -> None:
        import cv2

        dictionary = cv2.aruco.getPredefinedDictionary(cv2.aruco.DICT_4X4_50)
        marker = cv2.aruco.generateImageMarker(dictionary, 0, 100)
        images = []
        for x, y in ((40, 40), (150, 120), (230, 230)):
            canvas = np.full((400, 400), 255, dtype=np.uint8)
            canvas[y : y + 100, x : x + 100] = marker
            images.append(cv2.cvtColor(canvas, cv2.COLOR_GRAY2RGB))

        calibration = calibrate_aruco_scale(
            images,
            np.eye(3),
            (400, 400),
            marker_size_m=0.2,
        )
        self.assertEqual(len(calibration.sample_values), 3)
        self.assertEqual(calibration.detected_markers, 3)
        self.assertAlmostEqual(calibration.meters_per_pixel, 0.2 / 99.0)
        self.assertAlmostEqual(calibration.relative_spread, 0.0)


if __name__ == "__main__":
    unittest.main()
