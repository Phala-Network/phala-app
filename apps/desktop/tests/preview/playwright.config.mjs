import { defineConfig } from "@playwright/test";

export default defineConfig({
  testDir: import.meta.dirname,
  workers: 1,
  timeout: 60_000,
  // Of each browser its own: they run at the same time.
  projects: [
    // The whole browser: the small one of tests looks up nothing ahead of time.
    { name: "chromium", outputDir: "../../.nsh/preview-results/chromium", use: { browserName: "chromium", channel: "chromium" } },
    { name: "firefox", outputDir: "../../.nsh/preview-results/firefox", use: { browserName: "firefox" } },
    { name: "webkit", outputDir: "../../.nsh/preview-results/webkit", use: { browserName: "webkit" } },
  ],
  webServer: { command: "node tests/chat/serve.mjs .nsh/preview 8130", cwd: "../..", url: "http://localhost:8130/" },
  use: { baseURL: "http://localhost:8130" },
});
