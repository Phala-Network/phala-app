import { keyboardFrame, safeAreaInsets, Scroll, signal, Text, View, windowSize, type JSX } from "nsh";
import { Sheet as Drawer } from "nsh/base";
import { Button, IconButton, icons } from "../ui";
import { Composer } from "./Composer";
import { ConversationList } from "./ConversationList";
import { EncryptionLock } from "./Encryption";
import type { UserMessage } from "./engine/types";
import type { ChatStore } from "./store";
import { Transcript } from "./Transcript";

/** From this width the conversations stay beside the chat. */
const WIDE = 768;

export function ChatPage(props: {
  store: ChatStore;
  /** Marks everything shown as sample data, here and beside each encryption state. */
  sample?: string;
  /** Prompts a new chat offers. */
  suggestions?: readonly string[];
  /** Under the conversations, made once for the sidebar and once for the drawer. */
  footer?: () => JSX.Element;
}) {
  const { store } = props;
  const wide = () => windowSize().width >= WIDE;
  const insets = safeAreaInsets();
  const drawer = signal(false);
  const editing = signal<UserMessage | undefined>(undefined);
  const conversation = () => store.selected().id;

  return (
    <View class="flex-1 bg-background pt-[env(safe-area-inset-top)]">
      <If when={props.sample}>{(sample) => (
        <View role="status" class="items-center bg-warning/15 px-3 py-1.5"><Text class="text-center text-xs font-medium text-warning">{sample()}</Text></View>
      )}</If>
      <View class="min-h-0 flex-1 flex-row">
        <If when={wide()}>
          <View role="navigation" accessibilityLabel="Conversations" class="w-64 border-r border-border"><ConversationList store={store} />{props.footer?.()}</View>
        </If>
        <View class="min-w-0 flex-1" style={{ paddingBottom: Math.max(keyboardFrame().height, insets().bottom) }}>
          <View class="h-12 flex-row items-center gap-1 border-b border-border px-2">
            <If when={!wide()}>
              <IconButton ghost label="Conversations" icon={icons.panelLeft} onPress={() => drawer.set(true)} />
            </If>
            <Text role="header" class="min-w-0 flex-1 truncate pl-2 text-sm font-semibold text-foreground">{store.selected().title || "New chat"}</Text>
            <EncryptionLock scope="conversation" verification={store.channel()} sample={props.sample} />
          </View>
          <Each of={[conversation()]}>
            {() => (
              <If when={store.selected().messages.length} else={<Welcome store={store} suggestions={props.suggestions ?? []} />}>
                <Transcript messages={store.selected().messages} models={store.models()} sample={props.sample} actions={{
                  busy: store.streaming,
                  ready: store.ready,
                  edit: editing.set,
                  retry: (reply) => store.engine.retry(reply.id, store.model()),
                }} />
              </If>
            )}
          </Each>
          {/* A draft belongs to its conversation, or to the message being edited. */}
          <Each of={[editing()?.id ?? conversation()]}>
            {() => <Composer store={store} editing={editing()} onEditEnd={() => editing.set(undefined)} />}
          </Each>
        </View>
      </View>
      <Drawer side="left" open={drawer() && !wide()} onOpenChange={({ open }) => drawer.set(open)} accessibilityLabel="Conversations"
        backdropClass="bg-neutral-950/40" popupClass="h-full w-72 border-r border-border bg-background pt-[env(safe-area-inset-top)]">
        <ConversationList store={store} onChosen={() => { editing.set(undefined); drawer.set(false); }} />
        {props.footer?.()}
      </Drawer>
    </View>
  );
}

function Welcome(props: { store: ChatStore; suggestions: readonly string[] }) {
  return (
    <Scroll class="min-h-0 flex-1" contentClass="min-h-full justify-center">
      <View class="w-full items-center gap-4 px-4 py-6">
      <View class="items-center gap-2">
        <Text role="header" class="text-center text-xl font-semibold text-foreground">What can I help with?</Text>
        <Text class="max-w-lg text-pretty text-center text-sm leading-5 text-muted-foreground">Your messages are encrypted on this device before they are sent.</Text>
      </View>
      <View class="w-full max-w-xl flex-row flex-wrap justify-center gap-2">
        <Each of={props.suggestions}>
          {(suggestion) => <Button label={suggestion()} disabled={!props.store.ready()}
            onPress={() => props.store.engine.send({ text: suggestion() }, props.store.model())} />}
        </Each>
      </View>
      </View>
    </Scroll>
  );
}
