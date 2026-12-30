import { computed, List, signal, View, type ListRef } from "nsh";
import { IconButton, icons } from "../ui";
import type { AssistantMessage, ChatModel, Message, UserMessage } from "./engine/types";
import { type MessageActions, Reply, SentMessage } from "./Messages";

/** How close to the end still counts as reading the newest text. */
const FOLLOW = 40;

/** One conversation. Mount a new one for another conversation, so it opens at its end. */
export function Transcript(props: {
  messages: readonly Message[];
  models: readonly ChatModel[];
  sample?: string;
  actions: MessageActions;
}) {
  let list: ListRef | undefined;
  const atEnd = signal(true);
  // List cells are reused, so a row's own state is kept here by message.
  const reasoning = signal<Record<string, boolean>>({});
  const modelName = (id: string) => props.models.find((model) => model.id === id)?.name ?? id;

  return (
    <View class="min-h-0 flex-1">
      <View selectable class="min-h-0 flex-1">
        <List
          ref={list}
          each={props.messages}
          keyExtractor={(message) => message.id}
          estimatedItemSize={160}
          alignment="bottom"
          maintainVisibleContentPosition={{ autoscrollToBottomThreshold: FOLLOW }}
          keyboardDismissMode="interactive"
          scrollEventThrottle={100}
          onScroll={({ offset, size, contentSize }) => atEnd.set(offset.y + size.height >= contentSize.height - FOLLOW)}
          accessibilityLabel="Messages"
          testID="transcript"
          class="flex-1"
          contentClass="py-3"
        >
          {(message) => {
            const role = computed(() => message().role);
            return (
              <View class="w-full max-w-3xl self-center px-4">
                <If when={role() === "user"} else={
                  <Reply
                    message={message() as AssistantMessage}
                    modelName={modelName((message() as AssistantMessage).model)}
                    sample={props.sample}
                    reasoningOpen={Boolean(reasoning()[message().id])}
                    onToggleReasoning={() => reasoning.update((open) => ({ ...open, [message().id]: !open[message().id] }))}
                    actions={props.actions}
                  />
                }>
                  <SentMessage message={message() as UserMessage} actions={props.actions} />
                </If>
              </View>
            );
          }}
        </List>
      </View>
      <If when={!atEnd()}>
        <View class="absolute bottom-3 left-0 right-0 items-center" style={{ pointerEvents: "box-none" }}>
          <IconButton label="Go to the latest message" icon={icons.arrowDown} onPress={() => list?.scrollToEnd({ animated: true })} />
        </View>
      </If>
    </View>
  );
}
