// What a signed receipt must say about a reply. The service checks the same before it passes one
// on (`proves` in services/chat/src/gateway.rs), and also what only it can: that the receipt is for
// the very bytes it exchanged with the gateway.
import type { Receipt } from "../engine/types";

type Event = Readonly<Record<string, unknown>>;

/** Why the receipt does not say that verified hardware ran this model. Every event of a kind counts, and at least one must be there. */
export function lacking(receipt: Receipt, model: string): string | undefined {
  const isAsked = (name: unknown) => typeof name === "string" && name.toLowerCase() === model.toLowerCase();
  const events = Array.isArray(receipt.event_log) ? receipt.event_log as readonly (Event | null)[] : [];
  const all = (type: string, holds: (event: Event) => boolean) => {
    const found = events.filter((event): event is Event => event?.type === type);
    return found.length > 0 && found.every(holds);
  };
  if (!isAsked(receipt.model)) return "The receipt is for another model.";
  // `<upstream>:<model>`
  if (!all("route.selected", ({ target_route_id: route }) => typeof route === "string" && route.includes(":") && isAsked(route.slice(route.indexOf(":") + 1)))) return "The receipt names no route to this model.";
  if (!all("upstream.verified", ({ result, required }) => result === "verified" && required === true)) return "The receipt does not say that the model's hardware was verified.";
  return undefined;
}
