import { keymap, signal, Text, View, type JSX } from "nsh";
import { Input } from "nsh/base";
import { SERVICE_PROVIDERS } from "../../shared/contracts";
import { Button, icons, Section, Segmented, Select, Sheet, Switch } from "../ui";
import { type Account, type AccountStore, allowance } from "./account-store";
import { AccountAvatar } from "./Account";
import { setLock } from "./AppLock";
import { ASK_KEYS, askOffer } from "./AskWindow";
import { binAll, dayOf, exportAll, keepDraftsAgain, setAutoDelete } from "./dialogs";
import { language, LANGUAGES, t } from "./i18n";
import { askAnywhere, enterKey, lockAfter, textSize } from "./preferences";
import { hasKeyboard, SEND_KEYS } from "./shortcuts";
import type { ChatStore } from "./store";

export type Appearance = "system" | "light" | "dark";

/** The app's look, which the host app keeps. */
export interface AppearanceSetting {
  value: () => Appearance;
  set: (value: Appearance) => void;
}

const MAX_INSTRUCTIONS = 4000;
const TEXT_SIZES = ["small", "default", "large", "larger"] as const;
const LOCK_AFTER = [1, 5, 15, 60];
const AUTO_DELETE = [7, 30, 90, 365];

export function SettingsSheet(props: {
  store: ChatStore;
  accounts: AccountStore;
  account: Account;
  appearance: AppearanceSetting;
  onArchive: () => void;
  onBin: () => void;
  /** The app has other pages, which these settings do not reach. */
  chatOnly?: boolean;
  onClose: () => void;
}) {
  const { store } = props;
  const instructions = signal(store.settings().instructions);
  const changed = () => instructions().trim() !== store.settings().instructions;
  const saved = signal(false);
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
  return (
    <Sheet open title={t("common.settings")} onClose={props.onClose}>
      <View class="gap-6">
        <Section title={t("settings.account")}>
          <Row title={props.account.name} description={[SERVICE_PROVIDERS[props.account.provider].label, props.account.email].filter(Boolean).join(" · ")}
            mark={<AccountAvatar account={props.account} />}>
            <Button label={t("common.signOut")} onPress={() => { props.onClose(); void props.accounts.signOut(); }} />
          </Row>
          <Row title={t("account.workspace")}>
            <View class="max-w-48 items-end">
              <Select compact label={t("account.workspace")} value={props.account.workspaceId}
                options={props.account.workspaces.map(({ id, name }) => ({ value: id, label: name }))}
                onChange={(id) => void props.accounts.useWorkspace(id)} />
            </View>
          </Row>
          <Row title={t("settings.plan")} description={allowance(props.account)} last>
            <Button label={t("common.billing")} onPress={() => void props.accounts.openBilling()} />
          </Row>
        </Section>
        <Section plain title={t("settings.instructions")}>
          <View class="gap-2">
            <Text class="px-0.5 text-sm text-muted-foreground">{t("settings.instructionsAbout")}</Text>
            <Input multiline accessibilityLabel={t("settings.instructions")} placeholder={t("settings.instructionsExample")}
              value={instructions()} maxLength={MAX_INSTRUCTIONS} onChange={({ value }) => { instructions.set(value); saved.set(false); }}
              class="h-28 rounded-(--radius-group) border border-input bg-card px-3 py-2 text-sm leading-5 text-foreground placeholder:text-muted-foreground focus:border-ring focus:ring-2 focus:ring-ring/30" />
            <View class="flex-row justify-end">
              <Button variant="primary" label={saved() ? t("common.saved") : t("common.save")} disabled={!changed()} onPress={() => { store.engine.setInstructions(instructions()); saved.set(true); }} />
            </View>
          </View>
        </Section>
        <Section title={t("settings.general")}>
          <Row title={t("settings.language")} description={props.chatOnly ? t("settings.languageChat") : undefined}>
            <View class="max-w-48 items-end">
              <Select compact label={t("settings.language")} value={language.value()} options={LANGUAGES.map((known) => ({ value: known.value, label: "name" in known ? known.name : t("settings.system") }))} onChange={language.set} />
            </View>
          </Row>
          <Row title={t("settings.textSize")}>
            <Select compact label={t("settings.textSize")} value={textSize.value()} options={TEXT_SIZES.map((value) => ({ value, label: t(`settings.textSize.${value}`) }))} onChange={textSize.set} />
          </Row>
          <If when={hasKeyboard()}>
            <Row title={t("settings.enter")} description={enterKey.value() === "send" ? t("settings.enterSends", { keys: keymap.label("shift+enter") }) : t("settings.enterAdds", { keys: keymap.label(SEND_KEYS) })}>
              <Select compact label={t("settings.enter")} value={enterKey.value()} onChange={enterKey.set}
                options={[{ value: "send", label: t("settings.enter.send") }, { value: "newline", label: t("settings.enter.newline") }]} />
            </Row>
          </If>
          <If when={askOffer()}>
            <Row title={t("ask.setting")} description={t(askOffer() === "refused" ? "ask.refused" : "ask.about", { keys: keymap.label(ASK_KEYS) })}>
              <Switch label={t("ask.setting")} checked={askAnywhere.value() === "on"} onToggle={(on) => askAnywhere.set(on ? "on" : "off")} />
            </Row>
          </If>
          <If when={store.lock}>
            {(user) => (
              <Row title={t("lock.title")} description={t("lock.about")}>
                <Select compact label={t("lock.title")} value={lockAfter.value()} onChange={(after) => void setLock(user(), after)}
                  options={[{ value: "off", label: t("lock.off") }, ...LOCK_AFTER.map((count) => ({ value: String(count), label: t("lock.after", { count }) }))]} />
              </Row>
            )}
          </If>
          <Row title={t("settings.theme")} last>
            <Segmented iconOnly label={t("settings.theme")} value={props.appearance.value()} onChange={props.appearance.set} options={[
              { value: "system", label: t("settings.system"), icon: icons.monitor },
              { value: "light", label: t("settings.light"), icon: icons.sun },
              { value: "dark", label: t("settings.dark"), icon: icons.moon },
            ]} />
          </Row>
        </Section>
        <Section title={t("settings.data")}>
          <If when={store.saveFile}>
            <Row title={t("settings.exportAll")} description={t("settings.exportAllAbout")}>
              <Button label={t("common.export")} icon={icons.download} disabled={empty()} onPress={() => void exportAll(store)} />
            </Row>
          </If>
          <If when={store.unsent.lasting() === false}>
            <Row wrap title={t("drafts.title")} description={store.unsent.startOver() ? t("drafts.keyLost") : t("drafts.unkept")}>
              <If when={store.unsent.startOver()}><Button label={t("drafts.again")} onPress={() => void keepDraftsAgain(store)} /></If>
            </Row>
          </If>
          <Row title={t("auto.title")} description={next() ? `${t("auto.about")} ${t("auto.next", next()!)}` : t("auto.about")}>
            <Select compact label={t("auto.title")} value={String(days() ?? "")} onChange={(value) => void setAutoDelete(store, Number(value) || undefined)}
              options={[{ value: "", label: t("auto.never") }, ...choices().map((count) => ({ value: String(count), label: t("auto.days", { count }) }))]} />
          </Row>
          <Row title={t("archive.title")} description={store.archived().length ? t("archive.count", { count: store.archived().length }) : t("archive.none")}>
            <Button label={t("common.open")} accessibilityLabel={t("archive.title")} disabled={!store.archived().length} onPress={props.onArchive} />
          </Row>
          <Row title={t("bin.title")} description={store.bin().length ? t("bin.count", { count: store.bin().length }) : t("bin.none")}>
            <Button label={t("common.open")} disabled={!store.bin().length} onPress={props.onBin} />
          </Row>
          <Row title={t("settings.deleteAll")} description={t("settings.deleteAllAbout")} last>
            <Button variant="danger" label={t("common.delete")} disabled={empty()} onPress={() => void binAll(store)} />
          </Row>
        </Section>
      </View>
    </Sheet>
  );
}

function Row(props: { title: string; description?: string; mark?: JSX.Element; last?: boolean; /** Puts a long button below the text where both do not fit. */ wrap?: boolean; children?: JSX.Element }) {
  return (
    <View class="min-h-(--height-row) flex-row items-center gap-3 px-4 py-2.5" classList={{ "border-b border-border": !props.last, "flex-wrap": Boolean(props.wrap) }}>
      {props.mark}
      <View class="min-w-0 flex-1 gap-0.5" classList={{ "basis-48": Boolean(props.wrap) }}>
        <Text class="text-sm font-medium text-foreground">{props.title}</Text>
        <If when={props.description}><Text class="text-xs leading-4 text-muted-foreground">{props.description}</Text></If>
      </View>
      {props.children}
    </View>
  );
}
