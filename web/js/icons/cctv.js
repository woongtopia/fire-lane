/* Fire-Lane · 표지판 아이콘 — CCTV 표지
   ────────────────────────────────────────────────────────────
   ★ app.js 에서 잘라낸 원문이다. 캔버스 좌표 하나 안 건드렸다.
     이 파일들은 순수 함수다 — map 도 CONFIG 도 모른다(cctv 제외).
     그래서 브라우저 없이도 눈으로 대조할 수 있고, 아이콘을 고칠 때
     지도 로직을 읽지 않아도 된다.
   ──────────────────────────────────────────────────────────── */

import { CONFIG } from "../config-access.js";
import { SIGN_PX } from "./size.js";
import { PHOTO_ROAD_COLOR } from "../layers/photo-road.js";

// 선택된 지점(사진 보기 중)의 원판색 = 사진 도로 강조선 색. 정본은 photo-road.js 다.
export const CCTV_SELECTED_COLOR = PHOTO_ROAD_COLOR;
const DISC_RADIUS = 82;
const DISC_STROKE = 12;

// disc 를 주면 원판색만 바꾼 같은 그림을 만든다. 크기·카메라·중심은 같다.
export function makeCctvImage(disc){
  const W = SIGN_PX, c = document.createElement("canvas");
  c.width = c.height = W;
  drawCctv(c.getContext("2d"),disc || CONFIG.cctvCov.colorDark);
  return c;
}

function drawCctv(g, DISC, outline="#111111"){
  const W = SIGN_PX, BLK = "#111111";

  g.beginPath(); g.arc(W/2, W/2, DISC_RADIUS, 0, Math.PI*2);
  g.fillStyle = DISC; g.fill();
  g.lineWidth = DISC_STROKE; g.strokeStyle = outline; g.stroke();

  g.fillStyle = BLK; g.strokeStyle = BLK;
  g.lineJoin = "round"; g.lineCap = "round";

  /* 벽 브래킷 — 몸통보다 먼저 깔아 뒤로 보낸다 */
  g.lineWidth = 9;
  g.beginPath(); g.moveTo(118, 96); g.lineTo(140, 112); g.stroke();
  g.fillRect(138, 88, 13, 48);

  /* 카메라 몸통 — 왼쪽 위로 기울인 원통 */
  g.save();
  g.translate(88, 84); g.rotate(-0.30);
  const bx=-44, by=-20, bw=80, bh=40, br=19;
  g.beginPath();
  g.moveTo(bx+br,by); g.arcTo(bx+bw,by,bx+bw,by+bh,br);
  g.arcTo(bx+bw,by+bh,bx,by+bh,br); g.arcTo(bx,by+bh,bx,by,br);
  g.arcTo(bx,by,bx+bw,by,br); g.closePath(); g.fill();
  g.beginPath(); g.arc(bx+2, 0, 21, 0, Math.PI*2); g.fill();
  g.beginPath(); g.arc(bx+2, 0, 11, 0, Math.PI*2);
  g.fillStyle = DISC; g.fill();                      // 렌즈를 원판색으로 뚫는다
  g.beginPath(); g.arc(bx+2, 0,  5, 0, Math.PI*2);
  g.fillStyle = BLK; g.fill();
  g.restore();
}

// 같은 CCTV 도형에서 원판과 렌즈만 회색 → 빨강 → 회색으로 바꾼다.
export function makeCctvReviewImage({selected,reducedMotion,elapsedMs,repaint}){
  const canvas = document.createElement("canvas");
  canvas.width = canvas.height = SIGN_PX;
  const context = canvas.getContext("2d",{willReadFrequently:true});
  const red = [239,68,68], gray = [150,150,150];
  function frame(weight){
    const color = red.map((channel,i)=>Math.round(gray[i]+(channel-gray[i])*weight));
    context.clearRect(0,0,SIGN_PX,SIGN_PX);
    drawCctv(context,`rgb(${color.join(",")})`,selected ? CCTV_SELECTED_COLOR : undefined);
    return context.getImageData(0,0,SIGN_PX,SIGN_PX);
  }
  if(reducedMotion)return frame(1);
  return {
    width:SIGN_PX,height:SIGN_PX,data:frame(0).data,
    render(){
      const elapsed = elapsedMs();
      if(elapsed === null)return false;
      const weight = (1-Math.cos((elapsed%1000)*Math.PI/500))/2;
      this.data=frame(weight).data;
      repaint();
      return true;
    },
  };
}

// 목록에서도 지도와 같은 원본 그림을 사용한다. 경로 갱신마다 다시 굽지 않는다.
/* verdict 를 주면 원판을 그 통행 판단색으로 칠한다(2026-11-10 사용자 요청, CCTV 목록·한 화면 창).
   색은 지도와 같은 CONFIG.verdict 정본에서 읽는다. 선택된 지점은 판단색을 유지하고 테두리만 선택 보라색으로 둔다.
   판단이 없으면 종전 그림(기본 원판·선택 보라 원판)을 그대로 쓴다. */
const cctvIconUrls = new Map();
export function getCctvIconUrl({selected=false,verdict=null}={}){
  const rgb = verdict ? CONFIG.verdict?.[verdict]?.color : null;
  const key = `${rgb ? verdict : ""}|${Boolean(selected)}`;
  if(!cctvIconUrls.has(key)){
    const canvas = rgb ? makeCctvVerdictImage(`rgb(${rgb.join(",")})`,selected)
      : selected ? makeCctvSelectedImage() : makeCctvImage();
    cctvIconUrls.set(key,canvas.toDataURL("image/png"));
  }
  return cctvIconUrls.get(key);
}
function makeCctvVerdictImage(disc,selected){
  const canvas = document.createElement("canvas");
  canvas.width = canvas.height = SIGN_PX;
  drawCctv(canvas.getContext("2d"),disc,selected ? CCTV_SELECTED_COLOR : undefined);
  return canvas;
}

/* 선택 표지. 종전의 파란 글로우(여백 96px 의 방사형 halo)는 원판보다 넓어
   주변 건물·도로를 덮고 사진 도로의 보라선과 색이 어긋났다. 이제 글로우 없이
   원판색만 보라로 바꾼다 — sprite 크기가 원본과 같아 offset 보정이 필요 없다. */
export function makeCctvSelectedImage(){
  return makeCctvImage(CCTV_SELECTED_COLOR);
}
