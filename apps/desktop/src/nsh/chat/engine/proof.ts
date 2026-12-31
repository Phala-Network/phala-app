// Proves the channel and the replies that came through it.
import type { Records } from "./records";
import { receiptsToCheck, weakest } from "./reply";
import type { Chats } from "./state";
import { type AssistantMessage, CHANNEL_CHECKS, type ChannelProof, ChatError, type ChatTransport, type Verification } from "./types";

interface ProofOptions {
  transport: ChatTransport;
  chats: Chats;
  records: Records;
  answered: <T>(task: Promise<T>) => Promise<T>;
  /** Called when the channel is proven. */
  reconnect: () => void;
}

const told = ({ kind, message }: ChatError) => ({ detail: message, ...(kind === "clock" && { clock: true }) });

export type Proof = ReturnType<typeof createProof>;

export function createProof({ transport, chats, records, answered, reconnect }: ProofOptions) {
  const { lifetime, state, publish, find, updateReply, replyOf, open } = chats;
  const { save } = records;
  /** Runs whose receipts are being checked. */
  const checking = new Set<string>();
  let check: AbortController | undefined;

  /** Without `again` a proof counts that was just made, as at the start. */
  const verify = async (again = true) => {
    check?.abort();
    const { signal } = (check = new AbortController());
    let proof: ChannelProof | undefined;
    publish({ ...state(), channel: { state: "verifying" } });
    try {
      await transport.verify(signal, (found) => {
        if (!signal.aborted) publish({ ...state(), channel: { state: "verifying", proof: (proof = found) } });
      }, again);
      if (signal.aborted) return;
      // A transport that forgets a check must not open the channel.
      const { checks } = proof ?? { checks: [] };
      if (!CHANNEL_CHECKS.every((id) => checks.some((made) => made.id === id)) || checks.some(({ passed }) => !passed)) {
        throw new ChatError("verification", "Not every check was made.");
      }
      publish({ ...state(), channel: { state: "verified", proof } });
      reconnect();
      proveAll();
    } catch (error) {
      if (signal.aborted) return;
      if (error instanceof ChatError && error.kind === "network") {
        publish({ ...state(), channel: { state: "unreachable", detail: error.message, proof } });
      } else fail(error instanceof ChatError ? error : new ChatError("verification", "The secure hardware could not be verified."), proof);
    }
  };
  /** Without a proof, what was checked earlier counts no more. */
  const fail = (error: ChatError, proof?: ChannelProof) => publish({ ...state(), channel: { state: "failed", ...told(error), proof } });

  /** Checks the receipts of the replies read so far. A reply that goes on meanwhile is checked again at its end. */
  const prove = (id: string) => {
    if (!open()) return;
    const { messages = [], compactions = [] } = find(id) ?? {};
    for (const message of [...messages, ...compactions]) if (message.role === "assistant") void proveReply(id, message);
  };
  /** Also those that could not be checked before. */
  const proveAll = () => { for (const { id } of state().conversations) prove(id); };
  const proveReply = async (id: string, reply: AssistantMessage) => {
    const { id: replyId, model, run, responses } = reply;
    const receipts = receiptsToCheck(reply);
    if (!receipts.length || checking.has(run.id)) return;
    checking.add(run.id);
    if (receipts.length === responses.length) updateReply(id, replyId, (current) => ({ ...current, verification: { state: "verifying" } }));
    const found = await Promise.all(receipts.map((receipt) => answered(transport.check(receipt, model, lifetime.signal)).catch((error): Verification =>
      ({ state: "unreachable", ...(error instanceof ChatError && told(error)) }))));
    checking.delete(run.id);
    if (lifetime.signal.aborted || replyOf(id, replyId)?.run.id !== run.id) return;
    updateReply(id, replyId, (current) => ({ ...current, verification: weakest(responses, found) }));
    save(id);
  };

  return { verify, fail, prove, proveAll, abandon: () => check?.abort() };
}
