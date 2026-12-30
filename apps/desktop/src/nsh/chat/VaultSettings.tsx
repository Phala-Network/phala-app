// The settings' part about the sets of chats at the service, and what the unlock page shares with it.
import { effect, Text, View } from "nsh";
import { Button, Section } from "../ui";
import { choose, confirmed } from "../ui/alert";
import { t } from "./i18n";
import { SettingRow } from "./SettingRow";
import { CodeSettings } from "./RecoveryCode";
import type { ChatSet, VaultStore } from "./vault-store";
import { VaultError } from "./VaultError";

/** The service counts days in UTC. */
const dayOf = (day: string) => new Date(day).toLocaleDateString(t("language.tag"), { year: "numeric", month: "short", day: "numeric", timeZone: "UTC" });

export const madeOn = ({ createdOn }: ChatSet) => t("vault.made", { date: dayOf(createdOn) });
export const lastDay = ({ deletesOn, usedOn }: ChatSet) => deletesOn ? t("vault.deletes", { date: dayOf(deletesOn) }) : t("vault.used", { date: dayOf(usedOn) });

/** All the user's chats at the service, each set with a way to delete it. */
export function ChatSets(props: { vault: VaultStore; sets: readonly ChatSet[]; /** The open ones were deleted. */ onDeleted?: () => void }) {
  const { vault } = props;
  const remove = async ({ id, current }: ChatSet) => {
    const cancel = t("common.cancel");
    if (current) {
      if (await confirmed({ title: t("vault.deleteTitle"), description: `${t("vault.deleteAbout")} ${t("delete.how")}`, confirm: t("vault.deleteConfirm"), cancel })) void vault.deleteAll(() => props.onDeleted?.());
    } else if (await confirmed({ title: t("vault.askTitle"), description: `${t("vault.askAbout")} ${t("delete.how")}`, confirm: t("common.delete"), cancel })) void vault.askDeletion(id);
  };
  return (
    <Section title={t("vault.saved")}>
      <Each of={props.sets} key={({ id }) => id}>
        {(set, index) => (
          <SettingRow title={madeOn(set())} description={set().current ? `${t("vault.current")} · ${lastDay(set())}` : lastDay(set())} last={index() === props.sets.length - 1}>
            <If when={!set().deletesOn}>
              <Button variant="danger" label={t("common.delete")} accessibilityLabel={`${t("common.delete")}: ${madeOn(set())}`} disabled={vault.busy()} onPress={() => void remove(set())} />
            </If>
          </SettingRow>
        )}
      </Each>
    </Section>
  );
}

export function VaultSettings(props: { vault: VaultStore; onSaveCode: () => void; onDeleted: () => void }) {
  const sets = () => {
    const state = props.vault.state();
    return state.state === "open" ? state.vaults : [];
  };
  return <>
    <CodeSettings vault={props.vault} onShow={props.onSaveCode} />
    <View class="gap-2">
      <ChatSets vault={props.vault} sets={sets()} onDeleted={props.onDeleted} />
      <Text class="px-0.5 text-xs leading-4 text-muted-foreground">{t(sets().length ? "vault.others" : "vault.offline")}</Text>
      <VaultError vault={props.vault} />
    </View>
  </>;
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
