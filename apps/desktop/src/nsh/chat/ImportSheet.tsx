// Takes over the chats of another app: what the file holds is shown before anything is saved.
import { Picker, platform, signal, Text, View } from "nsh";
import { Button, Muted, Sheet } from "../ui";
import { notify } from "../ui/Notifications";
import { type ImportedChats, originOf } from "./engine/import";
import type { Conversation } from "./engine/types";
import { t } from "./i18n";
import { readExportFile } from "./import-file";
import type { ChatStore } from "./store";

/** The file is read whole, which a phone has less room for. */
const MAX_FILE = (platform.desktop ? 512 : 128) * 1024 * 1024;
/** So many titles are enough to know the right file. */
const SHOWN = 8;

interface Found extends ImportedChats {
  /** The chats that are not here yet, the newest first. */
  fresh: Conversation[];
}

export function ImportSheet(props: { store: ChatStore; onClose: () => void }) {
  const { store } = props;
  const reading = signal(false);
  const trouble = signal<string>();
  const found = signal<Found>();
  const choose = async () => {
    const [picked] = await Picker.pickFiles({ filters: [{ name: t("import.export"), extensions: ["zip", "json"] }], maxSize: MAX_FILE }).catch(() => []);
    if (!picked) return;
    trouble.set(undefined);
    if (!picked.file) return trouble.set(t("import.tooLarge"));
    reading.set(true);
    const read = await readExportFile(new Uint8Array(await picked.file.arrayBuffer()), {
      newId: () => crypto.randomUUID(), now: Date.now(), missing: (name) => name ? t("import.missingName", { name }) : t("import.missing"),
    });
    reading.set(false);
    if (typeof read === "string") return trouble.set(t(`import.${read}`));
    // One that was brought here is known by both names, as it may come back from either side.
    const here = new Set(store.engine.state().conversations.flatMap(({ id, imported }) => [originOf({ id }), originOf({ id, imported })]));
    const fresh = read.chats.filter((chat) => !here.has(originOf(chat)) && here.add(originOf(chat)));
    found.set({ ...read, fresh: fresh.sort((a, b) => b.updatedAt - a.updatedAt) });
  };

  const save = async ({ fresh, projects }: Found) => {
    const { imported, refused, whole } = await store.importChats(fresh, projects);
    notify([
      whole ? t("import.done", { count: imported }) : t("import.part", { count: imported, all: fresh.length }),
      ...refused.map(({ title, kind }) => t(kind === "tooLarge" ? "import.leftOutLarge" : "import.leftOut", { title })),
    ].join("\n"), whole && !refused.length ? "success" : "neutral");
    props.onClose();
  };

  const footer = () => (
    <If when={store.importing()} else={
      <If when={found()} else={<Button variant="primary" label={t(reading() ? "import.reading" : "import.choose")} disabled={reading()} onPress={() => void choose()} />}>
        {(chats) => <>
          <Button label={t("import.other")} onPress={() => found.set(undefined)} />
          <Button variant="primary" label={t("import.start", { count: chats().fresh.length })} disabled={!chats().fresh.length} onPress={() => void save(chats())} />
        </>}
      </If>
    }>
      {(running) => <Button label={t("import.stop")} onPress={() => running().stop()} />}
    </If>
  );
  return (
    <Sheet open title={t("import.title")} onClose={props.onClose} footer={footer()}>
      <If when={store.importing()} else={
        <If when={found()} else={
          <View class="gap-3">
            <Muted text={t("import.about")} />
            <View class="gap-1">
              <Text class="text-sm leading-5 text-foreground">{t("import.fromChatGpt")}</Text>
              <Text class="text-sm leading-5 text-foreground">{t("import.fromClaude")}</Text>
              <Text class="text-sm leading-5 text-foreground">{t("import.fromPhala")}</Text>
            </View>
            <If when={trouble()}>{(text) => <Text role="alert" class="text-sm leading-5 text-destructive">{text()}</Text>}</If>
          </View>
        }>
          {(chats) => <Preview found={chats()} days={store.settings().autoDeleteDays} />}
        </If>
      }>
        {(running) => (
          <View class="gap-1">
            <Text class="text-sm font-medium text-foreground">{t("import.saving", { count: running().count, all: running().all })}</Text>
            <Muted text={t("import.goesOn")} />
          </View>
        )}
      </If>
    </Sheet>
  );
}

function Preview(props: { found: Found; days?: number }) {
  const { found } = props;
  const { fresh } = found;
  const lines = () => [
    found.chats.length > fresh.length ? t("import.here", { count: found.chats.length - fresh.length }) : undefined,
    found.files ? t("import.files", { count: found.files }) : undefined,
    found.documents ? t("import.documents", { count: found.documents }) : undefined,
    found.unreadable ? t("import.unreadable", { count: found.unreadable }) : undefined,
    fresh.length && props.days ? t("import.deleted", { count: props.days }) : undefined,
  ].filter((line) => line !== undefined);
  return (
    <View class="gap-4">
      <Text role="status" class="text-sm font-medium text-foreground">
        {t("import.found", { source: found.source, count: fresh.length })}
      </Text>
      <If when={lines().length}>
        <View class="gap-1"><Each of={lines()}>{(line) => <Muted text={line()} />}</Each></View>
      </If>
      <If when={fresh.length}>
        <View role="group" accessibilityLabel={t("import.newest")}>
          <Each of={fresh.slice(0, SHOWN)} key={({ id }) => id}>
            {(chat) => (
              <View class="flex-row items-center gap-3 border-b border-border py-2">
                <Text class="min-w-0 flex-1 truncate text-sm text-foreground">{chat().title}</Text>
                <Text class="shrink-0 text-xs text-muted-foreground">{new Date(chat().updatedAt).toLocaleDateString(t("language.tag"), { dateStyle: "medium" })}</Text>
              </View>
            )}
          </Each>
          <If when={fresh.length > SHOWN}><View class="pt-2"><Muted text={t("import.more", { count: fresh.length - SHOWN })} /></View></If>
        </View>
      </If>
    </View>
  );
}
