"""Three-dimensional saved-photo analysis: queue and inspect one job."""
from __future__ import annotations

from typing import Annotated

from fastapi import BackgroundTasks
from pydantic import Field, StrictStr
from starlette.requests import Request
from starlette.responses import JSONResponse

from contracts.api_v1 import OPERATE, READ
from firelane_api.auth import resolve_context
from firelane_api.errors import ApiError
from firelane_api.idempotency import ScopedTransaction, StoredResponse, execute_idempotent
from firelane_api.photo_analysis_service import PhotoAnalysisService
from firelane_api.reads import read_scoped
from firelane_api.routing import api_router
from firelane_api.validation import ClientRunId, RequestModel

Identifier = Annotated[StrictStr, Field(min_length=1)]


class CreateJobIn(RequestModel):
    client_run_id: ClientRunId
    photo_id: Identifier
    config_id: Identifier
    vehicle_profile_id: Identifier


read_router = api_router(permission=READ, tags=["analysis-jobs"])
write_router = api_router(permission=OPERATE, tags=["analysis-jobs"])


def _service(request: Request) -> PhotoAnalysisService:
    service = getattr(request.app.state, "photo_analysis_service", None)
    if not isinstance(service, PhotoAnalysisService):
        raise ApiError("dependency_unavailable", "사진 분석 실행 환경이 준비되지 않았습니다.")
    return service


@write_router.post("/analysis-jobs", status_code=202)
def create_analysis_job(
    request: Request, body: CreateJobIn, background_tasks: BackgroundTasks,
) -> JSONResponse:
    service = _service(request)

    def save(tx: ScopedTransaction) -> StoredResponse:
        response = service.enqueue(tx, **body.model_dump(mode="python"))
        return StoredResponse(202, response, resource_id=response["job_id"])

    result = execute_idempotent(request, payload=body.model_dump(mode="json"), action=save)
    background_tasks.add_task(service.run_job, resolve_context(request), result.body["job_id"])
    return JSONResponse(result.body, status_code=result.status_code,
                        background=background_tasks)


@read_router.get("/analysis-jobs/{job_id}")
def get_analysis_job(request: Request, job_id: str,
                     background_tasks: BackgroundTasks) -> JSONResponse:
    service = _service(request)
    response = read_scoped(request, lambda tx: service.get_job(tx, job_id))
    # A queued row or an expired running lease can be claimed after a process exit.
    # A healthy running lease does not create another background task on every poll.
    retryable = response.pop("_retryable")
    if retryable:
        background_tasks.add_task(service.run_job, resolve_context(request), job_id)
    return JSONResponse(response, background=background_tasks)


@read_router.get("/analysis-results/{analysis_result_id}/segmentation")
def get_analysis_segmentation(request: Request, analysis_result_id: str) -> JSONResponse:
    """The SegFormer record behind one result; the screen decides where to show it."""
    service = _service(request)
    return JSONResponse(read_scoped(
        request, lambda tx: service.get_segmentation(tx, analysis_result_id)))


@read_router.get("/analysis-results/{analysis_result_id}/measurement")
def get_analysis_measurement(request: Request, analysis_result_id: str) -> JSONResponse:
    """The ROI·측정선 record the width calculator produced for one result (DECISIONS §395)."""
    service = _service(request)
    return JSONResponse(read_scoped(
        request, lambda tx: service.get_measurement(tx, analysis_result_id)))


@read_router.get("/analysis-results/{analysis_result_id}/obstacles")
def get_analysis_obstacles(request: Request, analysis_result_id: str) -> JSONResponse:
    """The DaCUP mask a SegFormer + DaCUP result removed from the corridor (DECISIONS §396)."""
    service = _service(request)
    return JSONResponse(read_scoped(
        request, lambda tx: service.get_obstacles(tx, analysis_result_id)))
