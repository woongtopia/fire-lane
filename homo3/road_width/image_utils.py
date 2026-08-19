from __future__ import annotations

from io import BytesIO

from PIL import Image, ImageOps
from PIL import ImageDraw


VALID_ROTATIONS = (0, 90, 180, 270)


def prepare_image(image_bytes: bytes, clockwise_degrees: int = 0) -> Image.Image:
    """Apply EXIF orientation, then an optional lossless right-angle rotation."""
    if clockwise_degrees not in VALID_ROTATIONS:
        raise ValueError("회전 각도는 0, 90, 180, 270 중 하나여야 합니다.")

    image = ImageOps.exif_transpose(Image.open(BytesIO(image_bytes))).convert("RGB")
    transpose_by_angle = {
        0: None,
        90: Image.Transpose.ROTATE_270,
        180: Image.Transpose.ROTATE_180,
        270: Image.Transpose.ROTATE_90,
    }
    operation = transpose_by_angle[clockwise_degrees]
    return image if operation is None else image.transpose(operation)


def make_display_preview(
    image: Image.Image, max_size: tuple[int, int] = (800, 600)
) -> Image.Image:
    """Return a display-only thumbnail without modifying the analysis image."""
    preview = image.copy()
    preview.thumbnail(max_size, Image.Resampling.LANCZOS)
    return preview


def draw_homography_points(
    image: Image.Image, points: list[tuple[int, int]]
) -> Image.Image:
    """Draw ordered H1-H4 point markers on a manual-selection preview."""
    output = image.copy()
    draw = ImageDraw.Draw(output)
    radius = max(5, round(min(output.size) * 0.012))
    if len(points) >= 2:
        draw.line(points, fill=(255, 40, 220), width=max(2, radius // 2))
    if len(points) == 4:
        draw.line([points[-1], points[0]], fill=(255, 40, 220), width=max(2, radius // 2))
    for index, (x, y) in enumerate(points, start=1):
        draw.ellipse(
            (x - radius, y - radius, x + radius, y + radius),
            fill=(255, 40, 220),
            outline=(255, 255, 255),
            width=2,
        )
        draw.text((x + radius + 2, y - radius), f"H{index}", fill=(255, 255, 255))
    return output


def preview_points_to_original(
    points: list[tuple[int, int]],
    preview_size: tuple[int, int],
    original_size: tuple[int, int],
) -> list[tuple[float, float]]:
    if preview_size[0] <= 0 or preview_size[1] <= 0:
        raise ValueError("미리보기 크기는 양수여야 합니다.")
    scale_x = original_size[0] / preview_size[0]
    scale_y = original_size[1] / preview_size[1]
    return [(x * scale_x, y * scale_y) for x, y in points]
