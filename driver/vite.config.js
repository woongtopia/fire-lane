import { defineConfig, loadEnv } from "vite";
import react from "@vitejs/plugin-react";

/* 개발 중에는 이 앱(5173)이 FireLane GIS 서버(기본 8000)의 자료를 /gis 주소로 읽는다.
   GIS 서버는 다른 주소의 화면이 직접 읽는 것을 허용하지 않으므로(CORS),
   Vite 가 /gis 요청을 대신 전달해 준다. 자료를 이 폴더에 복사하지 않는다.
   GIS 서버 주소가 다르면 .env.local 에 GIS_DEV_TARGET 을 적는다.

   신고 연결(공통 API)은 /api 주소로 요청한다. 팀 코드가 화면과 같은 주소의 /api/v1 을 부르기 때문이다.
   기본은 토큰을 대신 들고 있는 로컬 GIS 서버(8010, tools/serve.py --photo-api-token-file)다.
   팀 서버 등 다른 곳에 붙이려면 .env.local 에 API_DEV_TARGET 을 적는다. 토큰은 이 앱에 두지 않는다. */
export default defineConfig(({ mode }) => {
  const env = loadEnv(mode, process.cwd(), "");
  const target = env.GIS_DEV_TARGET || "http://127.0.0.1:8000";
  const apiTarget = env.API_DEV_TARGET || "http://127.0.0.1:8010";
  return {
    plugins: [react()],
    server: {
      port: 5173,
      strictPort: true,
      proxy: {
        "/api": { target: apiTarget, changeOrigin: true },
        "/gis": {
          target,
          changeOrigin: true,
          rewrite: path => path.replace(/^\/gis/, ""),
        },
      },
    },
  };
});
