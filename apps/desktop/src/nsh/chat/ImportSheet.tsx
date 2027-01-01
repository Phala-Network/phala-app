// Takes over the chats of another app: what the file holds is shown before anything is saved.
import { batch, type JSX, Picker, platform, signal, Text, View } from "nsh";
import { formatDay } from "../../shared/lib/intl";
import { Button, Muted, Section, Sheet, Switch } from "../ui";
import { notify } from "../ui/Notifications";
import { type ImportedChats, originOf } from "./engine/import";
import { MAX_MEMORIES } from "./engine/memory";
import type { Conversation, WholeProject } from "./engine/types";
import { countText, t } from "./i18n";
import { readExportFile } from "./import-file";
import { SettingRow } from "./SettingRow";
import { SettingsState } from "./SettingsSheet";
import type { ChatStore } from "./store";

/** The file is read whole, which a phone has less room for. */
const MAX_FILE = (platform.desktop ? 512 : 128) * 1024 * 1024;
/** So many titles are enough to know the right file. */
const SHOWN = 8;

interface Found extends ImportedChats {
  /** The chats that are not here yet, the newest first. */
  fresh: Conversation[];
  /** Projects not here yet whose instructions every reply in them would get. */
  instructed: WholeProject[];
}

export function ImportSheet(props: { store: ChatStore; onClose: () => void }) {
  const { store } = props;
  const reading = signal(false);
  const trouble = signal<string>();
  const found = signal<Found>();
  /** What tells every reply something is taken over only when the user, who sees it here, says so. */
  const withInstructions = signal(false);
  const withMemories = signal(false);
  const withProjects = signal<ReadonlySet<string>>(new Set());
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
    const { projects } = store.engine.state();
    const instructed = read.projects.filter((project) => project.instructions && !projects.some(({ id, name, instructions }) => id === project.id || (name === project.name && instructions === project.instructions)));
    batch(() => {
      withInstructions.set(false);
      withMemories.set(false);
      withProjects.set(new Set());
    });
    found.set({ ...read, instructed, fresh: fresh.sort((a, b) => b.updatedAt - a.updatedAt) });
  };

  /** Nothing goes over settings that nobody here has seen. */
  const settingsKnown = () => store.settingsState() === "ready";
  /** What of the file is not in the settings, as they are now. */
  const newInstructions = () => { const { instructions = "" } = found() ?? {}; return instructions === store.settings().instructions ? "" : instructions; };
  const unknown = () => (found()?.memories ?? []).filter(({ text }) => !store.settings().memories?.some((memory) => memory.text === text));
  /** Those of them there is room for. */
  const newMemories = () => unknown().slice(0, Math.max(0, MAX_MEMORIES - (store.settings().memories?.length ?? 0)));
  const takesInstructions = () => settingsKnown() && withInstructions() && Boolean(newInstructions());
  const takesMemories = () => settingsKnown() && withMemories() && newMemories().length > 0;
  const settingsTaken = () => takesInstructions() || takesMemories();

  const save = async ({ fresh, projects, instructed }: Found) => {
    const settings = settingsTaken();
    if (takesInstructions()) store.engine.setInstructions(newInstructions());
    if (takesMemories()) store.engine.setMemory({ memories: [...store.settings().memories ?? [], ...newMemories()] });
    const { imported, refused, whole } = await store.importChats(fresh, projects.map((project) =>
      instructed.includes(project) && !withProjects().has(project.id) ? { ...project, instructions: "" } : project));
    notify([
      ...fresh.length ? [whole ? countText("import.done", imported) : t("import.part", { count: imported, all: fresh.length })] : [],
      ...settings ? [t("import.settingsDone")] : [],
      ...refused.map(({ title, kind }) => t(kind === "tooLarge" ? "import.leftOutLarge" : "import.leftOut", { title })),
    ].join("\n"), whole && !refused.length ? "success" : "neutral");
    props.onClose();
  };

  const footer = () => (
    <If when={store.importing()} else={
      <If when={found()} else={<Button variant="primary" label={t(reading() ? "import.reading" : "import.choose")} disabled={reading()} onPress={() => void choose()} />}>
        {(chats) => <>
          <Button label={t("import.other")} onPress={() => found.set(undefined)} />
          <Button variant="primary" label={chats().fresh.length ? t("import.start", { count: chats().fresh.length }) : t("import.open")} disabled={!chats().fresh.length && !settingsTaken()} onPress={() => void save(chats())} />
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
          {(chats) => <Preview found={chats()} leaves={store.leavesDocuments(chats().fresh)} days={store.settings().autoDeleteDays} >
            <If when={newInstructions() || unknown().length || chats().instructed.length}>
              <Section title={t("import.settings")}>
                <If when={newInstructions()}>
                  <SettingRow title={t("settings.instructions")} last={!unknown().length && !chats().instructed.length}
                    description={paragraphs(store.settings().instructions && t("import.instructionsReplace"), newInstructions())}>
                    <Switch label={t("settings.instructions")} disabled={!settingsKnown()} checked={takesInstructions()} onToggle={withInstructions.set} />
                  </SettingRow>
                </If>
                <If when={unknown().length}>
                  <SettingRow title={t("memory.title")} last={!chats().instructed.length}
                    description={paragraphs(newMemories().length < unknown().length ? t("import.memoriesFull", { count: newMemories().length, all: unknown().length }) : countText("import.memories", unknown().length), ...newMemories().map(({ text }) => text))}>
                    <Switch label={t("memory.title")} disabled={!settingsKnown() || !newMemories().length} checked={takesMemories()} onToggle={withMemories.set} />
                  </SettingRow>
                </If>
                <If when={newInstructions() || unknown().length}><SettingsState store={store} /></If>
                <Each of={chats().instructed} key={({ id }) => id}>
                  {(project, index) => (
                    <SettingRow title={t("import.projectInstructions", { name: project().name })} description={project().instructions} last={index() === chats().instructed.length - 1}>
                      <Switch label={t("import.projectInstructions", { name: project().name })} checked={withProjects().has(project().id)}
                        onToggle={(on) => withProjects.update((all) => new Set(on ? [...all, project().id] : [...all].filter((id) => id !== project().id)))} />
                    </SettingRow>
                  )}
                </Each>
              </Section>
            </If>
          </Preview>}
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

const paragraphs = (...texts: readonly (string | undefined)[]) => texts.filter(Boolean).join("\n\n");

function Preview(props: { found: Found; leaves: boolean; days?: number; children?: JSX.Element }) {
  const { found } = props;
  const { fresh } = found;
  const lines = () => [
    found.chats.length > fresh.length ? countText("import.here", found.chats.length - fresh.length) : undefined,
    found.files ? countText("import.files", found.files) : undefined,
    found.documents ? countText("import.documents", found.documents) : undefined,
    props.leaves ? t("import.documentsOff") : undefined,
    found.unreadable ? countText("import.unreadable", found.unreadable) : undefined,
    fresh.length && props.days ? t("import.deleted", { count: props.days }) : undefined,
  ].filter((line) => line !== undefined);
  return (
    <View class="gap-4">
      <Text role="status" class="text-sm font-medium text-foreground">
        {countText("import.found", fresh.length, { source: found.source })}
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
                <Text class="shrink-0 text-xs text-muted-foreground">{formatDay(chat().updatedAt)}</Text>
              </View>
            )}
          </Each>
          <If when={fresh.length > SHOWN}><View class="pt-2"><Muted text={countText("import.more", fresh.length - SHOWN)} /></View></If>
        </View>
      </If>
      {props.children}
    </View>
  );
}
