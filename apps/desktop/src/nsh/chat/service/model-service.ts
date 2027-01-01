// The chat service of tests: what services/chat/openapi.yaml says of chats and their records, for one vault.
import type { ChatError } from "../engine/types";
import { type Bytes, fromUtf8, toHex } from "./bytes";
import type { ServicePlatform } from "./channel";
import { createService, type VaultService } from "./service";

export interface Row { id: string; seq: number; deleted: boolean; wrapped_key?: string; key_version: number; binned_until?: string; delete_at?: string | null }
export interface Stored { id: string; chat_id: string; seq: number; revision?: number; ciphertext?: string; deleted?: true }
type Answer = [status: number, value: object];

const hash = async (content: Bytes) => toHex(new Uint8Array(await crypto.subtle.digest("SHA-256", content)));
const sum = (lines: string[]) => hash(new TextEncoder().encode(lines.sort().join("")) as Bytes);
const refusal = (status: number, kind: ChatError["kind"] | "resync", more = {}): Answer => [status, { error: { kind, message: "Refused." }, ...more }];

/** What was deleted: the chat as it was, with the record that described it, or messages of it. */
export interface Removal { chat: string; binned: boolean; head?: Stored; messages?: Stored[] }
/** What can be brought back: a chat with all it held, an earlier revision of a message, or an image of one that was erased. */
interface Hidden { n: number; row?: Row; records: Stored[]; image?: { id: string; content: Uint8Array } }

/** `page`: how many changes come at once. */
export function modelService(page = Infinity, { onRemoval = (_removal: Removal, _who?: string) => {}, onChange = (_chat: string, _who?: string) => {} } = {}) {
  const rows = new Map<string, Row>();
  const records = new Map<string, Stored>();
  const blobs = new Map<string, Uint8Array>();
  let hidden: Hidden[] = [];
  let evicted = false;
  let seq = 0;
  let restored: { seq: number; next: number } | undefined;
  /** It takes no new content. */
  let full = false;
  let keyVersion = 1;

  const of = (chat: string) => [...records.values()].filter((record) => record.chat_id === chat);
  const inventory = async ({ id, seq, binned_until }: Row) =>
    ({ id, binned_until, state: seq, sum: await sum(of(id).flatMap(({ id, revision, deleted }) => deleted ? [] : `${id} ${revision}\n`)) });
  /** Anything in the chat changed. */
  const touch = (chat: string) => { const before = rows.get(chat)!.seq; rows.set(chat, { ...rows.get(chat)!, seq: ++seq }); return { before, state: seq }; };
  const hideImage = (id: string) => { if (blobs.has(id)) hidden.push({ n: ++seq, records: [], image: { id, content: blobs.get(id)! } }); blobs.delete(id); };
  /** A message of which another revision takes the place. */
  const hide = (record: Stored | undefined) => { if (record?.ciphertext && record.id !== record.chat_id) hidden.push({ n: ++seq, records: [record] }); };
  const there = (chat?: string) => [...rows.values()].filter(({ id, deleted }) => !deleted && (!chat || id === chat));
  const say = (record: Omit<Stored, "seq">) => void records.set(record.id, { ...record, seq: ++seq });

  const changes = async (query: URLSearchParams): Promise<Answer> => {
    const after = Number(query.get("after"));
    const chat = query.get("chat");
    if (after && restored && after < restored.next && !query.has("whole")) {
      return refusal(410, "resync", after > restored.seq ? { restored: { to: "2027-01-01T00:00:00Z", cursor: restored.seq } } : {});
    }
    const wanted = [
      ...[...rows.values()].filter(({ id }) => !chat || id === chat).map((row) => ({ seq: row.seq, row })),
      ...[...records.values()].filter((record) => !rows.get(record.chat_id)!.deleted && (chat ? record.chat_id === chat : !query.has("summaries") || record.id === record.chat_id)).map((record) => ({ seq: record.seq, record })),
    ].filter((change) => change.seq > after).sort((a, b) => a.seq - b.seq);
    const now = wanted.slice(0, page);
    const more = now.length < wanted.length;
    const [about] = there(chat ?? undefined);
    return [200, {
      cursor: more ? now.at(-1)!.seq : Math.max(seq, after), more,
      chats: now.flatMap((change) => "row" in change ? change.row : []), records: now.flatMap((change) => "record" in change ? change.record : []),
      inventory: chat && !more && about ? await inventory(about) : undefined,
      sum: !chat && !more ? await sum(there().map(({ id, seq }) => `${id} ${seq} ${records.get(id)?.revision ?? 0}\n`)) : undefined,
    }];
  };

  const done = async (method: string, path: string, body: Uint8Array, who?: string): Promise<Answer> => {
    const [place, asked] = path.split("?");
    const query = new URLSearchParams(asked);
    const [, , kind, chat, part, record] = place!.split("/") as [string, string, string, string?, string?, string?];
    const sent = () => JSON.parse(fromUtf8(body as Bytes));
    if (kind === "changes") return changes(query);
    if (kind === "vault" && method === "GET") return [200, {
      id: "01941a00-0000-7000-8000-000000000001", stored_bytes: 0, limits: { vault_bytes: full ? 0 : 2 ** 31 },
    }];
    // What a message brings for the computer is no part of a chat.
    if (kind === "runs" && part === "files") return [200, {}];
    if (kind === "inventory") return [200, { chats: await Promise.all(there().map(inventory)) }];
    if (kind === "removed" && method === "GET") {
      const head = ({ row, records }: Hidden) => records.find(({ id }) => id === row!.id);
      return [200, {
        chats: hidden.filter(({ row }) => row).map((one) => ({ id: one.row!.id, removed_at: "2027-01-01T00:00:00Z", wrapped_key: one.row!.wrapped_key, key_version: one.row!.key_version, revision: head(one)?.revision, ciphertext: head(one)?.ciphertext })),
        records: hidden.filter(({ row, records: [record] }) => !row && record && there(record.chat_id).length).map(({ n, records: [record] }) => ({ ...record, n, removed_at: "2027-01-01T00:00:00Z" })).reverse(),
        more: false, evicted,
      }];
    }
    if (kind === "removed") {
      const { chat: back, blobs: images } = sent() as { chat: string; blobs?: string[] };
      if (images) {
        if (rows.get(back)?.binned_until) return refusal(409, "binned");
        for (const { image } of hidden) if (image && images.includes(image.id)) blobs.set(image.id, image.content);
        hidden = hidden.filter(({ image }) => !image || !images.includes(image.id));
        touch(back);
        onChange(back, who);
        return [200, {}];
      }
      if (there(back).length) return [200, {}];
      const found = hidden.find(({ row }) => row?.id === back && row.key_version === keyVersion);
      if (!found) return refusal(404, "notFound");
      hidden = hidden.filter((one) => one !== found);
      for (const { seq: _, ...record } of found.records) say(record);
      rows.set(back, { ...found.row!, binned_until: undefined, delete_at: undefined, seq: ++seq });
      onChange(back, who);
      return [200, {}];
    }
    if (chat === "delete-at") {
      const { chats } = sent() as { chats: { id: string; state: number; delete_at: string | null }[] };
      const states = new Map((await Promise.all(there().map(inventory))).map(({ id, state }) => [id, state]));
      const set = chats.flatMap(({ id, state, delete_at }) => {
        const row = rows.get(id);
        if (!states.has(id) || (states.get(id) !== state && (row!.delete_at ?? null) !== delete_at)) return [];
        if ((row!.delete_at ?? null) !== delete_at) rows.set(id, { ...row!, delete_at, seq: ++seq });
        return { id, delete_at };
      });
      return [200, { chats: set }];
    }
    const row = rows.get(chat!);
    if (!part && method === "PUT") {
      if (sent().key_version !== keyVersion) return refusal(409, "conflict");
      if (row) return row.deleted || row.wrapped_key !== sent().wrapped_key ? refusal(409, "conflict") : [200, {}];
      rows.set(chat!, { ...sent(), id: chat!, seq: ++seq, deleted: false });
      return [200, {}];
    }
    if (!part && !query.has("state")) return refusal(400, "invalidRequest");
    if (!row || row.deleted) return !part ? [200, {}] : refusal(404, "notFound");
    if (!part) {
      const now = await inventory(row);
      const state = Number(query.get("state"));
      if (now.state !== state) return refusal(409, "conflict", { chat: now });
      onRemoval({ chat: row.id, binned: Boolean(row.binned_until), head: records.get(row.id) }, who);
      hidden.push({ n: ++seq, row, records: of(row.id) });
      for (const { id } of of(row.id)) records.delete(id);
      rows.set(row.id, { id: row.id, seq: ++seq, deleted: true, key_version: 1 });
      return [200, {}];
    }
    if (part === "bin") {
      const before = row.seq;
      if (Boolean(row.binned_until) !== (method === "PUT")) rows.set(row.id, { ...row, seq: ++seq, binned_until: method === "PUT" ? "2027-01-30T00:00:00Z" : undefined });
      onChange(row.id, who);
      return [200, { ...rows.get(row.id)!, before }];
    }
    if (part === "blobs" && method === "GET") return blobs.has(record!) ? [200, blobs.get(record!)!] : refusal(404, "notFound");
    if (part === "blobs" && method === "DELETE") {
      hideImage(record!);
      touch(row.id);
      onChange(row.id, who);
      return [200, {}];
    }
    if (row.binned_until) return refusal(409, "binned");
    if (full) return refusal(413, "storageFull");
    if (part === "blobs") {
      if (blobs.has(record!)) return refusal(409, "conflict");
      blobs.set(record!, body);
      touch(row.id);
      onChange(row.id, who);
      return [200, {}];
    }
    if (part === "records") {
      const { revision, ciphertext } = sent() as { revision: number; ciphertext: string };
      const current = records.get(record!);
      if (current?.deleted || revision !== (current?.revision ?? 0) + 1) return refusal(409, "conflict", { current });
      // A run's own saves only grow. Here whoever gives no name writes for a run.
      if (who) hide(current);
      say({ id: record!, chat_id: row.id, revision, ciphertext });
      const step = touch(row.id);
      onChange(row.id, who);
      return [200, step];
    }
    // What is left: messages are erased.
    const { state, messages, blobs: images = [], compactions = [] } = sent() as { state: number; messages: { id: string; revision: number; ciphertext: string }[]; blobs?: string[]; compactions?: string[] };
    const isDone = messages.every(({ id, ciphertext }) => records.get(id)?.ciphertext === ciphertext) && !compactions.some((id) => records.get(id)?.ciphertext) && !images.some((id) => blobs.has(id));
    if (isDone) return [200, {}];
    const now = await inventory(row);
    if (now.state !== state) return refusal(409, "conflict", { chat: now });
    for (const { id, revision } of messages) if (records.get(id)?.revision !== revision - 1) return refusal(409, "conflict", { current: records.get(id) });
    onRemoval({ chat: row.id, binned: false, messages: messages.map(({ id }) => records.get(id)!) }, who);
    // The service removes the oldest first, and of what went together the images.
    images.forEach(hideImage);
    for (const message of messages) {
      hide(records.get(message.id));
      say({ ...message, chat_id: row.id });
    }
    for (const id of compactions) say({ id, chat_id: row.id, deleted: true });
    touch(row.id);
    onChange(row.id, who);
    return [200, {}];
  };

  /** One after another, as each is one transaction. */
  let last: Promise<unknown> = Promise.resolve();
  const act = (method: string, path: string, body: Uint8Array = new Uint8Array(), who?: string): Promise<Answer> => {
    const answer = last.then(() => done(method, path, body, who));
    last = answer.catch(() => {});
    return answer;
  };

  return {
    act, rows, records, blobs, say, inventory,
    /** One more change number, for what a test puts there itself. */
    next: () => ++seq,
    fill: (value: boolean) => { full = value; },
    /** What can be brought back. */
    hidden: () => hidden,
    /** So much of it, the oldest, had to go early. */
    evict(count: number) { if (count && hidden.length) { hidden = hidden.slice(count); evicted = true; } },
    /** The account key was replaced, and the key of each chat is wrapped with the next. */
    rotate(version: number, wraps: Record<string, string>) {
      keyVersion = version;
      for (const [chat, wrapped_key] of Object.entries(wraps)) rows.set(chat, { ...rows.get(chat)!, wrapped_key, key_version: version, seq: ++seq });
      hidden = hidden.map((one) => one.row && wraps[one.row.id] ? { ...one, row: { ...one.row, wrapped_key: wraps[one.row.id], key_version: version } } : one);
    },
    /** The state of now, to go back to. */
    backup() {
      const then = { rows: new Map(rows), records: new Map(records), blobs: new Map(blobs), hidden: [...hidden], seq };
      return () => {
        for (const [now, before] of [[rows, then.rows], [records, then.records], [blobs, then.blobs]] as [Map<string, unknown>, Map<string, unknown>][]) {
          now.clear();
          for (const [key, value] of before) now.set(key, value);
        }
        // Later deletions must not change the backup if it is restored again.
        hidden = [...then.hidden];
        // As services/chat/deploy/after-restore.sql does: no number comes twice.
        restored = { seq: then.seq, next: seq = seq + 1000 };
      };
    },
  };
}
export type ModelService = ReturnType<typeof modelService>;

/** What a device asks the service through. `send` may hold an answer back, lose it, or change it. */
export function wired(send: (method: string, path: string, body?: Uint8Array) => Promise<Answer>): VaultService {
  const platform = {
    openChannel: () => ({
      confirm: async () => {},
      async send({ method, path, body }) {
        const [status, value] = await send(method, path, body);
        return { status, body: new Response(value instanceof Uint8Array ? value as Bytes : JSON.stringify(value)).body! };
      },
    }),
  } as Pick<ServicePlatform, "openChannel"> as ServicePlatform;
  const instance = "https://chat.example";
  const service = createService(platform, [instance], "one");
  return { open: (ask) => service.open({ ...ask, instance }), send: (ask) => service.send({ ...ask, instance }), ask: (ask) => service.ask({ ...ask, instance }) };
}
