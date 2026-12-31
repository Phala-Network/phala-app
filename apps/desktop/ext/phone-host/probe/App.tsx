// Uses the module on a phone against the mock service, and writes what happened
// to the log for drive.mjs. It has no controls: the driver starts and kills it.
import { Clipboard, mount, Notifications, signal, Text, View } from "nsh";
import { createNavStack, NavPage, NavStack } from "nsh/base";
import { Haptics } from "nsh/mobile";
import { ChatChannel, ChatCopies, ChatCopy, ChatReceipts, ChatRecords, ChatReleases, ChatValues } from "chat-host";
import { PhoneClipboard, PhoneLock, PhoneProbe } from "phone-host";
import sealed from "./sealed.json" with { type: "json" };
import { deviceValues } from "./src/nsh/chat/device-native";
import { ChatError } from "./src/nsh/chat/engine/types";
import { fromBase64, fromUtf8, readAll, utf8 } from "./src/nsh/chat/service/bytes";
import type { SealedRequest } from "./src/nsh/chat/service/channel";
import { nativeCopy, nativePlatform } from "./src/nsh/chat/service/platform-native";
import { fixedReleases } from "./src/nsh/chat/service/releases";
import { shareFile } from "./src/phone/files";

const SERVICE = "127.0.0.1:8790";
const last = signal("starting");
const nav = createNavStack<"first" | "second">(["first"]);

function report(step: string, result: Record<string, unknown> = {}) {
  console.log(`probe ${JSON.stringify({ step, ...result })}`);
  last.set(step);
}

const failure = (error: unknown) => error instanceof Error
  ? { error: error instanceof ChatError ? error.kind : error.name, message: error.message } : { error: String(error) };

/** A phone cuts the connections of an app it suspends. Like Chat, this asks again, but only once. */
async function attempt(step: string, work: () => Promise<Record<string, unknown>>, again = false): Promise<boolean> {
  try {
    report(step, { ok: true, ...await work() });
    return true;
  } catch (error) {
    if (!again && failure(error).error === "network") return attempt(step, work, true);
    report(step, { ok: false, ...failure(error) });
    return false;
  }
}

const host = { ChatChannel, ChatCopies, ChatCopy, ChatReceipts, ChatRecords, ChatReleases };
const release = JSON.parse(await PhoneProbe.trust(SERVICE));
const { cipher, openChannel } = nativePlatform(host, fixedReleases({ service: [release], gateway: [] }));
const channel = openChannel(`http://${SERVICE}`, "probe");
const never = new AbortController().signal;

async function api(method: SealedRequest["method"], path: string, body?: object, signal = never) {
  const answer = await channel.send({ method, path: `/v1${path}`, headers: { "content-type": "application/json" }, body: body && utf8(JSON.stringify(body)) }, signal);
  if (answer.status >= 300) throw new Error(`HTTP ${answer.status}`);
  return answer.body;
}

const json = async (...request: Parameters<typeof api>) => JSON.parse(fromUtf8(await readAll(await api(...request))));

async function startRun(model: string) {
  const id = crypto.randomUUID();
  await json("PUT", `/runs/${id}`, { model });
  return id;
}

/** Follows a run to its end; `onEvent` sees each cursor. */
async function follow(id: string, onEvent?: (cursor: number) => void, signal?: AbortSignal) {
  const body = await api("GET", `/runs/${id}/events`, undefined, signal);
  let text = "", buffer = "", state = "";
  const decoder = new TextDecoder();
  for await (const piece of body) {
    buffer += decoder.decode(piece, { stream: true });
    const events = buffer.split("\n\n");
    buffer = events.pop()!;
    for (const block of events) {
      const data = block.split("\n").find((line) => line.startsWith("data:"));
      if (!data) continue;
      const { cursor, event } = JSON.parse(data.slice(5));
      if (event.type === "snapshot") text = event.parts[0].text;
      if (event.type === "text") text += event.text;
      if (event.type === "end") state = event.state;
      onEvent?.(cursor);
    }
  }
  return { state, length: text.length, whole: text.startsWith("第0句") && !text.includes("\uFFFD") };
}

/** Opens what every client of the service must open, and what this phone seals itself. */
async function samples() {
  const key = fromBase64(sealed.key);
  const { record, blob } = sealed;
  const recordPlace = { ...record, vault: record.account }, blobPlace = { ...blob, vault: blob.account };
  const opened = [
    await cipher.openRecord(key, recordPlace, fromBase64(record.ciphertext)),
    await cipher.openRecord(key, recordPlace, await cipher.sealRecord(key, recordPlace, utf8(record.content))),
    await cipher.openBlob(key, blobPlace, fromBase64(blob.ciphertext)),
    await cipher.openBlob(key, blobPlace, await cipher.sealBlob(key, blobPlace, utf8(blob.content))),
  ].map(fromUtf8);
  return { same: opened.join() === [record.content, record.content, blob.content, blob.content].join() };
}

/** What an earlier start kept, then a new version of it. */
async function saved() {
  const values = deviceValues(ChatValues);
  const { state, items } = await values.open("probe");
  // The log gets the number alone: the driver looks for the words there.
  const before = Number(items?.find(([key]) => key === "draft")?.[1].split(" ").at(-1) ?? 0);
  if (state === "ready") await values.set("probe", "draft", `private words ${before + 1}`);
  // The service's ciphertext, so it may be readable.
  const copy = nativeCopy(host, sealed.record.account);
  const copied = await copy.getItem("cursor/");
  await copy.setItem("cursor/", "7");
  return { state, before, copied };
}

/** Covers the app switcher, which the driver opens, then asks twice who holds the phone. */
async function lock() {
  const before = await PhoneLock.available();
  report("setUp", { before });
  while (!await PhoneLock.available()) await new Promise((resolve) => setTimeout(resolve, 200));
  await PhoneLock.cover(true);
  report("covered");
  await new Promise((resolve) => setTimeout(resolve, 15_000));
  report("unlocking");
  const passed = await PhoneLock.unlock("Unlock the probe");
  report("again", { passed });
  const refused = await PhoneLock.unlock("Unlock the probe");
  await PhoneLock.cover(false);
  return { passed, refused };
}

/** Shows a notification, which the driver opens. It says nothing of the chat. */
async function notified() {
  const pressed = new Promise<string>((resolve) => Notifications.on("press", ({ id }) => resolve(id)));
  report("asking");
  const permission = await Notifications.requestPermission();
  Haptics.notification("success");
  const shown = await Notifications.show({ id: "chat:1", title: "Phala", body: "Your reply is ready" });
  report("notified", { permission, shown });
  return { id: await pressed };
}

/** Opens a page, which the driver leaves as the phone's user does. */
async function leavePage() {
  nav.push("second");
  report("page");
  while (nav.routes().length > 1) await new Promise((resolve) => setTimeout(resolve, 100));
  return {};
}

/** Offers two exports, which the driver closes and shares. */
async function files() {
  await attempt("badName", async () => { await shareFile("../private.md", "private words"); return {}; });
  for (const step of ["closed", "shared"]) {
    report("sharing", { file: step });
    await attempt(step, async () => { await shareFile("private 计划.md", "# private words"); return {}; });
  }
}

async function run() {
  await attempt("samples", samples);
  const kept = await saved();
  report("saved", kept);
  if (kept.state !== "ready") return;
  // Later starts have it from the phone's key store.
  if (!kept.before) await attempt("signIn", async () => { await PhoneProbe.signIn("mock-token"); return {}; });
  const verified = await attempt("confirm", async () => { await channel.confirm(never, () => {}); return {}; });
  await attempt("models", async () => ({ models: (await json("GET", "/models")).data.length }));
  if (!verified) return;

  await attempt("reply", async () => {
    const active = (await json("GET", "/runs")).runs[0]?.id;
    const id = active ?? await startRun("mock/slow");
    report("following", { resumed: active !== undefined });
    let first = 0;
    const reply = await follow(id, (cursor) => {
      first ||= cursor;
      if (cursor % 10 === 0) report("event", { cursor });
    });
    return { resumed: active !== undefined, first, ...reply };
  });
  await attempt("stop", async () => {
    const id = await startRun("mock/slow");
    const controller = new AbortController();
    const error = await follow(id, () => controller.abort(), controller.signal).then(() => "none", (cause) => cause.name);
    const { state } = await json("POST", `/runs/${id}/cancel`);
    return { error, state };
  });
  await attempt("long", async () => {
    const started = Date.now();
    const reply = await follow(await startRun("mock/long"));
    return { ...reply, ms: Date.now() - started };
  });
  await attempt("signOut", async () => {
    await PhoneProbe.signOut();
    return { models: await json("GET", "/models").then(() => "answered", (error) => failure(error).error) };
  });
  await attempt("left", leavePage);
  await attempt("lock", lock);
  await attempt("copied", async () => {
    await PhoneClipboard.copySecret("private words copied");
    // Android lets an app read it only once its window has the focus, which the lock's screen had.
    let read = await Clipboard.readText();
    for (let left = 20; left && !read; left--) {
      await new Promise((resolve) => setTimeout(resolve, 200));
      read = await Clipboard.readText();
    }
    return { same: read === "private words copied" };
  });
  await attempt("pressed", notified);
  await files();
}

mount(() => <NavStack state={nav} style={{ flex: 1 }}>
  {(route) => <NavPage title={`The ${route} page`}>
    <View class="flex-1 items-center justify-center bg-background"><Text>{last()}</Text></View>
  </NavPage>}
</NavStack>);
run().then(() => report("done"), (error) => report("done", failure(error)));
