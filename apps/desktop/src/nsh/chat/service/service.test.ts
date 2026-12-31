// Which requests go out again, and that every answer is read to its end.
import { expect, test } from "nsh/test";
import { ChatError } from "../engine/types";
import { type SealedReply, type ServicePlatform, Unanswered } from "./channel";
import type { VaultChats } from "./chats";
import { newAccountKey, holdKey } from "./keys";
import { createService, inVault, type Service, type VaultService } from "./service";
import { serviceTransport } from "./transport";
import { deleteVault } from "./vaults";

const instance = "https://chat.example";

/** A service whose channel gives these answers in turn. */
function answering(...answers: (SealedReply | ChatError)[]) {
  const sent: string[] = [];
  const platform = {
    openChannel: () => ({
      confirm: async () => {},
      async send({ method, path }) {
        sent.push(`${method} ${path}`);
        const answer = answers.shift()!;
        if (answer instanceof ChatError) throw answer;
        return answer;
      },
    }),
  } as Pick<ServicePlatform, "openChannel"> as ServicePlatform;
  return { sent, service: createService(platform, instance, "one") };
}

/** Tells whether somebody read to its end. */
function empty() {
  let ended = false;
  const body = new ReadableStream<Uint8Array>({ pull(controller) { ended = true; controller.close(); } }, { highWaterMark: 0 });
  return { answer: { status: 204, body }, ended: () => ended };
}

test("a request without an answer goes out once more, a write too", async () => {
  const { answer, ended } = empty();
  const { sent, service } = answering(new Unanswered(), answer);
  await service.send({ method: "PUT", path: "/one", body: {}, instance });
  expect(sent).toEqual(["PUT /one", "PUT /one"]);
  expect(ended()).toBe(true);
});

test("it goes out no third time, and not again when that would cost twice, an answer began or the caller left", async () => {
  const silent = answering(new Unanswered(), new Unanswered());
  await expect(silent.service.send({ method: "PUT", path: "/one", instance })).rejects.toThrow("could not be reached");
  expect(silent.sent.length).toBe(2);

  const costly = answering(new Unanswered());
  await expect(costly.service.send({ method: "POST", path: "/one", once: true, instance })).rejects.toThrow("could not be reached");
  expect(costly.sent.length).toBe(1);

  const cut = answering(new ChatError("interrupted", "cut"));
  await expect(cut.service.send({ method: "PUT", path: "/one", instance })).rejects.toThrow("cut");
  expect(cut.sent.length).toBe(1);

  const left = answering(new Unanswered());
  await expect(left.service.send({ method: "GET", path: "/one", instance, signal: AbortSignal.abort() })).rejects.toThrow();
  expect(left.sent.length).toBe(1);
});

test("a vault is deleted only when that is certain", async () => {
  const vault = "01941a00-0000-7000-8000-000000000001";
  const key = await holdKey(newAccountKey(), { vault, version: 1 });
  const json = (status: number, value: object): SealedReply => ({ status, body: new Response(JSON.stringify(value)).body! });
  const locked = () => json(403, { error: { kind: "locked", message: "Locked." } });
  const page = (more: boolean, ...ids: string[]) => json(200, { more, vaults: ids.map((id) => ({ id, created_on: "2026-12-30", used_on: "2026-12-30", key_version: 1, wraps: [] })) });
  const lost = () => new Unanswered();
  const remove = async (...answers: (SealedReply | ChatError)[]) => {
    const { sent, service } = answering(...answers);
    const here = { ...service, send: (ask) => service.send({ ...ask, instance }), ask: (ask) => service.ask({ ...ask, instance }) } as Service;
    return { result: await deleteVault(here, key).catch((error: Error) => error.message), requests: sent.length };
  };
  expect(await remove(empty().answer)).toEqual({ result: true, requests: 1 });
  // Without a lost answer it only means that the key is not the vault's.
  expect(await remove(locked())).toEqual({ result: "Locked.", requests: 1 });
  expect(await remove(lost(), empty().answer)).toEqual({ result: true, requests: 2 });
  expect(await remove(lost(), locked(), page(true, "a"), page(false, "b"))).toEqual({ result: true, requests: 4 });
  expect(await remove(new ChatError("interrupted", "cut"), locked(), page(false))).toEqual({ result: true, requests: 3 });
  expect(await remove(lost(), locked(), page(true, "a"), page(false, vault))).toEqual({ result: "Locked.", requests: 4 });
  expect(await remove(lost(), locked(), page(true, "a"), lost(), lost())).toEqual({ result: false, requests: 5 });
  expect(await remove(lost(), lost())).toEqual({ result: false, requests: 2 });
});

test("a message goes out without its level of thinking when an instance does not know that yet, and any other refusal stands", async () => {
  const refused = (kind: string): SealedReply => ({ status: 400, body: new Response(JSON.stringify({ error: { kind, message: kind } })).body! });
  const begun = (): SealedReply => ({ status: 201, body: new Response(JSON.stringify({ instance, started_at: 5 })).body! });
  const start = async (thinking: string | undefined, ...answers: SealedReply[]) => {
    const asked: unknown[] = [];
    const vault = inVault(answering(...answers).service, Promise.resolve("secret"), () => {});
    const transport = serviceTransport({
      service: {} as Service, chats: {} as VaultChats, platform: {} as ServicePlatform,
      inVault: { ...vault, open: (ask) => { asked.push((ask.body as { reasoning?: unknown }).reasoning); return vault.open({ ...ask, instance }); } } as VaultService,
    });
    const result = await transport.start({ id: "run", model: "m", messages: [], thinking }, new AbortController().signal).catch((error: ChatError) => error.kind);
    return { result, asked };
  };
  const started = { startedAt: 5, created: true };
  expect(await start("max", begun())).toEqual({ result: started, asked: [{ effort: "max" }] });
  expect(await start("off", refused("invalidRequest"), begun())).toEqual({ result: started, asked: [{ enabled: false }, undefined] });
  expect(await start("max", refused("reasoningUnsupported"))).toEqual({ result: "reasoningUnsupported", asked: [{ effort: "max" }] });
  expect(await start(undefined, refused("invalidRequest"))).toEqual({ result: "invalidRequest", asked: [undefined] });
});
