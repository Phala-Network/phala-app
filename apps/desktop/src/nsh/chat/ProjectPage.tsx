// The page of a project: a chat of it before its first message, with what the project holds and the chats it has.
import { cleanup, fontScale, List, Scroll, signal, Text, View, type JSX } from "nsh";
import { formatDay } from "../../shared/lib/intl";
import { Button, Icon, icons, LIT, Muted, PressTarget, Section } from "../ui";
import { notify } from "../ui/Notifications";
import { AttachmentChip } from "./AttachmentChip";
import { UnreadDot } from "./ConversationList";
import type { Attachment, Conversation, Project, ProjectFile } from "./engine/types";
import { t } from "./i18n";
import { chatsOf, projectAbout } from "./Projects";
import type { ChatStore } from "./store";

export function ProjectPage(props: {
  store: ChatStore;
  project: Project;
  /** Unless it is at the foot of the page. */
  composer?: () => JSX.Element;
  onEdit: () => void;
  onOpenFile: (file: Attachment) => void;
  onChosen: (conversation: Conversation) => void;
}) {
  const allFiles = signal(false);
  const files = () => allFiles() ? props.project.files : props.project.files.slice(0, FILES);
  const chats = () => chatsOf(props.store, props.project);
  /** The file pressed last, as long as this page shows: one that comes later must not open over something else. */
  let wanted: string | undefined;
  cleanup(() => { wanted = undefined; });
  const open = async (file: ProjectFile) => {
    wanted = file.id;
    try {
      const text = await props.store.engine.projectFile(props.project.id, file.id);
      if (wanted === file.id) props.onOpenFile({ ...file, type: "file", text });
    } catch {
      if (wanted === file.id) notify(t("attach.unreadName", { name: file.name }), "danger");
    }
  };
  return (
    <Scroll class="min-h-0 flex-1" keyboardShouldPersistTaps="handled" contentClass="pb-8 pt-6 md:pt-12">
      <View class="w-full max-w-(--width-column) gap-2 self-center px-4 pb-5 sm:px-3">
        <View class="flex-row items-center gap-2.5">
          <Icon source={icons.folder} size={24} />
          <Text role="header" accessibilityLevel={2} class="min-w-0 flex-1 text-2xl font-medium tracking-[-0.018em] text-foreground">{props.project.name}</Text>
        </View>
        <Text class="text-pretty text-sm leading-5 text-muted-foreground">{projectAbout(props.project)}</Text>
        <View class="flex-row pt-1"><Button label={t("project.edit")} icon={icons.pencil} onPress={props.onEdit} /></View>
      </View>
      {props.composer?.()}
      <View class="w-full max-w-(--width-column) gap-6 self-center px-4 sm:px-3" classList={{ "pt-6": Boolean(props.composer), "pt-1": !props.composer }}>
        <If when={props.project.instructions}>
          <Section title={t("project.instructions")}>
            <Instructions text={props.project.instructions!} />
          </Section>
        </If>
        <If when={props.project.files.length}>
          <Section title={t("project.files")}>
            <View class="flex-row flex-wrap gap-2">
              <Each of={files()} key={({ id }) => id}>
                {(file) => <AttachmentChip attachment={{ ...file(), type: "file", text: "" }} onOpen={() => void open(file())} />}
              </Each>
            </View>
            <If when={props.project.files.length > FILES}><More all={allFiles()} label={t("common.showAllOf", { count: props.project.files.length })} onToggle={() => allFiles.set(!allFiles())} /></If>
          </Section>
        </If>
        <Section title={t("list.chats")}>
          <If when={chats().length} else={<Muted text={t("project.empty")} />}>
            <List viewport="parent" each={chats()} keyExtractor={({ id }) => id} estimatedItemSize={40} class="-mx-3">
              {(chat) => (
                <PressTarget accessibilityLabel={chat().unread ? t("list.unreadChat", { title: chat().title }) : chat().title} onPress={() => props.onChosen(chat())}
                  class={`min-h-10 pointer-coarse:min-h-(--touch) flex-row items-center gap-3 rounded-(--radius-item) px-3 ${LIT}`}>
                  <Text class="min-w-0 flex-1 truncate text-sm text-foreground" classList={{ "font-medium": Boolean(chat().unread) }}>{chat().title}</Text>
                  <If when={chat().unread}><UnreadDot /></If>
                  <Text class="shrink-0 text-sm text-muted-foreground">{formatDay(chat().updatedAt)}</Text>
                </PressTarget>
              )}
            </List>
          </If>
        </Section>
      </View>
    </Scroll>
  );
}

/** How many files show at first. */
const FILES = 6;
/** How much of the instructions shows at first: six lines. */
const folded = () => 120 * fontScale();

/** Shows the rest, or less again. Its words begin where the text above them does. */
function More(props: { all: boolean; label: string; onToggle: () => void }) {
  return <View class="-ml-[13px] flex-row"><Button size="sm" variant="ghost" label={props.all ? t("common.showLess") : props.label} onPress={props.onToggle} /></View>;
}

/** Long ones leave the chats below in reach. */
function Instructions(props: { text: string }) {
  const height = signal(0);
  const all = signal(false);
  return <>
    <View class="overflow-hidden" style={{ maxHeight: all() ? undefined : folded() }}>
      <View class="shrink-0" onLayout={({ bounds }) => height.set(bounds.size.height)}>
        <Text class="select-text text-sm leading-5 text-foreground">{props.text}</Text>
      </View>
    </View>
    <If when={height() > folded()}>
      <More all={all()} label={t("common.showAll")} onToggle={() => all.set(!all())} />
    </If>
  </>;
}
