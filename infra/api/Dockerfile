# 공통 API 실행용. 기존 루트 Dockerfile(GIS ETL)과 역할을 나눈다.
FROM python:3.12-slim-bookworm
COPY --from=ghcr.io/astral-sh/uv:0.12.10 /uv /bin/uv

WORKDIR /app
ENV PYTHONUNBUFFERED=1 \
    PYTHONDONTWRITEBYTECODE=1 \
    PATH="/app/.venv/bin:$PATH"

COPY pyproject.toml uv.lock ./
RUN uv sync --locked --extra api --extra db --no-dev --no-install-project
COPY src ./src
RUN uv sync --locked --extra api --extra db --no-dev --no-editable

RUN useradd --create-home --uid 10001 firelane
USER firelane

# 토큰·DB 비밀번호는 실행 시 Compose secrets로만 받는다.
# 연결 인자·필수 대기 상한은 docker-compose.yml에서 지정한다.
CMD ["python", "-m", "firelane_api", "--help"]
