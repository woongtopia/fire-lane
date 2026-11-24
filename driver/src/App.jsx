import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import DriveMap from "./DriveMap.jsx";
import TopBar from "./components/TopBar.jsx";
import MapControls from "./components/MapControls.jsx";
import BottomPill from "./components/BottomPill.jsx";
import RoutePanel from "./components/RoutePanel.jsx";
import VehiclePanel from "./components/VehiclePanel.jsx";
import { CONFIG, loadGisData, loadRoadUpdate } from "./gis.js";
import { applyRoadUpdate, assessedSegments, blockedSegUids, findRoute, openIncident, referenceVehicle, refreshIncident,
  searchPlaces, selectVehicle, stationPlace, vehicleChoices } from "./routing.js";
import { ASSUMED_SPEED_KMH, assumedMeters, assumedMinutes, distanceText, instructionText, nextInstruction,
  positionAlong, remainingSegUids, routeLine } from "./guidance.js";
import { DEMO_TRIP } from "./demoTrip.js";

/* 기준 차량을 아직 읽지 못했을 때 보일 이름. 처음에는 팀 GIS 설정의 기본 차량이다.
   전폭은 팀 코드가 정하고(routing.js 의 referenceVehicle), 그 폭으로 도로를 따진다. */
const DEFAULT_VEHICLE_LABEL = CONFIG?.fleet?.find(vehicle => vehicle.id === CONFIG.fleetDefault)?.label || "기준 차량";

/* 지금 경로에서 차량이 있는 자리(가정 속도로 어림)를 출발지로 쓸 장소. 아직 출발 전이면 처음 고른 출발지다. */
function currentPlace(trip) {
  const done = Math.min(assumedMeters(Date.now() - trip.legStartedAt), trip.line.meters);
  return done < 1 ? trip.od.from : { kind: "현재", name: "현재 위치(추정)", c: positionAlong(trip.line, done).c };
}

const clockText = date => `${String(date.getHours()).padStart(2, "0")}:${String(date.getMinutes()).padStart(2, "0")}`;
const SPEED_NOTE = `시속 ${ASSUMED_SPEED_KMH}km 로 간다고 가정한 값입니다`;

/* 차량 자리를 다시 어림하는 간격과, 새 도로 판정이 나왔는지 확인하는 간격. */
const MOVE_TICK_MS = 1000;
const ROAD_CHECK_MS = 30000;
/* 연결한 신고를 다시 읽는 간격. 팀 관제 화면의 신고 조회 간격과 같다. */
const INCIDENT_CHECK_MS = 5000;

/* 주소에 신고가 적혀 있으면 그 신고에 연결한다. 팀 관제 화면의 신고 링크와 같은 이름을 쓴다
   (?incident=<신고 ID>&incidentDataset=real|simulation). 없으면 시연용 출발지·목적지로 시작한다. */
function incidentLink() {
  const params = new URLSearchParams(window.location.search);
  const id = params.get("incident");
  return id ? { id, dataset: params.get("incidentDataset") || "real" } : null;
}
/* 경로를 바꿨다는 알림을 띄워 두는 시간. */
const NOTICE_MS = 10000;

/* 출발지·도착지로 경로를 계산해 화면이 쓸 값으로 묶는다. 못 찾으면 이유를 담아 던진다.
   legStartedAt: 이 경로를 달리기 시작한 시각(ms). 지금 자리는 이 시각부터 가정 속도로 간 거리로 어림한다. */
async function planTrip(data, od) {
  const route = await findRoute(data, od.from, od.to);
  if (!route?.ok) throw new Error(route?.reason || "경로를 찾지 못했습니다.");
  return { od, line: routeLine(route.features), legStartedAt: Date.now() };
}

/* 지금 상태를 상단 바가 보여 줄 문구로 바꾼다.
   travelled: 이 경로에서 지금까지 간 거리(m, 가정 속도로 어림). */
function toGuidance(trip, travelled, error, startedAt, vehicleLabel) {
  const base = { vehicleLabel, startedAt, etaText: null, etaNote: null };
  if (error) {
    return { ...base, instruction: { kind: "straight", text: "경로 안내 일시 중지", roadName: error } };
  }
  if (!trip) {
    return { ...base, instruction: { kind: "straight", text: "경로 준비 중", roadName: "지도와 도로 자료를 읽고 있습니다" } };
  }
  /* 예상 도착 = 이 경로를 달리기 시작한 시각 + 경로 길이를 가정 속도로 가는 시간. */
  const arrival = new Date(trip.legStartedAt + assumedMinutes(trip.line.meters) * 60000);
  const eta = { etaText: clockText(arrival), etaNote: SPEED_NOTE };
  if (travelled >= trip.line.meters) {
    return { ...base, ...eta, instruction: { kind: "arrive", text: "목적지 도착", roadName: trip.od.to.name } };
  }
  const instruction = nextInstruction(trip.line, travelled);
  return { ...base, ...eta,
    instruction: { kind: instruction.kind, text: instructionText(instruction), roadName: instruction.roadName } };
}

export default function App() {
  const [data, setData] = useState(null);
  /* 지도에 칠할 도로(기준 차량 전폭으로 따진 판정이 붙은 것)와 기준 차량. */
  const [roads, setRoads] = useState(null);
  const [vehicle, setVehicle] = useState(null);
  const mapData = useMemo(() => (data && roads ? { ...data, segments: roads } : null), [data, roads]);
  const [trip, setTrip] = useState(null);
  const [error, setError] = useState(CONFIG ? null : "GIS 서버가 꺼져 있습니다");
  /* 열려 있는 옆 창: null(없음), "route"(경로 변경), "vehicle"(차량 선택). */
  const [panel, setPanel] = useState(null);
  const [choices, setChoices] = useState([]);
  const [startedAt] = useState(() => new Date());
  /* 신고에 연결해 안내하는 중인지. 연결 중에는 출발지·목적지·차량을 신고가 정하므로 이 앱에서 바꾸지 않는다. */
  const [linked, setLinked] = useState(false);
  const [now, setNow] = useState(() => Date.now());
  /* 가장 최근의 경로. 시간 간격으로 도는 일(차량 자리 어림, 새 판정 확인)이 읽는다. */
  const tripRef = useRef(null);
  const [notice, setNotice] = useState(null);
  const map = useRef(null);
  const build = useRef(null);

  tripRef.current = trip;

  /* 지금 자리. GPS 가 없어 출발 뒤 지난 시간만큼 가정 속도로 경로를 따라갔다고 본다(측정값이 아니다). */
  const travelled = trip ? Math.min(assumedMeters(now - trip.legStartedAt), trip.line.meters) : 0;
  /* 지도가 화면을 그릴 때마다 부르는, 그 순간의 차량 자리. 1초마다가 아니라 매 순간 다시 어림해서 움직임이 끊기지 않는다. */
  const getPosition = useCallback(() => {
    const current = tripRef.current;
    if (!current) return null;
    return positionAlong(current.line, Math.min(assumedMeters(Date.now() - current.legStartedAt), current.line.meters));
  }, []);
  const remaining = trip ? trip.line.meters - travelled : 0;
  const vehicleLabel = vehicle?.label || DEFAULT_VEHICLE_LABEL;
  const guidance = useMemo(() => toGuidance(trip, travelled, error, startedAt, vehicleLabel),
    [trip, travelled, error, startedAt, vehicleLabel]);

  useEffect(() => {
    const timer = setInterval(() => setNow(Date.now()), MOVE_TICK_MS);
    return () => clearInterval(timer);
  }, []);

  useEffect(() => {
    if (!notice) return undefined;
    const timer = setTimeout(() => setNotice(null), NOTICE_MS);
    return () => clearTimeout(timer);
  }, [notice]);

  useEffect(() => {
    if (!CONFIG) return undefined;
    let cancelled = false;
    (async () => {
      const loaded = await loadGisData();
      if (cancelled) return;
      build.current = loaded.view.build || null;
      /* 신고 링크로 열었으면 신고의 출발지·도착지·차량으로, 아니면 시연용 값으로 시작한다. */
      const link = incidentLink();
      const opened = link ? await openIncident(loaded, link.id, link.dataset) : null;
      if (cancelled) return;
      const [assessed, reference] = await Promise.all([assessedSegments(loaded, loaded.segments), referenceVehicle(loaded)]);
      if (cancelled) return;
      if (reference?.width == null) throw new Error("기준 차량의 전폭을 읽지 못해 도로를 따질 수 없습니다.");
      setVehicle(reference);
      setChoices(await vehicleChoices(loaded));
      if (cancelled) return;
      setRoads(assessed);
      setData(loaded);
      let od = opened ? { from: opened.from, to: opened.to } : null;
      if (!od) {
        const station = loaded.stations.features.find(feature =>
          (feature.properties["소방서 및 안전센터명"] || "").includes(DEMO_TRIP.originStationName));
        if (!station) throw new Error("출발 안전센터를 자료에서 찾지 못했습니다.");
        od = { from: stationPlace(station), to: DEMO_TRIP.destination };
      }
      const planned = await planTrip(loaded, od);
      if (cancelled) return;
      setTrip(planned);
      if (opened) {
        setLinked(true);
        setNotice({ tone: "info", text: `신고에 연결했습니다 · ${od.from.name} → ${od.to.name}` });
      }
    })().catch(reason => { if (!cancelled) setError(reason.message); });
    return () => { cancelled = true; };
  }, []);

  /* 경로 변경 창의 '경로 변경'. 새 경로를 찾았을 때만 바꾸고, 못 찾으면 지금 경로를 그대로 둔다. */
  const applyRoute = useCallback(async od => {
    setTrip(await planTrip(data, od));
    setPanel(null);
  }, [data]);

  /* 차량 선택 창의 '차량 변경'. 새 차량의 전폭으로 지금 자리에서 목적지까지 다시 계산한다.
     그 차량으로 갈 수 있는 경로가 없으면 차량을 되돌리고, 지금 차량과 경로를 그대로 둔다. */
  const applyVehicle = useCallback(async id => {
    const next = await selectVehicle(data, id);
    try {
      const nextTrip = trip ? { ...(await planTrip(data, { from: currentPlace(trip), to: trip.od.to })), od: trip.od } : null;
      map.current?.updateSegments(await assessedSegments(data));
      setVehicle(next);
      setTrip(nextTrip);
      setPanel(null);
    } catch (reason) {
      await selectVehicle(data, vehicle.id);
      throw reason;
    }
  }, [data, trip, vehicle]);
  const search = useCallback(query => searchPlaces(data, query), [data]);

  /* 남은 경로 위 도로가 blocked(못 지나가는 도로 구간 번호들)에 들어 있으면 지금(어림한) 자리에서
     목적지까지 다시 계산한다. 새 경로를 못 찾으면 지금 경로를 그대로 두고 알린다. */
  const rerouteIfBlocked = useCallback(async blocked => {
    const current = tripRef.current;
    if (!current) return;
    const done = Math.min(assumedMeters(Date.now() - current.legStartedAt), current.line.meters);
    if (![...remainingSegUids(current.line, done)].some(uid => blocked.has(uid))) return;
    try {
      const next = await planTrip(data, { from: currentPlace(current), to: current.od.to });
      /* 경로 변경 창에 보이는 출발지는 처음 고른 곳 그대로 둔다. */
      setTrip({ ...next, od: current.od });
      setNotice({ tone: "info", text: "가는 길의 도로가 통행 불가로 바뀌어 경로를 변경했습니다" });
    } catch (reason) {
      setNotice({ tone: "danger", text: `가는 길의 도로가 통행 불가로 바뀌었지만 새 경로를 찾지 못했습니다. ${reason.message}` });
    }
  }, [data]);

  /* 연결한 신고를 주기적으로 다시 읽는다. 확정 색이나 관제자 판단이 바뀌었으면 지도 색을 다시 칠하고,
     가는 길이 막혔으면 다시 계산한다. 연결이 끊기면 한 번 알리고 직전 내용으로 계속 안내한다. */
  useEffect(() => {
    if (!data || !linked) return undefined;
    let busy = false;
    let offline = false;
    const check = async () => {
      if (busy) return;
      busy = true;
      try {
        const changed = await refreshIncident();
        if (offline) {
          offline = false;
          setNotice({ tone: "info", text: "신고 연결이 돌아왔습니다" });
        }
        if (!changed) return;
        map.current?.updateSegments(await assessedSegments(data));
        await rerouteIfBlocked(await blockedSegUids(data));
      } catch (reason) {
        if (!offline) setNotice({ tone: "danger", text: `신고를 다시 읽지 못했습니다. 직전 판정으로 계속 안내합니다. ${reason.message}` });
        offline = true;
      } finally {
        busy = false;
      }
    };
    const timer = setInterval(check, INCIDENT_CHECK_MS);
    return () => clearInterval(timer);
  }, [data, linked, rerouteIfBlocked]);

  /* 새 도로 판정이 나오면 지도와 경로 계산 자료를 바꾸고, 가는 길이 막혔으면 다시 계산한다. */
  useEffect(() => {
    if (!data) return undefined;
    let busy = false;
    const check = async () => {
      if (busy) return;
      busy = true;
      try {
        const update = await loadRoadUpdate(build.current);
        if (!update) return;
        build.current = update.build;
        await applyRoadUpdate(data, update);
        map.current?.updateSegments(await assessedSegments(data, update.segments));
        await rerouteIfBlocked(await blockedSegUids(data, update));
      } catch (reason) {
        /* 확인 한 번을 놓쳐도 안내는 계속한다. 다음 확인 때 다시 시도한다. */
        console.warn("새 도로 판정을 확인하지 못했습니다.", reason);
      } finally {
        busy = false;
      }
    };
    const timer = setInterval(check, ROAD_CHECK_MS);
    return () => clearInterval(timer);
  }, [data, rerouteIfBlocked]);

  return (
    <div className="app">
      <TopBar guidance={guidance} destinationName={trip?.od.to.name || null}
        vehicleNote={vehicle ? `전폭 ${vehicle.width.toFixed(2)}m · ${vehicle.widthBasis || "근거 미확인"}` : null}
        onSearch={trip && !linked ? () => setPanel("route") : null}
        onVehicle={trip && !linked && choices.length ? () => setPanel("vehicle") : null} />
      <main className="map-area">
        <DriveMap ref={map} data={mapData} line={trip?.line || null} getPosition={getPosition} onError={setError} />
        <MapControls onAction={id => map.current?.action(id)} />
        {notice && <p className={`map-notice map-notice-${notice.tone}`} role="status">{notice.text}</p>}
        <BottomPill timeText={!trip ? null : remaining > 0 ? `${assumedMinutes(remaining)}분` : "도착"} timeNote={SPEED_NOTE}
          distanceText={trip ? distanceText(remaining) : null}
          caption={trip ? `시속 ${ASSUMED_SPEED_KMH}km 가정 · 추정 위치` : null} />
      </main>
      {panel === "route" && trip && (
        <RoutePanel od={trip.od} search={search} onApply={applyRoute} onClose={() => setPanel(null)} />
      )}
      {panel === "vehicle" && vehicle && (
        <VehiclePanel choices={choices} currentId={vehicle.id} onApply={applyVehicle} onClose={() => setPanel(null)} />
      )}
    </div>
  );
}
