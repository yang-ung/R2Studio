import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
// 배포된 모바일 브라우저가 이전 Vite CSS를 재사용하지 않도록 화면 계약이 바뀔 때 release key를 갱신한다.
import "./styles.css?release=knowledge-mobile-stack-20260903";
import { App } from "./app";

createRoot(document.getElementById("root")!).render(<StrictMode><App /></StrictMode>);
