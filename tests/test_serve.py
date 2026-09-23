"""tools/serve.py --scene3d 가 3D 골격과 앱이 읽는 계약 초안만 내주는가.

★ 3D 앱은 계약 정본(src/contracts)을 읽어야 해서 저장소 루트를 기준으로
  연다. 허용 목록이 무너지면 .env·원천 자료·도구가 그대로 열린다.
"""
from __future__ import annotations

import http.client
import http.server
import re
import threading
import urllib.error
import urllib.request
from contextlib import contextmanager
from functools import partial
from http.server import ThreadingHTTPServer

import pytest
import serve


class _NoRedirect(urllib.request.HTTPRedirectHandler):
    def redirect_request(self, *args, **kwargs):
        return None


@contextmanager
def _running(handler_cls, directory):
    httpd = ThreadingHTTPServer(("127.0.0.1", 0), partial(handler_cls, directory=str(directory)))
    threading.Thread(target=httpd.serve_forever, daemon=True).start()
    try:
        yield f"http://127.0.0.1:{httpd.server_address[1]}"
    finally:
        httpd.shutdown()
        httpd.server_close()


@pytest.fixture()
def base_url():
    with _running(serve.Scene3DHandler, serve.REPO) as url:
        yield url


def _open(url: str):
    """(상태, 헤더) 를 돌려준다. 리다이렉트는 따라가지 않는다."""
    opener = urllib.request.build_opener(_NoRedirect)
    try:
        with opener.open(url, timeout=5) as r:
            return r.status, r.headers
    except urllib.error.HTTPError as e:
        return e.code, e.headers


def _status(url: str) -> int:
    return _open(url)[0]


@pytest.fixture()
def tmp_repo(tmp_path, monkeypatch):
    """서버가 보는 저장소를 임시 트리로 바꾼다. 실제 저장소에는 파일을 만들지 않는다."""
    repo = tmp_path / "repo"
    (repo / "scene3d").mkdir(parents=True)
    (repo / "scene3d" / "index.html").write_text("<p>scene3d</p>", encoding="utf-8")
    contracts = repo / "src" / "contracts"
    contracts.mkdir(parents=True)
    for name in ("scene_package_draft.json", "placement_policy_draft.json"):
        (contracts / name).write_text("{}", encoding="utf-8")
    monkeypatch.setattr(serve, "SCENE3D", (repo / "scene3d").resolve())
    monkeypatch.setattr(serve, "CONTRACTS", contracts.resolve())
    monkeypatch.setattr(serve, "CONTRACT_FILES", tuple(
        (contracts / name).resolve() for name in ("scene_package_draft.json", "placement_policy_draft.json")))
    return repo


def test_scene3d_and_contract_draft_are_served(base_url):
    assert _status(f"{base_url}/scene3d/") == 200
    assert _status(f"{base_url}/scene3d/app/main.js") == 200
    assert _status(f"{base_url}/scene3d/fixtures/synthetic-straight-road.scene.json") == 200
    assert _status(f"{base_url}/src/contracts/scene_package_draft.json") == 200
    assert _status(f"{base_url}/src/contracts/placement_policy_draft.json") == 200
    assert _status(f"{base_url}/") == 302


@pytest.mark.parametrize("path", [
    "/README.md",
    "/.env.example",
    "/sources.yaml",
    "/src/contracts/__init__.py",
    "/src/contracts/",
    "/src/firelane/paths.py",
    "/web/index.html",
    "/tools/serve.py",
    "/scene3d/../README.md",
    "/scene3d/%2e%2e/README.md",
    "/src/contracts/../../README.md",
    # 테스트 이름이 환경변수에 들어가므로 긴 경로에는 짧은 이름을 붙인다.
    pytest.param("/scene3d/" + "b" * 40000, id="path-too-long"),
])
def test_paths_outside_the_allow_list_are_not_served(base_url, path):
    assert _status(f"{base_url}{path}") == 404


def test_other_contract_files_are_not_served_even_if_added(tmp_repo):
    """계약 폴더에 다른 JSON 이 생겨도 자동으로 열리지 않는다(최소 권한)."""
    contracts = tmp_repo / "src" / "contracts"
    (contracts / "route_draft.json").write_text('{"secret": 1}', encoding="utf-8")
    (contracts / "SCENE_PACKAGE_DRAFT.JSON.bak").write_text("{}", encoding="utf-8")
    with _running(serve.Scene3DHandler, tmp_repo) as url:
        assert _status(f"{url}/src/contracts/scene_package_draft.json") == 200
        assert _status(f"{url}/src/contracts/placement_policy_draft.json") == 200
        assert _status(f"{url}/src/contracts/route_draft.json") == 404
        assert _status(f"{url}/src/contracts/SCENE_PACKAGE_DRAFT.JSON.bak") == 404
        assert _status(f"{url}/src/contracts/") == 404


def test_backslash_segment_does_not_leak_outside_files(base_url):
    """`%5c` 가 든 구간이 README 를 열면 안 된다. 어떤 응답이든 README 내용이 나오면 안 된다.

    ★ 응답 상태는 운영체제마다 다르다. Windows 는 `\\` 를 경로 구분자로 봐 그 구간을
      버리고 scene3d/ 의 index 를 내준다(200). Linux 는 보통 글자로 봐 없는 파일이다(404).
    """
    readme = (serve.REPO / "README.md").read_text(encoding="utf-8").splitlines()[0]
    try:
        with urllib.request.urlopen(f"{base_url}/scene3d/%2e%2e%5cREADME.md", timeout=5) as r:
            status, body = r.status, r.read().decode("utf-8", errors="replace")
    except urllib.error.HTTPError as e:
        status, body = e.code, e.read().decode("utf-8", errors="replace")
    assert status in (200, 404), status
    assert readme not in body
    if status == 200:
        assert "FireLane 3D" in body, "200 이면 scene3d/ 의 index 여야 한다"


def test_directory_requests_do_not_need_python_312_index_pages(tmp_repo, monkeypatch):
    """CI·Docker 기준인 Python 3.11 의 표준 처리기에는 `index_pages` 가 없다(3.12 에서 생김).

    3.12 개발 PC 에서도 3.11 에서 깨지는 것을 잡도록 그 속성을 지우고 디렉터리를 요청한다.
    """
    monkeypatch.delattr(http.server.SimpleHTTPRequestHandler, "index_pages", raising=False)
    with _running(serve.Scene3DHandler, tmp_repo) as url:
        assert _status(f"{url}/scene3d/") == 200
        assert _status(f"{url}/src/contracts/") == 404


def test_index_file_link_leaving_the_allow_list_is_not_served(tmp_repo, tmp_path):
    """디렉터리 요청 때 표준 처리기가 고르는 index.html 도 링크를 푼 경로로 본다."""
    sub = tmp_repo / "scene3d" / "sub"
    sub.mkdir()
    secret = tmp_path / "secret.txt"
    secret.write_text("outside", encoding="utf-8")
    try:
        (sub / "index.html").symlink_to(secret)
    except OSError as e:
        pytest.skip(f"이 기계에서 심볼릭 링크를 만들 수 없다: {e}")
    with _running(serve.Scene3DHandler, tmp_repo) as url:
        assert _status(f"{url}/scene3d/sub/") == 404
        assert _status(f"{url}/scene3d/sub/index.html") == 404


def _raw_get(base_url: str, path: str, host: str | None):
    """Host 헤더를 직접 정해 보낸다. None 이면 Host 없이 보낸다."""
    port = int(base_url.rsplit(":", 1)[1])
    conn = http.client.HTTPConnection("127.0.0.1", port, timeout=5)
    try:
        conn.putrequest("GET", path, skip_host=True)
        if host is not None:
            conn.putheader("Host", host)
        conn.endheaders()
        r = conn.getresponse()
        r.read()
        return r.status, r.headers
    finally:
        conn.close()


@pytest.mark.parametrize("host", [
    "attacker.example",
    "attacker.example:{port}",
    "127.0.0.1:1",
    "localhost.attacker.example:{port}",
    None,
])
def test_foreign_host_header_is_rejected(base_url, host):
    """DNS 리바인딩으로 들어온 요청(다른 이름·다른 포트·Host 없음)은 421 이다."""
    port = base_url.rsplit(":", 1)[1]
    status, headers = _raw_get(base_url, "/scene3d/app/main.js", None if host is None else host.format(port=port))
    assert status == 421
    assert headers.get("X-Content-Type-Options") == "nosniff"


def test_local_host_names_are_accepted(base_url):
    port = base_url.rsplit(":", 1)[1]
    for host in (f"127.0.0.1:{port}", f"localhost:{port}", f"LOCALHOST:{port}"):
        assert _raw_get(base_url, "/scene3d/app/main.js", host)[0] == 200, host


def test_directory_listing_is_disabled(base_url):
    assert _status(f"{base_url}/scene3d/fixtures/") == 404
    assert _status(f"{base_url}/scene3d/app/") == 404
    assert _status(f"{base_url}/scene3d/") == 200  # index.html 은 그대로 준다


@pytest.mark.parametrize("path, status", [
    ("/scene3d/app/main.js", 200),
    ("/README.md", 404),
    ("/scene3d/fixtures/", 404),
    ("/", 302),
])
def test_security_headers_on_every_scene3d_response(base_url, path, status):
    got, headers = _open(f"{base_url}{path}")
    assert got == status
    for keyword, value in serve.SCENE3D_HEADERS:
        assert headers.get(keyword) == value, keyword


@pytest.mark.parametrize("path, mime", [
    ("/scene3d/app/main.js", "text/javascript"),
    ("/scene3d/index.html", "text/html"),
    ("/scene3d/style.css", "text/css"),
    ("/scene3d/fixtures/synthetic-straight-road.scene.json", "application/json"),
    ("/src/contracts/scene_package_draft.json", "application/json"),
])
def test_content_types_are_fixed_for_nosniff(base_url, path, mime):
    """nosniff 아래에서 MIME 이 틀리면 모듈이 막힌다. 운영체제 매핑에 기대지 않는다."""
    _, headers = _open(f"{base_url}{path}")
    assert headers.get_content_type() == mime


def test_web_mode_is_unchanged():
    """기존 web/ 모드에는 scene3d 전용 헤더·MIME 을 붙이지 않는다."""
    with _running(serve.NoCacheHandler, serve.ROOT) as url:
        status, headers = _open(f"{url}/index.html")
    assert status == 200
    assert headers.get("X-Frame-Options") is None
    assert serve.NoCacheHandler.extensions_map is not serve.Scene3DHandler.extensions_map


def test_app_reads_the_same_contract_file_the_server_allows():
    """앱의 계약 경로와 서버의 허용 파일이 같은 파일을 가리킨다(한쪽만 바꾸면 실패)."""
    main_js = (serve.SCENE3D / "app" / "main.js").read_text(encoding="utf-8")
    found = re.findall(r'new URL\("\.\./(src/contracts/[^"]+)"', main_js)
    assert sorted(found) == sorted(f.relative_to(serve.REPO).as_posix() for f in serve.CONTRACT_FILES)


def test_scene3d_mode_binds_to_this_pc_only_and_web_mode_is_unchanged():
    address, handler, banner = serve.build(["--scene3d", "8123"])
    assert address == ("127.0.0.1", 8123)
    assert handler.func is serve.Scene3DHandler
    assert handler.keywords["directory"] == str(serve.REPO)
    banner.encode("cp949")  # Windows 기본 콘솔에서도 안내문을 찍을 수 있다
    address, handler, _ = serve.build(["8124"])
    assert address == ("0.0.0.0", 8124)
    assert handler.func is serve.NoCacheHandler
    assert handler.keywords["directory"] == str(serve.ROOT)
