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

export type ModelGroup = "recommended" | "more";

export interface ListedModel {
  model: ChatModel;
  /** The same model made to refuse less, when that is on offer too. It has no row of its own. */
  uncensored?: ChatModel;
  group: ModelGroup;
}

interface Remarks {
  /** What sets it apart, in two or three words. */
  note?: TextKey;
  /** What it is for, in a sentence. The catalog's own says how a model is served. */
  about?: TextKey;
}

export function remarksOn(model: ChatModel): Remarks {
  if (model.uncensored) return { note: "models.uncensored", about: "models.about.uncensored" };
  const why = RECOMMENDED.get(model.id);
  return why ? { note: `models.why.${why}`, about: `models.about.${why}` } : { note: model.acceptsImages ? undefined : "models.textOnly" };
}

const slug = (id: string) => id.slice(id.indexOf("/") + 1).toLowerCase();

/** The uncensored variants by the id of their original: "phala/kimi-k3-uncensored" is that of "moonshotai/kimi-k3". One that could be of two models is of none. */
function variants(models: readonly ChatModel[]) {
  const found = new Map<string, ChatModel>();
  for (const variant of models) {
    const name = slug(variant.id);
    if (!variant.uncensored || !name.endsWith("-uncensored")) continue;
    const [original, another] = models.filter(({ id, uncensored }) => !uncensored && `${slug(id)}-uncensored` === name);
    if (original && !another && !found.has(original.id)) found.set(original.id, variant);
  }
  return found;
}

/** The models in the order of the picker: the recommended ones, then the others by maker, and last the uncensored ones whose original is not on offer. */
export function listModels(models: readonly ChatModel[]): ListedModel[] {
  // Those for OCR only read a page out. The catalog has no field for that. A chat that uses one keeps it.
  const all = models.filter(({ name }) => !name.includes("OCR"));
  const uncensored = variants(all);
  const paired = new Set(uncensored.values());
  const rows = all.filter((model) => !paired.has(model)).map((model): ListedModel => ({
    model, uncensored: uncensored.get(model.id), group: RECOMMENDED.has(model.id) ? "recommended" : "more",
  }));
  const more = rows.filter(({ group }) => group === "more")
    .sort((a, b) => Number(a.model.uncensored) - Number(b.model.uncensored) || (a.model.maker ?? "").localeCompare(b.model.maker ?? ""));
  return [...[...RECOMMENDED.keys()].flatMap((id) => rows.find(({ model }) => model.id === id) ?? []), ...more];
}

/** The row that a model stands in, itself or as the uncensored variant. */
export const rowOf = (rows: readonly ListedModel[], id: string | undefined) => rows.find(({ model, uncensored }) => model.id === id || uncensored?.id === id);

/** Whether a search asks for the uncensored variant: only by what its name has over that of the original, or by `word` for it. Not by its maker, or by anything else that finds the row. */
export function asksForVariant({ model, uncensored }: ListedModel, query: string, word: string) {
  const asked = query.trim().toLowerCase();
  if (!uncensored || !asked) return false;
  const isIn = ({ id, name }: ChatModel, before = "") => (before + slug(id)).includes(before + slug(asked)) || (before + name.toLowerCase()).includes(before + asked);
  // From the start of a word on: "red" stands within "uncensored" and does not ask for it.
  return !isIn(model) && (isIn(uncensored, "-") || isIn(uncensored, " ") || word.toLowerCase().startsWith(asked));
}

/** The model of somebody who chose none: never an uncensored one. */
export const defaultModel = (models: readonly ChatModel[]) => listModels(models).find(({ model }) => !model.uncensored)?.model.id ?? "";

export const modelName = (models: readonly ChatModel[], id: string, kept?: Readonly<Record<string, string>>) => models.find((model) => model.id === id)?.name ?? kept?.[id] ?? id.slice(id.indexOf("/") + 1);

/** The name without the word that is said beside it. */
export const plainName = ({ name, uncensored }: ChatModel) => uncensored ? name.replace(" Uncensored", "") : name;
