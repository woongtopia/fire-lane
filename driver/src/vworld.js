/* 이 앱(운전자 내비)이 쓰는 배경 지도(브이월드) 키. 값을 바꿀 곳은 이 파일 한 곳이다.

   VWORLD_KEY 를 비워 두면 팀 GIS 설정(web/config.js)의 키를 쓴다.
   브이월드 키는 브라우저가 지도를 요청할 때 주소에 그대로 보이는 값이라 숨길 수 없다.
   팀 키도 같은 이유로 web/config.js 에 적혀 있으며, 등록한 서비스 주소로 쓰임을 제한한다.
   키의 만료일과 연장은 브이월드(vworld.kr) 오픈API > 인증키 관리에서 확인한다. */

// 브이월드에서 발급받은 인증키. 따옴표 안에 적는다.
export const VWORLD_KEY = "6AC5DAA5-7732-4988-B4C1-47585194EF68";

// 그 키를 발급받을 때 등록한 서비스 주소.
export const VWORLD_DOMAIN = "https://marscoolcat.github.io";
