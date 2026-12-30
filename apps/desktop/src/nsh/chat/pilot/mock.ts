import { ChatError, type ChatTransport, type Conversation, type ReplyEvent } from "../engine/types";
import { sampleFor, samples } from "./samples";

export type SampleCheck = "passes" | "waits" | "fails";

export interface MockOptions {
  check: () => SampleCheck;
  /** The pause between two chunks, in milliseconds. */
  pace?: number;
}

/** Plays recorded replies. It opens no connection and proves nothing. */
export function mockTransport(options: MockOptions): ChatTransport {
  const pace = options.pace ?? 24;
  return {
    async verify(signal) {
      await wait(pace * 40, signal);
      while (options.check() === "waits") await wait(200, signal);
      if (options.check() === "fails") throw new ChatError("verification", "Sample failure: the hardware's signature does not match.");
    },

    listModels: async () => [
      { id: "z-ai/glm-5.3", name: "GLM 5.3", acceptsImages: false },
      { id: "moonshotai/kimi-k3.1-pro", name: "Kimi K3.1 Pro", acceptsImages: true },
      { id: "qwen/qwen4-35b-a3b", name: "Qwen4 35B A3B", acceptsImages: true },
    ].reverse(),

    async *reply({ messages }, signal): AsyncGenerator<ReplyEvent> {
      const asked = messages.at(-1);
      const sample = asked?.role === "user" ? sampleFor(asked.text, asked.images.length > 0) : sampleFor("", false);
      yield { type: "verification", verification: { state: "verifying" } };
      await wait(pace * 15, signal);
      if (sample.failure === "quota") throw new ChatError("quota", "Your credit is used up.");
      for (const text of chunks(sample.reasoning ?? "")) {
        await wait(pace, signal);
        yield { type: "reasoning", text };
      }
      for (const text of chunks(sample.text)) {
        await wait(pace, signal);
        yield { type: "text", text };
      }
      if (sample.failure === "interrupted") throw new ChatError("interrupted", "The connection was lost before the reply finished.");
      yield { type: "finish", truncated: false };
      await wait(pace * 20, signal);
      yield {
        type: "verification",
        verification: sample.failure === "reply" ? { state: "failed", detail: "Sample failure: the signed receipt does not match this reply." } : { state: "verified" },
      };
    },
  };
}

/** About one token each: a few letters, or one or two Chinese characters. */
function chunks(text: string): string[] {
  return text.match(/\s*[\u3000-\u9fff\uff00-\uffef]{1,2}|\s*[^\s\u3000-\u9fff\uff00-\uffef]{1,5}|\s+/g) ?? [];
}

function wait(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal.aborted) return reject(signal.reason);
    const abort = () => {
      clearTimeout(timer);
      reject(signal.reason);
    };
    const timer = setTimeout(() => {
      signal.removeEventListener("abort", abort);
      resolve();
    }, ms);
    signal.addEventListener("abort", abort, { once: true });
  });
}

export function sampleConversations(): Conversation[] {
  const conversation = (id: string, title: string, indexes: readonly number[]): Conversation => ({
    id: `sample-${id}`,
    title,
    messages: indexes.flatMap((index, at) => {
      const sample = samples[index]!;
      return [
        { role: "user", id: `sample-${id}-${at}-sent`, text: sample.prompt, images: [] },
        {
          role: "assistant", id: `sample-${id}-${at}-reply`, model: "qwen/qwen4-35b-a3b", text: sample.text,
          reasoning: sample.reasoning ?? "", reasoningMs: sample.reasoning ? 4_000 : undefined, status: "done",
          verification: { state: "verified" },
        },
      ] as const;
    }),
  });
  return [
    conversation("privacy", "Who can read my messages?", [0]),
    conversation("chinese", "用中文解释端到端加密", [1]),
    conversation("math", "The quadratic formula", [2, 4]),
    conversation("long", "200 messages", Array.from({ length: 100 }, (_, turn) => [0, 1, 2, 4][turn % 4]!)),
  ];
}
