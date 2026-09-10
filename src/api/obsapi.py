"""검증된 마스킹 프레임만 제공하는 조회 API.

`FIRE_LANE_S3_MASKED_BUCKET` 만 읽는다. RAW 버킷 이름이나 경로를 입력으로
받지 않으며, 개인정보 검증과 원본 파기가 끝난 `published/meta.json` 만
세션 READY 마커로 인정한다.

★ 키는 서버가 만든다. meta 가 들고 있는 값을 경로로 쓰지 않는다 —
  그러면 meta 를 쓸 수 있는 사람이 임의 객체를 읽게 된다. 정본은
  `api.obs.keys` 다.

★ **인증이 없다.** 합성·승인된 데모 데이터에서만 무인증으로 쓰고, 현장
  데이터나 운영 배포 전에는 JWT/IAM Authorizer 와 관측점별 권한 검사를
  붙인다(`README §7`).
"""

from __future__ import annotations

import functools
import json
import os
import time
from collections import OrderedDict
from datetime import datetime
from typing import Any

import boto3
from botocore.exceptions import ClientError
from fastapi import FastAPI, HTTPException, Query, Response
from fastapi.middleware.cors import CORSMiddleware
from fastapi.responses import RedirectResponse

from api.obs import log
from api.obs.keys import (
    STAMP_RE,
    masked_frame_key_for,
    obs_key,
    published_meta_key_for,
    sessions_prefix_for,
)

_log = log.get_logger("api")

app = FastAPI(title="fire-lane verified observation API")
_origins = [
    item.strip()
    for item in os.environ.get("FIRE_LANE_CORS_ORIGINS", "http://localhost:3000").split(",")
    if item.strip()
]
app.add_middleware(CORSMiddleware, allow_origins=_origins,
                   allow_methods=["GET"], allow_headers=["*"])

# ── 캐시 ───────────────────────────────────────────────────────
# ★ TTL 과 상한이 **둘 다** 필요하다.
#   TTL 이 없으면 게시를 취소(`published/meta.json` 삭제)해도 API 가 계속
#   VERIFIED 를 낸다 — 개인정보 항목을 내리라는 요청에 응할 수 없다.
#   상한이 없으면 인증 없는 지금 API 에서 임의 obs_id 요청으로 메모리가 는다.
_SESS_TTL = 30      # 초. 세션 목록
_META_TTL = 60      # 초. READY meta. 게시 취소가 이 시간 안에 반영된다
_CACHE_MAX = 512    # 항목. LRU 로 밀어낸다

_SESS_CACHE: OrderedDict[str, tuple[float, list[str]]] = OrderedDict()
_META_CACHE: OrderedDict[str, tuple[float, dict]] = OrderedDict()


def _cache_get(cache: OrderedDict[str, tuple[float, Any]], key: str) -> Any | None:
    hit = cache.get(key)
    if hit is None:
        return None
    if hit[0] <= time.monotonic():
        cache.pop(key, None)
        return None
    cache.move_to_end(key)
    return hit[1]


def _cache_put(cache: OrderedDict[str, tuple[float, Any]], key: str,
               value: Any, ttl: int) -> None:
    cache[key] = (time.monotonic() + ttl, value)
    cache.move_to_end(key)
    while len(cache) > _CACHE_MAX:
        cache.popitem(last=False)


def _bucket() -> str:
    name = os.environ.get("FIRE_LANE_S3_MASKED_BUCKET")
    if not name:
        raise HTTPException(500, "FIRE_LANE_S3_MASKED_BUCKET 환경변수가 비어 있다.")
    return name


@functools.lru_cache(maxsize=1)
def _s3():
    return boto3.client("s3")


def _key(obs_id: str) -> str:
    """'#'(%23) 표기도 '_' 표기도 같은 관측점이다."""
    try:
        return obs_key(obs_id)
    except ValueError as exc:
        raise HTTPException(400, "obs_id 형식이 올바르지 않다.") from exc


# ── READY 검증 ─────────────────────────────────────────────────
def _positive_int(meta: dict, name: str) -> int:
    """★ `isinstance(True, int)` 가 True 라서 불린이 정수 검증을 통과한다.
    `frame_count=True` 는 1로 읽혀 엉뚱한 프레임을 내보낸다.
    `privacy.require_zero_count()` 와 같은 이유로 여기서도 불린을 막는다.
    """
    value = meta.get(name)
    if isinstance(value, bool) or not isinstance(value, int) or value <= 0:
        raise ValueError(f"{name}가 유효하지 않다: {value!r}")
    return value


def _exactly_zero(meta: dict, name: str) -> None:
    """★ `False == 0` 이라 `raw_remaining_count=False` 가 통과하던 자리."""
    value = meta.get(name)
    if isinstance(value, bool) or not isinstance(value, int) or value != 0:
        raise ValueError(f"{name}가 0이 아니다: {value!r}")


def _validate_published_meta(meta: dict) -> None:
    if meta.get("schema_version") != "firelane.published-meta.v1":
        raise ValueError("지원하지 않는 published meta 스키마다.")
    if meta.get("privacy_status") != "VERIFIED" or meta.get("masked") is not True:
        raise ValueError("개인정보 검증이 완료되지 않았다.")
    if meta.get("raw_delete_status") != "DELETED":
        raise ValueError("미마스킹 RAW 삭제가 완료되지 않았다.")
    _exactly_zero(meta, "raw_remaining_count")
    if not meta.get("raw_deleted_at"):
        raise ValueError("RAW 삭제 확인 정보가 유효하지 않다.")
    _positive_int(meta, "frame_count")
    _positive_int(meta, "frame_pad")
    for name in ("raw_manifest_sha256", "masked_manifest_sha256", "privacy_report_sha256"):
        value = meta.get(name)
        if not isinstance(value, str) or len(value) != 64:
            raise ValueError(f"{name}이 유효하지 않다.")
    # ★ 공개 문. CV 가 이 값을 그대로 VisionResult.observed_at 으로 쓴다 —
    #   시간대가 없으면 관측 신선도가 9시간 어긋난다(MASTER §19 하드 강제).
    observed_at = meta.get("observed_at")
    try:
        parsed = datetime.fromisoformat(str(observed_at).replace("Z", "+00:00"))
    except ValueError as exc:
        raise ValueError(f"observed_at이 ISO 8601이 아니다: {observed_at!r}") from exc
    if parsed.tzinfo is None:
        raise ValueError(f"observed_at에 시간대가 없다: {observed_at!r}")


def _published_meta(k: str, stamp: str) -> dict:
    cache_key = f"{k}/{stamp}"
    cached = _cache_get(_META_CACHE, cache_key)
    if cached is not None:
        return cached
    try:
        body = _s3().get_object(Bucket=_bucket(),
                                Key=published_meta_key_for(k, stamp))["Body"].read()
    except ClientError as e:
        if e.response["Error"]["Code"] in ("NoSuchKey", "404", "NotFound"):
            raise HTTPException(404, f"세션 {stamp}은 아직 게시 준비가 끝나지 않았다.") from e
        raise
    try:
        meta = json.loads(body)
        _validate_published_meta(meta)
    except (json.JSONDecodeError, ValueError) as exc:
        _log.warning("게시 meta 거절 %s/%s: %s", k, stamp, exc)
        log.audit("obs.api.rejected", obs_key=k, session=stamp, reason=str(exc)[:80])
        raise HTTPException(404, f"세션 {stamp}의 게시 검증 정보가 유효하지 않다.") from exc
    _cache_put(_META_CACHE, cache_key, meta, _META_TTL)
    return meta


def _has_ready(k: str, stamp: str) -> bool:
    try:
        _published_meta(k, stamp)
        return True
    except HTTPException as exc:
        if exc.status_code == 404:
            return False
        raise


def _sessions(k: str) -> list[str]:
    cached = _cache_get(_SESS_CACHE, k)
    if cached is not None:
        return cached
    stamps = []
    paginator = _s3().get_paginator("list_objects_v2")
    for page in paginator.paginate(Bucket=_bucket(), Prefix=sessions_prefix_for(k),
                                   Delimiter="/"):
        for item in page.get("CommonPrefixes", []):
            stamp = item["Prefix"].rstrip("/").rsplit("/", 1)[-1]
            if STAMP_RE.fullmatch(stamp) and _has_ready(k, stamp):
                stamps.append(stamp)
    stamps.sort()
    _cache_put(_SESS_CACHE, k, stamps, _SESS_TTL)
    return stamps


def _resolve(obs_id: str, at: str | None) -> tuple[str, str]:
    k = _key(obs_id)
    if at:
        if not STAMP_RE.fullmatch(at) or not _has_ready(k, at):
            raise HTTPException(404, f"게시 완료된 세션이 아니다: {at}")
        return k, at
    stamps = _sessions(k)
    if not stamps:
        raise HTTPException(404, f"관측점 {obs_id} 의 세션이 S3 에 없다. "
                                 "fire-lane-obs-upload 로 먼저 올릴 것.")
    return k, stamps[-1]            # 최신 세션


def _no_store(response: Response) -> None:
    response.headers["Cache-Control"] = "no-store"
    response.headers["Referrer-Policy"] = "no-referrer"


@app.get("/health")
def health():
    return {"ok": True}


@app.get("/obs/{obs_id}")
def obs(response: Response, obs_id: str, at: str | None = Query(None)):
    k, stamp = _resolve(obs_id, at)
    _no_store(response)
    log.audit("obs.api.session_served", obs_key=k, session=stamp)
    return {"obs_id": obs_id, "obs_key": k, "sessions": _sessions(k),
            "session": stamp, "meta": _published_meta(k, stamp)}


@app.get("/obs/{obs_id}/frames/{n}")
def frame(obs_id: str, n: int, at: str | None = Query(None),
          json_out: bool = Query(False, alias="json")):
    k, stamp = _resolve(obs_id, at)
    meta = _published_meta(k, stamp)
    if not 0 <= n < meta["frame_count"]:
        raise HTTPException(404, f"프레임 번호는 0 ~ {meta['frame_count'] - 1} 이다.")
    ttl = min(600, max(30, int(os.environ.get("FIRE_LANE_PRESIGN_TTL", "300"))))
    # ★ presigned URL 은 로그에 남기지 않는다. 그 자체가 접근 자격이다.
    url = _s3().generate_presigned_url(
        "get_object",
        Params={"Bucket": _bucket(),
                "Key": masked_frame_key_for(k, stamp, n, meta.get("frame_pad", 4))},
        ExpiresIn=ttl)
    log.audit("obs.api.frame_served", obs_key=k, session=stamp, frame=n, ttl=ttl)
    headers = {"Cache-Control": "no-store", "Referrer-Policy": "no-referrer"}
    if json_out:
        return Response(
            content=json.dumps({"url": url, "expires_in": ttl, "session": stamp}),
            media_type="application/json", headers=headers)
    return RedirectResponse(url, status_code=307, headers=headers)


try:                                # Lambda 진입점. 로컬에선 mangum 없어도 된다
    from mangum import Mangum
    handler = Mangum(app)
except ImportError:                 # pragma: no cover
    handler = None
