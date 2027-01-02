// The files that a model gave in a reply, together below its words.
import { signal, Text, View } from "nsh";
import { Icon, IconButton, icons, pressRow, RowControl } from "../../ui";
import { formatBytes } from "../attachments";
import { uploadNames } from "../engine/names";
import type { GivenFile, Message } from "../engine/types";
import { t } from "../i18n";
import type { FileItem } from "./file";
import { shortName } from "./name";

/** In narrow letters, for the width of a card. */
const ROOM = 26;

const filesOf = (message: Message): GivenFile[] =>
  message.role === "assistant" ? message.parts.flatMap((part) => part.type === "tool" && part.output?.file ? part.output.file : []) : [];

/** As it is saved: a name can hold characters that make it read as another type of file. */
export const savedAs = ({ name }: GivenFile) => uploadNames([name])[0]!;

/** Which version of a file it is, counted from 1. */
interface Version { index: number; count: number }

export function FileCards(props: { message: Message; versionOf?: (file: GivenFile) => Version; /** Absent where the files are not at hand. */ onOpen?: (file: GivenFile) => void; onSave?: (file: GivenFile) => Promise<void>; /** Those that it made in a folder. */ created?: readonly FileItem[]; onCreated?: (file: FileItem) => void }) {
  const created = () => props.onCreated ? props.created ?? [] : [];
  return (
    <If when={filesOf(props.message).length || created().length}>
      <View role="group" accessibilityLabel={t("file.group")} class="flex-row flex-wrap gap-2">
        <Each of={filesOf(props.message)}>{(file) => {
          const opens = () => Boolean(file().blob && props.onOpen);
          const version = () => props.versionOf?.(file());
          const about = () => {
            const { index = 1, count = 1 } = version() ?? {};
            return [count > 1 && t(index === count ? "file.newest" : "file.version", { index }), formatBytes(file().size)].filter(Boolean).join(" · ");
          };
          return <FileCard name={savedAs(file())} versioned={(version()?.count ?? 1) > 1} about={opens() ? about() : t("computer.elsewhere")} onOpen={opens() ? () => props.onOpen!(file()) : undefined} onSave={opens() && props.onSave ? () => props.onSave!(file()) : undefined} />;
        }}</Each>
        <Each of={created()} key={({ id }) => id}>{(file) => <FileCard name={file().name} about={file().about ?? ""} onOpen={() => props.onCreated!(file())} />}</Each>
      </View>
    </If>
  );
}

function FileCard(props: { name: string; about: string; versioned?: boolean; onOpen?: () => void; onSave?: () => Promise<void> }) {
  const saving = signal(false);
  const save = async () => {
    saving.set(true);
    await props.onSave!();
    saving.set(false);
  };
  const row = pressRow({ label: () => props.onOpen ? [t("preview.open", { title: props.name }), props.versioned && props.about].filter(Boolean).join(", ") : `${props.name} ${props.about}`, disabled: () => !props.onOpen, onPress: () => props.onOpen!() });
  return (
    <View {...row.area} class="min-h-16 w-full flex-row items-center gap-2.5 rounded-(--radius-chip) bg-muted pl-3 pr-1.5 sm:w-72" classList={props.onOpen ? row.look() : {}}>
      <row.Target />
      <Icon source={icons.fileText} size={20} muted />
      <View class="min-w-0 flex-1 gap-0.5 py-1.5">
        <Text class="truncate text-sm font-medium text-foreground">{shortName(props.name, ROOM)}</Text>
        <Text class="truncate text-xs text-muted-foreground">{props.about}</Text>
      </View>
      <If when={props.onSave}>
        <RowControl><IconButton ghost size="sm" label={t("computer.save", { name: props.name })} icon={icons.download} disabled={saving()} onPress={() => void save()} /></RowControl>
      </If>
    </View>
  );
}
