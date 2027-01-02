import { announce, computed, effect, keymap, List, Scroll, signal, Text, token, untracked, View, type JSX, type ViewRef } from "nsh";
import { Checkbox, Toolbar } from "nsh/base";
import { inLanguage } from "../../shared/lib/intl";
import { ActionArea, ActionMenu, createRows, FoldButton, Hint, Icon, IconButton, icons, isLow, LIT_PLACE, Muted, OPEN_PLACE, pressRow, PressTarget, type IconSource } from "../ui";
import { noticeOver } from "../ui/Notifications";
import { conversationActions, ConversationMenu, MORE } from "./ConversationMenu";
import { archiveConversations, binConversations, binning } from "./dialogs";
import { groupConversations } from "./engine/history";
import type { Conversation, Project } from "./engine/types";
import { countText, t } from "./i18n";
import { projectActions } from "./Projects";
import type { ChatStore } from "./store";
import { Trouble } from "./Trouble";

/** A row's menu, where the pointer shows it. */
const REVEALED = "opacity-0 focus:opacity-100 group-hover:opacity-100 aria-expanded:opacity-100";

/** The list says only what is newer, so the time itself shows under the pointer, and where the keyboard is. */
const exactly = inLanguage((language) => new Intl.DateTimeFormat(language, { dateStyle: "long", timeStyle: "short" }));
/** From the end of a chat's name to beside the list: the row's menu, 28 and 2, the room at the list's edge, 8, and a gap of 6. */
const BESIDE_LIST = 44;

function toggled(ids: ReadonlySet<string>, id: string): ReadonlySet<string> {
  const next = new Set(ids);
  if (!next.delete(id)) next.add(id);
  return next;
}

export function ConversationList(props: {
  store: ChatStore;
  /** Beside the chat, where the pointer reveals each row's menu. */
  wide: boolean;
  /** Another page shows in place of the chat, so none of these is where the user is. */
  elsewhere?: boolean;
  /** Whose app this is, above all. */
  top?: () => JSX.Element;
  /** The page beside it says that the chats could not be read. */
  toldFailed?: boolean;
  /** Other places of the app, under New chat and Search. */
  places?: () => JSX.Element;
  onSearch: () => void;
  onRename: (conversation: Conversation) => void;
  onMove: (conversation: Conversation) => void;
  onShare: (conversation: Conversation) => void;
  /** Opens a project to change it, or a new one. */
  onProject: (project?: Project) => void;
  onChosen?: () => void;
}) {
  const { store } = props;
  /** While a finger or the pointer is down no row moves from under it: what comes meanwhile shows afterwards. */
  const held = signal(false);
  // A frame later the press itself has counted.
  const letGo = () => void requestAnimationFrame(() => held.set(false));
  const still = <T,>(now: () => T) => {
    let last: { value: T } | undefined;
    return computed(() => (held() && last ? last : last = { value: now() }).value);
  };
  const listed = still(() => store.conversations().filter(({ archived }) => !archived));
  const projects = still(() => store.projects());
  const inProject = ({ id }: Project) => listed().filter(({ project }) => project === id).sort((a, b) => b.updatedAt - a.updatedAt);
  const groups = computed(() => {
    const known = new Set(projects().map(({ id }) => id));
    return groupConversations(listed().filter(({ project }) => !project || !known.has(project)));
  });
  /** The projects whose chats show, the one of the open chat at first. */
  const opened = signal<ReadonlySet<string>>(new Set());
  effect(() => {
    const project = store.project()?.id;
    if (project) untracked(() => opened.set(new Set([...opened(), project])));
  });
  const fold = (id: string) => opened.update((ids) => toggled(ids, id));
  /** The chats chosen to do something with together. */
  const chosen = signal<ReadonlySet<string> | undefined>(undefined);
  const chosenChats = () => listed().filter(({ id }) => chosen()?.has(id));
  const toggle = (id: string) => chosen.update((ids) => toggled(ids ?? new Set(), id));
  const rows = createRows(() => [...projects().flatMap((project) => chosen() || opened().has(project.id) ? inProject(project) : []), ...groups().pinned, ...groups().recent].map(({ id }) => id));
  const endChoice = () => {
    const [first] = chosenChats();
    if (first) rows.hold(first.id);
    chosen.set(undefined);
  };
  const archive = () => {
    const chats = chosenChats();
    endChoice();
    archiveConversations(store, chats);
  };
  effect(() => { if (chosen()) keymap.bind("escape", endChoice, { when: "always" }); });
  const history = () => store.history();
  /** The chat that is open has no message yet, which is what New chat opens. */
  const starting = () => props.wide && !props.elsewhere && !store.opening() && !store.project() && !store.selected().temporary && !store.selected().title && !store.messages().length;
  const create = (project?: string) => { store.engine.create({ project }); props.onChosen?.(); };
  /** Its page is that of a new chat in it. */
  const openProject = (id: string) => { opened.update((ids) => new Set([...ids, id])); create(id); };
  const entry = (conversation: () => Conversation) => (
    <If when={!chosen()} else={<Choice ref={rows.ref(() => conversation().id)} title={conversation().title} chosen={Boolean(chosen()?.has(conversation().id))} onToggle={() => toggle(conversation().id)} />}>
      <Row ref={rows.ref(() => conversation().id)} store={store} conversation={conversation()} wide={props.wide} elsewhere={props.elsewhere} onRename={props.onRename} onMove={props.onMove} onShare={props.onShare} onChosen={props.onChosen}
        onLeave={() => rows.hold(conversation().id)}
        onSelect={() => { rows.hold(conversation().id); chosen.set(new Set([conversation().id])); announce(t("select.count", { count: 1 })); }} />
    </If>
  );
  /** Only those near the screen are drawn: there can be thousands. */
  const chats = (of: () => readonly Conversation[]) => (
    <List viewport="parent" each={of()} keyExtractor={({ id }) => id} estimatedItemSize={token("height-nav")} contentClass="gap-0.5">{entry}</List>
  );
  const Group = (group: { title: string; chats: readonly Conversation[] }) => (
    <If when={group.chats.length}>
      <View class="gap-0.5"><Heading text={group.title} />{chats(() => group.chats)}</View>
    </If>
  );
  const starts = () => (
    <View class="gap-0.5 pb-4 pt-1">
      <Entry label={t("page.newChat")} icon={icons.squarePen} selected={starting()} onPress={() => create()} />
      {/* It is in no list, so the way back to it is here. */}
      <If when={!props.wide && store.selected().temporary}><Entry label={t("page.temporary")} icon={icons.messageCircleDashed} onPress={() => props.onChosen?.()} /></If>
      <Entry label={t("list.search")} icon={icons.search} hint={props.wide ? keymap.label("mod+k") : undefined} onPress={props.onSearch} />
      {props.places?.()}
    </View>
  );
  return (
    <View class="min-h-0 flex-1">
      <If when={!isLow()}>{props.top?.()}</If>
      <If when={!chosen()} else={
        <View role="toolbar" accessibilityLabel={t("select.start")} class="px-2 pb-2 pt-3">
          {/* One row, as over the messages chosen in Gmail: the names are in the tips. */}
          <View class="flex-row items-center gap-1 pointer-coarse:gap-0 pl-3">
            <Text accessibilityLiveRegion="polite" class="min-w-0 flex-1 text-sm font-medium text-foreground">{t("select.count", { count: chosenChats().length })}</Text>
            <IconButton ghost size="sm" label={t("select.all")} icon={icons.listChecks} disabled={chosenChats().length === listed().length} onPress={() => chosen.set(new Set(listed().map(({ id }) => id)))} />
            <IconButton ghost size="sm" label={t("archive.move")} icon={icons.archive} disabled={!chosenChats().length} onPress={() => archive()} />
            <IconButton ghost size="sm" label={t("bin.move")} icon={icons.trash} disabled={binning() || !chosenChats().length} onPress={() => void binConversations(store, chosenChats(), endChoice)} />
            <IconButton ghost size="sm" label={t("common.cancel")} icon={icons.x} onPress={endChoice} />
          </View>
        </View>
      }>
        <If when={!isLow()}><View class="px-2.5">{starts()}</View></If>
      </If>
      <Scroll class="min-h-0 flex-1" contentClass="px-2.5 pb-3" onTouchStartCapture={() => held.set(true)} onTouchEnd={letGo} onTouchCancel={letGo}>
        {/* Else they would leave room for a chat or two. */}
        <If when={isLow()}>
          <View class="-mx-2">{props.top?.()}</View>
          <If when={!chosen()}>{starts()}</If>
        </If>
        <If when={history().state === "loading"}><Skeleton /></If>
        <If when={history().state === "failed" && !props.toldFailed}>
          <View class="px-3 py-2"><Trouble text={t("list.failed")} onAgain={() => void store.engine.load()} /></View>
        </If>
        <View class="gap-5">
          <Group title={t("list.pinned")} chats={groups().pinned} />
          <If when={history().state === "ready"}>
            <View class="gap-0.5">
              <View class="flex-row items-center justify-between pr-0.5">
                <Heading text={t("project.title")} />
                <View class="-my-1 pointer-coarse:my-0"><IconButton ghost size="xs" label={t("project.new")} icon={icons.plus} onPress={() => props.onProject()} /></View>
              </View>
              <Each of={projects()} key={({ id }) => id}>
                {(project) => {
                  const open = () => Boolean(chosen()) || opened().has(project().id);
                  return <>
                    <ProjectRow store={store} project={project()} open={open()} unread={inProject(project()).some(({ unread }) => unread)} wide={props.wide}
                      current={props.wide && !props.elsewhere && !store.messages().length && !store.selected().body && store.selected().project === project().id}
                      onToggle={chosen() ? undefined : () => fold(project().id)} onOpen={() => openProject(project().id)} onCreate={() => openProject(project().id)} onEdit={() => props.onProject(project())} />
                    <If when={open()}>
                      <View class="gap-0.5 pl-6.5">
                        {chats(() => inProject(project()))}
                        <If when={!inProject(project()).length}><View class="px-3 py-1.5"><Muted text={t("project.empty")} /></View></If>
                      </View>
                    </If>
                  </>;
                }}
              </Each>
            </View>
          </If>
          <Group title={t("list.recent")} chats={groups().recent} />
          <If when={history().state === "ready" && !listed().length}>
            <View class="gap-0.5"><Heading text={t("list.recent")} /><View class="px-3 py-1.5"><Muted text={t("list.empty")} /></View></View>
          </If>
        </View>
        <If when={history().unreadable}>
          {(count) => <View class="px-3 pt-3"><Muted text={countText("list.unreadable", count())} /></View>}
        </If>
        {/* So that the last chat can be scrolled out from under a notice. `top` is there in the sheet of a small screen alone. */}
        <If when={props.top}><View style={{ height: noticeOver() }} /></If>
      </Scroll>
      <If when={history().unsaved}>
        <View class="px-5 py-2"><Trouble text={t("list.unsaved")} /></View>
      </If>
    </View>
  );
}

function Heading(props: { text: string }) {
  return <Text role="header" class="px-2.5 py-1 text-xs font-medium text-muted-foreground">{props.text}</Text>;
}

/** One of the places at the top of the sidebar, or without an icon a page of the one above. `accessibilityLabel` may say more than the text. */
export function Entry(props: { label: string; accessibilityLabel?: string; icon?: IconSource; selected?: boolean; hint?: string; onPress: () => void; children?: JSX.Element }) {
  return (
    <PressTarget accessibilityLabel={props.accessibilityLabel} accessibilityState={{ current: props.selected ? "page" : undefined }} onPress={props.onPress}
      class={`h-(--height-nav) pointer-coarse:h-(--touch) flex-row items-center gap-3 rounded-(--radius-nav) px-2.5 ${props.selected ? OPEN_PLACE : LIT_PLACE}`}>
      <If when={props.icon}>{(icon) => <Icon source={icon()} />}</If>
      <Text class="min-w-0 flex-1 truncate text-sm text-foreground">{props.label}</Text>
      {props.children}
      <If when={props.hint}><Text class="text-xs text-muted-foreground">{props.hint}</Text></If>
    </PressTarget>
  );
}

// A row is one stop of the keyboard: its `Toolbar` has the arrows go between the row and its menu.

/** Opens the project's page. Its arrow shows or hides the chats below it. */
function ProjectRow(props: { store: ChatStore; project: Project; open: boolean; /** Its page shows. */ current: boolean; unread: boolean; wide: boolean; /** Absent while chats are chosen, as then all are shown. */ onToggle?: () => void; onOpen: () => void; onCreate: () => void; onEdit: () => void }) {
  const actions = () => projectActions(props.store, props.project, props);
  const row = pressRow({
    label: () => props.unread && !props.open ? t("list.unreadChat", { title: props.project.name }) : props.project.name,
    state: () => ({ current: props.current ? "page" : undefined }), current: () => props.current, disabled: () => !props.onToggle, onPress: () => props.onOpen(),
  });
  return (
    <ActionArea sections={actions()}><View {...row.area} class="group h-(--height-nav) pointer-coarse:h-(--touch) rounded-(--radius-nav)" classList={row.look()}><Toolbar class="h-full flex-row items-center pr-0.5">
      <row.Target />
      <View class="min-w-0 flex-1 flex-row items-center gap-3 pl-2.5">
        <Icon source={icons.folder} />
        <Text class="min-w-0 shrink truncate text-sm text-foreground" classList={{ "font-medium": props.current }}>{props.project.name}</Text>
        <If when={props.onToggle}>{(toggle) => <FoldButton label={t("project.chats", { name: props.project.name })} open={props.open} onToggle={toggle()} />}</If>
        <If when={props.unread && !props.open}><UnreadDot /></If>
      </View>
      <ActionMenu align="end" label={t("list.options", { title: props.project.name })} sections={actions()} class={`${MORE} ${props.wide ? REVEALED : ""}`}>
        <Icon source={icons.ellipsis} />
      </ActionMenu>
    </Toolbar></View></ActionArea>
  );
}

function Row(props: { ref: (row: ViewRef) => void; store: ChatStore; conversation: Conversation; wide: boolean; elsewhere?: boolean; onRename: (conversation: Conversation) => void; onMove: (conversation: Conversation) => void; onShare: (conversation: Conversation) => void; onChosen?: () => void; onLeave: () => void; onSelect: () => void }) {
  // On a page of its own the list shows where to go, not where the user is.
  const selected = () => props.wide && !props.elsewhere && props.store.selected().id === props.conversation.id;
  /** A step there waits for the user's word. */
  const asks = () => !selected() && Boolean(props.store.folderWriter()?.questions().some(({ chat }) => chat === props.conversation.id));
  const row = pressRow({
    label: () => asks() ? t("list.askingChat", { title: props.conversation.title }) : props.conversation.unread ? t("list.unreadChat", { title: props.conversation.title }) : props.conversation.title,
    state: () => ({ current: selected() ? "page" : undefined }), current: selected,
    onPress: () => { props.store.engine.select(props.conversation.id); props.onChosen?.(); },
  });
  return (
    <ActionArea sections={conversationActions(props.store, props.conversation, props.onRename, props)}><View {...row.area} class="group h-(--height-nav) pointer-coarse:h-(--touch) rounded-(--radius-nav)" classList={row.look()}><Toolbar class="h-full flex-row items-center pr-0.5">
      {/* Around the button, so that the keyboard shows the hint too, but not the menu, whose arrow key would put it away. It stands outside the list. */}
      <View tooltip={<Hint beside={BESIDE_LIST} label={exactly().format(props.conversation.updatedAt)} />} class="h-full min-w-0 flex-1 flex-row items-center gap-2 pl-2.5">
        <row.Target ref={props.ref} />
        <Text class="min-w-0 flex-1 truncate text-sm text-foreground" classList={{ "font-medium": Boolean(props.conversation.unread) }}>{props.conversation.title}</Text>
        <If when={props.conversation.unread || asks()}><UnreadDot /></If>
      </View>
      <ConversationMenu store={props.store} conversation={props.conversation} onRename={props.onRename} onMove={props.onMove} onShare={props.onShare} onLeave={props.onLeave} onSelect={props.onSelect}
        class={props.wide && !selected() ? REVEALED : ""} />
    </Toolbar></View></ActionArea>
  );
}

/** A row while several chats are chosen. */
function Choice(props: { ref: (row: ViewRef) => void; title: string; chosen: boolean; onToggle: () => void }) {
  return (
    <Checkbox ref={props.ref} checked={props.chosen} onChange={props.onToggle} accessibilityLabel={props.title}
      class={`h-(--height-nav) pointer-coarse:h-(--touch) flex-row items-center gap-2.5 rounded-(--radius-nav) px-3 ${props.chosen ? "bg-accent active:bg-accent-active" : LIT_PLACE} focus-visible:ring-2 focus-visible:ring-ring`}
      indicatorClass="size-4 shrink-0 items-center justify-center rounded border border-muted-foreground checked:border-signal checked:bg-signal"
      indicator={<If when={props.chosen}><Icon source={icons.check} size={12} color={token("brand-foreground")} /></If>}>
      <Text class="min-w-0 flex-1 truncate text-sm text-foreground">{props.title}</Text>
    </Checkbox>
  );
}

/** A reply ended while another chat was open. The label beside it says so in words. */
export function UnreadDot(props: { class?: string }) {
  return <View class={`size-2 shrink-0 rounded-full bg-signal ${props.class ?? ""}`} style={{ pointerEvents: "none" }} />;
}

function Skeleton() {
  return (
    <View role="status" accessibilityLabel={t("list.loading")} class="animate-pulse gap-4 px-3 py-3 motion-reduce:animate-none">
      <Each of={["w-24", "w-40", "w-32", "w-44", "w-28"]}>{(width) => <View class={`h-3.5 rounded-(--radius-tag) bg-foreground/8 ${width()}`} />}</Each>
    </View>
  );
}
