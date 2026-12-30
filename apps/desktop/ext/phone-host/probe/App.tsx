// Uses the module on a phone against the mock service, and writes what happened
// to the log for drive.mjs. It has no controls: the driver starts and kills it.
import { mount, Notifications, signal, Text, View } from "nsh";
import { createNavStack, NavPage, NavStack } from "nsh/base";
import { Haptics } from "nsh/mobile";
import { PhoneKey, PhonePdf, PhoneProbe } from "phone-host";
import { phoneChannel } from "./channel";
import { shareFile } from "./files";
import { phoneStorage } from "./storage";

const SERVICE = "http://127.0.0.1:8790";
const last = signal("starting");
const nav = createNavStack<"first" | "second">(["first"]);

function report(step: string, result: Record<string, unknown> = {}) {
  console.log(`probe ${JSON.stringify({ step, ...result })}`);
  last.set(step);
}

const failure = (error: unknown) => error instanceof Error
  ? { error: "code" in error ? error.code : error.name, message: error.message } : { error: String(error) };

async function attempt(step: string, work: () => Promise<Record<string, unknown>>) {
  try {
    report(step, { ok: true, ...await work() });
    return true;
  } catch (error) {
    report(step, { ok: false, ...failure(error) });
    return false;
  }
}

const channel = phoneChannel(SERVICE);
const api = async (path: string, init?: RequestInit) => {
  const response = await channel.fetch(`${SERVICE}/v1${path}`, init);
  if (!response.ok) throw new Error(`HTTP ${response.status}`);
  return response;
};

async function startRun(model: string) {
  const id = crypto.randomUUID();
  await api(`/runs/${id}`, { method: "PUT", body: JSON.stringify({ model }), headers: { "Content-Type": "application/json" } });
  return id;
}

/** Follows a run to its end; `onEvent` sees each cursor. */
async function follow(id: string, onEvent?: (cursor: number) => void, signal?: AbortSignal) {
  const response = await api(`/runs/${id}/events`, { signal });
  let text = "", buffer = "", state = "";
  const decoder = new TextDecoder();
  for await (const piece of response.body!) {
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

/** A PDF of one page. Its table of objects is missing, as in a damaged file that readers still open. */
const pdf = (text: string) => {
  const page = `BT /F1 12 Tf 50 700 Td (${text}) Tj ET`;
  return new TextEncoder().encode([
    "%PDF-1.7",
    "1 0 obj <</Type/Catalog/Pages 2 0 R>> endobj",
    "2 0 obj <</Type/Pages/Count 1/Kids[3 0 R]>> endobj",
    "3 0 obj <</Type/Page/Parent 2 0 R/MediaBox[0 0 600 800]/Contents 4 0 R/Resources<</Font<</F1 5 0 R>>>>>> endobj",
    `4 0 obj <</Length ${page.length}>> stream\n${page}\nendstream endobj`,
    "5 0 obj <</Type/Font/Subtype/Type1/BaseFont/Helvetica>> endobj",
    "trailer <</Size 6/Root 1 0 R>>",
    "%%EOF",
  ].join("\n"));
};

/** What an earlier start saved, then a new version of it. */
async function saved() {
  const chats = phoneStorage("probe", (current) => new Error(`conflict with ${current.revision}`));
  const [head] = await chats.heads();
  const revision = (head?.revision ?? 0) + 1;
  await chats.write({ chat: "chat", id: "chat", revision, data: `private words ${revision}` });
  if (!head) await chats.writeBlob("chat", "image", "private words");
  return {
    before: head?.data ?? null,
    image: await chats.readBlob("chat", "image"),
    stale: await chats.write({ chat: "chat", id: "chat", revision, data: "" }).then(() => "written", (error: Error) => error.message),
  };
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

/** Reads PDFs, then offers two exports, which the driver closes and shares. */
async function files() {
  await attempt("pdf", async () => {
    const read = await PhonePdf.open(pdf("private words"));
    return { right: read.pages === 1 && (await read.text(0)).trim() === "private words" };
  });
  await attempt("notPdf", async () => { await PhonePdf.open(new TextEncoder().encode("private words")); return {}; });
  await attempt("badName", async () => { await shareFile("../private.md", "private words"); return {}; });
  for (const step of ["closed", "shared"]) {
    report("sharing", { file: step });
    await attempt(step, async () => { await shareFile("private 计划.md", "# private words"); return {}; });
  }
}

async function run() {
  const before = await PhoneKey.state();
  const after = before === "absent" ? await PhoneKey.create() : before;
  report("key", { before, after, fingerprint: await PhoneProbe.keyFingerprint().catch(() => null) });
  if (after !== "ready") return;
  await attempt("samples", async () => { await PhoneProbe.replaySamples(); return {}; });
  await attempt("saved", saved);
  await attempt("signIn", async () => { await PhoneProbe.signIn("mock-token"); return {}; });
  const verified = await attempt("confirm", async () => { await channel.confirm(); return {}; });
  await attempt("models", async () => ({ models: (await (await api("/models")).json()).data.length }));
  if (!verified) return;

  await attempt("reply", async () => {
    const active = (await (await api("/runs")).json()).runs[0]?.id;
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
    const { state } = await (await api(`/runs/${id}/cancel`, { method: "POST" })).json();
    return { error, state };
  });
  await attempt("long", async () => {
    const started = Date.now();
    const reply = await follow(await startRun("mock/long"));
    return { ...reply, ms: Date.now() - started };
  });
  await attempt("signOut", async () => ({
    state: await PhoneKey.clear(),
    models: await api("/models").then(() => "answered", (error: { code?: string }) => error.code),
  }));
  await attempt("left", leavePage);
  await attempt("pressed", notified);
  await files();
}

mount(() => <NavStack state={nav} style={{ flex: 1 }}>
  {(route) => <NavPage title={`The ${route} page`}>
    <View class="flex-1 items-center justify-center bg-background"><Text>{last()}</Text></View>
  </NavPage>}
</NavStack>);
run().then(() => report("done"), (error) => report("done", failure(error)));
