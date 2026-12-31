// How long a model can be told to think, in plain words for the catalog's.
import type { ChatModel } from "./engine/types";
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
