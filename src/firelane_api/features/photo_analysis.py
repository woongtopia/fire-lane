"""Automatic unconfirmed photo-ROI jobs, separate from formal /analysis-jobs."""
from __future__ import annotations

from typing import Annotated

from pydantic import Field, StrictInt, StrictStr
from starlette.background import BackgroundTask
from starlette.requests import Request
from starlette.responses import JSONResponse

from contracts.api_v1 import OPERATE, READ
from firelane_api import audit
from firelane_api.auth import resolve_context
from firelane_api.errors import ApiError
from firelane_api.idempotency import StoredResponse, execute_idempotent
from firelane_api.routing import api_router
from firelane_api.validation import RequestModel


class AnalyzePhotoIn(RequestModel):
    expected_version: Annotated[StrictInt, Field(ge=1)]
    client_run_id: Annotated[StrictStr, Field(min_length=1, max_length=128, pattern=r"^[A-Za-z0-9._-]+$")]


def _service(request: Request):
    service = getattr(request.app.state, "photo_analysis_service", None)
    if service is None:
        raise ApiError("dependency_unavailable", "사진 분석이 준비되지 않았습니다. 저장한 사진은 유지됩니다.")
    return service


def _process(service, context, job_id):
    try:
        service.process(context, job_id)
    except Exception as exc:
        audit.emit("photo_analysis", dataset=context.dataset_id, job_id=job_id,
                   outcome="failed", error=type(exc).__name__)


read_router = api_router(permission=READ, tags=["photo-analysis"])
write_router = api_router(permission=OPERATE, tags=["photo-analysis"])


@write_router.post("/photos/{photo_id}/analyze", status_code=202)
def analyze_photo(request: Request, photo_id: str, body: AnalyzePhotoIn) -> JSONResponse:
    service = _service(request)
    def save(tx):
        service.ensure_ready()
        result = service.enqueue(tx, photo_id, body.expected_version, body.client_run_id)
        return StoredResponse(202, result, resource_id=result["job_id"])
    result = execute_idempotent(request, payload=body.model_dump(mode="json"), action=save)
    task = BackgroundTask(_process, service, resolve_context(request), result.body["job_id"])
    return JSONResponse(result.body, status_code=result.status_code, background=task)


@read_router.get("/photos/{photo_id}/analysis")
def current_analysis(request: Request, photo_id: str) -> dict:
    return _service(request).get_current(resolve_context(request), photo_id)


@read_router.get("/photo-analysis-jobs/{job_id}")
def analysis_job(request: Request, job_id: str) -> dict:
    return _service(request).get_job(resolve_context(request), job_id)


@read_router.get("/photo-road-widths")
def photo_road_widths(request: Request) -> dict:
    return _service(request).road_widths(resolve_context(request))
