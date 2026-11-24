/* 화면 아래 가운데의 남은 시간·남은 거리. 값이 없으면 줄표를 보인다.
   남은 시간은 측정값이 아니라 가정 속도로 어림한 값이다(guidance.js 의 ASSUMED_SPEED_KMH).
   목적지와 검색은 상단 바(TopBar)로 옮겼다(2026-11-23 사용자 결정). 돋보기 그림은 두 곳이 같이 쓴다. */
export const SearchIcon = () => (
  <svg viewBox="0 0 24 24" aria-hidden="true">
    <circle cx="10.5" cy="10.5" r="6.5" fill="none" stroke="currentColor" strokeWidth="2.4" />
    <path d="M15.5 15.5 21 21" fill="none" stroke="currentColor" strokeWidth="2.4" strokeLinecap="round" />
  </svg>
);

export default function BottomPill({ timeText, timeNote, distanceText, caption }) {
  return (
    <div className="bottom-pill">
      <div className="pill-numbers">
        <span title={timeText ? timeNote : "경로가 준비되면 표시합니다"}>{timeText || "—"}</span>
        <i aria-hidden="true" />
        <span>{distanceText || "—"}</span>
      </div>
      {caption && <p className="pill-caption">{caption}</p>}
    </div>
  );
}
