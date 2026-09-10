"""로깅 정본. **무엇이 일어났는지 나중에 재구성할 수 있게 하는 것**이 전부다.

── 왜 print 가 아닌가 ──────────────────────────────────────────
`print()` 는 라이브러리가 출력 채널을 결정해 버린다. 같은 함수가 CLI 에서도
uvicorn 에서도 Lambda 에서도 도는데, 셋의 출력 목적지가 다르다. 채널 결정은
진입점의 책임이다 — 라이브러리는 **무슨 일이 있었는지만** 말한다.

── 두 층으로 나눈다 ────────────────────────────────────────────
    log     사람이 읽는 진행 상황. 실패하면 원인을 좁히는 데 쓴다
    audit   ★ 기계가 읽는 사건 기록. 개인정보 파기·게시 판단의 증거다

`audit` 는 한 줄 = 한 사건이고 `key=value` 로만 쓴다. 사람 문장을 섞으면
나중에 grep 이 안 된다. 이 파이프라인에서 제일 중요한 줄은 이것 하나다.

    obs.raw.deleted obs_id=... session=... deleted=6 remaining=0

미마스킹 원본을 언제 몇 건 지웠는지가 여기 남는다. S3 의
`process/raw-delete.json` 은 **성공했을 때만** 남으므로, 실패·부분 진행의
기록은 로그밖에 없다.

── ★ 로그에 넣지 않는 것 ───────────────────────────────────────
개인정보 파이프라인의 로그가 개인정보 유출 경로가 되면 안 된다.
`redact()` 를 거치지 않은 값을 audit 에 넣지 마라.

    금지   HMAC 키 · 서명 원문 · presigned URL · 좌표 · 원본 파일 경로
    허용   해시 앞 12자 · 건수 · 버전 문자열 · 상태 · 소요시간

해시는 **앞 12자만** 쓴다. 대조에는 충분하고, 전체를 흘리면 로그가
산출물의 사본이 된다.

IN    없음
OUT   logging 핸들러 (진입점이 정한다)
PARAM FIRE_LANE_LOG_LEVEL · FIRE_LANE_LOG_FORMAT
"""

from __future__ import annotations

import logging
import os
import sys
import time
from collections.abc import Iterator
from contextlib import contextmanager
from typing import Any

ROOT_LOGGER = "firelane.obs"

# ★ 이 이름이 audit 채널의 정본이다. 배포에서 이 로거만 따로 떼어
#   CloudWatch 로그 그룹이나 파일로 보내면 파기 기록이 분리 보관된다.
AUDIT_LOGGER = f"{ROOT_LOGGER}.audit"

# ★ 값에 이 이름이 들어가면 통째로 가린다. 부분 일치다 —
#   `signature` · `raw_signature` · `report_signature` 를 다 잡는다.
SECRET_HINTS = ("secret", "signature", "hmac", "key_id", "token", "password", "url")

_DIGEST_PREFIX = 12


def safe_print(*values: Any, sep: str = " ", end: str = "\n", file: Any = None,
               flush: bool = False) -> bool:
    """CLI 결과를 가능한 문자로 출력한다. 출력 실패는 본 작업을 막지 않는다."""
    stream = sys.stdout if file is None else file
    try:
        text = sep.join(str(value) for value in values) + end
        encoding = getattr(stream, "encoding", None)
        if encoding:
            text = text.encode(encoding, errors="backslashreplace").decode(encoding)
        stream.write(text)
        if flush:
            stream.flush()
    except Exception:
        return False
    return True


class _SafeStreamHandler(logging.StreamHandler):
    """로그 쓰기와 오류 보고가 모두 실패해도 호출자를 중단시키지 않는다."""

    def handleError(self, record: logging.LogRecord) -> None:
        # 같은 고장 난 stderr로 logging의 오류를 다시 출력하지 않는다.
        pass

    def emit(self, record: logging.LogRecord) -> None:
        try:
            super().emit(record)
        except Exception:
            pass


def _safe_stream() -> Any:
    """인코딩 때문에 로그가 프로그램을 죽이지 못하게 한다.

    ★ 팀 기계가 Windows 다. 콘솔 기본 인코딩이 cp949 인데 우리 로그는
      한글이고, `—`나 이모지는 cp949 에 **없다.** 그대로 두면
      `UnicodeEncodeError` 가 로깅 호출 지점에서 터져 파이프라인이
      죽는다 — 로그가 프로그램을 죽이는 것은 어떤 경우에도 안 된다.

      실제로 겪었다: `log.step` 의 실패 로그에 em dash 가 있어
      RAW 파기 실패를 보고하려다 프로세스가 죽었다.
    """
    stream = sys.stderr
    reconfigure = getattr(stream, "reconfigure", None)
    if reconfigure is not None:
        try:
            reconfigure(errors="backslashreplace")
        except Exception:    # 이미 닫혔거나 재설정 불가. 로그 때문에 멈추지 않는다.
            pass
    return stream


def get_logger(name: str) -> logging.Logger:
    """모듈 로거. `firelane.obs.<name>` 아래로 모은다."""
    return logging.getLogger(f"{ROOT_LOGGER}.{name}")


def configure(level: str | None = None) -> None:
    """CLI 진입점 전용. **라이브러리에서 부르지 마라.**

    ★ 라이브러리가 핸들러를 붙이면 그것을 쓰는 쪽이 로깅을 못 고친다.
      uvicorn·Lambda 는 자기 핸들러가 있으므로 이 함수를 안 부른다.
      이미 핸들러가 있으면 아무것도 하지 않는다 — 두 번 찍히는 것이
      로그를 못 믿게 만드는 제일 흔한 이유다.
    """
    root = logging.getLogger(ROOT_LOGGER)
    if root.handlers:
        return
    fmt = os.environ.get(
        "FIRE_LANE_LOG_FORMAT",
        "%(asctime)s %(levelname)-7s %(name)s | %(message)s",
    )
    handler = _SafeStreamHandler(_safe_stream())
    handler.setFormatter(logging.Formatter(fmt))
    root.addHandler(handler)
    root.setLevel(
        (level or os.environ.get("FIRE_LANE_LOG_LEVEL", "INFO")).upper()
    )
    root.propagate = False


def short(digest: str | None) -> str:
    """해시를 로그용으로 줄인다. 전체를 로그에 흘리지 않는다."""
    if not digest:
        return "-"
    return str(digest)[:_DIGEST_PREFIX]


def redact(name: str, value: Any) -> str:
    """비밀·식별 값을 가린다. 이름으로 판단한다.

    ★ 값으로 판단하지 않는다. "이 문자열이 서명처럼 생겼나" 를 맞히려 들면
      반드시 틀리고, 틀리는 방향이 **흘리는 쪽**이다.
    """
    lowered = name.lower()
    if any(hint in lowered for hint in SECRET_HINTS):
        return "<redacted>"
    text = str(value)
    return text if len(text) <= 120 else text[:117] + "..."


def audit(event: str, **fields: Any) -> None:
    """기계가 읽는 사건 한 줄. 사람 문장을 섞지 않는다.

    ★ 개인정보 파기(`obs.raw.deleted`)와 게시(`obs.ready.published`)는
      반드시 이것으로 남긴다. S3 감사 객체는 성공 경로에만 쓰이므로
      실패한 삭제의 유일한 흔적이 이 줄이다.
    """
    pairs = " ".join(f"{name}={redact(name, value)}" for name, value in fields.items())
    logging.getLogger(AUDIT_LOGGER).info("%s %s", event, pairs)


@contextmanager
def step(logger: logging.Logger, name: str, *, error_detail: bool = True,
         **fields: Any) -> Iterator[dict[str, Any]]:
    """한 단계의 시작·성공·실패와 소요시간을 남긴다.

    ★ 실패도 반드시 남긴다. 성공만 로그하면 "어디까지 갔다가 죽었나" 를
      되짚을 수 없고, 그것이 이 파이프라인에서 제일 알고 싶은 것이다.

    yield 하는 dict 에 넣은 값은 완료 로그에 함께 찍힌다.
    """
    extra: dict[str, Any] = {}
    started = time.monotonic()
    context = " ".join(f"{k}={redact(k, v)}" for k, v in fields.items())
    logger.debug("%s 시작 %s", name, context)
    try:
        yield extra
    except BaseException as exc:
        elapsed = time.monotonic() - started
        logger.error(
            "%s 실패 (%.1fs) %s | %s: %s",
            name, elapsed, context, type(exc).__name__,
            exc if error_detail else "상세 내용은 기록하지 않음",
        )
        raise
    done = " ".join(f"{k}={redact(k, v)}" for k, v in extra.items())
    logger.info("%s 완료 (%.1fs) %s %s", name, time.monotonic() - started, context, done)
