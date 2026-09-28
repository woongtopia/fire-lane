/* 지점 목록 검색. 원본 번호·선택 상태·GIS 자료를 바꾸지 않는다. */

const LABELS = Object.freeze({
  address: "주소", displayName: "표시명",
});
const normalize = (value) => String(value ?? "").normalize("NFKC").toLowerCase().replace(/\s+/gu, " ").trim();
const textValue = (value) => typeof value === "string" ? value.trim()
  : typeof value === "number" && Number.isFinite(value) ? String(value) : "";

function addressOf(camera) {
  const properties = camera.source_properties;
  const field = "소재지도로명주소";
  if (properties != null && Object.hasOwn(properties, field)) {
    // A present but empty/invalid source address is unknown, not a label fallback.
    return typeof properties[field] === "string" ? properties[field].trim() : "";
  }
  const label = typeof camera.label === "string" ? camera.label.trim() : "";
  return /^주소\s*미상\s*cctv\s*지점\s*\d+$/iu.test(normalize(label)) ? "" : label;
}

/**
 * Ordinary search uses the source road-name address, falling back to an older
 * address label only when the source field is absent. Generated unknown-address
 * labels are never addresses. Direction names serve explicit GCTV aliases only.
 */
export function createCameraSearchIndex(cameras, roadSites) {
  if (!Array.isArray(cameras) || !(roadSites instanceof Map)) {
    throw new TypeError("CCTV 목록과 도로 방향 Map이 필요합니다.");
  }
  return cameras.map((camera, cameraIndex) => {
    const number = cameraIndex + 1;
    const roadSite = roadSites.get(camera.id);
    const directions = Array.isArray(roadSite?.directions) ? roadSite.directions : [];
    const searchFields = [], fieldKeys = new Set();
    const addField = (kind, value, extra = {}) => {
      const text = textValue(value);
      const key = `${kind}:${normalize(text)}`;
      if (!text || fieldKeys.has(key)) return;
      fieldKeys.add(key);
      searchFields.push({ kind, label: LABELS[kind], value: text, ...extra });
    };
    addField("address", addressOf(camera));
    addField("displayName", `GCTV ${String(number).padStart(2, "0")}`, { directionIndex: null });
    directions.forEach((direction, index) => {
      const label = textValue(direction?.label);
      addField("displayName", `GCTV ${number}-${index + 1}${label ? ` · ${label}` : ""}`, { directionIndex: index });
    });

    return {
      cameraId: camera.id, number, label: textValue(camera.label),
      directionCount: directions.length, searchFields,
    };
  });
}

function parseQuery(query) {
  const aliases = [];
  const remainder = normalize(query).replace(
    /(^|\s)(?:gctv|gtv)\s*(\d+)(?:\s*-\s*(\d+))?(?=\s|$)/gu,
    (_match, space, siteNumber, directionNumber) => {
      aliases.push({ number: Number(siteNumber), direction: directionNumber === undefined ? null : Number(directionNumber) });
      return space;
    },
  );
  return { aliases, tokens: remainder.split(/\s+/u).filter(Boolean) };
}

/**
 * AND ordinary query words against the address only, ignoring case/NFKC/extra
 * spaces. Explicit GCTV numbers (or legacy gtv) add exact display constraints.
 * Return copied entries with deduplicated actual match evidence; never renumber.
 */
export function filterCameraSites(index, query) {
  const { aliases, tokens } = parseQuery(query);
  const result = [];
  for (const entry of index) {
    const matches = [], seen = new Set();
    const addMatch = (field) => {
      const key = `${field.kind}:${normalize(field.value)}`;
      if (!seen.has(key)) {
        seen.add(key);
        matches.push({ kind: field.kind, label: field.label, value: field.value });
      }
    };
    let matched = true;
    for (const alias of aliases) {
      if (!Number.isSafeInteger(alias.number) || alias.number < 1 || entry.number !== alias.number
          || (alias.direction !== null && (!Number.isSafeInteger(alias.direction)
            || alias.direction < 1 || alias.direction > entry.directionCount))) {
        matched = false;
        break;
      }
      const field = entry.searchFields.find((item) => item.kind === "displayName"
        && item.directionIndex === (alias.direction === null ? null : alias.direction - 1));
      if (!field) { matched = false; break; }
      addMatch(field);
    }
    if (!matched) continue;
    for (const token of tokens) {
      const fields = entry.searchFields.filter((field) => {
        if (field.kind !== "address") return false;
        const value = normalize(field.value);
        return value.includes(token) || value.replace(/\s+/gu, "").includes(token);
      });
      if (!fields.length) { matched = false; break; }
      fields.forEach(addMatch);
    }
    if (matched) result.push({ ...entry, matches });
  }
  return result;
}
