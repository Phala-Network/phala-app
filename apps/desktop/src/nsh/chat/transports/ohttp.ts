// The channel for browsers and phones: each request is sealed on this device to
// the attested key of the secure hardware. There is no plaintext fallback.
import { completionsTransport, type Fetch, httpError } from "../engine/completions";
import { ChatError, type ChatTransport } from "../engine/types";

/** What `createOhttpFetch` of `@phala/aci-verifier/ohttp` returns. */
export interface SealedChannel {
  fetch: Fetch;
  /** Proves the key's hardware and release; throws when it cannot. */
  confirm(): Promise<unknown>;
}

export function ohttpTransport(options: {
  baseUrl: string;
  channel: SealedChannel;
  headers?: () => Record<string, string>;
}): ChatTransport {
  const { baseUrl, channel, headers } = options;
  return completionsTransport({
    baseUrl, headers, channelError, fetch: channel.fetch, verify: async () => { await channel.confirm(); },
  });
}

/** `OhttpError`, read by its code so this module does not load the verifier. */
function channelError(error: unknown): ChatError | undefined {
  if (!(error instanceof Error) || error.name !== "OhttpError" || !("code" in error)) return undefined;
  switch (error.code) {
    case "attestation":
    case "invalid-response":
      return new ChatError("verification", error.message);
    case "refused":
      return httpError("status" in error && typeof error.status === "number" ? error.status : 502, "");
    case "incomplete":
      return new ChatError("interrupted", "The connection was lost before the reply finished.");
    default:
      return new ChatError("service", "The service refused the encrypted request. It was not sent again.");
  }
}
