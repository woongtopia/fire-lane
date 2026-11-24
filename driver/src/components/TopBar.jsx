import { useEffect, useState } from "react";
import { SearchIcon } from "./BottomPill.jsx";

/* 주행 화면 상단 바. 왼쪽부터 다음 안내, 음성 단추, 기준 차량과 목적지, 시간, 관제실 단추.
   지금 상태(준비 중·실패)는 왼쪽 안내 문구로 알린다(2026-11-23 사용자 결정으로 상태 칸을 없앰).
   목적지 줄을 누르면 경로 변경 창이, 차량 칩을 누르면 차량 선택 창이 열린다.
   기준 차량·목적지는 화면 가로 한가운데에 두고, 나머지를 그 왼쪽 묶음과 오른쪽 묶음으로 나눈다. */

const TURN_ICON = {
  left: "M30 44V26a8 8 0 0 0-8-8H12m0 0 8-8m-8 8 8 8",
  right: "M14 44V26a8 8 0 0 1 8-8h10m0 0-8-8m8 8-8 8",
  straight: "M22 44V10m0 0-10 10m10-10 10 10",
};

function TurnIcon({ kind }) {
  if (kind === "arrive") {
    return (
      <svg viewBox="0 0 44 54" className="turn-icon" aria-hidden="true">
        <circle cx="22" cy="27" r="19" fill="none" stroke="currentColor" strokeWidth="4" />
        <text x="22" y="36" textAnchor="middle" fontSize="26" fontWeight="700" fill="currentColor">P</text>
      </svg>
    );
  }
  return (
    <svg viewBox="0 0 44 54" className="turn-icon" aria-hidden="true">
      <path d={TURN_ICON[kind] || TURN_ICON.straight} fill="none" stroke="currentColor"
        strokeWidth="6" strokeLinecap="round" strokeLinejoin="round" />
    </svg>
  );
}

/* 면으로 채운 소방차. 바퀴 둘레는 차량 칩 바탕색(흰색)으로 띄워 차체와 구분한다. */
export function TruckIcon() {
  return (
    <svg viewBox="0 0 48 34" className="vehicle-icon" aria-hidden="true">
      <g fill="currentColor">
        <rect x="2" y="5" width="25" height="4" rx="2" />
        <rect x="5" y="8" width="3" height="5" />
        <rect x="20" y="8" width="3" height="5" />
        <rect x="1" y="12" width="28" height="14" rx="2.5" />
        <rect x="32" y="3" width="5" height="4" rx="1.5" />
        <path fillRule="evenodd" d="M30 9.5A2.5 2.5 0 0 1 32.5 7h5.4a2.5 2.5 0 0 1 1.9.9l6.100 7a2.5 2.5 0 0 1 .6 1.6v7a2.5 2.5 0 0 1-2.500 2.5H30zM33.5 10.5V16h9l-4.800-5.500z" />
        <circle cx="10" cy="26.5" r="5" stroke="var(--neutral-0)" strokeWidth="2.2" />
        <circle cx="37" cy="26.5" r="5" stroke="var(--neutral-0)" strokeWidth="2.2" />
      </g>
      <circle cx="10" cy="26.5" r="1.6" fill="var(--neutral-0)" />
      <circle cx="37" cy="26.5" r="1.6" fill="var(--neutral-0)" />
    </svg>
  );
}

/* 목적지를 뜻하는 지도 핀. 면으로 채우고 가운데를 뚫는다. */
const PinIcon = () => (
  <svg viewBox="0 0 24 24" className="pin-icon" aria-hidden="true">
    <path fill="currentColor" fillRule="evenodd"
      d="M12 22.5S4.5 14.6 4.5 9.5a7.5 7.5 0 0 1 15 0c0 5.100-7.500 13-7.500 13zM12 6.500a3 3 0 1 0 0 6 3 3 0 0 0 0-6z" />
  </svg>
);

const clock = date => `${String(date.getHours()).padStart(2, "0")}:${String(date.getMinutes()).padStart(2, "0")}`;

function useNow() {
  const [now, setNow] = useState(() => new Date());
  useEffect(() => {
    const timer = setInterval(() => setNow(new Date()), 10000);
    return () => clearInterval(timer);
  }, []);
  return now;
}

export default function TopBar({ guidance, destinationName, vehicleNote, onSearch, onVehicle }) {
  const now = useNow();
  const { instruction, vehicleLabel, startedAt, etaText, etaNote } = guidance;

  return (
    <header className="topbar">
      <div className="topbar-side">
      <div className="topbar-instruction">
        <TurnIcon kind={instruction.kind} />
        <div className="instruction-text">
          <p className="instruction-main">{instruction.text}</p>
          <p className="instruction-sub" title={instruction.roadName}>{instruction.roadName || " "}</p>
        </div>
      </div>

      <button type="button" className="round-button" disabled title="음성 안내는 아직 준비 중입니다" aria-label="음성 안내">
        <svg viewBox="0 0 24 24" aria-hidden="true">
          <rect x="9" y="3" width="6" height="11" rx="3" fill="currentColor" />
          <path d="M5.5 11a6.5 6.5 0 0 0 13 0M12 17.5V21" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" />
        </svg>
      </button>
      </div>

      <div className="trip-info">
        <button type="button" className="trip-vehicle" title={vehicleNote || undefined}
          onClick={onVehicle || undefined} disabled={!onVehicle} aria-label={`기준 차량 ${vehicleLabel} · 차량 선택`}>
          <TruckIcon />
          <span>{vehicleLabel}</span>
        </button>
        <button type="button" className="trip-destination" onClick={onSearch || undefined} disabled={!onSearch}
          aria-label="목적지 검색 · 경로 변경">
          <PinIcon />
          <strong>{destinationName || "—"}</strong>
          <SearchIcon />
        </button>
      </div>

      <div className="topbar-side topbar-side-end">
      <div className="timebox">
        <p className="timebox-now">현재 시간 <strong>{clock(now)}</strong></p>
        <p className="timebox-sub">
          <span>예상 도착 <strong title={etaText ? etaNote : "경로가 준비되면 표시합니다"}>{etaText || "—"}</strong></span>
          <span>출발 {clock(startedAt)}</span>
        </p>
      </div>

      <button type="button" className="round-button" disabled title="관제실 연결은 아직 준비 중입니다" aria-label="관제실 연결">
        <svg viewBox="0 0 24 24" aria-hidden="true">
          <path d="M5 14v-2a7 7 0 0 1 14 0v2" fill="none" stroke="currentColor" strokeWidth="2" />
          <rect x="3.5" y="13" width="4" height="6" rx="1.5" fill="currentColor" />
          <rect x="16.5" y="13" width="4" height="6" rx="1.5" fill="currentColor" />
        </svg>
      </button>
      </div>
    </header>
  );
}
