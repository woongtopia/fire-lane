/* 지도 왼쪽의 둥근 버튼들(피그마 주행 화면 공통 다섯 개 + 음성 안내 켜기·끄기).
   음성 안내 단추는 켜져 있으면 스피커, 꺼져 있으면 빗금 친 스피커를 보인다. */
const ICONS = {
  north: <path d="M12 3l4 9h-8zM12 21l-4-9h8z" fill="currentColor" />,
  locate: (
    <>
      <circle cx="12" cy="12" r="5" fill="none" stroke="currentColor" strokeWidth="2" />
      <circle cx="12" cy="12" r="1.6" fill="currentColor" />
      <path d="M12 2v4M12 18v4M2 12h4M18 12h4" stroke="currentColor" strokeWidth="2" strokeLinecap="round" />
    </>
  ),
  zoomIn: <path d="M12 5v14M5 12h14" stroke="currentColor" strokeWidth="2.4" strokeLinecap="round" />,
  zoomOut: <path d="M5 12h14" stroke="currentColor" strokeWidth="2.4" strokeLinecap="round" />,
  layers: (
    <path d="M12 4l8 4-8 4-8-4zM4 12l8 4 8-4M4 16l8 4 8-4" fill="none" stroke="currentColor"
      strokeWidth="1.8" strokeLinejoin="round" />
  ),
  voiceOn: (
    <>
      <path d="M4 9.500h3.500L12 5.500v13l-4.500-4H4z" fill="currentColor" />
      <path d="M15 9a4.200 4.200 0 0 1 0 6M17.500 6.500a7.800 7.800 0 0 1 0 11" fill="none" stroke="currentColor"
        strokeWidth="2" strokeLinecap="round" />
    </>
  ),
  voiceOff: (
    <>
      <path d="M4 9.500h3.500L12 5.500v13l-4.500-4H4z" fill="currentColor" />
      <path d="M15.500 9.500l5 5M20.500 9.500l-5 5" stroke="currentColor" strokeWidth="2" strokeLinecap="round" />
    </>
  ),
};

const BUTTONS = [
  { id: "north", label: "북쪽을 위로" },
  { id: "locate", label: "내 차량 위치로" },
  { id: "zoomIn", label: "확대" },
  { id: "zoomOut", label: "축소" },
  { id: "layers", label: "건물 표시 켜기·끄기" },
];

export default function MapControls({ onAction, voiceOn, onToggleVoice }) {
  return (
    <nav className="map-controls" aria-label="지도 조작">
      {BUTTONS.map(button => (
        <button key={button.id} type="button" className="map-control" title={button.label}
          aria-label={button.label} onClick={() => onAction(button.id)}>
          <svg viewBox="0 0 24 24" aria-hidden="true">{ICONS[button.id]}</svg>
        </button>
      ))}
      {onToggleVoice && (
        <button type="button" className={`map-control${voiceOn ? "" : " is-off"}`} aria-pressed={voiceOn}
          title={voiceOn ? "음성 안내 끄기" : "음성 안내 켜기"} aria-label={voiceOn ? "음성 안내 끄기" : "음성 안내 켜기"}
          onClick={onToggleVoice}>
          <svg viewBox="0 0 24 24" aria-hidden="true">{voiceOn ? ICONS.voiceOn : ICONS.voiceOff}</svg>
        </button>
      )}
    </nav>
  );
}
