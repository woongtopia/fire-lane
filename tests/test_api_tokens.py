"""tools/api_tokens.py 검사. 합성 토큰 파일만 쓰고 실제 .secrets는 읽지 않는다."""
from __future__ import annotations

import json
from datetime import UTC, datetime
from pathlib import Path

import api_tokens
import pytest

from firelane_api.auth import TokenRegistry
from firelane_api.errors import ApiError

NOW = datetime(2026, 10, 21, 6, 0, tzinfo=UTC)


@pytest.fixture
def token_file(tmp_path):
    path = tmp_path / "api_tokens.json"
    path.write_text(json.dumps({"tokens": [{
        "token_id": "existing", "token_sha256": "0" * 64, "actor_id": "keep",
        "role": "viewer", "datasets": ["real"], "expires_at": "2099-01-01T00:00:00Z",
    }]}), encoding="utf-8")
    return path


def issue(token_file: Path, secret: Path, *extra: str, now: datetime = NOW) -> int:
    return api_tokens.main([
        "issue", "--token-file", str(token_file), "--token-id", "gis-viewer-1",
        "--actor-id", "jihye", "--role", "viewer", "--dataset", "simulation",
        "--secret-out", str(secret), *extra,
    ], now=now)


def authenticate(token_file: Path, secret: Path, now: datetime = NOW):
    token = secret.read_text(encoding="ascii")
    return TokenRegistry.from_file(token_file).authenticate(f"Bearer {token}", now=now)


def test_issue_keeps_existing_entries_and_token_authenticates(token_file, tmp_path, capsys):
    secret = tmp_path / "client.token"
    assert issue(token_file, secret, "--expires-at", "2026-10-22T09:00:00Z") == 0

    principal = authenticate(token_file, secret)
    assert (principal.actor_id, principal.role, principal.datasets) == ("jihye", "viewer", {"simulation"})
    assert principal.expires_at == datetime(2026, 10, 22, 9, 0, tzinfo=UTC)
    config = json.loads(token_file.read_text(encoding="utf-8"))
    assert [item["token_id"] for item in config["tokens"]] == ["existing", "gis-viewer-1"]
    token = secret.read_text(encoding="ascii")
    assert "\n" not in token and token not in token_file.read_text(encoding="utf-8")
    output = capsys.readouterr()
    assert token not in output.out + output.err
    assert config["tokens"][1]["token_sha256"] not in output.out + output.err
    assert "event=api_token outcome=issued token_id=gis-viewer-1" in output.out
    assert "force-recreate api" in output.err


def test_relative_expiry_is_explicit_minutes(token_file, tmp_path):
    secret = tmp_path / "client.token"
    assert issue(token_file, secret, "--valid-minutes", "30") == 0
    assert authenticate(token_file, secret).expires_at == datetime(2026, 10, 21, 6, 30, tzinfo=UTC)
    with pytest.raises(ApiError):
        authenticate(token_file, secret, now=datetime(2026, 10, 21, 6, 30, tzinfo=UTC))


@pytest.mark.parametrize(("extra", "reason"), [
    ([], "expiry_required"),
    (["--expires-at", "2026-10-22T09:00:00Z", "--valid-minutes", "5"], "expiry_required"),
    (["--expires-at", "2026-10-22T09:00:00+09:00"], "expiry_invalid"),
    (["--expires-at", "2026-10-22"], "expiry_invalid"),
    (["--expires-at", "2026-10-21T05:59:59Z"], "expiry_past"),
    (["--valid-minutes", "0"], "expiry_invalid"),
])
def test_expiry_must_be_explicit_future_utc(token_file, tmp_path, capsys, extra, reason):
    before = token_file.read_bytes()
    secret = tmp_path / "client.token"
    assert issue(token_file, secret, *extra) == 1
    assert f"reason={reason}" in capsys.readouterr().out
    assert token_file.read_bytes() == before and not secret.exists()


@pytest.mark.parametrize(("args", "reason"), [
    (["--role", "admin"], "role_invalid"),
    (["--dataset", "other"], "dataset_invalid"),
    (["--token-id", "existing"], "token_id_exists"),
    (["--token-id", " spaced"], "identifier_invalid"),
])
def test_invalid_issue_changes_nothing(token_file, tmp_path, capsys, args, reason):
    before = token_file.read_bytes()
    base = {"--token-id": "new-id", "--actor-id": "jihye", "--role": "viewer", "--dataset": "simulation"}
    base.update(dict(zip(args[::2], args[1::2], strict=True)))
    flat = [item for pair in base.items() for item in pair]
    code = api_tokens.main(["issue", "--token-file", str(token_file), *flat,
                            "--expires-at", "2026-10-22T09:00:00Z",
                            "--secret-out", str(tmp_path / "client.token")], now=NOW)
    assert code == 1
    assert f"reason={reason}" in capsys.readouterr().out
    assert token_file.read_bytes() == before
    assert not (tmp_path / "client.token").exists()


def test_secret_is_never_written_into_tracked_repository_paths(token_file, capsys):
    tracked = api_tokens.ROOT / "docs" / "leak.token"
    assert issue(token_file, tracked, "--valid-minutes", "5") == 1
    assert "reason=secret_path_tracked" in capsys.readouterr().out
    assert not tracked.exists()


def test_existing_secret_file_is_not_overwritten(token_file, tmp_path):
    secret = tmp_path / "client.token"
    secret.write_text("keep", encoding="ascii")
    assert issue(token_file, secret, "--valid-minutes", "5") == 1
    assert secret.read_text(encoding="ascii") == "keep"


def test_invalid_existing_file_is_left_untouched(tmp_path, capsys):
    broken = tmp_path / "api_tokens.json"
    broken.write_text('{"tokens": [{"token_id": "x"}]}', encoding="utf-8")
    assert issue(broken, tmp_path / "client.token", "--valid-minutes", "5") == 1
    assert "reason=token_file_invalid" in capsys.readouterr().out
    assert broken.read_text(encoding="utf-8") == '{"tokens": [{"token_id": "x"}]}'


def test_missing_file_needs_explicit_create(tmp_path):
    path = tmp_path / "new.json"
    assert issue(path, tmp_path / "a.token", "--valid-minutes", "5") == 1
    assert not path.exists()
    assert issue(path, tmp_path / "b.token", "--valid-minutes", "5", "--create") == 0
    assert authenticate(path, tmp_path / "b.token").actor_id == "jihye"


def test_revoke_blocks_token_and_removes_matching_secret_only(token_file, tmp_path, capsys):
    secret = tmp_path / "client.token"
    issue(token_file, secret, "--valid-minutes", "60")
    other = tmp_path / "other.token"
    other.write_text("not-this-token", encoding="ascii")
    capsys.readouterr()

    code = api_tokens.main(["revoke", "--token-file", str(token_file), "--token-id", "gis-viewer-1",
                            "--secret-file", str(other)], now=NOW)
    assert code == 1 and other.exists()
    output = capsys.readouterr().out
    assert "outcome=revoked" in output and "event=api_token_secret outcome=mismatch" in output
    with pytest.raises(ApiError) as caught:
        authenticate(token_file, secret)
    assert caught.value.code == "authentication_required"

    assert api_tokens.main(["revoke", "--token-file", str(token_file), "--token-id", "gis-viewer-1",
                            "--secret-file", str(secret)], now=NOW) == 0
    output = capsys.readouterr().out
    assert "outcome=already_revoked" in output and "outcome=removed" in output
    assert not secret.exists()
    entry = json.loads(token_file.read_text(encoding="utf-8"))["tokens"][1]
    assert entry["revoked"] is True  # 항목은 지우지 않아 같은 원문을 다시 쓰지 못한다


def test_list_shows_state_without_digests(token_file, tmp_path, capsys):
    issue(token_file, tmp_path / "a.token", "--valid-minutes", "1")
    capsys.readouterr()
    later = datetime(2026, 10, 21, 6, 2, tzinfo=UTC)
    assert api_tokens.main(["list", "--token-file", str(token_file)], now=later) == 0
    output = capsys.readouterr().out
    assert "token_id=gis-viewer-1" in output and "state=expired" in output
    assert "token_id=existing" in output and "state=active" in output
    assert "0" * 64 not in output
    assert "event=api_token_summary total=2 active=1 expired=1 revoked=0" in output


def test_concurrent_change_is_refused_while_locked(token_file, tmp_path, monkeypatch, capsys):
    monkeypatch.setattr(api_tokens, "LOCK_WAIT_S", 0)
    lock = token_file.with_name(f".{token_file.name}.lock")
    lock.write_text("", encoding="ascii")
    assert issue(token_file, tmp_path / "a.token", "--valid-minutes", "5") == 1
    assert "reason=token_file_locked" in capsys.readouterr().out
    assert lock.exists()


def set_login(token_file: Path, secret: Path, token_id: str = "gis-viewer-1", login_id: str = "jihye",
              now: datetime = NOW) -> int:
    return api_tokens.main([
        "set-login", "--token-file", str(token_file), "--token-id", token_id,
        "--login-id", login_id, "--secret-out", str(secret),
    ], now=now)


def test_set_login_links_a_generated_password_to_the_same_principal(token_file, tmp_path, capsys):
    """DECISIONS §389: 로그인은 기존 토큰의 사용자·역할·데이터셋·만료를 그대로 쓴다."""
    assert issue(token_file, tmp_path / "client.token", "--expires-at", "2026-10-22T09:00:00Z") == 0
    capsys.readouterr()
    password_file = tmp_path / "client.password"
    assert set_login(token_file, password_file) == 0
    password = password_file.read_text(encoding="ascii")
    assert len(password) >= 16 and "\n" not in password
    saved = token_file.read_text(encoding="utf-8")
    assert password not in saved and '"login_id": "jihye"' in saved
    registry = TokenRegistry.from_file(token_file)
    principal = registry.login("jihye", password, now=NOW)
    assert principal == authenticate(token_file, tmp_path / "client.token")
    with pytest.raises(ApiError):
        registry.login("jihye", password, now=datetime(2026, 10, 22, 9, 0, tzinfo=UTC))
    output = capsys.readouterr()
    assert password not in output.out + output.err
    assert "event=api_login_account outcome=set token_id=gis-viewer-1 login_id=jihye" in output.out

    # 다시 실행하면 새 비밀번호만 통한다. 목록에는 아이디만 보인다.
    second = tmp_path / "client-2.password"
    assert set_login(token_file, second) == 0
    with pytest.raises(ApiError):
        TokenRegistry.from_file(token_file).login("jihye", password, now=NOW)
    assert TokenRegistry.from_file(token_file).login("jihye", second.read_text(encoding="ascii"), now=NOW)
    assert api_tokens.main(["list", "--token-file", str(token_file)], now=NOW) == 0
    listed = capsys.readouterr().out
    assert "login_id=jihye" in listed and "scrypt" not in listed

    # 폐기하면 로그인도 막힌다.
    assert api_tokens.main(["revoke", "--token-file", str(token_file), "--token-id", "gis-viewer-1"], now=NOW) == 0
    with pytest.raises(ApiError):
        TokenRegistry.from_file(token_file).login("jihye", second.read_text(encoding="ascii"), now=NOW)


def test_set_login_refuses_unusable_tokens_and_other_peoples_ids(token_file, tmp_path, capsys):
    assert issue(token_file, tmp_path / "a.token", "--expires-at", "2026-10-22T09:00:00Z") == 0
    assert set_login(token_file, tmp_path / "a.password") == 0
    worker = api_tokens.main([
        "issue", "--token-file", str(token_file), "--token-id", "worker-1", "--actor-id", "worker",
        "--role", "worker", "--dataset", "simulation", "--valid-minutes", "30",
        "--secret-out", str(tmp_path / "w.token")], now=NOW)
    assert worker == 0
    before = token_file.read_bytes()
    cases = [("missing", "x", "token_id_unknown"), ("worker-1", "worker", "role_not_loginable"),
             ("existing", "jihye", "login_id_exists")]
    for token_id, login_id, reason in cases:
        secret = tmp_path / f"{token_id}.password"
        assert set_login(token_file, secret, token_id, login_id) == 1
        assert f"reason={reason}" in capsys.readouterr().out
        assert not secret.exists() and token_file.read_bytes() == before
    assert set_login(token_file, tmp_path / "late.password", now=datetime(2026, 10, 23, tzinfo=UTC)) == 1
    assert "reason=token_inactive" in capsys.readouterr().out
