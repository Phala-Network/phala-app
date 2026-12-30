import { computed, keymap, Scroll, Text, View } from "nsh";
import { Button, Icon, icons, Muted, PressTarget, type IconSource } from "../ui";
import { ConversationMenu } from "./ConversationMenu";
import { groupConversations } from "./engine/history";
import type { Conversation } from "./engine/types";
import type { ChatStore } from "./store";

export function ConversationList(props: {
  store: ChatStore;
  /** Beside the chat, where the pointer reveals each row's menu. */
  wide: boolean;
  onSearch: () => void;
  onRename: (conversation: Conversation) => void;
  onChosen?: () => void;
}) {
  const { store } = props;
  const groups = computed(() => groupConversations(store.conversations(), Date.now()));
  const history = () => store.history();
  return (
    <View class="min-h-0 flex-1">
      <View class="gap-0.5 px-2 pb-2 pt-3">
        <Entry label="New chat" icon={icons.squarePen} onPress={() => { store.engine.create(); props.onChosen?.(); }} />
        <Entry label="Search chats" icon={icons.search} hint={props.wide ? keymap.label("mod+k") : undefined} onPress={props.onSearch} />
      </View>
      <Scroll class="min-h-0 flex-1" contentClass="px-2 pb-3">
        <If when={history().state === "loading"}><Skeleton /></If>
        <If when={history().state === "failed"}>
          <View class="items-start gap-2 px-3 py-2">
            <Muted text="Your saved chats could not be read." />
            <Button size="xs" label="Try again" icon={icons.rotateCw} onPress={() => void store.engine.load()} />
          </View>
        </If>
        <If when={history().state === "ready" && !groups().length}>
          <View class="px-3 py-2"><Muted text="Your chats will appear here." /></View>
        </If>
        <View accessibilityLabel="Chats" class="gap-3">
          <Each of={groups()} key={({ title }) => title}>
            {(group) => (
              <View class="gap-0.5">
                <Text role="header" class="px-3 pb-1 pt-2 text-xs font-medium text-muted-foreground">{group().title}</Text>
                <Each of={group().conversations} key={({ id }) => id}>
                  {(conversation) => <Row store={store} conversation={conversation()} wide={props.wide} onRename={props.onRename} onChosen={props.onChosen} />}
                </Each>
              </View>
            )}
          </Each>
        </View>
        <If when={history().unreadable}>
          {(count) => <View class="px-3 pt-3"><Muted text={`${count() === 1 ? "1 chat was" : `${count()} chats were`} saved by another version of this app and cannot be shown.`} /></View>}
        </If>
      </Scroll>
      <If when={history().unsaved}>
        <View role="alert" class="px-5 py-2"><Text class="text-sm text-destructive">The last change could not be saved on this device.</Text></View>
      </If>
    </View>
  );
}

function Entry(props: { label: string; icon: IconSource; hint?: string; onPress: () => void }) {
  return (
    <PressTarget accessibilityLabel={props.label} onPress={props.onPress}
      class="h-(--height-nav) pointer-coarse:h-11 flex-row items-center gap-2.5 rounded-(--radius-nav) px-3 hover:bg-muted active:bg-muted">
      <Icon source={props.icon} />
      <Text class="min-w-0 flex-1 truncate text-sm text-foreground">{props.label}</Text>
      <If when={props.hint}><Text class="text-xs text-muted-foreground">{props.hint}</Text></If>
    </PressTarget>
  );
}

function Row(props: { store: ChatStore; conversation: Conversation; wide: boolean; onRename: (conversation: Conversation) => void; onChosen?: () => void }) {
  const selected = () => props.store.selected().id === props.conversation.id;
  return (
    <View class="group h-(--height-nav) pointer-coarse:h-11 flex-row items-center rounded-(--radius-nav) pr-0.5" classList={{ "bg-accent": selected(), "hover:bg-muted": !selected() }}>
      <PressTarget accessibilityLabel={props.conversation.unread ? `${props.conversation.title}, new reply` : props.conversation.title} accessibilityState={{ selected: selected() }}
        onPress={() => { props.store.engine.select(props.conversation.id); props.onChosen?.(); }}
        class="h-full min-w-0 flex-1 flex-row items-center gap-2 rounded-(--radius-nav) pl-3">
        <Text class="min-w-0 flex-1 truncate text-sm text-foreground" classList={{ "font-medium": selected() || Boolean(props.conversation.unread) }}>{props.conversation.title}</Text>
        <If when={props.conversation.unread}><UnreadDot /></If>
      </PressTarget>
      <ConversationMenu store={props.store} conversation={props.conversation} onRename={props.onRename}
        class={props.wide && !selected() ? "opacity-0 focus:opacity-100 group-hover:opacity-100 aria-expanded:opacity-100" : ""} />
    </View>
  );
}

/** A reply ended while another chat was open. The label beside it says so in words. */
export function UnreadDot(props: { class?: string }) {
  return <View class={`size-2 shrink-0 rounded-full bg-primary ${props.class ?? ""}`} style={{ pointerEvents: "none" }} />;
}

function Skeleton() {
  return (
    <View role="status" accessibilityLabel="Loading your chats" class="animate-pulse gap-4 px-3 py-3 motion-reduce:animate-none">
      <Each of={["w-24", "w-40", "w-32", "w-44", "w-28"]}>{(width) => <View class={`h-3.5 rounded-full bg-muted ${width()}`} />}</Each>
    </View>
  );
}
