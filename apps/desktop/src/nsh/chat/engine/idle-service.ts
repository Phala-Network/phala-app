// The service of tests: this device trusts it, and it has nothing to give. A test adds what it is about.
import { type ChannelProof, CHANNEL_CHECKS, ChatError, type ChatTransport } from "./types";

export const proof: ChannelProof = { at: 0, checks: CHANNEL_CHECKS.map((id) => ({ id, passed: true })), facts: [], evidence: {} };

export const idleService = (own: Partial<ChatTransport> = {}): ChatTransport => ({
  verify: async (_signal, report) => report(proof),
  listModels: async () => [],
  features: async () => ({}),
  transcribe: async () => ({ text: "" }),
  start: () => Promise.reject(new ChatError("network", "None.")),
  follow: () => { throw new ChatError("network", "None."); },
  cancel: async () => {},
  check: async () => ({ state: "verified" }),
  ...own,
});
