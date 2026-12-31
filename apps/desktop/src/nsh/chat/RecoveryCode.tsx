// The recovery code: shown at the first start, or offered later when a passkey made the key.
import { effect, lifecycle, type Signal, signal, Storage, Text, View } from "nsh";
import { Button, icons, Section, Sheet } from "../ui";
import { confirmed } from "../ui/alert";
import { isMobileApp } from "../ui/platform";
import { notify } from "../ui/Notifications";
import { copySecret } from "./clipboard";
import { t } from "./i18n";
import type { SaveFile } from "./save-file";
import type { ChatHost } from "./store";
import { SettingRow } from "./SettingRow";
import type { VaultStore } from "./vault-store";
import { VaultError } from "./VaultError";

const WEEK = 7 * 86_400_000;
/** The chats it was offered for last, and when. */
export const CODE_OFFERED = "chat.codeOffered";

/** `kept`: the code was copied or saved as a file. Until then copying it is the main thing to do. */
export function CodeBox(props: { code: string; kept: Signal<boolean> } & Pick<ChatHost, "saveFile" | "copySecret">) {
  const copy = async () => {
    if (!await copySecret(props.code, props.copySecret)) return;
    props.kept.set(true);
    notify(t("common.copied"));
  };
  const save = async (saveFile: SaveFile) => {
    try {
      await saveFile("phala-recovery-code.txt", `${props.code}\n`);
      props.kept.set(true);
    } catch {
      notify(t("export.failed"), "danger");
    }
  };
  /** Left out of the picture that a phone keeps for its app switcher. */
  const hidden = () => isMobileApp && lifecycle() !== "active";
  const shown = () => hidden() ? props.code.replace(/[^-]/g, "•") : props.code;
  return (
    <View class="gap-3">
      <View class="items-center rounded-(--radius-group) border border-border bg-card px-3 py-4">
        <Text accessibilityLabel={t("common.pair", { name: t("vault.codeLabel"), value: shown() })} class="select-text text-center font-mono text-base leading-6 text-foreground">{shown()}</Text>
      </View>
      <View class="flex-row justify-center gap-2">
        <Button size="md" variant={props.kept() ? "outline" : "primary"} label={t("vault.copy")} icon={icons.copy} onPress={() => void copy()} />
        <If when={props.saveFile}>{(saveFile) => <Button size="md" label={t("vault.saveFile")} icon={icons.download} onPress={() => void save(saveFile())} />}</If>
      </View>
    </View>
  );
}

/** Ends the step of the code. Who has only paper says so, and that is not the main way. */
export const codeDone = (kept: boolean) => t(kept ? "vault.codeSaved" : "vault.codeWritten");

const open = (vault: VaultStore) => {
  const state = vault.state();
  return state.state === "open" ? state : undefined;
};

export function RecoveryCodeSheet(props: Pick<ChatHost, "saveFile" | "copySecret"> & { vault: VaultStore; onClose: () => void }) {
  const { vault } = props;
  const code = () => open(vault)?.code;
  const kept = signal(false);
  const later = () => { vault.back(); props.onClose(); };
  /** The code shown takes the place of another. */
  const replaces = () => Boolean(code()) && !open(vault)?.codeMissing;
  effect(() => { if (!open(vault)?.codeMissing && !code()) props.onClose(); });
  // Right after the passkey was made nothing more is asked for, so the code is there at once.
  effect(() => { if (!vault.busy() && open(vault)?.codeMissing && !code() && vault.codeAtHand()) void vault.offerCode(); });
  return (
    <Sheet open title={t("vault.code")} onClose={later} footer={<>
      <Button size="md" variant="ghost" label={t(replaces() ? "common.cancel" : "vault.later")} disabled={vault.busy()} onPress={later} />
      <Button size="md" variant={code() && !kept() ? "outline" : "primary"} label={code() ? codeDone(kept()) : t("vault.showCode")} loading={vault.busy()} onPress={() => void (code() ? vault.codeSaved() : vault.offerCode())} />
    </>}>
      <View class="gap-4">
        <Text class="text-sm leading-5 text-muted-foreground">{t(replaces() ? "vault.codeNew" : code() ? "vault.codeSpare" : "vault.codeOffer")}</Text>
        <If when={code()}>{(shown) => <CodeBox code={shown()} kept={kept} saveFile={props.saveFile} copySecret={props.copySecret} />}</If>
        <VaultError vault={vault} />
      </View>
    </Sheet>
  );
}

/** In the settings: to save the code while there is none, or to replace it. */
export function CodeSettings(props: { vault: VaultStore; onShow: () => void }) {
  const { vault } = props;
  const missing = () => open(vault)?.codeMissing;
  const replace = async () => {
    if (!await confirmed({ title: t("vault.replaceTitle"), description: t("vault.replaceAbout"), confirm: t("vault.replaceConfirm"), cancel: t("common.cancel") })) return;
    vault.replaceCode();
    props.onShow();
  };
  return (
    // While the service cannot be reached there are no sets, and nothing to change.
    <If when={open(vault)?.vaults.length}>
      <Section title={t("vault.codeLabel")}>
        <SettingRow wrap last title={t(missing() ? "vault.codeMissing" : "vault.codeThere")} description={t(missing() ? "vault.codeOffer" : "vault.codeLost")}>
          <Button label={t(missing() ? "vault.code" : "vault.replace")} disabled={vault.busy()} onPress={() => missing() ? props.onShow() : void replace()} />
        </SettingRow>
      </Section>
    </If>
  );
}

/** Once at the first chance, and once more when the chats are a week old. */
export function isDue(last: string | null, { id, createdOn }: { id: string; createdOn: string }, now: number): boolean {
  const [chats, at] = last?.split(" ") ?? [];
  const reminder = Date.parse(createdOn) + WEEK;
  return chats !== id || (Number(at) < reminder && now >= reminder);
}

/** Calls `offer` when it is time to. */
export function offerCodeInTime(vault: VaultStore, offer: () => void) {
  let asked = false;
  effect(() => {
    const state = open(vault);
    const set = state?.codeMissing && state.vaults.find(({ current }) => current);
    if (!set || asked) return;
    asked = true;
    void Storage.getItem(CODE_OFFERED).catch(() => null).then((last) => {
      if (!isDue(last, set, Date.now()) || !open(vault)?.codeMissing) return;
      offer();
      return Storage.setItem(CODE_OFFERED, `${set.id} ${Date.now()}`);
    }).catch(() => {});
  });
}
