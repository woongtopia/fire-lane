from __future__ import annotations

from pathlib import Path

REPO_ROOT = Path(__file__).resolve().parents[4]

# 이 표는 AGENTS.md §3(채팅/세션별 담당 경로)과 각 모듈 AGENTS.md의 "담당 경로"를
# 그대로 옮긴 것이다. AGENTS.md의 담당 경로를 바꾸면 이 표도 같이 바꾼다 —
# 그렇지 않으면 이 테스트가 실제 규칙과 어긋난 것을 검증하게 된다.
OWNERSHIP: dict[str, list[str]] = {
    "session2_calibration": [
        "src/cv/calibration",
        "src/cv/apps/calibration_app.py",
        "src/cv/tests/calibration",
    ],
    "session3_homography": [
        "src/cv/homography",
        "src/cv/apps/homography_app.py",
        "src/cv/apps/homography_test_app.py",
        "src/cv/resources/homography",
        "src/cv/tests/homography",
    ],
    "session4_privacy_input": [
        "src/cv/input/frame_extraction",
        "src/cv/privacy",
        "src/cv/apps/privacy_test_app.py",
        "src/cv/tests/privacy",
    ],
    "session5_change_gate": [
        "src/cv/input/change_gate",
    ],
    "session6_perception": [
        "src/cv/perception",
        "src/cv/apps/perception_app.py",
    ],
    "session7_measurement": [
        "src/cv/measurement",
        "src/cv/apps/measurement_app.py",
        "src/cv/resources/measurement",
        "src/cv/tests/measurement",
    ],
    "session99_pipeline": [
        "src/cv/pipeline",
        "src/cv/paths.py",
        "src/cv/apps/integrated_pipeline",
        "src/cv/tests/pipeline",
    ],
}


def _is_nested(inner: str, outer: str) -> bool:
    if inner == outer:
        return True
    return inner.startswith(outer + "/") or outer.startswith(inner + "/")


def test_declared_paths_exist() -> None:
    missing = [
        path
        for paths in OWNERSHIP.values()
        for path in paths
        if not (REPO_ROOT / path).exists()
    ]
    assert not missing, f"AGENTS.md에 있지만 실제로 없는 경로: {missing}"


def test_ownership_paths_do_not_overlap() -> None:
    conflicts: list[tuple[str, str, str, str]] = []
    modules = list(OWNERSHIP.items())
    for i, (module_a, paths_a) in enumerate(modules):
        for module_b, paths_b in modules[i + 1 :]:
            for path_a in paths_a:
                for path_b in paths_b:
                    if _is_nested(path_a, path_b):
                        conflicts.append((module_a, path_a, module_b, path_b))
    assert not conflicts, f"두 세션이 겹치는 경로를 담당 선언함: {conflicts}"
