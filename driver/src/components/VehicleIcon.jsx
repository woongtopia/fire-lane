/* 차종별 차량 아이콘. 면으로 채운 옆모습이고, 운전석과 바퀴는 같게 두고 짐칸만 차종에 맞게 바꾼다.
   흰 부분(바퀴 둘레, 십자, 표지)은 바탕색(--neutral-0)으로 뚫어 보이게 한 것이라 흰 바탕 위에서 쓴다.
   차종은 팀 GIS 설정(CONFIG.fleet)의 profile 이름 앞부분으로 가른다. */

const KIND_BY_PROFILE = [
  ["pump", "pump"],
  ["ambulance", "ambulance"],
  ["tanker", "tanker"],
  ["chemical", "chemical"],
  ["ladder_under", "ladder-bent"],   // 굴절형: 팔이 꺾인다
  ["ladder", "ladder"],              // 직진형: 사다리가 곧게 뻗는다
  ["rescue", "rescue"],
];

/* 팀 설정의 profile 이름으로 아이콘 종류를 정한다. profile 이 없는 차량(지금은 조연차)은 조명차로 그린다. */
export function vehicleKind(profile) {
  if (!profile) return "light";
  return KIND_BY_PROFILE.find(([prefix]) => profile.startsWith(prefix))?.[1] || "pump";
}

const CUT = "var(--neutral-0)";

/* 운전석. 사다리차는 사다리가 운전석 위로 지나가서 경광등을 그리지 않는다. */
const Cab = ({ beacon = true }) => (
  <>
    {beacon && <rect x="32" y="3" width="5" height="4" rx="1.5" />}
    <path fillRule="evenodd" d="M30 9.5A2.5 2.5 0 0 1 32.5 7h5.4a2.5 2.5 0 0 1 1.9.9l6.1 7a2.5 2.5 0 0 1 .6 1.6v7a2.5 2.5 0 0 1-2.5 2.5H30zM33.5 10.5V16h9l-4.8-5.5z" />
  </>
);

const BODIES = {
  /* 펌프차: 상자형 짐칸 위에 호스·사다리 받침대 */
  pump: (
    <>
      <rect x="2" y="5" width="25" height="4" rx="2" />
      <rect x="5" y="8" width="3" height="5" />
      <rect x="20" y="8" width="3" height="5" />
      <rect x="1" y="12" width="28" height="14" rx="2.5" />
      <Cab />
    </>
  ),
  /* 물탱크차: 둥근 물탱크와 위쪽 주입구 */
  tanker: (
    <>
      <rect x="11" y="4" width="8" height="5" rx="1.5" />
      <rect x="1" y="7" width="28" height="19" rx="8" />
      <path d="M6 13.5h18" stroke={CUT} strokeWidth="1.6" strokeLinecap="round" />
      <Cab />
    </>
  ),
  /* 화학차: 상자형 짐칸에 위험물 마름모 표지 */
  chemical: (
    <>
      <rect x="1" y="7" width="28" height="19" rx="2.5" />
      <path d="M15 9.5l6.5 6.5-6.5 6.5-6.5-6.5z" fill={CUT} />
      <circle cx="15" cy="16" r="2.2" />
      <Cab />
    </>
  ),
  /* 직진형 사다리차: 낮은 짐칸 위로 곧은 사다리가 운전석 너머까지 뻗는다 */
  ladder: (
    <>
      <rect x="1" y="18" width="28" height="8" rx="2.5" />
      <rect x="5" y="13" width="8" height="6" rx="1.5" />
      <path d="M4 13.5 42 3.5" stroke="currentColor" strokeWidth="4.6" strokeLinecap="round" />
      <path d="M6 13 40 4" stroke={CUT} strokeWidth="1.8" strokeDasharray="1.4 3.4" />
      <Cab beacon={false} />
    </>
  ),
  /* 굴절형 사다리차: 팔이 한 번 꺾이고 끝에 바스켓이 달린다 */
  "ladder-bent": (
    <>
      <rect x="1" y="18" width="28" height="8" rx="2.5" />
      <rect x="5" y="14" width="8" height="5" rx="1.5" />
      <path d="M9 15 22 3.500 37 4" fill="none" stroke="currentColor" strokeWidth="3.4" strokeLinecap="round" strokeLinejoin="round" />
      <rect x="35" y="0.500" width="7" height="6" rx="1.2" />
      <Cab beacon={false} />
    </>
  ),
  /* 구급차: 한 덩어리 상자 차체에 십자 */
  ambulance: (
    <>
      <rect x="1" y="7" width="29" height="19" rx="2.5" />
      <path d="M15 10.500v11M9.500 16h11" stroke={CUT} strokeWidth="3.4" />
      <Cab />
    </>
  ),
  /* 구조차: 장비 칸이 나뉜 상자형 짐칸 */
  rescue: (
    <>
      <rect x="1" y="7" width="28" height="19" rx="2.5" />
      <path d="M10.500 10v12M19.500 10v12" stroke={CUT} strokeWidth="1.6" strokeLinecap="round" />
      <path d="M4.500 13h3M13.500 13h3M22.500 13h3" stroke={CUT} strokeWidth="1.6" strokeLinecap="round" />
      <Cab />
    </>
  ),
  /* 조연차(조명차): 낮은 짐칸에 기둥과 조명등 */
  light: (
    <>
      <rect x="1" y="16" width="28" height="10" rx="2.5" />
      <rect x="13.500" y="7" width="3" height="10" />
      <rect x="6" y="1.500" width="18" height="7" rx="2" />
      <path d="M12 3.500v3M18 3.500v3" stroke={CUT} strokeWidth="1.4" strokeLinecap="round" />
      <Cab />
    </>
  ),
};

export default function VehicleIcon({ kind = "pump" }) {
  return (
    <svg viewBox="0 0 48 34" className="vehicle-icon" aria-hidden="true">
      <g fill="currentColor">
        {BODIES[kind] || BODIES.pump}
        <circle cx="10" cy="26.500" r="5" stroke={CUT} strokeWidth="2.2" />
        <circle cx="37" cy="26.500" r="5" stroke={CUT} strokeWidth="2.2" />
      </g>
      <circle cx="10" cy="26.500" r="1.6" fill={CUT} />
      <circle cx="37" cy="26.500" r="1.6" fill={CUT} />
    </svg>
  );
}
