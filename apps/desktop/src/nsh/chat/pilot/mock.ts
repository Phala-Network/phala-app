import type { Account, AccountProvider, AccountService } from "../account-store";
import { type ChatStorage, memoryStorage } from "../engine/storage";
import { encodeConversation } from "../engine/stored";
import { attachmentsOf, textOf } from "../engine/tree";
import {
  ChatError, type AssistantMessage, type Attachment, type ChatModel, type ChatTransport, type Conversation, type Message, type ReplyEvent, type UserMessage,
} from "../engine/types";
import { type Sample, sampleFor, samples } from "./samples";

/** What the preview shows. Everything but `normal` is a state real use can reach. */
export type DemoState =
  | "normal" | "checking" | "checkFailed" | "unreachable" | "offline"
  | "outOfCredit" | "modelGone" | "unverified" | "cutOff" | "lost"
  | "loading" | "empty" | "long";

export interface MockOptions {
  state: () => DemoState;
  /** The pause between two chunks, in milliseconds. */
  pace?: number;
}

const GLM = "z-ai/glm-5.3";
const KIMI = "moonshotai/kimi-k3.1-pro";
const QWEN = "qwen/qwen4-35b-a3b";

const MODELS: readonly ChatModel[] = [
  { id: QWEN, name: "Qwen4 35B A3B", description: "Fast answers for everyday questions, in many languages.", acceptsImages: true },
  { id: KIMI, name: "Kimi K3.1 Pro", description: "Long documents, writing and careful reasoning.", acceptsImages: true },
  { id: GLM, name: "GLM 5.3", description: "Code and multi-step problems.", acceptsImages: false },
  { id: "deepseek/deepseek-v4", name: "DeepSeek V4", description: "Math and analysis with visible reasoning.", acceptsImages: false },
  { id: "openai/gpt-oss-120b", name: "GPT OSS 120B", description: "General questions and structured output.", acceptsImages: false },
];

/** Plays recorded replies. It opens no connection and proves nothing. */
export function mockTransport(options: MockOptions): ChatTransport {
  const pace = options.pace ?? 24;
  const { state } = options;
  return {
    async verify(signal) {
      await wait(pace * 30, signal);
      while (state() === "checking") await wait(200, signal);
      if (state() === "checkFailed") throw new ChatError("verification", "Sample failure: the hardware's signature does not match.");
      if (state() === "unreachable") throw new ChatError("network", "The service did not answer.");
    },

    listModels: async () => MODELS.filter(({ id }) => state() !== "modelGone" || id !== QWEN),

    async *reply({ messages, resume, purpose }, signal): AsyncGenerator<ReplyEvent> {
      const at = state();
      const asked = messages.findLast(({ role }) => role === "user")!;
      const sample = sampleFor(textOf(asked), attachmentsOf(asked).map(({ name }) => name));
      if (purpose === "title") {
        await wait(pace * 20, signal);
        if (sample.title) yield { type: "text", text: sample.title };
        yield { type: "finish", truncated: false };
        return;
      }
      yield { type: "verification", verification: { state: "verifying" } };
      await wait(pace * 15, signal);
      if (at === "outOfCredit") throw new ChatError("quota", "Your credit is used up.");
      if (at === "modelGone") throw new ChatError("modelUnavailable", "This model is not available. Choose another model.");
      const said = resume ? textOf(messages.at(-1)!).length : 0;
      const cut = !resume && (at === "cutOff" || at === "lost");
      const text = sample.text.slice(said, cut ? Math.min(420, sample.text.length - 40) : undefined);
      if (!resume) {
        for (const piece of chunks(sample.reasoning ?? "")) {
          await wait(pace, signal);
          yield { type: "reasoning", text: piece };
        }
      }
      for (const piece of chunks(text)) {
        await wait(pace, signal);
        yield { type: "text", text: piece };
      }
      if (at === "lost") throw new ChatError("interrupted", "The connection was lost before the reply finished.");
      yield { type: "finish", truncated: cut };
      await wait(pace * 20, signal);
      yield {
        type: "verification",
        verification: at === "unverified" ? { state: "failed", detail: "Sample failure: the signed receipt does not match this reply." } : { state: "verified" },
      };
    },
  };
}

/** About one token each: a few letters, or one or two Chinese characters. */
function chunks(text: string): string[] {
  return text.match(/\s*[\u3000-\u9fff\uff00-\uffef]{1,2}|\s*[^\s\u3000-\u9fff\uff00-\uffef]{1,5}|\s+/g) ?? [];
}

function wait(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal.aborted) return reject(signal.reason);
    const abort = () => {
      clearTimeout(timer);
      reject(signal.reason);
    };
    const timer = setTimeout(() => {
      signal.removeEventListener("abort", abort);
      resolve();
    }, ms);
    signal.addEventListener("abort", abort, { once: true });
  });
}

/** A made-up person at a reserved domain. Any sign-in succeeds after a moment. */
export function mockAccounts(onBilling: () => void): AccountService {
  const accounts: Record<AccountProvider, Account> = {
    redpill: {
      id: "redpill-demo", provider: "redpill", name: "Alex Chen", email: "alex@example.com", workspaceId: "personal",
      workspaces: [{ id: "personal", name: "Personal" }, { id: "studio", name: "Harbor Studio" }],
      plan: { name: "Pro", usedPercent: 38, resets: "Monday" }, balanceUsd: 12.4,
    },
    phala: {
      id: "phala-demo", provider: "phala", name: "Alex Chen", email: "alex@example.com", workspaceId: "alex",
      workspaces: [{ id: "alex", name: "Alex's workspace" }], balanceUsd: 25,
    },
  };
  let current: AccountProvider | undefined = "redpill";
  return {
    restore: async () => current && accounts[current],
    async signIn(provider, signal) {
      await wait(1800, signal);
      return accounts[(current = provider)];
    },
    async signOut() { current = undefined; },
    async useWorkspace(id) {
      const provider = current ?? "redpill";
      return (accounts[provider] = { ...accounts[provider], workspaceId: id });
    },
    async openBilling() { onBilling(); },
  };
}

const HOUR = 60 * 60 * 1000;
const DAY = 24 * HOUR;

/** The chats of a week or two, as the engine stores them. Another account starts empty. */
export function sampleStorage(account: Account, state: DemoState, now: number): ChatStorage {
  if (state === "loading") return { ...memoryStorage(), entries: () => new Promise(() => {}) };
  if (state === "empty" || account.provider !== "redpill") return memoryStorage();
  // Noon keeps a chat on its day whatever the time of the visit.
  const noon = new Date(now).setHours(12, 0, 0, 0);
  const minutes = (n: number) => Math.max(now - n * 60 * 1000, new Date(now).setHours(0, 0, 0, 0));
  const chats = [
    versions("announcement", noon - 9 * DAY),
    conversation("sql", minutes(12), [samples.sql], { model: GLM }),
    conversation("kyoto", minutes(95), [samples.kyoto]),
    conversation("notes", noon - DAY + HOUR, [samples.notes], {
      model: KIMI,
      attachments: [{ type: "file", id: "sample-notes", name: "monday-meeting.md", mediaType: "text/markdown", size: 2310, text: "Sample notes" }],
    }),
    conversation("quadratic", noon - DAY, [samples.quadratic]),
    conversation("report", noon - 3 * DAY, [samples.report]),
    conversation("sourdough", noon - 4 * DAY, [samples.sourdough], { model: KIMI }),
    conversation("heatPump", noon - 12 * DAY, [samples.heatPump]),
    conversation("picture", noon - 20 * DAY, [samples.picture]),
    ...(state === "long" ? [longChat(minutes(1))] : []),
  ];
  return memoryStorage(chats.map((chat) => [`conversation/${chat.id}`, encodeConversation(chat)]));
}

export const longChat = (at: number) => conversation("long", at,
  Array.from({ length: 100 }, (_, turn) => [samples.sql, samples.kyoto, samples.quadratic, samples.sourdough][turn % 4]!), { title: "200 messages" });

function sent(id: string, parentId: string | null, createdAt: number, text: string, attachments: readonly Attachment[] = []): UserMessage {
  return { role: "user", id, parentId, createdAt, parts: [...attachments, { type: "text", text }] };
}

function replied(id: string, parentId: string, createdAt: number, { reasoning, text }: Sample, model: string): AssistantMessage {
  return {
    role: "assistant", id, parentId, createdAt, model, status: "done", verification: { state: "verified" },
    parts: [...(reasoning ? [{ type: "reasoning" as const, text: reasoning, ms: 4000 }] : []), { type: "text", text }],
  };
}

function conversation(id: string, at: number, turns: readonly Sample[], extra: { model?: string; title?: string; attachments?: readonly Attachment[] } = {}): Conversation {
  const messages = turns.flatMap((sample, turn): Message[] => {
    const parent = turn ? `${id}-${turn - 1}-reply` : null;
    return [
      sent(`${id}-${turn}`, parent, at, sample.prompt, turn ? [] : extra.attachments),
      replied(`${id}-${turn}-reply`, `${id}-${turn}`, at, sample, extra.model ?? QWEN),
    ];
  });
  return { id: `sample-${id}`, title: extra.title ?? turns[0]!.title, createdAt: at, updatedAt: at, messages, chosen: {} };
}

/** A pinned chat whose first message was edited, and answered twice after that. */
function versions(id: string, at: number): Conversation {
  return {
    id: `sample-${id}`, title: samples.announcement.title, pinned: true, createdAt: at, updatedAt: at, chosen: {},
    messages: [
      sent(`${id}-1`, null, at, samples.announcement.prompt),
      replied(`${id}-1-reply`, `${id}-1`, at, samples.announcement, KIMI),
      sent(`${id}-2`, null, at, samples.announcementShort.prompt),
      replied(`${id}-2-reply`, `${id}-2`, at, samples.announcementShort, KIMI),
      replied(`${id}-2-again`, `${id}-2`, at, samples.announcementWarm, KIMI),
    ],
  };
}
