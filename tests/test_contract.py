"""
test_contract.py — GIS ↔ UI 계약 검증

UI(web/index.html)가 의존해도 되는 것만 여기서 고정한다.
값은 실측 후 바뀐다. 구조는 안 바뀐다. 그 경계가 이 파일이다.

깨지면: GIS 쪽이 UI를 말없이 부순 것이다. 머지하기 전에 UI 담당과 합의할 것.
"""
import hashlib
import json
from pathlib import Path

import pytest

ROOT = Path(__file__).resolve().parents[1]
WEB = ROOT / "web" / "data"

VERDICTS = {"clear", "needs_cv", "blocked", "unknown"}
REQUIRED = {
    "seg_uid": str,
    "seg_id": str,
    "width_min_m": (float, int, type(None)),
    "width_max_m": (float, int, type(None)),
    "verdict": str,
    "width_verified": bool,
    "midpoint_fallback": bool,
    "inherited": bool,
    "route_usage": int,
    "length_m": (float, int),
}


@pytest.fixture(scope="module")
def seg():
    return json.loads((WEB / "segments.geojson").read_text(encoding="utf-8"))


def test_files_exist():
    for n in ["segments", "buildings", "boundary", "hydrants", "stations"]:
        assert (WEB / f"{n}.geojson").exists(), f"web/data/{n}.geojson 없음 → publish_web.py 실행"


def test_crs_is_4326(seg):
    """좌표계는 4326으로 고정. 5186으로 내보내면 지도가 아프리카 앞바다로 간다."""
    for f in seg["features"][:200]:
        for lon, lat in _coords(f["geometry"]):
            assert 126.8 < lon < 127.1, f"경도 이탈 {lon} — CRS가 4326이 아니다"
            assert 35.0 < lat < 35.3, f"위도 이탈 {lat} — CRS가 4326이 아니다"


def test_fields_present_and_typed(seg):
    """UI가 읽는 필드는 이름도 타입도 바뀌지 않는다."""
    for f in seg["features"]:
        p = f["properties"]
        for k, t in REQUIRED.items():
            assert k in p, f"{p.get('seg_id')}: 필드 '{k}' 누락"
            assert isinstance(p[k], t), f"{p.get('seg_id')}: '{k}' 타입 {type(p[k])}"


def test_verdict_vocabulary(seg):
    """판정 문자열은 이 4개뿐이다. 늘리면 UI 색 매핑에 구멍이 난다."""
    got = {f["properties"]["verdict"] for f in seg["features"]}
    assert got <= VERDICTS, f"미정의 verdict: {got - VERDICTS}"


def test_seg_id_unique(seg):
    ids = [f["properties"]["seg_id"] for f in seg["features"]]
    assert len(ids) == len(set(ids)), "seg_id 중복. 불변 키가 깨졌다"


def test_width_band_is_ordered(seg):
    """하한 <= 상한. 뒤집히면 폭 산출 로직이 잘못된 것이다."""
    bad = [p["seg_id"] for f in seg["features"] if (p := f["properties"])
           and p["width_min_m"] is not None and p["width_max_m"] is not None
           and p["width_min_m"] > p["width_max_m"] + 0.01]
    assert not bad, f"width_min > width_max: {bad[:5]}"


def test_schema_matches_data(seg):
    s = json.loads((WEB / "segments.schema.json").read_text(encoding="utf-8"))
    assert s["count"] == len(seg["features"]), "schema.count 와 실제 건수 불일치"
    assert s["crs"] == "EPSG:4326"
    assert set(s["fields"]) >= set(REQUIRED)


def test_segment_schemas_identify_final_processed_data():
    """웹 스키마도 고도 처리가 끝난 processed 원본의 해시를 보존한다."""
    processed = ROOT / "data" / "processed"
    expected = hashlib.sha256((processed / "segments.geojson").read_bytes()).hexdigest()
    for directory in (processed, WEB):
        schema = json.loads((directory / "segments.schema.json").read_text(encoding="utf-8"))
        assert schema["sha256"] == expected, f"{directory}: 최종 원본과 스키마 해시 불일치"


def test_buildings_have_height():
    """3D extrusion 재료. h 가 없거나 0이면 건물이 납작해진다."""
    b = json.loads((WEB / "buildings.geojson").read_text(encoding="utf-8"))
    for f in b["features"]:
        assert f["properties"]["h"] >= 3.3, "0층 건물은 1층(3.3m)으로 클리핑되어야 한다"


def _coords(g):
    t, c = g["type"], g["coordinates"]
    if t == "Point":
        yield c
    elif t in ("LineString", "MultiPoint"):
        yield from c
    elif t in ("Polygon", "MultiLineString"):
        for r in c:
            yield from r
    elif t == "MultiPolygon":
        for p in c:
            for r in p:
                yield from r


# ── 웹 정적 검증 ──────────────────────────────────────────────
# ★ 미니맵이 하루 종일 안 뜬 원인이 여기 걸렸을 문제였다.
#   index.html 에서 지운 요소(#s-use)를 app.js 가 계속 참조했고,
#   거기서 예외가 나 그 뒤 코드(폭 밴드·미니맵)가 통째로 안 돌았다.
#   화면 일부가 비는 건 눈에 보이지만 "절반이 안 뜨는" 건 원인 찾기가 어렵다.

WEBDIR = ROOT / "web"


def _read(name):
    return (WEBDIR / name).read_text(encoding="utf-8")


def _js():
    """web/js/** 전체를 이어붙인 것.

    ★ 2026-08-21. 종전에는 `_read("app.js")` 였다. app.js 1,260줄을
      web/js/ 27개 모듈로 쪼갰으므로 파일 하나를 읽으면 아무것도 못 잡는다.
      **여기를 안 고치면 테스트가 조용히 통과한다** — 검사 대상이 사라진
      것이지 문제가 없어진 게 아니다. glob 으로 바꿔 모듈이 더 늘어도
      전부 잡히게 한다(contract.yml 의 JS 검사가 glob 인 것과 같은 이유).
    """
    return "\n".join(p.read_text(encoding="utf-8")
                      for p in sorted((WEBDIR / "js").rglob("*.js")))


def _page_dom_missing(webdir, page):
    """각 HTML이 불러오는 상대 JS 모듈 그래프의 DOM 참조를 검사한다."""
    import re
    from urllib.parse import urlsplit

    html = (webdir / page).read_text(encoding="utf-8")
    ids = set(re.findall(r"id=[\"']([^\"']+)[\"']", html))
    visited, used = set(), set()

    def visit(path):
        path = path.resolve()
        if path in visited:
            return
        visited.add(path)
        code = path.read_text(encoding="utf-8")
        used.update(re.findall(r"\$\([\"']#([^\"']+)[\"']\)", code))
        used.update(re.findall(r"getElementById\([\"']([^\"']+)[\"']\)", code))
        imports = r"\b(?:from\s*|import\s*(?:\(\s*)?)[\"'](\.[^\"']+)[\"']"
        for specifier in re.findall(imports, code):
            visit(path.parent / urlsplit(specifier).path)

    for source in re.findall(r"<script\b[^>]*\bsrc=[\"']([^\"']+)[\"']", html):
        url = urlsplit(source)
        if not url.scheme and not url.netloc:
            visit(webdir / url.path.lstrip("/"))
    assert visited, f"{page}: 검사할 스크립트가 없다"
    return used - ids


@pytest.mark.parametrize("page", ["index.html"])
def test_web_dom_refs_exist(page):
    missing = _page_dom_missing(WEBDIR, page)
    assert not missing, f"{page}에 없는 DOM id: {sorted(missing)}"


def test_page_dom_graph_keeps_pages_separate_and_checks_shared_imports(tmp_path):
    files = {
        "index.html": '<div id="shared"></div><script src="./main.js?v=BUILD"></script>',
        "demo.html": '<div id="shared"></div><div id="demo"></div><script src="./demo.js"></script>',
        "main.js": 'import "./shared.js";',
        "demo.js": 'import "./shared.js"; document.getElementById("demo");',
        "shared.js": 'import "./main.js"; document.getElementById("shared");',
    }
    for name, content in files.items():
        (tmp_path / name).write_text(content, encoding="utf-8", newline="\n")
    assert not _page_dom_missing(tmp_path, "index.html")
    assert not _page_dom_missing(tmp_path, "demo.html")
    (tmp_path / "demo.html").write_text(files["demo.html"].replace('id="demo"', 'id="other"'),
                                      encoding="utf-8", newline="\n")
    assert _page_dom_missing(tmp_path, "demo.html") == {"demo"}
    assert not _page_dom_missing(tmp_path, "index.html")
    (tmp_path / "shared.js").write_text('document.getElementById("missing-shared");',
                                      encoding="utf-8", newline="\n")
    assert _page_dom_missing(tmp_path, "index.html") == {"missing-shared"}
    assert _page_dom_missing(tmp_path, "demo.html") == {"demo", "missing-shared"}


def test_web_toggle_targets_handled():
    """패널 토글(data-t)이 web/js 에서 처리되어야 한다."""
    import re
    html, js = _read("index.html"), _js()
    for t in set(re.findall(r'data-t="([^"]+)"', html)):
        key = "m-" if t.startswith("m-") else t
        assert f'"{t}"' in js or f'"{key}"' in js, f"토글 '{t}' 가 web/js 에서 처리되지 않는다"


def test_web_assets_linked():
    """index.html 이 분리된 파일들을 참조해야 한다."""
    html = _read("index.html")
    for a in ("style.css", "config.js", "js/main.js"):
        assert a in html, f"index.html 이 {a} 를 참조하지 않는다"
    assert "<style>" not in html, "index.html 에 인라인 <style> 이 있다. style.css 로 옮길 것"
    assert 'type="module"' in html, (
        "js/main.js 는 ES 모듈이다. type=\"module\" 없이 부르면 import 에서 죽는다")


def test_web_data_files_referenced():
    """app.js 가 읽는 web/data 파일이 실제로 있어야 한다.

    ★ 정규식으로 fetch 배열을 긁던 방식은 폐기했다. 표현이 조금만 바뀌어도
      엉뚱한 배열을 잡는다(2026-08-14 에 "a" 를 파일명으로 오인).
      이제 근거는 두 곳이다 — data.js 의 BASE_KEYS 와 config.js 의 marker.data.
    """
    import re
    js = _read("js/data.js")
    cfg = _read("config.js")

    m = re.search(r'BASE_KEYS\s*=\s*\[([^\]]*)\]', js)
    assert m, "web/js/data.js 에 BASE_KEYS = [...] 선언이 없다"
    names = set(re.findall(r'"([\w_]+)"', m.group(1)))

    # 마커 데이터는 config.js 의 spec.data 가 정본이다.
    names |= set(re.findall(r'\bdata\s*:\s*"([\w_]+)"', cfg))

    # 키 != 파일명인 것들(hyd → hydrants). data.js 의 FILENAME 이 정본이다.
    m2 = re.search(r'FILENAME\s*=\s*\{([^}]*)\}', js)
    alias = dict(re.findall(r'(\w+)\s*:\s*"([\w_]+)"', m2.group(1))) if m2 else {}

    assert names, "읽을 데이터 파일 목록이 비었다"
    for n in sorted(names):
        f = alias.get(n, n)
        assert (WEBDIR / "data" / f"{f}.geojson").exists(), \
            f"web/data/{f}.geojson 없음 (선언: {n})"


def test_marker_spec_self_contained():
    """마커 스펙이 자기 데이터·팝업을 들고 있어야 한다.

    ★ 2026-08-14 리팩의 계약이다. 가로등 마커 하나를 추가하는 데 6곳을
      고쳐야 했던 것이 계기였다. web/js 에 손딕셔너리가 되살아나면 여기서 걸린다.
    """
    import re
    js = _js()
    cfg = _read("config.js")
    assert "MK_SRC = {" not in js, "MK_SRC 손딕셔너리가 되살아났다. spec.data 를 쓸 것"
    assert "const POPUP={" not in js, "POPUP 손딕셔너리가 되살아났다. spec.popup 을 쓸 것"
    assert 'spec.id === "m-' not in js, "마커 id 특수분기가 생겼다. 선언으로 뺄 것"
    ids = re.findall(r'\bid\s*:\s*"(m-[\w-]+)"', cfg)
    # 2026-11-17: 가로등을 화면에서 빼 CCTV·소화전·소방서·119안전센터 4종이 됐다.
    assert len(ids) >= 4, f"마커 스펙이 부족하다: {ids}"
    for i in ids:
        assert f'"{i}"' not in _read("index.html"), \
            f"index.html 에 {i} 토글이 손으로 박혀 있다. ui/toggles.js 가 생성한다"


# ── ETL 스크립트 계약 ────────────────────────────────────────
# ★ 같은 회귀가 세 번 반복됐다. 스크립트가 paths.py 를 안 쓰고 자체 RAW 를 정의하면
#   FIRE_LANE_RAW 환경변수가 무시되고 원본을 못 찾는다(전부 MISSING).
#   패치를 적용할 때마다 되돌아갔으므로 테스트로 고정한다.

ETL = ROOT / "src" / "firelane"


def test_etl_uses_paths_module():
    """ETL 스크립트는 경로를 자체 정의하지 않고 paths.py 를 써야 한다."""
    import re
    for f in ("ingest.py", "segments.py", "terrain.py", "ortho.py", "publish_web.py"):
        src = (ETL / f).read_text(encoding="utf-8")
        own = re.findall(r'^(?:RAW|OUT|PROCESSED|WEB)[\w,\s]*=\s*ROOT.*$', src, re.M)
        assert not own, f"{f} 가 경로를 자체 정의한다: {own}. paths.py 를 쓸 것"
        assert "from firelane.paths import" in src, f"{f} 가 paths.py 를 import 하지 않는다"


def test_publish_z_is_optional():
    """z 는 terrain.py 산출물이므로 필수 컬럼이면 DEM 없이 파이프라인이 죽는다."""
    src = (ETL / "publish_web.py").read_text(encoding="utf-8")
    assert '"unknown_reason","z","geometry"' not in src, \
        "publish_web.py 가 z 를 필수 컬럼으로 요구한다. 선택 컬럼으로 둘 것"
def test_optional_layers_not_silently_empty(seg):
    """
    조용한 결측 방어.

    2026-08-14: raw 폴더를 gjcity/ 로 옮겼는데 segments.py 가 옛 경로를 읽고 있었다.
    glob 이 빈 리스트를 돌려줬고 `if _lp:` 가 그냥 지나가서
    light_count 가 전부 0 인 채 파이프라인이 "OK" 를 찍었다.
    '있어야 할 데이터가 0건'은 정상이 아니다.
    """
    P = [f["properties"] for f in seg["features"]]
    n = sum(1 for p in P if p.get("light_count"))
    assert n > 0, "light_count 전부 0 — 가로등 CSV 경로 확인 (RAW/gjcity/*streetlight*.csv)"


# ── seg_uid ──────────────────────────────────────────────────
# seg_id 는 실행마다 갈린다(1266→1087 때 전부 밀렸다). 외부(실측 DB·영상판정·
# 향후 DB PK)가 붙을 키는 seg_uid 하나뿐이므로 형식과 유일성을 계약으로 고정한다.
import re

SEG_UID_RE = re.compile(r"^[A-Z]{2}-\d{6}-\d{6}-[0-9A-Z]{4}$")


def test_seg_uid_format(seg):
    """형식이 깨지면 파싱하는 쪽(로그·DB·야장)이 전부 깨진다."""
    for f in seg["features"]:
        u = f["properties"]["seg_uid"]
        assert SEG_UID_RE.match(u), f"seg_uid 형식 위반: {u}"


def test_seg_uid_unique(seg):
    """
    중복은 중점이 1m 안에 겹치고 도로명도 같은 구간이 둘 이상이라는 뜻이다.
    접미사로 회피하면 다음 실행에 접미사 순서가 바뀌어 키가 또 갈린다.
    병합 규칙을 봐야 한다.
    """
    ids = [f["properties"]["seg_uid"] for f in seg["features"]]
    dup = {i for i in ids if ids.count(i) > 1}
    assert not dup, f"seg_uid 중복 {len(dup)}건: {sorted(dup)[:5]}"


def test_seg_uid_retention():
    """
    직전 실행 대비 유지율 90%. 무너지면 실측값이 미아가 된다.
    검증: NODE_TOL/SNAP_TOL 0.5 -> 0.6 에서 99.4% (2026-08-14)
    """
    import csv
    p = ROOT / "data" / "processed" / "seg_uid_map.csv"
    if not p.exists():
        pytest.skip("최초 실행 — 비교 대상 없음")
    prev = {r["seg_uid"] for r in csv.DictReader(p.open(encoding="utf-8"))}
    if not prev:
        pytest.skip("이력 없음")
    cur = {f["properties"]["seg_uid"]
           for f in json.loads((WEB / "segments.geojson").read_text(encoding="utf-8"))["features"]}
    ret = len(prev & cur) / len(prev)
    assert ret >= 0.90, f"seg_uid 유지율 {ret:.1%} — 키 규칙 재검토"


def test_web_uses_stable_segment_key():
    """호버 제목은 원래 도로명이며 GIS 번호나 내부 키를 표시하지 않는다.

    2026-09-18: seg_label의 기초번호에 교차 도로 번호가 섞이는 사례를
    확인했다. 사용자 요청에 따라 road_name만 표시하고, 도로명이 없을 때도
    seg_label로 되돌아가지 않는다. seg_uid는 기존 데이터 조인 용도로 유지한다.
    """
    import re

    # ★ 2026-09-15. `seg_uid` 예외를 한 곳 연다 — `ui/route.js`.
    #   `web/data/route_vehicle.json` 의 **조인 키**가 seg_uid 이고
    #   (`publish_web.py`: "조인 키는 seg_uid — seg_id 는 실행 간 유지되지
    #   않는다"), 경로 표시는 그 파일에서 구간별 통행 가능·비용을 읽어야 한다.
    #   금지의 뜻은 "내부 키를 관제사에게 보이지 마라" 이지 "데이터를 잇지
    #   마라" 가 아니다. 그래서 **표출 금지는 그대로 두고** 그 파일이
    #   seg_uid 를 화면 문자열에 넣지 않는지 아래에서 따로 본다.
    # 2026-09-29: 사진 결과와 시연 구간도 같은 안정 키로 연결한다.
    # 파일명만 허용하면 다른 폴더의 동명 파일까지 열리므로 정확한 경로로 제한한다.
    JOIN_OK = {
        "apartment-candidates.js",  # 후보 접속 구간에 기존 공공도로 비용·판정 조인
        "ui/route.js",              # route_vehicle.json과 구간·경로 결과 조인
        "ui/roi-photo.js",          # 사진·선택 도형 조인; 화면에는 도로명·길이 표시
        "ui/cctv-photo-support.js", # 사진 연결 구간과 도로 원자료 조인; 도로명·길이 표시
        "ui/cctv-photo-editor.js",  # 사진 등록의 도로 선택 값 조인; 선택 문구는 도로명만 표시
        "ui/cctv-photo-local.js",   # 로컬 사진의 도로 기준 폭·버전 검증; 내부 키 표출 없음
        "ui/route-review.js",       # 노랑 구간과 근거 사진 조인; 화면은 도로명 표시
        "layers/photo-road.js",    # 사진에 연결된 도로를 안정 키 필터로 강조
        "layers/junction-display.js",  # 검토한 교차부 표시 면을 원본 결측 구간에 조인
        "ui/route-photos.js",       # 경로 UID로 사진 조인·중복 제거; 화면은 도로 순서·이름과 CCTV명
        "demo/photo-review.js",     # 임시 판단의 도로 근거 검증·복원에 사용; 화면은 도로명 표시
        "road-assessment/width-policy.js",  # 두 지도의 공유 폭 정책에서 사진·판단을 도로와 조인
        "ui/tooltip.js",            # 열린 도로 설명을 최신 평가와 조인; 화면에는 도로명만 표시
    }
    SHOWS = ("innerHTML", "textContent", "`", "text-field", "setHTML")

    def strip(src):
        """주석은 뺀다. 이 규칙을 왜 만들었는지 설명하려면 주석에 그 이름을
        써야 하는데, 그것까지 잡으면 자기 문서를 자기가 막는다."""
        src = re.sub(r"/\*.*?\*/", "", src, flags=re.S)
        return re.sub(r"^\s*//.*$", "", src, flags=re.M)

    files = sorted((WEBDIR / "js").rglob("*.js"))
    tooltip = strip((WEBDIR / "js/ui/tooltip.js").read_text(encoding="utf-8"))
    assert "p.road_name" in tooltip, "호버 제목이 원래 도로명을 쓰지 않는다"
    assert "seg_label" not in tooltip, "호버에 GIS 기초번호 범위를 표시하면 안 된다"

    for f in files:
        code = strip(f.read_text(encoding="utf-8"))
        assert "seg_no" not in code, (
            f"{f.name} 이 seg_no 를 쓴다 — 정렬 순번이라 노딩에 흔들린다. "
            "호버에는 road_name을 표시한다")
        if "seg_uid" not in code:
            continue
        relative = f.relative_to(WEBDIR / "js").as_posix()
        assert relative in JOIN_OK, (
            f"{f.name} 이 seg_uid 를 쓴다 — 내부 키다. 화면에 띄우지 마라. "
            "호버에는 road_name을 표시한다. 데이터 조인이 필요하면 이 테스트의 "
            "JOIN_OK 에 근거와 함께 적어라")
        for line in code.splitlines():
            if "seg_uid" in line:
                assert not any(t in line for t in SHOWS), (
                    f"{f.name} 이 seg_uid 를 화면 문자열에 넣는다: {line.strip()[:70]}")


@pytest.mark.parametrize("relative,display", [
    ("apartment-candidates.js", True),
    ("other/apartment-candidates.js", False),
    ("ui/route.js", True),
    ("ui/roi-photo.js", True),
    ("ui/cctv-photo-support.js", True),
    ("ui/cctv-photo-editor.js", True),
    ("ui/cctv-photo-local.js", True),
    ("ui/route-review.js", True),
    ("layers/photo-road.js", True),
    ("layers/junction-display.js", True),
    ("ui/route-photos.js", True),
    ("demo/photo-review.js", True),
    ("road-assessment/width-policy.js", True),
    ("other/width-policy.js", False),
    ("other/route.js", False),
    ("other/roi-photo.js", False),
    ("other/cctv-photo-support.js", False),
    ("other/cctv-photo-editor.js", False),
    ("other/cctv-photo-local.js", False),
    ("other/route-review.js", False),
    ("other/photo-road.js", False),
    ("other/junction-display.js", False),
    ("other/route-photos.js", False),
    ("other/photo-review.js", False),
])
def test_segment_key_guard_rejects_display_and_unregistered_paths(tmp_path, monkeypatch,
                                                                relative, display):
    """조인 허용이 내부 키 표출이나 다른 폴더의 동명 파일까지 허용하지 않는다."""
    web = tmp_path / "web"
    tooltip = web / "js/ui/tooltip.js"
    tooltip.parent.mkdir(parents=True)
    tooltip.write_text("tip.textContent = p.road_name;\n", encoding="utf-8")
    target = web / "js" / relative
    target.parent.mkdir(parents=True, exist_ok=True)
    code = "tip.textContent = p.seg_uid;" if display else "const road = records[p.seg_uid];"
    target.write_text(code + "\n", encoding="utf-8")
    monkeypatch.setitem(globals(), "WEBDIR", web)
    with pytest.raises(AssertionError, match="화면 문자열" if display else "JOIN_OK"):
        test_web_uses_stable_segment_key()


def test_web_css_has_no_dead_tip_rules():
    """툴팁에서 쓰지 않는 #tip 규칙이 style.css 에 남아 있으면 안 된다.

    화면에는 영향이 없지만, 다음 사람이 그 클래스가 살아 있다고 오해한다.
    """
    import re
    css, js = _read("style.css"), _js()
    dead = [c for c in re.findall(r'#tip \.([\w-]+)', css)
            if f'class="{c}"' not in js and f"class='{c}'" not in js
            and f'class="{c} ' not in js]
    assert not dead, f"style.css 의 죽은 #tip 규칙: {sorted(set(dead))}"


def test_verdict_matches_rules_for_every_segment():
    """1,101구간 **각각**이 규칙대로 칠해졌는가.

    ★ 2026-08-22. 지금까지 아무도 이걸 검증한 적이 없다. 계약 테스트는
      개수(159/400/190/352)만 봤고, 개별 구간이 규칙과 맞는지는 안 봤다.
      seg_label 을 만들어놓고 툴팁이 seg_no 를 쓰던 것과 같은 구멍이다.
      개수가 맞아도 안이 뒤바뀌었을 수 있다.

    여기서 재현하는 규칙 — 정본은 seg/geom.py verdict() 와 segments.py 다.

      0. min/max 없음 · unknown_reason=width  unknown   단면 검토 보류
      1. wmax < 3.0                        blocked   담이 소방차보다 좁다
      2. wmax 없음 · wmin < 3.0 ·
         road_bt < 3.0                     blocked   ★ 두 근거 독립 일치
                                                     (2026-08-18 도입.
                                                      대장폭 단독으로는
                                                      실측을 뒤집지 않는다)
      3. wmin >= 7.0 · 정규표본 2개 이상    clear     양쪽 주정차해도 통과
      4. wmin >= 7.0 · 정규표본 1개        needs_cv  DM02825 사고 방어
      5. wmin 있음                         needs_cv
      6. 그 외                             unknown
      7. needs_cv 인데 CCTV 25m 밖         unknown

    ★ 이 테스트가 깨지면 둘 중 하나다. 규칙을 고쳤는데 여기를 안 고쳤거나,
      산출물이 규칙을 안 따르거나. 어느 쪽이든 멈추고 봐야 한다.
    """
    import json

    from firelane.seg.params import PARK, TRUCK

    seg = ROOT / "web" / "data" / "segments.geojson"
    if not seg.exists():
        pytest.skip("web/data/segments.geojson 없음 — publish 를 먼저 돌려라")

    num = lambda v: float(v) if v not in (None, "") else None
    feats = json.loads(seg.read_text(encoding="utf-8"))["features"]

    # ★ 필요한 컬럼이 없으면 이 검사는 조용히 틀린 답을 낸다.
    #   2026-08-22 에 실제로 겪었다 — n_sample 이 없는 옛 산출물로 돌렸더니
    #   "표본 1개 방어" 18구간이 규칙 위반으로 잡혔다. 판정은 멀쩡했고
    #   검사가 못 읽은 것이었다. 없으면 통과가 아니라 실패해야 한다.
    need = {"width_min_m", "width_max_m", "road_bt_m", "n_sample",
            "cv_feasible", "verdict", "unknown_reason"}
    missing = need - set(feats[0]["properties"])
    assert not missing, (
        f"segments.geojson 에 컬럼이 없다: {sorted(missing)}\n"
        "  publish 화이트리스트(publish_web.py _cols)를 확인하고 다시 발행할 것.\n"
        "  이 컬럼 없이는 판정 검증이 성립하지 않는다.")

    bad = []
    for f in feats:
        x = f["properties"]
        wmin, wmax = num(x.get("width_min_m")), num(x.get("width_max_m"))
        bt = num(x.get("road_bt_m"))
        ns = x.get("n_sample")
        ns = int(ns) if ns not in (None, "") else None

        if wmin is None and wmax is None and x.get("unknown_reason") == "width":
            # 측정 불가 사유는 명목폭 단독 판정보다 먼저 보존한다(결정 268).
            exp = "unknown"
        elif wmax is not None and wmax < TRUCK:
            exp = "blocked"
        elif (wmax is None and (wmin is None or wmin < TRUCK)
              and bt is not None and bt < TRUCK):
            exp = "blocked"
        elif wmin is not None and wmin >= TRUCK + 2 * PARK:
            exp = "needs_cv" if (ns is not None and ns <= 1) else "clear"
        elif wmin is not None:
            exp = "needs_cv"
        else:
            exp = "unknown"

        if exp == "needs_cv" and not x.get("cv_feasible"):
            exp = "unknown"

        if exp != x["verdict"]:
            bad.append(f"{x.get('seg_id')} {x.get('road_name')}: "
                       f"산출 {x['verdict']} · 규칙 {exp} "
                       f"(wmin={wmin} wmax={wmax} bt={bt} n={ns})")

    assert not bad, (
        f"판정이 규칙과 어긋난 구간 {len(bad)}개\n  "
        + "\n  ".join(bad[:15]))



@pytest.mark.parametrize("wmin,wmax,reason,value,valid", [
    (None, None, "width", "unknown", True),
    (None, None, None, "unknown", False),
    (None, None, "width", "blocked", False),
    (1.87, 2.25, "width", "unknown", False),
])
def test_review_contract_requires_missing_width_and_explicit_reason(
        tmp_path, monkeypatch, wmin, wmax, reason, value, valid):
    """단면 보류를 허용하되 사유 누락과 실제 좁은 폭의 오분류를 잡는다."""
    output = tmp_path / "web" / "data"
    output.mkdir(parents=True)
    properties = dict(seg_id="SYNTHETIC", road_name="합성도로", width_min_m=wmin,
                      width_max_m=wmax, road_bt_m=2.0, n_sample=0,
                      cv_feasible=False, verdict=value, unknown_reason=reason)
    (output / "segments.geojson").write_text(
        json.dumps({"features": [{"properties": properties}]}), encoding="utf-8")
    monkeypatch.setitem(globals(), "ROOT", tmp_path)
    if valid:
        test_verdict_matches_rules_for_every_segment()
    else:
        with pytest.raises(AssertionError, match="판정이 규칙과 어긋난"):
            test_verdict_matches_rules_for_every_segment()


def test_marker_popup_declaration_is_used():
    """`config.js` 의 `spec.popup` 이 화면에서 실제로 호출돼야 한다.

    ★ 2026-08-23. `layers/markers.js` 가 팝업을 직접 만들면서
      `p.name` · `p.sub` · `p.addr` 을 읽고 있었다. **그 세 이름은 어느
      마커 데이터에도 없다** — cctv 는 `카메라대수`, hydrants 는 `시설번호`,
      stations 는 `소방서 및 안전센터명` 이다. 그래서 3D 마커를 누르면
      제목이 전부 `undefined` 로 떴다.

      app.js 를 web/js 로 쪼갤 때 POPUP 수집을 안 옮기면서 생겼고,
      `test_marker_spec_self_contained` 는 손딕셔너리가 **없는지**만 보고
      선언이 **쓰이는지**는 안 봐서 초록불이었다.
      결정 83 의 계약은 "선언이 자기 것을 전부 든다" 이고, 그 계약은
      선언을 실제로 부를 때만 성립한다.
    """
    import re
    mk = _read("js/layers/markers.js")
    assert "spec.popup" in mk, (
        "layers/markers.js 가 CONFIG.markers 의 spec.popup 을 호출하지 않는다.\n"
        "  팝업 HTML 을 코드에서 직접 만들면 데이터 속성명과 조용히 어긋난다.")
    # ★ poi.js 는 p.name / p.addr 을 정당하게 쓴다(상가 데이터에 그 속성이 있다).
    #   검사는 마커 팝업 파일로만 좁힌다.
    # ★ 주석은 뺀다. 이 규칙을 왜 만들었는지 설명하려면 그 이름을 써야 하는데,
    #   그것까지 잡으면 자기 문서를 자기가 막는다(08-22 에 두 번 겪었다).
    code = re.sub(r"/\*.*?\*/", "", mk, flags=re.S)
    code = re.sub(r"^\s*//.*$", "", code, flags=re.M)
    for dead in ("p.name}", "p.sub", "p.addr"):
        assert dead not in code, (
            f"마커 팝업이 `{dead}` 를 읽는다 — 마커 데이터에 없는 속성이다. "
            "spec.popup 을 쓸 것")


def test_unknown_reason_vocabulary_is_declared_in_three_places():
    """`unknown_reason` 어휘가 산출·스키마·화면 셋에서 같아야 한다.

    ★ 2026-08-23. 08-22 에 `no_cctv` 를 넷으로 쪼갰는데 `seg/report.py` 의
      스키마는 `null|width|no_cctv` 라는 옛 어휘를 그대로 적고 있었다(R7 위반).
      `web/config.js` 의 reason 표는 이미 넷을 갖고 있어 **화면은 멀쩡했고
      그래서 아무도 몰랐다.** UI 를 새로 짜는 사람이 스키마를 보고 분기하면
      없는 키로 분기한다.

    `test_schema_matches_data` 는 컬럼 **집합**만 본다. 값 어휘는 안 본다.

    ★ 산출물이 아니라 **코드**를 본다. 스키마 JSON 은 생성물이라 파이프라인을
      다시 돌려야 갱신되는데, 그러면 이 검사가 재실행 시점에 의존한다.
      어휘를 정하는 `segments.py`와 승인 CCTV 제외 모듈에서 읽는다.
    """
    import re
    # ★ 주석을 먼저 걷어낸다. segments.py 는 이 어휘를 주석에서도 잔뜩
    #   설명하므로, 안 걷으면 "설명만 있고 코드에는 없는" 값까지 잡는다.
    seg_src = "\n".join(
        re.sub(r"#.*$", "", ln)
        for rel in ("src/firelane/segments.py", "src/firelane/seg/cctv.py")
        for ln in (ROOT / rel).read_text(encoding="utf-8").splitlines())
    # ★ `reason = "..."` 만 보면 안 된다. 실제 코드에는 여러 줄 삼항이 있어
    #   (`("no_cctv_narrow" if ... else "no_cctv_thin")`) 그 방식으로는
    #   넷 중 둘을 놓친다. 값 자체를 찾는다.
    emitted = set(re.findall(r'"(no_cctv[a-z_]*|width)"', seg_src))
    assert len(emitted) >= 5, f"segments.py 에서 사유 어휘를 못 찾았다: {emitted}"

    schema_src = (ROOT / "src/firelane/seg/report.py").read_text(encoding="utf-8")
    blk = schema_src[schema_src.index('"unknown_reason"'):][:900]
    miss_s = sorted(r for r in emitted if r not in blk)
    assert not miss_s, (
        f"seg/report.py 스키마가 설명하지 않는 사유: {miss_s}\n"
        "  segments.py 가 내는 값과 스키마 서술을 같이 고칠 것(R7).")

    cfg = _read("config.js")
    reason_blk = cfg[cfg.index("reason: {"):][:900]
    miss_c = sorted(r for r in emitted if r not in reason_blk)
    assert not miss_c, (
        f"web/config.js 의 reason 표에 없는 사유: {miss_c}\n"
        "  툴팁이 빈칸으로 뜬다.")


def test_web_data_has_no_unintended_orphan():
    """발행되는데 아무도 안 읽는 레이어가 있는가.

    ★ `test_web_data_files_referenced` 는 **한 방향**만 본다 —
      "선언된 것이 실재하는가". 반대 방향(발행됐는데 소비자가 없는가)은
      아무도 안 봤고, `lightpoles.geojson` 163KB 가 그 상태였다(2026-08-23).

      web/data 는 40MB 상한을 받는 공간이다. 아무도 안 읽는 파일이 쌓이면
      그 상한이 빨리 찬다. 더 나쁜 것은 다음 사람이 그것을 보고 "쓰이나 보다"
      하고 유지하는 것이다 — 08-22 에 `zOf` · `width(f)` · `POPUP` 을 옮기지
      않은 것과 같은 이유다.

    ★ 의도된 미배선은 여기 적는다. **적는 행위가 곧 기록이다** —
      `<!--stale-ok-->` 마커와 같은 방식이다.
    """
    import re

    # 예정 작업이라 데이터를 먼저 발행해 둔 것. 배선하면 여기서 뺀다.
    # ★ 2026-08-23. `lightpoles.geojson` 을 뺐다 — 배선했다.
    #   `web/js/layers/poles.js` 가 읽고 `pole-dot` · `pole-glow` 로 그린다.
    #   화이트리스트가 비는 것이 정상 상태다. 여기에 뭔가 있으면
    #   "발행은 하는데 아무도 안 쓴다" 는 뜻이고, 그건 web/data 40MB
    #   상한을 갉아먹는다.
    # 2026-10-07: 지도 내부 음영을 제거해 현재 웹에서는 읽지 않는다.
    # 기존 발행 데이터·계보는 재생성하지 않고 보존한다(DECISIONS §209).
    # 2026-11-17: 사용자 요청으로 가로등을 화면에서 뺐다. 발행 자료·계보는 재생성하지 않고 보존한다.
    INTENDED: set[str] = {"mask_soft.geojson", "lightpoles.geojson", "streetlights.geojson"}

    js = _read("js/data.js")
    cfg = _read("config.js")
    alljs = _js()

    m = re.search(r"BASE_KEYS\s*=\s*\[([^\]]*)\]", js)
    names = set(re.findall(r'"([\w_]+)"', m.group(1)))
    names |= set(re.findall(r'\bdata\s*:\s*"([\w_]+)"', cfg))
    names |= set(re.findall(r'load\("([\w_]+)"\)', alljs))
    m2 = re.search(r"FILENAME\s*=\s*\{([^}]*)\}", js)
    alias = dict(re.findall(r'(\w+)\s*:\s*"([\w_]+)"', m2.group(1))) if m2 else {}
    read = {alias.get(n, n) + ".geojson" for n in names}

    # 파이프라인이 **읽는** 것도 소비자다(ortho 가 scope.geojson 을 읽는다).
    # 쓰기(to_file)는 소비가 아니다 — 그것을 소비로 세면 모든 발행물이
    # 자기 자신 덕에 통과한다.
    pysrc = "\n".join(p.read_text(encoding="utf-8")
                      for p in (ROOT / "src/firelane").rglob("*.py"))
    read |= set(re.findall(r'read_file\(\s*(?:WEB|W)\s*/\s*"([\w_.]+)"', pysrc))
    read |= set(re.findall(r'(?:WEB|W)\s*/\s*"([\w_.]+)"\s*\)\.read_text', pysrc))

    published = {p.name for p in (WEB).glob("*.geojson")}
    orphan = sorted(published - read - INTENDED)
    assert not orphan, (
        f"발행되는데 아무도 안 읽는 레이어: {orphan}\n"
        "  배선하거나, publish_web.py 에서 발행을 멈추거나,\n"
        "  의도된 미배선이면 이 테스트의 INTENDED 에 근거와 함께 적어라.")


def test_segment_fields_are_internally_consistent(seg):
    """구간 하나 안에서 필드끼리 모순이 없는가.

    ★ `test_verdict_matches_rules_for_every_segment` 는 **판정 규칙**만 본다.
      필드 사이의 관계는 아무도 안 봤다. 아래는 그중 코드를 읽지 않고도
      참이어야 하는 것들이다 — 하나라도 깨지면 산출 로직이 어긋난 것이다.

    ★ 2026-08-23 도입 시점에 1,101구간 전부 통과했다. 즉 이 검사는 지금
      있는 버그를 잡으려고 만든 것이 아니라 **앞으로 생길 것**을 잡는다.
      폭 산출을 손대는 작업(clearance 재검토 · wmax 결손 해소)이 예정돼
      있으므로 그때 여기서 걸린다.
    """
    num = lambda v: None if v in (None, "") else float(v)
    bad = []

    def chk(cond, why, p):
        if not cond:
            bad.append(f"{p.get('seg_label') or p.get('seg_id')}: {why}")

    for f in seg["features"]:
        p = f["properties"]
        wmin, wmax = num(p.get("width_min_m")), num(p.get("width_max_m"))
        cov, ns = num(p.get("width_cov")), p.get("n_sample")
        dist, rl = num(p.get("cctv_dist_m")), num(p.get("run_length_m"))

        # 벽 사이 폭은 도로 폭보다 좁을 수 없다(width.py 가 보정한다)
        if wmin is not None and wmax is not None:
            chk(wmax >= wmin - 1e-9, f"wmax {wmax} < wmin {wmin}", p)
        # 폭과 소스는 같이 있거나 같이 없다
        chk((wmin is None) == (p.get("width_src") in (None, "")),
            f"wmin={wmin} 인데 width_src={p.get('width_src')!r}", p)
        # 커버율은 비율이다
        if cov is not None:
            chk(0.0 <= cov <= 1.0, f"width_cov {cov} 가 0~1 밖", p)
        # 표본이 없으면 폭도 없다
        if ns == 0:
            chk(wmin is None, "n_sample 0 인데 폭이 있다", p)
        # 가까워도 검토 승인된 별도 골목은 관측 후보에서 제외한다.
        if dist is not None:
            from shapely.geometry import shape

            from firelane.seg.cctv import SIDE_ROAD_REASON, approved_exclusion
            from firelane.seg.params import CCTV_RANGE
            excluded = approved_exclusion(shape(f["geometry"]), p.get("road_name"), published=True)
            candidate = dist <= CCTV_RANGE and excluded is None
            chk(bool(p.get("cv_feasible")) == candidate,
                f"cv_feasible={p.get('cv_feasible')} 인데 cctv_dist_m={dist}", p)
            if p.get("unknown_reason") == SIDE_ROAD_REASON:
                chk(excluded is not None, "승인하지 않은 기하에 별도 골목 사유가 붙었습니다", p)
        # 회색이면 사유가 있고, 회색이 아니면 사유가 없다
        chk((p["verdict"] == "unknown") == bool(p.get("unknown_reason")),
            f"verdict={p['verdict']} · reason={p.get('unknown_reason')!r}", p)
        # 소방청 지정은 연속 100m 이상과 동치다
        from firelane.seg.params import NFA_RUN_M
        want = rl is not None and rl >= NFA_RUN_M
        chk(bool(p.get("nfa_designated")) == want,
            f"nfa_designated={p.get('nfa_designated')} 인데 run_length={rl}", p)
        # 길이는 양수다 — 08-13 에 길이 0.0m 구간 40개가 clear 로 표출됐다
        chk(num(p["length_m"]) > 0, "length_m 이 0 이하", p)
        # 폐기된 필드는 항상 거짓이다
        chk(p.get("inherited") in (False, "false", None),
            "inherited 가 참이다 — 상속은 08-12 에 폐기했다", p)
        # 실측 반영 구간만 참이다. 소스 표기 없이 검증 표시만 붙지 않는다
        chk((p.get("width_verified") is True) == (p.get("width_src") == "field"),
            f"width_verified={p.get('width_verified')} 인데 width_src={p.get('width_src')!r}", p)

    assert not bad, (f"필드 간 모순 {len(bad)}건\n  " + "\n  ".join(bad[:15]))
