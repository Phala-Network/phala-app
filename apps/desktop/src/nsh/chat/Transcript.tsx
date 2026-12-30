import { computed, List, signal, View, type ListRef } from "nsh";
import { IconButton, icons } from "../ui";
import { versionsOf } from "./engine/tree";
import type { AssistantMessage, ChatModel, Conversation, Message, UserMessage } from "./engine/types";
import { t } from "./i18n";
import { type MessageActions, Reply, SentMessage, type Version } from "./Messages";
import type { SaveFile } from "./save-file";

/** How close to the end still counts as reading the newest text. */
const FOLLOW = 40;

/** One conversation. Mount a new one for another conversation, so it opens at its end. */
export function Transcript(props: {
  conversation: Conversation;
  /** The path of the conversation that is shown. */
  messages: readonly Message[];
  /** Replies whose stream is lost for now. */
  reconnecting: readonly string[];
  models: readonly ChatModel[];
  sample?: string;
  saveFile?: SaveFile;
  actions: MessageActions;
}) {
  let list: ListRef | undefined;
  const atEnd = signal(true);
  // List cells are reused, so a row's own state is kept here, by message and part.
  const reasoning = signal<Record<string, boolean>>({});
  const modelName = (id: string) => props.models.find((model) => model.id === id)?.name ?? id.slice(id.indexOf("/") + 1);

  const version = (message: Message): Version => {
    const versions = versionsOf(props.conversation, message);
    return { index: versions.findIndex(({ id }) => id === message.id) + 1, count: versions.length };
  };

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
          accessibilityLabel={t("message.list")}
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
                    version={version(message())}
                    last={props.messages.at(-1)?.id === message().id}
                    reconnecting={props.reconnecting.includes(message().id)}
                    modelName={modelName((message() as AssistantMessage).model)}
                    temporary={Boolean(props.conversation.temporary)}
                    sample={props.sample}
                    saveFile={props.saveFile}
                    reasoningOpen={(index) => Boolean(reasoning()[`${message().id} ${index}`])}
                    onToggleReasoning={(index) => {
                      const key = `${message().id} ${index}`;
                      reasoning.update((open) => ({ ...open, [key]: !open[key] }));
                    }}
                    actions={props.actions}
                  />
                }>
                  <SentMessage message={message() as UserMessage} version={version(message())} actions={props.actions} />
                </If>
              </View>
            );
          }}
        </List>
      </View>
      <If when={!atEnd()}>
        <View class="absolute bottom-3 left-0 right-0 items-center" style={{ pointerEvents: "box-none" }}>
          <IconButton label={t("message.latest")} icon={icons.arrowDown} onPress={() => list?.scrollToEnd({ animated: true })} />
        </View>
      </If>
    </View>
  );
}
