import { announce, computed, effect, keymap, Scroll, signal, Text, token, View } from "nsh";
import { Checkbox } from "nsh/base";
import { ActionArea, Button, Icon, IconButton, icons, Muted, PressTarget, type IconSource } from "../ui";
import { conversationActions, ConversationMenu } from "./ConversationMenu";
import { archiveConversations, binConversations } from "./dialogs";
import { groupConversations } from "./engine/history";
import type { Conversation } from "./engine/types";
import { t } from "./i18n";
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
  const listed = computed(() => store.conversations().filter(({ archived }) => !archived));
  const groups = computed(() => groupConversations(listed(), Date.now()));
  /** The chats chosen to do something with together. */
  const chosen = signal<ReadonlySet<string> | undefined>(undefined);
  const chosenChats = () => listed().filter(({ id }) => chosen()?.has(id));
  const toggle = (id: string) => chosen.update((ids) => {
    const next = new Set(ids);
    if (!next.delete(id)) next.add(id);
    return next;
  });
  const act = (action: typeof binConversations) => {
    const chats = chosenChats();
    chosen.set(undefined);
    action(store, chats);
  };
  effect(() => { if (chosen()) keymap.bind("escape", () => chosen.set(undefined), { when: "always" }); });
  const history = () => store.history();
  return (
    <View class="min-h-0 flex-1">
      <If when={!chosen()} else={
        <View role="toolbar" accessibilityLabel={t("select.start")} class="gap-1 px-2 pb-2 pt-3">
          <View class="flex-row items-center gap-1 pl-3">
            <Text accessibilityLiveRegion="polite" class="min-w-0 flex-1 text-sm font-medium text-foreground">{t("select.count", { count: chosenChats().length })}</Text>
            <IconButton ghost size="sm" label={t("common.cancel")} icon={icons.x} onPress={() => chosen.set(undefined)} />
          </View>
          <View class="flex-row flex-wrap gap-1.5 px-1">
            <Button size="sm" label={t("archive.move")} icon={icons.archive} disabled={!chosenChats().length} onPress={() => act(archiveConversations)} />
            <Button size="sm" variant="danger" label={t("common.delete")} icon={icons.trash} disabled={!chosenChats().length} onPress={() => act(binConversations)} />
            <Button size="sm" variant="ghost" label={t("select.all")} disabled={chosenChats().length === listed().length} onPress={() => chosen.set(new Set(listed().map(({ id }) => id)))} />
          </View>
        </View>
      }>
      <View class="gap-0.5 px-2 pb-2 pt-3">
        <Entry label={t("page.newChat")} icon={icons.squarePen} onPress={() => { store.engine.create(); props.onChosen?.(); }} />
        {/* It is in no list, so the way back to it is here. */}
        <If when={!props.wide && store.selected().temporary}><Entry label={t("page.temporary")} icon={icons.messageCircleDashed} onPress={() => props.onChosen?.()} /></If>
        <Entry label={t("list.search")} icon={icons.search} hint={props.wide ? keymap.label("mod+k") : undefined} onPress={props.onSearch} />
      </View>
      </If>
      <Scroll class="min-h-0 flex-1" contentClass="px-2 pb-3">
        <If when={history().state === "loading"}><Skeleton /></If>
        <If when={history().state === "failed"}>
          <View class="items-start gap-2 px-3 py-2">
            <Muted text={t("list.failed")} />
            <Button size="xs" label={t("common.tryAgain")} icon={icons.rotateCw} onPress={() => void store.engine.load()} />
          </View>
        </If>
        <If when={history().state === "ready" && !groups().length}>
          <View class="px-3 py-2"><Muted text={t("list.empty")} /></View>
        </If>
        <View accessibilityLabel={t("list.chats")} class="gap-3">
          <Each of={groups()} key={({ id }) => id}>
            {(group) => (
              <View class="gap-0.5">
                <Text role="header" class="px-3 pb-1 pt-2 text-xs font-medium text-muted-foreground">{t(`list.${group().id}`)}</Text>
                <Each of={group().conversations} key={({ id }) => id}>
                  {(conversation) => (
                    <If when={!chosen()} else={<Choice title={conversation().title} chosen={Boolean(chosen()?.has(conversation().id))} onToggle={() => toggle(conversation().id)} />}>
                      <Row store={store} conversation={conversation()} wide={props.wide} onRename={props.onRename} onChosen={props.onChosen}
                        onSelect={() => { chosen.set(new Set([conversation().id])); announce(t("select.count", { count: 1 })); }} />
                    </If>
                  )}
                </Each>
              </View>
            )}
          </Each>
        </View>
        <If when={history().unreadable}>
          {(count) => <View class="px-3 pt-3"><Muted text={count() === 1 ? t("list.unreadableOne") : t("list.unreadable", { count: count() })} /></View>}
        </If>
      </Scroll>
      <If when={history().unsaved}>
        <View role="alert" class="px-5 py-2"><Text class="text-sm text-destructive">{t("list.unsaved")}</Text></View>
      </If>
    </View>
  );
}

function Entry(props: { label: string; icon: IconSource; hint?: string; onPress: () => void }) {
  return (
    <PressTarget accessibilityLabel={props.label} onPress={props.onPress}
      class="h-(--height-nav) pointer-coarse:h-(--touch) flex-row items-center gap-2.5 rounded-(--radius-nav) px-3 hover:bg-muted active:bg-muted">
      <Icon source={props.icon} />
      <Text class="min-w-0 flex-1 truncate text-sm text-foreground">{props.label}</Text>
      <If when={props.hint}><Text class="text-xs text-muted-foreground">{props.hint}</Text></If>
    </PressTarget>
  );
}

function Row(props: { store: ChatStore; conversation: Conversation; wide: boolean; onRename: (conversation: Conversation) => void; onChosen?: () => void; onSelect: () => void }) {
  // On a page of its own the list shows where to go, not where the user is.
  const selected = () => props.wide && props.store.selected().id === props.conversation.id;
  return (
    <ActionArea sections={conversationActions(props.store, props.conversation, props.onRename, props)}><View class="group h-(--height-nav) pointer-coarse:h-(--touch) flex-row items-center rounded-(--radius-nav) pr-0.5" classList={{ "bg-accent": selected(), "hover:bg-muted": !selected() }}>
      <PressTarget accessibilityLabel={props.conversation.unread ? t("list.unreadChat", { title: props.conversation.title }) : props.conversation.title} accessibilityState={{ current: selected() ? "page" : undefined }}
        onPress={() => { props.store.engine.select(props.conversation.id); props.onChosen?.(); }}
        class="h-full min-w-0 flex-1 flex-row items-center gap-2 rounded-(--radius-nav) pl-3">
        <Text class="min-w-0 flex-1 truncate text-sm text-foreground" classList={{ "font-medium": selected() || Boolean(props.conversation.unread) }}>{props.conversation.title}</Text>
        <If when={props.conversation.unread}><UnreadDot /></If>
      </PressTarget>
      <ConversationMenu store={props.store} conversation={props.conversation} onRename={props.onRename} onSelect={props.onSelect}
        class={props.wide && !selected() ? "opacity-0 focus:opacity-100 group-hover:opacity-100 aria-expanded:opacity-100" : ""} />
    </View></ActionArea>
  );
}

/** A row while several chats are chosen. */
function Choice(props: { title: string; chosen: boolean; onToggle: () => void }) {
  return (
    <Checkbox checked={props.chosen} onChange={props.onToggle} accessibilityLabel={props.title}
      class="h-(--height-nav) pointer-coarse:h-(--touch) flex-row items-center gap-2.5 rounded-(--radius-nav) px-3 hover:bg-muted checked:bg-accent focus-visible:ring-2 focus-visible:ring-ring"
      indicatorClass="size-4 shrink-0 items-center justify-center rounded border border-muted-foreground checked:border-primary checked:bg-primary"
      indicator={<If when={props.chosen}><Icon source={icons.check} size={12} color={token("primary-foreground")} /></If>}>
      <Text class="min-w-0 flex-1 truncate text-sm text-foreground">{props.title}</Text>
    </Checkbox>
  );
}

/** A reply ended while another chat was open. The label beside it says so in words. */
export function UnreadDot(props: { class?: string }) {
  return <View class={`size-2 shrink-0 rounded-full bg-primary ${props.class ?? ""}`} style={{ pointerEvents: "none" }} />;
}

function Skeleton() {
  return (
    <View role="status" accessibilityLabel={t("list.loading")} class="animate-pulse gap-4 px-3 py-3 motion-reduce:animate-none">
      <Each of={["w-24", "w-40", "w-32", "w-44", "w-28"]}>{(width) => <View class={`h-3.5 rounded-full bg-muted ${width()}`} />}</Each>
    </View>
  );
}
