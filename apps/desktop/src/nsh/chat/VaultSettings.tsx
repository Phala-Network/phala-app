// The settings' part about the sets of chats at the service, and what the unlock page shares with it.
import { effect, Text, View } from "nsh";
import { Button, Section } from "../ui";
import { choose, confirmed } from "../ui/alert";
import { t } from "./i18n";
import { SettingRow } from "./SettingRow";
import type { ChatSet, VaultStore } from "./vault-store";

/** The service counts days in UTC. */
const dayOf = (day: string) => new Date(day).toLocaleDateString(t("language.tag"), { year: "numeric", month: "long", day: "numeric", timeZone: "UTC" });

export function VaultError(props: { vault: VaultStore }) {
  return <If when={props.vault.error()}>{(error) => <Text role="alert" class="text-center text-sm text-destructive">{t(`vault.error.${error()}`)}</Text>}</If>;
}

export function ChatSetRow(props: { vault: VaultStore; set: ChatSet; last: boolean }) {
  const remove = async () => {
    const { id, current } = props.set;
    const cancel = t("common.cancel");
    if (current) {
      if (await confirmed({ title: t("vault.deleteTitle"), description: t("vault.deleteAbout"), confirm: t("vault.deleteConfirm"), cancel })) void props.vault.deleteAll();
    } else if (await confirmed({ title: t("vault.askTitle"), description: t("vault.askAbout"), confirm: t("common.delete"), cancel })) void props.vault.askDeletion(id);
  };
  const title = () => t("vault.made", { date: dayOf(props.set.createdOn) });
  const about = () => props.set.deletesOn ? t("vault.deletes", { date: dayOf(props.set.deletesOn) }) : t("vault.used", { date: dayOf(props.set.usedOn) });
  return (
    <SettingRow title={title()} description={props.set.current ? `${t("vault.current")} · ${about()}` : about()} last={props.last}>
      <If when={!props.set.deletesOn}>
        <Button variant="danger" label={t("common.delete")} accessibilityLabel={`${t("common.delete")}: ${title()}`} disabled={props.vault.busy()} onPress={() => void remove()} />
      </If>
    </SettingRow>
  );
}

export function VaultSettings(props: { vault: VaultStore }) {
  const sets = () => {
    const state = props.vault.state();
    return state.state === "open" ? state.vaults : [];
  };
  return (
    <View class="gap-2">
      <Section title={t("vault.saved")}>
        <Each of={sets()} key={({ id }) => id}>
          {(set, index) => <ChatSetRow vault={props.vault} set={set()} last={index() === sets().length - 1} />}
        </Each>
      </Section>
      <Text class="px-0.5 text-xs leading-4 text-muted-foreground">{t(sets().length ? "vault.others" : "vault.offline")}</Text>
      <VaultError vault={props.vault} />
    </View>
  );
}

/** Says once that somebody had asked to delete the chats that are open now. */
export function tellDeletionStopped(vault: VaultStore) {
  let told = false;
  effect(() => {
    const state = vault.state();
    if (told || state.state !== "open" || !state.deletionStopped) return;
    told = true;
    void choose({ title: t("vault.stoppedTitle"), description: t("vault.stoppedAbout"), cancel: t("common.ok"), answers: [] });
  });
}
