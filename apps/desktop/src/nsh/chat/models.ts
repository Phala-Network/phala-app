// Which models the picker offers first, and in what order. The names are the
// catalog's, read once in `engine/wire.ts`.
import type { ChatModel } from "./engine/types";
import type { TextKey } from "./i18n";

/** The models to start with, and why, the default first. One that the service does not offer is left out. */
const RECOMMENDED = new Map<string, "fast" | "best" | "cheap">([
  ["deepseek/deepseek-v4.1-flash-1214", "fast"],
  ["moonshotai/kimi-k3.1-pro", "best"],
  ["qwen/qwen4-35b-a3b", "cheap"],
]);

export type ModelGroup = "recommended" | "more" | "uncensored";

export interface ListedModel {
  model: ChatModel;
  group: ModelGroup;
  /** What sets it apart, in two or three words. */
  note?: TextKey;
  /** What it is for, in a sentence. The catalog's own says how a model is served. */
  about?: TextKey;
}

function listed(model: ChatModel): ListedModel {
  const note = model.acceptsImages ? undefined : "models.textOnly";
  if (model.uncensored) return { model, group: "uncensored", note, about: "models.about.uncensored" };
  const why = RECOMMENDED.get(model.id);
  return why ? { model, group: "recommended", note: `models.why.${why}`, about: `models.about.${why}` } : { model, group: "more", note };
}

/** The models in the order of the picker: the recommended ones, then each group by maker. */
export function listModels(models: readonly ChatModel[]): ListedModel[] {
  // Those for OCR only read a page out. The catalog has no field for that. A chat that uses one keeps it.
  const all = models.filter(({ name }) => !name.includes("OCR")).map(listed);
  const byMaker = (group: ModelGroup) => all.filter((item) => item.group === group).sort((a, b) => (a.model.maker ?? "").localeCompare(b.model.maker ?? ""));
  return [...[...RECOMMENDED.keys()].flatMap((id) => all.find((item) => item.group === "recommended" && item.model.id === id) ?? []), ...byMaker("more"), ...byMaker("uncensored")];
}

/** The model of somebody who chose none: never an uncensored one. */
export const defaultModel = (models: readonly ChatModel[]) => listModels(models).find(({ group }) => group !== "uncensored")?.model.id ?? "";

export const modelName = (models: readonly ChatModel[], id: string) => models.find((model) => model.id === id)?.name ?? id.slice(id.indexOf("/") + 1);
