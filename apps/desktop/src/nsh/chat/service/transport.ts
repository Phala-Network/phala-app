// The engine's transport, over the chat service.
import { sseData } from "../engine/sse";
import { ChatError, type ChatTransport, type Receipt, type RunEvent } from "../engine/types";
import { chatModels, contextOf, reasoningOf } from "../engine/wire";
import { fromUtf8, readAll, toBase64 } from "./bytes";
import type { GatewayReport, SealedReply, ServicePlatform } from "./channel";
import type { VaultChats } from "./chats";
import { lacking } from "./receipts";
import { type Ask, refusedWith, type Service, type VaultService } from "./service";

const REPORT_WAIT = 5_000;
const PUSH_TIME = 8_000;

interface WireRun {
  instance: string;
  started_at: number;
}

export function serviceTransport({ service, inVault, chats, platform }: {
  service: Service;
  inVault: VaultService;
  chats: VaultChats;
  platform: ServicePlatform;
}): ChatTransport {
  /** Where runs live, as far as this device was told. */
  const instances = new Map<string, string>();
  /** Asks the instance that holds the run. */
  const askRun = async (id: string, ask: Omit<Ask, "path" | "secret">, path = ""): Promise<SealedReply> => {
    const send = () => inVault.open({ ...ask, path: `/v1/runs/${id}${path}`, instance: instances.get(id) });
    try {
      return await send();
    } catch (error) {
      const instance = refusedWith(error, "wrongInstance") ? error.answer.run?.instance : undefined;
      if (!instance || instance === instances.get(id)) throw error;
      instances.set(id, instance);
      return send();
    }
  };
  const reports = new Map<string, Promise<GatewayReport>>();
  const reportOf = (digest: string) => {
    let report = reports.get(digest);
    if (!report) {
      const ask = () => inVault.ask<GatewayReport>({ method: "GET", path: `/v1/gateway-reports/${digest}` });
      // Another gateway signed it, and the service gets its report in a moment.
      report = ask().catch(async (error) => {
        if (!refusedWith(error, "notFound")) throw error;
        await new Promise((resolve) => setTimeout(resolve, REPORT_WAIT));
        return ask();
      });
      reports.set(digest, report);
      report.catch(() => reports.delete(digest));
    }
    return report;
  };

  return {
    verify: service.verify,
    listModels: async (signal) => chatModels(await service.ask({ method: "GET", path: "/v1/models", signal })),
    features: (signal) => inVault.ask({ method: "GET", path: "/v1/features", signal }),
    transcribe: ({ type, data }, signal) => inVault.ask({ method: "POST", path: "/v1/transcriptions", body: data, type, once: true, signal }),
    keepPush: (device, address) => inVault.send({ method: "PUT", path: `/v1/push/${device}`, body: { web: { address } }, signal: AbortSignal.timeout(PUSH_TIME) }),
    forgetPush: (device) => inVault.send({ method: "DELETE", path: `/v1/push/${device}`, signal: AbortSignal.timeout(PUSH_TIME) }),
    async start(turn, signal) {
      const store = turn.store && await chats.sealTurn(turn.store, turn.resume ?? false);
      const computer = turn.computer && await chats.keyOf(turn.computer);
      if (turn.computer && !computer) throw new ChatError("service", "The computer was deleted meanwhile.");
      let { thinking, links } = turn;
      const start = () => askRun(turn.id, {
        method: "PUT", signal,
        body: {
          kind: turn.compaction ? "compaction" : undefined, model: turn.model, messages: contextOf(turn), title: turn.title, search: turn.search, links, limit: turn.limit, store, research: turn.research && { steps: turn.research },
          computer: computer ? { chat_id: turn.computer, key: toBase64(computer) } : undefined,
          reasoning: thinking && reasoningOf(thinking),
          parts: turn.resume && !store ? turn.messages.at(-1)!.parts : undefined,
        },
      });
      const reply = await start().catch(async (error) => {
        if (refusedWith(error, "service") && await service.leaveDraining()) return start();
        // While the service is updated, an older instance may not know the setting, or read links. The message matters more.
        if ((thinking || links) && refusedWith(error, "invalidRequest")) {
          thinking = links = undefined;
          return start();
        }
        throw error;
      });
      const run: WireRun = JSON.parse(fromUtf8(await readAll(reply.body)));
      instances.set(turn.id, run.instance);
      const created = reply.status === 201;
      // The service has the message, whatever becomes of this device's copy.
      if (created && store) await chats.keepTurn(store).catch(console.error);
      return { startedAt: run.started_at, created, withoutThinking: thinking !== turn.thinking };
    },
    async *follow(id, after, signal) {
      const { body } = await askRun(id, { method: "GET", signal }, `/events?after=${after}`);
      try {
        const items = sseData(body);
        for await (const data of items) {
          const item = data === undefined ? "alive" : JSON.parse(data) as RunEvent;
          // Nothing comes after it but the end of the answer, which the engine does not wait for.
          if (item !== "alive" && item.event.type === "end") void items.next().catch(() => {});
          yield item;
        }
      } catch (error) {
        throw error instanceof ChatError ? error : new ChatError("interrupted", "The connection was lost.");
      }
    },
    cancel: async (id) => void await readAll((await askRun(id, { method: "POST" }, "/cancel")).body),
    steer: async (id, said) => void await readAll((await askRun(id, { method: "POST", body: said }, "/steer")).body),
    async check(receipt: Receipt, model) {
      const missing = lacking(receipt, model);
      if (missing) return { state: "failed", detail: missing };
      const digest = receipt.workload_keyset_digest;
      if (typeof digest !== "string") return { state: "failed", detail: "The receipt names no gateway." };
      const detail = await platform.refuteReceipt(receipt, await reportOf(digest));
      return detail === undefined ? { state: "verified" } : { state: "failed", detail };
    },
  };
}
