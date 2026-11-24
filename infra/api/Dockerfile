# 선택형 AI 실행환경. API와 같은 Debian bookworm을 사용한다.
# 2026-10-19 CPU 시험의 Python/패키지를 재사용하며 모델은 실행 때 연결한다.
FROM python:3.12.15-slim-bookworm@sha256:34386ef0cb081344d7ec1c103ba398e6e9f64e9ab3a1509accc92a4e24a07258 AS ai-python
COPY infra/api/requirements-ai.txt /tmp/requirements-ai.txt
RUN python -m pip install --no-cache-dir --index-url https://pypi.org/simple -r /tmp/requirements-ai.txt \
    && python -m pip install --no-cache-dir --no-deps --index-url https://download.pytorch.org/whl/cpu torch==2.5.1+cpu \
    && python -m pip check \
    && python -m compileall -q --invalidation-mode timestamp /usr/local/lib/python3.12/site-packages

FROM node:24-bookworm-slim@sha256:a5f4366e834695d5f363b920c104953a535d3a9864d1bdf74566a0ebe01daee5 AS width-node

# 공통 API 실행용. 기존 루트 Dockerfile(GIS ETL)과 역할을 나눈다.
# AI 단계와 같은 고정 이미지를 써서 두 Python의 공유 라이브러리(libpython3.12)를 같게 둔다.
FROM python:3.12.15-slim-bookworm@sha256:34386ef0cb081344d7ec1c103ba398e6e9f64e9ab3a1509accc92a4e24a07258 AS api-base
COPY --from=ghcr.io/astral-sh/uv:0.12.10 /uv /bin/uv

WORKDIR /app
ENV PYTHONUNBUFFERED=1 \
    PYTHONDONTWRITEBYTECODE=1 \
    PATH="/app/.venv/bin:$PATH"

COPY pyproject.toml uv.lock ./
RUN uv sync --locked --extra api --extra db --no-dev --no-install-project
COPY src ./src
RUN uv sync --locked --extra api --extra db --no-dev --no-editable
# 두 등록 사진의 변화 비교는 공통 API에서도 사용한다. 실행에는 Pillow·NumPy만 필요하다.
COPY tools/frame_change.py ./tools/

RUN useradd --create-home --uid 10001 firelane
USER firelane

# 토큰·DB 비밀번호는 실행 시 Compose secrets로만 받는다.
# 연결 인자·필수 대기 상한은 docker-compose.yml에서 지정한다.
CMD ["python", "-m", "firelane_api", "--help"]

# 기존 worker는 stdin/stdout으로 자식 프로세스를 호출한다. 별도 HTTP 서버를 열지 않는다.
FROM api-base AS api-ai
USER root
COPY --from=ai-python /usr/local /opt/ai-python
COPY --from=width-node /usr/local/bin/node /usr/local/bin/node
COPY src/contracts /opt/ai-python/lib/python3.12/site-packages/contracts
# AI Python의 공유 라이브러리 경로를 추가한다. API 기본 단계와 같은 고정 이미지라 libpython3.12가 같다.
RUN echo /opt/ai-python/lib > /etc/ld.so.conf.d/firelane-ai.conf && ldconfig
COPY tools/serve.py tools/prepare_scene3d.py tools/segment_photo.py tools/road_width_service.py tools/dacup_photo.py tools/scene3d_capture.py tools/check_ai_runtime.py ./tools/
COPY tools/photo_api_proxy.py tools/check_model_readiness.py ./tools/
COPY tools/estimate_photo_width.mjs ./tools/
COPY web/js/package.json web/js/segmentation-preview.js web/js/segmentation-line.js web/js/road-roi.js web/js/road-minimum.js ./web/js/
# 사진 등록의 camera_id(GIS cctv_site_id) 검사용 CCTV 대장. compose가 --photo-camera-catalog로 이 경로를 넘긴다(DECISIONS §347).
COPY web/data/cctv.geojson ./web/data/cctv.geojson
# real·simulation에서 받는 팀 추가 CCTV 지점(DECISIONS §448·§459). compose가 --real-camera-sites로 이 경로를 넘긴다(§453).
COPY web/real-cctv-sites.geojson ./web/real-cctv-sites.geojson
ENV FIRE_LANE_SEGMENT_PYTHON=/opt/ai-python/bin/python3.12 \
    FIRE_LANE_SEGFORMER_MODEL=/model \
    FIRELANE_MODEL_HEALTH_CHECK=/app/tools/check_model_readiness.py \
    FIRE_LANE_NODE=/usr/local/bin/node \
    HF_HUB_OFFLINE=1 TRANSFORMERS_OFFLINE=1 HF_HUB_DISABLE_TELEMETRY=1
USER firelane
RUN python -c "import sys, firelane_api; assert sys.version_info[:2] == (3, 12)" \
    && /opt/ai-python/bin/python3.12 -c "import sys, torch, transformers, PIL; assert sys.version_info[:2] == (3, 12); assert sys.prefix == '/opt/ai-python'" \
    && test "$(python -c 'import sys; print(sys.version)')" = "$(/opt/ai-python/bin/python3.12 -c 'import sys; print(sys.version)')" \
    && node --input-type=module -e "import('./tools/estimate_photo_width.mjs')"

# 일반 build는 계속 가벼운 API 이미지다. AI는 --target api-ai로만 선택한다.
FROM api-base AS api
