"""S3 키 배치의 정본. **여기 말고 어디에서도 키를 조립하지 않는다.**

── 왜 생겼나 ───────────────────────────────────────────────────
종전에는 같은 배치가 네 곳에 있었다.

    process.py      session_root · raw_root · raw_manifest_key · masked_root
                    verification_key · deletion_audit_key · published_meta_key
    raw_upload.py   raw_prefix · raw_manifest_key      ← 이름만 다른 같은 것
    lock_admin.py   session_lock_key
    obsapi.py       f"obs/{k}/{stamp}/published/meta.json" 를 손으로

`raw_manifest_key` 는 **글자 그대로 두 번 정의돼 있었고**, `raw_upload` 는
형제 키를 얻으려고 `prefix.removesuffix("/raw")` 로 문자열 수술을 했다.
배치를 한 번이라도 바꾸면 넷 중 하나는 반드시 빠진다 —
**정본이 둘이면 반드시 어긋난다**(MASTER §18-3).

── 배치 ────────────────────────────────────────────────────────
    s3://<raw>/obs/{obs_key}/{stamp}/raw/
      frames/0000.jpg …
      manifest.json          RAW 적재 완료 마커. 마지막에 쓴다

    s3://<masked>/obs/{obs_key}/{stamp}/
      masked/frames/0000.jpg …
      process/lock.json      실행 중에만 존재하는 조건부 세션 잠금
      process/verification.json
      process/raw-delete.json
      process/lock-cleanup/<시각>-<uuid>/{intent,completed}.json
      published/meta.json    ★ API 공개의 유일한 READY 마커

★ 버킷이 둘인 것이 설계의 전부다. 키가 같은 모양이라도 **RAW 는 raw 버킷,
  나머지는 masked 버킷**이다. 어느 버킷인지는 부르는 쪽이 정한다 —
  이 모듈은 키만 만든다(그것이 이 모듈의 단일 책임이다).

IN    obs_id · stamp
OUT   문자열 키
"""

from __future__ import annotations

import re

FRAME_PAD = 4
STAMP_RE = re.compile(r"^\d{8}T\d{4}$")
OBS_KEY_RE = re.compile(r"^[\w.-]+$", re.UNICODE)


def obs_key(obs_id: str) -> str:
    """관측점 ID를 경로에 안전한 키로 바꾼다.

    ★ `#` 을 `_` 로 바꾼다. 그 외의 정규화는 하지 않는다 — 키가 원본을
      되짚을 수 없게 되면 감사 기록이 끊긴다.
    """
    key = obs_id.replace("#", "_")
    if not key or key in {".", ".."} or ".." in key or not OBS_KEY_RE.fullmatch(key):
        raise ValueError(f"S3 키로 사용할 수 없는 obs_id다: {obs_id!r}")
    return key


def validate_stamp(value: str) -> str:
    if not STAMP_RE.fullmatch(value):
        raise ValueError(f"세션 stamp 형식이 잘못됐다: {value!r}")
    return value


# ── 세션 ───────────────────────────────────────────────────────
def session_root(obs_id: str, stamp: str) -> str:
    return f"obs/{obs_key(obs_id)}/{validate_stamp(stamp)}"


# ── RAW 버킷 ───────────────────────────────────────────────────
def raw_root(obs_id: str, stamp: str) -> str:
    return f"{session_root(obs_id, stamp)}/raw"


def raw_prefix(obs_id: str, stamp: str) -> str:
    """`list_objects_v2` · 삭제에 쓰는 접두. 끝에 `/` 가 붙는다."""
    return f"{raw_root(obs_id, stamp)}/"


def raw_manifest_key(obs_id: str, stamp: str) -> str:
    return f"{raw_root(obs_id, stamp)}/manifest.json"


def raw_frame_key(obs_id: str, stamp: str, index: int) -> str:
    return f"{raw_root(obs_id, stamp)}/frames/{index:0{FRAME_PAD}d}.jpg"


# ── masked 버킷 ────────────────────────────────────────────────
def masked_root(obs_id: str, stamp: str) -> str:
    return f"{session_root(obs_id, stamp)}/masked"


def masked_frame_key(obs_id: str, stamp: str, index: int, pad: int = FRAME_PAD) -> str:
    return f"{masked_root(obs_id, stamp)}/frames/{index:0{pad}d}.jpg"


def session_lock_key(obs_id: str, stamp: str) -> str:
    return f"{session_root(obs_id, stamp)}/process/lock.json"


def lock_cleanup_prefix(obs_id: str, stamp: str, suffix: str) -> str:
    return f"{session_root(obs_id, stamp)}/process/lock-cleanup/{suffix}"


def verification_key(obs_id: str, stamp: str) -> str:
    return f"{session_root(obs_id, stamp)}/process/verification.json"


def deletion_audit_key(obs_id: str, stamp: str) -> str:
    return f"{session_root(obs_id, stamp)}/process/raw-delete.json"


def published_meta_key(obs_id: str, stamp: str) -> str:
    """★ API 공개의 유일한 READY 마커. 이것이 있으면 공개, 없으면 비공개다."""
    return f"{session_root(obs_id, stamp)}/published/meta.json"


# ── 조회 API 용 (obs_id 가 아니라 이미 변환된 키를 받는다) ──────
def published_meta_key_for(key: str, stamp: str) -> str:
    return f"obs/{key}/{validate_stamp(stamp)}/published/meta.json"


def masked_frame_key_for(key: str, stamp: str, index: int, pad: int) -> str:
    # ★ meta 가 임의 S3 키를 주입하지 못하도록 서버가 경로를 고정한다.
    return f"obs/{key}/{validate_stamp(stamp)}/masked/frames/{index:0{pad}d}.jpg"


def sessions_prefix_for(key: str) -> str:
    return f"obs/{key}/"
