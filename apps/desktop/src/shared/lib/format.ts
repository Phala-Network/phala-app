import type { ListenConfig } from "../contracts";
import { formatCount, formatMoney } from "./intl.ts";

export function maskClientKey(key: string): string {
  if (!key) return "Unavailable";
  const prefix = key.startsWith("sk-pap-") ? "sk-pap-" : "";
  return `${prefix}${"•".repeat(12)}`;
}

export function localEndpoint(config: ListenConfig): string | undefined {
  const host = config.clientHost?.trim() || config.listenAddress.trim();
  if (!host || !Number.isInteger(config.port) || config.port < 1 || config.port > 65_535) return undefined;
  const wrapped = host.includes(":") && !host.startsWith("[") ? `[${host}]` : host;
  return `http://${wrapped}:${config.port}`;
}

export function serviceHost(value: string): string {
  try {
    return new URL(value).host;
  } catch {
    return value;
  }
}

export function hardwareName(value: string): string {
  return value.toLowerCase() === "tdx" ? "Intel TDX" : value.toUpperCase();
}

export function trustName(value: string): string {
  return value === "hardware_verified" ? "Hardware verified" : value.replaceAll("_", " ");
}

export function shorten(value: string, length: number): string {
  if (value.length <= length) {
    return value;
  }
  const half = Math.floor((length - 3) / 2);
  return `${value.slice(0, half)}...${value.slice(-half)}`;
}

export function parentDirectory(value: string): string {
  const separator = Math.max(value.lastIndexOf("/"), value.lastIndexOf("\\"));
  return separator > 0 ? value.slice(0, separator) : value;
}

/** The share of responses that were protected. It is rounded down, so 100% means every one. */
export function protectedShare(count: number, total: number): string {
  return `${formatCount(Math.floor((count * 1000) / total) / 10)}%`;
}

/** What the usage chart plots. */
export type UsageMetric = "tokens" | "cost" | "requests";

/** A value of the usage chart's metric: a cost as the Cost card writes it, a count in full. */
export function formatUsageValue(metric: UsageMetric, value: number): string {
  return metric === "cost" ? formatMoney(value) : formatCount(value);
}
