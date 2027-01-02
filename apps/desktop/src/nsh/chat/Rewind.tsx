// "Rewind to here": files and chat go back to before a message of the user's own. What it would do is said before, and what it did afterwards.
import { cleanup, signal, Text, View } from "nsh";
import { formatList, formatMoment } from "../../shared/lib/intl";
import { Icon, icons, ReleaseButton, Sheet, toneColor, WorkingMark } from "../ui";
import { confirmed } from "../ui/alert";
import { notify } from "../ui/Notifications";
import type { Reason } from "./Composer";
import { addsTo, type Left, type Rewound } from "./engine/folder-edit";
import { marked, shownPath } from "./engine/hidden";
import type { UserMessage } from "./engine/types";
import { countText, sentences, t } from "./i18n";
import { NamedPath } from "./MovePairs";
import { movesOf } from "./reply-parts";
import { savedName } from "./save-file";
import { SettingRow } from "./SettingRow";
import type { ChatStore } from "./store";

const LISTS = [
  ["rewind.back", ({ created, kept }: Rewound) => !kept && !created, icons.history],
  ["rewind.trash", ({ created, kept }: Rewound) => !kept && created, icons.trash],
  ["rewind.unchecked", ({ kept, waiting, former }: Rewound) => kept && waiting && !former, icons.fileText],
  ["rewind.unsure", ({ former }: Rewound) => Boolean(former), icons.fileText],
  ["rewind.stays", ({ kept, waiting, former }: Rewound) => kept && !waiting && !former, icons.fileText],
] as const;

/** A path, with its folder where another file has the same one. */
function placeOf(store: ChatStore, file: Left, all: readonly { path: string; grant?: string }[] = []): string {
  if (typeof file === "string") return shownPath(file);
  if (file.former) return t("rewind.either", { name: shownPath(file.path), former: shownPath(file.former) });
  const trusted = store.folders?.trusted() ?? [];
  const folder = trusted.find(({ id }) => id === file.grant);
  const isOne = !all.some(({ path, grant }) => path === file.path && grant !== file.grant);
  if (!folder || (all.length > 0 && isOne)) return shownPath(file.path);
  return `${shownPath(file.path)} (${shownPath(trusted.some(({ id, name }) => id !== folder.id && name === folder.name) ? folder.path : folder.name)})`;
}

/** The files whose move was cut short while their folder is away. Until that is settled the native part rewinds nothing in this chat. */
const cutMoves = (store: ChatStore, { id, messages } = store.selected()) => {
  const all = new Set(messages.flatMap(({ parts }) => parts.flatMap((part) => part.type === "tool" ? movesOf(part).map(({ to }) => to) : [])));
  return store.rewind!.waiting().get(id)?.filter((path) => all.has(path)) ?? [];
};

/** The one question before it. */
export function RewindSheet(props: { store: ChatStore; message: UserMessage; onClose: (begun: boolean) => void }) {
  const { store, message } = props;
  const chat = store.selected().id;
  const files = signal<readonly Rewound[] | undefined>(undefined);
  const draft = () => store.unsent.draft(chat);
  const problem = signal<string | undefined>(undefined);
  /** Something came to it between the question and the answer. */
  const added = signal(false);
  const looking = signal(false);
  let there = true;
  cleanup(() => { there = false; });
  let revision: number | undefined;
  /** What it would do now. Nothing if that cannot be said. */
  const look = async () => {
    problem.set(undefined);
    looking.set(true);
    try {
      // Another device may have gone on with the chat.
      await store.engine.refresh(chat);
      const now = await store.rewind!.look(chat, message.id);
      const before = revision;
      revision = store.selected().state;
      return { now, isOther: before !== undefined && before !== revision };
    } catch {
      problem.set(t("rewind.unread"));
    } finally {
      looking.set(false);
    }
  };
  const show = async () => { const found = await look(); if (found) files.set(found.now); };
  void show();
  /** Something would be sent, or added to the message, while it runs. */
  const waits = () => store.streaming() || store.unsent.queue().length > 0 || draft().reading.length > 0 || Boolean(draft().goesTo);
  const why = () => cutMoves(store).length ? countText("move.waiting", cutMoves(store).length) : store.rewind!.paused().has(chat) ? t("rewind.earlier") : waits() ? t("rewind.waits") : !store.ready() ? t("rewind.offline") : store.unsent.lasting() === false ? t("rewind.unkept") : problem();
  const start = async () => {
    const seen = files();
    const found = await look();
    if (!found || !seen || !there) return;
    if (found.isOther || addsTo(seen, found.now)) {
      files.set(found.now);
      added.set(true);
      return;
    }
    // How it goes on stands at the message box.
    props.onClose(true);
    void store.rewind!.rewind(chat, message.id, seen).catch(() => { if (!store.rewind!.outcomes().has(chat)) notify(t("rewind.failed"), "danger"); });
  };
  const titleOf = ([title]: typeof LISTS[number]) => t(title === "rewind.stays" && store.movesFiles() ? "move.stays" : title);
  /** What a file is called, and what it is called then. */
  const names = (file: Rewound) => file.former ? [["rewind.now", shownPath(file.path)], ["rewind.or", shownPath(file.former)]] as const
    : !file.kept && !file.created && file.restore && file.restore !== file.path ? [["rewind.now", placeOf(store, file, files())], ["rewind.former", shownPath(file.restore)]] as const : undefined;
  const inList = (list: typeof LISTS[number]) => files()?.filter(list[1]) ?? [];
  return (
    <Sheet open tall title={t("rewind.title")} problem={why()} onClose={() => props.onClose(false)} footer={<>
      <ReleaseButton size="md" label={t("common.cancel")} onPress={() => props.onClose(false)} />
      <If when={problem()} else={<ReleaseButton size="md" variant="primary" label={t("rewind.confirm")} disabled={!files() || looking() || Boolean(why())} onPress={() => void start()} />}><ReleaseButton size="md" label={t("common.tryAgain")} onPress={() => void show()} /></If>
    </>}>
      <View class="gap-4">
        <If when={added()}><Text role="alert" class="text-sm font-medium text-foreground">{t("rewind.added")}</Text></If>
        <Text class="text-sm text-foreground">{sentences(t("rewind.about"), Boolean(draft().text.trim() || draft().attachments.length) && t("rewind.draft"))}</Text>
        <If when={files()} else={<If when={!problem()}><View class="flex-row items-center gap-2"><WorkingMark working /><Text role="status" class="text-sm text-muted-foreground">{t("rewind.looking")}</Text></View></If>}>
          <If when={files()!.length} else={<Text class="text-sm text-muted-foreground">{t(store.movesFiles() ? "move.noFiles" : "rewind.noFiles")}</Text>}>
            <Each of={LISTS.filter((list) => inList(list).length)} key={([title]) => title}>
              {(list) => (
                <View role="group" accessibilityLabel={titleOf(list())} class="gap-1.5">
                  <Text role="header" accessibilityLevel={3} class="text-sm font-medium text-foreground">{titleOf(list())}</Text>
                  <Each of={inList(list())}>
                    {(file) => (
                      <View class="flex-row items-start gap-2">
                        <View class="h-5 justify-center"><Icon source={list()[2]} size={14} muted /></View>
                        <If when={names(file())} else={<Text class="min-w-0 flex-1 select-text text-sm leading-5 text-foreground">{placeOf(store, file(), files())}</Text>}>
                          {(both) => <View class="min-w-0 flex-1">{both().map(([label, path]) => <NamedPath label={t(label)} path={path} />)}</View>}
                        </If>
                      </View>
                    )}
                  </Each>
                </View>
              )}
            </Each>
          </If>
        </If>
      </View>
    </Sheet>
  );
}

const named = (store: ChatStore, files: readonly Left[]) => formatList([...new Set(files.map((file) => placeOf(store, file)))]);

interface Former { chat: string; run: string; step: string; path: string; /** Just before the change. */ at: number; /** The copy is lost. */ gone?: boolean }
/** A file can have several, which their times tell apart. */
const which = ({ path, at }: Pick<Former, "path" | "at">) => ({ name: marked(path), time: formatMoment(at) });

/** Saves what stood in a file before a change that could not be verified, or gives it up. Until one of them was done it is kept. */
function FormerText(props: { store: ChatStore; of: Former; onDone?: () => void }) {
  const { store } = props;
  const saving = signal(false);
  const save = async () => {
    const { chat, run, step, path } = props.of;
    saving.set(true);
    try {
      const bytes = new Uint8Array(await store.folders!.writing!.editor!.copy(chat, run, step));
      // Only what is saved for certain is given up here.
      if (await store.saveFile!(savedName(path.split("/").at(-1)!.replace(/(\.[^.]+)$/, ` (${t("edit.before")})$1`)), bytes)) await store.rewind!.dismiss(chat, run, step);
    } catch {
      notify(t("edit.copyFailed"), "danger");
      // It may be lost for good, which is said then.
      await lookAgain(store);
    }
    saving.set(false);
    props.onDone?.();
  };
  const discard = async () => {
    const { chat, run, step } = props.of;
    if (!await confirmed({ title: t("edit.discardTitle"), description: t(props.of.gone ? "edit.discardGone" : "edit.discardAbout", which(props.of)), confirm: t("edit.discard"), cancel: t("common.cancel") })) return;
    await store.rewind!.dismiss(chat, run, step).catch(() => notify(t("edit.copyFailed"), "danger"));
    props.onDone?.();
  };
  return (
    <View class="ml-auto flex-row items-center gap-2">
      <ReleaseButton size="xs" variant="ghost" label={t("edit.discard")} accessibilityLabel={t("edit.discardNamed", which(props.of))} disabled={saving()} onPress={() => void discard()} />
      <If when={store.saveFile && !props.of.gone}><ReleaseButton size="xs" label={t("edit.saveFormer")} accessibilityLabel={t("edit.saveNamed", which(props.of))} disabled={saving()} onPress={() => void save()} /></If>
    </View>
  );
}

/** Above the message box: the former texts of the open chat. */
export function FormerTexts(props: { store: ChatStore; onDone: () => void }) {
  const files = () => props.store.rewind?.backups().filter(({ chat, waiting }) => !waiting && chat === props.store.selected().id) ?? [];
  return (
    <Each of={files()} key={({ run, step }) => `${run} ${step}`}>
      {(file) => (
        <View role="alert" class="min-h-11 flex-row flex-wrap items-center gap-2 rounded-(--radius-group) bg-warning/10 px-4 py-2">
          <Icon source={icons.triangleAlert} color={toneColor("warning")} />
          <Text class="min-w-0 flex-1 basis-48 text-sm text-foreground">{t(file().gone ? "edit.formerGone" : "edit.former", which(file()))}</Text>
          <FormerText store={props.store} of={file()} onDone={props.onDone} />
        </View>
      )}
    </Each>
  );
}

type Backup = ReturnType<NonNullable<ChatStore["rewind"]>["backups"]>[number];

/** In the settings: what is kept of files in a folder, whatever became of the chat. */
export function FormerRows(props: { store: ChatStore; of: readonly Backup[]; /** The folder does not stand above them. */ strays?: boolean; /** Nothing follows. */ last: boolean }) {
  return (
    <Each of={props.of} key={({ run, step }) => `${run} ${step}`}>
      {(file, index) => (
        <SettingRow title={marked(file().path)} description={[props.strays && marked(file().folder), formatMoment(file().at), t(file().waiting ? "edit.waitingRow" : file().gone ? "edit.formerGoneRow" : "edit.formerRow")].filter(Boolean).join(" · ")} last={props.last && index() === props.of.length - 1}>
          <If when={file().waiting} else={<FormerText store={props.store} of={file()} />}><ReleaseButton size="xs" label={t("common.tryAgain")} onPress={() => void lookAgain(props.store)} /></If>
        </SettingRow>
      )}
    </Each>
  );
}

/** Said before all of them go for good. */
export const formerLost = (store: ChatStore) => {
  const files = store.rewind?.backups() ?? [];
  return files.length > 0 && t("edit.formerLost", { names: named(store, files.map(({ path }) => path)) });
};

const lookAgain = (store: ChatStore) => store.folders!.writing!.editor!.retry(true)?.catch(() => {});

/** What stands at the message box of a chat while it goes back, and afterwards. */
export function rewindReason(store: ChatStore): Reason | undefined {
  const { rewind } = store;
  if (!rewind) return undefined;
  const { id } = store.selected();
  const outcome = rewind.outcomes().get(id);
  const neutral = { tone: "neutral", icon: icons.history } as const;
  const read = { retry: t("common.ok"), act: () => rewind.forget(id) };
  const paused = rewind.paused().get(id);
  if (paused?.length) return { ...neutral, tone: "warning", text: t(store.movesFiles() ? "move.paused" : "rewind.paused", { names: named(store, paused) }), retry: t("common.tryAgain"), act: () => void rewind.again(id), other: { label: t("rewind.end"), act: () => void rewind.endHere(id).catch(() => notify(t("rewind.endFailed"), "danger")) } };
  if (outcome === "stopped") return { ...neutral, tone: "warning", text: store.ready() ? sentences(t("rewind.stopped"), t("rewind.takeOff")) : t("rewind.goesOn"), ...store.ready() && { retry: t("common.tryAgain"), act: () => void rewind.again(id) } };
  const waiting = rewind.waiting().get(id);
  const cut = cutMoves(store), changed = waiting?.filter((path) => !cut.includes(path)) ?? [];
  if (waiting?.length) return { ...neutral, text: sentences(changed.length > 0 && t("edit.waiting", { names: named(store, changed) }), cut.length > 0 && countText("move.waiting", cut.length)), retry: t("common.tryAgain"), act: () => void lookAgain(store) };
  if (rewind.pending().has(id)) return { ...neutral, text: sentences(t("rewind.running"), t("rewind.takeOff")) };
  if (outcome === "changed") return { ...neutral, text: t("rewind.changed"), ...read };
  if (!outcome) return undefined;
  const isWaiting = (file: Left) => typeof file !== "string" && Boolean(file.waiting);
  const say = (key: "rewind.stayed" | "rewind.leftUnchecked", files: readonly Left[]) => files.length > 0 && countText(key, files.length, { names: named(store, files) });
  return { ...neutral, text: sentences(t("rewind.done"), say("rewind.stayed", outcome.filter((file) => !isWaiting(file))), say("rewind.leftUnchecked", outcome.filter(isWaiting))), ...read };
}
