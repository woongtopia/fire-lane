/* simulation에서 GIS 탭과 3D 탭이 서버를 거치지 않고 CCTV의 지금 화면을 주고받는 통로(#459).
   채널 이름·메시지 형식의 정본은 docs/CONNECT.md §5.4다. 값을 바꾸려면 그 표를 먼저 고친다.
   같은 주소(출처) 아래 탭끼리만 닿는다. 3D 탭이 없으면 아무 응답도 오지 않으며 오류가 아니다. */
export const LIVE_VIEW_CHANNEL = "firelane-live-view";
// GIS가 3D의 첫 화면을 기다리는 시간(임시값, #459). 지난 뒤 도착한 화면도 같은 CCTV를 보고 있으면 표시한다.
export const LIVE_VIEW_WAIT_MS = 3000;

const text = value => typeof value === "string" && value.trim() ? value : null;

/* frame 메시지를 사진창이 쓸 모양으로 고른다. 형식이 맞지 않으면 null이다.
   frames가 없으면 3D가 보낸 안내 문구(message)만 넘긴다. */
export function readLiveFrame(data){
  if(data?.type !== "frame") return null;
  const scenarioId = text(data.scenario_id), cameraId = text(data.camera_id);
  if(!scenarioId || !cameraId) return null;
  if(data.frames === undefined || data.frames === null)
    return {scenarioId,cameraId,frames:[],message:text(data.message) ?? "3D가 이 CCTV의 화면을 보내지 않았습니다."};
  if(!Array.isArray(data.frames) || !data.frames.length) return null;
  const frames = [], directions = new Set();
  for(const frame of data.frames){
    const directionId = text(frame?.direction_id);
    // 그림 파일(Blob)만 받는다. 주소 문자열은 받지 않아 다른 곳의 그림을 끌어오지 않는다.
    if(!directionId || directions.has(directionId) || typeof frame.image?.size !== "number" || !frame.image.size
      || typeof frame.image.type !== "string" || !/^image\/(png|jpeg|webp)$/.test(frame.image.type)) return null;
    directions.add(directionId);
    frames.push({directionId,capturedAt:text(frame.captured_at),image:frame.image});
  }
  return {scenarioId,cameraId,frames,message:null};
}

export function createLiveView({Channel=globalThis.BroadcastChannel}={}){
  const listeners = new Set();
  let channel = null;
  try { channel = typeof Channel === "function" ? new Channel(LIVE_VIEW_CHANNEL) : null; } catch { channel = null; }
  const onMessage = event => {
    const frame = readLiveFrame(event?.data);
    if(frame) for(const listener of [...listeners]) listener(frame);
  };
  channel?.addEventListener("message",onMessage);
  return {
    available:Boolean(channel),
    // 보냈으면 true. 3D 탭이 받았는지는 frame 응답으로만 알 수 있다.
    watch({scenarioId,cameraId}={}){
      if(!channel || !text(scenarioId) || !text(cameraId)) return false;
      try { channel.postMessage({type:"watch",scenario_id:scenarioId,camera_id:cameraId}); return true; }
      catch { return false; }
    },
    subscribe(listener){
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    destroy(){
      listeners.clear();
      channel?.removeEventListener("message",onMessage);
      try { channel?.close(); } catch { /* 이미 닫힌 채널 */ }
      channel = null;
    },
  };
}
