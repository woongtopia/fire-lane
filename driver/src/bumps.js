/* 과속방지턱 안내. 경로 위에 과속방지턱이 있으면 그 앞에서 한 번 알린다.
   도로 판정(폭·색)이나 경로 계산과는 관계없다. 길을 고르는 데 쓰지 않고 알리기만 한다.

   자료: data/speedBumps.json — 동구청 건설과 공개 자료 '과속방지턱정보_전남광주동구.csv'(342곳)에서
   종류·도로명·설치장소·좌표만 옮긴 것이다. 데이터기준일자가 2023-04-05 라 그 뒤에 새로 생기거나
   없어진 방지턱은 들어 있지 않다.
   출처: 공공데이터포털 '전국과속방지턱표준데이터'(https://www.data.go.kr/data/15028195/standard.do,
   내려받기 https://file.localdata.go.kr/file/speed_bump_info/info). 이용허락범위 제한 없음·무료(2026-12-01 확인).

   자료의 높이는 한 곳만 빼고 모두 0 으로 비어 있어 쓰지 않는다. */
import SPEED_BUMPS from "./data/speedBumps.json";
import { metersBetween } from "./guidance.js";

/* 실제 턱이 있는 종류. '가상형'은 도색만 있고 턱이 없어 알리지 않는다(자료의 과속방지턱형태구분). */
const REAL_TYPE = "원호형";
/* 방지턱 자리가 경로 선에서 이 거리 안이면 경로 위에 있는 것으로 본다.
   이 자료를 팀 도로 자료와 겹쳐 보면 도로 가까이의 방지턱은 모두 도로 선에서 5m 안에 있고,
   그다음으로 가까운 것은 8m 를 넘는다(2026-11-26 확인). 그 사이인 8 로 잡았다. 옆 골목의 방지턱이 걸리지 않게 좁게 둔다. */
const ON_ROUTE_M = 8;
/* 같은 길에 이 거리 안으로 이어지는 방지턱은 하나로 센다(연속 설치). 다른 팀원의 내비(web/navi)가 쓰던 안내용 값이다. */
const MERGE_M = 60;

/* 점 p 에서 경로 선까지 가장 가까운 자리. atM: 출발점에서 그 자리까지의 거리, offM: 선에서 떨어진 거리. */
function nearestOnLine(line, p) {
  const { coordinates, distances } = line;
  let best = { atM: 0, offM: Infinity };
  for (let i = 0; i < coordinates.length - 1; i++) {
    const a = coordinates[i];
    const b = coordinates[i + 1];
    const span = distances[i + 1] - distances[i];
    if (span <= 0) continue;
    /* 선분 위에서 p 와 가장 가까운 자리의 비율. 좌표 차이가 작아 평면으로 보고 계산한다. */
    const ap = metersBetween(a, p);
    const bp = metersBetween(b, p);
    const t = Math.min(1, Math.max(0, (ap * ap - bp * bp + span * span) / (2 * span * span)));
    const offM = metersBetween([a[0] + (b[0] - a[0]) * t, a[1] + (b[1] - a[1]) * t], p);
    if (offM < best.offM) best = { atM: distances[i] + span * t, offM };
  }
  return best;
}

/* 경로(guidance.js 의 routeLine 결과) 위의 과속방지턱들. atM 은 출발점에서 방지턱까지의 거리(m)다.
   경로 앞쪽부터 차례로 돌려준다. */
export function speedBumpsAlong(line) {
  if (line.coordinates.length < 2) return [];
  const hits = [];
  for (const bump of SPEED_BUMPS) {
    if (bump.type !== REAL_TYPE) continue;
    const { atM, offM } = nearestOnLine(line, bump.c);
    if (offM <= ON_ROUTE_M) hits.push({ atM, c: bump.c });
  }
  hits.sort((a, b) => a.atM - b.atM);
  const bumps = [];
  for (const hit of hits) {
    if (bumps.length && hit.atM - bumps.at(-1).atM < MERGE_M) continue;
    bumps.push(hit);
  }
  return bumps;
}

/* 방지턱이 이 거리 안으로 다가오면 알린다. 가정 속도(시속 30km)로 약 7초 앞이다.
   다른 팀원의 내비가 쓰던 안내용 값이며 측정해서 정한 값이 아니다. */
export const BUMP_AHEAD_M = 60;
export const BUMP_TEXT = "전방에 과속방지턱이 있습니다";
