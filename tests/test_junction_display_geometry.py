"""Synthetic geometry regressions; these fixtures are not field observations."""
from types import SimpleNamespace

import pytest
from build_junction_display import _end_face
from junction_display_geometry import make_chain_patches, make_terminal_patch
from shapely.geometry import GeometryCollection, LineString, box
from shapely.ops import unary_union


def road(points, width=None):
    return SimpleNamespace(geometry=LineString(points), width_min_m=width,
                           verdict="unknown" if width is None else "pass",
                           unknown_reason="width" if width is None else None)


def chain_fixture():
    targets = [road([(0, 10), (0, 0)]), road([(0, 0), (10, 0)])]
    neighbors = [road([(0, 10), (0, 15)], 4), road([(10, 0), (15, 0)], 4)]
    source = unary_union([box(-2, -2, 2, 15), box(-2, -2, 15, 2)])
    return targets, neighbors, source


def test_l_chain_covers_original_lines_without_overlap_or_inferred_width():
    targets, neighbors, source = chain_fixture()
    original = [r.geometry.wkb for r in targets]
    buildings = box(-1.5, 4, -0.5, 5)
    surfaces, faces = make_chain_patches(targets, neighbors, source, buildings,
                                         end_face=_end_face)
    assert len(surfaces) == len(faces) == 2
    for target, surface, before in zip(targets, surfaces, original, strict=True):
        assert surface.geom_type == "Polygon" and surface.is_valid
        assert target.geometry.difference(surface).length == 0
        assert surface.difference(source).area == 0
        assert surface.intersection(buildings).area == 0
        assert target.geometry.wkb == before
        assert target.width_min_m is None and target.verdict == "unknown"
    assert surfaces[0].intersection(surfaces[1]).area == 0
    assert surfaces[0].intersection(surfaces[1]).length > 0
    assert max(surface.bounds[3] for surface in surfaces) == 10
    assert max(surface.bounds[2] for surface in surfaces) == 10


@pytest.mark.parametrize("change", ["disconnected", "known_width", "source_gap", "building"])
def test_chain_rejects_changed_inputs_instead_of_filling_them(change):
    targets, neighbors, source = chain_fixture()
    buildings = GeometryCollection()
    if change == "disconnected":
        targets[1].geometry = LineString([(0.01, 0), (10, 0)])
    elif change == "known_width":
        targets[0].width_min_m = 3
    elif change == "source_gap":
        source = source.difference(box(-3, 4, 3, 5))
    else:
        buildings = box(-1, 4, 1, 5)
    with pytest.raises(ValueError):
        make_chain_patches(targets, neighbors, source, buildings, end_face=_end_face)


def test_terminal_crop_excludes_other_branches_and_stops_at_original_ends():
    target = road([(0, 0), (0, 10)])
    neighbor = road([(-10, 0), (0, 0)], 4)
    source = unary_union([box(-2, -2, 2, 15), box(-10, -2, 10, 2),
                          box(20, 0, 30, 10)])
    buildings = box(0.5, 4, 1.5, 5)
    original = target.geometry.wkb
    surface = make_terminal_patch(target, neighbor, source, buildings,
                                  clip_bounds=(-2, -2, 2, 12))
    assert surface.geom_type == "Polygon" and surface.is_valid
    assert surface.bounds == (-2, 0, 2, 10)
    assert target.geometry.difference(surface).length == 0
    assert surface.difference(source).area == 0
    assert surface.intersection(buildings).area == 0
    assert target.geometry.wkb == original
    assert target.width_min_m is None and target.unknown_reason == "width"


def test_terminal_accepts_shared_end_face_without_extending_either_centerline():
    target = road([(0, 0), (0, 10)])
    neighbor = road([(0, -10), (0, 0)], 4)
    surface = make_terminal_patch(target, neighbor, box(-2, 0, 2, 10),
                                  GeometryCollection(), clip_bounds=(-2, 0, 2, 10))
    assert surface.area == 40
    assert surface.intersection(neighbor.geometry.buffer(2, cap_style="flat")).area == 0


def test_terminal_rejects_only_point_contact_with_existing_band():
    target = road([(0, 0), (0, 10)])
    neighbor = road([(-10, -10), (0, 0)], 2)
    with pytest.raises(ValueError, match="meet the existing continuation band"):
        make_terminal_patch(target, neighbor, box(0, 0, 2, 10),
                            GeometryCollection(), clip_bounds=(0, 0, 2, 10))


@pytest.mark.parametrize("change", ["disconnected", "source_gap", "building", "crop"])
def test_terminal_rejects_uncovered_line_or_unreviewed_connection(change):
    target = road([(0, 0), (0, 10)])
    neighbor = road([(0, -10), (0, 0)], 4)
    source = box(-2, -2, 2, 12)
    buildings = GeometryCollection()
    bounds = (-2, -2, 2, 12)
    if change == "disconnected":
        neighbor.geometry = LineString([(0, -10), (0, -0.01)])
    elif change == "source_gap":
        source = source.difference(box(-3, 4, 3, 5))
    elif change == "building":
        buildings = box(-1, 4, 1, 5)
    else:
        bounds = (-2, -2, 2, 9)
    with pytest.raises(ValueError):
        make_terminal_patch(target, neighbor, source, buildings, clip_bounds=bounds)
