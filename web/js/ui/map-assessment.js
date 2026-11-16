/* 기본 GIS의 차량·사진·임시 판단을 표시 복사본과 현재 경로에 함께 반영한다. */
import { S } from "../state.js";
import { createVehicleAssessment } from "./vehicle-assessment.js";
import { buildVerdictLegend } from "./legend.js";
import { refreshAssessmentTooltip } from "./tooltip.js";
import { assessmentRoadId, STATUS_WEIGHT } from "../road-assessment/width-policy.js";

export function createMapAssessment({photoStore,manualReview,getConfirmedRoadColors,getIncidentScenarioId,onRouteChange=() => {}}={}){
  const map = S.map;
  let destroyed = false;
  const vehicle = createVehicleAssessment(refresh,{photoStore,manualReview,getConfirmedRoadColors,getIncidentScenarioId});
  const unsubscribeAI = photoStore?.subscribe(refresh);
  const unsubscribeReview = manualReview?.subscribe(refresh);

  function refresh(){
    if(destroyed) return;
    const result = vehicle.overview(S.DATA.segRaw || []);
    const data = {type:"FeatureCollection",features:result.evaluatedFeatures};
    map.getSource("seg")?.setData(data);
    vehicle.update(result);
    buildVerdictLegend(data);
    refreshAssessmentTooltip(result.evaluatedFeatures,photoStore);
    onRouteChange();
  }

  function options(pending=[]){
    const {edgePolicy} = vehicle.options();
    const current=(properties,context) => {
      const evaluated = edgePolicy(properties,context);
      // 기존 아파트 내부선은 폭·실차 통행을 확인하지 않은 접근 후보다.
      // 일반 도로의 폭 결측과 구분하고, 원래 미확인 후보 표시·연결만 유지한다.
      if(properties.kind !== "apartment_candidate" || vehicle.describe().required == null)
        return evaluated;
      return {denied:false,cost:context.meters*STATUS_WEIGHT.unknown,
        properties:{...evaluated.properties,demo_verdict:"unknown",demo_effective_verdict:"unknown",
          demo_weight:STATUS_WEIGHT.unknown,demo_effective_weight:STATUS_WEIGHT.unknown,
          demo_reason:"아파트 내부 통로 후보 · 폭·차량 통행 미확인",demo_width_source:"apartment_candidate"}};
    };
    const result={vehicle:vehicle.describe(),edgePolicy:current};
    if(!pending.length)return result;
    const waiting=new Map(pending.map(row=>[row.road_segment_id,{id:row.judgment_id,decision:row.decision}]));
    const previous=vehicle.options({get:roadId=>manualReview.get(roadId) ?? waiting.get(roadId)}).edgePolicy;
    result.previousGuidancePolicy=(properties,context)=>{
      const now=current(properties,context);
      const old=waiting.get(assessmentRoadId(properties,context));
      if(!old || properties.kind==="apartment_candidate")return now;
      // 지도와 툴팁은 지금의 AI 판정을 표시한다. 이전 판단은 안내선의 비용·통과 여부만 복원한다.
      const prior=previous(properties,context);
      return {...now,denied:prior.denied,cost:prior.cost,properties:{...now.properties,
        demo_guidance_judgment_id:old.decision==="passable" ? old.id : null}};
    };
    return result;
  }

  function destroy(){
    if(destroyed) return;
    destroyed = true;
    unsubscribeAI?.(); unsubscribeReview?.(); vehicle.destroy();
    refreshAssessmentTooltip([],photoStore);
    map.off?.("remove",destroy);
  }
  map.on("remove",destroy);
  return {options,refresh,destroy,captureVehicleProfileId:()=>vehicle.captureVehicleProfileId()};
}
