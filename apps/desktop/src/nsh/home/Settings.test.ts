import { type App, expect, open, test } from "nsh/test";
import { LOADING_STATE, type AppState } from "../../shared/contracts";

const state: AppState = { ...LOADING_STATE, backendConnected: true, protection: { phase: "notProtected", title: "Not protected", tone: "neutral", action: { operation: "start", label: "Start Protection", enabled: true } } };

/** The desktop app with Chat, over a background service that knows only what the settings ask. */
async function start(platform: "macos" | "windows") {
  let launch = { openAtLogin: true, backgroundAtLogin: true, connectOnLaunch: true };
  const answers: Record<string, (params: never) => unknown> = {
    get_state: () => state, tray_available: () => true, get_appearance: () => "system", get_launch_preferences: () => launch, list_agents: () => [],
    set_launch_preference: ({ name, enabled }: { name: string; enabled: boolean }) => (launch = { ...launch, [name]: enabled }), get_app_version: () => "1.0.0",
  };
  const app = await open("../AppWithChat.tsx", { platform, width: 1052, height: 844, modules: {
    "pap-host": {
      "PapHost.call": async (method: string, params: string) => { return JSON.stringify({ result: answers[method]?.(JSON.parse(params) as never) ?? null }); },
      "PapHost.drainEvents": async () => "[]",
      "PapHost.distribution": JSON.stringify({ channel: "direct", nativeUpdates: false, cliRegistration: false, accountPortalLinks: true, sandboxHomeAccess: false, launchAtLogin: true, backgroundAtLogin: true, notifications: true, webUi: true }),
    },
  } });
  await app.waitFor("id:composer", { timeout: 20_000 });
  return app;
}

const inSettings = (app: App) => app.waitUntil(() => app.windowIds().includes("settings"));

test("on a Mac the settings are a window beside the open chat, and what changes there shows in both", async () => {
  const app = await start("macos");
  await app.type("id:composer", "half a thought");
  await app.keyboard.press("mod+,");
  await inSettings(app);
  await app.press("label:Language");
  await app.chooseMenuItem("简体中文");
  await app.waitFor("text:通用");
  await app.waitFor("text:搜索聊天");
  await app.press("label:语言");
  await app.chooseMenuItem("English");
  await app.press("text:Chat");
  await app.waitFor("text:Custom instructions");
  expect(app.value("id:composer")).toBe("half a thought");
  // The other way round: who signs out in the page loses the chat's settings, not the app's.
  await app.press("role:button[Demo]");
  await app.press("text:Signed out");
  await app.waitFor("text:Sign in to Chat to change its settings.");
  await app.press("text:General");
  await app.waitFor("text:Protect on launch");
}, 90_000);

test("a dialog of the settings shows in their window once, and goes with it", async () => {
  const app = await start("macos");
  // Buttons have the system's menus, too.
  await app.press("label:/^Account: /");
  await app.chooseMenuItem("Settings");
  await inSettings(app);
  await app.press("text:Connections");
  await app.press("label:Local API");
  await app.waitFor("text:Local API settings");
  expect(app.count("text:Local API settings")).toBe(1);
  await app.window("settings").pressClose();
  expect(app.windowIds()).toEqual(["main"]);
  expect(app.shows("text:Local API settings")).toBe(false);
  // It opens where it was left.
  await app.keyboard.press("mod+,");
  await inSettings(app);
  await app.waitFor("text:Listener and client access");
}, 90_000);

test("the question before signing out shows in the window that asked, once, and goes with it", async () => {
  const app = await start("macos");
  // With an active link there is something to tick, which the system's alert cannot hold.
  await app.press("text:The quadratic formula");
  await app.press("role:button[Share…]");
  await app.press("role:button[Create link]");
  await app.waitFor("text:The link is ready.");
  await app.keyboard.press("Escape");
  await app.keyboard.press("mod+,");
  await inSettings(app);
  await app.press("text:Account");
  await app.press("role:button[Sign out]");
  await app.waitFor("text:Sign out?");
  expect(app.count("text:Sign out?")).toBe(1);
  await app.window("settings").pressClose();
  expect(app.windowIds()).toEqual(["main"]);
  expect(app.shows("text:Sign out?")).toBe(false);
}, 90_000);

test("a sheet opens from the settings of Chat, and stays", async () => {
  for (const platform of ["macos", "windows"] as const) {
    const app = await start(platform);
    await app.keyboard.press("mod+,");
    await app.press("text:Account");
    await app.press("role:button[Change]");
    await app.waitFor("role:dialog");
    await app.press("label:Close");
    await app.waitUntil(() => app.count("role:dialog") === 0);
  }
}, 90_000);

test("an editor in one window keeps what is written when another opens in the other window", async () => {
  const app = await start("macos");
  await app.keyboard.press("mod+1");
  await app.press("label:Local API settings");
  await app.clear("label:Port");
  await app.type("label:Port", "4999");
  await app.keyboard.press("mod+,");
  await inSettings(app);
  await app.press("label:Notifications");
  await app.waitFor("text:Local API problems");
  expect(app.value("label:Port")).toBe("4999");
  await app.press("role:button[Done]");
  // The same one opens once: two would overwrite each other.
  await app.press("text:Connections");
  await app.press("label:Local API");
  await app.waitUntil(() => app.window("main").state()?.focused === true);
  expect(app.count("label:Port")).toBe(1);
  expect(app.value("label:Port")).toBe("4999");
}, 90_000);

test("an editor in the settings keeps no page and no editor of the main window waiting", async () => {
  const app = await start("macos");
  await app.keyboard.press("mod+,");
  await inSettings(app);
  await app.press("text:Connections");
  await app.press("label:Local API");
  await app.clear("label:Port");
  await app.type("label:Port", "4999");
  await app.keyboard.press("mod+1");
  await app.waitFor("text:Recent usage");
  await app.press("label:Privacy verification");
  await app.keyboard.press("mod+3");
  expect(app.shows("text:Recent usage")).toBe(true);
  await app.press("role:button[Done]");
  await app.waitUntil(() => !app.shows("text:Recent usage"));
  expect(app.value("label:Port")).toBe("4999");
}, 90_000);

test("on Windows they are a page of the only window", async () => {
  const app = await start("windows");
  await app.keyboard.press("mod+,");
  await app.waitFor("text:Protect on launch");
  await app.press("text:Advanced");
  await app.waitFor("text:Reset settings");
  expect(app.windowIds()).toEqual(["main"]);
}, 90_000);

test("a notice shows once, in the window in use, and stays when that one closes", async () => {
  const app = await start("macos");
  await app.press("label:/^Account: /");
  await app.chooseMenuItem("Settings");
  await inSettings(app);
  await app.press("text:Account");
  await app.press("role:button[Billing]");
  await app.waitFor("role:button[Dismiss]");
  expect(app.count("role:button[Dismiss]")).toBe(1);
  await app.window("settings").pressClose();
  expect(app.count("role:button[Dismiss]")).toBe(1);
}, 90_000);
