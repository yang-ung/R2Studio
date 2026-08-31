import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
// Cloudflare preview의 개발 자산 캐시가 이전 스타일을 재사용하지 않도록 release key를 URL에 포함한다.
import "./styles.css?release=heartbeat-policy-20260831-2";
import { App } from "./app";

createRoot(document.getElementById("root")!).render(<StrictMode><App /></StrictMode>);
