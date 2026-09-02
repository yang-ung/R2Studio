import { defineConfig } from "vite";
import react from "@vitejs/plugin-react";

export default defineConfig({
  root: "web",
  plugins: [react()],
  build: { outDir: "dist", emptyOutDir: true },
  server: {
    host: "0.0.0.0",
    port: 5173,
    allowedHosts: ["studio.rsquared.kr"],
    proxy: {
      "/api": {
        target: process.env.API_PROXY_TARGET ?? "http://localhost:3001",
        // Browser와 Web proxy는 동일 origin이다. 원래 Origin을 API까지 전달하면 proxy
        // 뒤 API가 이를 직접 cross-origin 요청으로 오인해 default-deny CORS에 막힌다.
        // 외부에서 API를 직접 호출하는 경우에는 기존 API allowlist가 그대로 적용된다.
        headers: { origin: "" }
      }
    }
  }
});
