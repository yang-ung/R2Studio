import { resolve } from "node:path";
import react from "@vitejs/plugin-react";
import { defineConfig } from "vite";

const workspace = process.env.R2STUDIO_VERIFIER_WORKSPACE_ROOT;
const buildOutput = process.env.R2STUDIO_VERIFIER_BUILD_OUTPUT;

if (!workspace || !buildOutput) {
  throw new Error("control-plane Vite profile에 workspace와 build output 환경 변수가 필요합니다.");
}

/**
 * 후보 Vite config·HTML entry를 읽지 않는다. image-owned entry가 candidate main.tsx만
 * 고정해 config/plugin/entry 선택으로 build 의미를 축소하는 우회를 막는다.
 */
export default defineConfig({
  root: resolve(workspace),
  plugins: [react()],
  build: {
    outDir: resolve(buildOutput),
    emptyOutDir: true,
    sourcemap: false,
    rollupOptions: { input: resolve(workspace, "web", "src", "main.tsx") }
  }
});
