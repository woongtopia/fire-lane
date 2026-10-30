/* 서버 미구현 기간에만 명시적으로 선택하는 합성 JSON 전송기. 실제 API로 전송하지 않는다. */
const copy=value=>structuredClone(value);
const failure=(status,message)=>Object.assign(new Error(message),{status});
export function createCaptureExample(data,{createId=()=>crypto.randomUUID(),now=()=>new Date().toISOString(),
  fetchImpl=(...args)=>fetch(...args),urlApi=globalThis.URL}={}){
  const rounds=new Map(),keys=new Map(),photos=new Map(),jobs=new Map(),roads=new Map(),previous=new Map();
  let counter=0,photoCounter=0,obstacle=false;
  function finish(round){
    for(const item of round.items){
      if(!item.photo_id)continue;
      const record=photos.get(item.photo_id),outcome=data.outcomes[record.exampleOutcome];
      const key=[round.context_id,item.camera_id,item.direction_id,round.vehicle_profile_id,round.config_id,record.exampleOutcome].join(":");
      const old=previous.get(key);
      if(old){
        item.analysis_status="reused";item.analysis_photo_id=old.photo_id;
        item.job_id=old.job_id;item.analysis_result_id=old.analysis_result_id;
      } else {
        item.analysis_status="succeeded";item.job_id=`example-job-${record.exampleNumber}`;item.analysis_result_id=`example-result-${record.exampleNumber}`;
        jobs.set(item.job_id,{job_id:item.job_id,photo_id:item.photo_id,client_run_id:item.client_run_id,status:"succeeded",version:1,
          result:{analysis_result_id:item.analysis_result_id,publication_status:"published",status:"succeeded",
            road_segment_id:item.road_segment_id,vehicle_profile_id:round.vehicle_profile_id,config_id:round.config_id,
            raw_free_width_m:outcome.raw_free_width_m,free_width_m:outcome.free_width_m,color:outcome.ai_color}});
        previous.set(key,copy(item));
      }
      roads.set(item.road_segment_id,{road_segment_id:item.road_segment_id,vehicle_profile_id:round.vehicle_profile_id,version:round.version,
        observation_state:"current",analysis_result_id:item.analysis_result_id,ai_color:outcome.ai_color,
        raw_free_width_m:outcome.raw_free_width_m,free_width_m:outcome.free_width_m,captured_at:item.captured_at});
    }
    const successes=round.items.filter(item=>["succeeded","reused"].includes(item.analysis_status)).length;
    round.status=successes===round.items.length ? "completed" : successes ? "partial" : "failed";
  }
  async function request(path,options={}){
    options.signal?.throwIfAborted();const method=options.method || "GET";
    if(path==="/catalog" && method==="GET")return copy(data.catalog);
    if(path==="/roads/status" && method==="GET")return {items:[...roads.values()].filter(item=>item.vehicle_profile_id===options.query?.vehicle_profile_id).map(copy),next_cursor:null};
    if(path==="/capture-requests" && method==="POST"){
      const body=options.body,key=options.idempotencyKey,signature=JSON.stringify([method,path,body]);
      if(!key)throw failure(400,"예시 요청에도 재전송 키가 필요합니다.");
      if(keys.has(key)){
        const existing=keys.get(key);if(existing.signature!==signature)throw failure(409,"다른 예시 요청에 같은 키를 쓸 수 없습니다.");
        return copy(existing.ack);
      }
      if(body.scenario_id!==data.scenario_id || body.executor_tab_id!==data.executor_tab_id)throw failure(422,"예시 시나리오·탭 ID를 확인해 주세요.");
      const number=++counter,stamp=now(),capture_request_id=`example-capreq-${number}`;
      const round={...copy(body),capture_request_id,status:"pending",version:1,status_path:`/api/v1/capture-requests/${capture_request_id}`,
        created_at:stamp,updated_at:stamp,items:[]};
      for(const cameraId of body.camera_ids){
        const directions=data.directions.filter(item=>item.camera_id===cameraId);
        for(const direction of directions.length ? directions : [{camera_id:cameraId,direction_id:"example-unavailable",road_segment_id:null}]){
          const item={camera_id:cameraId,direction_id:direction.direction_id,road_segment_id:direction.road_segment_id,client_run_id:createId(),
            analysis_status:direction.road_segment_id ? "pending" : "failed",photo_id:null,captured_at:null,scene_version:null,
            analysis_photo_id:null,job_id:null,analysis_result_id:null,reason_code:direction.road_segment_id ? null : "example_direction_missing",
            reason_message:direction.road_segment_id ? null : "이 CCTV는 예시 촬영 방향 자료가 없습니다."};
          if(direction.road_segment_id){
            const n=++photoCounter,outcome=obstacle && direction.obstacle_target ? "blocked" : "clear";
            item.photo_id=`example-photo-${n}`;item.captured_at=stamp;item.scene_version=obstacle ? "example-scene-2" : "example-scene-1";
            photos.set(item.photo_id,{photo_id:item.photo_id,camera_id:cameraId,road_segment_id:item.road_segment_id,version:1,
              source_kind:"simulation",scenario_id:body.scenario_id,scene_version:item.scene_version,captured_at:stamp,label:direction.label,
              image_width:960,image_height:540,masking_status:"not_required",example:true,exampleOutcome:outcome,exampleNumber:n});
          }
          round.items.push(item);
        }
      }
      rounds.set(capture_request_id,round);
      const ack={capture_request_id,context_id:body.context_id,status:"pending",version:1,status_path:round.status_path};
      keys.set(key,{signature,ack});return copy(ack);
    }
    const capture=path.match(/^\/capture-requests\/([A-Za-z0-9_-]+)$/);
    if(capture){
      const round=rounds.get(capture[1]);if(!round)throw failure(404,"예시 촬영 요청이 없습니다.");
      if(method==="PUT"){
        const key=options.idempotencyKey,signature=JSON.stringify([method,path,options.body]);
        if(!key)throw failure(400,"예시 요청에도 재전송 키가 필요합니다.");
        if(keys.has(key)){
          const existing=keys.get(key);if(existing.signature!==signature)throw failure(409,"다른 예시 요청에 같은 키를 쓸 수 없습니다.");
          return copy(existing.ack);
        }
        if(options.body?.status!=="cancelled")throw failure(422,"예시 촬영 요청은 취소 상태로만 변경할 수 있습니다.");
        if(options.body.expected_version!==round.version)throw failure(409,"예시 요청 버전이 바뀌었습니다.");
        round.status="cancelled";round.version++;round.updated_at=now();
        const ack=copy(round);keys.set(key,{signature,ack});return copy(ack);
      }
      if(method!=="GET")throw failure(405,"예시 촬영 요청에서 지원하지 않는 방법입니다.");
      if(round.status==="pending"){round.status="running";round.version++;}
      else if(round.status==="running"){round.version++;finish(round);}
      round.updated_at=now();return copy(round);
    }
    const photo=path.match(/^\/photos\/([A-Za-z0-9_-]+)$/);
    if(photo && photos.has(photo[1]) && method==="GET")return copy(photos.get(photo[1]));
    const job=path.match(/^\/analysis-jobs\/([A-Za-z0-9_-]+)$/);
    if(job && jobs.has(job[1]) && method==="GET")return copy(jobs.get(job[1]));
    throw failure(404,"예시 JSON에 없는 요청입니다.");
  }
  return {request,data,setObstacle:value=>{obstacle=Boolean(value);},
    async loadSource(photo){
      const record=photos.get(photo.photoId);if(!record || photo.version!==record.version)throw failure(404,"예시 사진을 확인할 수 없습니다.");
      const response=await fetchImpl(data.outcomes[record.exampleOutcome].image);
      if(!response.ok)throw failure(response.status,"예시 이미지를 불러오지 못했습니다.");
      const url=urlApi.createObjectURL(await response.blob());return {url,release:()=>urlApi.revokeObjectURL(url)};
    }};
}
