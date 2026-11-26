import { useState } from "react";
import { CloseIcon } from "./RoutePanel.jsx";
import VehicleIcon from "./VehicleIcon.jsx";

/* 기준 차량 선택 창. 상단 바의 차량 칩을 누르면 열린다.
   차량 목록·전폭·근거는 팀 GIS 의 것을 그대로 보여 준다(routing.js 의 vehicleChoices).
   팀 자료에 전폭이 없는 차량은 가정 폭으로 계산한다는 것을 목록에 적어 보인다.
   고른 차량은 '차량 변경'을 누르기 전까지 지금 경로에 영향을 주지 않는다. */
export default function VehiclePanel({ choices, currentId, onApply, onClose }) {
  const [selected, setSelected] = useState(currentId);
  const [applying, setApplying] = useState(false);
  const [failure, setFailure] = useState(null);

  const groups = [...new Set(choices.map(choice => choice.group))];
  const apply = async () => {
    setApplying(true);
    setFailure(null);
    try { await onApply(selected); }
    catch (reason) { setFailure(reason.message); setApplying(false); }
  };

  return (
    <aside className="route-panel" aria-label="차량 선택">
      <header className="route-panel-head">
        <h2>차량 선택</h2>
        <button type="button" className="icon-button" onClick={onClose} aria-label="닫기"><CloseIcon /></button>
      </header>
      <p className="route-panel-lead">출동하는 차량을 고르면 그 차량의 전폭으로 도로와 경로를 다시 따집니다.</p>
      <hr />

      <div className="vehicle-list">
        {groups.map(group => (
          <section key={group}>
            <h3>{group}</h3>
            <ul className="place-list">
              {choices.filter(choice => choice.group === group).map(choice => (
                <li key={choice.id}>
                  <button type="button" className={`place-row${selected === choice.id ? " is-selected" : ""}`}
                    onClick={() => { setSelected(choice.id); setFailure(null); }}
                    title={choice.basis}>
                    <VehicleIcon kind={choice.kind} />
                    <span className="place-row-text">
                      <strong>{choice.label}</strong>
                      <small>{choice.assumed ? `전폭 자료 없음 · ${choice.width.toFixed(2)}m 로 가정 · ${choice.count}대`
                        : `전폭 ${choice.width.toFixed(2)}m · ${choice.count}대`}</small>
                    </span>
                    <em>{choice.id === currentId ? "사용 중" : selected === choice.id ? "선택됨" : "선택"}</em>
                  </button>
                </li>
              ))}
            </ul>
          </section>
        ))}
      </div>

      <footer className="route-panel-foot">
        <p className={failure ? "is-failure" : undefined}>
          {failure ? `${failure} 지금 차량과 경로를 그대로 둡니다.` : "변경을 적용하기 전까지 현재 차량과 경로가 유지됩니다."}
        </p>
        <div className="route-panel-actions">
          <button type="button" className="outline-button" onClick={onClose}>취소</button>
          <button type="button" className="primary-button" onClick={apply} disabled={selected === currentId || applying}>
            {applying ? "경로 계산 중" : "차량 변경"}
          </button>
        </div>
      </footer>
    </aside>
  );
}
