/* Fire-Lane · 출발 · 도착 말풍선 핀
   ────────────────────────────────────────────────────────────
   ★ 왜 캔버스로 굽나. 종전에는 지면에 퍼지는 물결 + 글자였는데,
     물결이 상가 상호를 덮어 읽을 수 없게 만들었다(2026-09-15 지적).
     말풍선은 면적이 고정이라 가리는 범위가 예측 가능하고, 꼬리가
     정확히 한 점을 가리켜 "어디" 가 흐려지지 않는다.

   ★ icons/ 의 다른 파일과 같은 규약이다 — 순수 함수. map 도 CONFIG 도
     모른다. 캔버스만 만들어 돌려주고 굽는 것은 부르는 쪽이 한다.
   ★ 2026-09-15. 가로로 넓은 말풍선에서 **지도 핀**으로 바꿨다. 종전 것은
     폭 60 · 높이 42(CSS)라 눌린 알약처럼 보였고, 무엇보다 가로로 넓어
     양옆 상호를 두 개씩 덮었다. 핀은 세로가 길어 덮는 폭이 절반이다.
   ★ 머리는 원, 몸은 그 원에 **접하는** 두 직선이다. 접선으로 잇지 않고
     적당히 곡선을 그리면 원과 몸통의 이음매에 각이 남아 "원 위에 삼각형을
     얹은 것" 으로 보인다.
   ★ pixelRatio 2 로 등록한다. 여기 크기의 절반이 화면 크기다
     (96x120 → 48x60 CSS px).
   ──────────────────────────────────────────────────────────── */

export const OD_PIN_W = 96;
export const OD_PIN_H = 120;

/* color = { fill, ink, line } — 면 · 글자 · 테두리.
   ★ 2026-09-15. 색을 셋으로 나눴다. 도착을 **흰 면 + 파란 글자**로 뒤집기
     위해서다 — 붉은 핀은 소화전 마커(빨강 104개)에 묻혀 안 보였다.
     출발은 파란 면 + 흰 글자 그대로라, 둘이 같은 색조의 뒤집힌 짝이 된다. */
export function makeOdPinImage(label, color){
  const W = OD_PIN_W, H = OD_PIN_H;
  const c = document.createElement("canvas");
  c.width = W; c.height = H;
  const g = c.getContext("2d");

  const cx = W / 2, cy = 46, r = 40, tip = H - 6;   // tip = 꼭지 = 그 지점

  /* 꼭지에서 원에 그은 접선이 만나는 지점의 각도.
       cos β = r / (꼭지까지 거리)  →  접점 각도 = 90° − β
     (β 는 중심에서 본 '꼭지 방향과 접점 사이' 각) */
  const beta = Math.acos(r / (tip - cy));
  const aR = Math.PI / 2 - beta, aL = Math.PI - aR;

  g.beginPath();
  g.arc(cx, cy, r, aR, aL, true);   // 오른쪽 접점 → 위를 돌아 → 왼쪽 접점
  g.lineTo(cx, tip);                // 왼쪽 접점 → 꼭지
  g.closePath();                    // 꼭지 → 오른쪽 접점

  /* 그림자. 항공사진처럼 밝고 복잡한 배경 위에서 테두리만으로는 안 떨어진다. */
  g.save();
  g.shadowColor = "rgba(0,0,0,.45)"; g.shadowBlur = 6; g.shadowOffsetY = 3;
  g.fillStyle = color.fill; g.fill();
  g.restore();
  g.lineWidth = 4; g.strokeStyle = color.line; g.stroke();

  /* 글자는 머리(원) 안에 넣는다. 두 글자 기준으로 원 지름 80 안에 들어간다.
     폰트가 아직 안 붙었으면 시스템 산세리프로 떨어진다 — 두 글자라 자간
     차이가 눈에 띄지 않는다. */
  g.fillStyle = color.ink;
  g.font = "700 24px Pretendard, -apple-system, system-ui, sans-serif";
  g.textAlign = "center"; g.textBaseline = "middle";
  g.fillText(label, cx, cy + 1);

  return c;
}
