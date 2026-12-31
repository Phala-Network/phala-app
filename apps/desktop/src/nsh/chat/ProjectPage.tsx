// The page of a project: a chat of it before its first message, with what the project holds and the chats it has.
import { List, Scroll, Text, View, type JSX } from "nsh";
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
  const chats = () => chatsOf(props.store, props.project);
  const open = async (file: ProjectFile) => {
    const { id } = props.project;
    try {
      const text = await props.store.engine.projectFile(id, file.id);
      if (props.store.project()?.id === id) props.onOpenFile({ ...file, type: "file", text });
    } catch {
      notify(t("attach.unreadName", { name: file.name }), "danger");
    }
  };
  return (
    <Scroll class="min-h-0 flex-1" keyboardShouldPersistTaps="handled" contentClass="pb-8 pt-6 md:pt-12">
      <View class="w-full max-w-3xl gap-2 self-center px-4 pb-5">
        <View class="flex-row items-center gap-2.5">
          <Icon source={icons.folder} size={24} />
          <Text role="header" accessibilityLevel={2} class="min-w-0 flex-1 text-2xl font-semibold text-foreground">{props.project.name}</Text>
        </View>
        <Text class="text-pretty text-sm leading-5 text-muted-foreground">{projectAbout(props.project)}</Text>
        <View class="flex-row pt-1"><Button label={t("project.edit")} icon={icons.pencil} onPress={props.onEdit} /></View>
      </View>
      {props.composer?.()}
      <View class="w-full max-w-3xl gap-6 self-center px-4" classList={{ "pt-6": Boolean(props.composer), "pt-1": !props.composer }}>
        <If when={props.project.instructions}>
          <Section plain title={t("project.instructions")}>
            <Text class="select-text text-sm leading-5 text-foreground" style={{ numberOfLines: 6 }}>{props.project.instructions}</Text>
          </Section>
        </If>
        <If when={props.project.files.length}>
          <Section plain title={t("project.files")}>
            <View class="flex-row flex-wrap gap-2">
              <Each of={props.project.files} key={({ id }) => id}>
                {(file) => <AttachmentChip attachment={{ ...file(), type: "file", text: "" }} onOpen={() => void open(file())} />}
              </Each>
            </View>
          </Section>
        </If>
        <Section plain title={t("list.chats")}>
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
