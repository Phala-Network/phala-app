// The settings' part about the sets of chats at the service, and what the unlock page shares with it.
import { effect, View } from "nsh";
import { formatCalendarDate } from "../../shared/lib/intl";
import { Button, Muted, Section } from "../ui";
import { choose, confirmed } from "../ui/alert";
import { t } from "./i18n";
import { SettingRow } from "./SettingRow";
import type { ChatSet, VaultStore } from "./vault-store";
import { VaultError } from "./VaultError";
import { wayBack } from "./way-back";

/** The service counts days in UTC. */
const dayOf = (day: string) => formatCalendarDate(Date.parse(day));

export const madeOn = ({ createdOn }: ChatSet) => t("vault.made", { date: dayOf(createdOn) });
export const lastDay = ({ deletesOn, usedOn }: ChatSet) => deletesOn ? t("vault.deletes", { date: dayOf(deletesOn) }) : t("vault.used", { date: dayOf(usedOn) });

/** All the user's chats at the service, each set with a way to delete it. */
export function ChatSets(props: { vault: VaultStore; sets: readonly ChatSet[]; /** Comes before the open ones are deleted. They stay when it rejects. */ onDelete?: () => Promise<void> }) {
  const { vault } = props;
  const remove = async ({ id, current }: ChatSet) => {
    const cancel = t("common.cancel");
    if (current) {
      if (await confirmed({ title: t("vault.deleteTitle"), description: t("vault.deleteAbout"), note: wayBack("vault"), confirm: t("vault.deleteConfirm"), cancel })) void vault.deleteAll(async () => props.onDelete?.());
    } else if (await confirmed({ title: t("vault.askTitle"), description: t("vault.askAbout"), confirm: t("common.delete"), cancel })) void vault.askDeletion(id);
  };
  const removal = ({ current }: ChatSet) => t(current ? "vault.deleteConfirm" : "common.delete");
  return (
    <Section title={t("vault.saved")}>
      <Each of={props.sets} key={({ id }) => id}>
        {(set, index) => (
          <SettingRow title={madeOn(set())} description={set().current ? `${t("vault.current")} · ${lastDay(set())}\n${t("vault.everything")}` : lastDay(set())} last={index() === props.sets.length - 1}>
            <If when={!set().deletesOn}>
              <Button variant="danger" label={removal(set())} accessibilityLabel={t("common.pair", { name: removal(set()), value: madeOn(set()) })} disabled={vault.busy()} onPress={() => void remove(set())} />
            </If>
          </SettingRow>
        )}
      </Each>
    </Section>
  );
}

/** The chats that the service keeps. */
export function VaultSettings(props: { vault: VaultStore; onDelete: () => Promise<void> }) {
  const sets = () => {
    const state = props.vault.state();
    return state.state === "open" ? state.vaults : [];
  };
  return (
    <View class="gap-2">
      <ChatSets vault={props.vault} sets={sets()} onDelete={props.onDelete} />
      <Muted text={t(sets().length ? "vault.others" : "vault.offline")} />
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
