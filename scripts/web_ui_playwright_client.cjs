#!/usr/bin/env node
"use strict";

const fs = require("node:fs");
const path = require("node:path");
const { chromium } = require("playwright");

const VIEWPORTS = [
  { name: "desktop", width: 1440, height: 900 },
  { name: "tablet", width: 768, height: 1024 },
  { name: "mobile", width: 390, height: 844 }
];

function option(name) {
  const index = process.argv.indexOf(name);
  return index >= 0 ? process.argv[index + 1] : undefined;
}

async function main() {
  const url = option("--url");
  const outputDirectory = option("--output-dir");
  const waitMs = Number.parseInt(option("--wait-ms") ?? "500", 10);
  if (!url || !outputDirectory || !Number.isInteger(waitMs) || waitMs < 0 || waitMs > 5_000) {
    throw new Error("--url, --output-dir, 0~5000 범위의 --wait-ms가 필요합니다.");
  }
  fs.mkdirSync(outputDirectory, { recursive: true });
  const browserPath = process.env.R2STUDIO_WEB_UI_QA_BROWSER_PATH?.trim();
  const browser = await chromium.launch({ headless: true, ...(browserPath ? { executablePath: browserPath } : {}) });
  try {
    const results = [];
    for (const viewport of VIEWPORTS) {
      const page = await browser.newPage({ viewport: { width: viewport.width, height: viewport.height }, deviceScaleFactor: 1 });
      const consoleErrors = [];
      page.on("console", (message) => {
        if (message.type() === "error") consoleErrors.push({ text: message.text().slice(0, 1_000), location: message.location() });
      });
      page.on("pageerror", (error) => consoleErrors.push({ text: error.message.slice(0, 1_000), location: null }));
      await page.goto(url, { waitUntil: "networkidle", timeout: 20_000 });
      if (waitMs > 0) await page.waitForTimeout(waitMs);
      const metrics = await page.evaluate(() => ({
        viewportWidth: window.innerWidth,
        scrollWidth: document.documentElement.scrollWidth,
        scrollHeight: document.documentElement.scrollHeight,
        focusableCount: document.querySelectorAll("a[href], button:not([disabled]), input:not([disabled]), select:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex='-1'])").length
      }));
      const screenshot = `${viewport.name}.png`;
      await page.screenshot({ path: path.join(outputDirectory, screenshot), fullPage: true });
      results.push({ ...viewport, screenshot, horizontalOverflow: metrics.scrollWidth > metrics.viewportWidth, focusableCount: metrics.focusableCount, consoleErrors });
      await page.close();
    }
    fs.writeFileSync(path.join(outputDirectory, "result.json"), `${JSON.stringify({ schemaVersion: "web-ui-qa-browser-result.v1", url, viewports: results }, null, 2)}\n`, "utf8");
  } finally {
    await browser.close();
  }
}

main().catch((error) => {
  console.error(error instanceof Error ? error.stack ?? error.message : String(error));
  process.exitCode = 1;
});
