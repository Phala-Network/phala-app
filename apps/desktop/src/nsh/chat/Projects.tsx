// Projects: chats with a purpose in common, whose replies all follow the same instructions and read the same files.
import { announce, signal, Text, View } from "nsh";
import { Button, Field, Icon, icons, Label, LIT, PressTarget, Sheet, TextArea, type ActionSection } from "../ui";
import { confirmed } from "../ui/alert";
import { AttachmentChip, ReadingChip } from "./AttachmentChip";
import { pickFiles, readSource, roomFor } from "./attachments";
import { sizeOf } from "./documents/document";
import type { ProjectDraft } from "./engine/engine";
import { type Conversation, MAX_INSTRUCTIONS, type Project } from "./engine/types";
import { t } from "./i18n";
import type { ChatStore } from "./store";
import type { Reading } from "./unsent";
import { wayBack } from "./way-back";

const MAX_NAME = 80;
const MAX_FILES = 20;

/** The chats of a project that are in the list, the newest first. */
export const chatsOf = (store: ChatStore, { id }: Project) => store.conversations().filter(({ archived, project }) => !archived && project === id).sort((a, b) => b.updatedAt - a.updatedAt);

export const textSizeOf = ({ files }: Pick<Project, "files">) => files.reduce((size, { textSize }) => size + textSize, 0);

/** What can be done with a project. */
export const projectActions = (store: ChatStore, project: Project, { onCreate, onEdit }: { onCreate: () => void; onEdit: () => void }): readonly ActionSection[] => [
  { actions: [
    { label: t("page.newChat"), icon: icons.squarePen, symbol: "square.and.pencil", onSelect: onCreate },
    { label: t("project.edit"), icon: icons.pencil, symbol: "pencil", onSelect: onEdit },
  ] },
  { actions: [{ label: t("project.delete"), icon: icons.trash, symbol: "trash", destructive: true, onSelect: () => void removeProject(store, project) }] },
];

async function removeProject(store: ChatStore, { id, name }: Project) {
  const asked = await store.engine.asked([id]);
  if (await confirmed({ title: t("project.deleteTitle", { name }), description: t("project.deleteAbout"), note: wayBack("project"), confirm: t("project.delete"), cancel: t("common.cancel") })) store.engine.removeProject(id, asked);
}

/** Makes a project, or changes one. Nothing is stored before the user saves. */
export function ProjectSheet(props: { store: ChatStore; project?: Project; onSaved: (project: Project) => void; onClose: () => void }) {
  const { store, project } = props;
  const name = signal(project?.name ?? "");
  const instructions = signal(project?.instructions ?? "");
  const files = signal<ProjectDraft["files"]>(project?.files ?? []);
  const reading = signal<Reading | undefined>(undefined);
  const problems = signal<readonly string[]>([]);
  const saving = signal(false);
  const failed = signal(false);

  const add = async () => {
    problems.set([]);
    const problem = (text: string) => problems.update((all) => [...all, text]);
    const room = MAX_FILES - files().length;
    const sources = await pickFiles(room).catch(() => { problem(t("attach.unread")); return []; });
    if (sources.length > room) problem(t("project.tooMany", { count: MAX_FILES }));
    for (const source of sources.slice(0, room)) {
      const abort = new AbortController();
      const mark = { id: crypto.randomUUID(), name: source.name, cancel: () => abort.abort() };
      reading.set(mark);
      try {
        const file = await readSource(source, {
          signal: abort.signal, room: roomFor([], store.selectedModel(), textSizeOf({ files: files() })), readPdf: store.readPdf,
          onPage: (read, of) => reading.set({ ...mark, pages: { read, of } }),
        });
        if (typeof file === "string") problem(file);
        else if (file.type === "image") problem(t("project.noImages", { name: file.name }));
        else {
          const { type: _, ...document } = file;
          files.update((all) => [...all, { ...document, textSize: sizeOf(file.text) }]);
        }
      } catch {
        // The user took it off again.
      }
    }
    reading.set(undefined);
  };
  const save = async () => {
    if (!name().trim() || saving() || reading()) return;
    const out = project?.files.filter((file) => !files().some(({ id }) => id === file.id)) ?? [];
    if (out.length && !await confirmed({ title: t("project.fileTitle"), description: out.map((file) => file.name).join(", "), note: wayBack("projectFile"), confirm: t("project.fileConfirm"), cancel: t("common.cancel") })) return;
    saving.set(true);
    failed.set(false);
    try {
      props.onSaved(await store.engine.saveProject({ name: name(), instructions: instructions(), files: files() }, project));
      props.onClose();
    } catch {
      failed.set(true);
      saving.set(false);
    }
  };
  return (
    <Sheet open title={t(project ? "project.edit" : "project.new")} onClose={props.onClose} problem={failed() ? t("project.failed") : undefined} footer={<>
      <Button label={t("common.cancel")} onPress={props.onClose} />
      <Button variant="primary" label={t(project ? "common.save" : "project.create")} loading={saving()} disabled={!name().trim() || Boolean(reading())} onPress={() => void save()} />
    </>}>
      <View class="gap-5">
        <Field autoFocus={!project} label={t("project.name")} placeholder={t("project.nameExample")} maxLength={MAX_NAME} value={name()} onChange={name.set} onSubmit={() => void save()} />
        <View class="gap-2">
          <Label text={t("project.instructions")} />
          <TextArea label={t("project.instructions")} placeholder={t("project.instructionsExample")} value={instructions()} maxLength={MAX_INSTRUCTIONS} onChange={instructions.set} />
        </View>
        <View class="items-start gap-2">
          <Label text={t("project.files")} />
          <Text class="text-sm text-muted-foreground">{t("project.filesAbout")}</Text>
          <If when={files().length || reading()}>
            <View class="flex-row flex-wrap gap-2">
              <Each of={files()} key={({ id }) => id}>
                {(file) => <AttachmentChip attachment={{ text: "", ...file(), type: "file" }} onRemove={() => files.update((all) => all.filter(({ id }) => id !== file().id))} />}
              </Each>
              <If when={reading()}>{(item) => <ReadingChip reading={item()} />}</If>
            </View>
          </If>
          <Button label={t("project.addFiles")} icon={icons.paperclip} disabled={Boolean(reading()) || files().length >= MAX_FILES} onPress={() => void add()} />
          <Each of={problems()}>{(problem) => <Text role="alert" class="text-sm text-destructive">{problem()}</Text>}</Each>
        </View>
      </View>
    </Sheet>
  );
}

/** Puts a chat into one of the projects, or out of them. */
export function MoveSheet(props: { store: ChatStore; conversation: Conversation; onClose: () => void }) {
  const { store, conversation } = props;
  const places = () => [{ id: undefined, name: t("project.none") }, ...store.projects()];
  const current = () => store.projects().find(({ id }) => id === conversation.project)?.id;
  const move = (id: string | undefined, name: string) => {
    store.engine.setProject(conversation.id, id);
    announce(t("project.moved", { name }));
    props.onClose();
  };
  return (
    <Sheet open title={t("project.move")} onClose={props.onClose} footer={<Button label={t("common.cancel")} onPress={props.onClose} />}>
      <View role="radiogroup" accessibilityLabel={t("project.move")}>
        <Each of={places()} key={({ id }) => id ?? ""}>
          {(place) => (
            <PressTarget role="radio" accessibilityLabel={place().name} accessibilityState={{ checked: place().id === current() }} onPress={() => move(place().id, place().name)}
              class={`min-h-(--height-row) flex-row items-center gap-2.5 -mx-3 rounded-(--radius-item) px-3 ${LIT}`}>
              <Text class="min-w-0 flex-1 truncate text-sm text-foreground">{place().name}</Text>
              <If when={place().id === current()}><Icon source={icons.check} /></If>
            </PressTarget>
          )}
        </Each>
      </View>
    </Sheet>
  );
}

/** What a project does for its chats. */
export function projectAbout({ instructions, files }: Project): string {
  if (files.length) return t(instructions ? "project.aboutBoth" : "project.aboutFiles");
  return t(instructions ? "project.aboutInstructions" : "project.aboutEmpty");
}
