// Which requests go out again, and that every answer is read to its end.
import { expect, test } from "nsh/test";
import { ChatError } from "../engine/types";
import { dated, NotVerified, type SealedReply, type ServicePlatform, Unanswered } from "./channel";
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
  return { sent, service: createService(platform, [instance], "one") };
}

/** Machines whose channels keep a proof as the real ones do: for its key, until it is too old. */
function machines(...listed: string[]) {
  const world = { now: 0, key: 1, fault: undefined as ChatError | undefined, accepting: listed, down: [] as string[], asked: [] as string[], proofs: [] as string[] };
  const platform = {
    openChannel: (origin: string) => {
      let held: { key: number; until: number } | undefined;
      const proven = dated(async () => {
        if (world.fault) throw world.fault;
        if (!held || held.key !== world.key || world.now >= held.until) {
          held = { key: world.key, until: world.now + 100 };
          world.proofs.push(new URL(origin).hostname);
        }
        return held;
      }, () => world.now);
      return {
        async confirm(_signal: AbortSignal, report: (proof: { at: number }) => void) { report({ at: (await proven()).at }); },
        async send() { await proven(); return empty().answer; },
      };
    },
  } as unknown as ServicePlatform;
  const fetched = globalThis.fetch;
  globalThis.fetch = (async (address: URL) => {
    world.asked.push(address.hostname);
    if (world.down.includes(address.origin)) throw new TypeError("refused");
    return new Response(JSON.stringify({ instances: listed.map((url) => ({ url, accepting: world.accepting.includes(url) })) }));
  }) as unknown as typeof fetch;
  const service = createService(platform, listed, "one");
  const check = async (again: boolean) => {
    let at: number | undefined;
    await service.verify(new AbortController().signal, (proof) => { at = proof.at; }, again);
    return at;
  };
  return { world, service, check, ask: () => service.send({ method: "GET", path: "/one" }), end: () => { globalThis.fetch = fetched; } };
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

test("the start takes the proof that opened the chats, with its own time", async () => {
  const { world, check, ask, end } = machines("https://a.example");
  await ask();
  world.now = 5;
  expect(await check(false)).toBe(0);
  expect(world.proofs).toEqual(["a.example"]);
  end();
});

test("the service proves itself anew when asked to, for another key or machine, after silence or a failed proof, and when the proof is too old", async () => {
  const [a, b] = ["https://a.example", "https://b.example"];
  const anew = async (change: (setting: ReturnType<typeof machines>) => unknown, again = false) => {
    const setting = machines(a);
    await setting.ask();
    setting.world.now = 5;
    await change(setting);
    const at = await setting.check(again);
    setting.end();
    return { at, proofs: setting.world.proofs.length };
  };
  const fresh = { at: 5, proofs: 2 };
  expect(await anew(() => {}, true)).toEqual(fresh);
  expect(await anew(({ world }) => { world.key++; })).toEqual(fresh);
  for (const fault of [new Unanswered(), new NotVerified("another release")]) {
    expect(await anew(async ({ world, ask }) => {
      world.fault = fault;
      await expect(ask()).rejects.toThrow(fault.message);
      world.fault = undefined;
    })).toEqual(fresh);
  }
  expect(await anew(({ world }) => { world.now = 100; })).toEqual({ at: 100, proofs: 2 });

  const { world, service, check, ask, end } = machines(a, b);
  await ask();
  const [first] = world.proofs;
  world.accepting = [a, b].filter((url) => new URL(url).hostname !== first);
  expect(await service.leaveDraining()).toBe(true);
  await check(false);
  expect([...world.proofs].sort()).toEqual(["a.example", "b.example"]);
  end();
});

test("a machine that is down is passed over, whichever it is, and used again after a while", async () => {
  const [a, b] = ["https://a.example", "https://b.example"];
  const clock = Date.now;
  for (const down of [a, b]) {
    // Either may be chosen first.
    for (let count = 0; count < 20; count++) {
      const { world, ask, check, end } = machines(a, b);
      world.down = [down];
      await ask();
      expect(world.proofs).toEqual([new URL(down === a ? b : a).hostname]);
      // Once is enough to know it for a while.
      await check(true);
      await check(true);
      expect(world.asked.filter((asked) => asked === new URL(down).hostname).length <= 1).toBe(true);
      Date.now = () => clock() + 120_000;
      world.down = [down === a ? b : a];
      await check(true);
      Date.now = clock;
      expect(world.proofs.at(-1)).toBe(new URL(down).hostname);
      end();
    }
  }
  const { world, service, ask, end } = machines(a, b);
  world.down = [a, b];
  await expect(ask()).rejects.toThrow("could not be reached");
  // Both were passed over, and one is back.
  world.down = [a];
  await ask();
  expect(world.proofs).toEqual(["b.example"]);
  // It drains, and the only other one is still down.
  world.accepting = [a];
  expect(await service.leaveDraining()).toBe(false);
  // That one is back, and is tried though it was passed over a moment ago.
  world.down = [];
  expect(await service.leaveDraining()).toBe(true);
  await ask();
  expect(world.proofs).toEqual(["b.example", "a.example"]);
  end();
});

test("a vault is deleted only when that is certain", async () => {
  const vault = "01941a00-0000-7000-8000-000000000001";
  const key = await holdKey(newAccountKey(), { vault, version: 1 });
  const json = (status: number, value: object): SealedReply => ({ status, body: new Response(JSON.stringify(value)).body! });
  const locked = () => json(403, { error: { kind: "locked", message: "Locked." } });
  const deleted = (id: string) => json(410, { error: { kind: "vaultDeleted", message: "Deleted." }, vault: id });
  const lost = () => new Unanswered();
  const remove = async (...answers: (SealedReply | ChatError)[]) => {
    const { sent, service } = answering(...answers);
    const here = { ...service, send: (ask) => service.send({ ...ask, instance }), ask: (ask) => service.ask({ ...ask, instance }) } as Service;
    return { result: await deleteVault(here, key).catch((error: Error) => error.message), requests: sent.length };
  };
  expect(await remove(empty().answer)).toEqual({ result: true, requests: 1 });
  // Another device was first.
  expect(await remove(deleted(vault))).toEqual({ result: true, requests: 1 });
  // It only means that the key is not the vault's.
  expect(await remove(locked())).toEqual({ result: "Locked.", requests: 1 });
  expect(await remove(lost(), empty().answer)).toEqual({ result: true, requests: 2 });
  expect(await remove(lost(), deleted(vault))).toEqual({ result: true, requests: 2 });
  expect(await remove(new ChatError("interrupted", "cut"), deleted(vault))).toEqual({ result: true, requests: 2 });
  expect(await remove(lost(), locked())).toEqual({ result: false, requests: 2 });
  expect(await remove(lost(), deleted("another"))).toEqual({ result: false, requests: 2 });
  expect(await remove(lost(), lost())).toEqual({ result: false, requests: 2 });
});

for (const feature of ["links", "document"] as const) test(`a message goes out without ${feature} when an older instance rejects it`, async () => {
  const asked: unknown[] = [];
  const answers = [
    { status: 400, body: new Response(JSON.stringify({ error: { kind: "invalidRequest", message: "" } })).body! },
    { status: 201, body: new Response(JSON.stringify({ instance, started_at: 5 })).body! },
  ];
  const vault = inVault(answering(...answers).service, Promise.resolve("secret"), () => {});
  const transport = serviceTransport({
    service: {} as Service, chats: {} as VaultChats, platform: {} as ServicePlatform,
    inVault: { ...vault, open: (ask) => { asked.push((ask.body as { links?: unknown; document?: unknown })[feature]); return vault.open({ ...ask, instance }); } } as VaultService,
  });
  const options = feature === "links" ? { links: ["https://example.com/"] } : { document: { open: true, token: "a".repeat(64) } };
  expect(await transport.start({ id: "run", model: "m", messages: [], ...options }, new AbortController().signal)).toEqual({ startedAt: 5, created: true, withoutThinking: false });
  expect(asked).toEqual([options[feature], undefined]);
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
  const started = { startedAt: 5, created: true, withoutThinking: false };
  expect(await start("max", begun())).toEqual({ result: started, asked: [{ effort: "max" }] });
  expect(await start("off", refused("invalidRequest"), begun())).toEqual({ result: { ...started, withoutThinking: true }, asked: [{ enabled: false }, undefined] });
  expect(await start("max", refused("reasoningUnsupported"))).toEqual({ result: "reasoningUnsupported", asked: [{ effort: "max" }] });
  expect(await start(undefined, refused("invalidRequest"))).toEqual({ result: "invalidRequest", asked: [undefined] });
});

test("a message goes out without the computer where an older instance takes it over, and the search stays", async () => {
  const refused = (kind: string): SealedReply => ({ status: 400, body: new Response(JSON.stringify({ error: { kind, message: kind } })).body! });
  const begun = (): SealedReply => ({ status: 201, body: new Response(JSON.stringify({ instance, started_at: 5 })).body! });
  const start = async (...answers: SealedReply[]) => {
    const asked: unknown[] = [];
    const vault = inVault(answering(...answers).service, Promise.resolve("secret"), () => {});
    const transport = serviceTransport({
      service: { leaveDraining: async () => true } as unknown as Service, chats: { keyOf: async () => new Uint8Array(1) } as unknown as VaultChats, platform: {} as ServicePlatform,
      inVault: { ...vault, open: (ask) => {
        const { computer, reasoning, search } = ask.body as { computer?: { files: unknown }; reasoning?: unknown; search?: boolean };
        asked.push([ask.path, computer?.files, Boolean(reasoning), search]);
        return vault.open({ ...ask, instance });
      } } as VaultService,
    });
    const computer = { chat: "c", files: [{ id: "f", name: "a.csv" }] };
    await transport.start({ id: "run", model: "m", messages: [], thinking: "max", search: true, computer }, new AbortController().signal);
    return asked;
  };
  const [path, files] = ["/v1/runs/run", [{ id: "f", name: "a.csv" }]];
  expect(await start(begun())).toEqual([[path, files, true, true]]);
  // The new instance drains, and the older one knows neither the files nor the level of thinking.
  expect(await start(refused("service"), refused("invalidRequest"), refused("invalidRequest"), begun())).toEqual([
    [path, files, true, true], [path, files, true, true], [path, undefined, true, true], [path, undefined, false, true],
  ]);
});

test("a message that is being sealed when the computer is turned off goes without it, also on another try", async () => {
  const begun = (): SealedReply => ({ status: 200, body: new Response(JSON.stringify({ instance, started_at: 5 })).body! });
  const start = async (refusals: number) => {
    const off = new AbortController();
    const left: unknown[] = [];
    let sealing = 0;
    const draining = inVault(answering({ status: 503, body: new Response(JSON.stringify({ error: { kind: "service", message: "No." } })).body! }).service, Promise.resolve("secret"), () => {});
    const transport = serviceTransport({
      service: { leaveDraining: async () => true } as unknown as Service, chats: { keyOf: async () => new Uint8Array(1) } as unknown as VaultChats, platform: {} as ServicePlatform,
      inVault: { open: async ({ body, signal }) => {
        // The instance drains, and another one takes the message.
        if (sealing++ < refusals) return draining.open({ method: "GET", path: "/", instance });
        // Pressed while this is on its way through the seal.
        if (!off.signal.aborted) setTimeout(() => off.abort(), 5);
        await new Promise((resolve) => setTimeout(resolve, 15));
        signal!.throwIfAborted();
        left.push(Boolean((body as { computer?: unknown }).computer));
        return begun();
      } } as VaultService,
    });
    await transport.start({ id: "run", model: "m", messages: [], computer: { chat: "c", files: [] } }, new AbortController().signal, off.signal);
    return left;
  };
  expect(await start(0)).toEqual([false]);
  expect(await start(1)).toEqual([false]);
  // Who stops the message sends nothing.
  const stopped = new AbortController();
  stopped.abort();
  const none = serviceTransport({ service: {} as Service, chats: { keyOf: async () => new Uint8Array(1) } as unknown as VaultChats, platform: {} as ServicePlatform, inVault: { open: () => { throw new Error("sent"); } } as unknown as VaultService });
  await expect(none.start({ id: "run", model: "m", messages: [], computer: { chat: "c", files: [] } }, stopped.signal)).rejects.toThrow("abort");
});

