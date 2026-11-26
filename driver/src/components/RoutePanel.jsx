import { useEffect, useState } from "react";
import { SearchIcon } from "./BottomPill.jsx";

/* 경로 변경 창(피그마 Screen 24 도착지 검색, 24A 출발지 검색, 24B 확인).
   고른 장소는 '경로 변경'을 누르기 전까지 지금 경로에 영향을 주지 않는다. */

const FIELDS = [
  { key: "from", label: "출발지" },
  { key: "to", label: "도착지" },
];

const samePlace = (a, b) => a.name === b.name && a.c[0] === b.c[0] && a.c[1] === b.c[1];
const placeSub = place => place.detail || place.addr || place.kind;

const PinIcon = () => (
  <svg viewBox="0 0 24 24" className="place-icon" aria-hidden="true">
    <circle cx="12" cy="12" r="6" fill="none" stroke="currentColor" strokeWidth="2.2" />
    <circle cx="12" cy="12" r="2" fill="currentColor" />
    <path d="M12 2v4M12 18v4M2 12h4M18 12h4" stroke="currentColor" strokeWidth="2.2" strokeLinecap="round" />
  </svg>
);

export const CloseIcon = () => (
  <svg viewBox="0 0 24 24" aria-hidden="true">
    <path d="M6 6l12 12M18 6 6 18" fill="none" stroke="currentColor" strokeWidth="2.6" strokeLinecap="round" />
  </svg>
);

/* 둥글게 도는 화살표 한 쌍. '경로 변경' 단추에 붙여 경로를 바꾼다는 뜻을 보인다. */
const SwapIcon = () => (
  <svg viewBox="0 0 24 24" aria-hidden="true">
    <path d="M21 12a9 9 0 0 0-16.8-4.5M3.8 3v4.8h4.8M3 12a9 9 0 0 0 16.8 4.5M20.2 21v-4.8h-4.8"
      fill="none" stroke="currentColor" strokeWidth="2.4" strokeLinecap="round" strokeLinejoin="round" />
  </svg>
);

export default function RoutePanel({ od, search, onApply, onClose }) {
  const [draft, setDraft] = useState(od);
  const [active, setActive] = useState("to");
  /* 사용자가 지금 칸에 치고 있는 글자. null 이면 고른 장소 이름을 보인다. */
  const [query, setQuery] = useState(null);
  const [results, setResults] = useState([]);
  const [applying, setApplying] = useState(false);
  const [failure, setFailure] = useState(null);

  useEffect(() => {
    if (query === null) { setResults([]); return undefined; }
    let cancelled = false;
    search(query).then(found => { if (!cancelled) setResults(found); })
      .catch(reason => { if (!cancelled) setFailure(`검색하지 못했습니다. ${reason.message}`); });
    return () => { cancelled = true; };
  }, [query, search]);

  const activeLabel = FIELDS.find(field => field.key === active).label;
  const changed = !samePlace(draft.from, od.from) || !samePlace(draft.to, od.to);

  /* 칸을 누르면 채워져 있던 이름을 비워 바로 새로 검색할 수 있게 한다(2026-11-26 사용자 요청).
     비우는 것은 화면의 글자뿐이다. 새 장소를 고르기 전까지 고른 장소(draft)는 그대로이고,
     다른 칸으로 옮기면 이 칸에는 고른 장소 이름이 다시 보인다. 이미 검색어를 치는 중이면 건드리지 않는다. */
  const clearField = key => {
    if (active === key && query !== null) return;
    setActive(key);
    setQuery("");
    setFailure(null);
  };
  const choose = place => { setDraft({ ...draft, [active]: place }); setQuery(null); setFailure(null); };
  const apply = async () => {
    setApplying(true);
    setFailure(null);
    try { await onApply(draft); }
    catch (reason) { setFailure(reason.message); setApplying(false); }
  };

  return (
    <aside className="route-panel" aria-label="경로 변경">
      <header className="route-panel-head">
        <h2>{changed && query === null ? "경로 확인" : "경로 변경"}</h2>
        <button type="button" className="icon-button" onClick={onClose} aria-label="닫기"><CloseIcon /></button>
      </header>
      <p className="route-panel-lead">출발지와 도착지를 다시 설정하세요.</p>

      {FIELDS.map(field => (
        <label key={field.key} className={`place-field place-field-${field.key}${active === field.key ? " is-active" : ""}`}>
          <span className="place-field-text">
            <small>{field.label}</small>
            <input type="search" enterKeyHint="search" autoComplete="off" placeholder={`${field.label} 검색`}
              value={active === field.key && query !== null ? query : draft[field.key].name}
              onFocus={() => clearField(field.key)}
              onClick={() => clearField(field.key)}
              onChange={event => { setActive(field.key); setQuery(event.target.value); }} />
          </span>
          <SearchIcon />
        </label>
      ))}

      <hr />

      {query !== null ? (
        <>
          <div className="route-panel-section">
            <h3>{activeLabel} 검색 결과</h3>
            <span>{results.length}개</span>
          </div>
          <ul className="place-list">
            {results.map((place, index) => (
              <li key={`${place.kind}|${place.name}|${place.addr}|${index}`}>
                <button type="button" className="place-row" onClick={() => choose(place)}>
                  <PinIcon />
                  <span className="place-row-text">
                    <strong>{place.name}</strong>
                    <small>{placeSub(place)}</small>
                  </span>
                  <em>선택</em>
                </button>
              </li>
            ))}
          </ul>
          <p className="route-panel-hint">
            {query.trim() === "" ? "상호·주소·건물·도로 이름으로 찾을 수 있어요."
              : results.length === 0 ? "일치하는 곳이 없습니다." : "장소를 고른 뒤 경로 변경을 누르세요."}
          </p>
        </>
      ) : (
        <>
          <div className="route-panel-section">
            <h3>선택한 {activeLabel}</h3>
            <span>확인</span>
          </div>
          <div className="place-row is-selected">
            <PinIcon />
            <span className="place-row-text">
              <strong>{draft[active].name}</strong>
              <small>{placeSub(draft[active])}</small>
            </span>
            <em>설정됨</em>
          </div>
          <p className="route-panel-hint">출발지와 도착지를 확인한 뒤 경로를 변경하세요.</p>
        </>
      )}

      <footer className="route-panel-foot">
        <p className={failure ? "is-failure" : undefined}>
          {failure ? `${failure} 지금 경로를 그대로 안내합니다.` : "변경을 적용하기 전까지 현재 경로가 유지됩니다."}
        </p>
        <div className="route-panel-actions">
          <button type="button" className="outline-button" onClick={onClose}>취소</button>
          <button type="button" className="primary-button" onClick={apply} disabled={!changed || applying}>
            {applying ? "경로 계산 중" : <><SwapIcon />경로 변경</>}
          </button>
        </div>
      </footer>
    </aside>
  );
}
