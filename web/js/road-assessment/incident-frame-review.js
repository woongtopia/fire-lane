import {advanceJudgmentFrames, judgmentCaptureFrame, sameJudgmentTarget} from "./judgment-frame-policy.js";

const targetKey = (roadId, vehicleKey) => JSON.stringify([roadId, vehicleKey]);
const streamKey = (roadId, cameraId, directionId) => JSON.stringify([roadId, cameraId, directionId]);

function reviewedFrame(anchor, frame){
  return frame && frame.photoId === anchor.photoId && frame.photoVersion === anchor.version
    && frame.requestId === anchor.requestId && frame.resultId === anchor.resultId
    ? advanceJudgmentFrames(null, frame) : null;
}

// 이 탭에서 진행 중인 신고에만 적용한다. 공용 서버의 이력 상태와 별개다.
export function createIncidentFrameReview(){
  const judgments = new Map(), listeners = new Set();
  const reuseSources = new WeakMap();
  let incidentId = null, context = null, latest = null, sequence = 0;
  const notify = () => { for(const listener of listeners) listener(); };
  // 접속이 끊기거나 다른 시나리오를 열면 그 장면의 판단을 다른 지도에 쓰지 않는다.
  const inScope = anchor => !anchor || context && anchor.scenarioId === context.config.scenarioId
    && anchor.vehicleProfileId === context.config.vehicleProfileId && anchor.configId === context.config.configId;

  async function observeRound(packet){
    if(!incidentId || !context || (packet.incidentId != null && packet.incidentId !== incidentId)
      || packet.signal?.aborted || packet.contextId !== context.contextId
      || !Number.isSafeInteger(packet.roundIndex) || packet.roundIndex <= (latest?.roundIndex ?? 0)) return;
    const directions = new Map();
    for(const entry of packet.entries){
      const item = entry.item, key = streamKey(item.road_segment_id, item.camera_id, item.direction_id);
      // 같은 회차에 중복된 방향은 어느 사진이 그 프레임인지 확인할 수 없다.
      const frame = judgmentCaptureFrame(entry,packet);
      directions.set(key, directions.has(key) || !frame ? null : {...frame,incidentId});
    }
    const previous = latest;
    const round = {roundIndex:packet.roundIndex, requestId:packet.requestId, directions:new Map()};
    latest = round;
    async function compare(reference,current){
      if(reference.sha256 === current.sha256 || reuseSources.get(current) === reference) return "unchanged";
      try { return await packet.compareFrames(reference,current); }
      catch { return "unavailable"; }
    }
    await Promise.all([...directions].map(async ([key,frame]) => {
      if(frame && frame.sourcePhotoId !== frame.photoId){
        // 탭에서 확인한 같은 방향의 분석 원본과 장면이 일치할 때만 재사용 폭을 신뢰한다.
        const prior = previous?.directions.get(key);
        const source = reuseSources.get(prior) ?? prior;
        if(!source || !sameJudgmentTarget(source,frame) || source.photoId !== frame.sourcePhotoId || source.photoVersion !== frame.sourceVersion
          || source.resultId !== frame.resultId || source.freeWidth !== frame.freeWidth || source.color !== frame.color
          || await compare(source,frame) !== "unchanged") return;
        reuseSources.set(frame,source);
      }
      round.directions.set(key,frame);
    }));
    if(packet.signal?.aborted || latest !== round) return;
    await Promise.all([...judgments.entries()].map(async ([key,tracked]) => {
      const {record, anchor} = tracked;
      if(!anchor || !inScope(anchor) || record.status !== "active") return;
      const frame = round.directions.get(anchor.stream) ?? null;
      if(!tracked.frames){
        tracked.frames = reviewedFrame(anchor,frame);
        return;
      }
      const comparisons = {};
      if(frame){
        const {baseline,candidate} = tracked.frames;
        // 후보 장면과 여전히 같으면 기준 장면과의 비교를 반복할 필요가 없다.
        if(candidate) comparisons.candidate = await compare(candidate,frame);
        if(comparisons.candidate !== "unchanged" && latest === round)
          comparisons.baseline = await compare(baseline,frame);
      }
      if(packet.signal?.aborted || latest !== round || judgments.get(key) !== tracked) return;
      tracked.frames = advanceJudgmentFrames(tracked.frames,frame,packet.roundIndex,comparisons);
      if(tracked.frames.needsReview){
        tracked.record = {...record,status:"needs_review",reviewReason:"persistent_frame_change"};
        notify();
      }
    }));
  }

  function inspect(roadId, vehicleKey){
    const tracked = judgments.get(targetKey(roadId,vehicleKey));
    return tracked && inScope(tracked.anchor) ? tracked.record : null;
  }
  return {
    setIncident(id){
      if(id === incidentId) return;
      incidentId = id; context = null; latest = null; judgments.clear(); notify();
    },
    setCaptureContext(next){
      if(next?.contextId === context?.contextId) return;
      context = next; latest = null;
      for(const tracked of judgments.values()){
        // 촬영을 다시 연결한 사이의 프레임을 연속된 두 장으로 묶지 않는다.
        if(tracked.frames) tracked.frames = {...tracked.frames,lastRound:0,
          lastFrame:tracked.frames.baseline,candidate:null};
      }
      notify();
    },
    save({photo,roadId,vehicleKey,decision,reason,recordId,basedOnResultId=photo?.captureItem?.analysis_result_id}){
      if(!incidentId || !roadId || !vehicleKey || !photo?.url || photo.example
        || !["passable","impassable"].includes(decision))
        return {ok:false,error:"이번 신고의 도로·차량·사진을 확인해 주세요."};
      const item = photo.captureItem;
      let anchor = null, frames = null;
      if(item){
        if(!context || photo.captureContextId !== context.contextId || photo.roadId !== roadId
          || item.camera_id !== photo.siteId || item.road_segment_id !== roadId || item.photo_id !== photo.photoId)
          return {ok:false,error:"판단할 사진의 촬영 문맥이 바뀌었습니다."};
        const stream = streamKey(roadId,photo.siteId,item.direction_id);
        anchor = {stream,photoId:photo.photoId,version:photo.version,requestId:photo.captureRequestId,resultId:basedOnResultId,
          scenarioId:context.config.scenarioId,configId:context.config.configId,vehicleProfileId:context.config.vehicleProfileId};
        frames = reviewedFrame(anchor,latest?.directions.get(stream));
      }
      const record = {id:recordId ?? `incident-${++sequence}`,roadId,vehicleKey,decision,reason,
        photoUrl:photo.url,status:"active",validity:"session",framePolicy:true,expiresAt:null,createdAt:Date.now()};
      judgments.set(targetKey(roadId,vehicleKey),{anchor,frames,record});
      notify();
      return {ok:true,record};
    },
    inspect,
    get(roadId,vehicleKey){
      const record = inspect(roadId,vehicleKey);
      return record?.status === "active" ? record : null;
    },
    revoke(roadId,vehicleKey){
      if(judgments.delete(targetKey(roadId,vehicleKey))) notify();
      return {ok:true};
    },
    observeRound,
    subscribe(listener){ listeners.add(listener); return () => listeners.delete(listener); },
  };
}
