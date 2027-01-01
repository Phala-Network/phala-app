import type { ModelKind, ModelSummary } from "../../shared/contracts";
import { icons, type IconSource } from "../ui/icons";
import { currency, formatCompact } from "./format";
import { isKey, t, type TextKey } from "../i18n";

export const MODEL_KINDS: { value: ModelKind; label: TextKey; icon: IconSource }[] = [
  { value: "chat", label: "models.kind.chat", icon: icons.type },
  { value: "embeddings", label: "models.kind.embeddings", icon: icons.database },
  { value: "decisions", label: "models.kind.decisions", icon: icons.listChecks },
  { value: "image", label: "models.kind.image", icon: icons.image },
  { value: "transcription", label: "models.kind.transcription", icon: icons.mic },
  { value: "speech", label: "models.kind.speech", icon: icons.audioLines },
  { value: "rerank", label: "models.kind.rerank", icon: icons.scanSearch },
];

/** A figure column in a kind's models table; the header carries the unit. */
export interface ModelColumn {
  label: TextKey;
  value(model: ModelSummary): string | undefined;
  /** Shown only while a model in the table has a value. */
  optional?: boolean;
  /** Left out of a narrow table, which keeps the price columns. */
  secondary?: boolean;
}

const rate = (label: TextKey, price: (model: ModelSummary) => number | undefined, options: Partial<ModelColumn> = {}): ModelColumn => ({
  label,
  value: (model) => {
    const amount = price(model);
    return amount === undefined ? undefined : currency(amount);
  },
  ...options,
});
const context: ModelColumn = { label: "models.context", value: (model) => model.contextLength ? formatCompact(model.contextLength) : undefined, secondary: true };
const input = rate("models.column.input", (model) => model.inputPricePerMillion);
const output = rate("models.column.output", (model) => model.outputPricePerMillion);
// A zero cache rate means the service does not price the cache, as on the RedPill web.
const cacheRead = rate("models.column.cacheRead", (model) => model.cacheReadPricePerMillion || undefined, { optional: true, secondary: true });
const cacheWrite = rate("models.column.cacheWrite", (model) => model.cacheWritePricePerMillion || undefined, { optional: true, secondary: true });

const KIND_COLUMNS: Record<ModelKind, ModelColumn[]> = {
  chat: [context, input, output, cacheRead, cacheWrite],
  embeddings: [context, input],
  rerank: [context, input],
  decisions: [input, output],
  image: [rate("models.column.image", (model) => model.imagePrice)],
  transcription: [rate("models.column.minute", (model) => model.audioPricePerSecond === undefined ? undefined : model.audioPricePerSecond * 60)],
  speech: [rate("models.column.characters", (model) => model.speechPricePerCharacter === undefined ? undefined : model.speechPricePerCharacter * 1_000_000)],
};

export function modelColumns(kind: ModelKind, models: ModelSummary[]): ModelColumn[] {
  return KIND_COLUMNS[kind].filter((column) => !column.optional || models.some((model) => column.value(model) !== undefined));
}

/** Every price that applies to the model's kind, labelled for a details list. */
export function modelPrices(model: ModelSummary): { label: string; value: string }[] {
  const unit = (label: TextKey, per: TextKey, price: number | undefined) => price === undefined ? [] : [{ label: t(label), value: t(per, { price: currency(price) }) }];
  switch (model.kind) {
    case "image": return unit("models.price.image", "models.per.image", model.imagePrice);
    case "transcription": return unit("models.price.audio", "models.per.minute", model.audioPricePerSecond === undefined ? undefined : model.audioPricePerSecond * 60);
    case "speech": return unit("models.price.speech", "models.per.characters", model.speechPricePerCharacter === undefined ? undefined : model.speechPricePerCharacter * 1_000_000);
    default: {
      const perMillion = (column: ModelColumn, label: TextKey, price: number | undefined) =>
        KIND_COLUMNS[model.kind].includes(column) ? unit(label, "models.per.tokens", price) : [];
      return [
        ...perMillion(input, "models.price.input", model.inputPricePerMillion),
        ...perMillion(output, "models.price.output", model.outputPricePerMillion),
        ...perMillion(cacheRead, "models.price.cacheRead", model.cacheReadPricePerMillion || undefined),
        ...perMillion(cacheWrite, "models.price.cacheWrite", model.cacheWritePricePerMillion || undefined),
      ];
    }
  }
}

export function modelLifecycle(model: ModelSummary, now = Date.now()): { status: "deprecated" | "deprecating"; date: number } | undefined {
  if (!model.deprecationDate) return undefined;
  const date = model.deprecationDate * 1_000;
  return { status: date > now ? "deprecating" : "deprecated", date };
}

export function modelMatches(model: ModelSummary, search: string): boolean {
  const text = search.trim().toLowerCase();
  return !text || model.name.toLowerCase().includes(text) || model.id.toLowerCase().includes(text);
}

/** A catalog feature or modality as a label: `tools` is "Tool use", `image` is "Image". */
export function catalogLabel(value: string): string {
  const key = `models.can.${value}`;
  if (isKey(key)) return t(key);
  const label = value.replaceAll("_", " ");
  return label.charAt(0).toUpperCase() + label.slice(1);
}

export function hasContextWindow(model: ModelSummary): boolean {
  return model.kind !== "image" && model.kind !== "transcription";
}

export function hasOutputTokens(model: ModelSummary): boolean {
  return KIND_COLUMNS[model.kind].includes(output);
}

/** Names models in a list: by name, or by id where two have the same one or the catalog has none. */
export function modelNames(models: readonly ModelSummary[] = []): (id: string) => string {
  const names = new Map(models.map((model) => [model.id, displayName(model)]));
  const seen = [...names.values()];
  return (id) => {
    const name = names.get(id);
    return name && seen.indexOf(name) === seen.lastIndexOf(name) ? name : id;
  };
}

/** The service marks TEE models in the name; the TEE badge says it once. */
export function displayName(model: ModelSummary): string {
  return model.isTee ? model.name.replace(/ \[TEE\]$/, "") : model.name;
}
