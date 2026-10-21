# Fire-Lane GIS 데이터 생성용 ETL 이미지
# 정적 지도 서비스는 docker-compose.yml의 web을 사용한다.
# CV·API의 새 실행 환경은 구현 범위와 함께 정하며 이 이미지에 포함하지 않는다.

FROM python:3.12-slim

RUN apt-get update && apt-get install -y --no-install-recommends \
        build-essential gdal-bin libgdal-dev \
    && rm -rf /var/lib/apt/lists/*

COPY --from=ghcr.io/astral-sh/uv:latest /uv /uvx /bin/

WORKDIR /app

# 의존성 레이어를 소스와 분리한다. 코드만 고쳤을 때 재설치하지 않는다.
COPY pyproject.toml uv.lock ./
RUN uv sync --frozen --no-install-project

COPY src ./src
COPY tools ./tools
COPY sources.yaml ./
RUN uv sync --frozen

# 기본 동작은 상태 조회다. 실행 없이 무엇이 도는지만 보여준다.
CMD ["uv", "run", "fire-lane", "--check"]
