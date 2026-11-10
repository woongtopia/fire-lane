/* 공개 실행은 브라우저 촬영을 기존 인증 사진 API로 등록한다. 로컬 저장 API를 공개하지 않는다. */
import { getCaptureRegistrationError } from './camera-registration.js';

const DEPLOYMENT_URL = '/scene3d/deployment.json';

export async function readCaptureMode(fetcher = fetch) {
  const response = await fetcher(DEPLOYMENT_URL, {
    method: 'GET', mode: 'same-origin', credentials: 'same-origin', redirect: 'error',
    cache: 'no-store', signal: AbortSignal.timeout(10000),
  });
  // 배포 설정이 없는 기존 PC만 로컬 파일 저장을 사용한다. 오류 응답은 숨기지 않는다.
  if (response.status === 404) return 'local-files';
  if (!response.ok) throw new Error('촬영 실행 설정을 읽지 못했습니다. 페이지를 새로고침하거나 담당자에게 확인해 주세요.');
  let data;
  try { data = await response.json(); }
  catch { throw new Error('촬영 실행 설정이 올바른 JSON이 아닙니다. 담당자에게 확인해 주세요.'); }
  if (!data || typeof data !== 'object' || Array.isArray(data)
      || Object.keys(data).length !== 1 || !['local-files', 'common-api'].includes(data.capture_mode)) {
    throw new Error('촬영 실행 설정의 capture_mode를 확인해 주세요.');
  }
  return data.capture_mode;
}

/** 서버 저장을 하지 않는다. 촬영 이름과 조건은 기존 사진 등록 API 입력에만 사용한다. */
export function prepareApiCapture({ blob, metadata }, uuid = () => crypto.randomUUID()) {
  const camera = metadata?.camera, at = metadata?.captured_at;
  const registrationError = getCaptureRegistrationError(camera);
  if (registrationError) throw new Error(registrationError);
  const installed = camera.position_status === 'USER_PLACED_VIRTUAL'
    || camera.installation?.kind === 'USER_PLACED_VIRTUAL';
  if (!(blob instanceof Blob) || blob.type !== 'image/png' || !blob.size
      || !Number.isSafeInteger(camera?.gctv_number) || camera.gctv_number < 1
      || (installed ? !Number.isSafeInteger(camera.display_number) || camera.display_number < 1
        || camera.display_number !== camera.server_registration.display_number
        : !Number.isSafeInteger(camera?.direction_number) || camera.direction_number < 1)
      || typeof at !== 'string' || !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,3})?Z$/.test(at)
      || !Number.isFinite(Date.parse(at))) {
    throw new Error('등록 CCTV의 촬영 PNG·번호·방향·촬영 시각을 확인해 주세요.');
  }
  const suffix = uuid();
  if (typeof suffix !== 'string' || !/^[a-f0-9-]{36}$/i.test(suffix)) {
    throw new Error('촬영 식별자를 만들지 못했습니다. 다시 촬영해 주세요.');
  }
  return { blob, metadata: structuredClone(metadata),
    filename: `${installed ? `VCCTV${camera.display_number}` : `GCTV${camera.gctv_number}-${camera.direction_number}`}_${at.replace(/[^0-9]/g, '')}_${suffix}.png` };
}
