import { signal, Text, View, type JSX } from "nsh";
import { Input } from "nsh/base";
import { SERVICE_PROVIDERS } from "../../shared/contracts";
import { Button, icons, Section, Segmented, Select, Sheet } from "../ui";
import { type Account, type AccountStore, allowance } from "./account-store";
import { AccountAvatar } from "./Account";
import { binAll, exportAll, keepDraftsAgain } from "./dialogs";
import { chooseLanguage, language, LANGUAGES, t } from "./i18n";
import type { ChatStore } from "./store";

export type Appearance = "system" | "light" | "dark";

/** The app's look, which the host app keeps. */
export interface AppearanceSetting {
  value: () => Appearance;
  set: (value: Appearance) => void;
}

const MAX_INSTRUCTIONS = 4000;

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
              <Select compact label={t("settings.language")} value={language()} options={LANGUAGES.map(({ value, name }) => ({ value, label: name ?? t("settings.system") }))} onChange={chooseLanguage} />
            </View>
          </Row>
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
