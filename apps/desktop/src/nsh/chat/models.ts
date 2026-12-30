// Which models the picker offers first, and in what order. The names are the
// catalog's, read once in `engine/wire.ts`.
import type { ChatModel } from "./engine/types";
import type { TextKey } from "./i18n";

/** The models to start with, and why, the default first. One that the service does not offer is left out. */
const RECOMMENDED = new Map<string, TextKey>([
  ["deepseek/deepseek-v4.1-flash-1214", "models.why.fast"],
  ["moonshotai/kimi-k3.1-pro", "models.why.best"],
  ["qwen/qwen4-35b-a3b", "models.why.cheap"],
]);

export type ModelGroup = "recommended" | "more" | "documents" | "uncensored";

export interface ListedModel {
  model: ChatModel;
  group: ModelGroup;
  /** What sets it apart, in two or three words. */
  note?: TextKey;
}

const groupOf = ({ id, name, uncensored }: ChatModel): ModelGroup =>
  uncensored ? "uncensored"
    : RECOMMENDED.has(id) ? "recommended"
      // The catalog has no field for the small ones that only read a page out.
      : /OCR/.test(name) ? "documents" : "more";

/** The models in the order of the picker: the recommended ones, then each group by maker. */
export function listModels(models: readonly ChatModel[]): ListedModel[] {
  const listed = models.map((model): ListedModel => {
    const group = groupOf(model);
    return { model, group, note: group === "recommended" ? RECOMMENDED.get(model.id) : model.acceptsImages ? undefined : "models.textOnly" };
  });
  const of = (group: ModelGroup) => listed.filter((item) => item.group === group);
  const byMaker = (group: ModelGroup) => of(group).sort((a, b) => (a.model.maker ?? "").localeCompare(b.model.maker ?? ""));
  const places = [...RECOMMENDED.keys()];
  return [
    ...of("recommended").sort((a, b) => places.indexOf(a.model.id) - places.indexOf(b.model.id)),
    ...byMaker("more"), ...byMaker("documents"), ...byMaker("uncensored"),
  ];
}

/** The model of somebody who chose none: never an uncensored one. */
export const defaultModel = (models: readonly ChatModel[]) => listModels(models).find(({ group }) => group !== "uncensored")?.model.id ?? "";

export const modelName = (models: readonly ChatModel[], id: string) => models.find((model) => model.id === id)?.name ?? id.slice(id.indexOf("/") + 1);
