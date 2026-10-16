"""합성 HTTP 요청으로 선언한 오류 위치 보존과 입력값 비노출을 검사한다."""
import hashlib
import logging
from typing import Annotated, Literal

import pytest
from fastapi import Cookie, Depends, Header, Path, Query
from fastapi.testclient import TestClient
from pydantic import AliasChoices, Field

from contracts.api_v1 import OPERATE, REQUEST_ID_HEADER
from firelane_api import audit
from firelane_api.app import create_app
from firelane_api.auth import TokenRegistry
from firelane_api.routing import api_router
from firelane_api.validation import RequestModel


class PageQuery(RequestModel):
    limit: int = Field(ge=1, alias="page-size")
    offset: int = Field(ge=0, alias="page-offset")


class ChoicePageQuery(RequestModel):
    limit: int = Field(ge=1, validation_alias=AliasChoices("limit", "lim"))
    offset: int = Field(ge=0, validation_alias=AliasChoices("offset", "off"))


class PrivateBranch(RequestModel):
    kind: Literal["SECRET-BRANCH"]
    count: int


class OtherBranch(RequestModel):
    kind: Literal["other"]
    count: int


class UnionInput(RequestModel):
    item: Annotated[PrivateBranch | OtherBranch, Field(discriminator="kind")]


@pytest.fixture
def client():
    registry = TokenRegistry.from_config({"tokens": [{
        "token_id": "locations-test", "actor_id": "locations-actor", "role": "operator",
        "datasets": ["real"], "expires_at": "2099-01-01T00:00:00Z",
        "token_sha256": hashlib.sha256(b"synthetic-locations-token").hexdigest(),
    }]})
    router = api_router(permission=OPERATE)

    @router.get("/_locations/check/{item_id}")
    def check(
        item_id: int, limit: Annotated[int, Query(ge=1)], offset: Annotated[int, Query(ge=0)],
    ):
        return {"item_id": item_id, "limit": limit, "offset": offset}

    def paging(limit: Annotated[int, Query(ge=1, alias="page-size")]):
        return limit

    def nested_paging(
        offset: Annotated[int, Query(ge=0, alias="page-offset")],
        limit: Annotated[int, Depends(paging)],
    ):
        return {"limit": limit, "offset": offset}

    @router.get("/_locations/aliases/{item_id}")
    def aliases(
        item: Annotated[int, Path(alias="item_id")],
        page: Annotated[dict, Depends(nested_paging)],
        page_header: Annotated[int, Header(alias="X-Page")],
        visit: Annotated[int, Cookie(alias="visit-number")],
    ):
        return {"item_id": item, **page, "header": page_header, "visit": visit}

    @router.get("/_locations/model")
    def model_query(page: Annotated[PageQuery, Query()]):
        return page.model_dump()

    @router.get("/_locations/choices")
    def choice_query(page: Annotated[ChoicePageQuery, Query()]):
        return page.model_dump()

    @router.get("/_locations/header")
    def header_query(x_page: Annotated[int, Header()]):
        return {"page": x_page}

    @router.post("/_locations/union")
    def union_body(body: UnionInput):
        return body.model_dump()

    with TestClient(
        create_app(token_registry=registry, feature_routers=[router]),
        headers={"Authorization": "Bearer synthetic-locations-token", "X-Dataset-Id": "real",
                 "Idempotency-Key": "synthetic-locations-key"},
        raise_server_exceptions=False,
    ) as test_client:
        yield test_client


def error_fields(response):
    assert response.status_code == 422, response.text
    error = response.json()["error"]
    assert error["code"] == "invalid_input"
    assert error["request_id"] == response.headers[REQUEST_ID_HEADER]
    return error["fields"]


def test_path_and_multiple_query_errors_keep_independent_locations(client):
    fields = error_fields(client.get("/api/v1/_locations/check/hello?limit=-1&offset=-1"))
    assert fields == {
        "path.item_id": "형식이 올바르지 않습니다.",
        "query.limit": "허용 범위를 벗어났습니다.",
        "query.offset": "허용 범위를 벗어났습니다.",
    }


def test_nested_dependency_and_parameter_aliases_keep_public_locations(client):
    response = client.get(
        "/api/v1/_locations/aliases/hello?page-size=-1&page-offset=-1",
        headers={"X-Page": "SECRET-INPUT", "Cookie": "visit-number=SECRET-INPUT"},
    )
    assert set(error_fields(response)) == {
        "path.item_id", "query.page-size", "query.page-offset",
        "header.X-Page", "cookie.visit-number",
    }
    assert "SECRET-INPUT" not in response.text


def test_query_model_aliases_keep_each_error_location(client):
    response = client.get("/api/v1/_locations/model?page-size=-1&page-offset=-1")
    assert set(error_fields(response)) == {"query.page-size", "query.page-offset"}


@pytest.mark.parametrize("limit_name,offset_name", [
    ("limit", "offset"), ("lim", "off"), ("limit", "off"), ("lim", "offset"),
])
def test_query_alias_choices_keep_each_error_location(client, limit_name, offset_name):
    response = client.get(
        "/api/v1/_locations/choices", params={limit_name: -1, offset_name: -1},
    )
    assert error_fields(response) == {
        f"query.{limit_name}": "허용 범위를 벗어났습니다.",
        f"query.{offset_name}": "허용 범위를 벗어났습니다.",
    }


@pytest.mark.parametrize("limit_name,offset_name", [
    ("limit", "offset"), ("lim", "off"), ("limit", "off"), ("lim", "offset"),
])
def test_valid_query_alias_choices_still_reach_the_handler(client, limit_name, offset_name):
    response = client.get(
        "/api/v1/_locations/choices", params={limit_name: 2, offset_name: 0},
    )
    assert response.status_code == 200
    assert response.json() == {"limit": 2, "offset": 0}


def test_query_alias_choices_do_not_expose_unknown_keys_or_input_values(client, caplog):
    caplog.set_level(logging.INFO, logger=audit.AUDIT_LOGGER)
    response = client.get("/api/v1/_locations/choices", params={
        "lim": "SECRET-INPUT", "off": "SECRET-INPUT", "SECRET-KEY": "SECRET-VALUE",
    })
    assert set(error_fields(response)) == {"query.lim", "query.off", "query.<extra>"}
    for secret in ("SECRET-INPUT", "SECRET-KEY", "SECRET-VALUE"):
        assert secret not in response.text + caplog.text


def test_automatic_header_alias_is_preserved(client):
    response = client.get("/api/v1/_locations/header", headers={"X-Page": "SECRET-INPUT"})
    assert set(error_fields(response)) == {"header.x-page"}
    assert "SECRET-INPUT" not in response.text


def test_unknown_query_key_and_values_are_not_exposed(client, caplog):
    caplog.set_level(logging.INFO, logger=audit.AUDIT_LOGGER)
    response = client.get(
        "/api/v1/_locations/model?page-size=1&page-offset=0&SECRET-KEY=SECRET-VALUE"
    )
    assert set(error_fields(response)) == {"query.<extra>"}
    assert "SECRET-KEY" not in response.text + caplog.text
    assert "SECRET-VALUE" not in response.text + caplog.text


def test_union_branch_values_and_unknown_body_keys_are_not_exposed(client, caplog):
    caplog.set_level(logging.INFO, logger=audit.AUDIT_LOGGER)
    response = client.post("/api/v1/_locations/union", json={
        "item": {"kind": "SECRET-BRANCH", "count": "SECRET-INPUT", "SECRET-KEY": "SECRET-VALUE"},
    })
    assert set(error_fields(response)) == {"body.item.<field>.count", "body.item.<field>.<extra>"}
    for secret in ("SECRET-BRANCH", "SECRET-INPUT", "SECRET-KEY", "SECRET-VALUE"):
        assert secret not in response.text + caplog.text


def test_valid_declared_parameters_still_reach_the_handler(client):
    response = client.get(
        "/api/v1/_locations/aliases/3?page-size=2&page-offset=0",
        headers={"X-Page": "4", "Cookie": "visit-number=5"},
    )
    assert response.status_code == 200
    assert response.json() == {"item_id": 3, "limit": 2, "offset": 0, "header": 4, "visit": 5}
