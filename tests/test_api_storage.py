"""공통 저장 기반(#251)의 객체 키·업로드 검사·마스킹 확인 관문을 합성 자료로 검사한다.

이미지는 시험 안에서 Pillow로 만든 합성 바이트다. 실제 사진·마스킹 자료의 검증이 아니며
크기 상한은 시험 조건일 뿐 운영 업로드 정책이 아니다.
"""
from __future__ import annotations

import asyncio
import hashlib
import io
import json
import logging
from datetime import UTC, datetime, timedelta

import pytest
from fastapi.testclient import TestClient
from PIL import Image
from starlette.requests import ClientDisconnect, Request
from starlette.responses import StreamingResponse

from contracts.api_v1 import OPERATE, READ, STORAGE_STATUS_ERRORS, STORAGE_STATUSES
from firelane_api.app import create_app
from firelane_api.audit import AUDIT_LOGGER
from firelane_api.auth import Principal, RequestContext, TokenRegistry, WorkerPhotoGrant
from firelane_api.errors import ApiError
from firelane_api.routing import api_router
from firelane_api.storage import (
    OBJECT_KINDS,
    ObjectStorage,
    OpenedObject,
    StorageUnavailable,
    StoredObjectRef,
    confirm_privacy_review,
    inspect_upload,
    new_object_key,
    object_content_response,
    parse_object_key,
)
from firelane_api.testing import MemoryObjectStore

LIMIT = 64 * 1024  # 시험 조건. 운영 상한이 아니다


def context(role="operator", dataset="real", datasets=("real", "simulation")):
    return RequestContext(Principal(
        actor_id=f"actor-{role}", role=role, datasets=frozenset(datasets),
        expires_at=datetime.now(UTC) + timedelta(hours=1), token_id=f"test-{role}",
    ), dataset)


def image_bytes(fmt: str, size=(8, 6)) -> bytes:
    buffer = io.BytesIO()
    Image.new("RGB", size, (200, 30, 30)).save(buffer, format=fmt)
    return buffer.getvalue()


def api_error(call) -> ApiError:
    with pytest.raises(ApiError) as caught:
        call()
    return caught.value


# ── 객체 키 ────────────────────────────────────────────────────────────


@pytest.mark.parametrize("dataset", ["real", "simulation"])
@pytest.mark.parametrize("kind", OBJECT_KINDS)
def test_server_key_uses_fixed_dataset_and_kind(dataset, kind):
    key = new_object_key(context(dataset=dataset), kind)
    assert parse_object_key(key) == (dataset, kind)
    assert key.startswith(f"{dataset}/{kind}/") and len(key.rsplit("/", 1)[1]) == 32


def test_server_keys_are_not_reused():
    keys = {new_object_key(context(), "photo") for _ in range(200)}
    assert len(keys) == 200


def test_unknown_kind_is_a_programming_error():
    with pytest.raises(ValueError):
        new_object_key(context(), "../photo")


@pytest.mark.parametrize("key", [
    "real/photo/../../secret",
    "real/photo/IMG_4777.jpg",
    "/real/photo/" + "a" * 32,
    "real/photo/" + "A" * 32,
    "real/photo/" + "a" * 32 + "\n",
    "other/photo/" + "a" * 32,
    "real/thumbnail/" + "a" * 32,
    "s3://bucket/real/photo/" + "a" * 32,
    "https://example.invalid/real/photo/" + "a" * 32,
    None,
])
def test_user_supplied_names_paths_and_urls_are_not_object_keys(key):
    with pytest.raises(ValueError):
        parse_object_key(key)


# ── 업로드 검사 ────────────────────────────────────────────────────────


@pytest.mark.parametrize(("fmt", "media_type"), [
    ("JPEG", "image/jpeg"), ("PNG", "image/png"), ("WEBP", "image/webp"),
])
def test_photo_type_comes_from_content(fmt, media_type):
    content = image_bytes(fmt)
    prepared = inspect_upload("photo", content, max_bytes=LIMIT)
    assert prepared.media_type == media_type
    assert prepared.size_bytes == len(content)
    assert prepared.sha256 == hashlib.sha256(content).hexdigest()
    assert prepared.fingerprint() == {
        "kind": "photo", "media_type": media_type,
        "size_bytes": len(content), "sha256": prepared.sha256,
    }
    assert "content" not in repr(prepared)


@pytest.mark.parametrize("content", [
    b"hello, this is not an image",
    b"GIF89a" + b"\x00" * 40,
    b"\x89PNG\r\n\x1a\n" + b"broken png body",
    b"RIFF\x10\x00\x00\x00WEBPVP8 junk",
    b"\xff\xd8\xff" + b"not really a jpeg",
])
def test_disguised_or_broken_photo_is_unsupported(content):
    error = api_error(lambda: inspect_upload("photo", content, max_bytes=LIMIT))
    assert (error.code, error.status_code) == ("unsupported_media_type", 415)
    assert error.fields == {"file": "파일 내용이 허용 형식이 아닙니다."}


def test_size_limit_is_inclusive_and_rejects_one_more_byte():
    content = image_bytes("PNG")
    assert inspect_upload("photo", content, max_bytes=len(content)).size_bytes == len(content)
    error = api_error(lambda: inspect_upload("photo", content, max_bytes=len(content) - 1))
    assert (error.code, error.status_code) == ("payload_too_large", 413)


class CountingStream(io.BytesIO):
    def __init__(self, data):
        super().__init__(data)
        self.read_total = 0

    def read(self, size=-1):
        chunk = super().read(size)
        self.read_total += len(chunk)
        return chunk


def test_stream_reads_at_most_one_byte_past_the_limit():
    stream = CountingStream(b"x" * 10_000_000)
    error = api_error(lambda: inspect_upload("photo", stream, max_bytes=1000))
    assert error.code == "payload_too_large"
    assert stream.read_total == 1001


def test_stream_source_matches_bytes_source():
    content = image_bytes("JPEG")
    assert (inspect_upload("photo", io.BytesIO(content), max_bytes=LIMIT)
            == inspect_upload("photo", content, max_bytes=LIMIT))


def test_empty_file_is_invalid_input():
    error = api_error(lambda: inspect_upload("photo", b"", max_bytes=LIMIT, field_name="photo_file"))
    assert (error.code, error.fields) == ("invalid_input", {"photo_file": "내용이 없습니다."})


def test_manifest_requires_strict_json_object():
    manifest = json.dumps({"scene_version": "v1", "obstacles": []}).encode()
    prepared = inspect_upload("manifest", manifest, max_bytes=LIMIT, field_name="experiment_manifest")
    assert (prepared.kind, prepared.media_type) == ("manifest", "application/json")


@pytest.mark.parametrize("content", [
    b"[1, 2, 3]",
    b'{"a": 1, "a": 2}',
    b'{"a": NaN}',
    b'{"a": 1e999}',
    b"\xff\xfe{}",
    image_bytes("PNG"),
])
def test_manifest_rejects_non_object_or_ambiguous_json(content):
    error = api_error(lambda: inspect_upload("manifest", content, max_bytes=LIMIT,
                                             field_name="experiment_manifest"))
    assert (error.code, error.status_code) == ("invalid_input", 422)
    assert list(error.fields) == ["experiment_manifest"]


@pytest.mark.parametrize("kind", ["evidence", "../photo"])
def test_kinds_without_agreed_upload_format_are_not_accepted(kind):
    with pytest.raises(ValueError):
        inspect_upload(kind, b"{}", max_bytes=LIMIT)


@pytest.mark.parametrize("limit", [None, 0, -1, 1.5, True])
def test_upload_limit_must_be_configured(limit):
    with pytest.raises(ValueError):
        inspect_upload("photo", image_bytes("PNG"), max_bytes=limit)


# ── 마스킹·비식별 확인 관문 ─────────────────────────────────────────────


def confirm(verifier, *, role="operator", status="masked", ref="review-source-001"):
    return confirm_privacy_review(context(role), verifier,
                                  masking_status=status, privacy_review_ref=ref)


def test_verifier_receives_context_and_declared_values():
    calls = []

    def verifier(ctx, status, ref):
        calls.append((ctx.actor_id, ctx.dataset_id, status, ref))
        return True

    assert confirm(verifier, status="not_required") is None
    assert calls == [("actor-operator", "real", "not_required", "review-source-001")]


@pytest.mark.parametrize("role", ["viewer", "worker"])
def test_roles_without_operate_cannot_store(role):
    error = api_error(lambda: confirm(lambda *_: True, role=role))
    assert (error.code, error.status_code) == ("forbidden", 403)


def test_missing_verifier_blocks_storage_as_unresolved_policy():
    error = api_error(lambda: confirm(None))
    assert (error.code, error.status_code) == ("policy_unresolved", 409)


@pytest.mark.parametrize("result", [False, None, "yes", 1])
def test_only_explicit_confirmation_passes(result):
    error = api_error(lambda: confirm(lambda *_: result))
    assert (error.code, error.status_code) == ("masking_unverified", 422)


def test_unreachable_verifier_fails_closed_without_detail():
    def verifier(*_):
        raise RuntimeError("secret detail must not leak")

    error = api_error(lambda: confirm(verifier))
    assert (error.code, error.status_code) == ("dependency_unavailable", 503)
    assert "secret" not in error.message


@pytest.mark.parametrize(("status", "ref", "field"), [
    ("unknown", "review-source-001", "masking_status"),
    (None, "review-source-001", "masking_status"),
    ("masked", "", "privacy_review_ref"),
    ("masked", None, "privacy_review_ref"),
])
def test_malformed_declarations_do_not_reach_the_verifier(status, ref, field):
    error = api_error(lambda: confirm(lambda *_: pytest.fail("verifier must not run"),
                                      status=status, ref=ref))
    assert (error.code, list(error.fields)) == ("invalid_input", [field])


# ── 저장 서비스 설정 ───────────────────────────────────────────────────


def storage_service(**changes):
    settings = {"store": MemoryObjectStore(), "connection_factory": lambda: pytest.fail("no DB"),
                "max_bytes": {"photo": LIMIT, "manifest": LIMIT}, "privacy_verifier": None,
                **changes}
    return ObjectStorage(**settings)


@pytest.mark.parametrize("changes", [
    {"max_bytes": {"photo": LIMIT}},                                  # manifest 상한 누락
    {"max_bytes": {"photo": LIMIT, "manifest": LIMIT, "evidence": 1}},
    {"max_bytes": {"photo": 0, "manifest": LIMIT}},
    {"max_bytes": {"photo": 1.5, "manifest": LIMIT}},
    {"max_bytes": None},
    {"store": object()},
    {"connection_factory": None},
    {"privacy_verifier": "allow-all"},
])
def test_storage_service_requires_complete_operating_settings(changes):
    with pytest.raises(ValueError):
        storage_service(**changes)


def test_service_prepares_with_its_own_limits_and_gate():
    service = storage_service(max_bytes={"photo": 10, "manifest": 20})
    error = api_error(lambda: service.prepare_photo(context(), image_bytes("PNG"),
                                                    masking_status="masked", privacy_review_ref="r"))
    assert error.code == "policy_unresolved"  # 검증기가 없으면 크기 검사 전에 막는다
    assert api_error(lambda: service.prepare_manifest(context(), b"{}" * 11)).code == "payload_too_large"
    assert api_error(lambda: service.prepare_manifest(context("viewer"), b"{}")).code == "forbidden"
    assert service.prepare_manifest(context(), b"{}").kind == "manifest"


# ── 권한 있는 파일 전달 ────────────────────────────────────────────────
# 기능 표 대신 메모리의 합성 참조를 쓴다. 장부 DB와 실제 S3는 쓰지 않는다.

TOKENS = {role: f"synthetic-{role}" for role in ("viewer", "operator", "worker")}


def registry():
    return TokenRegistry.from_config({"tokens": [{
        "token_id": f"test-{role}", "actor_id": f"actor-{role}", "role": role,
        "datasets": ["real", "simulation"], "expires_at": "2099-01-01T00:00:00Z",
        "token_sha256": hashlib.sha256(token.encode()).hexdigest(),
    } for role, token in TOKENS.items()]})


def no_db():
    pytest.fail("파일 전달은 장부 DB를 쓰지 않습니다.")


class Library:
    """합성 기능 표. photo_id → StoredObjectRef와 가짜 저장소의 객체."""

    def __init__(self):
        self.store = MemoryObjectStore()
        self.refs: dict[str, StoredObjectRef] = {}

    def add(self, item_id, *, dataset="real", kind="photo", content=None, status="available"):
        content = content or image_bytes("PNG")
        media_type = "image/png" if kind == "photo" else "application/json"
        digest = hashlib.sha256(content).hexdigest()
        key = new_object_key(context(dataset=dataset), kind)
        self.store.put(key, content, media_type=media_type, sha256=digest)
        self.refs[item_id] = StoredObjectRef(key, None, media_type, len(content), digest, status)
        return key, content

    def opened(self):
        return [key for operation, key in self.store.calls if operation == "open"]


def content_app(library, *, with_storage=True, granted=("photo-1", "manifest-1")):
    router = api_router(permission=READ, worker_photo_param="photo_id")

    @router.get("/test-photos/{photo_id}/content")
    def content(photo_id: str, request: Request):
        ref = library.refs.get(photo_id)
        if ref is None:
            raise ApiError("not_found", "요청한 자원을 찾을 수 없습니다.")
        return object_content_response(request, ref)

    writes = api_router(permission=OPERATE)

    @writes.post("/test-photos")
    def create(request: Request):
        pytest.fail("viewer must be rejected before the handler")

    def authorizer(ctx, photo_id):
        # 실제 analysis_job 조회가 아닌 시험 어댑터. granted에 있는 사진만 현재 작업으로 본다.
        if photo_id not in granted:
            return None
        return WorkerPhotoGrant(ctx.actor_id, ctx.dataset_id, photo_id, "job-1", 1,
                                datetime.now(UTC) + timedelta(minutes=5), True)

    storage = ObjectStorage(store=library.store, connection_factory=no_db,
                            max_bytes={"photo": LIMIT, "manifest": LIMIT},
                            privacy_verifier=lambda *_: True) if with_storage else None
    return create_app(token_registry=registry(), feature_routers=[router, writes],
                      object_storage=storage, worker_photo_authorizer=authorizer)


def get(app, item_id="photo-1", role="viewer", dataset="real"):
    with TestClient(app) as client:
        return client.get(f"/api/v1/test-photos/{item_id}/content", headers={
            "Authorization": f"Bearer {TOKENS[role]}", "X-Dataset-Id": dataset,
        })


def error_code(response):
    return response.status_code, response.json()["error"]["code"]


def test_viewer_receives_private_uncached_bytes_without_storage_location():
    library = Library()
    key, content = library.add("photo-1")
    response = get(content_app(library))
    assert response.status_code == 200
    assert response.content == content
    assert response.headers["content-type"] == "image/png"
    assert response.headers["cache-control"] == "private, no-store"
    assert response.headers["content-length"] == str(len(content))
    assert response.headers["x-content-type-options"] == "nosniff"
    assert key not in str(response.headers) and "location" not in response.headers


def tracked_content_response(monkeypatch, *, read_error=None):
    """실제 응답 수명 동안 합성 저장소의 읽기·닫기 횟수를 관찰한다."""
    library = Library()
    _, content = library.add("photo-1")
    original_open = library.store.open
    observed = {"chunks": 0, "closed": 0}

    def tracked_open(*args, **kwargs):
        opened = original_open(*args, **kwargs)

        def chunks():
            for chunk in (content[:1], content[1:]):
                observed["chunks"] += 1
                yield chunk
                if read_error is not None:
                    raise read_error

        def close():
            observed["closed"] += 1
            opened.close()

        return OpenedObject(opened.stat, chunks(), close)

    monkeypatch.setattr(library.store, "open", tracked_open)
    app = content_app(library)
    request = Request({
        "type": "http", "method": "GET", "path": "/api/v1/test-photos/photo-1/content",
        "headers": [(b"authorization", b"Bearer synthetic-viewer"), (b"x-dataset-id", b"real")],
        "app": app,
    })
    response = app.state.object_storage.content_response(request, library.refs["photo-1"])
    return response, observed, content


@pytest.mark.parametrize("spec_version", ["2.3", "2.4"])
def test_content_stream_closes_once_after_complete_delivery(monkeypatch, spec_version):
    response, observed, content = tracked_content_response(monkeypatch)

    async def run():
        sent = []

        async def receive():
            await asyncio.Future()  # 정상 전달이 끝날 때까지 연결을 유지한다.

        async def send(message):
            sent.append(message)

        await response({"type": "http", "asgi": {"spec_version": spec_version}}, receive, send)
        assert b"".join(message.get("body", b"") for message in sent) == content
        assert observed == {"chunks": 2, "closed": 1}

    asyncio.run(run())


@pytest.mark.parametrize(("spec_version", "stage", "interruption"), [
    ("2.3", "start", "disconnect"),
    ("2.3", "body", "disconnect"),
    ("2.4", "start", "send_error"),
    ("2.4", "body", "send_error"),
    ("2.4", "start", "cancel"),
    ("2.4", "body", "cancel"),
])
def test_content_stream_closes_once_on_interruption(monkeypatch, spec_version, stage, interruption):
    response, observed, _ = tracked_content_response(monkeypatch)

    async def run():
        reached = asyncio.Event()

        async def receive():
            await reached.wait()
            return {"type": "http.disconnect"}

        async def send(message):
            if message["type"] == f"http.response.{stage}":
                reached.set()
                if interruption == "send_error":
                    raise OSError("synthetic client disconnect")
                await asyncio.Future()  # 다음 청크를 읽지 않고 연결 종료·취소를 기다린다.

        task = asyncio.create_task(response(
            {"type": "http", "asgi": {"spec_version": spec_version}}, receive, send,
        ))
        if interruption == "cancel":
            await asyncio.wait_for(reached.wait(), timeout=5)
            task.cancel()
            with pytest.raises(asyncio.CancelledError):
                await task
        elif interruption == "send_error":
            with pytest.raises(ClientDisconnect):
                await task
        else:
            await task
        # 응답·반복자를 보관한 채 확인한다. GC나 이벤트 루프 종료의 정리에 기대지 않는다.
        assert observed == {"chunks": int(stage == "body"), "closed": 1}

    asyncio.run(run())


def test_content_stream_closes_once_and_preserves_read_failure(monkeypatch, caplog):
    failure = StorageUnavailable("read_failed")
    response, observed, _ = tracked_content_response(monkeypatch, read_error=failure)

    async def run():
        async def receive():
            pytest.fail("ASGI 2.4 응답은 receive를 사용하지 않습니다.")

        async def send(message):
            pass

        with pytest.raises(StorageUnavailable) as caught:
            await response({"type": "http", "asgi": {"spec_version": "2.4"}}, receive, send)
        assert caught.value is failure
        assert observed == {"chunks": 1, "closed": 1}

    with caplog.at_level(logging.INFO, logger=AUDIT_LOGGER):
        asyncio.run(run())
    assert any("event=storage_object" in record.getMessage()
               and "reason=read_failed" in record.getMessage()
               for record in caplog.records if record.name == AUDIT_LOGGER)


def test_content_stream_closes_once_if_response_construction_fails(monkeypatch):
    library = Library()
    library.add("photo-1")
    app = content_app(library)
    original_open = library.store.open
    closed = []
    failure = ValueError("synthetic invalid response headers")

    def tracked_open(*args, **kwargs):
        opened = original_open(*args, **kwargs)

        def close():
            closed.append(True)
            opened.close()

        return OpenedObject(opened.stat, opened.chunks, close)

    def fail_headers(*args, **kwargs):
        raise failure

    monkeypatch.setattr(library.store, "open", tracked_open)
    monkeypatch.setattr(StreamingResponse, "init_headers", fail_headers)
    request = Request({
        "type": "http", "method": "GET", "path": "/api/v1/test-photos/photo-1/content",
        "headers": [(b"authorization", b"Bearer synthetic-viewer"), (b"x-dataset-id", b"real")],
        "app": app,
    })
    with pytest.raises(ValueError) as caught:
        app.state.object_storage.content_response(request, library.refs["photo-1"])
    assert caught.value is failure
    assert closed == [True]


def test_worker_reads_only_the_photo_of_its_current_job():
    library = Library()
    library.add("photo-1")
    library.add("photo-2")
    library.add("manifest-1", kind="manifest", content=b'{"answer_width_m": 3.1}')
    app = content_app(library)
    assert get(app, role="worker").status_code == 200
    assert error_code(get(app, "photo-2", role="worker")) == (404, "not_found")
    # 작업 소유권이 연결돼도 정답 manifest는 분석 입력이 아니다.
    assert error_code(get(app, "manifest-1", role="worker")) == (404, "not_found")
    assert get(app, "manifest-1", role="viewer").status_code == 200


def test_object_of_another_dataset_is_not_found_without_reading_storage():
    library = Library()
    library.add("photo-1", dataset="simulation")
    assert error_code(get(content_app(library), dataset="real")) == (404, "not_found")
    assert library.opened() == []
    assert get(content_app(library), dataset="simulation").status_code == 200


@pytest.mark.parametrize("status", sorted(set(STORAGE_STATUSES) - {"available"}))
def test_deletion_states_block_delivery_and_new_analysis(status):
    library = Library()
    library.add("photo-1", status=status)
    expected = STORAGE_STATUS_ERRORS[status]
    response = get(content_app(library))
    assert error_code(response) == ({"photo_deleted": 410, "storage_unavailable": 409}[expected], expected)
    assert error_code(get(content_app(library), role="worker"))[1] == expected
    assert library.opened() == []


def test_status_table_covers_every_storage_status():
    assert set(STORAGE_STATUS_ERRORS) | {"available"} == set(STORAGE_STATUSES)


def test_missing_or_changed_object_is_an_integrity_error_without_leaking_identifiers(caplog):
    library = Library()
    missing_key, _ = library.add("photo-1")
    changed_key, _ = library.add("photo-2")
    del library.store.objects[missing_key]
    library.store.replace_content(changed_key, b"tampered bytes")
    app = content_app(library)
    with caplog.at_level(logging.INFO, logger=AUDIT_LOGGER):
        missing = get(app)
        changed = get(app, "photo-2")
    assert error_code(missing) == error_code(changed) == (500, "internal_error")
    lines = [record.getMessage() for record in caplog.records if record.name == AUDIT_LOGGER]
    assert any("event=storage_object" in line and "reason=object_missing" in line for line in lines)
    assert any("reason=object_mismatch" in line for line in lines)
    secrets = [missing_key, changed_key, *(ref.sha256 for ref in library.refs.values())]
    assert not any(secret in line for secret in secrets for line in lines)
    assert not any(secret in missing.text + changed.text for secret in secrets)


def test_storage_outage_is_reported_as_unavailable_dependency():
    library = Library()
    library.add("photo-1")
    library.store.fail("open", "connection_failed")
    assert error_code(get(content_app(library))) == (503, "dependency_unavailable")


def test_viewer_cannot_reach_write_routes():
    library = Library()
    with TestClient(content_app(library)) as client:
        response = client.post("/api/v1/test-photos", content=image_bytes("PNG"), headers={
            "Authorization": f"Bearer {TOKENS['viewer']}", "X-Dataset-Id": "real",
            "Idempotency-Key": "viewer-write-1",
        })
    assert error_code(response) == (403, "forbidden")
    assert library.store.calls == []


def test_app_without_object_storage_fails_closed():
    library = Library()
    library.add("photo-1")
    assert error_code(get(content_app(library, with_storage=False))) == (503, "dependency_unavailable")


@pytest.mark.parametrize("change", [
    {"storage_status": "archived"},
    {"object_key": "real/photo/IMG_4777.jpg"},
])
def test_corrupt_feature_rows_are_server_errors(change):
    library = Library()
    library.add("photo-1")
    library.refs["photo-1"] = StoredObjectRef(**{**vars(library.refs["photo-1"]), **change})
    assert error_code(get(content_app(library))) == (500, "internal_error")
    assert library.opened() == []
