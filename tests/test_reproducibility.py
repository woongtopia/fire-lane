"""
test_reproducibility.py — MASTER §18-5 재현성 규약 강제

R1~R7 은 2026-08-09 부터 문서에 있었고, 그 사이 규약 위반이 9건 쌓였다.
문서는 사람이 읽어야 작동하고 사람은 급하면 안 읽는다. 여기는 안 읽어도
작동한다.

이 파일이 강제하는 것:

    R1  스크립트 상단에 IN / OUT 선언
    R4  랜덤이 있으면 시드 고정
    R5  캐시 스킵은 입력 sha 를 본다 (`if out.exists(): return` 금지)

R2(파라미터 상수화)와 R3(상수 정본)은 여기서 안 본다. R2 는 매직넘버 탐지가
거짓 경보를 대량 생산하고, 거짓 경보가 나면 아무도 검사를 안 믿는다.
R3 는 `test_seg_geom.py::test_params_are_not_redefined_in_segments` 가 본다.

★ 새 규칙을 MASTER 에 적을 때는 강제자를 같이 만들어라. 못 만들겠으면 그
  규칙은 규약이 아니라 권고다. 권고라고 적어라(§18-5 머리말).
"""
import ast
import re
from pathlib import Path

import pytest

ROOT = Path(__file__).resolve().parents[1]
ETL = ROOT / "src" / "firelane"

# 파이프라인 단계로 실제로 실행되는 스크립트. 라이브러리 모듈은 제외한다
# (seg/ 는 segments.py 가 부르는 부품이지 스스로 도는 단계가 아니다).
STAGE_SCRIPTS = [
    "ingest.py", "segments.py", "streetlight.py",
    "terrain.py", "ortho.py", "publish_web.py",
]


def _doc(name: str) -> str:
    return ast.get_docstring(ast.parse((ETL / name).read_text(encoding="utf-8"))) or ""


# ── R1 ─────────────────────────────────────────────────────────
@pytest.mark.parametrize("name", STAGE_SCRIPTS)
def test_r1_declares_in_and_out(name):
    """
    ★ R1. 스크립트는 입력과 출력을 상단에 선언한다.

    선언이 없으면 "이 단계가 무엇을 읽는가"를 알려면 본문을 다 읽어야 한다.
    2026-08-13 에 기기를 옮겼더니 `ngii1k_5186.gpkg` 없이 파이프라인이 돌아
    폭 주 소스가 실폭도로로 떨어졌고(clear 392 → 346) 원인을 찾는 데 시간을
    썼다. 어느 단계가 무엇을 요구하는지가 어디에도 적혀 있지 않았다.
    """
    d = _doc(name)
    assert re.search(r"^\s*(IN|입력)\b", d, re.M), f"{name}: IN 선언 없음"
    assert re.search(r"^\s*(OUT|산출|출력)\b", d, re.M), f"{name}: OUT 선언 없음"


# ── R4 ─────────────────────────────────────────────────────────
RANDOM_USE = re.compile(r"\b(random\.|np\.random|numpy\.random|\.sample\(|shuffle\()")
SEED_SET = re.compile(r"\bSEED\b|seed\s*\(|random_state\s*=")


@pytest.mark.parametrize("path", sorted(ETL.rglob("*.py")), ids=lambda p: p.name)
def test_r4_random_has_seed(path):
    """
    ★ R4. 랜덤이 들어가면 시드를 파일 상단에 고정한다.

    시드 없는 표본 설계는 표본 설계가 아니다. 실측 대상이 실행마다 바뀌면
    "이 구간을 왜 쟀나"에 답할 수 없다.
    """
    src = path.read_text(encoding="utf-8")
    if not RANDOM_USE.search(src):
        pytest.skip("랜덤 미사용")
    assert SEED_SET.search(src), f"{path.name}: 랜덤을 쓰는데 시드 고정이 없다"


# ── R5 ─────────────────────────────────────────────────────────
BARE_CACHE = re.compile(
    r"if\s+[\w.]*out[\w.]*\.exists\(\)\s*:\s*(\n\s+)?(return|continue)\b")


@pytest.mark.parametrize("path", sorted(ETL.rglob("*.py")), ids=lambda p: p.name)
def test_r5_no_bare_existence_cache(path):
    """
    ★ R5. 단계 스킵은 캐시로 하되 캐시 키에 입력 sha 를 넣는다.

    `if out.exists(): return` 은 금지다. 입력이 바뀌어도 안 돈다 — 즉 낡은
    산출물을 새것이라고 주장하게 된다. 08-17/18 두 무효 산출(1093 · 1091)이
    같은 종류의 착각이었다.
    """
    src = path.read_text(encoding="utf-8")
    m = BARE_CACHE.search(src)
    assert not m, (
        f"{path.name}: 존재만 보고 건너뛴다 — {m.group(0)[:60]!r}\n"
        "  입력 sha 를 캐시 키에 넣어라(MASTER §18-5 R5)")


# ── 규약과 강제자의 동기화 ─────────────────────────────────────
def test_master_rule_table_matches_reality():
    """
    ★ 강제자 표가 실제 파일을 가리켜야 한다.

    표에 적힌 강제자가 사라져도 아무도 모르면, 그 표 자체가 다음 사람을
    속이는 문서가 된다. 표에 나오는 테스트·모듈이 실재하는지만 본다.
    """
    m = (ROOT / "docs/MASTER.md").read_text(encoding="utf-8")
    tbl = re.search(r"\| 규칙 \| 강제자 \|(.+?)\n\n", m, re.S)
    assert tbl, "§18-5 강제자 표를 찾을 수 없다"
    missing = []
    for ref in re.findall(r"`([\w./]+\.py)(?:::[\w:]+)?`", tbl.group(1)):
        if not ((ROOT / "tests" / ref).exists() or (ETL / ref).exists()
                or (ROOT / ref).exists()):
            missing.append(ref)
    assert not missing, f"강제자로 적혔는데 없는 파일: {missing}"


def test_open_work_lives_only_in_plan():
    """
    ★ 문서 셋은 병렬 축이 아니라 한 항목의 **생애주기**다.

        PLAN(미래)  →  도래  →  MASTER(현재)  →  회고  →  DECISIONS(과거)

    한 항목은 한 문서에만 산다. 두 곳에 있으면 생애주기 단계가 둘인 셈이고,
    한쪽만 고치는 날이 온다. 2026-08-18 에 실제로 그랬다 — 08-17~18 에 끝난
    두 항목(ngii1k pipeline 편입 · streetlight ingest kind)이 MASTER §7 에
    남은 일로 그대로 남아 있었다.

    그래서 MASTER 에는 남은 일 **목록**을 두지 않는다. §7 은 "현재 산출물의
    한계"(알려진 근사 · 미검증)만 적는다. 그것은 남은 일이 아니라 현재 상태다.
    """
    m = (ROOT / "docs/MASTER.md").read_text(encoding="utf-8")
    plan = (ROOT / "docs/PLAN.md").read_text(encoding="utf-8")

    assert not re.search(r"^##+\s*\d*\.?\s*남은 일\s*$", m, re.M), (
        "MASTER 에 '남은 일' 절이 있다 — 정본은 PLAN §1 이다.\n"
        "  MASTER 는 현재 무엇이 어떤 값인지만 적는다.")
    assert re.search(r"^#{1,2}\s*1\.\s*남은 일\s*$", plan, re.M), (
        "PLAN §1 남은 일이 사라졌다 — 남은 일의 정본이 없어졌다")


def test_finished_work_is_not_listed_as_open():
    """
    ★ 끝난 일이 PLAN 에 남아 있으면 다음 사람이 이미 있는 것을 또 만든다.

    코드를 근거로 판정한다. `docnum_check` 는 판정 숫자만 보므로 이런
    어긋남을 못 잡는다.
    """
    ing = (ETL / "ingest.py").read_text(encoding="utf-8")
    plan = (ROOT / "docs/PLAN.md").read_text(encoding="utf-8")
    sec = re.search(r"#{1,2}\s*1\.\s*남은 일(.*?)\n#{1,2}\s", plan, re.S)
    assert sec, "PLAN §1 을 찾을 수 없다"
    sec = sec.group(1)

    if '"shp_dir"' in ing:
        assert "pipeline STEPS 에 편입" not in sec, (
            "ingest 가 이미 ngii1k 를 만드는데 PLAN §1 에 남은 일로 적혀 있다")
    if 'kind in ("csv_points", "csv_point")' in ing:
        assert "streetlight ingest kind" not in sec, (
            "ingest 가 이미 csv_points 를 분기하는데 PLAN §1 에 남아 있다")


# ── 문서 ↔ 저장소 동기화 ───────────────────────────────────────
def test_no_fifth_doc():
    """
    제품 요구(PRD)와 실행 정본(PLAN·MASTER·DECISIONS)을 허용한다.

    2026-09-08 사용자가 PRD 생성을 명시해 제품 요구 정본을 추가했다.
    대외 기획서와 사용자 전달 outputs는 별도 산출물이며 중복 규약을 만들지 않는다.
    함수 이름은 기존 참조와 호환되도록 유지한다.
    """
    # ★ 2026-08-31. 종전에는 `docs/*.md` 만 셌다(비재귀). 아래 저장소 전수
    #   검사는 skip_dir 에 "docs" 가 있어 docs/ 를 통째로 건너뛴다. 그래서
    #   `docs/_patch/` 가 두 검사 **사이로** 빠져나가 규칙 밖에서 살았다 —
    #   PLAN 에 이미 흡수된 사본 셋이 남았고, 그중 #31 · #34 는 PLAN 이
    #   2026-08-26 에 기각·정정한 옛 판정을 그대로 들고 있었다.
    #   한 항목이 두 곳에 있으면 한쪽만 고치는 날이 온다 — 그날이 왔다.
    #   `glob` → `rglob` 으로 하위 폴더까지 본다.
    # 2026-09-22 사용자 요청: ROI_PROGRESS는 개발 이어쓰기 기록이다.
    # 제품·계약 정본 네 문서는 그대로 두고 이 기록 파일만 별도로 허용한다.
    canonical = {"MASTER.md", "PLAN.md", "DECISIONS.md", "PRD.md"}
    # 2026-10-24 사용자 결정: CONNECT는 파트 연결 주소·ID·기본값 한 장이다(DECISIONS §344).
    allowed = canonical | {"ROI_PROGRESS.md", "CONNECT.md"}
    extra = sorted(str(p.relative_to(ROOT)) for p in (ROOT / "docs").rglob("*.md")
                   if p.name not in allowed or p.parent != ROOT / "docs")
    assert not extra, (
        f"허용 정본 밖 문서: {extra}\n"
        "  PRD(제품 요구) · MASTER(현재) · PLAN(실행) · DECISIONS(결정) 중\n"
        "  어디의 절인지 정해서 옮겨라.\n"
        "  이미 흡수했다면 사본을 지워라 — 남겨두면 둘이 갈라진다.")

    # ★ 2026-08-23. 종전에는 `docs/` 만 셌다. 그래서 `data/raw/README.md`
    #   (그라운드 룰 · 계층 · 백업 · 인벤토리 · 라이선스 227줄)와
    #   `MIGRATION-2026-08-21.md`(인수인계 223줄)가 규칙 밖에서 살았고,
    #   둘 다 MASTER 와 어긋난 채 낡아 있었다. 규칙이 보는 곳이 좁으면
    #   문서는 그 밖에서 자란다.
    #
    #   저장소 어디에 있든 **규약을 서술하는 md** 는 정본 목록 안에 있어야 한다.
    #   아래는 그 성격이 아닌 것들이다.
    ok = {
        "README.md",                    # 저장소 첫 인상. 정본을 가리킨다
        "AGENTS.md",                    # 공통 에이전트 실행 안내. 제품 규약 정본이 아니다
        "CLAUDE.md",                    # AGENTS.md를 읽는 Claude Code 연결 파일
        "web/README.md",                # UI 담당용 실행 안내
        "infra/s3-test/README.md",      # 비공개 시험 S3 설치·실행·정리 안내
        "infra/api/README.md",          # 공통 API·DB·Docker·EC2 실행 안내
        "scene3d/README.md",            # 3D 편집·시연·촬영 실행 안내
        "infra/dev-deploy/README.md",   # 기존 EC2 자동 배포 설치·실행·중지 안내
        "src/firelane/README.md",       # 대장 작성법 · kind 표
        # README를 짧게 줄이며 옮긴 개발자용 상세 기록. 각 README가 가리킨다
        "web/DETAILS.md", "scene3d/DETAILS.md", "infra/api/DETAILS.md",
        "infra/dev-deploy/DETAILS.md", "infra/s3-test/DETAILS.md", "src/firelane/DETAILS.md",
        "data/field/fieldsheet.md",     # 야장. 들고 나가는 종이다
        # 관리카드 전사·제원 출처 참고자료다. 판정 규약 정본이 아니다(DECISIONS §269).
        "data/field/fire_vehicle_cards_README.md",
        # 보유 현황 CSV의 출처·공공누리 4유형 표기 조건·차종 대응 근거다. 판정 규약 정본이 아니다.
        "data/field/fire_fleet_README.md",
        # ★ 2026-08-27. 규약을 서술하는 문서가 아니라 **양식**이다.
        #   GitHub 이 PR 화면에 자동으로 채워 넣는 폼이고, 내용의 정본은
        #   MASTER §12 다. 강제자는 tools/pr_body_check.py 가 따로 든다.
        ".github/pull_request_template.md",
        # 2026-10-25 사용자 결정: 실험 기록 agent. 규약 정본이 아니라 Claude Code가 호출하는
        #   실행 절차다. 기록 형식의 정본은 이슈 #350·07 §5이고 이 파일은 그 절차를 옮긴 것이다.
        ".claude/agents/experiment-recorder.md",
        # 2026-11-05 사용자 요청: 화면 실행·확인 스킬. 규약 정본이 아니라 실행 절차이며
        #   명령의 정본은 web/·scene3d/·infra/api README다.
        ".claude/skills/firelane-web-check/SKILL.md",
        # 2026-11-05 사용자 요청: 화면 디자인 기준 스킬. 판정 색·상태 표시의 정본은
        #   06 §2.2·src/firelane/segments.py이고 이 파일은 그 기준을 지키는 작업 절차다.
        ".claude/skills/firelane-ui-design/SKILL.md",
    }
    # ★ 백업·캐시는 저장소 내용이 아니다. `.gitignore` 가 이미 빼는 것들이고
    #   여기서도 같은 선을 긋는다 — 안 그러면 배포 스크립트가 만든
    #   `_backup_*` 안의 옛 문서를 "다섯 번째 문서" 로 잡는다(실제로 겪었다).
    skip_dir = {".git", "node_modules", ".venv", ".work", ".pytest_cache",
                ".ruff_cache", "__pycache__", "docs", "baseline", "outputs", ".review"}
    stray = sorted(
        q.relative_to(ROOT).as_posix() for q in ROOT.rglob("*.md")
        if not any(part in skip_dir or part.startswith("_backup_")
                   for part in q.parts)
        and q.relative_to(ROOT).as_posix() not in ok
        # 이슈 #350의 experiment-recorder가 요구하는 실험 입력 기록이다.
        # 실험 폴더의 다른 문서나 하위 폴더까지 허용하지 않는다.
        and not re.fullmatch(
            r"data/field/experiments/EXP-[0-9]{8}-[0-9]{2}/inputs\.md",
            q.relative_to(ROOT).as_posix(),
        ))
    assert not stray, (
        f"정본 목록 밖에서 자란 문서: {stray}\n"
        "  PRD · MASTER · PLAN · DECISIONS 중 적절한 정본으로 통합하라.\n"
        "  실행 안내라면 README 로 올린다.")


@pytest.mark.parametrize("path, allowed", [
    ("data/field/experiments/EXP-20261026-01/inputs.md", True),
    ("data/field/experiments/report.md", False),
    ("data/field/experiments/EXP-20261026-01/notes.md", False),
    ("data/field/experiments/EXP-20261026-01/nested/inputs.md", False),
    ("data/field/experiments/EXP-20261026-1/inputs.md", False),
    ("data/other/EXP-20261026-01/inputs.md", False),
])
def test_experiment_inputs_do_not_allow_extra_documents(tmp_path, monkeypatch, path, allowed):
    monkeypatch.setitem(globals(), "ROOT", tmp_path)
    document = tmp_path / path
    document.parent.mkdir(parents=True)
    document.write_text("실험 입력 기록\n", encoding="utf-8")
    if allowed:
        test_no_fifth_doc()
    else:
        with pytest.raises(AssertionError, match="정본 목록 밖"):
            test_no_fifth_doc()


def _master_structure_code() -> str:
    """MASTER §5-4와 알파벳 하위 절에 나눈 구조 블록을 모두 읽는다."""
    text = (ROOT / "docs/MASTER.md").read_text(encoding="utf-8")
    section = re.search(
        r"^### 5-4\. 저장소 구조\s*\n(.*?)(?=^### 5-5\. |^## 6\. |\Z)",
        text, re.M | re.S)
    assert section, "MASTER §5-4 구조 절을 찾을 수 없다"
    blocks = re.findall(r"```[^\n]*\n(.*?)```", section.group(1), re.S)
    assert blocks, "MASTER §5-4 구조 블록을 찾을 수 없다"
    return "\n".join(blocks)


def test_readme_structure_lists_real_files():
    """
    ★ MASTER 의 구조 목록이 실재하는 파일을 가리켜야 한다.

    2026-08-18 리팩으로 `seg/` 6모듈이 생기고 `tools/*_2026*.py` 8개가
    사라졌는데 README 는 옛 구조를 그대로 적고 있었다. 다음 사람이
    1,168줄짜리 `segments.py` 를 찾다가 429줄을 보고 "뭐가 사라졌지" 한다.
    """
    structure = _master_structure_code()

    missing = []
    names = {p.name for p in ROOT.rglob("*.py")
             if p.is_file() and "__pycache__" not in p.parts}
    for line in structure.splitlines():
        name = line.strip().split()[0] if line.strip() else ""
        if not name.endswith(".py"):
            continue
        if "*" in name:                      # 글롭 표기는 건너뛴다
            continue
        if name.split("/")[-1] not in names:
            missing.append(name)
    assert not missing, f"MASTER §5-4에 적혔는데 없는 파일: {missing}"


def test_readme_lists_the_seg_modules():
    """`seg/` 계산 모듈은 상세 구조를 옮긴 MASTER에서도 빠지면 안 된다."""
    structure = _master_structure_code()
    for mod in ("params.py", "graph.py", "width.py", "geom.py",
                "roadname.py", "report.py"):
        assert mod in structure, f"MASTER §5-4 구조에 seg/{mod} 가 없다"


def test_open_questions_live_in_plan_not_master():
    """
    ★ 같은 미결정이 두 문서에 있으면 한쪽만 고치게 된다.

    그래프 방향성과 회전 반경(내륜차)은 `PLAN §4-6` 이 정본이다.
    MASTER 는 현재 상태를 적는 문서이므로 미결정 선택지를 나열하지 않는다.
    """
    m = (ROOT / "docs/MASTER.md").read_text(encoding="utf-8")
    plan = (ROOT / "docs/PLAN.md").read_text(encoding="utf-8")
    assert "그래프 방향성" in plan, "PLAN 에서 그래프 방향성 미결정이 사라졌다"

    # MASTER 가 언급하는 것 자체는 옳다 — D-XX 대장은 MASTER 에 있다.
    # 다만 **선택지를 나열하지 말고 PLAN 을 가리켜야** 한다. 나열하면
    # 두 문서에 같은 내용이 살고, 한쪽만 고치는 날이 온다.
    for line in m.splitlines():
        if "그래프 방향성" not in line:
            continue
        assert "PLAN" in line, (
            f"MASTER 가 미결정을 정본 참조 없이 적었다:\n    {line.strip()}\n"
            "  선택지는 PLAN §4-6 에만 둔다. MASTER 는 가리키기만 한다.")


def test_every_doc_declares_the_same_lifecycle():
    """
    ★ 문서 축 설명이 세 곳에 흩어져 있다. 셋이 같은 말을 해야 한다.

    2026-08-18, 이 규칙을 도입하면서 README 와 MASTER 는 갱신했는데
    PLAN 머리의 문서표만 옛 3축(DECISIONS 없음)으로 남았다. 테스트 154개가
    전부 통과했다 — `test_no_fifth_doc` 은 문서 **개수**만 세고, 각 문서가
    자기 축을 옳게 적었는지는 아무도 안 봤기 때문이다.

    설명이 여러 곳에 사는 것 자체가 냄새다. 없앨 수 없다면(README 는 첫 인상,
    PLAN 머리는 그 문서를 여는 사람의 첫 화면) 최소한 어긋남은 잡는다.
    """
    for rel in ("README.md", "docs/PLAN.md", "docs/MASTER.md"):
        txt = (ROOT / rel).read_text(encoding="utf-8")
        if "docs/PLAN.md" not in txt and "PLAN.md" not in txt:
            continue
        # 문서 축을 설명하는 문서라면 셋을 다 언급해야 한다
        if "MASTER" in txt and "PLAN" in txt and "문서" in txt:
            assert "DECISIONS" in txt, (
                f"{rel} 이 문서 축을 설명하면서 DECISIONS 를 빠뜨렸다 — "
                "옛 3축 표가 남아 있다")


_AXIS = re.compile(
    r"\|\s*\[?\**`?(docs/(?:MASTER|PLAN|DECISIONS)\.md)`?\**\]?[^|]*\|"
    r"\s*\**([^|*]+?)\**\s*\|\s*([^|]+?)\s*\|")


def _axis(rel: str) -> dict[str, tuple[str, str]]:
    """문서 축 표를 {문서: (시제, 담는 것)} 로. 강조·링크·꼬리말은 벗긴다."""
    txt = (ROOT / rel).read_text(encoding="utf-8")
    out: dict[str, tuple[str, str]] = {}
    for doc, tense, what in _AXIS.findall(txt):
        w = re.sub(r"\s*\(이 문서\)", "", what.replace("*", "").replace("`", ""))
        out.setdefault(doc, (tense.strip(), w.strip()))
    return out


def test_doc_axis_tables_are_consistent():
    """문서 축 표는 여러 곳에 살더라도 같은 내용을 유지한다."""
    have = {rel: _axis(rel) for rel in
            ("README.md", "docs/PLAN.md", "docs/MASTER.md")}
    base_rel = "docs/MASTER.md"
    base = have[base_rel]
    assert base, "MASTER 에 문서 축 표가 없다"
    bad = []
    for rel, tbl in have.items():
        if rel == base_rel or not tbl:
            continue
        for doc, row in tbl.items():
            if doc in base and base[doc] != row:
                bad.append(f"  {rel}  {doc}\n"
                           f"    이 문서 {row}\n    MASTER  {base[doc]}")
    assert not bad, (
        "문서 축 표가 곳마다 다르다 — 정본은 MASTER 머리의 표다.\n"
        + "\n".join(bad))


# ── 문서 형식 (2026-08-18) ────────────────────────────────────
def _body_lines(rel: str) -> list[tuple[int, str]]:
    """코드블록 밖의 줄만. ``` 안의 `## 작업` 은 셸 주석이지 절이 아니다."""
    out, fence = [], False
    for i, s in enumerate((ROOT / rel).read_text(encoding="utf-8").splitlines(), 1):
        if s.lstrip().startswith("```"):
            fence = not fence
            continue
        if not fence:
            out.append((i, s))
    return out


def test_master_headings_are_numbered():
    """
    ★ 번호 없는 절은 외부에서 인용할 수 없다.

    MASTER 는 46회 인용되는 문서인데 2026-08-18 까지 번호 없는 `##` 절이
    11개였다(`## 순서` · `## 확인` · `## raw` …). 같은 제목이 여러 곳에
    있어 "MASTER 의 순서 절"이 어디를 가리키는지 정해지지 않았다.

    §0 서술 규약이 이것을 정한다. 이 테스트가 지킨다.
    """
    bad = [f"{rel}:{no}  {s}"
           for rel in ("docs/MASTER.md",)
           for no, s in _body_lines(rel)
           if s.startswith("## ") and not s[3:4].isdigit()]
    assert not bad, ("번호 없는 절:\n  " + "\n  ".join(bad) +
                     "\n  §0 서술 규약 — 모든 절에 번호를 붙인다.")


def test_master_has_one_h1():
    """
    ★ 문서 제목만 `#`. 절은 `##`.

    2026-08-18 까지 §1~§9 는 `##`, §10~§18 은 `#` 이었다. 목차 도구와
    앵커 검사가 두 층위를 다르게 읽는다. `docnum_check` 의 이력 절
    앵커도 이 수준에 의존한다.
    """
    h1 = [s for _, s in _body_lines("docs/MASTER.md") if s.startswith("# ")]
    assert len(h1) == 1, f"h1 이 {len(h1)}개다: {h1}"


def test_master_is_not_a_letter():
    """
    ★ MASTER 는 특정 사람에게 보내는 편지가 아니다.

    2026-08-18 까지 §11 은 경어체였고 사과문(`어제 충돌은 제 잘못입니다`)과
    개인 호칭이 들어 있었다. 문서가 작업 로그에서 승격되며 문체를 안 바꾼
    결과다. 회고와 사과는 DECISIONS 소관이다(R14).
    """
    body = "\n".join(s for _, s in _body_lines("docs/MASTER.md"))
    hits = [w for w in ("습니다", "합니다", "제 잘못", "드립니다") if w in body]
    assert not hits, (f"경어·사과 표현이 남아 있다: {hits}\n"
                      "  §0 서술 규약 — 평어체 3인칭.")


def test_plan_headings_are_numbered_and_unique():
    """
    ★ 같은 번호가 두 곳을 가리키면 인용이 성립하지 않는다.

    2026-08-18 까지 PLAN 에는 `# 13. 2026-08-12 추가` 와
    `# 13. 2026-08-13 신규 미결` 이 함께 있었고 §13-1~13-5 가 두 벌이었다.
    날짜를 절 제목으로 쓴 결과다 — 그날 나온 것을 그날 절로 만들면
    번호가 날짜만큼 늘어난다. 절은 주제로 나누고 날짜는 본문에 적는다.

    `## 7-5. 호모그래피 기준점 실측` 은 통째로 두 벌이었다. 삽입 스크립트가
    멱등하지 않아 두 번 들어갔고, 앵커 검사는 앵커가 하나라 통과했다.
    """
    import re
    seen, dup, unnum, fence = {}, [], [], False
    for no, s in enumerate(
            (ROOT / "docs/PLAN.md").read_text(encoding="utf-8").splitlines(), 1):
        if s.lstrip().startswith("```"):
            fence = not fence
            continue
        if fence:
            continue
        if s.startswith("## ") and not s[3:4].isdigit():
            unnum.append(f"{no} {s}")
        m = re.match(r"^#{2,3} ([\d-]+)\.", s)
        if not m:
            continue
        if m.group(1) in seen:
            dup.append(f"§{m.group(1)}  {no} 과 {seen[m.group(1)]}")
        seen[m.group(1)] = no
    assert not dup, "중복 절 번호:\n  " + "\n  ".join(dup)
    assert not unnum, "번호 없는 절:\n  " + "\n  ".join(unnum)


def test_publish_writes_its_own_manifest():
    """web/data 계보를 publish 가 직접 쓴다. 사람이 기억할 일이 아니다.

    ★ 2026-08-22. 종전에는 tools/web_manifest.py 를 따로 돌려야 했고
      아무도 안 돌렸다. CI 가 main 에서만 도는 바람에 2주 동안 몰랐고,
      gis 로 켜자마자 바로 잡혔다. §5-5(ingest.py 직접 호출 시 계보가
      빠져 다음 실행이 교착)와 같은 계열이다 — **순서를 사람이 기억해야
      하는 구조는 언젠가 반드시 어긋난다.**

    ingest 가 processed/_manifest.json 을 쓰듯, publish 가 web/data/
    _manifest.json 을 쓴다. 그리고 Step 선언의 writes 에 그것이 있어야
    계보 검사가 관리한다.
    """
    src = (ROOT / "src" / "firelane" / "publish_web.py").read_text(encoding="utf-8")
    assert "webmanifest.write()" in src, (
        "publish_web.py 가 web/data 계보를 쓰지 않는다.\n"
        "  사람이 tools/web_manifest.py 를 기억해서 돌리는 구조로 되돌리지 마라.")

    pipe = (ROOT / "src" / "firelane" / "pipeline.py").read_text(encoding="utf-8")
    assert 'WEB / "_manifest.json"' in pipe, (
        "pipeline 의 publish Step writes 에 web/data/_manifest.json 이 없다.\n"
        "  선언에 없으면 계보 검사가 이 산출물을 관리하지 않는다.")


def test_web_manifest_is_cwd_independent():
    """계보 도구가 cwd 에 의존하면 안 된다.

    ★ 종전 tools/web_manifest.py 는 `WEB = Path("web/data")` 였다.
      저장소 루트에서만 동작했고, 그것이 이 도구를 파이프라인에 넣지
      못한 이유 중 하나였다. paths 를 쓴다.
    """
    import re
    src = (ROOT / "src" / "firelane" / "webmanifest.py").read_text(encoding="utf-8")
    assert "from firelane.paths import" in src, "webmanifest 가 paths 를 안 쓴다"

    # ★ 주석·독스트링을 뺀다. 이 규칙을 왜 만들었는지 설명하려면 옛 코드를
    #   인용해야 하는데, 그것까지 잡으면 자기 문서를 자기가 막는다.
    #   (2026-08-22 에 실제로 걸렸다. seg_no 검사 때와 같은 실수다)
    code = re.sub(r'"""[\s\S]*?"""', "", src)
    code = re.sub(r"^\s*#.*$", "", code, flags=re.M)

    for bad in ('Path("web/data")', "Path('web/data')",
                'Path("data/processed")', "Path('data/processed')"):
        assert bad not in code, f"cwd 상대경로가 되살아났다: {bad}"


def test_web_manifest_fingerprints_committed_lf_bytes():
    """Windows 작업 트리와 새 checkout의 지문이 같아야 한다.

    Git은 ``text eol=lf`` 파일을 커밋할 때 CRLF를 LF로 정규화한다. 작업
    트리 원본을 그대로 해시하면 Windows에서는 통과하고 CI checkout에서는
    실패하는 매니페스트가 만들어진다.
    """
    from firelane.webmanifest import normalize_committed_bytes

    crlf = b'{\r\n  "value": 1\r\n}'
    lf = b'{\n  "value": 1\n}'

    assert normalize_committed_bytes(crlf, ".json") == lf
    assert normalize_committed_bytes(crlf, ".png") == crlf


def test_web_manifest_checks_processed_source_hashes():
    """웹 파일이 같아도 처리 원본이 바뀌면 계보 검사는 실패해야 한다."""
    from firelane.webmanifest import manifest_differences

    old = {
        "source": {"_manifest.json": {"sha256": "old", "bytes": 10}},
        "files": {},
        "tiles_digest": "tiles",
    }
    new = {
        "source": {"_manifest.json": {"sha256": "new", "bytes": 10}},
        "files": {},
        "tiles_digest": "tiles",
    }

    assert manifest_differences(old, new) == ["원본 변경됨  _manifest.json"]


def test_paths_match_layer_table():
    """paths.py 의 계층 경로가 MASTER §18-1 표와 같은가.

    ★ 2026-08-23. paths.FIELD 가 `(DATA / "field") if DATA else ...` 였다.
      MASTER §18-1 표는 `data/field/` 라고 적어놨고, §6-2 는
      FIRE_LANE_DATA 가 **raw 2.2GB 를 저장소 밖에 두려는 것**이라고
      적어놨다. field 는 CSV 세 개에 수십 KB 이고 UI 담당·심사위원이
      clone 만으로 봐야 하는 자료다.

      그런데 그 정의를 **쓰는 곳이 한 곳도 없었다.** sample_design.py 는
      자기 파일에 ROOT/"data"/"field" 를 따로 두고 있었고 그쪽이 맞았다.
      아무도 안 쓰는 정의가 조용히 문서를 어기고 있었고, 쓰기 시작하는
      순간 FIRE_LANE_DATA 가 설정된 기계에서 야장이 SSD 로 이사했을 것이다.

    ★ 검사 대상은 "환경변수를 타는가" 다. raw·norm·quarantine 은 타야 하고
      field·processed 는 타면 안 된다.
    """
    src = (ROOT / "src" / "firelane" / "paths.py").read_text(encoding="utf-8")

    import re
    code = re.sub(r'"""[\s\S]*?"""', "", src)
    code = re.sub(r"^\s*#.*$", "", code, flags=re.M)

    for name, why in (
        ("FIELD", "실측 원자료는 저장소 안이 정본이다 (MASTER §18-1)"),
        ("PROCESSED", "재생성 가능하고 drvfs I/O 가 느리다"),
    ):
        m = re.search(rf"^{name}\s*=\s*(.+)$", code, re.M)
        assert m, f"paths.py 에 {name} 정의가 없다"
        assert "DATA" not in m.group(1), (
            f"{name} 이 FIRE_LANE_DATA 를 탄다 — {why}\n"
            f"  {m.group(0).strip()}")

    for name in ("RAW", "NORM", "QUARANTINE"):
        m = re.search(rf"^{name}\s*=\s*(.+)$", code, re.M)
        assert m and ("DATA" in m.group(1) or "_legacy_raw" in m.group(1)), (
            f"{name} 이 FIRE_LANE_DATA 를 타지 않는다. "
            "저장소 밖에 둘 수 있어야 한다 (MASTER §6-2)")
