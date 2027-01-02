// "Rewind to here": files and chat go back to before a message of the user's own. What it would do is said before, and what it did afterwards.
import { signal, Text, View } from "nsh";
import { formatList, formatMoment } from "../../shared/lib/intl";
import { Button, Icon, icons, Sheet, toneColor, WorkingMark } from "../ui";
import { confirmed } from "../ui/alert";
import { notify } from "../ui/Notifications";
import type { Reason } from "./Composer";
import type { Rewound } from "./engine/folder-edit";
import { marked } from "./engine/hidden";
import type { UserMessage } from "./engine/types";
import { countText, sentences, t } from "./i18n";
import { savedName } from "./save-file";
import { SettingRow } from "./SettingRow";
import type { ChatStore } from "./store";

const LISTS = [
  ["rewind.back", ({ created, kept }: Rewound) => !kept && !created, icons.history],
  ["rewind.trash", ({ created, kept }: Rewound) => !kept && created, icons.trash],
  ["rewind.stays", ({ kept }: Rewound) => kept, icons.fileText],
] as const;

/** The one question before it. */
export function RewindSheet(props: { store: ChatStore; message: UserMessage; onClose: (begun: boolean) => void }) {
  const { store, message } = props;
  const chat = store.selected().id;
  const files = signal<readonly Rewound[] | undefined>(undefined);
  const draft = () => store.unsent.draft(chat);
  const problem = signal<string | undefined>(undefined);
  const look = () => {
    problem.set(undefined);
    // Another device may have gone on with the chat.
    void store.engine.refresh(chat).then(() => store.rewind!.look(chat, message.id)).then(files.set, () => problem.set(t("rewind.unread")));
  };
  look();
  /** Something would be sent, or added to the message, while it runs. */
  const waits = () => store.streaming() || store.unsent.queue().length > 0 || draft().reading.length > 0 || Boolean(draft().goesTo);
  const why = () => store.rewind!.paused().has(chat) ? t("rewind.earlier") : waits() ? t("rewind.waits") : !store.ready() ? t("rewind.offline") : store.unsent.lasting() === false ? t("rewind.unkept") : problem();
  const start = () => {
    // How it goes on stands at the message box.
    props.onClose(true);
    void store.rewind!.rewind(chat, message.id).catch(() => { if (!store.rewind!.outcomes().has(chat)) notify(t("rewind.failed"), "danger"); });
  };
  const inList = (list: typeof LISTS[number]) => files()?.filter(list[1]) ?? [];
  return (
    <Sheet open tall title={t("rewind.title")} problem={why()} onClose={() => props.onClose(false)} footer={<>
      <Button size="md" label={t("common.cancel")} onPress={() => props.onClose(false)} />
      <If when={problem()} else={<Button size="md" variant="primary" label={t("rewind.confirm")} disabled={!files() || Boolean(why())} onPress={start} />}><Button size="md" label={t("common.tryAgain")} onPress={look} /></If>
    </>}>
      <View class="gap-4">
        <Text class="text-sm text-foreground">{sentences(t("rewind.about"), Boolean(draft().text.trim() || draft().attachments.length) && t("rewind.draft"))}</Text>
        <If when={files()} else={<If when={!problem()}><View class="flex-row items-center gap-2"><WorkingMark working /><Text role="status" class="text-sm text-muted-foreground">{t("rewind.looking")}</Text></View></If>}>
          <If when={files()!.length} else={<Text class="text-sm text-muted-foreground">{t("rewind.noFiles")}</Text>}>
            <Each of={LISTS.filter((list) => inList(list).length)} key={([title]) => title}>
              {(list) => (
                <View role="group" accessibilityLabel={t(list()[0])} class="gap-1.5">
                  <Text role="header" accessibilityLevel={3} class="text-sm font-medium text-foreground">{t(list()[0])}</Text>
                  <Each of={inList(list())}>
                    {(file) => (
                      <View class="flex-row items-start gap-2">
                        <View class="h-5 justify-center"><Icon source={list()[2]} size={14} muted /></View>
                        <Text class="min-w-0 flex-1 select-text text-sm leading-5 text-foreground">{marked(file().path)}</Text>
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

const named = (paths: readonly string[]) => formatList([...new Set(paths)].map((path) => marked(path)));

interface Former { chat: string; run: string; step: string; path: string; /** Just before the change. */ at: number }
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
    }
    saving.set(false);
    props.onDone?.();
  };
  const discard = async () => {
    const { chat, run, step } = props.of;
    if (!await confirmed({ title: t("edit.discardTitle"), description: t("edit.discardAbout", which(props.of)), confirm: t("edit.discard"), cancel: t("common.cancel") })) return;
    await store.rewind!.dismiss(chat, run, step).catch(() => notify(t("edit.copyFailed"), "danger"));
    props.onDone?.();
  };
  return (
    <View class="ml-auto flex-row items-center gap-2">
      <Button size="xs" variant="ghost" label={t("edit.discard")} accessibilityLabel={t("edit.discardNamed", which(props.of))} disabled={saving()} onPress={() => void discard()} />
      <If when={store.saveFile}><Button size="xs" label={t("edit.saveFormer")} accessibilityLabel={t("edit.saveNamed", which(props.of))} disabled={saving()} onPress={() => void save()} /></If>
    </View>
  );
}

/** Above the message box: the former texts of the open chat. */
export function FormerTexts(props: { store: ChatStore; onDone: () => void }) {
  const chat = () => props.store.selected().id;
  return (
    <Each of={props.store.rewind?.review().get(chat()) ?? []} key={({ step }) => step}>
      {(file) => (
        <View role="alert" class="min-h-11 flex-row flex-wrap items-center gap-2 rounded-(--radius-group) bg-warning/10 px-4 py-2">
          <Icon source={icons.triangleAlert} color={toneColor("warning")} />
          <Text class="min-w-0 flex-1 basis-48 text-sm text-foreground">{t("edit.former", which(file()))}</Text>
          <FormerText store={props.store} of={{ chat: chat(), ...file() }} onDone={props.onDone} />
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
        <SettingRow title={marked(file().path)} description={[props.strays && marked(file().folder), formatMoment(file().at), t(file().waiting ? "edit.waitingRow" : "edit.formerRow")].filter(Boolean).join(" · ")} last={props.last && index() === props.of.length - 1}>
          <If when={file().waiting} else={<FormerText store={props.store} of={file()} />}><Button size="xs" label={t("common.tryAgain")} onPress={() => void lookAgain(props.store)} /></If>
        </SettingRow>
      )}
    </Each>
  );
}

/** Said before all of them go for good. */
export const formerLost = (store: ChatStore) => {
  const files = store.rewind?.backups() ?? [];
  return files.length > 0 && t("edit.formerLost", { names: named(files.map(({ path }) => path)) });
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
  if (paused?.length) return { ...neutral, tone: "warning", text: t("rewind.paused", { names: named(paused) }), retry: t("common.tryAgain"), act: () => void rewind.again(id), other: { label: t("rewind.end"), act: () => void rewind.endHere(id).catch(() => notify(t("rewind.endFailed"), "danger")) } };
  if (outcome === "stopped") return { ...neutral, tone: "warning", text: store.ready() ? sentences(t("rewind.stopped"), t("rewind.takeOff")) : t("rewind.goesOn"), ...store.ready() && { retry: t("common.tryAgain"), act: () => void rewind.again(id) } };
  const waiting = rewind.waiting().get(id);
  if (waiting?.length) return { ...neutral, text: t("edit.waiting", { names: named(waiting) }), retry: t("common.tryAgain"), act: () => void lookAgain(store) };
  if (rewind.pending().has(id)) return { ...neutral, text: sentences(t("rewind.running"), t("rewind.takeOff")) };
  if (outcome === "changed") return { ...neutral, text: t("rewind.changed"), ...read };
  return outcome && { ...neutral, text: sentences(t("rewind.done"), outcome.length > 0 && countText("rewind.stayed", outcome.length, { names: named(outcome) })), ...read };
}
