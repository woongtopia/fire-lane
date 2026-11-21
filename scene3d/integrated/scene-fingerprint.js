/* 저장 시나리오와 배포 버전 파일은 같은 입력·순서로 자료 지문을 계산한다.
   기존 저장본과 호환되도록 중첩 객체 키나 배열을 정렬하지 않는다. */
export async function sceneFingerprint({site,cameraData,profiles,roadsideWalls}) {
  const object=value=>value && typeof value==='object' && !Array.isArray(value);
  if(!object(site) || !object(cameraData) || !Array.isArray(profiles) || !profiles.length
    || !profiles.every(object) || !(roadsideWalls===null || object(roadsideWalls))) {
    throw new Error('장면 지문을 계산할 도로·카메라·차량·고정 환경 자료가 없습니다.');
  }
  const bytes=new TextEncoder().encode(JSON.stringify({site,cameraData,profiles,roadsideWalls}));
  const digest=await crypto.subtle.digest('SHA-256',bytes);
  return Array.from(new Uint8Array(digest),byte=>byte.toString(16).padStart(2,'0')).join('');
}

export async function sceneVersionDocument(inputs) {
  return {format:'firelane.scene3d-version',version:1,scene_fingerprint:await sceneFingerprint(inputs)};
}
