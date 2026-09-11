"""DEM ZIP은 디렉터리 전체가 아니라 승인된 IMG 한 파일만 임시로 푼다."""
import tempfile
import zipfile
from contextlib import contextmanager
from pathlib import Path

import pytest

from firelane.terrain import _dem_image


@contextmanager
def _zip(names):
    temporary = tempfile.NamedTemporaryFile(suffix=".zip", delete=False)
    path = Path(temporary.name)
    temporary.close()
    try:
        with zipfile.ZipFile(path, "w") as zipped:
            for name in names:
                zipped.writestr(name, f"payload:{name}".encode())
        yield path
    finally:
        path.unlink(missing_ok=True)


def test_dem_image_materializes_nested_member_and_removes_it():
    with _zip(["35616/35616.img"]) as archive, _dem_image(archive) as image:
        assert image.read_bytes() == b"payload:35616/35616.img"
        materialized = image
    assert not materialized.exists()


@pytest.mark.parametrize("members", [[], ["a.img", "nested/b.img"]])
def test_dem_image_rejects_missing_or_ambiguous_img(members):
    with _zip(members) as archive, pytest.raises(RuntimeError, match="정확히 1개"):
        with _dem_image(archive):
            pass
