import { defineConfig } from "@playwright/test";

// A service on real hardware instead: machine.sh. It is further away.
const machine = Boolean(process.env.CHAT_SETTINGS);
const patience = machine ? 30_000 : 10_000;

export default defineConfig({
  testDir: import.meta.dirname,
  testMatch: machine ? "machine.spec.mjs" : "chat.spec.mjs",
  fullyParallel: true,
  workers: process.env.CI ? 2 : 4,
  retries: process.env.CI ? 1 : 0,
  reporter: process.env.CI ? [["list"], ["json", { outputFile: "../../.nsh/run/report.json" }]] : undefined,
  timeout: 90_000,
  expect: { timeout: patience },
  projects: Object.entries({
    // With a microphone that beeps. WebKit has none for tests.
    chromium: { args: ["--use-fake-device-for-media-stream", "--use-fake-ui-for-media-stream"] },
    firefox: { firefoxUserPrefs: { "media.navigator.streams.fake": true, "media.navigator.permission.disabled": true } },
    webkit: {},
  }).map(([browserName, launchOptions]) => ({ name: browserName, use: { browserName, launchOptions } })),
  outputDir: "../../.nsh/run/results",
  // What `nsh package` made. Passkeys need a name: an address is no site for them.
  webServer: [{ command: "node tests/chat/serve.mjs .nsh/run/web/Phala 8123", cwd: "../..", url: "http://localhost:8123" },
    // The page for shared chats, unless the run is without it.
    ...(machine ? [] : [{ command: "node tests/chat/serve.mjs .nsh/run/share/site 8124", cwd: "../..", url: "http://localhost:8124" }])],
  use: { actionTimeout: patience, baseURL: "http://localhost:8123", reducedMotion: "reduce", viewport: { width: 1200, height: 850 }, trace: "retain-on-failure" },
});
