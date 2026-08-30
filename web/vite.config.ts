import { defineConfig } from "vite";
import react from "@vitejs/plugin-react";

export default defineConfig({ root: "web", plugins: [react()], build: { outDir: "dist", emptyOutDir: true }, server: { host: "0.0.0.0", port: 5173, allowedHosts: ["studio.rsquared.kr"], proxy: { "/api": process.env.API_PROXY_TARGET ?? "http://localhost:3001" } } });
