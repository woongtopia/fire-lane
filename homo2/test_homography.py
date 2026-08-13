import unittest

import numpy as np

from homography import HomographyError, estimate_homography, measure_cross_section, measure_distance, transform_points


class HomographyTests(unittest.TestCase):
    def setUp(self):
        self.true_h = np.array([
            [0.012, 0.001, -4.0],
            [-0.002, -0.018, 12.0],
            [0.00008, -0.0003, 1.0],
        ])
        self.image = np.array([
            [180, 680], [980, 680], [300, 420], [860, 420],
            [450, 300], [760, 300], [570, 520], [710, 520],
        ], dtype=float)
        self.world = transform_points(self.true_h, self.image)

    def test_recovers_known_mapping(self):
        result = estimate_homography(self.image, self.world)
        predicted = transform_points(result.matrix, self.image)
        np.testing.assert_allclose(predicted, self.world, atol=1e-9)
        self.assertLess(result.rmse_m, 1e-9)

    def test_distance_is_world_plane_distance(self):
        result = estimate_homography(self.image, self.world)
        distance, mapped = measure_distance(result.matrix, self.image[0], self.image[1])
        self.assertAlmostEqual(distance, np.linalg.norm(mapped[1] - mapped[0]), places=10)
        self.assertAlmostEqual(distance, np.linalg.norm(self.world[1] - self.world[0]), places=8)

    def test_rejects_collinear_points(self):
        points = [(0, 0), (1, 1), (2, 2), (3, 3)]
        with self.assertRaises(HomographyError):
            estimate_homography(points, points)

    def test_requires_four_points(self):
        with self.assertRaises(HomographyError):
            estimate_homography([(0, 0), (1, 0), (0, 1)], [(0, 0), (1, 0), (0, 1)])

    def test_one_click_cross_section_interpolates_boundaries(self):
        matrix = np.eye(3)
        section = measure_cross_section(
            matrix,
            [(0, 0), (1, 10)],
            [(5, 0), (7, 10)],
            (3, 5),
        )
        self.assertAlmostEqual(section.y_m, 5.0)
        self.assertAlmostEqual(section.width_m, 5.5)
        np.testing.assert_allclose(section.world_points, [[0.5, 5], [6, 5]])

    def test_one_click_rejects_outside_boundary_range(self):
        with self.assertRaises(HomographyError):
            measure_cross_section(np.eye(3), [(0, 0), (0, 5)], [(4, 0), (4, 5)], (2, 7))


if __name__ == "__main__":
    unittest.main()
