import type { Account, AccountProvider, AccountService } from "../account-store";
import { type ChatRecord, type ChatStorage, type KeyValues, memoryStorage, memoryValues, plainStorage, RevisionConflict } from "../engine/storage";
import { encode, recordsOf, type StoredProject } from "../engine/stored";
import type { AssistantMessage, Attachment, Conversation, Message, UserMessage } from "../engine/types";
import { chatModels } from "../engine/wire";
import { t } from "../i18n";
import { modelName } from "../models";
import type { SharedLink, Shares } from "../service/shares";
import { newSecret, shareId } from "../share/link";
import catalog from "./models.json";
import { wait } from "./runs";
import { type Sample, samples } from "./samples";

/** What the preview shows. Everything but `normal` is a state real use can reach. */
export type DemoState =
  | "normal" | "checkFailed" | "unreachable" | "offline"
  | "outOfCredit" | "modelGone" | "unverified" | "cutOff"
  | "loading" | "long" | "unread" | "unsaved";

const GLM = "z-ai/glm-5.3";
const KIMI = "moonshotai/kimi-k3.1-pro";
const QWEN = "qwen/qwen4-35b-a3b";

/** The one that "Model unavailable" takes away. */
export const GONE = QWEN;

export const MODELS = chatModels(catalog);

/** A made-up person at a reserved domain. Any sign-in succeeds after a moment. */
export function mockAccounts(onBilling: () => void, signedIn = true): AccountService {
  const accounts: Record<AccountProvider, Account> = {
    redpill: {
      id: "redpill-demo", provider: "redpill", name: "Alex Chen", email: "alex@example.com", paying: "personal/subscription",
      payers: [
        { id: "personal/subscription", workspace: "Personal", funding: "subscription", balance: { amount: 12.4, currency: "USD" }, plan: { name: "Pro", usedPercent: 38, resetsAt: new Date(Date.now() + 3 * DAY) } },
        { id: "personal/credits", workspace: "Personal", funding: "credits", balance: { amount: 12.4, currency: "USD" } },
        { id: "studio/subscription", workspace: "Example studio", funding: "subscription", balance: { amount: 86, currency: "USD" }, plan: { name: "Pro", usedPercent: 100, resetsAt: new Date(Date.now() + 3 * DAY) } },
        { id: "studio/credits", workspace: "Example studio", funding: "credits", balance: { amount: 86, currency: "USD" } },
      ],
    },
    phala: {
      id: "phala-demo", provider: "phala", name: "Alex Chen", email: "alex@example.com", paying: "alex/credits",
      payers: [{ id: "alex/credits", workspace: "Alex's workspace", funding: "credits" }],
    },
  };
  let current: AccountProvider | undefined = signedIn ? "redpill" : undefined;
  const changed = (make: (account: Account) => Partial<Account>): Account => {
    const provider = current ?? "redpill";
    return (accounts[provider] = { ...accounts[provider], ...make(accounts[provider]) });
  };
  return {
    restore: async () => current && accounts[current],
    async signIn(provider, signal) {
      await wait(1800, signal);
      return accounts[(current = provider)];
    },
    payers: {
      use: async (paying) => changed(() => ({ paying })),
      remove: async (id) => changed(({ payers }) => ({ payers: payers.filter((payer) => payer.id !== id) })),
      refresh: async () => current && accounts[current],
      end: async () => {},
    },
    async signOut() { current = undefined; },
    openKeys: async () => {},
    async openBilling() { onBilling(); },
  };
}

const HOUR = 60 * 60 * 1000;
const DAY = 24 * HOUR;

/** Raise the number when the records change: a demo keeps no old ones. */
const CHATS = "demo.chats6.";
const SEEDED = "demo.seeded.";

/** What a sample does that is to fail. */
export async function failing(): Promise<never> {
  await wait(400, new AbortController().signal);
  throw new Error("This sample fails.");
}

/**
 * One account's chats, kept in the browser as they are: this is a demo, and its
 * page says so. An account starts with sample chats or none. The three demo
 * states about the list itself live in memory, so what was written is safe.
 */
export function sampleStorage(account: Account, state: DemoState, values: KeyValues, now: number): ChatStorage {
  if (state === "loading") return { ...memoryStorage(), heads: () => new Promise(() => {}) };
  if (state === "unread") return { ...memoryStorage(), heads: failing };
  if (state === "long") return seeded(memoryValues(), "", now, () => [longChat(now - 60 * 1000), ...sampleChats(now), ...manyChats(now - 30 * DAY)]);
  return seeded(values, `${CHATS}${account.id}.`, now, () => account.provider === "redpill" ? sampleChats(now) : []);
}

const PROJECT = "sample-project";
const PLAN = { id: "sample-plan", name: "floor-plan.pdf", mediaType: "application/pdf", size: 184_320, textSize: 2100, extent: { unit: "page", read: 3, of: 3 } } as const;

/** Writes the chats when nothing was kept here before. */
function seeded(values: KeyValues, prefix: string, now: number, chats: () => Conversation[]): ChatStorage {
  const storage = plainStorage(values, prefix);
  /** Another tab that starts at the same moment writes the same ones: what is there stays. */
  const add = (record: ChatRecord) => storage.write(record).catch((error) => { if (!(error instanceof RevisionConflict)) throw error; });
  const seed = async () => {
    if (await values.getItem(SEEDED + prefix)) return;
    // A visit that ended while it wrote them left some, which cannot be written again.
    for (const key of await values.keys()) if (key.startsWith(prefix)) await values.removeItem(key);
    const found = chats();
    if (found.length) {
      const { textSize } = PLAN;
      await storage.writeBlob(PROJECT, PLAN.id, "x".repeat(textSize));
      await add({ chat: PROJECT, id: PROJECT, revision: 1, data: encode<StoredProject>({
        kind: "project", name: t("demo.project"), instructions: t("demo.projectInstructions"), files: [PLAN], createdAt: now,
      }) });
    }
    for (const record of found.flatMap(recordsOf)) await add(record);
    await values.setItem(SEEDED + prefix, "1");
  };
  return { ...storage, heads: async () => { await seed(); return storage.heads(); } };
}

/** Forgets all the demo kept, so the next start is a first visit. */
export async function clearDemo(values: KeyValues) {
  for (const key of await values.keys()) if (key.startsWith("demo.")) await values.removeItem(key);
}

/** The chats of a week or two. */
function sampleChats(now: number): Conversation[] {
  // Noon keeps a chat on its day whatever the time of the visit.
  const noon = new Date(now).setHours(12, 0, 0, 0);
  const minutes = (n: number) => Math.max(now - n * 60 * 1000, new Date(now).setHours(0, 0, 0, 0));
  return [
    versions("announcement", noon - 9 * DAY),
    conversation("folders", minutes(125), [{
      title: "Workshop notes", prompt: "When is the workshop?", text: "The workshop starts at 10 am on Thursday.",
      folderSteps: [
        { type: "tool", name: "folder_list", callId: "list", input: { folder: 0, path: "" }, state: "output-available", output: { text: "agenda.md\nschedule.csv" } },
        { type: "tool", name: "folder_read", callId: "read", input: { folder: 0, path: "agenda.md" }, state: "output-available", output: { text: "Thursday, 10 am — workshop" } },
      ],
    }], { model: GLM }),
    conversation("sql", minutes(12), [samples.sql], { model: GLM }),
    conversation("kyoto", minutes(95), [samples.kyoto]),
    conversation("house", noon - DAY - HOUR, [samples.heatPump, samples.sourdough, samples.quadratic, samples.report], { title: t("demo.longChat") }),
    conversation("page", minutes(180), [samples.page, samples.pageAgain, samples.diagram], { model: GLM }),
    conversation("notes", noon - DAY + HOUR, [samples.notes], {
      model: KIMI,
      attachments: [{ type: "file", id: "sample-notes", name: "monday-meeting.md", mediaType: "text/markdown", size: 2310, text: "Sample notes" }],
    }),
    conversation("quadratic", noon - DAY, [samples.quadratic]),
    conversation("report", noon - 3 * DAY, [samples.report]),
    conversation("database", noon - 3 * DAY - HOUR, [samples.database]),
    conversation("sourdough", noon - 4 * DAY, [samples.sourdough], { model: KIMI }),
    { ...conversation("heatPump", noon - 12 * DAY, [samples.heatPump]), project: PROJECT },
    conversation("picture", noon - 20 * DAY, [samples.picture]),
    conversation("new-files", noon - 21 * DAY, [{
      title: "Workshop summary", prompt: "Save a short summary in the Workshop folder.", text: "I saved summary.md.",
      folderSteps: [
        { type: "tool", name: "folder_create", callId: "sample-created", input: { folder: 0, path: "summary.md", content: "Workshop starts Thursday at 10 am." }, state: "output-available", output: { text: "Created." } },
      ],
    }], { model: GLM }),
    conversation("sort", noon - 23 * DAY, [{
      title: "Sort workshop files", prompt: "Put the agenda and photo in a Workshop folder. Rename the photo to Group.jpg.", text: "I moved both files into Workshop and renamed the photo to Group.jpg.",
      folderSteps: [
        { type: "tool", name: "folder_move", callId: "sample-sorted", input: { folder: 0, moves: [
          { from: "agenda.md", to: "Workshop/agenda.md" }, { from: "IMG_1283.jpg", to: "Workshop/Group.jpg" },
        ] }, state: "output-available", output: { text: "Moved." } },
      ],
    }], { model: GLM }),
    conversation("change-text", noon - 22 * DAY, [{
      title: "New workshop time", prompt: "Change Thursday’s workshop to 11 am in agenda.md.", text: "I changed the start time to 11 am.",
      folderSteps: [
        { type: "tool", name: "folder_read", callId: "sample-before", input: { folder: 0, path: "agenda.md" }, state: "output-available", output: { text: "Thursday, 10 am — workshop" } },
        { type: "tool", name: "folder_edit", callId: "sample-edited", input: { folder: 0, path: "agenda.md", before: "Thursday, 10 am", after: "Thursday, 11 am" }, state: "output-available", output: { text: "Changed." } },
      ],
    }], { model: GLM }),
  ];
}

const longChat = (at: number) => conversation("long", at,
  Array.from({ length: 250 }, (_, turn) => [samples.sql, samples.kyoto, samples.quadratic, samples.sourdough][turn % 4]!), { title: "500 messages" });

/** As many as somebody has after some years. */
const manyChats = (last: number) => Array.from({ length: 2000 }, (_, n) =>
  conversation(`many-${n}`, last - n * 6 * HOUR, [samples.kyoto, samples.sourdough], { title: `${samples.kyoto.title} ${n + 1}` }));

function sent(id: string, parentId: string | null, createdAt: number, text: string, attachments: readonly Attachment[] = []): UserMessage {
  return { role: "user", id, parentId, createdAt, parts: [...attachments, { type: "text", text }] };
}

function replied(id: string, parentId: string, createdAt: number, { reasoning, text, folderSteps }: Sample, model: string): AssistantMessage {
  return {
    role: "assistant", id, parentId, createdAt, model, status: "done",
    responses: [{ runId: id, model, receipt: { valid: true }, usage: { inputTokens: 1200, outputTokens: 300 } }], verification: { state: "verified" }, run: { id, cursor: 1, at: createdAt, state: "over" },
    parts: [...folderSteps ?? [], ...(reasoning ? [{ type: "reasoning" as const, text: reasoning, ms: 4000 }] : []), { type: "text", text }],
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
  const model = extra.model ?? QWEN;
  return { id: `sample-${id}`, title: extra.title ?? turns[0]!.title, createdAt: at, updatedAt: at, messages, chosen: {}, names: { [model]: modelName(MODELS, model) } };
}

/** A pinned chat whose first message was edited, and answered twice after that. */
function versions(id: string, at: number): Conversation {
  return {
    id: `sample-${id}`, title: samples.announcement.title, pinned: true, createdAt: at, updatedAt: at, chosen: {},
    messages: [
      sent(`${id}-1`, null, at, samples.announcement.prompt),
      replied(`${id}-1-reply`, `${id}-1`, at, samples.announcement, KIMI),
      sent(`${id}-2`, null, at + 1, samples.announcementShort.prompt),
      replied(`${id}-2-reply`, `${id}-2`, at, samples.announcementShort, KIMI),
      replied(`${id}-2-again`, `${id}-2`, at + 1, samples.announcementWarm, KIMI),
    ],
  };
}

/** Links in memory, which lead nowhere. */
export function sampleShares(state: () => DemoState): Shares {
  let links: SharedLink[] = [];
  const reached = async () => { if (state() === "offline") await failing(); };
  return {
    list: async () => state() === "unread" ? failing() : links,
    async create(chat, _copy, expiresAt) {
      if (state() === "unsaved") return failing();
      const secret = newSecret();
      links = [{ id: await shareId(secret), chat, secret, createdAt: Date.now(), expiresAt, removed: false }, ...links];
      return secret;
    },
    async end(id) { await reached(); links = links.filter((link) => link.id !== id); },
    async endAll() { await reached(); links = []; },
  };
}
