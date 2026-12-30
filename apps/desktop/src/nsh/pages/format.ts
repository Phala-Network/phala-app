import { AGENTS, type RequestActivity, type Tone } from "../../shared/contracts";

import { formatCompact, formatCount } from "../../shared/lib/format";
import { t } from "../i18n";
export { currency, formatCalendarDate, formatCompact, formatCount, formatDay, formatMoney, formatTimestamp } from "../../shared/lib/format";

export function formatTokens(tokens: number): string {
  return formatCompact(tokens);
}

/** Elapsed time of a session as `h:mm:ss`. */
export function elapsed(seconds: number): string {
  const h = Math.floor(seconds / 3600);
  const m = String(Math.floor((seconds % 3600) / 60)).padStart(2, "0");
  const s = String(seconds % 60).padStart(2, "0");
  return `${h}:${m}:${s}`;
}

/** A billed audio duration such as "45s", "2m 05s" or "1h 02m 05s". */
export function formatAudioDuration(totalSeconds: number): string {
  const seconds = Math.max(Math.round(totalSeconds), 0);
  if (seconds < 60) return t("duration.seconds", { seconds });
  const hours = Math.floor(seconds / 3600);
  const minutes = Math.floor((seconds % 3600) / 60);
  const remainder = String(seconds % 60).padStart(2, "0");
  if (hours === 0) return t("duration.minutes", { minutes, seconds: remainder });
  return t("duration.hours", { hours: formatCount(hours), minutes: String(minutes).padStart(2, "0"), seconds: remainder });
}

export function isRequestCancelled(activity: RequestActivity): boolean {
  return activity.leftDevice && activity.verified === null
    && activity.responseInterruption === "clientCancelled";
}

export function outcomeOf(activity: RequestActivity): { label: string; tone: Tone } {
  if (!activity.leftDevice) return { label: t("outcome.blocked"), tone: "neutral" };
  if (isRequestCancelled(activity)) return { label: t("outcome.cancelled"), tone: "neutral" };
  if (activity.verified === false) return { label: t("outcome.failedProof"), tone: "danger" };
  if (activity.status < 200 || activity.status >= 300) return { label: t("outcome.upstream"), tone: "danger" };
  if (activity.verified === true) return { label: t("outcome.protected"), tone: "success" };
  if (activity.receiptId) return { label: t("outcome.unverified"), tone: "warning" };
  return { label: t("outcome.noReceipt"), tone: "warning" };
}

/** The client a usage record names: an agent, or the Local API's own key. */
export function agentName(id?: string): string {
  if (id === "local-tools") return t("format.localApi");
  return AGENTS.find((agent) => agent.id === id)?.name ?? id ?? t("format.unknownClient");
}

type UsageFigures = Pick<RequestActivity, "inputTokens" | "outputTokens" | "imageCount" | "audioSeconds" | "speechCharacters">;

export function usageTokens(item: Pick<RequestActivity, "inputTokens" | "outputTokens">): number | undefined {
  return item.inputTokens === undefined && item.outputTokens === undefined ? undefined : (item.inputTokens ?? 0) + (item.outputTokens ?? 0);
}

export function hasMediaUsage(item: UsageFigures): boolean {
  return (item.imageCount ?? 0) > 0 || (item.audioSeconds ?? 0) > 0 || (item.speechCharacters ?? 0) > 0;
}

/** Billed images and audio, then tokens, each as a figure and its unit. */
export function usageParts(item: UsageFigures): { value: string; unit: string }[] {
  const parts: { value: string; unit: string }[] = [];
  if (item.imageCount) parts.push({ value: formatCount(item.imageCount), unit: item.imageCount === 1 ? t("unit.image") : t("unit.images") });
  if (item.audioSeconds) parts.push({ value: formatAudioDuration(item.audioSeconds), unit: t("unit.audio") });
  if (item.speechCharacters) parts.push({ value: formatCount(item.speechCharacters), unit: t("unit.characters") });
  const tokens = usageTokens(item);
  if (tokens !== undefined && (tokens > 0 || parts.length === 0)) parts.push({ value: formatTokens(tokens), unit: t("unit.tokens") });
  return parts;
}

/** The billed media of a summary, such as "2 images · 1m 05s audio". */
export function formatMediaUsage(summary: Pick<UsageFigures, "imageCount" | "audioSeconds" | "speechCharacters">): string {
  return usageParts({ imageCount: summary.imageCount, audioSeconds: summary.audioSeconds, speechCharacters: summary.speechCharacters })
    .map((part) => `${part.value} ${part.unit}`).join(" · ");
}
