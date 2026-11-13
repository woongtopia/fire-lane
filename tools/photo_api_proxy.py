"""Explicitly configured loopback bridge to the authenticated photo API.

The bearer token stays on the development server. This module does not issue tokens,
change upstream permissions, follow redirects, or accept an upstream URL from a client.
"""
from __future__ import annotations

import http.client
import json
import re
import time
from pathlib import Path
from urllib.parse import urlsplit

MAX_REQUEST_BYTES = 21 * 1024 * 1024
MAX_RESPONSE_BYTES = 22 * 1024 * 1024
DEFAULT_TIMEOUT_SECONDS = 10
_ID = r"[A-Za-z0-9_-]{1,128}"
_ROUTES = (
    (re.compile(r"/api/v1/photos"), frozenset({"GET", "POST"})),
    (re.compile(rf"/api/v1/photos/{_ID}"), frozenset({"GET", "PUT"})),
    (re.compile(rf"/api/v1/photos/{_ID}/(?:content|frame-comparison)"), frozenset({"GET"})),
    (re.compile(r"/api/v1/analysis-jobs"), frozenset({"POST"})),
    (re.compile(rf"/api/v1/analysis-jobs/{_ID}"), frozenset({"GET"})),
    # 저장된 분석 그림·측정 근거·DaCUP 마스크 조회만 중계한다(09 §3.5~§3.5b). 분석을 새로 실행하지 않는다.
    (re.compile(rf"/api/v1/analysis-results/{_ID}/(?:segmentation|measurement|obstacles)"), frozenset({"GET"})),
    (re.compile(r"/api/v1/capture-requests"), frozenset({"GET", "POST"})),
    (re.compile(rf"/api/v1/capture-requests/{_ID}"), frozenset({"GET", "PUT"})),
    (re.compile(rf"/api/v1/capture-requests/{_ID}/display"), frozenset({"POST"})),
    (re.compile(r"/api/v1/roads/status"), frozenset({"GET"})),
    # 사람의 통행 판단 등록·이력·취소(09 §6). 권한은 서버 토큰의 역할(reviewer)이 정한다.
    (re.compile(rf"/api/v1/roads/{_ID}/manual-judgments"), frozenset({"GET", "POST"})),
    (re.compile(rf"/api/v1/manual-judgments/{_ID}/revocation"), frozenset({"POST"})),
    (re.compile(r"/api/v1/catalog"), frozenset({"GET"})),
    (re.compile(r"/api/v1/scenarios"), frozenset({"GET"})),
    (re.compile(rf"/api/v1/scenarios/{_ID}/virtual-cameras"), frozenset({"GET"})),
    (re.compile(rf"/api/v1/incidents/{_ID}"), frozenset({"GET", "PUT"})),
    (re.compile(rf"/api/v1/incidents/{_ID}/judgments"), frozenset({"POST"})),
    (re.compile(rf"/api/v1/incidents/{_ID}/judgments/{_ID}/(?:revocation|recheck)"), frozenset({"POST"})),
)
_RESPONSE_TYPES = frozenset({"application/json", "image/jpeg", "image/png", "image/webp"})
# 촬영 요청 409에서만 넘기는 값. 화면이 끝나지 않은 회차를 이어 읽는 데 쓴다(09 §7.1).
_ACTIVE_CAPTURE_STATUSES = frozenset({"pending", "running"})
_CONFLICT_BODY_BYTES = 4096


class PhotoApiProxyError(ValueError):
    """Only fixed public diagnostics; never include token, URL or upstream response text.

    유일한 예외는 촬영 요청 409의 끝나지 않은 회차 번호·상태다(_active_capture). 형식을 확인한 두 값만 넘긴다.
    """

    def __init__(self, status: int, code: str, message: str, fields: dict | None = None):
        super().__init__(message)
        self.status, self.code, self.fields = status, code, fields

    def payload(self) -> dict:
        error = {"code": self.code, "message": str(self)}
        if self.fields:
            error["fields"] = self.fields
        return {"error": error}


def _active_capture(response, upstream_socket, deadline: float) -> dict | None:
    """끝나지 않은 촬영 회차의 번호와 상태만 꺼낸다. 형식이 다르면 아무것도 넘기지 않는다."""
    try:
        upstream_socket.settimeout(max(.001, deadline - time.monotonic()))
        raw = response.read(_CONFLICT_BODY_BYTES + 1)
        if len(raw) > _CONFLICT_BODY_BYTES:
            return None
        fields = json.loads(raw)["error"]["fields"]
        capture_request_id = fields["capture_request_id"]
        if not isinstance(capture_request_id, str) or not re.fullmatch(_ID, capture_request_id):
            return None
        status = fields.get("status")
    except (OSError, http.client.HTTPException, ValueError, UnicodeError, RecursionError,
            KeyError, TypeError, AttributeError):
        return None
    result = {"capture_request_id": capture_request_id}
    if isinstance(status, str) and status in _ACTIVE_CAPTURE_STATUSES:
        result["status"] = status
    return result


def is_photo_api_target(target: str) -> bool:
    """Also catch absolute-form API requests so they cannot fall through to static files."""
    try:
        path = urlsplit(target).path
    except ValueError:
        path = target
    return target.startswith("/api/v1") or path.startswith("/api/v1")


def validate_target(method: str, target: str) -> None:
    if (not target.startswith("/api/v1/") or len(target) > 4096
            or any(ord(char) < 33 or ord(char) > 126 for char in target)
            or "\\" in target or "#" in target):
        raise PhotoApiProxyError(400, "invalid_request", "사진 API 요청 주소를 확인해 주세요.")
    path = target.partition("?")[0]
    # Exact ASCII paths exclude percent/double encoding, dot traversal and empty segments.
    for pattern, methods in _ROUTES:
        if pattern.fullmatch(path):
            if method not in methods:
                raise PhotoApiProxyError(405, "method_not_allowed", "지원하지 않는 사진 API 요청 방식입니다.")
            return
    raise PhotoApiProxyError(404, "not_found", "지원하지 않는 사진 API 주소입니다.")


def _header_value(headers, name: str, *, limit: int = 512) -> str | None:
    values = headers.get_all(name, [])
    if not values:
        return None
    if len(values) != 1 or len(values[0]) > limit or any(ord(char) < 32 or ord(char) > 126 for char in values[0]):
        raise PhotoApiProxyError(400, "invalid_request", "사진 API 요청 헤더를 확인해 주세요.")
    return values[0]


class PhotoApiProxy:
    def __init__(self, token_file: Path, port: int = 8001, dataset: str = "real",
                 timeout: float = DEFAULT_TIMEOUT_SECONDS):
        if (not isinstance(port, int) or isinstance(port, bool) or not 1 <= port <= 65535
                or dataset not in {"real", "simulation"} or not 0 < timeout <= 60):
            raise PhotoApiProxyError(503, "photo_api_configuration", "서버의 사진 API 연결 설정을 확인해 주세요.")
        try:
            with Path(token_file).open("rb") as source:
                raw = source.read(8193)
            token = raw.decode("ascii").strip()
        except (OSError, ValueError, UnicodeError):
            raise PhotoApiProxyError(503, "photo_api_configuration", "서버의 사진 API 토큰 파일을 읽을 수 없습니다.") from None
        if not token or len(raw) > 8192 or any(ord(char) < 33 or ord(char) > 126 for char in token):
            raise PhotoApiProxyError(503, "photo_api_configuration", "서버의 사진 API 토큰 파일 형식을 확인해 주세요.")
        self._token, self.port, self.dataset, self.timeout = token, port, dataset, timeout

    def forward(self, method: str, target: str, headers, body: bytes = b"") -> tuple[int, str, bytes]:
        validate_target(method, target)
        if len(body) > MAX_REQUEST_BYTES:
            raise PhotoApiProxyError(413, "payload_too_large", "사진 API 요청은 21 MiB 이하여야 합니다.")
        upstream_headers = {"Authorization": f"Bearer {self._token}", "X-Dataset-Id": self.dataset}
        for name in ("Content-Type", "Idempotency-Key"):
            value = _header_value(headers, name)
            if value is not None:
                upstream_headers[name] = value
        connection = http.client.HTTPConnection("127.0.0.1", self.port, timeout=self.timeout)
        deadline = time.monotonic() + self.timeout
        try:
            connection.request(method, target, body=body if method in {"POST", "PUT"} else None,
                               headers=upstream_headers)
            connection.sock.settimeout(max(.001, deadline - time.monotonic()))
            upstream_socket = connection.sock
            response = connection.getresponse()
            if 300 <= response.status < 400:
                raise PhotoApiProxyError(502, "upstream_redirect", "사진 API의 리다이렉트 응답은 허용하지 않습니다.")
            if not 200 <= response.status < 300:
                status = response.status if 400 <= response.status <= 599 else 502
                code, message = {
                    401: ("unauthorized", "서버의 사진 API 인증이 만료됐거나 유효하지 않습니다."),
                    403: ("forbidden", "서버의 사진 API 권한을 확인해 주세요."),
                    404: ("not_found", "요청한 공유 사진 또는 분석을 찾지 못했습니다."),
                    409: ("conflict", "공유 사진 상태가 바뀌었습니다. 다시 불러온 뒤 저장해 주세요."),
                    413: ("payload_too_large", "사진 API가 허용하는 파일 크기를 넘었습니다."),
                    422: ("invalid_input", "사진 정보와 연결 도로를 확인해 주세요."),
                }.get(status, ("upstream_error", "사진 API 요청을 처리하지 못했습니다."))
                if status == 409 and method == "POST" and target.partition("?")[0] == "/api/v1/capture-requests":
                    active = _active_capture(response, upstream_socket, deadline)
                    if active:
                        raise PhotoApiProxyError(status, code, "끝나지 않은 촬영 회차가 있습니다. 그 회차를 이어서 확인합니다.",
                                                 active)
                raise PhotoApiProxyError(status, code, message)
            content_type = response.getheader("Content-Type", "").split(";", 1)[0].strip().lower()
            if content_type not in _RESPONSE_TYPES or response.getheader("Content-Encoding", "identity") != "identity":
                raise PhotoApiProxyError(502, "invalid_upstream_response", "사진 API 응답 형식을 확인할 수 없습니다.")
            lengths = response.headers.get_all("Content-Length", [])
            if lengths and (len(lengths) != 1 or not lengths[0].isascii() or not lengths[0].isdigit()
                            or len(lengths[0]) > 10 or int(lengths[0]) > MAX_RESPONSE_BYTES):
                raise PhotoApiProxyError(502, "upstream_response_too_large", "사진 API 응답 크기를 확인할 수 없습니다.")
            data = bytearray()
            while response.length != 0 and not response.isclosed():
                remaining = deadline - time.monotonic()
                if remaining <= 0:
                    raise TimeoutError()
                upstream_socket.settimeout(remaining)
                chunk = response.read1(min(65536, MAX_RESPONSE_BYTES + 1 - len(data)))
                if not chunk:
                    break
                data.extend(chunk)
                if len(data) > MAX_RESPONSE_BYTES:
                    raise PhotoApiProxyError(502, "upstream_response_too_large", "사진 API 응답이 허용 크기를 넘었습니다.")
            if lengths and len(data) != int(lengths[0]):
                raise PhotoApiProxyError(502, "invalid_upstream_response", "사진 API 응답을 모두 읽지 못했습니다.")
            if content_type == "application/json":
                try:
                    json.loads(data)
                except (ValueError, UnicodeError, RecursionError):
                    raise PhotoApiProxyError(502, "invalid_upstream_response", "사진 API JSON 응답을 확인할 수 없습니다.") from None
            return response.status, content_type, bytes(data)
        except TimeoutError:
            raise PhotoApiProxyError(504, "upstream_timeout", "사진 API 응답 시간이 초과됐습니다.") from None
        except (OSError, http.client.HTTPException):
            raise PhotoApiProxyError(502, "upstream_unavailable", "로컬 사진 API에 연결하지 못했습니다.") from None
        finally:
            connection.close()
