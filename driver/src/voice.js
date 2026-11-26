/* 음성 안내. 브라우저에 들어 있는 글자 읽기 기능(speechSynthesis)으로 안내 문장을 소리 낸다.
   서버나 키를 쓰지 않는다. 목소리는 기기에 깔린 한국어 목소리를 쓰므로 기기마다 다르고,
   한국어 목소리가 없는 기기에서는 소리가 나지 않을 수 있다.

   브라우저는 사용자가 화면을 한 번 누르기 전에는 소리를 내지 못하게 막는다.
   그래서 기본값이 켜짐이어도 첫 안내는 화면을 한 번 누른 뒤부터 들린다(App.jsx 의 unlocked). */

const synth = typeof window !== "undefined" ? window.speechSynthesis : null;
const SAVE_KEY = "firelane-driver.voice";

export const voiceSupported = Boolean(synth && typeof window.SpeechSynthesisUtterance === "function");

/* 켜짐·꺼짐을 기기에 기억해 둔다. 저장을 못 쓰는 환경이면 기본값(켜짐)으로 시작한다. */
export function savedVoiceOn() {
  try { return window.localStorage.getItem(SAVE_KEY) !== "off"; } catch { return true; }
}
export function saveVoiceOn(on) {
  try { window.localStorage.setItem(SAVE_KEY, on ? "on" : "off"); } catch { /* 기억하지 못해도 안내는 한다 */ }
}

/* 읽을 차례를 기다리는 문장들과, 지금 읽는 문장. 브라우저에 한꺼번에 넘기지 않고 여기서 한 문장씩 넘긴다.
   동명동은 회전 간격이 짧아 안내가 몰리는데, 밀린 옛 안내를 늦게 듣는 것은 방해가 되기 때문이다.
   (대기 줄과 급한 안내의 처리 방식은 다른 팀원의 내비 web/navi 의 infra/speech.ts 를 참고했다.) */
const waiting = [];
let current = null;
let currentStartedAt = 0;
/* 기다리는 문장은 이 개수까지만 둔다. 넘치면 가장 오래 기다린 것부터 버린다. */
const MAX_WAITING = 2;

function speakNext() {
  if (current) return;
  const text = waiting.shift();
  if (!text) return;
  const utterance = new window.SpeechSynthesisUtterance(text);
  utterance.lang = "ko-KR";
  const voice = synth.getVoices().find(candidate => candidate.lang?.startsWith("ko"));
  if (voice) utterance.voice = voice;
  /* 끊어서 멈춘 문장의 '끝났다' 신호가 늦게 와도 그 뒤 문장의 차례를 건드리지 않게, 지금 문장일 때만 넘어간다. */
  const done = () => { if (current === utterance) { current = null; speakNext(); } };
  utterance.onend = done;
  utterance.onerror = done;
  current = utterance;
  currentStartedAt = Date.now();
  synth.speak(utterance);
}

/* 문장을 읽는다. 앞 문장을 읽는 중이면 끝난 뒤 이어서 읽는다.
   urgent: 경로가 바뀐 것처럼 바로 알아야 하는 안내. 읽던 것과 기다리던 것을 버리고 바로 읽는다. */
export function speak(text, urgent = false) {
  if (!voiceSupported || !text) return;
  if (urgent) {
    waiting.length = 0;
    current = null;
    synth.cancel();
  } else if (waiting.includes(text)) {
    return;
  } else if (waiting.length >= MAX_WAITING) {
    waiting.shift();
  }
  waiting.push(text);
  speakNext();
}

/* 읽는 중인 것과 기다리는 것을 모두 멈춘다. */
export function stopSpeaking() {
  waiting.length = 0;
  current = null;
  if (voiceSupported) synth.cancel();
}

/* 크롬은 한 문장을 오래(약 15초) 읽으면 소리가 멈춘 채 다음 문장으로 넘어가지 않는 일이 있다.
   한 문장이 이 시간을 넘겨 읽히고 있으면 잠깐 멈췄다 이어서 깨운다. 안내 문장은 대부분 이보다 짧아 평소에는 아무 일도 하지 않는다. */
const WAKE_AFTER_MS = 8000;
/* 브라우저가 문장을 받고도 '끝났다' 신호를 주지 않는 일이 있다(소리가 막혀 있을 때 등).
   넘긴 지 이 시간이 지났는데 읽고 있지도 않으면 그 문장은 끝난 것으로 보고 다음 문장으로 넘어간다.
   이렇게 하지 않으면 그 뒤의 안내가 모두 막힌다. */
const STUCK_AFTER_MS = 1500;
if (voiceSupported) {
  window.setInterval(() => {
    if (!current) return;
    const elapsed = Date.now() - currentStartedAt;
    if (!synth.speaking && !synth.pending) {
      if (elapsed >= STUCK_AFTER_MS) { current = null; speakNext(); }
    } else if (synth.speaking && !synth.paused && elapsed >= WAKE_AFTER_MS) {
      synth.pause();
      synth.resume();
      currentStartedAt = Date.now();
    }
  }, 500);
}

/* 회전까지 남은 거리로 안내 단계를 나눈다. 같은 회전을 멀리서 한 번, 가까이서 한 번, 직전에 한 번 읽는다.
   거리 값은 화면 안내용으로 이 앱이 정한 것이며 도로 판정과는 관계없다. 지금 자리가 가정 속도로
   어림한 값이라 실제 차량과는 시점이 어긋날 수 있다. */
const NEAR_M = 300;
const SOON_M = 50;
export const cueStage = meters => (meters <= SOON_M ? 2 : meters <= NEAR_M ? 1 : 0);

const spokenDistance = meters =>
  meters >= 1000 ? `${(meters / 1000).toFixed(1)}킬로미터` : `${Math.max(10, Math.round(meters / 10) * 10)}미터`;

/* 다음 안내(guidance.js 의 nextInstruction 결과)를 읽을 문장으로 바꾼다. */
export function spokenInstruction(instruction, stage) {
  if (instruction.kind === "arrive") {
    return stage === 2 ? "잠시 후 목적지 부근입니다." : `목적지까지 ${spokenDistance(instruction.distanceM)} 남았습니다.`;
  }
  /* 바로 이어지는 회전이나 도착이 있으면 한 문장으로 묶는다("좌회전 후 우회전"). */
  const follow = { left: " 후 좌회전", right: " 후 우회전", arrive: " 후 목적지" }[instruction.then] || "";
  const turn = (instruction.kind === "left" ? "좌회전" : "우회전") + follow;
  if (stage === 2) return `잠시 후 ${turn}입니다.`;
  const road = stage === 0 && instruction.roadName ? `${instruction.roadName} 방향 ` : "";
  return `${spokenDistance(instruction.distanceM)} 앞 ${road}${turn}입니다.`;
}

export const ARRIVED_TEXT = "목적지 부근에 도착했습니다. 안내를 마칩니다.";
