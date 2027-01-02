import { signal } from "nsh";
import type { ComposerDraft, createUnsent } from "../unsent";
import { joinDrafts } from "./drafts";
import type { ChatEngine, Draft } from "./engine";
import { invisibleOffsets } from "./folder-create";
import type { NativeFolders } from "./folder-read";
import { activePath, attachmentsOf, textOf } from "./tree";
import { ChatError } from "./types";

type Composer = Pick<ReturnType<typeof createUnsent>, "draft" | "writeDraft" | "flush" | "lasting" | "waiting">;
type Engine = Pick<ChatEngine, "refresh" | "checkpoint" | "state" | "saved">;
interface Point {
  revision: number;
  parent: string | null;
  message: Draft;
  draft: Draft;
  runs: string[];
}
interface Pending {
  id: string;
  phase: "prepare" | "files" | "chat" | "draft";
  data: Point;
  pristine: boolean;
  skipped: string[];
}

function proposal({ folder, path, before, after }: Record<string, unknown>) {
  if (typeof folder !== "number" || !Number.isSafeInteger(folder) || folder < 0 || typeof path !== "string" ||
    !/\.(md|txt|csv)$/i.test(path) || typeof before !== "string" || !before || typeof after !== "string") return;
  return { folder, path, before, after, beforeInvisible: invisibleOffsets(before), afterInvisible: invisibleOffsets(after) };
}

const draftOf = ({ text, attachments, research }: ComposerDraft): Draft => ({ text, attachments, research });
const conflict = () => new ChatError("conflict", "The conversation changed. Check it before rewinding.");
const unavailable = () => new ChatError("folderUnavailable", "Rewind is unavailable.");

export function createEditor(account: string, host: NativeFolders, enabled: () => boolean) {
  const pending = signal<ReadonlySet<string>>(new Set());
  const skipped = signal<ReadonlyMap<string, readonly string[]>>(new Map());
  const review = signal<ReadonlyMap<string, readonly string[]>>(new Map());
  let starting = true;
  const blocked = (chat: string) => starting || pending().has(chat);
  const attach = (engine: Engine, box: Composer, lifetime: AbortSignal) => {
    const control = async <T>(action: string, args: object = {}): Promise<T> => {
      lifetime.throwIfAborted();
      const reply = await host.control(account, JSON.stringify({ action, ...args }));
      lifetime.throwIfAborted();
      return JSON.parse(reply);
    };
    const find = (id: string) => engine.state().conversations.find((chat) => chat.id === id);
    const release = (chat: string) => pending.update((all) => {
      const next = new Set(all);
      next.delete(chat);
      return next;
    });
    const resume = async (chat: string, record: Pending) => {
      const { id, data } = record;
      const advance = (phase: string) => control<Pending>("rewind", { chat, id, phase });
      if (record.phase === "prepare" || (record.phase === "files" && record.pristine)) {
        await engine.refresh(chat);
        const current = find(chat);
        if (!current || current.state !== data.revision || current.body || current.behind || current.binnedUntil ||
          !activePath(current).some((item) => item.id === data.message.id && !item.erased)) {
          await advance("cancel");
          release(chat);
          throw conflict();
        }
      }
      if (record.phase === "prepare" || record.phase === "files") record = await advance("files");
      if (record.phase === "chat") {
        await engine.refresh(chat);
        await engine.checkpoint(chat, data.parent);
        record = await advance("draft");
      }
      if (record.phase !== "draft") throw unavailable();
      await box.flush();
      lifetime.throwIfAborted();
      if (!find(chat) || !box.lasting()) throw unavailable();
      box.writeDraft((current) => {
        // After a restart the draft write may already be durable. Preserve
        // anything typed during recovery and never request an automatic send.
        const restored = joinDrafts(data.message, data.draft);
        const matches = (draft: Draft) => current.text === draft.text &&
          current.attachments.map((part) => part.id).join() === draft.attachments?.map((part) => part.id).join();
        const extra = matches(data.draft) || matches(restored) || (!current.text && !current.attachments.length)
          ? restored : joinDrafts(data.message, current);
        return { ...extra, reading: current.reading };
      }, chat);
      await box.flush();
      if (!box.lasting()) throw unavailable();
      skipped.update((all) => new Map(all).set(chat, record.skipped));
      await advance("done");
      release(chat);
      return record.skipped;
    };
    const recover = async () => {
      const { rewinds: work, review: alerts } = await control<{ rewinds: Record<string, Pending>; review: Record<string, string[]> }>("recovery")
        .finally(() => { starting = false; });
      review.set(new Map(Object.entries(alerts)));
      pending.set(new Set(Object.keys(work)));
      const results = await Promise.allSettled(Object.entries(work).map(([chat, record]) => resume(chat, record)));
      if (results.some((result) => result.status === "rejected")) throw unavailable();
    };
    const rewind = async (chat: string, messageId: string) => {
      const current = find(chat);
      if (!enabled() || blocked(chat) || !current || current.temporary || current.binnedUntil || current.body || current.behind ||
        current.state === undefined || box.waiting(chat) || current.messages.some((m) => m.role === "assistant" && m.status === "streaming")) throw unavailable();
      const path = activePath(current);
      const index = path.findIndex((m) => m.id === messageId);
      const message = path[index];
      if (!message || message.role !== "user" || message.erased) throw conflict();
      pending.update((all) => new Set(all).add(chat));
      let record: Pending;
      try {
        await engine.saved();
        await box.flush();
        const draft = box.draft(chat);
        if (!enabled() || !box.lasting() || draft.reading.length || draft.goesTo) throw unavailable();
        const data: Point = {
          revision: current.state, parent: message.parentId, draft: draftOf(draft),
          message: { id: message.id, text: textOf(message), attachments: attachmentsOf(message) },
          runs: [...new Set(path.slice(index).flatMap((item) => item.role === "assistant" ? [item.run.id, ...item.responses.map((r) => r.runId)] : []))],
        };
        record = await control<Pending>("rewind", { chat, id: crypto.randomUUID(), phase: "prepare", data });
      } catch (error) {
        release(chat);
        throw error;
      }
      return resume(chat, record);
    };
    return { rewind, recover, pending, skipped, review, enabled };
  };
  return { attach, enabled, proposal, blocked };
}

export type Editor = ReturnType<typeof createEditor>;
