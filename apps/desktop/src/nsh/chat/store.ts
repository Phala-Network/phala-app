import { batch, cleanup, computed, signal } from "nsh";
import { createChatEngine, type ChatEngine } from "./engine/engine";
import type { ChatModel, ChatState, ChatTransport, Conversation } from "./engine/types";

export interface ChatStoreOptions {
  transport: ChatTransport;
  initial?: readonly Conversation[];
}

export type ChatStore = ReturnType<typeof createChatStore>;

/** The engine as signals, for one mounted page. */
export function createChatStore(options: ChatStoreOptions) {
  let publish = (_state: ChatState) => {};
  const engine: ChatEngine = createChatEngine({
    ...options,
    onChange: (state) => publish(state),
    // Text that arrives within one frame renders once.
    schedule: (apply) => void requestAnimationFrame(apply),
  });
  const state = signal(engine.state());
  publish = state.set;

  const models = signal<readonly ChatModel[]>([]);
  const model = signal("");
  const lifetime = new AbortController();
  cleanup(() => {
    lifetime.abort();
    engine.dispose();
  });

  /** Proves the channel, then reads the models over it. */
  const connect = async () => {
    await engine.verify();
    if (engine.state().channel.state !== "verified" || models().length) return;
    try {
      const listed = await options.transport.listModels(lifetime.signal);
      batch(() => {
        models.set(listed);
        if (!listed.some(({ id }) => id === model())) model.set(listed[0]?.id ?? "");
      });
    } catch {
      // The picker stays empty and sending stays off; checking again reads them again.
    }
  };
  void connect();

  const selected = computed(() => state().conversations.find(({ id }) => id === state().selectedId)!);
  return {
    engine, connect, models, model, selected,
    conversations: () => state().conversations,
    channel: () => state().channel,
    selectedModel: computed(() => models().find(({ id }) => id === model())),
    streaming: computed(() => selected().messages.some((message) => message.role === "assistant" && message.status === "streaming")),
    ready: computed(() => state().channel.state === "verified" && Boolean(model())),
  };
}
