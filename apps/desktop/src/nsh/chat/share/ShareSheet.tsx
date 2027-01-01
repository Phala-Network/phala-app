// Makes a link to a copy of one chat. The user sees the copy first, as its readers will.
import { announce, signal, Text, untracked, View } from "nsh";
import { Button, icons, Muted, Section, Segmented, Sheet, Switch } from "../../ui";
import { formatBytes } from "../attachments";
import { copySecret } from "../clipboard";
import { dayOf } from "../dialogs";
import { activePath } from "../engine/tree";
import { ChatError, type Conversation, type Message } from "../engine/types";
import { errorText, t } from "../i18n";
import { modelName } from "../models";
import { SettingRow } from "../SettingRow";
import type { ChatStore } from "../store";
import { pack, sharedMessages } from "./copy";
import { SharedChatView } from "./SharedChatView";

const DAY = 24 * 60 * 60 * 1000;
const EXPIRY = ["1", "7", "30"] as const;
type Expiry = (typeof EXPIRY)[number];
/** What sealing adds, at most. */
const SEAL = 64;

export function ShareSheet(props: { store: ChatStore; conversation: Conversation; /** Shows all links. */ onLinks: () => void; onClose: () => void }) {
  const { store } = props;
  const { id } = props.conversation;
  const current = () => store.conversations().find((chat) => chat.id === id);
  /** As they were when the user looked: what comes later is not in the preview, so it is not in the copy. */
  const frozen = signal<{ title: string; messages: readonly Message[] } | undefined>(undefined);
  const unread = signal(false);
  const pictures = signal(true);
  const files = signal(false);
  const expiry = signal<Expiry>("7");
  const busy = signal(false);
  const trouble = signal("");
  const made = signal<{ link: string; until: number } | undefined>(undefined);

  const preview = () => {
    const chat = untracked(current);
    const readable = chat && !chat.binnedUntil && !chat.body ? chat : undefined;
    unread.set(!readable);
    frozen.set(readable && { title: readable.title, messages: activePath(readable) });
  };
  void store.engine.refresh(id).catch(() => {}).then(preview);
  const shared = (messages: readonly Message[] = []) => sharedMessages(messages, { pictures: pictures(), files: files(), modelName: (model) => modelName(store.models(), model, current()?.names) });
  const messages = () => shared(frozen()?.messages);
  /** Whether the chat still begins with what the preview shows. More may have been written since. */
  const unchanged = () => {
    const chat = current();
    if (!chat || chat.binnedUntil || chat.body || chat.title !== frozen()?.title) return false;
    const now = shared(activePath(chat));
    return messages().every((message, at) => JSON.stringify(message) === JSON.stringify(now[at]));
  };
  const lookAgain = () => {
    preview();
    trouble.set(t("share.changed"));
  };
  const has = (type: "image" | "file") => frozen()?.messages.some(({ parts }) => parts.some((part) => part.type === type));

  const why = (error: unknown) => {
    const kind = error instanceof ChatError ? error.kind : undefined;
    if (kind === "rateLimit") return t("share.dayLimit");
    if (kind === "storageFull") return t("share.full");
    return kind ? errorText(kind) : t("share.failed");
  };
  const create = async () => {
    const { maxBytes } = store.links.offer()!;
    busy.set(true);
    trouble.set("");
    try {
      const readTo = await store.engine.refresh(id);
      if (!unchanged()) return lookAgain();
      const sharedAt = Date.now();
      const expiresAt = sharedAt + Number(expiry()) * DAY;
      const copy = pack({ title: frozen()!.title, sharedAt, expiresAt, messages: messages() });
      if (copy.length + SEAL > maxBytes) return trouble.set(t("share.tooLarge", { size: formatBytes(copy.length), limit: formatBytes(maxBytes) }));
      made.set({ link: await store.links.create(id, copy, expiresAt, readTo), until: expiresAt });
      announce(t("share.ready"));
    } catch (error) {
      if (!(error instanceof ChatError && error.kind === "conflict")) return trouble.set(why(error));
      // A message was deleted in this very moment.
      await store.engine.refresh(id).catch(() => {});
      lookAgain();
    } finally {
      busy.set(false);
    }
  };

  return (
    <Sheet open title={t("share.title")} onClose={props.onClose} problem={trouble()} footer={
      <If when={made()} else={<>
        <Button label={t("common.cancel")} onPress={props.onClose} />
        <Button variant="primary" label={t("share.create")} icon={icons.link} loading={busy()} disabled={!messages().length} onPress={() => void create()} />
      </>}>
        {(ready) => <>
          <Button label={t("share.links")} onPress={props.onLinks} />
          <Button ref={(button) => requestAnimationFrame(() => button.focus())} variant="primary" label={t("share.copyLink")} icon={icons.copy} onPress={() => void copySecret(ready().link, store.copySecret)} />
          <If when={store.shareLink}>{(share) => <Button label={t("share.action")} icon={icons.upload} onPress={() => void share()(ready().link).catch(() => trouble.set(t("share.noMenu")))} />}</If>
        </>}
      </If>
    }>
      <If when={made()} else={
        <View class="gap-5">
          <View class="gap-2">
            <Muted text={t("share.anyone")} />
            <Muted text={t("share.key")} />
          </View>
          <Section title={t("share.options")}>
            <SettingRow title={t("share.expires")} last={!has("image") && !has("file")}>
              <Segmented label={t("share.expires")} value={expiry()} onChange={expiry.set}
                options={EXPIRY.filter((days) => Number(days) <= (store.links.offer()?.maxDays ?? 0)).map((value) => ({ value, label: t(`share.days.${value}`) }))} />
            </SettingRow>
            <If when={has("image")}>
              <SettingRow title={t("share.pictures")} last={!has("file")}><Switch label={t("share.pictures")} checked={pictures()} onToggle={pictures.set} /></SettingRow>
            </If>
            <If when={has("file")}>
              <SettingRow title={t("share.files")} description={t("share.filesAbout")} last><Switch label={t("share.files")} checked={files()} onToggle={files.set} /></SettingRow>
            </If>
          </Section>
          <Section title={t("share.preview")}>
            <If when={frozen()} else={<View class="p-4"><Muted text={unread() ? t("export.unread") : t("share.reading")} /></View>}>
              {(chat) => (
                <If when={messages().length} else={<View class="p-4"><Muted text={t("share.nothing")} /></View>}>
                  <SharedChatView inPage messages={messages()} header={<Text role="header" class="px-4 pb-2 pt-1 text-base font-semibold text-foreground">{chat().title}</Text>} />
                </If>
              )}
            </If>
          </Section>
        </View>
      }>
        {(ready) => (
          <View class="gap-4">
            <Text class="text-sm font-medium text-foreground">{t("share.ready")}</Text>
            <View class="rounded-(--radius-group) border border-border bg-muted px-3 py-2.5"><Text class="select-text text-sm leading-5 text-foreground">{ready().link}</Text></View>
            <Muted text={t("share.until", { date: dayOf(ready().until) })} />
            <Muted text={t("share.anyone")} />
          </View>
        )}
      </If>
    </Sheet>
  );
}
