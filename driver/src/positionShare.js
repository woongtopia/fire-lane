/* 이 내비 창의 차량 위치를 같은 주소에 열린 GIS 탭에 알린다.
   채널 이름·메시지 형식의 정본은 팀 저장소의 docs/CONNECT.md §5.5 다. 값을 바꾸려면 그 표를 먼저 고친다.
   서버를 거치지 않는 브라우저 안 통로(BroadcastChannel)라서 같은 브라우저·같은 주소의 탭끼리만 닿는다.
   다른 기기에서 보이게 하려면 서버가 위치를 받아 주어야 하며, 그때는 send 안의 한 줄만 바꾸면 된다.
   GIS 탭이 없으면 아무 일도 일어나지 않으며 오류가 아니다. */

const CHANNEL = "firelane-vehicle-position";
const ID_KEY = "firelane-driver.sender-id";

/* 이 창을 가리키는 번호. 창마다 다르고, 새로 고쳐도 같은 창이면 그대로다.
   같은 차량을 고른 창이 여러 개여도 GIS 에서 따로따로 보이게 한다. */
function senderId() {
  try {
    const saved = window.sessionStorage.getItem(ID_KEY);
    if (saved) return saved;
    const made = crypto.randomUUID();
    window.sessionStorage.setItem(ID_KEY, made);
    return made;
  } catch {
    return crypto.randomUUID();
  }
}

export function createPositionShare() {
  let channel = null;
  try { channel = typeof BroadcastChannel === "function" ? new BroadcastChannel(CHANNEL) : null; } catch { channel = null; }
  const id = senderId();
  const post = message => { try { channel?.postMessage(message); } catch { /* 알리지 못해도 안내는 계속한다 */ } };
  return {
    /* vehicle: { id, label }, position: guidance.js 의 positionAlong 결과({ c, bearing }).
       이 앱의 위치는 가정 속도로 어림한 값이므로 position_basis 로 그 사실을 함께 보낸다. */
    send({ vehicle, position, incidentId = null, arrived = false }) {
      if (!vehicle?.id || !position?.c) return;
      post({
        type: "position",
        sender_id: id,
        vehicle_id: vehicle.id,
        vehicle_label: vehicle.label || null,
        incident_id: incidentId,
        coordinate: position.c,
        bearing: position.bearing,
        position_basis: "assumed_speed",
        arrived,
        sent_at: new Date().toISOString(),
      });
    },
    /* 창을 닫을 때 GIS 가 이 차량을 바로 지우게 한다. */
    leave() { post({ type: "leave", sender_id: id }); },
    close() { try { channel?.close(); } catch { /* 이미 닫힌 채널 */ } channel = null; },
  };
}
