import { defineConfig } from "@playwright/test";

export default defineConfig({
  testDir: import.meta.dirname,
  // The other one is for a service on real hardware: machine.sh.
  testMatch: process.env.CHAT_SETTINGS ? "machine.spec.mjs" : "chat.spec.mjs",
  fullyParallel: true,
  workers: 4,
  timeout: 90_000,
  expect: { timeout: 10_000 },
  projects: ["chromium", "firefox", "webkit"].map((browserName) => ({ name: browserName, use: { browserName } })),
  outputDir: "../../.nsh/run/results",
  // What `nsh package` made. Passkeys need a name: an address is no site for them.
  webServer: { command: "node tests/chat/serve.mjs .nsh/run/web/Phala 8123", cwd: "../..", url: "http://localhost:8123" },
  use: { actionTimeout: 10_000, baseURL: "http://localhost:8123", reducedMotion: "reduce", viewport: { width: 1200, height: 850 }, trace: "retain-on-failure" },
});
