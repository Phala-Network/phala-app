// "Rewind to here": files and chat go back to before a message of the user's own. What it would do is said before, and what it did afterwards.
import { signal, Text, View } from "nsh";
import { formatList } from "../../shared/lib/intl";
import { Button, Icon, icons, Sheet, toneColor, WorkingMark } from "../ui";
import { confirmed } from "../ui/alert";
import { notify } from "../ui/Notifications";
import type { Reason } from "./Composer";
import type { Rewound } from "./engine/folder-edit";
import { marked } from "./engine/hidden";
import type { UserMessage } from "./engine/types";
import { countText, sentences, t } from "./i18n";
import { savedName } from "./save-file";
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
  const why = () => waits() ? t("rewind.waits") : !store.ready() ? t("rewind.offline") : store.unsent.lasting() === false ? t("rewind.unkept") : problem();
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

/** Above the message box: what stood in files of the open chat before a change that could not be verified, until the user has saved it or wants it no more. */
export function FormerTexts(props: { store: ChatStore; onDone: () => void }) {
  const { store } = props;
  const chat = () => store.selected().id;
  const saving = signal(false);
  const save = async (run: string, step: string, path: string) => {
    const [id, name] = [chat(), path.split("/").at(-1)!];
    saving.set(true);
    try {
      const bytes = new Uint8Array(await store.folders!.writing!.editor!.copy(id, run, step));
      // Only what is saved for certain is given up here.
      if (await store.saveFile!(savedName(name.replace(/(\.[^.]+)$/, ` (${t("edit.before")})$1`)), bytes)) await store.rewind!.dismiss(id, run, step);
    } catch {
      notify(t("edit.copyFailed"), "danger");
    }
    saving.set(false);
    props.onDone();
  };
  const discard = async (run: string, step: string, path: string) => {
    const id = chat();
    if (!await confirmed({ title: t("edit.discardTitle"), description: t("edit.discardAbout", { name: marked(path) }), confirm: t("common.delete"), cancel: t("common.cancel") })) return;
    await store.rewind!.dismiss(id, run, step).catch(() => notify(t("edit.copyFailed"), "danger"));
    props.onDone();
  };
  return (
    <Each of={store.rewind?.review().get(chat()) ?? []} key={({ step }) => step}>
      {(file) => (
        <View role="alert" class="min-h-11 flex-row flex-wrap items-center gap-2 rounded-(--radius-group) bg-warning/10 px-4 py-2">
          <Icon source={icons.triangleAlert} color={toneColor("warning")} />
          <Text class="min-w-0 flex-1 basis-48 text-sm text-foreground">{t("edit.former", { name: marked(file().path) })}</Text>
          <View class="ml-auto flex-row items-center gap-2">
            <Button size="xs" variant="ghost" label={t("edit.discard")} accessibilityLabel={t("edit.discardNamed", { name: marked(file().path) })} disabled={saving()} onPress={() => void discard(file().run, file().step, file().path)} />
            <If when={store.saveFile}><Button size="xs" label={t("edit.saveFormer")} accessibilityLabel={t("edit.saveNamed", { name: marked(file().path) })} disabled={saving()} onPress={() => void save(file().run, file().step, file().path)} /></If>
          </View>
        </View>
      )}
    </Each>
  );
}

/** What stands at the message box of a chat while it goes back, and afterwards. */
export function rewindReason(store: ChatStore): Reason | undefined {
  const { rewind } = store;
  if (!rewind) return undefined;
  const { id } = store.selected();
  const outcome = rewind.outcomes().get(id);
  const neutral = { tone: "neutral", icon: icons.history } as const;
  const read = { retry: t("common.ok"), act: () => rewind.forget(id) };
  if (outcome === "stopped") return { ...neutral, tone: "warning", text: t(store.ready() ? "rewind.stopped" : "rewind.goesOn"), ...store.ready() && { retry: t("common.tryAgain"), act: () => void rewind.again(id) } };
  const waiting = rewind.waiting().get(id);
  if (waiting?.length) return { ...neutral, text: t("edit.waiting", { names: named(waiting) }), retry: t("common.tryAgain"), act: () => void store.folders!.writing!.editor!.retry(true)?.catch(() => {}) };
  if (rewind.pending().has(id)) return { ...neutral, text: t("rewind.running") };
  if (outcome === "changed") return { ...neutral, text: t("rewind.changed"), ...read };
  return outcome && { ...neutral, text: sentences(t("rewind.done"), outcome.length > 0 && countText("rewind.stayed", outcome.length, { names: named(outcome) })), ...read };
}
