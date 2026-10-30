#!/usr/bin/env python3
"""공통 API 시험 토큰의 발급·목록·폐기(#243·#247, README 공통 API 로컬 실행과 확인).

    python tools/api_tokens.py issue  --token-file .secrets/api_tokens.json --token-id <ID> \
        --actor-id <사용자> --role viewer --dataset simulation \
        --expires-at 2026-10-22T09:00:00Z --secret-out .secrets/clients/<ID>.token
    python tools/api_tokens.py list   --token-file .secrets/api_tokens.json
    python tools/api_tokens.py revoke --token-file .secrets/api_tokens.json --token-id <ID> \
        [--secret-file .secrets/clients/<ID>.token]
    python tools/api_tokens.py set-login --token-file .secrets/api_tokens.json --token-id <ID> \
        --login-id <아이디> --secret-out .secrets/clients/<ID>.password

set-login(DECISIONS §390)은 기존 토큰 항목에 팀 화면 로그인 아이디와 새 비밀번호를 연결한다.
비밀번호는 도구가 만들어 --secret-out 새 파일에만 쓰고 설정에는 scrypt 지문만 둔다. 다시
실행하면 비밀번호가 바뀐다. 로그인 주체·역할·데이터셋·만료는 그 토큰과 같고, revoke하면
로그인도 막힌다. 이미 로그인한 세션은 다음 요청부터 거절되며 비밀번호만 바꾼 경우에는 API를
다시 시작해야 기존 세션이 끝난다.

토큰 파일 형식과 검증은 firelane_api.auth.TokenRegistry를 그대로 쓴다. 파일에는 원문 대신
SHA-256 지문만 저장하고, 원문은 화면에 출력하지 않고 --secret-out 새 파일에만 쓴다
(줄바꿈 없음, POSIX 0600). 저장소 안에 쓸 때는 Git에서 제외되는 .secrets/ 아래만 허용한다.

만료시각은 운영자가 --expires-at(UTC) 또는 --valid-minutes로 반드시 정한다. 발급 방식과
만료기간·보관 정책은 #243에서 정하므로 기본 기간·최대 기간·자동 삭제를 두지 않는다.
폐기는 항목을 지우지 않고 revoked=true로 남겨 같은 원문을 다시 쓰지 못하게 한다.
--secret-file을 주면 지문이 일치할 때만 그 원문 파일을 지운다.

토큰 파일은 임시 파일에 쓰고 검증한 뒤 교체한다(원래 권한·소유자 유지). 동시에 고치지
않도록 잠금 파일을 쓴다. PC에서 직접 실행한 API는 다음 요청부터 새 파일을 읽지만,
Docker의 Compose secret은 교체한 파일을 따라가지 않을 수 있어 API 재생성이 필요하다.

IN    토큰 설정 파일(.secrets/api_tokens.json)
OUT   갱신한 토큰 설정, 토큰 원문 파일(issue), key=value 사건(stdout)과 안내(stderr)
PARAM LOCK_WAIT_S(다른 변경을 기다리는 상한)
"""
from __future__ import annotations

import argparse
import hashlib
import json
import os
import re
import secrets
import stat
import sys
import time
from datetime import UTC, datetime, timedelta
from pathlib import Path

from console_output import safe_stdout

from contracts.api_v1 import DATASETS, ROLE_PERMISSIONS
from firelane_api.auth import LOGIN_ROLES, TokenRegistry, hash_password

ROOT = Path(__file__).resolve().parents[1]
SECRETS_DIR = ROOT / ".secrets"
LOCK_WAIT_S = 5
_IDENTIFIER = re.compile(r"[A-Za-z0-9][A-Za-z0-9._@:-]{0,127}\Z")
DOCKER_HINT = (
    "Docker로 API를 실행 중이면 실행할 때와 같은 -f 조합으로 "
    "`docker compose ... --profile api up -d --no-deps --force-recreate api`를 실행해 "
    "새 토큰 파일을 연결하세요. PC에서 직접 실행한 API는 다음 요청부터 반영됩니다."
)


class TokenToolError(Exception):
    def __init__(self, reason: str, hint: str) -> None:
        super().__init__(reason)
        self.reason = reason
        self.hint = hint


def emit(event: str, **fields: object) -> None:
    """기계가 읽는 사건 한 줄. 토큰 원문·지문은 넣지 않는다."""
    parts = [f"event={event}"]
    for key, value in fields.items():
        if value is None:
            continue
        text = str(value).lower() if isinstance(value, bool) else str(value)
        text = re.sub(r"[^A-Za-z0-9._:/@+-]", lambda m: "".join(
            f"%{byte:02X}" for byte in m.group(0).encode("utf-8")), text)
        parts.append(f"{key}={text or '-'}")
    try:
        print(" ".join(parts), flush=True)
    except (OSError, ValueError):
        pass


def say(message: str) -> None:
    try:
        print(message, file=sys.stderr, flush=True)
    except (OSError, ValueError):
        pass


def utc_text(value: datetime) -> str:
    return value.astimezone(UTC).isoformat(timespec="seconds").replace("+00:00", "Z")


def parse_expiry(expires_at: str | None, valid_minutes: int | None, now: datetime) -> datetime:
    """명시한 만료시각만 받는다. 과거·현재 시각과 UTC가 아닌 시각은 거절한다."""
    if (expires_at is None) == (valid_minutes is None):
        raise TokenToolError("expiry_required", "--expires-at 또는 --valid-minutes 중 하나를 지정하세요.")
    if valid_minutes is not None:
        if valid_minutes < 1:
            raise TokenToolError("expiry_invalid", "--valid-minutes는 1 이상이어야 합니다.")
        value = now + timedelta(minutes=valid_minutes)
    else:
        try:
            value = datetime.fromisoformat(expires_at.replace("Z", "+00:00"))
        except ValueError:
            raise TokenToolError("expiry_invalid", "만료시각은 2026-10-22T09:00:00Z 같은 UTC 형식입니다.") from None
        if "T" not in expires_at or value.utcoffset() != timedelta(0):
            raise TokenToolError("expiry_invalid", "만료시각에 Z 또는 +00:00(UTC)을 붙이세요.")
    value = value.astimezone(UTC).replace(microsecond=0)
    if value <= now:
        raise TokenToolError("expiry_past", "만료시각이 이미 지났습니다.")
    return value


def check_identifier(value: str, name: str) -> str:
    if _IDENTIFIER.fullmatch(value) is None:
        raise TokenToolError("identifier_invalid", f"{name}는 영문·숫자로 시작하는 128자 이하 ._@:- 문자여야 합니다.")
    return value


def check_secret_path(path: Path) -> Path:
    """원문 파일은 저장소 밖 또는 Git 제외 .secrets/ 아래에만 새로 만든다."""
    resolved = path.expanduser().resolve()
    if (resolved == ROOT or ROOT in resolved.parents) and SECRETS_DIR not in resolved.parents:
        raise TokenToolError("secret_path_tracked",
                             "저장소 안에서는 .secrets/ 아래에만 토큰 원문을 둘 수 있습니다.")
    if resolved.exists():
        raise TokenToolError("secret_path_exists", "같은 이름의 원문 파일이 있습니다. 새 파일 이름을 지정하세요.")
    if not resolved.parent.is_dir():
        raise TokenToolError("secret_dir_missing", "원문 파일을 둘 폴더를 먼저 만드세요.")
    return resolved


def load_config(path: Path, *, create: bool) -> dict:
    """기존 파일을 공통 검증기로 확인한다. 깨진 파일은 고치지 않고 멈춘다."""
    if not path.exists():
        if create:
            return {"tokens": []}
        raise TokenToolError("token_file_missing", "토큰 설정 파일이 없습니다. 경로를 확인하세요.")
    try:
        TokenRegistry.from_file(path)
        return json.loads(path.read_text(encoding="utf-8"))
    except (OSError, ValueError):
        raise TokenToolError("token_file_invalid",
                             "토큰 설정 파일을 읽거나 검증하지 못했습니다. 백업과 형식을 확인하세요.") from None


class FileLock:
    """같은 토큰 파일을 두 명령이 동시에 고치지 않게 한다."""

    def __init__(self, path: Path) -> None:
        self.path = path.with_name(f".{path.name}.lock")

    def __enter__(self) -> FileLock:
        deadline = time.monotonic() + LOCK_WAIT_S
        while True:
            try:
                os.close(os.open(str(self.path), os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600))
                return self
            except FileExistsError:
                if time.monotonic() >= deadline:
                    raise TokenToolError(
                        "token_file_locked",
                        f"다른 토큰 변경이 진행 중입니다. 진행 중인 명령이 없다면 {self.path.name}을 확인 후 지우세요.",
                    ) from None
                time.sleep(0.1)

    def __exit__(self, *exc: object) -> None:
        try:
            self.path.unlink()
        except OSError:
            pass


def write_config(path: Path, config: dict) -> None:
    """검증한 내용만 같은 폴더의 임시 파일에 쓰고 교체한다. 기존 권한·소유자를 유지한다."""
    TokenRegistry.from_config(config)
    data = (json.dumps(config, ensure_ascii=False, indent=2) + "\n").encode("utf-8")
    previous = path.stat() if path.exists() else None
    temporary = path.with_name(f".{path.name}.{secrets.token_hex(4)}.tmp")
    mode = stat.S_IMODE(previous.st_mode) if previous else 0o600
    fd = os.open(str(temporary), os.O_WRONLY | os.O_CREAT | os.O_EXCL | getattr(os, "O_BINARY", 0), mode)
    try:
        with os.fdopen(fd, "wb") as handle:
            handle.write(data)
            handle.flush()
            os.fsync(handle.fileno())
        if previous is not None:
            temporary.chmod(mode)
            if hasattr(os, "chown"):
                try:
                    os.chown(temporary, previous.st_uid, previous.st_gid)
                except PermissionError:
                    pass
        TokenRegistry.from_file(temporary)
        _replace(temporary, path)
    finally:
        if temporary.exists():
            temporary.unlink()


def _replace(source: Path, target: Path) -> None:
    """Windows에서 API가 같은 파일을 읽는 순간에는 교체가 거절될 수 있어 잠시 다시 시도한다."""
    for attempt in range(10):
        try:
            source.replace(target)
            return
        except PermissionError:
            if attempt == 9:
                raise TokenToolError("token_file_busy",
                                     "토큰 파일을 교체하지 못했습니다. 잠시 뒤 다시 실행하세요.") from None
            time.sleep(0.1)


def _private_write(path: Path, text: str) -> None:
    fd = os.open(str(path), os.O_WRONLY | os.O_CREAT | os.O_EXCL | getattr(os, "O_BINARY", 0), 0o600)
    with os.fdopen(fd, "wb") as handle:
        handle.write(text.encode("ascii"))


def token_state(entry: dict, now: datetime) -> str:
    if entry.get("revoked"):
        return "revoked"
    if entry.get("disabled"):
        return "disabled"
    expires = datetime.fromisoformat(entry["expires_at"].replace("Z", "+00:00"))
    return "expired" if expires <= now else "active"


def issue(args: argparse.Namespace, now: datetime) -> None:
    token_id = check_identifier(args.token_id, "--token-id")
    actor_id = check_identifier(args.actor_id, "--actor-id")
    if args.role not in ROLE_PERMISSIONS:
        raise TokenToolError("role_invalid", f"역할은 {', '.join(ROLE_PERMISSIONS)} 중 하나입니다.")
    datasets = list(dict.fromkeys(args.dataset))
    if not set(datasets) <= DATASETS.keys():
        raise TokenToolError("dataset_invalid", f"데이터셋은 {', '.join(DATASETS)} 중에서 고릅니다.")
    expires = parse_expiry(args.expires_at, args.valid_minutes, now)
    secret_path = check_secret_path(args.secret_out)
    with FileLock(args.token_file):
        config = load_config(args.token_file, create=args.create)
        if any(item.get("token_id") == token_id for item in config["tokens"]):
            raise TokenToolError("token_id_exists", "같은 token_id가 있습니다. 폐기한 ID도 다시 쓰지 않습니다.")
        token = secrets.token_urlsafe(32)
        config["tokens"].append({
            "token_id": token_id,
            "token_sha256": hashlib.sha256(token.encode("ascii")).hexdigest(),
            "actor_id": actor_id,
            "role": args.role,
            "datasets": datasets,
            "expires_at": utc_text(expires),
        })
        # 원문을 먼저 써 두고 설정 교체가 실패하면 지운다. 설정만 바뀌고 원문이 없는 상태를 피한다.
        _private_write(secret_path, token)
        try:
            write_config(args.token_file, config)
        except BaseException:
            secret_path.unlink()
            raise
        finally:
            token = ""
    emit("api_token", outcome="issued", token_id=token_id, actor_id=actor_id, role=args.role,
         datasets=",".join(datasets), expires_at=utc_text(expires))
    say(f"원문은 {secret_path}에만 저장했습니다. 공유·커밋하지 말고 사용 후 revoke로 폐기하세요.")
    say(DOCKER_HINT)


def revoke(args: argparse.Namespace, now: datetime) -> None:
    token_id = check_identifier(args.token_id, "--token-id")
    with FileLock(args.token_file):
        config = load_config(args.token_file, create=False)
        matches = [item for item in config["tokens"] if item.get("token_id") == token_id]
        if not matches:
            raise TokenToolError("token_id_unknown", "해당 token_id가 없습니다. list로 확인하세요.")
        entry = matches[0]
        already = bool(entry.get("revoked"))
        if not already:
            entry["revoked"] = True
            write_config(args.token_file, config)
    emit("api_token", outcome="already_revoked" if already else "revoked", token_id=token_id)
    if not already:
        say(DOCKER_HINT)
    if args.secret_file is not None:
        _remove_secret(args.secret_file, entry["token_sha256"], token_id)


def set_login(args: argparse.Namespace, now: datetime) -> None:
    """유효한 화면 사용자 토큰에 로그인 아이디와 새 비밀번호를 연결한다."""
    token_id = check_identifier(args.token_id, "--token-id")
    login_id = check_identifier(args.login_id, "--login-id")
    secret_path = check_secret_path(args.secret_out)
    with FileLock(args.token_file):
        config = load_config(args.token_file, create=False)
        matches = [item for item in config["tokens"] if item.get("token_id") == token_id]
        if not matches:
            raise TokenToolError("token_id_unknown", "해당 token_id가 없습니다. list로 확인하세요.")
        entry = matches[0]
        if token_state(entry, now) != "active":
            raise TokenToolError("token_inactive", "폐기·중지·만료된 토큰에는 로그인을 연결하지 않습니다.")
        if entry["role"] not in LOGIN_ROLES:
            raise TokenToolError("role_not_loginable",
                                 f"로그인은 {', '.join(sorted(LOGIN_ROLES))} 토큰에만 연결합니다.")
        for other in config["tokens"]:
            if other is entry or other.get("login_id") != login_id:
                continue
            # 같은 사람의 새 토큰으로 아이디를 옮기는 경우만 허용한다. 다른 사람의 아이디는 빼앗지 않는다.
            if other["actor_id"] != entry["actor_id"]:
                raise TokenToolError("login_id_exists", "다른 사용자가 이미 쓰는 아이디입니다.")
            del other["login_id"], other["password_scrypt"]
        password = secrets.token_urlsafe(12)
        entry["login_id"] = login_id
        entry["password_scrypt"] = hash_password(password)
        _private_write(secret_path, password)
        try:
            write_config(args.token_file, config)
        except BaseException:
            secret_path.unlink()
            raise
        finally:
            password = ""
    emit("api_login_account", outcome="set", token_id=token_id, login_id=login_id,
         actor_id=entry["actor_id"], role=entry["role"])
    say(f"비밀번호는 {secret_path}에만 저장했습니다. 본인에게만 전달하고 커밋하지 마세요.")
    say(DOCKER_HINT)


def _remove_secret(path: Path, digest: str, token_id: str) -> None:
    """지문이 일치하는 원문 파일만 지운다. 폐기는 이미 끝났으므로 결과를 따로 남긴다."""
    try:
        content = path.read_bytes().strip()
    except OSError:
        emit("api_token_secret", outcome="unreadable", token_id=token_id)
        raise TokenToolError("secret_file_unreadable",
                             "원문 파일을 읽지 못했습니다. 폐기는 완료됐으니 파일 위치만 확인하세요.") from None
    if hashlib.sha256(content).hexdigest() != digest:
        emit("api_token_secret", outcome="mismatch", token_id=token_id)
        raise TokenToolError("secret_file_mismatch",
                             "원문 파일이 이 토큰과 일치하지 않아 지우지 않았습니다(폐기는 완료).")
    path.unlink()
    emit("api_token_secret", outcome="removed" if not path.exists() else "remove_failed", token_id=token_id)


def list_tokens(args: argparse.Namespace, now: datetime) -> None:
    config = load_config(args.token_file, create=False)
    counts: dict[str, int] = {}
    for entry in config["tokens"]:
        state = token_state(entry, now)
        counts[state] = counts.get(state, 0) + 1
        emit("api_token_entry", token_id=entry["token_id"], actor_id=entry["actor_id"],
             role=entry["role"], datasets=",".join(entry["datasets"]), expires_at=entry["expires_at"],
             state=state, login_id=entry.get("login_id"))
    emit("api_token_summary", total=len(config["tokens"]), active=counts.get("active", 0),
         expired=counts.get("expired", 0), revoked=counts.get("revoked", 0),
         disabled=counts.get("disabled", 0))


def main(argv: list[str] | None = None, *, now: datetime | None = None) -> int:
    safe_stdout()
    parser = argparse.ArgumentParser(description="FireLane 공통 API 시험 토큰 관리")
    sub = parser.add_subparsers(dest="command", required=True)
    make = sub.add_parser("issue", help="새 토큰을 발급한다")
    make.add_argument("--token-file", required=True, type=Path)
    make.add_argument("--token-id", required=True)
    make.add_argument("--actor-id", required=True)
    make.add_argument("--role", required=True)
    make.add_argument("--dataset", required=True, action="append", help="real 또는 simulation. 여러 번 지정 가능")
    make.add_argument("--expires-at", help="UTC 만료시각. 예: 2026-10-22T09:00:00Z")
    make.add_argument("--valid-minutes", type=int, help="지금부터 유효한 분")
    make.add_argument("--secret-out", required=True, type=Path, help="원문을 쓸 새 파일")
    make.add_argument("--create", action="store_true", help="토큰 설정 파일이 없으면 새로 만든다")
    drop = sub.add_parser("revoke", help="토큰을 폐기한다(항목은 남김)")
    drop.add_argument("--token-file", required=True, type=Path)
    drop.add_argument("--token-id", required=True)
    drop.add_argument("--secret-file", type=Path, help="지문이 같을 때만 지울 원문 파일")
    show = sub.add_parser("list", help="토큰 목록과 상태(원문·지문 제외)")
    show.add_argument("--token-file", required=True, type=Path)
    login = sub.add_parser("set-login", help="토큰에 팀 화면 로그인 아이디·새 비밀번호를 연결한다")
    login.add_argument("--token-file", required=True, type=Path)
    login.add_argument("--token-id", required=True)
    login.add_argument("--login-id", required=True)
    login.add_argument("--secret-out", required=True, type=Path, help="새 비밀번호를 쓸 새 파일")
    args = parser.parse_args(argv)
    current = (now or datetime.now(UTC)).astimezone(UTC)
    try:
        {"issue": issue, "revoke": revoke, "list": list_tokens,
         "set-login": set_login}[args.command](args, current)
    except TokenToolError as exc:
        emit("api_token", outcome="failed", command=args.command, reason=exc.reason)
        say(f"실패({exc.reason}): {exc.hint}")
        return 1
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
