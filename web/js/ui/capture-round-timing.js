/* 촬영 회차 한 번의 "촬영 요청 → 결과와 경로 표시" 시간을 GIS 시계로 재고 서버에 보고한다
   (#462 G1·G2, DECISIONS §427·§428, 09 §7.2).
   끝은 결과 반영과 경로 다시 그리기 중 늦은 쪽이다. 화면에 표시하지 못한 회차는 그 사유(outcome)로 보고한다.
   시간은 지도·패널에 값을 넘긴 시점이며 브라우저가 실제로 그린 시점까지는 재지 않는다. */

// 서버가 끝났다고 알린 회차 중 GIS가 결과를 화면에 표시하는 상태. 촬영이 실패한 회차도 그 결과를 표시하면 displayed다.
const DISPLAYED=new Set(["completed","partial","failed"]);
// GIS가 표시하지 못한 사유. failed는 촬영 실패가 아니라 GIS 표시 실패다.
const NOT_DISPLAYED=new Set(["cancelled","expired","superseded","failed"]);
// 09 §7.2가 받는 시간의 상한(ms).
const MAX_MS=3600000;
// 서버 Idempotency-Key의 길이 상한(src/firelane_api/idempotency.py KEY_MAX_LENGTH).
const KEY_MAX_LENGTH=128;
// 보고 재전송 간격(ms). 촬영 반복 주기(15초) 안에서 끝나도록 짧게 둔다.
export const DISPLAY_REPORT_RETRY_MS=[2000,5000];
const REPORT_TIMEOUT_MS=15000;

export function formatRoundTiming(record){
  return ["event=capture_round_display",`capture_request_id=${record.capture_request_id}`,`outcome=${record.outcome}`,
    ...["gis_displayed_at","elapsed_ms","results_ms","route_ms"].filter(name=>record[name]!==null)
      .map(name=>`${name}=${record[name]}`)].join(" ");
}

export function createCaptureRoundTiming({now=()=>performance.now(),wallClock=()=>new Date(),
  isRoutePending=()=>false,onRecord=()=>{}}={}){
  // 요청 키별 회차. 화면에 표시될 수 있는 것은 가장 최근에 시작한 회차(latest) 하나다.
  const rounds=new Map();
  let latest=null;
  // 한 회차의 보고 내용은 여기서 한 번만 확정한다. 재전송은 이 값을 그대로 쓴다.
  function finish(key,outcome){
    const entry=rounds.get(key);
    rounds.delete(key);
    if(latest===key)latest=null;
    const {startedAt,resultsAt,routeAt,requestId}=entry;
    const displayed=outcome==="displayed";
    if(displayed && startedAt===null)return; // 복원한 회차는 displayed의 필수 경과 시간을 알 수 없다.
    const end=displayed ? Math.max(resultsAt,routeAt ?? resultsAt) : (entry.leftAt ?? now());
    const ms=at=>startedAt===null || at===null ? null : Math.round(at-startedAt);
    const record={capture_request_id:requestId,outcome,
      gis_displayed_at:displayed ? wallClock().toISOString() : null,
      elapsed_ms:ms(end),results_ms:ms(resultsAt),
      // 이 회차 동안 경로를 다시 그리지 않았으면 화면의 경로가 그대로이므로 비운다.
      route_ms:ms(routeAt)};
    try {onRecord(record);} catch { /* 기록 실패가 촬영 반복을 멈추지 않는다. */ }
  }
  // 회차 번호를 받기 전에 그만둔 회차는 번호가 오면 그때 보고한다.
  function leave(key,outcome){
    const entry=rounds.get(key);
    if(!entry || entry.leaving)return;
    entry.leaving=outcome;
    entry.leftAt=now();
    if(latest===key)latest=null;
    if(entry.requestId)finish(key,outcome);
  }
  return {
    // 같은 요청의 재시도는 처음 보낸 시각을 유지한다. 앞 회차를 표시하기 전에 다음 회차가 시작되면 앞 회차는 밀린 것이다.
    start(key){
      if(rounds.has(key))return;
      if(latest!==null)leave(latest,"superseded");
      rounds.set(key,{startedAt:now(),requestId:null,resultsAt:null,routeAt:null,leaving:null});
      latest=key;
    },
    // 원래 탭에서 접수한 회차는 시작 시각이 없어도 만료·취소 결과를 보고할 수 있다.
    accepted(key,requestId,{restored=false}={}){
      const entry=rounds.get(key);
      if(!entry)return;
      entry.requestId=requestId;
      if(restored)entry.startedAt=null;
      if(entry.leaving)finish(key,entry.leaving);
    },
    // 접수 여부를 모르는 채 버린 시도는 보고할 회차 번호가 없다.
    drop(key){rounds.delete(key);if(latest===key)latest=null;},
    // 종료된 회차를 패널에 반영한 때. 취소·만료는 표시할 결과가 없으므로 그 사유로 끝낸다.
    resultsShown(key,{requestId,status,awaitRoundRoute=false}){
      const entry=rounds.get(key);
      if(!entry || entry.leaving || entry.resultsAt!==null)return;
      entry.requestId=requestId;
      if(!DISPLAYED.has(status)){finish(key,NOT_DISPLAYED.has(status) ? status : "failed");return;}
      entry.resultsAt=now();
      if(awaitRoundRoute){
        // 공용 신고에서는 이전 확정 도로로 다시 그린 신호가 이 회차의 경로를 대신할 수 없다.
        entry.awaitRoundRoute=true;
        entry.routeAt=null;
        return;
      }
      if(!isRoutePending())finish(key,"displayed");
    },
    roundRouteShown(key){
      const entry=rounds.get(key);
      if(!entry?.awaitRoundRoute || entry.leaving)return;
      entry.routeAt=now();
      finish(key,"displayed");
    },
    routeShown(){
      const entry=rounds.get(latest);
      if(!entry || entry.awaitRoundRoute)return;
      entry.routeAt=now();
      if(entry.resultsAt!==null && !isRoutePending())finish(latest,"displayed");
    },
    // GIS가 표시를 마치기 전에 그만둔 회차(도착지 변경·상황 종료·끝내기는 cancelled, 오류로 멈춘 채 버리면 failed).
    abandoned(key,outcome){if(NOT_DISPLAYED.has(outcome))leave(key,outcome);},
  };
}

/* 확정한 기록을 POST /capture-requests/{capture_request_id}/display로 보낸다(09 §7.2).
   회차마다 키 하나를 쓰고 재전송은 같은 키·같은 본문으로 보낸다. 보고 실패는 촬영과 화면을 멈추지 않는다. */
export function createDisplayReporter({request,schedule=setTimeout,retryMs=DISPLAY_REPORT_RETRY_MS,
  log=line=>console.info(line),warn=line=>console.warn(line)}={}){
  if(typeof request!=="function")throw new TypeError("표시 보고 API가 필요합니다.");
  const inRange=value=>value===null || Number.isSafeInteger(value) && value>=0 && value<=MAX_MS;
  // 연결 실패·시간 초과·서버 과부하만 다시 보낸다. 404·409·422는 같은 본문으로 다시 보내도 같다.
  const retryable=error=>!error?.status || error.status===408 || error.status===429 || error.status>=500;
  const say=(sink,line)=>{try {sink(line);} catch { /* 콘솔 오류는 넘어간다. */ }};
  return async function report(record){
    say(log,formatRoundTiming(record));
    const {capture_request_id:id,outcome}=record;
    let {gis_displayed_at,elapsed_ms,results_ms,route_ms}=record;
    const times=[elapsed_ms,results_ms,route_ms];
    if(outcome==="displayed"){
      // 상한을 넘은 표시 시간은 값을 고쳐 보내지 않는다.
      if(!times.every(inRange)){say(warn,`event=capture_display_report capture_request_id=${id} result=skipped reason=out_of_range`);return false;}
    } else [elapsed_ms,results_ms,route_ms]=times.map(value=>inRange(value) ? value : null);
    const body={outcome,gis_displayed_at,elapsed_ms,results_ms,route_ms};
    const idempotencyKey=`display-${id}`.slice(0,KEY_MAX_LENGTH);
    for(let attempt=0;;attempt++){
      try {
        await request(`/capture-requests/${encodeURIComponent(id)}/display`,
          {method:"POST",body,idempotencyKey,signal:AbortSignal.timeout(REPORT_TIMEOUT_MS)});
        return true;
      } catch(error){
        const last=attempt>=retryMs.length || !retryable(error);
        say(warn,`event=capture_display_report capture_request_id=${id} result=${last ? "failed" : "retry"} `
          +`attempt=${attempt+1} status=${error?.status ?? 0} code=${error?.code ?? error?.name ?? "error"}`);
        if(last)return false;
        await new Promise(resolve=>schedule(resolve,retryMs[attempt]));
      }
    }
  };
}
