/* 배포된 통합 3D의 자료 지문. 계약: src/contracts/scene_version.schema.json.
   제공 파일이 없거나 올바르지 않으면 저장 시나리오의 호환성을 추정하지 않는다. */
const UNAVAILABLE="현재 3D 자료 버전을 확인하지 못했습니다. 시나리오·카메라 새로고침으로 다시 확인해 주세요.";
const INVALID="현재 3D 자료 버전 정보의 형식이 올바르지 않습니다. 서버 배포 정보를 확인해 주세요.";

export async function readSceneVersion({pageUrl=globalThis.location?.href,
  fetchImpl=(...args)=>globalThis.fetch(...args),signal}={}){
  signal?.throwIfAborted();
  let target;
  try{
    const page=new URL(pageUrl);
    if(!["http:","https:"].includes(page.protocol))throw new Error();
    target=new URL("/scene3d/integrated/scene-version.json",page.origin);
  }catch{
    throw new Error("공통 서버 주소에서 현재 3D 자료 버전을 확인해 주세요.");
  }
  let response;
  try{
    response=await fetchImpl(target.href,{credentials:"same-origin",cache:"no-store",redirect:"error",signal});
    signal?.throwIfAborted();
  }catch{
    signal?.throwIfAborted();
    throw new Error(UNAVAILABLE);
  }
  if(response.status===404){
    throw new Error("현재 3D 자료 버전 정보가 서버에 없습니다. 서버 배포 후 다시 확인해 주세요.");
  }
  if(!response.ok)throw new Error(UNAVAILABLE);
  const mediaType=response.headers.get("Content-Type")?.split(";")[0].trim().toLowerCase();
  if(mediaType!=="application/json")throw new Error(INVALID);
  let value;
  try{
    value=await response.json();
    signal?.throwIfAborted();
  }catch{
    signal?.throwIfAborted();
    throw new Error(INVALID);
  }
  if(!value || typeof value!=="object" || Array.isArray(value)
    || Object.keys(value).length!==3
    || value.format!=="firelane.scene3d-version" || value.version!==1
    || typeof value.scene_fingerprint!=="string" || value.scene_fingerprint.length!==64
    || !/^[a-f0-9]{64}$/.test(value.scene_fingerprint))throw new Error(INVALID);
  return value.scene_fingerprint;
}
