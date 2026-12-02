/* 어린이보호구역 시설 안내. 경로가 보호구역 시설 가까이를 지나면 한 번 알린다.
   도로 판정(폭·색)이나 경로 계산과는 관계없다. 길을 고르는 데 쓰지 않고 알리기만 한다.

   자료: data/childZones.json — 동구청 공개 자료 '전남광주통합특별시_동구_어린이보호구역.csv'
   (32곳, 데이터기준일자 2026-03-27)에서 시설 이름·종류·좌표만 옮긴 것이다.
   출처: 공공데이터포털 '전국어린이보호구역표준데이터'의 기관별 파일
   '전남광주통합특별시_동구_어린이보호구역'(https://www.data.go.kr/data/15012891/standard.do).
   이용허락범위 제한 없음·무료(2026-12-01 확인).

   자료에는 구역의 경계가 없고 시설 자리 한 점만 있다. 그래서 '보호구역입니다'라고 하지 않고
   '보호구역 부근입니다'라고만 말한다(다른 팀원의 내비 web/navi 의 domain/context.ts 와 같은 방식). */
import CHILD_ZONES from "./data/childZones.json";
import { metersBetween } from "./guidance.js";

/* 경로가 시설 자리에서 이 거리 안으로 들어오면 '부근'으로 본다.
   150 은 다른 팀원의 내비가 쓰던 안내용 값이며 측정해서 정한 값이 아니다.
   (보호구역은 시설 주 출입문에서 반경 300m 안의 도로 중 일부를 지정하는 것이 원칙이라 그 절반으로 잡은 값이다.) */
const NEAR_M = 150;
/* 경로를 이 간격으로 나눠 시설까지의 거리를 잰다. */
const STEP_M = 10;

/* 경로(guidance.js 의 routeLine 결과)에서 보호구역 시설 가까이를 지나는 구간들.
   fromM·toM 은 출발점에서 그 구간의 시작·끝까지의 거리(m)다. 경로 앞쪽부터 차례로 돌려준다. */
export function childZonesAlong(line) {
  const { coordinates, distances } = line;
  const found = [];
  for (const zone of CHILD_ZONES) {
    let fromM = null;
    let toM = null;
    for (let i = 0; i < coordinates.length - 1; i++) {
      const a = coordinates[i];
      const b = coordinates[i + 1];
      const span = distances[i + 1] - distances[i];
      const steps = Math.max(1, Math.ceil(span / STEP_M));
      for (let step = 0; step <= steps; step++) {
        const t = step / steps;
        const point = [a[0] + (b[0] - a[0]) * t, a[1] + (b[1] - a[1]) * t];
        if (metersBetween(point, zone.c) > NEAR_M) continue;
        const at = distances[i] + span * t;
        if (fromM === null) fromM = at;
        toM = at;
      }
    }
    if (fromM !== null) found.push({ name: zone.name, kind: zone.kind, fromM, toM });
  }
  return found.sort((a, b) => a.fromM - b.fromM);
}

export const childZoneText = zone => `${zone.name} 어린이보호구역 부근입니다`;
