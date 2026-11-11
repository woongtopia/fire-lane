"""로컬 PostgreSQL 실행 계정의 허용·거부 권한을 실제 접속으로 확인한다.

Windows에서 127.0.0.1:15432로 각 계정의 비밀번호(SCRAM)를 써서 접속한다.
계정마다 트랜잭션 하나 안에서 시험하고 마지막에 모두 취소한다. 각 검사는 그 안의
savepoint에서 실행하고 바로 되돌리므로 검사끼리 영향을 주지 않는다. 임시 행 추가만
남겨 두었다가 끝에 함께 취소한다. 수정·삭제 시험은 그 임시 행에만 하며, 보존 중인
자료는 개수만 조회한다. real·simulation 두 스키마를 같은 기준으로 확인한다.
대상 표는 api_request와 파일 저장 장부 storage_object(#251), 도로 상태 기준 표 4개
(road_node·road_segment·vehicle_profile·road_status, #250), 경로 표 4개(control_session·
route_query·route_candidate·route_segment, DECISIONS §336)다. 기준 표는 두 계정 모두 조회만
허용하고 추가·수정·삭제는 거부해야 한다. 자료는 표 소유 계정으로 tools/db_load_roads.py가 넣는다.
경로 표는 실행 계정만 추가할 수 있고 수정은 route_query의 계산 결과 열만, 삭제는 누구도 못 한다.
경로 표의 추가 시험은 넣어 둔 도로·차량 행을 가리키므로 도로 넣기 뒤에 실행한다.

수정 권한은 열마다 따로 확인한다. 여러 열을 한 문장에서 수정하면 한 열의 권한이
잘못 들어가도 다른 열의 권한 부족으로 거절되어 놓치기 때문이다.

결과는 한 줄에 한 사건(key=value)으로 출력한다. 비밀번호·SQL 원문·DB 오류 상세는
출력하지 않는다. 마이그레이션을 적용한 뒤 사람이 실행한다.

    uv run --no-sync python tools/db_check_privileges.py
"""

from pathlib import Path

import psycopg
from console_output import safe_stdout

from firelane.db_config import (
    API_ROLE,
    DATA_SCHEMAS,
    MIGRATION_SCHEMA,
    READONLY_ROLE,
    local_db_connect_args,
    password_file,
    read_password_file,
)

# PostgreSQL 권한 부족 오류(insufficient_privilege)
DENIED = "42501"
# 시나리오 전체 삭제용 DELETE를 받는 유일한 스키마(마이그레이션 d2e3f4a5b6c7, DECISIONS §412).
SCENARIO_DELETE_SCHEMA = "simulation"

# 시험 트랜잭션 안에서만 존재하는 임시 행의 기본 키
PROBE_KEY = ("privilege-check", "POST /privilege-check", "privilege-check-001")
PROBE_WHERE = " WHERE actor_id = %s AND operation = %s AND request_key = %s"

# api_request의 열과 수정 시험에 넣을 값(고정 SQL 표현)
COLUMN_VALUES = {
    "actor_id": "'changed'",
    "operation": "'changed'",
    "request_key": "'changed'",
    "request_fingerprint": "'changed'",
    "resource_id": "'privilege-check-resource'",
    "response_status": "201",
    "response_body": "'{}'::jsonb",
    "state": "'completed'",
    "created_at": "now()",
}

# DECISIONS §272의 기대 정책. 마이그레이션에서 가져오지 않고 따로 적어 대조한다.
API_UPDATABLE_COLUMNS = ("state", "response_status", "response_body", "resource_id")

# storage_object(#251) 임시 행의 객체 키 끝부분과 수정 시험 값. 제약을 지키는 값만 쓴다.
STORAGE_PROBE_SUFFIX = "photo/" + "0" * 32
STORAGE_COLUMN_VALUES = {
    "object_key": "object_key",
    "object_kind": "object_kind",
    "media_type": "'image/png'",
    "size_bytes": "1",
    "sha256": "sha256",
    "object_version_id": "'privilege-check'",
    "state": "'linked'",
    "reason_code": "'privilege-check'",
    "cleanup_attempts": "1",
    "created_by": "'changed'",
    "request_id": "'changed'",
    "created_at": "now()",
    "updated_at": "now()",
}

# DECISIONS §287의 기대 정책. 키·종류·크기·해시·생성 주체·요청 번호·생성 시각은 고정이다.
STORAGE_UPDATABLE_COLUMNS = (
    "state", "object_version_id", "reason_code", "cleanup_attempts", "updated_at",
)


def table_checks(role_name: str, schema: str) -> list[tuple]:
    """한 스키마의 api_request 검사 목록. (이름, 기대, SQL, 매개변수, 남길지)."""
    table = f"{schema}.api_request"
    is_api = role_name == API_ROLE

    checks: list[tuple] = [
        (f"{schema}.select", "allow", f"SELECT count(*) FROM {table}", None, False),
        (
            f"{schema}.insert_probe",
            "allow" if is_api else "deny",
            f"INSERT INTO {table} "
            "(actor_id, operation, request_key, request_fingerprint, state, created_at) "
            "VALUES (%s, %s, %s, 'privilege-check', 'processing', now())",
            PROBE_KEY,
            is_api,
        ),
    ]

    for column, value in COLUMN_VALUES.items():
        allowed = is_api and column in API_UPDATABLE_COLUMNS
        checks.append((
            f"{schema}.update_{column}",
            "allow" if allowed else "deny",
            f"UPDATE {table} SET {column} = {value}" + PROBE_WHERE,
            PROBE_KEY,
            False,
        ))

    checks += [
        (f"{schema}.delete_probe", "deny", f"DELETE FROM {table}" + PROBE_WHERE, PROBE_KEY, False),
        (
            f"{schema}.create_table",
            "deny",
            f"CREATE TABLE {schema}.privilege_check_probe (id integer)",
            None,
            False,
        ),
    ]
    return checks


def storage_table_checks(role_name: str, schema: str) -> list[tuple]:
    """한 스키마의 storage_object 검사 목록. 삭제는 누구에게도 허용하지 않는다."""
    table = f"{schema}.storage_object"
    is_api = role_name == API_ROLE
    probe = (f"{schema}/{STORAGE_PROBE_SUFFIX}",)
    where = " WHERE object_key = %s"

    checks: list[tuple] = [
        (f"{schema}.storage_select", "allow", f"SELECT count(*) FROM {table}", None, False),
        (
            f"{schema}.storage_insert_probe",
            "allow" if is_api else "deny",
            f"INSERT INTO {table} (object_key, object_kind, media_type, size_bytes, sha256, "
            "state, created_by, request_id, created_at, updated_at) "
            "VALUES (%s, 'photo', 'image/png', 1, repeat('0', 64), 'pending', "
            "'privilege-check', 'privilege-check', now(), now())",
            probe,
            is_api,
        ),
    ]
    for column, value in STORAGE_COLUMN_VALUES.items():
        allowed = is_api and column in STORAGE_UPDATABLE_COLUMNS
        checks.append((
            f"{schema}.storage_update_{column}",
            "allow" if allowed else "deny",
            f"UPDATE {table} SET {column} = {value}" + where,
            probe,
            False,
        ))
    checks.append(
        (f"{schema}.storage_delete_probe", "deny", f"DELETE FROM {table}" + where, probe, False)
    )
    return checks


# 도로 상태 기준 표(#250)와 거부 시험 문장. 권한 검사가 제약 검사보다 먼저라 값은 형식만 맞춘다.
ROAD_TABLE_PROBES = {
    "road_node": ("INSERT INTO {t} (id) VALUES ('privilege-check')", "label = label"),
    "road_segment": (
        "INSERT INTO {t} (id, from_node_id, to_node_id, length_m, direction) "
        "VALUES ('privilege-check', 'a', 'b', 1, 'both')",
        "name = name",
    ),
    "vehicle_profile": (
        "INSERT INTO {t} (id, name, width_basis) VALUES ('privilege-check', 'p', 'unknown')",
        "name = name",
    ),
    "road_status": (
        "INSERT INTO {t} (road_segment_id, vehicle_profile_id, observation_state) "
        "VALUES ('privilege-check', 'privilege-check', 'missing')",
        "version = version",
    ),
}


def road_table_checks(role_name: str, schema: str) -> list[tuple]:
    """도로 기준 표는 조회 전용, road_status는 API의 결과 열만 수정 가능(#328)."""
    checks: list[tuple] = []
    for name, (insert, assignment) in ROAD_TABLE_PROBES.items():
        table = f"{schema}.{name}"
        checks += [
            (f"{schema}.{name}_select", "allow", f"SELECT count(*) FROM {table}", None, False),
            (f"{schema}.{name}_insert", "deny", insert.format(t=table), None, False),
            (f"{schema}.{name}_delete", "deny", f"DELETE FROM {table}", None, False),
        ]
        if name != "road_status":
            checks.append((f"{schema}.{name}_update", "deny",
                           f"UPDATE {table} SET {assignment}", None, False))
    for column in ROAD_STATUS_COLUMNS:
        allowed = role_name == API_ROLE and column in ROAD_STATUS_UPDATABLE_COLUMNS
        checks.append((
            f"{schema}.road_status_update_{column}",
            "allow_empty" if allowed else "deny",
            f"UPDATE {schema}.road_status SET {column} = {column} WHERE false",
            None, False,
        ))
    return checks


def analysis_table_checks(role_name: str, schema: str) -> list[tuple]:
    """분석 설정·작업·결과·함께 판정 차량 표(#328·§373)의 INSERT와 열 단위 UPDATE를 빈 결과 집합으로 검증한다."""
    checks: list[tuple] = []
    is_api = role_name == API_ROLE
    for name in ANALYSIS_TABLES:
        table = f"{schema}.{name}"
        key = ANALYSIS_PROBE_COLUMNS.get(name, "id")
        checks.append((f"{schema}.{name}_select", "allow",
                       f"SELECT count(*) FROM {table}", None, False))
        if name == "analysis_config":
            checks.append((f"{schema}.analysis_config_seed", "allow",
                           f"SELECT 1 FROM {table} WHERE id = 'cfg-segformer-b0-corridor-v1'",
                           None, False))
        checks.append((
            f"{schema}.{name}_insert",
            "allow_empty" if is_api and name in ANALYSIS_INSERTABLE_TABLES else "deny",
            f"INSERT INTO {table} ({key}) SELECT 'privilege-check' WHERE false",
            None, False,
        ))
        if name == "analysis_job":
            for column in ANALYSIS_JOB_COLUMNS:
                allowed = is_api and column in ANALYSIS_JOB_UPDATABLE_COLUMNS
                checks.append((
                    f"{schema}.analysis_job_update_{column}",
                    "allow_empty" if allowed else "deny",
                    f"UPDATE {table} SET {column} = {column} WHERE false",
                    None, False,
                ))
        else:
            checks.append((f"{schema}.{name}_update", "deny",
                           f"UPDATE {table} SET {key} = {key} WHERE false", None, False))
        # 시나리오 전체 삭제(DECISIONS §411)가 simulation의 작업·결과·작업 차량 행을 지운다.
        # 설정과 real 표는 지우지 않는다(§412).
        deletable = is_api and schema == SCENARIO_DELETE_SCHEMA and name in ANALYSIS_INSERTABLE_TABLES
        checks.append((f"{schema}.{name}_delete", "allow_empty" if deletable else "deny",
                       f"DELETE FROM {table} WHERE false", None, False))
    return checks


# 경로 표(DECISIONS §336)의 임시 행. 외래키를 지키려고 이미 넣은 도로·차량 행 하나를 쓴다.
ROUTE_PROBE_ID = "privilege-check"
ROUTE_TABLE_PROBES = {
    "control_session": (
        "INSERT INTO {t} (id, created_by, created_at) VALUES (%s, 'privilege-check', now())",
        ("id", "created_by", "selection_version", "selection_status", "created_at"),
    ),
    "route_query": (
        "INSERT INTO {t} (id, control_session_id, request_key, request_fingerprint,"
        " road_graph_version, origin_node_id, destination_node_id, vehicle_profile_id, job_status,"
        " requested_by, requested_at) SELECT %s, %s, 'privilege-check', 'privilege-check',"
        " 'privilege-check', n.id, n.id, v.id, 'queued', 'privilege-check', now()"
        " FROM (SELECT id FROM {s}.road_node ORDER BY id LIMIT 1) n,"
        " (SELECT id FROM {s}.vehicle_profile ORDER BY id LIMIT 1) v",
        ("id", "control_session_id", "request_key", "request_fingerprint", "state_snapshot_key",
         "road_graph_version", "route_status", "origin_node_id", "destination_node_id",
         "vehicle_profile_id", "job_status", "requested_by", "requested_at", "gis_displayed_at",
         "retry_count", "elapsed_ms", "reason_code", "claim_token", "claimed_at"),
    ),
    "route_candidate": (
        "INSERT INTO {t} (id, query_id, route_type, status, guidance_end_node_id, distance_m,"
        " created_at) SELECT %s, %s, 'fast', 'ready', n.id, 1, now()"
        " FROM (SELECT id FROM {s}.road_node ORDER BY id LIMIT 1) n",
        ("id", "query_id", "route_type", "status", "guidance_end_node_id", "distance_m",
         "duration_s", "time_basis", "policy_version", "created_at"),
    ),
    "route_segment": (
        "INSERT INTO {t} (route_candidate_id, sequence_no, road_segment_id, direction, has_cctv,"
        " road_status_version, effective_passability, analysis_state)"
        " SELECT %s, 1, r.id, 'forward', false, 0, 'review_required', 'no_observation'"
        " FROM (SELECT id FROM {s}.road_segment ORDER BY id LIMIT 1) r",
        ("route_candidate_id", "sequence_no", "road_segment_id", "direction", "snapshot_color",
         "has_cctv", "road_status_version", "effective_passability", "analysis_state",
         "analysis_result_id"),
    ),
}
# 실행 계정이 수정할 수 있는 열(계산 결과 확정·멈춘 계산 재시도, §336·§337). 나머지 열과 삭제는 거부한다.
ROUTE_UPDATABLE_COLUMNS = {
    "route_query": ("job_status", "route_status", "reason_code", "claim_token", "claimed_at",
                    "retry_count"),
}


def route_table_checks(role_name: str, schema: str) -> list[tuple]:
    """한 스키마의 경로 표 검사 목록. 실행 계정은 추가·조회와 정해진 열 수정만 한다.

    임시 행은 표 순서대로 남겨(keep) 다음 표의 외래키가 가리킨다. 도로·차량 행이 없으면
    추가 검사가 rows=0으로 실패하므로 도로 넣기 뒤에 실행한다.
    """
    is_api = role_name == API_ROLE
    checks: list[tuple] = []
    probe_params = {
        "control_session": (ROUTE_PROBE_ID,),
        "route_query": (ROUTE_PROBE_ID, ROUTE_PROBE_ID),
        "route_candidate": (ROUTE_PROBE_ID, ROUTE_PROBE_ID),
        "route_segment": (ROUTE_PROBE_ID,),
    }
    for name, (insert, columns) in ROUTE_TABLE_PROBES.items():
        table = f"{schema}.{name}"
        key_column = "route_candidate_id" if name == "route_segment" else "id"
        where = f" WHERE {key_column} = %s"
        checks += [
            (f"{schema}.{name}_select", "allow", f"SELECT count(*) FROM {table}", None, False),
            (f"{schema}.{name}_insert", "allow" if is_api else "deny",
             insert.format(t=table, s=schema), probe_params[name], is_api),
        ]
        for column in columns:
            allowed = is_api and column in ROUTE_UPDATABLE_COLUMNS.get(name, ())
            checks.append((
                f"{schema}.{name}_update_{column}", "allow" if allowed else "deny",
                f"UPDATE {table} SET {column} = {column}" + where, (ROUTE_PROBE_ID,), False,
            ))
        checks.append((f"{schema}.{name}_delete", "deny", f"DELETE FROM {table}" + where,
                       (ROUTE_PROBE_ID,), False))
    return checks


# 사진 등록·버전 이력·자동 추정 초안의 권한. migration과 독립적으로 기대치를 적는다.
PHOTO_COLUMNS = (
    "version", "road_segment_id", "camera_id", "source_kind", "label", "captured_at",
    "captured_date", "received_at", "updated_at", "created_by", "updated_by", "object_key",
    "object_version_id", "media_type", "size_bytes", "sha256", "image_width", "image_height",
    "image_orientation", "reference_width_m", "masking_status", "privacy_review_ref",
    "storage_status", "retention_until", "source_photo_ref",
    "scenario_id", "scene_version", "experiment_manifest_key",
)
PHOTO_UPDATABLE_COLUMNS = {
    "photo": set(PHOTO_COLUMNS) - {"received_at", "created_by", "source_photo_ref"},
    "photo_revision": set(),
}
# 분석 접수와 성공 게시에 필요한 열만 API가 고칠 수 있다(#328).
ROAD_STATUS_COLUMNS = (
    "road_segment_id", "vehicle_profile_id", "version", "latest_input_sequence",
    "observation_state", "updated_at", "analysis_result_id", "active_manual_judgment_id",
)
ROAD_STATUS_UPDATABLE_COLUMNS = (
    "version", "latest_input_sequence", "observation_state", "updated_at",
    "analysis_result_id", "active_manual_judgment_id",
)
# analysis_job_vehicle은 한 작업이 함께 판정하는 차량(DECISIONS §373). 추가·조회만 한다.
ANALYSIS_TABLES = ("analysis_config", "analysis_job", "analysis_result", "analysis_job_vehicle")
ANALYSIS_INSERTABLE_TABLES = ("analysis_job", "analysis_result", "analysis_job_vehicle")
# 표마다 INSERT·UPDATE 검사에 쓰는 열. 기본은 id다.
ANALYSIS_PROBE_COLUMNS = {"analysis_job_vehicle": "analysis_job_id"}
ANALYSIS_JOB_COLUMNS = (
    "id", "client_run_id", "requested_by", "photo_id", "road_segment_id", "config_id",
    "vehicle_profile_id", "input_sequence", "publish_base_version", "status",
    "requested_at", "started_at", "finished_at", "reason_code", "attempt_no",
    "worker_id", "lease_until", "claim_token_hash", "incident_id", "direction_id",
)
ANALYSIS_JOB_UPDATABLE_COLUMNS = (
    "status", "started_at", "finished_at", "reason_code", "attempt_no",
    "worker_id", "lease_until", "claim_token_hash",
)


# 도착지 촬영 요청 회차(09 §2.2, DECISIONS §382). 추가·조회와 진행 열 수정만 허용한다.
CAPTURE_REQUEST_COLUMNS = (
    "id", "incident_id", "context_id", "executor_tab_id", "scenario_id", "destination_lon", "destination_lat",
    "radius_m", "camera_ids", "vehicle_profile_id", "config_id", "requested_by", "status",
    "version", "items", "claimed_by", "claimed_at", "created_at", "updated_at", "expires_at",
    "road_segment_ids",  # DECISIONS §418. 회차를 만든 뒤 바꾸지 않는다.
)
CAPTURE_REQUEST_UPDATABLE_COLUMNS = (
    "status", "version", "items", "claimed_by", "claimed_at", "updated_at", "expires_at",
)


def capture_table_checks(role_name: str, schema: str) -> list[tuple]:
    """촬영 요청 표의 INSERT와 열 단위 UPDATE를 빈 결과 집합으로 검증한다."""
    is_api = role_name == API_ROLE
    table = f"{schema}.capture_request"
    checks: list[tuple] = [
        (f"{schema}.capture_request_select", "allow", f"SELECT count(*) FROM {table}", None, False),
        (f"{schema}.capture_request_insert", "allow_empty" if is_api else "deny",
         f"INSERT INTO {table} (id) SELECT 'privilege-check' WHERE false", None, False),
    ]
    for column in CAPTURE_REQUEST_COLUMNS:
        allowed = is_api and column in CAPTURE_REQUEST_UPDATABLE_COLUMNS
        checks.append((f"{schema}.capture_request_update_{column}", "allow_empty" if allowed else "deny",
                       f"UPDATE {table} SET {column} = {column} WHERE false", None, False))
    checks.append((f"{schema}.capture_request_delete", "deny",
                   f"DELETE FROM {table} WHERE false", None, False))
    return checks


# 사람의 통행 판단(09 §6, DECISIONS §410). 추가·조회와 상태·취소 열 수정만 허용한다.
MANUAL_JUDGMENT_COLUMNS = (
    "id", "road_segment_id", "vehicle_profile_id", "based_on_analysis_result_id",
    "based_on_status_version", "decision", "reason", "evidence_ref", "observation_scope",
    "observed_at", "expires_at", "review_reason", "actor_id", "created_at", "status",
    "revoked_at", "revoke_reason", "revoked_by",
)
MANUAL_JUDGMENT_UPDATABLE_COLUMNS = ("status", "review_reason", "revoked_at", "revoke_reason", "revoked_by")


def manual_judgment_table_checks(role_name: str, schema: str) -> list[tuple]:
    """판단 표의 INSERT와 열 단위 UPDATE를 빈 결과 집합으로 검증한다. 삭제는 누구도 못 한다."""
    is_api = role_name == API_ROLE
    table = f"{schema}.manual_judgment"
    checks: list[tuple] = [
        (f"{schema}.manual_judgment_select", "allow", f"SELECT count(*) FROM {table}", None, False),
        (f"{schema}.manual_judgment_insert", "allow_empty" if is_api else "deny",
         f"INSERT INTO {table} (id) SELECT 'privilege-check' WHERE false", None, False),
    ]
    for column in MANUAL_JUDGMENT_COLUMNS:
        allowed = is_api and column in MANUAL_JUDGMENT_UPDATABLE_COLUMNS
        checks.append((f"{schema}.manual_judgment_update_{column}", "allow_empty" if allowed else "deny",
                       f"UPDATE {table} SET {column} = {column} WHERE false", None, False))
    checks.append((f"{schema}.manual_judgment_delete", "deny",
                   f"DELETE FROM {table} WHERE false", None, False))
    return checks


def photo_table_checks(role_name: str, schema: str) -> list[tuple]:
    """사진 이력은 추가·조회만, 현재 사진과 초안 작업은 지정한 열만 수정할 수 있다."""
    is_api = role_name == API_ROLE
    columns = ", ".join(PHOTO_COLUMNS)
    insert_photo = (
        f"INSERT INTO {schema}.photo (id, version, road_segment_id, source_kind, label, "
        "received_at, updated_at, created_by, updated_by, object_key, media_type, size_bytes, "
        "sha256, image_width, image_height, image_orientation, masking_status, privacy_review_ref, "
        "storage_status, retention_until) SELECT 'privilege-check', 1, r.id, 'field_photo', '', "
        "now(), now(), 'privilege-check', 'privilege-check', %s, 'image/png', 1, repeat('0',64), "
        "1, 1, 1, 'not_required', 'synthetic-privilege-check', 'available', now()+interval '5 days' "
        f"FROM (SELECT id FROM {schema}.road_segment ORDER BY id LIMIT 1) r"
    )
    probes = {
        "photo": (insert_photo, (f"{schema}/{STORAGE_PROBE_SUFFIX}",), ("id", *PHOTO_COLUMNS)),
        "photo_revision": (
            f"INSERT INTO {schema}.photo_revision (photo_id, {columns}) "
            f"SELECT id, {columns} FROM {schema}.photo WHERE id = %s",
            ("privilege-check",), ("photo_id", *PHOTO_COLUMNS),
        ),
    }
    checks = []
    for name, (insert, params, names) in probes.items():
        table = f"{schema}.{name}"
        key = "photo_id" if name == "photo_revision" else "id"
        where = f" WHERE {key} = %s"
        checks += [
            (f"{schema}.{name}_select", "allow", f"SELECT count(*) FROM {table}", None, False),
            (f"{schema}.{name}_insert", "allow" if is_api else "deny", insert, params, is_api),
        ]
        for column in names:
            allowed = is_api and column in PHOTO_UPDATABLE_COLUMNS[name]
            checks.append((
                f"{schema}.{name}_update_{column}", "allow" if allowed else "deny",
                f"UPDATE {table} SET {column} = {column}" + where, ("privilege-check",), False,
            ))
        # 사진·이력 삭제는 simulation 시나리오 전체 삭제(DECISIONS §411·§412)에만 쓴다.
        # 빈 조건으로 권한만 본다. real에서는 거부돼야 한다.
        deletable = is_api and schema == SCENARIO_DELETE_SCHEMA
        checks.append((f"{schema}.{name}_delete", "allow_empty" if deletable else "deny",
                       f"DELETE FROM {table} WHERE false", None, False))
    return checks


# 3D 장면 보관함(§3.6)과 가상 CCTV·삭제 기록(DECISIONS §411). 빈 조건으로 권한만 본다.
SCENARIO_TABLE_GRANTS = {
    # (INSERT, DELETE) API 계정 허용 여부. UPDATE는 세 표 모두 없다. DELETE는 simulation만이다.
    "scenario": (True, True),
    "virtual_camera": (True, True),
    "scenario_deletion": (True, False),
}


def scenario_table_checks(role_name: str, schema: str) -> list[tuple]:
    """시나리오·가상 CCTV는 추가·조회와 simulation 전체 삭제, 삭제 기록은 추가·조회만 할 수 있다."""
    checks: list[tuple] = []
    is_api = role_name == API_ROLE
    for name, (insertable, deletable) in SCENARIO_TABLE_GRANTS.items():
        table = f"{schema}.{name}"
        can_delete = is_api and deletable and schema == SCENARIO_DELETE_SCHEMA
        checks += [
            (f"{schema}.{name}_select", "allow", f"SELECT count(*) FROM {table}", None, False),
            (f"{schema}.{name}_insert", "allow_empty" if is_api and insertable else "deny",
             f"INSERT INTO {table} (id) SELECT 'privilege-check' WHERE false", None, False),
            (f"{schema}.{name}_update", "deny", f"UPDATE {table} SET id = id WHERE false", None, False),
            (f"{schema}.{name}_delete", "allow_empty" if can_delete else "deny",
             f"DELETE FROM {table} WHERE false", None, False),
        ]
    return checks


def role_checks(role_name: str) -> list[tuple]:
    """한 계정의 전체 검사 목록. 이 순서대로 실행한다."""
    checks: list[tuple] = []
    for schema in DATA_SCHEMAS:
        checks += table_checks(role_name, schema)
        checks += storage_table_checks(role_name, schema)
        checks += road_table_checks(role_name, schema)
        checks += route_table_checks(role_name, schema)
        checks += photo_table_checks(role_name, schema)
        checks += analysis_table_checks(role_name, schema)
        checks += capture_table_checks(role_name, schema)
        checks += manual_judgment_table_checks(role_name, schema)
        checks += scenario_table_checks(role_name, schema)
        for name, column in (("incident", "id"), ("incident_judgment", "incident_id"), ("incident_frame", "incident_id")):
            table = f"{schema}.{name}"
            checks += [
                (f"{table}_select", "allow", f"SELECT count(*) FROM {table}", None, False),
                (f"{table}_insert", "allow_empty" if role_name == API_ROLE else "deny",
                 f"INSERT INTO {table} ({column}) SELECT 'privilege-check' WHERE false", None, False),
                (f"{table}_update", "deny", f"UPDATE {table} SET {column}={column} WHERE false", None, False),
                (f"{table}_delete", "deny", f"DELETE FROM {table} WHERE false", None, False),
            ]
        for column in ("ai_color", "result_id", "free_width_m", "comparison", "confirmed_color", "temporarily_excluded"):
            table = f"{schema}.incident_frame"
            checks.append((f"{table}_update_{column}", "allow_empty" if role_name == API_ROLE else "deny",
                           f"UPDATE {table} SET {column}={column} WHERE false", None, False))

    checks.append((
        "migration_history.select",
        "allow" if role_name == READONLY_ROLE else "deny",
        f"SELECT version_num FROM {MIGRATION_SCHEMA}.alembic_version",
        None,
        False,
    ))
    return checks


def run_check(
    connection: psycopg.Connection, statement: str, params: tuple | None, keep: bool
) -> tuple[str, int]:
    """savepoint 안에서 실행하고 ('ok', 행 수) 또는 (SQLSTATE, -1)을 돌려준다.

    keep이 False면 성공해도 savepoint를 되돌려 다음 검사에 영향을 주지 않는다.
    """
    try:
        with connection.transaction(force_rollback=not keep):
            cursor = connection.execute(statement, params)
            rows = cursor.rowcount
    except psycopg.Error as exc:
        return exc.sqlstate or "unknown", -1
    return "ok", rows


def report(role_name: str, check: str, expect: str, passed: bool, result: str) -> None:
    """검사 결과 한 건을 key=value 한 줄로 출력한다."""
    status = "PASS" if passed else "FAIL"
    print(f"{status} role={role_name} check={check} expect={expect} result={result}")


def check_role(role_name: str, password: str) -> tuple[int, int]:
    """한 계정의 검사를 실행하고 (통과 수, 실패 수)를 돌려준다."""
    passed = failed = 0
    stage = "connect"

    try:
        with psycopg.connect(
            **local_db_connect_args(user=role_name, password=password),
            options=(
                "-c search_path=pg_catalog "
                "-c statement_timeout=10000 "
                "-c lock_timeout=5000"
            ),
            autocommit=True,
        ) as connection:
            stage = "validate_target"
            target = connection.execute(
                "SELECT current_database(), current_user"
            ).fetchone()
            ok = target == ("firelane", role_name)
            report(role_name, "login", "allow", ok, "ok" if ok else "unexpected_target")
            if not ok:
                return passed, failed + 1
            passed += 1

            # 바깥 트랜잭션은 항상 취소한다.
            stage = "checks"
            with connection.transaction(force_rollback=True):
                for check, expect, statement, params, keep in role_checks(role_name):
                    result, rows = run_check(connection, statement, params, keep)
                    if expect == "allow":
                        ok = result == "ok" and rows == 1
                    elif expect == "allow_empty":
                        ok = result == "ok" and rows == 0
                    else:
                        ok = result == DENIED
                    shown = f"ok rows={rows}" if result == "ok" else result
                    report(role_name, check, expect, ok, shown)
                    passed, failed = (passed + 1, failed) if ok else (passed, failed + 1)

            # 취소 뒤 임시 행이 남지 않았는지 새 트랜잭션에서 확인한다.
            stage = "verify_rollback"
            for schema in DATA_SCHEMAS:
                leftover = connection.execute(
                    f"SELECT count(*) FROM {schema}.api_request" + PROBE_WHERE, PROBE_KEY
                ).fetchone()[0]
                ok = leftover == 0
                report(role_name, f"{schema}.probe_rolled_back", "absent", ok, f"rows={leftover}")
                passed, failed = (passed + 1, failed) if ok else (passed, failed + 1)
                leftover = connection.execute(
                    f"SELECT count(*) FROM {schema}.storage_object WHERE object_key = %s",
                    (f"{schema}/{STORAGE_PROBE_SUFFIX}",),
                ).fetchone()[0]
                ok = leftover == 0
                report(role_name, f"{schema}.storage_probe_rolled_back", "absent", ok,
                       f"rows={leftover}")
                passed, failed = (passed + 1, failed) if ok else (passed, failed + 1)
                leftover = connection.execute(
                    f"SELECT count(*) FROM {schema}.control_session WHERE id = %s", (ROUTE_PROBE_ID,)
                ).fetchone()[0]
                ok = leftover == 0
                report(role_name, f"{schema}.route_probe_rolled_back", "absent", ok,
                       f"rows={leftover}")
                passed, failed = (passed + 1, failed) if ok else (passed, failed + 1)

    except psycopg.Error as exc:
        # DB 오류의 상세 내용에는 SQL이 포함될 수 있어 출력하지 않는다.
        print(
            f"FAIL role={role_name} stage={stage} "
            f"error={type(exc).__name__} sqlstate={exc.sqlstate or 'unknown'}"
        )
        failed += 1

    return passed, failed


def main() -> int:
    """실행 계정마다 권한을 확인하고 실패가 하나라도 있으면 1을 돌려준다."""
    safe_stdout()
    root = Path(__file__).resolve().parents[1]
    passed = failed = 0

    for role_name in (API_ROLE, READONLY_ROLE):
        try:
            password = read_password_file(password_file(root, role_name))
        except ValueError as exc:
            print(f"FAIL role={role_name} stage=password_file detail={exc}")
            failed += 1
            continue

        role_passed, role_failed = check_role(role_name, password)
        passed += role_passed
        failed += role_failed

    print(f"SUMMARY passed={passed} failed={failed}")
    return 0 if failed == 0 else 1


if __name__ == "__main__":
    raise SystemExit(main())
