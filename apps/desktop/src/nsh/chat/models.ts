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
}

interface Remarks {
  /** What sets it apart, in two or three words. */
  note?: TextKey;
  /** What it is for, in a sentence. The catalog's own says how a model is served. */
  about?: TextKey;
}

export function remarksOn(model: ChatModel): Remarks {
  const why = RECOMMENDED.get(model.id);
  if (why) return { note: `models.why.${why}`, about: `models.about.${why}` };
  // Its group says what it is.
  return { note: model.acceptsImages ? undefined : "models.textOnly", about: model.uncensored ? "models.about.uncensored" : undefined };
}

/** The models in the order of the picker: the recommended ones, then the others by maker, and last those made to refuse less. */
export function listModels(models: readonly ChatModel[]): ListedModel[] {
  // Those for OCR only read a page out. The catalog has no field for that. A chat that uses one keeps it.
  const rows = models.filter(({ name }) => !name.includes("OCR"))
    .map((model): ListedModel => ({ model, group: model.uncensored ? "uncensored" : RECOMMENDED.has(model.id) ? "recommended" : "more" }));
  const of = (wanted: ModelGroup) => rows.filter(({ group }) => group === wanted);
  return [
    ...[...RECOMMENDED.keys()].flatMap((id) => of("recommended").find(({ model }) => model.id === id) ?? []),
    ...of("more").sort((a, b) => (a.model.maker ?? "").localeCompare(b.model.maker ?? "")),
    ...of("uncensored"),
  ];
}

/** The model of somebody who chose none: never an uncensored one. */
export const defaultModel = (models: readonly ChatModel[]) => listModels(models).find(({ model }) => !model.uncensored)?.model.id ?? "";

export const modelName = (models: readonly ChatModel[], id: string, kept?: Readonly<Record<string, string>>) => models.find((model) => model.id === id)?.name ?? kept?.[id] ?? id.slice(id.indexOf("/") + 1);

/** The name without the word that is said beside it. */
export const plainName = ({ name, uncensored }: ChatModel) => uncensored ? name.replace(" Uncensored", "") : name;
