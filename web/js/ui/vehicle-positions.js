/* 운전자 내비 탭이 보내는 차량 위치를 GIS 탭이 서버를 거치지 않고 받는 통로.
   채널 이름·메시지 형식의 정본은 docs/CONNECT.md §5.5다. 값을 바꾸려면 그 표를 먼저 고친다.
   같은 주소(출처) 아래 탭끼리만 닿는다. 내비 탭이 없으면 아무것도 오지 않으며 오류가 아니다.
   지도에 그리는 일은 layers/vehicle-positions.js가 맡고, 여기서는 받은 값을 고르고 기억하기만 한다. */
export const VEHICLE_POSITION_CHANNEL = "firelane-vehicle-position";
// 마지막 소식 뒤 이 시간이 지나면 '연결 끊김'으로 표시한다(임시값). 내비는 1초마다 보낸다.
export const VEHICLE_STALE_MS = 5000;
// 마지막 소식 뒤 이 시간이 지나면 지도에서 뺀다(임시값).
export const VEHICLE_DROP_MS = 60000;

const text = value => typeof value === "string" && value.trim() ? value.trim() : null;
const inRange = (value,min,max) => typeof value === "number" && Number.isFinite(value) && value >= min && value <= max;

/* position 메시지를 지도가 쓸 모양으로 고른다. 형식이 맞지 않으면 null이다.
   좌표가 없거나 범위를 벗어난 위치를 0이나 임의 값으로 채우지 않는다. */
export function readVehiclePosition(data){
  if(data?.type !== "position") return null;
  const senderId = text(data.sender_id), vehicleId = text(data.vehicle_id);
  const c = data.coordinate;
  if(!senderId || !vehicleId || !Array.isArray(c) || c.length !== 2 || !inRange(c[0],-180,180) || !inRange(c[1],-90,90)) return null;
  return {
    senderId, vehicleId,
    label:text(data.vehicle_label),
    incidentId:text(data.incident_id),
    c:[c[0],c[1]],
    // 방향을 모르면 null이다. 화면은 방향 표시를 숨긴다.
    bearing:inRange(data.bearing,0,360) ? data.bearing : null,
    // 위치를 어떻게 얻었는지("assumed_speed": 가정 속도로 어림, "gps": 기기 위치). 모르면 null.
    basis:text(data.position_basis),
    arrived:data.arrived === true,
    sentAt:text(data.sent_at),
  };
}

export const readVehicleLeave = data => data?.type === "leave" ? text(data.sender_id) : null;

/* 받은 위치를 내비 탭(sender_id)별로 최근 값 하나씩 기억한다.
   list()는 지금 지도에 그릴 차량들이다. stale은 소식이 끊긴 차량이다. */
export function createVehiclePositions({Channel=globalThis.BroadcastChannel,now=()=>Date.now(),
  setTimer=globalThis.setInterval,clearTimer=globalThis.clearInterval}={}){
  const vehicles = new Map(), listeners = new Set();
  let channel = null, timer = null;
  try { channel = typeof Channel === "function" ? new Channel(VEHICLE_POSITION_CHANNEL) : null; } catch { channel = null; }

  const list = () => {
    const at = now();
    return [...vehicles.values()].filter(v => at - v.receivedAt < VEHICLE_DROP_MS)
      .map(v => ({...v,stale:at - v.receivedAt >= VEHICLE_STALE_MS}));
  };
  const notify = () => { const rows = list(); for(const listener of [...listeners]) listener(rows); };
  const onMessage = event => {
    const left = readVehicleLeave(event?.data);
    if(left){ if(vehicles.delete(left)) notify(); return; }
    const position = readVehiclePosition(event?.data);
    if(!position) return;
    vehicles.set(position.senderId,{...position,receivedAt:now()});
    notify();
  };
  // 소식이 끊긴 차량을 '연결 끊김'으로 바꾸고 오래된 차량을 빼려면 메시지가 없어도 다시 확인해야 한다.
  const sweep = () => {
    const at = now();
    for(const [id,v] of vehicles) if(at - v.receivedAt >= VEHICLE_DROP_MS) vehicles.delete(id);
    if(vehicles.size || listeners.size) notify();
  };
  channel?.addEventListener("message",onMessage);
  if(channel && typeof setTimer === "function") timer = setTimer(sweep,1000);

  return {
    available:Boolean(channel),
    list,
    subscribe(listener){
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    destroy(){
      listeners.clear();vehicles.clear();
      if(timer !== null) clearTimer?.(timer);
      timer = null;
      channel?.removeEventListener("message",onMessage);
      try { channel?.close(); } catch { /* 이미 닫힌 채널 */ }
      channel = null;
    },
  };
}
