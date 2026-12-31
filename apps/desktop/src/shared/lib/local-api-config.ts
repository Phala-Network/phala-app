import ipaddr from "ipaddr.js";
import type { ListenConfig } from "../contracts";

export function localAddressKind(value: string) {
  const address = value.trim();
  return ipaddr.isValid(address) ? ipaddr.parse(address).range() : undefined;
}

/** A listener being edited: the port keeps the text typed, so it can be cleared, until it is saved. */
export type ListenerDraft<Config extends ListenConfig = ListenConfig> = Omit<Config, "port"> & { port: string };

export function listenerDraft<Config extends ListenConfig>(config: Config): ListenerDraft<Config> {
  return { ...config, port: String(config.port) };
}

/** The port to save, or the first field to fix, in the order the form asks for them. */
export function listenerPort(draft: ListenerDraft, minPort: number): number | "address" | "port" | "clientHost" {
  const kind = localAddressKind(draft.listenAddress);
  if (!kind) return "address";
  // As the number field reads it, so `004180` and `4.18e3` are 4180; `Number` would read blank as 0.
  const port = draft.port.trim() ? Number(draft.port) : Number.NaN;
  if (!Number.isInteger(port) || port < minPort || port > 65_535) return "port";
  if (kind === "unspecified" && !draft.clientHost?.trim()) return "clientHost";
  return port;
}
