// Takes over the chats of another app: what the file holds is shown before anything is saved.
import { batch, cleanup, type JSX, Picker, platform, signal, Text, View } from "nsh";
import { formatDay } from "../../shared/lib/intl";
import { Button, Muted, Section, Sheet, Switch } from "../ui";
import { notify } from "../ui/Notifications";
import type { Account } from "./account-store";
import { type ImportedChats, originOf } from "./engine/import";
import type { OldChats } from "./engine/import-redpill";
import { choiceOf } from "./engine/move";
import { MAX_MEMORIES } from "./engine/memory";
import { ChatError, type Conversation, MAX_INSTRUCTIONS, type WholeProject } from "./engine/types";
import { offered } from "./engine/trial";
import { countText, t } from "./i18n";
import { readExportFile, readOldChats } from "./import-file";
import { includesPrompt, isComplete, OldChatsAbout, OldChatsOutcome, outcomeOf, reviewed } from "./OldChats";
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
  /** The package of the old RedPill Chat, if it is one. */
  old?: OldChats;
  backup?: boolean;
  separate?: string[];
  ask?: { id: string; title: string; project: boolean }[];
  excluded?: string[];
}

export function ImportSheet(props: { store: ChatStore; account?: Account; /** No recovery code opens the chats yet. */ codeMissing?: boolean; onSaveCode?: () => void; onClose: () => void }) {
  const { store } = props;
  const reading = signal(false);
  const trouble = signal<string>();
  const found = signal<Found>();
  const moved = store.lastMove;
  const allowed = signal<ReadonlySet<string>>(new Set());
  let closed = false;
  cleanup(() => { closed = true; });
  /** What tells every reply something is taken over only when the user, who sees it here, says so. */
  const withInstructions = signal(false);
  const withMemories = signal(false);
  const withProjects = signal<ReadonlySet<string>>(new Set());
  const choose = async () => {
    const [picked] = await Picker.pickFiles({ filters: [{ name: t("import.export"), extensions: ["zip", "json"] }], maxSize: MAX_FILE }).catch(() => []);
    if (!picked) return;
    trouble.set(undefined);
    if (!picked.file) return trouble.set(t(offered.oldChats && picked.name.endsWith(".zip") ? "import.oldTooLarge" : "import.tooLarge"));
    reading.set(true);
    const read = await readFile(picked.file).catch(() => "unread" as const).finally(() => reading.set(false));
    if (typeof read === "string") return trouble.set(t(`import.${read}`));
    const { projects } = store.engine.state();
    // One that was brought here is known by both names, as it may come back from either side.
    const here = new Set(store.engine.state().conversations.flatMap(({ id, imported }) => [originOf({ id }), originOf({ id, imported })]));
    const fresh = read.chats.filter((chat) => !here.has(originOf(chat)) && here.add(originOf(chat)));
    const isHere = ({ id, name, instructions }: WholeProject) => projects.some((project) => id === project.id || (name === project.name && instructions === project.instructions));
    const instructed = "old" in read ? [] : read.projects.filter((project) => project.instructions && !isHere(project));
    batch(() => {
      withInstructions.set(false);
      withMemories.set(false);
      withProjects.set(new Set());
      allowed.set(new Set());
    });
    const result: Found = { ...read, instructed, fresh };
    if (result.old) {
      reading.set(true);
      const plans = await store.engine.previewOld(result.old).catch(() => undefined).finally(() => reading.set(false));
      if (!plans) return trouble.set(t("old.unasked"));
      result.fresh = plans.flatMap(({ item, same, skip }) => "messages" in item && !same && !skip ? item : []);
      // A backup strips the source from projects and incomplete chats. A restored
      // project looks like any local one, and a partial chat has a Phala origin.
      const here = store.engine.state();
      result.backup = (result.fresh.length > 0 && here.conversations.some(({ imported }) => imported?.from === "Phala"))
        || (plans.some(({ item, same, skip }) => !("messages" in item) && !same && !skip) && here.projects.some(({ imported }) => !imported));
      result.ask = plans.flatMap(({ item, ask, same, skip }) => !same && !skip && ask
        ? [{ id: choiceOf(item), title: "messages" in item ? item.title : item.name, project: !("messages" in item) }] : []);
      result.separate = plans.flatMap(({ item, separate, same, skip }) => !skip && !same && separate ? "messages" in item ? item.title : item.name : []);
      result.excluded = plans.flatMap(({ item, skip }) => skip && "messages" in item ? t(`old.left.${skip}`, { title: item.title }) : []);
      result.instructed = plans.flatMap(({ item, same, skip }) => !("messages" in item) && !same && !skip && item.instructions && item.instructions.length <= MAX_INSTRUCTIONS ? item : []);
    }
    result.fresh.sort((a, b) => b.updatedAt - a.updatedAt);
    found.set(result);
  };
  const readFile = async (picked: Blob) => {
    const file = new Uint8Array(await picked.arrayBuffer());
    const words = { now: Date.now(), missing: (name?: string) => name ? t("import.missingName", { name }) : t("import.missing") };
    const old = await readOldChats(file, { ...words, lostBefore: t("old.lostBefore"), budget: MAX_FILE, shrink: store.shrinkPicture });
    if (old === "damaged" || old === "tooLarge") return old === "damaged" ? "oldDamaged" as const : "oldTooLarge" as const;
    if (old === "newer") return old;
    return old ? { source: old.source, chats: [...old.chats], projects: old.projects, instructions: old.instructions, memories: old.memories, files: 0, documents: 0, unreadable: 0, old }
      : readExportFile(file, { ...words, newId: () => crypto.randomUUID() });
  };

  /** Nothing goes over settings that nobody here has seen. */
  const settingsKnown = () => store.settingsState() === "ready";
  /** What of the file is not in the settings, as they are now. */
  const newInstructions = () => { const { instructions = "" } = found() ?? {}; return (found()?.old ? includesPrompt(store.settings().instructions, instructions) : instructions === store.settings().instructions) ? "" : instructions; };
  const unknown = () => (found()?.memories ?? []).filter(({ text }) => !store.settings().memories?.some((memory) => memory.text === text));
  /** Those of them there is room for. */
  const newMemories = () => unknown().slice(0, Math.max(0, MAX_MEMORIES - (store.settings().memories?.length ?? 0)));
  const takesInstructions = () => settingsKnown() && withInstructions() && Boolean(newInstructions());
  const takesMemories = () => settingsKnown() && withMemories() && newMemories().length > 0;
  const settingsTaken = () => takesInstructions() || takesMemories();

  const save = async ({ fresh, projects, instructed, old }: Found) => {
    const settings = settingsTaken();
    const takeSettings = () => {
      if (takesInstructions()) store.engine.setInstructions(newInstructions());
      if (takesMemories()) store.engine.setMemory({ memories: [...store.settings().memories ?? [], ...newMemories()] });
    };
    const taken = projects.map((project) => (old || instructed.includes(project)) && !withProjects().has(project.id) ? { ...project, instructions: "" } : project);
    if (old) {
      // As they were looked at. What is changed while the chats come counts more.
      const before = store.settings();
      const chosen = { instructions: takesInstructions() ? newInstructions() : undefined, memories: takesMemories() ? newMemories() : [] };
      const outcome = await store.moveChats({ ...old, projects: taken }, allowed());
      if (outcome instanceof ChatError) {
        const why = t(outcome.kind === "storageFull" ? "old.tooMany" : outcome.kind === "tooLarge" ? "import.oldTooLarge" : "old.unasked");
        return closed ? notify(why, "danger") : trouble.set(why);
      }
      const { told, ...change } = reviewed(chosen, before, outcome.whole && settingsKnown() ? store.settings() : undefined);
      const saved = !Object.keys(change).length || await store.engine.importSettings(before, change);
      const settings = saved ? told : [t("old.settingsFailed")];
      const here = store.engine.state().projects;
      for (const { name, instructions, imported } of projects) {
        if (!instructions || here.some((project) => project.imported?.id === imported?.id && project.imported?.account === imported?.account
          && project.imported?.digest === imported?.digest && project.instructions === instructions)) continue;
        settings.push(t("old.skippedPrompt", { name }), instructions);
      }
      // Keep only the report in this account's store, never the messages, pictures or whole ZIP.
      moved.set({ outcome, settings, old: { ...old, chats: [], projects: [], memories: [], instructions: "" } });
      if (closed) notify(outcomeOf(outcome, old, settings)[0] + " " + t("old.reopen"), isComplete(outcome, old) ? "success" : "neutral");
      return;
    }
    takeSettings();
    const { imported, refused, whole } = await store.importChats(fresh, taken);
    notify([
      ...fresh.length ? [whole ? countText("import.done", imported) : t("import.part", { count: imported, all: fresh.length })] : [],
      ...settings ? [t("import.settingsDone")] : [],
      ...refused.map(({ title, kind }) => t(kind === "tooLarge" ? "import.leftOutLarge" : "import.leftOut", { title })),
    ].join("\n"), whole && !refused.length ? "success" : "neutral");
    props.onClose();
  };

  const another = () => <Button label={t("import.other")} onPress={() => batch(() => { found.set(undefined); moved.set(undefined); trouble.set(undefined); })} />;
  /** What can be done with a file that was read. */
  const choices = (chats: Found) => <>
    {another()}
    <If when={chats.old} else={
      <Button variant="primary" label={chats.fresh.length ? t("import.start", { count: chats.fresh.length }) : t("import.open")} disabled={!chats.fresh.length && !settingsTaken()} onPress={() => void save(chats)} />
    }>
      <If when={props.codeMissing} else={<Button variant="primary" label={t("old.start")} disabled={!chats.chats.length && !chats.projects.length && !settingsTaken()} onPress={() => { trouble.set(undefined); void save(chats); }} />}>
        <Button variant="primary" label={t("vault.code")} onPress={() => props.onSaveCode?.()} />
      </If>
    </If>
  </>;
  const footer = () => (
    <If when={store.importing()} else={<If when={moved()} else={
      <If when={found()} else={<Button variant="primary" label={t(reading() ? "import.reading" : "import.choose")} disabled={reading()} onPress={() => void choose()} />}>{(chats) => choices(chats())}</If>
    }>{another()}</If>}>
      {(running) => <Button label={t("import.stop")} onPress={() => running().stop()} />}
    </If>
  );
  return (
    <Sheet open title={t("import.title")} onClose={props.onClose} footer={footer()}>
      <If when={store.importing()} else={
        <If when={moved()} else={<If when={found()} else={
          <View class="gap-3">
            <Muted text={t("import.about")} />
            <View class="gap-1">
              <Text class="text-sm text-foreground">{t("import.fromChatGpt")}</Text>
              <Text class="text-sm text-foreground">{t("import.fromClaude")}</Text>
              <Text class="text-sm text-foreground">{t("import.fromPhala")}</Text>
              <If when={offered.oldChats}><Text class="text-sm text-foreground">{t("import.fromRedPill")}</Text></If>
            </View>
            <If when={trouble()}>{(text) => <Text role="alert" class="text-sm text-destructive">{text()}</Text>}</If>
          </View>
        }>
          {(chats) => <Preview found={chats()} leaves={store.leavesDocuments(chats().fresh)} days={store.settings().autoDeleteDays} >
            <If when={trouble()}>{(text) => <Text role="alert" class="text-sm text-destructive">{text()}</Text>}</If>
            <If when={chats().old}>{(old) => <OldChatsAbout old={old()} account={props.account} codeMissing={Boolean(props.codeMissing)} />}</If>
            <Each of={chats().ask ?? []}>{(chat) => (
              <SettingRow title={chat().title} description={t(chat().project ? "old.deletedProject" : "old.deletedBefore")}>
                <Switch label={chat().title} checked={allowed().has(chat().id)} onToggle={(on) => allowed.update((all) => new Set(on ? [...all, chat().id] : [...all].filter((id) => id !== chat().id)))} />
              </SettingRow>
            )}</Each>
            <If when={newInstructions() || unknown().length || chats().instructed.length}>
              <Section title={t("import.settings")}>
                <If when={newInstructions()}>
                  <SettingRow title={t("settings.instructions")} last={!unknown().length && !chats().instructed.length}
                    description={paragraphs(chats().old ? t("old.append") : store.settings().instructions && t("import.instructionsReplace"), newInstructions())}>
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
                    <SettingRow title={t("import.projectInstructions", { name: project().name })} description={paragraphs(chats().old && t("old.promptOnce"), project().instructions)} last={index() === chats().instructed.length - 1}>
                      <Switch label={t("import.projectInstructions", { name: project().name })} disabled={chats().ask?.some(({ id }) => id === choiceOf(project()) && !allowed().has(id))} checked={withProjects().has(project().id)}
                        onToggle={(on) => withProjects.update((all) => new Set(on ? [...all, project().id] : [...all].filter((id) => id !== project().id)))} />
                    </SettingRow>
                  )}
                </Each>
              </Section>
            </If>
          </Preview>}
        </If>}>
          {(result) => <OldChatsOutcome moved={result().outcome} settings={result().settings} old={result().old} />}
        </If>
      }>
        {(running) => (
          <View class="gap-1">
            <Text class="text-sm font-medium text-foreground">{t(running().old ? "old.processed" : "import.saving", { count: running().count, all: running().all })}</Text>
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
  const present = found.chats.length - fresh.length - (found.excluded?.length ?? 0);
  const lines = () => [
    found.backup ? t("old.backup") : undefined,
    ...found.excluded ?? [], ...(found.separate ?? []).map((title) => t("old.separate", { title })),
    present ? countText(found.old ? "old.here" : "import.here", present) : undefined,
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
