// How long a model can be told to think, in plain words for the catalog's.
import { signal } from "nsh";
import type { KeyValues } from "./engine/storage";
import type { ChatModel, ChatTransport, Conversation } from "./engine/types";
import type { TextKey } from "./i18n";

export interface ThinkingLevel {
  /** The catalog's own word. Empty: the model decides. */
  value: string;
  name: TextKey;
}

/** The levels to choose from, the shortest first, each with a name of its own. */
export function thinkingLevels({ thinking }: ChatModel): readonly ThinkingLevel[] {
  if (!thinking) return [];
  const { levels, usual } = thinking;
  const named = (name: TextKey, ...values: string[]): ThinkingLevel[] => {
    const value = values.find((each) => each === usual) ?? values.find((each) => levels.includes(each));
    return value ? [{ value, name }] : [];
  };
  const both = levels.includes("medium") && levels.includes("high");
  const all = [
    // Without a known default there must be a way back to it.
    ...(usual ? [] : [{ value: "", name: "thinking.auto" as const }]),
    ...named("thinking.off", "none", "off"),
    ...named("thinking.on", "on"),
    ...named("thinking.quick", "low", "minimal"),
    ...(both ? [...named("thinking.standard", "medium"), ...named("thinking.deep", "high")] : named("thinking.standard", "medium", "high")),
    ...named("thinking.longest", "max", "xhigh"),
  ];
  return all.length > 1 ? all : [];
}

/** Where the device notes the levels chosen last. */
const KEY = "chat.thinking";

interface ThinkingOptions {
  models: () => readonly ChatModel[];
  /** Whether the service can set a level; nothing while that is not known. */
  offered: () => boolean | undefined;
  /** Asks the service again what it offers. Never rejects. */
  ask: () => Promise<void>;
  device: KeyValues;
}

/** The levels that the user chose. A chat keeps its own for each model, with an empty one for the model's default. */
export function createThinking({ models, offered, ask, device }: ThinkingOptions) {
  const last = signal<Readonly<Record<string, string>>>({});
  void device.getItem(KEY).then((kept) => { if (kept) last.update((chosen) => ({ ...JSON.parse(kept), ...chosen })); }).catch(() => {});

  const modelOf = (id: string) => models().find((model) => model.id === id);
  const levelsOf = (id: string) => {
    const model = modelOf(id);
    return model ? thinkingLevels(model) : [];
  };
  const isListed = (id: string, level: string) => levelsOf(id).some(({ value }) => value === level);
  /** The last choice is for a chat that begins with the model. Where it has answered without a level, that was its default. */
  const choiceIn = (chat: Conversation, id: string) => chat.thinking?.[id]
    ?? (chat.messages.some((message) => message.role === "assistant" && message.model === id) ? "" : last()[id] ?? "");

  return {
    /** What to show; nothing where there is nothing to choose. `chosen` only if it is not the usual one. */
    of(chat: Conversation, id: string) {
      const levels = offered() ? levelsOf(id) : [];
      if (!levels.length) return undefined;
      const usual = modelOf(id)?.thinking?.usual ?? "";
      const choice = choiceIn(chat, id);
      return { levels, usual, chosen: choice !== usual && isListed(id, choice) ? choice : undefined };
    },
    /** What the user wants, whether or not it can be had now; nothing where there never was a choice. */
    wanted(chat: Conversation, id: string) {
      if (offered() === false) return undefined;
      return choiceIn(chat, id) || (levelsOf(id).length ? "" : undefined);
    },
    /** Whether the service can do this now. */
    async canHave(id: string, level: string) {
      if (offered() === undefined) await ask();
      return Boolean(offered()) && isListed(id, level);
    },
    /** For later chats. */
    note(id: string, level: string) {
      last.update((all) => ({ ...all, [id]: level }));
      void device.setItem(KEY, JSON.stringify(last())).catch(() => {});
    },
  };
}

/** Starts a turn with its level, or without one that cannot be had. The user is told so once it has started. */
export function startThinking(start: ChatTransport["start"], canHave: (model: string, level: string) => Promise<boolean>, tell: () => void): ChatTransport["start"] {
  return async (turn, signal, computerOff) => {
    const can = !turn.thinking || await canHave(turn.model, turn.thinking);
    const started = await start(can ? turn : { ...turn, thinking: undefined }, signal, computerOff);
    if ((!can || started.withoutThinking) && !signal.aborted) tell();
    return started;
  };
}
