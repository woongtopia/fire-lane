"""DB 도구에서 DB 없이 확인할 수 있는 부분.

실제 계정·권한 확인은 로컬 PostgreSQL이 필요해 db_check_privileges 도구를
사람이 실행한다(test_tools_are_wired.py EXEMPT). 여기의 비밀번호는 모두 시험용
합성 값이다.
"""
from __future__ import annotations

import pytest
from db_bootstrap import LOGIN_ROLES, read_account_passwords  # tools/ — pytest pythonpath

from firelane.db_config import (
    ADMIN_ROLE,
    API_ROLE,
    MIGRATOR_ROLE,
    PASSWORD_FILE_NAMES,
    READONLY_ROLE,
    password_file,
)


def _write_passwords(root, values: dict[str, str]) -> None:
    (root / ".secrets").mkdir()
    for role_name, value in values.items():
        password_file(root, role_name).write_bytes(value.encode("ascii") + b"\n")


def test_each_account_has_its_own_password_file():
    """계정마다 비밀번호 파일이 하나씩, 서로 다른 이름으로 있다."""
    assert set(PASSWORD_FILE_NAMES) == {ADMIN_ROLE, MIGRATOR_ROLE, API_ROLE, READONLY_ROLE}
    assert len(set(PASSWORD_FILE_NAMES.values())) == len(PASSWORD_FILE_NAMES)


def test_bootstrap_reads_login_role_passwords_in_order(tmp_path):
    values = {
        ADMIN_ROLE: "a" * 32,
        MIGRATOR_ROLE: "b" * 32,
        API_ROLE: "c" * 32,
        READONLY_ROLE: "d" * 32,
    }
    _write_passwords(tmp_path, values)

    admin_password, role_passwords = read_account_passwords(tmp_path)

    assert admin_password == values[ADMIN_ROLE]
    assert tuple(role_passwords) == LOGIN_ROLES == (MIGRATOR_ROLE, API_ROLE, READONLY_ROLE)
    assert all(role_passwords[name] == values[name] for name in LOGIN_ROLES)


@pytest.mark.parametrize("shared_with", [ADMIN_ROLE, MIGRATOR_ROLE, API_ROLE])
def test_bootstrap_rejects_shared_password(tmp_path, shared_with):
    """어느 두 계정이든 비밀번호가 같으면 DB에 접속하기 전에 멈춘다."""
    values = {
        ADMIN_ROLE: "a" * 32,
        MIGRATOR_ROLE: "b" * 32,
        API_ROLE: "c" * 32,
        READONLY_ROLE: "d" * 32,
    }
    values[READONLY_ROLE] = values[shared_with]
    _write_passwords(tmp_path, values)

    with pytest.raises(ValueError, match="different password"):
        read_account_passwords(tmp_path)
