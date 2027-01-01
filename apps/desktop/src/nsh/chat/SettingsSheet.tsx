import { cleanup, effect, type JSX, keymap, platform, signal, Text, untracked, View, type ViewRef, windowSize } from "nsh";
import { SERVICE_PROVIDERS } from "../../shared/contracts";
import { Button, IconButton, icons, Muted, type Pane, PaneBack, Panes, panesFit, Section, Segmented, Select, SheetFrame, SheetScroll, Switch, TextArea } from "../ui";
import { type Account, type AccountStore, payerOf } from "./account-store";
import { aboutPayer } from "./account-usage";
import { AccountAvatar } from "./Account";
import { ComputerSetting, ComputerSwitch } from "./Computer";
import { setLock } from "./AppLock";
import { binAll, dayOf, exportAll, keepDraftsAgain, setAutoDelete } from "./dialogs";
import { offered } from "./engine/trial";
import { aboutDictation } from "./DictationBar";
import { language, languageOptions } from "../language";
import { countText, sentences, t } from "./i18n";
import { enterKey, lockAfter, nextQuestions, nextQuestionsOn, readingSpeed, textSize } from "./preferences";
import { noticePermission, noticesOn, setReplyNotices } from "./reply-notice";
import { MAX_INSTRUCTIONS } from "./engine/types";
import { CodeSettings } from "./RecoveryCode";
import { SettingRow } from "./SettingRow";
import { hasKeyboard, SEND_KEYS } from "./shortcuts";
import type { ChatStore } from "./store";
import { Trouble } from "./Trouble";
import type { VaultStore } from "./vault-store";
import { VaultSettings } from "./VaultSettings";

type Appearance = "system" | "light" | "dark";

/** The app's look, which the host app keeps. */
export interface AppearanceSetting {
  value: () => Appearance;
  set: (value: Appearance) => void;
}

const PARTS = ["general", "account", "chat", "data"] as const;
export type ChatPane = typeof PARTS[number];
const ICONS = { general: icons.settings, account: icons.circleUser, chat: icons.messageCircle, data: icons.database };
/** The parts of the settings that Chat has. An app around it has its own for the first one. */
export const CHAT_PANES: readonly Pane<ChatPane>[] = PARTS.map((name) => ({ name, title: () => t(`settings.${name}`), icon: ICONS[name] }));

/** The lists that open from the settings. */
type SettingsList = "memory" | "links" | "archive" | "bin" | "removed";
/** The open part of the settings, how far it is scrolled, and the list opened last. */
export interface SettingsPlace { pane?: ChatPane; offset: number; list?: SettingsList }
/** Everything that opens from the settings. */
export type SettingsPart = SettingsList | "import" | "code" | "payer";

const isWeb = platform.os === "web";
const TEXT_SIZES = ["small", "default", "large", "larger"] as const;
const SPEEDS = ["0.75", "1", "1.25", "1.5", "2"];
const LOCK_AFTER = [1, 5, 15, 60];
const AUTO_DELETE = [7, 30, 90, 365];
const deletesAll = offered.binAll || offered.deleteAll;

export interface ChatSettingsProps {
  store: ChatStore;
  accounts: AccountStore;
  account: Account;
  appearance: AppearanceSetting;
  /** The key to the chats, where the service keeps them. */
  vault?: VaultStore;
  /** The app around the chat has general settings of its own, with the language and the look. */
  inApp?: boolean;
  onOpen: (part: SettingsPart) => void;
  onSignOut: () => void;
  /** The list they came back from. */
  list?: SettingsList;
  /** One part alone, whose name is said beside it. Without one they are all there, below each other. */
  pane?: ChatPane;
}

/** In a dialog, where one of the parts takes their place. */
export function SettingsSheet(props: ChatSettingsProps & { place: SettingsPlace; onClose: () => void }) {
  const { place } = props;
  const pane = signal(place.pane);
  const show = (name: ChatPane | undefined) => {
    if (name === pane()) return;
    Object.assign(place, { pane: name, offset: 0, list: undefined });
    pane.set(name);
  };
  const column = () => panesFit(windowSize().width);
  const part = () => column() ? undefined : CHAT_PANES.find(({ name }) => name === pane());
  return (
    <SheetFrame open wide bare={column()} full={!column()} title={t("common.settings")} heading={part()?.title()} onClose={props.onClose}
      mark={<If when={part()}><View class="-ml-2"><PaneBack label={t("settings.back")} onPress={() => show(undefined)} /></View></If>}>
      <Panes label={t("settings.panes")} panes={CHAT_PANES} column={column()} value={pane()} onChange={show} toned columnWidth={232}
        columnTop={() => <Text role="header" class="px-5 pb-3 pt-5 text-base font-semibold text-foreground">{t("common.settings")}</Text>}
        top={(title) => (
          <View class="flex-row items-center justify-between gap-2 px-4 pb-2 pt-4 md:pl-7 md:pr-5">
            <Text role="header" class="min-w-0 flex-1 text-xl font-semibold tracking-[-0.015em] text-foreground">{title}</Text>
            <IconButton ghost size="sm" label={t("common.close")} icon={icons.x} onPress={props.onClose} />
          </View>
        )}
        view={(name) => (
        <SheetScroll place={place}>
          <ChatSettings {...props} pane={name} list={place.list} onSignOut={() => { props.onClose(); props.onSignOut(); }} />
        </SheetScroll>
      )} />
    </SheetFrame>
  );
}

/** What belongs together. The only one of a part needs no title. */
function Group(props: { title: string; bare?: boolean; children?: JSX.Element }) {
  return <If when={props.bare} else={<Section title={props.title}>{props.children}</Section>}><View>{props.children}</View></If>;
}

/** Why the settings cannot be changed yet. */
export function SettingsState(props: { store: ChatStore }) {
  const state = () => props.store.settingsState();
  return <>
    <If when={props.store.history().notesAside}><View role="status"><Muted text={t("settings.notesAside")} /></View></If>
    <If when={state() !== "ready"}>
      <If when={state() === "failed"} else={<View role="status"><Muted text={t(state() === "loading" ? "settings.loading" : "settings.unreadable")} /></View>}>
        <Trouble text={t("settings.failed")} onAgain={() => void props.store.engine.load()} />
      </If>
    </If>
  </>;
}

export function ChatSettings(props: ChatSettingsProps) {
  const { store } = props;
  const shows = (pane: ChatPane) => !props.pane || props.pane === pane;
  const AskSetting = store.askWindow?.Setting;
  let kept = store.settings().instructions;
  const instructions = signal(kept);
  // Like the other settings, they hold without a button of their own.
  const keepInstructions = () => untracked(() => {
    const written = instructions().trim();
    if (written === kept) return;
    kept = written;
    store.engine.setInstructions(written);
  });
  cleanup(keepInstructions);
  // They may arrive after this opened, or change on another device. What is being written stays.
  effect(() => {
    const stored = store.settings().instructions;
    untracked(() => {
      if (stored === kept || instructions().trim() !== kept) return;
      kept = stored;
      instructions.set(stored);
    });
  });
  const unknown = () => store.settingsState() !== "ready";
  const memories = () => store.settings().memories?.length ?? 0;
  const days = () => store.settings().autoDeleteDays;
  /** Another version of the app may offer other times. */
  const choices = () => [...new Set([...AUTO_DELETE, days() ?? 7])].sort((a, b) => a - b);
  /** The first chats to go. */
  const next = () => {
    const dates = store.conversations().flatMap(({ deleteAt }) => deleteAt ?? []);
    const first = Math.min(...dates);
    return dates.length ? { date: dayOf(first), count: dates.filter((date) => date === first).length } : undefined;
  };
  const empty = () => !store.conversations().length;
  /** Whether the links were read since this page opened: another device may have made one. Until then, and when that fails, the way to them stays. */
  const linksRead = signal(false);
  effect(() => {
    if (!shows("data") || !store.links.offer()) return;
    let left = false;
    cleanup(() => { left = true; });
    linksRead.set(false);
    void untracked(store.links.refresh).then(() => { if (!left) linksRead.set(true); }, () => {});
  });
  /** That there are none is known only once they were read. */
  const none = (key: "archive.none" | "bin.none") => store.history().state === "ready" ? t(key) : store.history().state === "failed" ? t("list.failed") : undefined;
  /** A button that opens a list, and has the focus again when the settings come back from it. */
  const opens = (list: SettingsList) => ({
    ref: (button: ViewRef) => { if (props.list === list) requestAnimationFrame(() => button.focus()); },
    onPress: () => props.onOpen(list),
  });
  return (
    <View class="gap-9">
      <If when={shows("general") && !props.inApp}>
        <Group bare={Boolean(props.pane)} title={t("settings.general")}>
          <SettingRow title={t("settings.language")}>
            <View class="max-w-48 items-end">
              <Select compact label={t("settings.language")} value={language.value()} options={languageOptions(t("settings.system"))} onChange={language.set} />
            </View>
          </SettingRow>
          <SettingRow title={t("settings.theme")} last>
            <Segmented iconOnly label={t("settings.theme")} value={props.appearance.value()} onChange={props.appearance.set} options={[
              { value: "system", label: t("settings.system"), icon: icons.monitor },
              { value: "light", label: t("settings.light"), icon: icons.sun },
              { value: "dark", label: t("settings.dark"), icon: icons.moon },
            ]} />
          </SettingRow>
        </Group>
      </If>
      <If when={shows("account")}>
        <Group bare={Boolean(props.pane)} title={t("settings.account")}>
          <SettingRow title={props.account.name} description={[SERVICE_PROVIDERS[props.account.provider].label, props.account.email].filter(Boolean).join(" · ")}
            mark={<AccountAvatar account={props.account} />}>
            <Button label={t("common.signOut")} onPress={props.onSignOut} />
          </SettingRow>
          <SettingRow title={t("common.pair", { name: t("payer.title"), value: payerOf(props.account).workspace })} description={aboutPayer(payerOf(props.account))} last>
            <If when={props.accounts.severalPayers}><Button label={t("payer.change")} onPress={() => props.onOpen("payer")} /></If>
            <If when={!payerOf(props.account).withoutBilling}><Button label={t("common.billing")} onPress={() => void props.accounts.openBilling()} /></If>
          </SettingRow>
        </Group>
        <If when={props.vault}>{(vault) => <CodeSettings vault={vault()} onShow={() => props.onOpen("code")} />}</If>
      </If>
      <If when={shows("chat")}>
        <Section title={t("settings.instructions")}>
          <View class="gap-2">
            <Muted text={t("settings.instructionsAbout")} />
            <TextArea label={t("settings.instructions")} placeholder={t("settings.instructionsExample")} value={instructions()} maxLength={MAX_INSTRUCTIONS}
              disabled={unknown()} onChange={instructions.set} onBlur={keepInstructions} />
            <SettingsState store={store} />
          </View>
        </Section>
        <Section title={t("memory.title")}>
          <SettingRow title={t("memory.use")} description={t("memory.about")}>
            <Switch label={t("memory.use")} checked={Boolean(store.settings().remember)} disabled={unknown()} onToggle={(on) => store.engine.setMemory({ remember: on || undefined })} />
          </SettingRow>
          <SettingRow title={t("memory.list")} description={memories() ? countText("memory.count", memories()) : unknown() ? undefined : t("memory.none")} last>
            <Button label={t("common.open")} accessibilityLabel={t("settings.open", { name: t("memory.list") })} disabled={unknown()} {...opens("memory")} />
          </SettingRow>
        </Section>
        <Section title={t("settings.messages")}>
          <If when={hasKeyboard()}>
            <SettingRow title={t("settings.enter")} description={enterKey.value() === "send" ? t("settings.enterSends", { keys: keymap.label("shift+enter") }) : t("settings.enterAdds", { keys: keymap.label(SEND_KEYS) })}>
              <Select compact label={t("settings.enter")} value={enterKey.value()} onChange={enterKey.set}
                options={[{ value: "send", label: t("settings.enter.send") }, { value: "newline", label: t("settings.enter.newline") }]} />
            </SettingRow>
          </If>
          {AskSetting && <AskSetting />}
          <If when={store.features().search?.links}>
            <SettingRow title={t("links.setting")} description={t("links.about", { provider: store.features().search!.provider })}>
              <Switch label={t("links.setting")} checked={Boolean(store.settings().links)} disabled={unknown()} onToggle={store.engine.setLinks} />
            </SettingRow>
          </If>
          <If when={store.features().limit}>
            <SettingRow title={t("next.setting")} description={t("next.about")}>
              <Switch label={t("next.setting")} checked={nextQuestionsOn()} onToggle={(on) => nextQuestions.set(on ? "on" : "off")} />
            </SettingRow>
          </If>
          <If when={store.aloud.offered()}>
            <SettingRow title={t("aloud.start")} description={t("aloud.about")}>
              <Select compact label={t("aloud.speed")} value={readingSpeed.value()} options={SPEEDS.map((value) => ({ value, label: `${value}×` }))} onChange={readingSpeed.set} />
            </SettingRow>
          </If>
          <If when={noticePermission()}>
            {(permission) => (
              <SettingRow title={t("notice.setting")} description={t(permission() === "denied" ? isWeb ? "notice.deniedWeb" : "notice.denied" : !store.push.offered() ? isWeb ? "notice.aboutWeb" : "notice.about" : !noticesOn() || store.push.active() ? "notice.aboutPush" : "notice.aboutOpen")}>
                <Switch label={t("notice.setting")} checked={noticesOn()} disabled={permission() === "denied"} onToggle={(on) => void setReplyNotices(on).then(() => { if (noticesOn()) void store.push.start(); }).catch(() => {})} />
              </SettingRow>
            )}
          </If>
          <If when={store.lock}>
            {(user) => (
              <SettingRow title={t("lock.title")} description={t("lock.about")}>
                <Select compact label={t("lock.title")} value={lockAfter.value()} onChange={(after) => void setLock(user(), after)}
                  options={[{ value: "off", label: t("lock.off") }, ...LOCK_AFTER.map((count) => ({ value: String(count), label: t("lock.after", { count }) }))]} />
              </SettingRow>
            )}
          </If>
          <SettingRow title={t("settings.textSize")} last>
            <Select compact label={t("settings.textSize")} value={textSize.value()} options={TEXT_SIZES.map((value) => ({ value, label: t(`settings.textSize.${value}`) }))} onChange={textSize.set} />
          </SettingRow>
          {/* Nothing to set, but a phone has no tip at the button that says it. */}
          <If when={store.dictations.available()}><Text class="py-2 text-sm leading-5 text-muted-foreground">{t("common.pair", { name: t("dictation.title"), value: aboutDictation(store.dictations) })}</Text></If>
        </Section>
      </If>
      <If when={shows("data")}>
        <Group bare={Boolean(props.pane)} title={t("settings.data")}>
          <SettingRow title={t("import.title")} description={t("import.setting")}>
            <Button label={t("import.open")} accessibilityLabel={t("import.title")} icon={icons.upload} disabled={store.history().state !== "ready"} onPress={() => props.onOpen("import")} />
          </SettingRow>
          <If when={store.saveFile}>
            <SettingRow title={t("settings.exportAll")} description={t("settings.exportAllAbout")}>
              <Button label={t("common.export")} icon={icons.download} disabled={empty()} onPress={() => void exportAll(store)} />
            </SettingRow>
          </If>
          <If when={store.unsent.lasting() === false}>
            <SettingRow title={t("drafts.title")} description={store.unsent.startOver() ? t("drafts.keyLost") : t("drafts.unkept")}>
              <If when={store.unsent.startOver()}><Button label={t("drafts.again")} onPress={() => void keepDraftsAgain(store)} /></If>
            </SettingRow>
          </If>
          <If when={offered.autoDelete}>
            <SettingRow title={t("auto.title")} description={sentences(Boolean(days()) && t("auto.about"), next() && countText("auto.next", next()!.count, { date: next()!.date }))}>
              <Select compact disabled={unknown()} label={t("auto.title")} value={String(days() ?? "")} onChange={(value) => void setAutoDelete(store, Number(value) || undefined)}
                options={[{ value: "", label: t("auto.never") }, ...choices().map((count) => ({ value: String(count), label: t("auto.days", { count }) }))]} />
            </SettingRow>
          </If>
          <If when={store.links.offer()}>
            <SettingRow title={t("share.links")} description={store.links.active().length ? countText("share.count", store.links.active().length) : linksRead() ? t("share.none") : undefined}>
              <If when={!linksRead() || store.links.known()?.length}><Button label={t("common.open")} accessibilityLabel={t("settings.open", { name: t("share.links") })} {...opens("links")} /></If>
            </SettingRow>
          </If>
          <SettingRow title={t("archive.title")} description={store.archived().length ? countText("archive.count", store.archived().length) : none("archive.none")}>
            <If when={store.archived().length}><Button label={t("common.open")} accessibilityLabel={t("settings.open", { name: t("archive.title") })} {...opens("archive")} /></If>
          </SettingRow>
          <SettingRow title={t("bin.title")} description={store.bin().length ? countText("bin.count", store.bin().length) : none("bin.none")}>
            <If when={store.bin().length}><Button label={t("common.open")} accessibilityLabel={t("settings.open", { name: t("bin.title") })} {...opens("bin")} /></If>
          </SettingRow>
          <If when={store.engine.keepsRemoved}>
            <SettingRow title={t("removed.title")} description={t("removed.short")} last={!store.features().workspace && !deletesAll}>
              <Button label={t("common.open")} accessibilityLabel={t("settings.open", { name: t("removed.title") })} {...opens("removed")} />
            </SettingRow>
          </If>
          <If when={store.features().workspace}><ComputerSwitch store={store} /><ComputerSetting store={store} /></If>
          <If when={deletesAll}>
            <SettingRow title={t("settings.deleteAll")} description={t("settings.deleteAllAbout")} last>
              <Button variant="danger" label={t("common.delete")} disabled={empty() && !store.history().unreadable} onPress={() => void binAll(store)} />
            </SettingRow>
          </If>
        </Group>
        <If when={props.vault}>{(vault) => <VaultSettings vault={vault()} onDelete={() => store.unsent.clear()} />}</If>
      </If>
    </View>
  );
}
