import { type App, expect, open, test } from "nsh/test";
import { LOADING_STATE, type AppState } from "../../shared/contracts";

const state: AppState = { ...LOADING_STATE, backendConnected: true, protection: { phase: "notProtected", title: "Not protected", tone: "neutral", action: { operation: "start", label: "Start Protection", enabled: true } } };

/** The desktop app with Chat, over a background service that knows only what the settings ask. */
async function start(platform: "macos" | "windows", storage?: Record<string, string>) {
  let launch = { openAtLogin: true, backgroundAtLogin: true, connectOnLaunch: true };
  const answers: Record<string, (params: never) => unknown> = {
    chat_short_tokens: () => ({ phala: false, redpill: false }),
    get_state: () => state, tray_available: () => true, get_appearance: () => "system", get_launch_preferences: () => launch, list_agents: () => [],
    set_launch_preference: ({ name, enabled }: { name: string; enabled: boolean }) => (launch = { ...launch, [name]: enabled }), get_app_version: () => "1.0.0",
  };
  const app = await open("../AppWithChat.tsx", { platform, storage, width: 1052, height: 844, modules: {
    "pap-host": {
      "PapHost.call": async (method: string, params: string) => { return JSON.stringify({ result: answers[method]?.(JSON.parse(params) as never) ?? null }); },
      "PapHost.drainEvents": async () => "[]",
      "PapHost.distribution": JSON.stringify({ channel: "direct", nativeUpdates: false, cliRegistration: false, accountPortalLinks: true, sandboxHomeAccess: false, launchAtLogin: true, backgroundAtLogin: true, notifications: true, webUi: true }),
    },
  } });
  await app.waitFor("id:composer", { timeout: 20_000 });
  return app;
}

async function openExample(app: App) {
  await app.waitFor("text:The quadratic formula", { timeout: 20_000 });
  await app.press("text:The quadratic formula");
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
  await openExample(app);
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

/** The sheets of Chat's settings: the part, the button, and the sheet's own title. */
const SHEETS = [
  ["Plan and usage", "role:button[Change]", "Paid by"],
  ["Privacy and security", "role:button[Replace]", "Save your recovery code"],
  ["Chat", "label:Import chats", "Import chats"],
  ["Chat", "label:Open: Archived chats", "Archived chats"],
  ["Chat", "label:Open: Bin", "Bin"],
  ["Privacy and security", "label:Open: Shared links", "Shared links"],
  ["Account", "role:button[Sign out]", "Sign out?"],
] as const;

test("every sheet opens from the settings of Chat, in their window, and stays until it is closed", async () => {
  for (const platform of ["macos", "windows"] as const) {
    const app = await start(platform);
    const system = platform === "macos";
    const choose = (item: string) => system ? app.chooseMenuItem(item) : app.press(`text:${item}`);
    app.onDialog(() => "Make a new code");
    // The lists open only with something in them.
    await openExample(app);
    await app.press("role:button[Share…]");
    await app.press("role:button[Create link]");
    await app.waitFor("text:The link is ready.");
    await app.keyboard.press("Escape");
    for (const [title, item] of [["Flat sourdough", "Archive"], ["Tip calculator", "Move to the bin"]] as const) {
      await app.press(`label:Options for ${title}`);
      await choose(item);
      await app.waitUntil(() => !app.shows(`label:Options for ${title}`));
    }
    await app.keyboard.press("mod+,");
    if (system) await inSettings(app);
    for (const [part, button, title] of SHEETS) {
      await app.press(`role:tab[${part}]`);
      await app.press(button);
      if (!system && button.endsWith("[Replace]")) await app.press("role:button[Make a new code]");
      await app.waitFor(`role:dialog[${title}]`);
      expect([title, app.count("role:dialog")]).toEqual([title, 1]);
      await app.keyboard.press("Escape");
      await app.waitUntil(() => app.count("role:dialog") === 0);
    }
    if (system) await app.window("settings").pressClose();
  }
}, 90_000);

test("the settings stay with the open chats when these are opened anew", async () => {
  const signedIn = async (app: App) => { await app.press("role:button[Continue with Phala]"); await app.waitFor("text:· Alex's workspace", { timeout: 10_000 }); };
  const WAYS: Record<string, (app: App, choose: (item: string) => Promise<unknown>) => Promise<unknown>> = {
    "a new recovery code": async (app) => {
      await app.press("role:tab[Privacy and security]");
      await app.press("role:button[Replace]");
      if (!app.dialogs().length) await app.press("role:button[Make a new code]");
      await app.press("role:button[I wrote it down]");
    },
    "another account": async (app, choose) => {
      await app.press("role:tab[Chat]");
      await app.type("label:Custom instructions", "Of the first account");
      await app.press("label:/^Account: /");
      await choose("Switch account");
      await signedIn(app);
      // The part that is open is that of the other account, too.
      if (!app.shows("role:tab[Chat]")) await app.keyboard.press("mod+,");
      await app.waitUntil(() => app.value("label:Custom instructions") === "");
      await app.press("role:tab[Account]");
    },
    "signing in again": async (app) => {
      await app.press("role:button[Sign out]");
      if (!app.dialogs().length) await app.press("role:dialog >> role:button[Sign out]");
      await app.waitFor("text:Sign in to Chat to change its settings.");
      if (app.shows("role:button[Sign In]")) await app.press("role:button[Sign In]");
      await signedIn(app);
    },
  };
  for (const platform of ["macos", "windows"] as const) for (const [way, replace] of Object.entries(WAYS)) {
    const app = await start(platform);
    const system = platform === "macos";
    app.onDialog(({ buttons }) => buttons.at(-1)!);
    await app.keyboard.press("mod+,");
    await app.press("role:tab[Account]");
    await replace(app, (item) => system ? app.chooseMenuItem(item) : app.press(`text:${item}`));
    await app.waitUntil(() => app.count("role:dialog") === 0);
    if (!app.shows("role:tab[Account]")) await app.keyboard.press("mod+,");
    await app.waitFor("role:tab[Account]");
    await app.press("role:tab[Account]");
    const account = way === "a new recovery code" ? "RedPill" : "Phala";
    expect([platform, way, app.shows("text:Open your chats to change their settings."), app.shows(`text:${account} · alex@example.com`)]).toEqual([platform, way, false, true]);
    await app.press("role:tab[Plan and usage]");
    await app.press("role:button[Change]");
    await app.waitFor("role:dialog[Paid by]");
  }
}, 90_000);

test("a notice that is closed gives the focus to the message field, also after the chats were opened anew", async () => {
  const app = await start("windows");
  await app.keyboard.press("mod+,");
  await app.press("role:tab[Privacy and security]");
  await app.press("role:button[Replace]");
  await app.press("role:button[Make a new code]");
  await app.press("role:button[I wrote it down]");
  await app.waitUntil(() => app.count("role:dialog") === 0);
  await app.press("text:Launch announcement");
  await app.press("label:Options for Flat sourdough");
  await app.press("text:Archive");
  await app.press("label:Dismiss");
  await app.keyboard.press("a");
  expect(app.value("id:composer")).toBe("a");
}, 90_000);

test("links that could not be turned off are told of also after the question or the list was closed, with a way to try again", async () => {
  for (const platform of ["macos", "windows"] as const) for (const [part, button, confirm] of [["Account", "role:button[Sign out]"], ["Privacy and security", "label:Open: Shared links", "Turn off all links"]] as const) {
    const app = await start(platform);
    const system = platform === "macos";
    app.onDialog(({ buttons }) => buttons.at(-1)!);
    await openExample(app);
    await app.press("role:button[Share…]");
    await app.press("role:button[Create link]");
    await app.waitFor("text:The link is ready.");
    await app.keyboard.press("Escape");
    const demo = async (state: string) => { await app.press("role:button[Demo]"); await app.press(`text:${state}`); };
    await demo("Offline");
    await app.keyboard.press("mod+,");
    await app.press(`role:tab[${part}]`);
    await app.press(button);
    if (confirm) {
      await app.press(`role:button[${confirm}]`);
      if (!system) await app.press(`role:alertdialog >> role:button[${confirm}]`);
    } else {
      await app.press("role:checkbox[/^Turn off/]");
      await app.press("role:dialog >> role:button[Sign out]");
    }
    // Whoever closes the question itself is not signed out after it, but with the whole window it goes on.
    const signsOut = system && part === "Account";
    const told = signsOut ? "Your shared links could not be turned off and may still work, so you were not signed out." : "The links could not be turned off and may still work.";
    // The answer comes only after that.
    if (system) await app.window("settings").pressClose();
    else {
      await app.keyboard.press("Escape");
      await openExample(app);
    }
    await app.waitFor(`text:/^${told}/`);
    expect([platform, part, app.windowIds(), app.count("role:dialog")]).toEqual([platform, part, ["main"], 0]);
    if (signsOut) await app.type("id:composer", "Written since");
    await demo("Everything works");
    await app.press("role:button[Try again]");
    await app.waitUntil(() => !app.shows(`text:/^${told}/`));
    if (signsOut) {
      // It asks anew, as much can have changed since, and nobody is signed out before the answer.
      await app.waitFor("role:dialog[Sign out?]");
      await app.waitFor("text:Some of what you wrote or changed is not sent yet and will be lost.");
      await app.press("role:dialog >> role:button[Sign out]");
      await app.waitFor("role:button[Continue with Phala]");
    } else {
      await app.press("role:button[Demo]");
      expect(app.shows("role:button[Continue with Phala]")).toBe(false);
    }
  }
}, 90_000);

test("trying again to sign out with the links waits for the chats to be unlocked, and asks nothing about another account", async () => {
  const app = await start("macos");
  const demo = async (state: string) => { await app.press("role:button[Demo]"); await app.press(`text:${state}`); };
  await openExample(app);
  await app.press("role:button[Share…]");
  await app.press("role:button[Create link]");
  await app.waitFor("text:The link is ready.");
  await app.keyboard.press("Escape");
  await demo("Offline");
  await app.keyboard.press("mod+,");
  await app.press("role:tab[Account]");
  await app.press("role:button[Sign out]");
  await app.press("role:checkbox[/^Turn off/]");
  await app.press("role:dialog >> role:button[Sign out]");
  await app.window("settings").pressClose();
  await app.waitFor("text:/^Your shared links could not be turned off/");

  await demo("On another device");
  await app.press("role:button[Try again]");
  await app.waitFor("role:alert[Unlock your chats]");
  await app.press("role:button[Use passkey]");
  await app.waitFor("id:composer");
  expect(app.count("role:dialog")).toBe(0);

  await app.press("label:/^Account: /");
  await app.chooseMenuItem("Switch account");
  await app.press("role:button[Continue with Phala]");
  await app.waitFor("text:Your chats will appear here.");
  await app.press("role:button[Try again]");
  await app.waitFor("text:/^The links could not be turned off/");
  expect([app.count("role:dialog"), app.count("role:button[Try again]"), app.dialogs().length]).toEqual([0, 0, 0]);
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
  await app.press("role:dialog[Notifications] >> role:button[Close]");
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
  await app.press("role:dialog[Privacy verification] >> role:button[Close]");
  await app.waitUntil(() => !app.shows("text:Recent usage"));
  expect(app.value("label:Port")).toBe("4999");
}, 90_000);

test("a saved Data pane opens Privacy and security", async () => {
  const app = await start("windows", { "settings-pane": "data" });
  await app.keyboard.press("mod+,");
  await app.waitFor("text:Your data");
  expect(app.shows("text:Protect on launch")).toBe(false);
}, 60_000);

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
  await app.press("text:Plan and usage");
  await app.press("label:Open: Billing");
  await app.waitFor("role:button[Dismiss]");
  expect(app.count("role:button[Dismiss]")).toBe(1);
  await app.window("settings").pressClose();
  expect(app.count("role:button[Dismiss]")).toBe(1);
}, 90_000);
