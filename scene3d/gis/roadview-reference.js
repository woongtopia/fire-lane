/* 2026-03 사용자 로드뷰의 외관 참고. 초록 부채꼴로 본 면을 구분했다.
   주소/간판/배치 대응과 아래 치수는 현장 측량·건축물대장 속성이 아니다.
   원본 외곽/높이를 읽어 표시 부품만 만들며 교통·충돌 판정에는 사용하지 않는다. */
const PROFILES = {
  "building:34488:photo-part-A": { profile: "church-white", label: "서석교회 A동 외관 후보", floors: 4,
    directions: ["west", "south"], wall: "white", images: [17, 19] },
  "building:34488:photo-part-B": { profile: "church-metal", label: "서석교회 B동 외관 후보", floors: 2,
    directions: ["west", "south"], wall: "metal", images: [15, 16] },
  "building:5108": { profile: "corner-bakery", label: "코너베이크샵 외관 참고", floors: 2,
    directions: ["east", "south"], wall: "paleBrick", images: [1, 21] },
  "building:5107": { profile: "salabout", label: "SALABOUT 외관 후보", floors: 2,
    directions: ["west", "south"], wall: "concrete", images: [1, 22] },
  "building:13655": { profile: "menji", label: "동계천로 162 멘지 외관 참고", floors: 6,
    directions: ["west", "north"], wall: "concrete", images: [11, 12, 13] },
  "building:1586": { profile: "brick-house", label: "백서로 223 외관 후보", floors: 2,
    directions: ["east", "south"], wall: "redBrick", images: [19] },
  "building:1593": { profile: "brick-house", label: "교회 남쪽 붉은 벽돌 건물 외관 후보", floors: 2,
    directions: ["west", "south"], wall: "redBrick", images: [18, 19] },
  "building:31424": { profile: "grey-office", label: "백서로 235 회색 외벽 후보", floors: 3,
    directions: ["east", "north"], wall: "concrete", images: [14, 16] },
};

export const ROADVIEW_IMAGES = Object.freeze([
  [1, "82fe277c-be56-4d37-a44c-f8da9eb0c47e", "2026-04"],
  [3, "6b24eb65-5554-467f-ade3-9b6f4c8cd47c", "2026-03"],
  [4, "41a7fdd5-0f66-4396-85dd-ad78ed64215f", "2026-03"],
  [5, "f5ea8a32-078d-4ac8-9ab7-8bec19debb33", "2026-03"],
  [6, "cabd442b-7a56-48af-91ec-1cbed9ffc546", "2026-03"],
  [7, "2acdf85c-7c28-46b8-89c1-cf0a492633cc", "2026-03"],
  [8, "0876f096-f8c5-4eb0-9367-3f079814a4a2", "2026-03"],
  [9, "2dc7a148-2c17-48a0-87d2-a5471a1b101f", "2026-03"],
  [11, "80367903-dd0f-4178-93af-039a421e2a41", "2026-03"],
  [12, "d91939c1-87ee-48ec-8725-2fc74323a31e", "2026-03"],
  [13, "777ae36a-0c34-4acb-832a-3dff50814ece", "2026-03"],
  [14, "c15c6665-6bb5-4c4a-aa77-03e4fdfd25f6", "2026-03"],
  [15, "c96d2be7-0c24-4ec1-9bbe-f145fa73ef82", "2026-03"],
  [16, "206ea7af-61f0-4577-83b0-b1755f34c821", "2026-03"],
  [17, "faacc81b-7bef-4985-bb5c-0645c3db3c13", "2026-03"],
  [18, "e6d514c2-6748-4aa0-9da2-a41f983ce34c", "2026-03"],
  [19, "fc7c463c-f2c1-41e6-bcb1-1a5cf6eba203", "2026-03"],
  [20, "089957a5-4edb-459b-b049-14e12cf1c8f6", "2026-03"],
  [21, "b040f70d-b232-43f6-b887-d6f8ff3dd948", "2026-03"],
  [22, "955d08f5-0484-42e9-b4c8-7ebecf8e33e5", "2026-03"],
].map(([number, file, captureMonth]) => Object.freeze({ number,
  file: `codex-clipboard-${file}.png`, captureMonth, source: "user_supplied_naver_roadview" })));

const DIRECTIONS = { east: [1, 0], west: [-1, 0], north: [0, 1], south: [0, -1] };

/** 실측 각도가 아닌, 사진에 보이는 도로 쪽 외벽 선택. 입력 링 방향에 독립적이다. */
export function roadviewFaces(ring, directions) {
  const area2 = ring.reduce((sum, a, i) => {
    const b = ring[(i + 1) % ring.length];
    return sum + a[0] * b[1] - b[0] * a[1];
  }, 0);
  const edges = [];
  for (let i = 0; i < ring.length; i++) {
    const a = ring[i], b = ring[(i + 1) % ring.length];
    const dx = b[0] - a[0], dy = b[1] - a[1], length = Math.hypot(dx, dy);
    if (length < 2.6) continue;
    const sign = area2 > 0 ? 1 : -1;
    const outward = [sign * dy / length, -sign * dx / length];
    const directionIndex = directions.findIndex((key) =>
      outward[0] * DIRECTIONS[key][0] + outward[1] * DIRECTIONS[key][1] > 0.65);
    if (directionIndex !== -1) edges.push({ a: [...a], b: [...b], outward, length, directionIndex });
  }
  // 가장 먼저 적은 도로 면 중 긴 면을 입구 참고 면으로 사용한다.
  return edges.sort((a, b) => a.directionIndex - b.directionIndex || b.length - a.length)
    .map(({ a, b, outward }) => ({ a, b, outward }));
}

export function getRoadviewBuildingReference(building) {
  const entry = PROFILES[building.id];
  if (!entry || !Number.isFinite(building.height_m) || building.height_m <= 0) return null;
  const faces = building.polygons.flatMap((rings) => roadviewFaces(rings[0], entry.directions));
  if (!faces.length) return null;
  return { profile: entry.profile, label: entry.label, floors: entry.floors, wall: entry.wall,
    imageNumbers: [...entry.images], faces, height_m: building.height_m,
    status: "PHOTO_APPEARANCE_ESTIMATE", dimensions: "illustrative_not_surveyed" };
}

export function getRoadviewSiteReference() {
  // 도로 폭 띠를 침범하지 않는 표시선. 실제 필지 경계/울타리 끝점으로 사용하지 않는다.
  return {
    status: "PHOTO_APPEARANCE_ESTIMATE", imageNumbers: [14, 15, 16, 17],
    fences: [
      { label: "교회 서쪽 돌기단·흰 울타리", style: "white", baseHeight: 0.5, height: 1.15,
        points: [[4.9, 25], [5.8, 50], [6.7, 75], [7.7, 100], [8.2, 112]] },
      { label: "북서 주차장 초록 울타리", style: "green", baseHeight: 0.15, height: 1.2,
        points: [[0.4, 128.5], [0.2, 124], [0, 118.5], [-10, 118.5], [-21.5, 120]] },
      { label: "교회 북서쪽 초록 울타리", style: "green", baseHeight: 0.1, height: 1.2,
        points: [[8.4, 113.5], [8.6, 118.8], [15.8, 118.6]] },
    ],
    paving: [
      { label: "교회 앞 포장 참고", bounds: [8.5, 30, 24, 86], material: "asphalt", height: 0.015 },
      { label: "북서 주차장 포장 참고", bounds: [-21, 120.3, -0.3, 128.5], material: "concrete", height: 0.015 },
    ],
  };
}
