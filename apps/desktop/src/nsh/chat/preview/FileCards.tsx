// The files that a model gave in a reply, together below its words.
import { signal, Text, View } from "nsh";
import { Icon, IconButton, icons, pressRow, RowControl } from "../../ui";
import { formatBytes } from "../attachments";
import { uploadNames } from "../engine/names";
import type { GivenFile, Message } from "../engine/types";
import { t } from "../i18n";
import { shortName } from "./name";

/** In narrow letters, for the width of a card. */
const ROOM = 26;

export const filesOf = (message: Message): GivenFile[] =>
  message.role === "assistant" ? message.parts.flatMap((part) => part.type === "tool" && part.output?.file ? part.output.file : []) : [];

/** As it is saved: a name can hold characters that make it read as another type of file. */
export const savedAs = ({ name }: GivenFile) => uploadNames([name])[0]!;

/** Which of the files with one name in a chat it is, counted from 1. */
interface Version { index: number; count: number }

export function FileCards(props: { message: Message; versionOf?: (file: GivenFile) => Version; /** Absent where the files are not at hand. */ onOpen?: (file: GivenFile) => void; onSave?: (file: GivenFile) => Promise<void> }) {
  return (
    <If when={filesOf(props.message).length}>
      <View role="group" accessibilityLabel={t("file.group")} class="flex-row flex-wrap gap-2">
        <Each of={filesOf(props.message)}>{(file) => <FileCard file={file()} version={props.versionOf?.(file())} onOpen={props.onOpen} onSave={props.onSave} />}</Each>
      </View>
    </If>
  );
}

function FileCard(props: { file: GivenFile; version?: Version; onOpen?: (file: GivenFile) => void; onSave?: (file: GivenFile) => Promise<void> }) {
  const saving = signal(false);
  const opens = () => Boolean(props.file.blob && props.onOpen);
  const name = () => savedAs(props.file);
  const about = () => {
    const { index = 1, count = 1 } = props.version ?? {};
    return [count > 1 && t(index === count ? "file.newest" : "file.version", { index }), formatBytes(props.file.size)].filter(Boolean).join(" · ");
  };
  const save = async () => {
    saving.set(true);
    await props.onSave!(props.file);
    saving.set(false);
  };
  const row = pressRow({ label: () => opens() ? `${t("preview.open", { title: name() })}${(props.version?.count ?? 1) > 1 ? `, ${about()}` : ""}` : `${name()} ${t("computer.elsewhere")}`, disabled: () => !opens(), onPress: () => props.onOpen!(props.file) });
  return (
    <View {...row.area} class="min-h-16 w-full flex-row items-center gap-2.5 rounded-(--radius-chip) bg-muted pl-3 pr-1.5 sm:w-72" classList={opens() ? row.look() : {}}>
      <row.Target />
      <Icon source={icons.fileText} size={20} muted />
      <View class="min-w-0 flex-1 gap-0.5 py-1.5">
        <Text class="truncate text-sm font-medium text-foreground">{shortName(name(), ROOM)}</Text>
        <Text class="text-xs text-muted-foreground">{opens() ? about() : t("computer.elsewhere")}</Text>
      </View>
      <If when={opens() && props.onSave}>
        <RowControl><IconButton ghost size="sm" label={t("computer.save", { name: name() })} icon={icons.download} disabled={saving()} onPress={() => void save()} /></RowControl>
      </If>
    </View>
  );
}
