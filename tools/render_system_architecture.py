"""Render the target architecture SVG described in outputs/05.

Run: python tools/render_system_architecture.py [--check]
The SVG is the editable deliverable; export it to PNG with an SVG renderer.
This diagram describes a design, not a deployment or performance result.

IN    Embedded layout, manually aligned with outputs/05 and PRD section 5.5
OUT   outputs/system-architecture.svg
PARAM --check (generated SVG equality only; does not verify implementation)
"""
from __future__ import annotations

import html
import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
OUTPUT = ROOT / "outputs/system-architecture.svg"
INK = "#18374a"
MUTED = "#526879"
TEAL = "#007f82"
BLUE = "#2869b5"
PURPLE = "#7550a8"
GOLD = "#9a6a16"


def render() -> str:
    parts = ['<svg xmlns="http://www.w3.org/2000/svg" width="1800" height="1740" '
             'viewBox="0 0 1800 1740" font-family="Malgun Gothic, Noto Sans CJK KR, sans-serif">',
             '<title>FireLane 목표 시스템 아키텍처와 현재 구현 상태</title>',
             '<desc>2026-10-08 목표 설계. 2026-11-10 DaCUP 선택 제외만 갱신. Docker Compose와 Terraform의 역할, '
             '독립된 가상·현실 폭 KPI 및 현재 구현 상태. 배포 완료 그림이 아니다.</desc>',
             '<defs><marker id="arrow" markerWidth="9" markerHeight="9" refX="8" '
             'refY="4.5" orient="auto-start-reverse"><path d="M0,0 L9,4.5 L0,9" '
             'fill="#007f82"/></marker></defs>',
             '<rect width="1800" height="1740" fill="#f4f7fb"/>']

    def rect(x, y, w, h, fill="white", stroke="#cbd9e4", dash=False, radius=13):
        assert 0 <= x < x + w <= 1800 and 0 <= y < y + h <= 1740
        dashed = ' stroke-dasharray="9 6"' if dash else ""
        parts.append(f'<rect x="{x}" y="{y}" width="{w}" height="{h}" rx="{radius}" '
                     f'fill="{fill}" stroke="{stroke}" stroke-width="2"{dashed}/>')

    def text(x, y, value, size=22, color=INK, bold=False):
        assert 0 <= x <= 1800 and 0 <= y <= 1740
        weight = ' font-weight="700"' if bold else ""
        parts.append(f'<text x="{x}" y="{y}" font-size="{size}" fill="{color}"{weight}>'
                     f'{html.escape(value)}</text>')

    def lines(x, y, values, size=22, color=MUTED, step=33):
        for index, value in enumerate(values):
            text(x, y + index * step, value, size, color)

    def card(x, y, w, h, title, values, color=TEAL):
        rect(x, y, w, h)
        parts.append(f'<path d="M{x + 2},{y + 15} V{y + h - 15}" stroke="{color}" stroke-width="5"/>')
        text(x + 18, y + 36, title, 25, color, True)
        lines(x + 18, y + 74, values)

    def arrow(points, both=False):
        start = ' marker-start="url(#arrow)"' if both else ""
        parts.append(f'<polyline points="{points}" fill="none" stroke="{TEAL}" '
                     f'stroke-width="3" marker-end="url(#arrow)"{start}/>')

    text(42, 58, "FireLane 시스템 아키텍처", 42, bold=True)
    text(42, 99, "2026-10-08 목표 설계  |  사진 분석 → 도로 상태 → 경로 추천·검토 → 3D 검증", 24, MUTED)
    rect(1335, 30, 425, 53, "#fff3d9", "#eed5a5")
    text(1355, 65, "설계안 · 구현/배포 완료 아님", 24, GOLD, True)
    text(44, 146, "01  목표 서비스의 데이터 흐름", 28, bold=True)
    text(1145, 146, "실선 = 데이터 전달  /  점선 = 배포 관리 범위", 22, MUTED)

    rect(40, 176, 360, 674, "#eaf2fc")
    text(62, 219, "사용자 브라우저", 26, BLUE, True)
    card(62, 268, 316, 151, "GIS 관제 화면", ["출발·목적지·차량 선택", "경로·사진 근거·사람 검토"], BLUE)
    card(62, 467, 316, 151, "3D 실험 화면", ["Three.js · 브라우저 렌더링", "가상 촬영·장애물·경로 검증"], BLUE)
    card(62, 666, 316, 151, "현실 사진 · 입력 자료", ["사진·도로 ID·촬영 정보", "GIS 가공 데이터는 별도 제공"], BLUE)

    rect(465, 176, 840, 674, "#e9f6f3", TEAL)
    text(488, 219, "AWS 클라우드 · 서버와 비공개 저장소", 26, TEAL, True)
    parts.append('<path d="M480,247 H1291 V599 H883 V831 H480 Z" fill="none" '
                 'stroke="#007f82" stroke-width="2" stroke-dasharray="9 6"/>')
    card(490, 268, 790, 104, "EC2 1대 · 웹 제공 · HTTPS 진입점", ["Compose: 웹·API·DB / GIS·3D 파일 제공 / API 요청 전달"])
    card(490, 436, 790, 143, "공통 API  /api/v1", ["사진 등록·분석 작업·결과 조회 → 도로/차량 상태 → 경로 계산",
                                                    "관제 선택·사람 판단·버전·실패 사유·권한·중복 요청"])
    card(490, 664, 375, 153, "PostgreSQL", ["20개 테이블 · 관계·상태·이력", "영속 볼륨 + 별도 백업"])
    card(900, 664, 380, 153, "비공개 S3 · AWS 별도 자원", ["사진·마스크·근거·실험 파일", "DB에는 object key·버전 참조"])
    text(491, 635, "EC2 내부 · 영속 DB", 20, MUTED)
    text(901, 635, "EC2 밖 · S3 저장소", 20, MUTED)

    rect(1370, 176, 390, 674, "#f2ecf9")
    text(1391, 219, "AI 작업자 · 배치 위치 미정", 25, PURPLE, True)
    card(1390, 268, 350, 104, "기존 사전학습 모델", ["SegFormer 추론 · 추가 학습 없음"], PURPLE)
    card(1390, 436, 350, 143, "분할 · 통행폭 추정", ["ROI·GIS 기준폭·차량 제원", "원본 폭·차감 후 폭·근거 제출"], PURPLE)
    lines(1392, 640, ["같은 서버 / 별도 서버 / 팀 PC", "시간·메모리·비용 측정 후 결정", "팀 PC는 먼저 HTTPS로 접속", "정답 폭은 AI 입력에서 분리", "DaCUP 선택 제외 · 11/10 결정"], 21, MUTED, 34)

    arrow("490,310 378,310")
    text(405, 296, "웹", 19, TEAL)
    arrow("378,385 433,385 433,479 490,479", True)
    arrow("378,542 433,542 433,537 490,537")
    arrow("378,739 447,739 447,560 490,560")
    arrow("884,372 884,436")
    arrow("677,579 677,664", True)
    arrow("1088,579 1088,664", True)
    arrow("1280,512 1390,512", True)
    text(1300, 485, "작업·결과", 19, TEAL)
    arrow("1565,372 1565,436")

    text(44, 903, "02  Docker 실행부터 Terraform 관리까지", 28, bold=True)
    rect(40, 927, 1720, 181, "#fffaf0", "#dfc68e", True)
    card(62, 948, 507, 136, "1  로컬 Compose 검증", ["웹·API·DB 컨테이너 + 영속 저장", "사진 1장부터 GIS 결과까지 연결"], GOLD)
    card(635, 948, 507, 136, "2  Terraform으로 기반 정의", ["EC2·네트워크·보안 그룹·S3·IAM", "plan 검토 → 자원 적용 · 상태 관리"], GOLD)
    card(1208, 948, 528, 136, "3  서버 Compose 배포·검증", ["프로그램 실행·TLS·권한·로그", "재시작·실패·백업·복구·시간 확인"], GOLD)
    arrow("569,1017 635,1017")
    arrow("1142,1017 1208,1017")
    text(62, 1142, "수동 배포를 먼저 했다면 기존 자원을 Terraform에 연결한다. 자원 관리와 앱 배포는 별도이며 새 DB·버킷으로 초기화하지 않는다.", 21, MUTED)

    text(44, 1202, "03  독립 검증 목표 · 실제 달성 여부는 아직 미검증", 28, bold=True)
    card(40, 1227, 555, 156, "가상환경 폭 일치율 ≥95%", ["가상 이미지의 차감 전 AI 폭 ↔ 독립 정답", "사진별 상대오차 일치율의 산술평균"], BLUE)
    card(622, 1227, 555, 156, "현실 사진 폭 일치율 ≥95%", ["차감 전 AI 폭 ↔ 같은 위치·배치의 실측", "가상 결과와 합산하지 않고 별도 집계"], BLUE)
    card(1204, 1227, 556, 156, "3D 경로 성공률 ≥95%", ["성공 기준·시나리오·반복 횟수는 미정", "GIS 결과 표시까지 실행별 5초 이내"], BLUE)
    text(61, 1420, "30cm = GIS 노랑의 잔여 여유 0~0.3m  |  폭 허용오차가 아님  |  AI 폭의 단회 차감 0.3m와 별도 기준", 23, GOLD, True)

    text(44, 1478, "04  현재 구현 상태 · 저장소 코드 기준", 28, bold=True)
    card(40, 1504, 555, 166, "현재 · 부분 구현", ["정적 GIS·로컬 사진 분석·조건부 폭 계약", "3D 장면·편집·GCTV 표시", "기존 Compose: web / etl"], BLUE)
    card(622, 1504, 555, 166, "목표 · 추가 구현 필요", ["공통 API·PostgreSQL/S3·사람 판단 이력", "3D 촬영 → AI → 경로·검증 집계", "새 Compose·Terraform (.tf 파일 없음)"], TEAL)
    card(1204, 1504, 556, 166, "후속 · 이번 완료선 밖", ["실제 CCTV 수신·ROI 변화 감지", "T맵 비교 주행·발표용 내비 앱", "실제 차량 주행 안내·복수 경로 비교"], PURPLE)
    text(43, 1713, "정본: PRD §5.5 · outputs/03·05·07·09  |  기존 기능을 목표 배포·현장 검증 완료로 승계하지 않음", 20, MUTED)
    parts.append("</svg>\n")
    return "\n".join(parts)


if __name__ == "__main__":
    result = render()
    if "--check" in sys.argv:
        if not OUTPUT.exists() or OUTPUT.read_text(encoding="utf-8") != result:
            raise SystemExit("architecture SVG differs; regenerate it")
        print("architecture SVG is current")
    else:
        OUTPUT.write_text(result, encoding="utf-8", newline="\n")
        print(OUTPUT)
