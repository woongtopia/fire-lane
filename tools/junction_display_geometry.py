"""Pure geometry for reviewed null-width chains and terminal display surfaces.

These helpers never assign a width, alter a centerline or add a routing edge.
Source selection and reviewed crop bounds belong to the calling generator.
"""
from __future__ import annotations

import math

from shapely.geometry import LineString, MultiPoint, box
from shapely.ops import split, unary_union

_TOL = 1e-7  # Coordinate arithmetic only; not a snap or measurement tolerance.


def _unknown_line(target):
    width = target.width_min_m
    missing = width is None or (isinstance(width, (int, float)) and math.isnan(width))
    if not missing or target.verdict != "unknown" or target.unknown_reason != "width":
        raise ValueError("Display target must retain unknown/width and a missing width")
    line = target.geometry
    if line.geom_type != "LineString" or line.is_empty or not line.is_valid or line.length <= 0:
        raise ValueError("Display target needs an unchanged nonempty centerline")
    return line


def _ends(line):
    return tuple(line.coords[0][:2]), tuple(line.coords[-1][:2])


def _unit(a, b):
    dx, dy = b[0] - a[0], b[1] - a[1]
    length = math.hypot(dx, dy)
    if not math.isfinite(length) or length <= _TOL:
        raise ValueError("Cannot determine a clipping direction")
    return dx / length, dy / length


def _neighbor_at(neighbor, endpoint):
    width = neighbor.width_min_m
    if width is None or not math.isfinite(width) or width <= 0:
        raise ValueError("Reviewed continuation must have a valid existing width")
    line = neighbor.geometry
    if line.geom_type != "LineString" or line.is_empty or endpoint not in _ends(line):
        raise ValueError("Reviewed continuation must share the exact endpoint")


def _cut_line(a, b, surface):
    dx, dy = _unit(a, b)
    lo_e, lo_n, hi_e, hi_n = surface.bounds
    reach = 2 * max(math.hypot(e - a[0], n - a[1])
                    for e in (lo_e, hi_e) for n in (lo_n, hi_n)) + 1
    return LineString([(a[0] - dx * reach, a[1] - dy * reach),
                       (a[0] + dx * reach, a[1] + dy * reach)])


def _covering_polygon(geometry, line):
    parts = list(geometry.geoms) if hasattr(geometry, "geoms") else [geometry]
    matches = [part for part in parts if part.geom_type == "Polygon" and not part.is_empty
               and part.is_valid and line.difference(part).length <= _TOL]
    if len(matches) != 1:
        raise ValueError("Source crop must contain the complete centerline in one polygon")
    return matches[0]


def _cap(surface, face, line):
    return _covering_polygon(split(surface, _cut_line(face[0], face[1], surface)), line)


def _validate(surface, line, source, buildings):
    surface = _covering_polygon(surface, line)
    if surface.difference(source).area > 0 or surface.intersection(buildings).area > 0:
        raise ValueError("Display surface may not extend outside source roads or into buildings")
    return surface


def make_chain_patches(targets, continuations, road_surface, buildings, *, end_face):
    """Return ``(surfaces, faces)`` in target order for one reviewed two-road chain.

    Each continuation belongs to the corresponding target's nonshared end.
    ``end_face(neighbor, endpoint)`` reuses the generator's existing flat end face.
    The source is cropped by the envelope of those faces and the original lines,
    capped at the two existing faces, then divided at the unchanged shared node.
    """
    if len(targets) != 2 or len(continuations) != 2:
        raise ValueError("Exactly two targets and two reviewed continuations are required")
    lines = [_unknown_line(target) for target in targets]
    shared = set(_ends(lines[0])).intersection(_ends(lines[1]))
    if len(shared) != 1:
        raise ValueError("Reviewed chain must have one exact shared endpoint")
    shared = shared.pop()
    outer = [next(point for point in _ends(line) if point != shared) for line in lines]
    faces = []
    for neighbor, endpoint in zip(continuations, outer, strict=True):
        _neighbor_at(neighbor, endpoint)
        faces.append(end_face(neighbor, endpoint))
    window = MultiPoint([p for face in faces for p in face]
                        + [p[:2] for line in lines for p in line.coords]).envelope
    line_union = unary_union(lines)
    surface = _covering_polygon(road_surface.intersection(window).difference(buildings), line_union)
    for face in faces:
        surface = _cap(surface, face, line_union)
    u, v = (_unit(shared, endpoint) for endpoint in outer)
    direction = (shared[0] + u[0] + v[0], shared[1] + u[1] + v[1])
    pieces = split(surface, _cut_line(shared, direction, surface))
    surfaces = [_validate(_covering_polygon(pieces, line), line, road_surface, buildings)
                for line in lines]
    if surfaces[0].intersection(surfaces[1]).area > 0:
        raise ValueError("Chain display surfaces must not overlap")
    if surfaces[0].distance(surfaces[1]) > _TOL:
        raise ValueError("Chain display surfaces must remain connected")
    for patch, face in zip(surfaces, faces, strict=True):
        if patch.buffer(_TOL).intersection(LineString(face)).length <= 10 * _TOL:
            raise ValueError("Chain surface must meet the reviewed existing road end face")
    return surfaces, faces


def make_terminal_patch(target, continuation, road_surface, buildings, *, clip_bounds):
    """Clip a reviewed source road to one existing terminal, without extending it.

    The explicit review window removes other branches of the same source polygon.
    Perpendicular planes through the original endpoints stop the surface at the
    original terminal; the source polygon supplies the lateral shape, not a width.
    """
    line = _unknown_line(target)
    a, b = _ends(line)
    common = set((a, b)).intersection(_ends(continuation.geometry))
    if len(common) != 1:
        raise ValueError("Terminal must have one exact reviewed connection")
    _neighbor_at(continuation, common.pop())
    if (len(clip_bounds) != 4 or not all(math.isfinite(v) for v in clip_bounds)
            or clip_bounds[0] >= clip_bounds[2] or clip_bounds[1] >= clip_bounds[3]):
        raise ValueError("An explicit valid reviewed crop is required")
    surface = _covering_polygon(road_surface.intersection(box(*clip_bounds)).difference(buildings), line)
    dx, dy = _unit(a, b)
    for endpoint in (a, b):
        surface = _cap(surface, [endpoint, (endpoint[0] - dy, endpoint[1] + dx)], line)
    surface = _validate(surface, line, road_surface, buildings)
    band = continuation.geometry.buffer(continuation.width_min_m / 2,
                                        cap_style="flat", join_style="bevel")
    if surface.buffer(_TOL).intersection(band).area <= 100 * _TOL ** 2:
        raise ValueError("Terminal display must meet the existing continuation band")
    return surface
