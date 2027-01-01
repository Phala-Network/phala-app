// The user's computer: what a reply shows of each step there, whether models may use it, and its files.
import { effect, signal, Storage, Text, untracked, View } from "nsh";
import { inLanguage } from "../../shared/lib/intl";
import { Button, Icon, icons, LIT, PressTarget, Switch } from "../ui";
import { confirmed } from "../ui/alert";
import { notify } from "../ui/Notifications";
import { formatBytes } from "./attachments";
import { uploadNames } from "./engine/asking";
import type { AssistantMessage, GivenFile, ToolPart } from "./engine/types";
import { countText, sentences, t, type TextKey } from "./i18n";
import { savedName } from "./save-file";
import { SettingRow } from "./SettingRow";
import type { ChatStore } from "./store";

const TOLD = "chat.computerStep";
const timeFormat = inLanguage((language) => new Intl.DateTimeFormat(language, { dateStyle: "long", timeStyle: "short" }));

/** The reply under which this device says what the computer is: the first one with a step that is seen here. `null`: none yet. */
const told = signal<string | null | undefined>(undefined);
void Storage.getItem(TOLD).then(told.set, () => told.set(null));

/** After these the model could not go on with the computer. */
const ENDS = ["busy", "noneFree", "files", "deleted", "lost", "unavailable"] as const;
const LIMITS = ["time", "memory", "processes", "output"] as const;
const known = <T extends string>(all: readonly T[], one: string | undefined) => all.find((each) => each === one);
const words = (value: unknown) => typeof value === "string" ? value : "";
const nameOf = (part: ToolPart) => words(part.input.path).split("/").filter(Boolean).at(-1) ?? "";

/** One line that says what was done, or why not. */
function labelOf(part: ToolPart, active: boolean): string {
  const { name, state, error, output } = part;
  if (error && !["invalid", "refused", "tooLarge", "storageFull", "limit"].includes(error)) return t(`computer.${known(ENDS, error) ?? "unavailable"}`);
  const stage = state !== "input-available" ? error ? "failed" : "done" : active ? "running" : "unfinished";
  const [command] = words(part.input.command).trim().split("\n");
  if (name === "run_command" && command) return t(stage === "done" && (output?.killed || output?.exit) ? "computer.run.failed" : `computer.run.${stage}`, { command });
  const file = nameOf(part);
  if (name === "write_file" && file) return t(`computer.write.${stage}`, { name: file });
  if (name === "edit_file" && file) return t(`computer.edit.${stage}`, { name: file });
  if (name === "give_file" && file) return t(`computer.give.${stage}`, { name: file });
  return t("computer.invalid");
}

/** Why a step failed, or what else to know of how it ended. */
function noteOf({ error, output, shortened }: ToolPart): string {
  const limit = known(LIMITS, output?.killed);
  return sentences(
    error === "tooLarge" ? t("computer.tooLarge") : error === "storageFull" ? t("computer.storageFull") : error === "limit" ? t("computer.limit") : undefined,
    limit && t(`computer.killed.${limit}`),
    Boolean(output?.exit) && t("computer.exit", { code: String(output!.exit) }),
    output?.places !== undefined && countText("computer.places", output.places),
    (shortened || output?.length !== undefined) && t("computer.beginning"),
  );
}

/** One step of a reply. Models and programs wrote what is in it, so it is shown as text and nothing else. */
export function ComputerStep(props: { part: ToolPart; active: boolean; open: boolean; onToggle: () => void; onSave?: (file: GivenFile) => Promise<void> }) {
  const label = () => labelOf(props.part, props.active);
  const input = () => (words(props.part.input.command) || words(props.part.input.content)).trimEnd();
  const written = () => props.part.output?.text?.replace(/\n$/, "") ?? "";
  const note = () => noteOf(props.part);
  const edit = () => props.part.name === "edit_file" && words(props.part.input.old_string) ? { before: words(props.part.input.old_string), after: words(props.part.input.new_string) } : undefined;
  const opens = () => Boolean(input() || edit() || written() || note());
  const file = () => props.part.output?.file;
  return (
    <If when={!file()} else={<FileCard file={file()!} onSave={props.onSave} />}>
      <View class="gap-2">
        <PressTarget disabled={!opens()} accessibilityLabel={label()} accessibilityState={{ expanded: props.open }} onPress={props.onToggle}
          class="min-h-8 pointer-coarse:min-h-(--touch) max-w-full flex-row items-center gap-1.5 self-start rounded-(--radius-control)">
          <Icon source={icons.monitor} size={14} muted />
          <Text class="line-clamp-2 min-w-0 shrink text-sm leading-5 text-muted-foreground">{label()}</Text>
          <If when={opens()}><Icon source={props.open ? icons.chevronDown : icons.chevronRight} size={14} muted /></If>
        </PressTarget>
        <If when={props.open && opens()}>
          <View class="gap-3 border-l-2 border-border pl-3">
            <If when={input()}><Passage title={t(props.part.name === "run_command" ? "computer.command" : "computer.content")} text={input()} /></If>
            <If when={edit()}>{(edit) => <><Passage title={t("computer.before")} text={edit().before} /><Passage title={t("computer.after")} text={edit().after} /></>}</If>
            <If when={written()}><Passage title={t("computer.output")} text={written()} /></If>
            <If when={note()}><Text class="text-xs leading-4 text-muted-foreground">{note()}</Text></If>
          </View>
        </If>
      </View>
    </If>
  );
}

function Passage(props: { title: string; text: string }) {
  return (
    <View class="gap-1">
      <Text class="text-xs font-medium text-muted-foreground">{props.title}</Text>
      <Text class="select-text font-mono text-xs leading-5 text-foreground">{props.text}</Text>
    </View>
  );
}

/** A file that the model gave, to be saved. */
function FileCard(props: { file: GivenFile; onSave?: (file: GivenFile) => Promise<void> }) {
  const saving = signal(false);
  const can = () => Boolean(props.file.blob && props.onSave);
  const size = () => formatBytes(props.file.size);
  // As it is saved: a name can hold characters that make it read as another type of file.
  const name = () => uploadNames([props.file.name])[0]!;
  const save = async () => {
    saving.set(true);
    await props.onSave!(props.file);
    saving.set(false);
  };
  return (
    <PressTarget disabled={!can() || saving()} accessibilityLabel={can() ? t("computer.save", { name: `${name()} ${size()}` }) : `${name()} ${t("computer.elsewhere")}`} onPress={() => void save()}
      class={`min-h-16 max-w-60 flex-row items-center gap-2.5 self-start rounded-(--radius-chip) border border-border bg-card pl-3 pr-4 ${LIT}`}>
      <Icon source={icons.fileText} size={20} muted />
      <View class="min-w-0 shrink gap-0.5 py-1.5">
        <Text class="truncate text-sm font-medium text-foreground">{name()}</Text>
        <Text class="text-xs text-muted-foreground">{can() ? size() : t("computer.elsewhere")}</Text>
      </View>
      <If when={can()}><Icon source={icons.download} size={14} muted /></If>
    </PressTarget>
  );
}

/** Saves a file that a model gave in the open chat where the user chooses. */
export async function saveGiven(store: ChatStore, { blob, name }: GivenFile) {
  try {
    const content = await store.engine.givenFile(blob!);
    await store.saveFile?.(savedName(uploadNames([name])[0]!), content);
  } catch {
    notify(t("computer.saveFailed"), "danger");
  }
}

/** Whether the service saves the files after this reply: it had the computer to the end. */
const saves = ({ parts }: AssistantMessage) => {
  const steps = parts.filter((part) => part.type === "tool");
  return steps.length > 0 && !steps.some(({ error }) => known(ENDS, error));
};

/** What happens to the files of the computer once the reply is written. */
export function filesNote(message: AssistantMessage): string | undefined {
  if (message.unsavedFiles) return t(({ tooLarge: "computer.unsaved.tooLarge", storageFull: "computer.unsaved.storageFull" } satisfies Record<string, TextKey> as Record<string, TextKey>)[message.unsavedFiles] ?? "computer.unsaved");
  return message.status === "done" && message.run.state === "open" && saves(message) ? t("computer.saving") : undefined;
}

const hasStep = ({ parts }: AssistantMessage) => parts.some(({ type }) => type === "tool");

/** Under a reply: while a step is under way, that it is, with a way to stop it, and under the first one with a step what it is. */
export function ComputerUse(props: { message: AssistantMessage; working: boolean; onStop?: () => void }) {
  const inUse = () => {
    const last = props.message.parts.at(-1);
    return props.working && last?.type === "tool" && last.state === "input-available";
  };
  effect(() => {
    const { message } = props;
    if (told() !== null || !hasStep(message)) return;
    untracked(() => told.set(message.id));
    void Storage.setItem(TOLD, message.id).catch(() => {});
  });
  return (
    <>
      <If when={inUse()}>
        <View class="flex-row flex-wrap items-center gap-2">
          <Text role="status" class="text-xs text-muted-foreground">{t("computer.inUse")}</Text>
          <If when={props.onStop}>{(stop) => <Button size="xs" label={t("composer.stop")} icon={icons.stop} onPress={() => stop()()} />}</If>
        </View>
      </If>
      <If when={told() === props.message.id && hasStep(props.message)}><Text role="status" class="text-xs leading-4 text-muted-foreground">{t("computer.about")}</Text></If>
    </>
  );
}

/** In the settings, where the service has computers: whether models may use it. */
export function ComputerSwitch(props: { store: ChatStore }) {
  const { store } = props;
  return (
    <SettingRow title={t("computer.allow")} description={t("computer.allowAbout")}>
      <Switch label={t("computer.allow")} checked={store.settings().computer !== false} disabled={store.settingsState() !== "ready"} onToggle={store.engine.setComputer} />
    </SettingRow>
  );
}

/** Its files, in the settings. */
export function ComputerSetting(props: { store: ChatStore }) {
  const { store } = props;
  const deleting = signal(false);
  const about = () => {
    const waits = store.computerWaits();
    if (waits) return t(waits === "page" ? "computer.waitsHere" : "computer.waits");
    const stored = store.computer();
    if (!stored) return t("computer.none");
    const { files } = stored;
    return files ? t("computer.saved", { size: formatBytes(files.size), time: timeFormat().format(files.savedAt) }) : t("computer.part");
  };
  const remove = async () => {
    if (!await confirmed({ title: t("computer.deleteTitle"), description: t("computer.deleteAbout"), note: t("delete.how"), confirm: t("common.delete"), cancel: t("common.cancel") })) return;
    deleting.set(true);
    // The service is asked, and may take a moment.
    notify(t("delete.deleting"), "neutral");
    try {
      const waits = await store.engine.removeComputer();
      if (waits) notify(t(waits === "page" ? "computer.waitsHere" : "computer.deletedLater"), "neutral");
      else notify(t("computer.deletedDone"));
    } catch {
      notify(t("computer.deleteFailed"), "danger");
    }
    deleting.set(false);
  };
  return (
    <SettingRow title={t("computer.files.title")} description={about()}>
      <Button variant="danger" label={t("common.delete")} accessibilityLabel={t("computer.delete")} disabled={!store.computer() || deleting()} onPress={() => void remove()} />
    </SettingRow>
  );
}
