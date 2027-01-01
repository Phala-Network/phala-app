// The recovery code: shown at the first start, or offered after an answer when a passkey made the key.
import { batch, effect, lifecycle, platform, type Signal, signal, Storage, Text, View } from "nsh";
import { formatDay } from "../../shared/lib/intl";
import { Button, icons, Section, Sheet } from "../ui";
import { confirmed } from "../ui/alert";
import { isMobileApp } from "../ui/platform";
import { notify } from "../ui/Notifications";
import { copySecret } from "./clipboard";
import { sentences, t } from "./i18n";
import type { SaveFile } from "./save-file";
import type { ChatHost, ChatStore } from "./store";
import { SettingRow } from "./SettingRow";
import type { VaultStore } from "./vault-store";
import { VaultError } from "./VaultError";

const WEEK = 7 * 86_400_000;
/** The chats it was offered for last, and when. */
export const CODE_OFFERED = "chat.codeOffered";

/** How the code was kept, if it was. */
export type Kept = "copied" | "file" | undefined;

/** Until the code is kept, copying it is the main thing to do. */
export function CodeBox(props: { code: string; kept: Signal<Kept> } & Pick<ChatHost, "saveFile" | "copySecret">) {
  const copy = async () => {
    if (!await copySecret(props.code, props.copySecret)) return;
    props.kept.set("copied");
    notify(t("common.copied"));
  };
  const save = async (saveFile: SaveFile) => {
    try {
      await saveFile("phala-recovery-code.txt", `${props.code}\n`);
      if (!props.kept()) props.kept.set("file");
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

/** Ends the step of the code. Who has only paper says so, and that is not the main way. The apps do not learn whether the file was saved or the user gave up, so there the user says it. */
export const codeDone = (kept: Kept) => t(!kept ? "vault.codeWritten" : kept === "file" && platform.os !== "web" ? "vault.codeFiled" : "vault.codeSaved");

const open = (vault: VaultStore) => {
  const state = vault.state();
  return state.state === "open" ? state : undefined;
};

export function RecoveryCodeSheet(props: Pick<ChatHost, "saveFile" | "copySecret"> & { vault: VaultStore; /** Put off, and not only closed. */ onLater?: () => void; onClose: () => void }) {
  const { vault } = props;
  const code = () => open(vault)?.code;
  const kept = signal<Kept>(undefined);
  const close = () => { vault.back(); props.onClose(); };
  /** The code shown takes the place of passkeys that do not work. */
  const instead = signal(false);
  /** The code shown takes the place of another. */
  const replaces = () => Boolean(code()) && !open(vault)?.codeMissing;
  const cancels = () => replaces() || instead();
  /** Not when the service gave no answer: that says nothing of the passkey, and all others would stop working. */
  const passkeyFails = () => !code() && ["passkeyRefused", "noPasskey", "passkeyUnfit"].includes(vault.error() ?? "");
  const makeInstead = async () => {
    // A code that another device saved meanwhile would stop working too, and is the better way.
    await vault.readWays();
    if (vault.error() === "failed" || !open(vault)?.codeMissing) return;
    const description = sentences(t("vault.insteadAbout"), vault.canPasskey() && t("vault.insteadPasskey"));
    if (!await confirmed({ title: t("vault.insteadTitle"), description, confirm: t("vault.replaceConfirm"), cancel: t("common.cancel") })) return;
    if (!open(vault)?.codeMissing) return;
    batch(() => { vault.error.set(undefined); instead.set(true); vault.replaceCode(); });
  };
  effect(() => { if (!open(vault)?.codeMissing && !code()) props.onClose(); });
  return (
    <Sheet open title={t("vault.code")} onClose={close} footer={<>
      <Button size="md" variant="ghost" label={t(cancels() ? "common.cancel" : "vault.later")} disabled={vault.busy()} onPress={() => { if (!cancels()) props.onLater?.(); close(); }} />
      <Button size="md" variant={code() && !kept() ? "outline" : "primary"} label={code() ? codeDone(kept()) : t("vault.showCode")} loading={vault.busy()} onPress={() => void (code() ? vault.codeSaved() : vault.offerCode())} />
    </>}>
      <View class="gap-4">
        <Text class="text-sm leading-5 text-muted-foreground">{t(instead() ? "vault.codeInstead" : replaces() ? "vault.codeNew" : code() ? "vault.codeSpare" : "vault.codeOffer")}</Text>
        <If when={code()}>{(shown) => <CodeBox code={shown()} kept={kept} saveFile={props.saveFile} copySecret={props.copySecret} />}</If>
        <VaultError vault={vault} />
        <If when={passkeyFails()}><View class="items-center"><Button size="md" label={t("vault.passkeyFails")} disabled={vault.busy()} onPress={() => void makeInstead()} /></View></If>
      </View>
    </Sheet>
  );
}

/** In the settings: to save the code while there is none, or to replace it. */
export function CodeSettings(props: { vault: VaultStore; onShow: () => void }) {
  const { vault } = props;
  const missing = () => open(vault)?.codeMissing;
  /** So that a code that somebody else made on this device is noticed. */
  const madeAt = () => open(vault)?.vaults.find(({ current }) => current)?.codeMadeAt;
  const replace = async () => {
    if (!await confirmed({ title: t("vault.replaceTitle"), description: t("vault.replaceAbout"), confirm: t("vault.replaceConfirm"), cancel: t("common.cancel") })) return;
    vault.replaceCode();
    props.onShow();
  };
  return (
    // While the service cannot be reached there are no sets, and nothing to change.
    <If when={open(vault)?.vaults.length}>
      <Section title={t("vault.codeLabel")}>
        <SettingRow last title={missing() ? t("vault.codeMissing") : madeAt() ? t("vault.codeThereOn", { date: formatDay(madeAt()!) }) : t("vault.codeThere")} description={t(missing() ? "vault.codeOffer" : "vault.codeLost")}>
          <Button label={t(missing() ? "vault.code" : "vault.replace")} disabled={vault.busy()} onPress={() => missing() ? props.onShow() : void replace()} />
        </SettingRow>
      </Section>
    </If>
  );
}

/** Once after an answer, when there is something to lose, and once more when the chats are a week old. */
export function isDue(last: string | null, { id, createdOn }: { id: string; createdOn: string }, now: number, answered: boolean): boolean {
  const [chats, at] = last?.split(" ") ?? [];
  const reminder = Date.parse(createdOn) + WEEK;
  return chats === id ? Number(at) < reminder && now >= reminder : answered || now >= reminder;
}

/** Whether an answer in a chat that is kept was written to its end while this page was there. */
function answeredHere(store: Pick<ChatStore, "messages" | "selected">): () => boolean {
  const answered = signal(false);
  let writing: string | undefined;
  effect(() => {
    const reply = store.messages().at(-1);
    if (reply?.role !== "assistant" || store.selected().temporary) return;
    if (reply.status === "streaming") writing = reply.id;
    else if (reply.id === writing && reply.status === "done" && !reply.truncated) answered.set(true);
  });
  return answered;
}

/** Whether to offer the code above the message field, until it is saved or put off. `openSheet` shows the sheet of the code. */
export function createCodeOffer(vault: VaultStore, store: Pick<ChatStore, "messages" | "selected">, openSheet: () => void) {
  const answered = answeredHere(store);
  /** When it was put off last. Not known until it is read. */
  const last = signal<string | null | undefined>(undefined);
  void Storage.getItem(CODE_OFFERED).catch(() => null).then(last.set);
  const missing = () => {
    const state = open(vault);
    return state?.codeMissing ? state.vaults.find(({ current }) => current) : undefined;
  };
  return {
    due: () => {
      const chats = missing(), before = last();
      return Boolean(chats && before !== undefined && isDue(before, chats, Date.now(), answered()));
    },
    /** Asks for the code at once. The sheet says what it is for, and is there when the passkey does not work. This alone answers nothing. */
    show() { openSheet(); void vault.offerCode(); },
    later() {
      const chats = missing();
      if (!chats) return;
      const now = `${chats.id} ${Date.now()}`;
      last.set(now);
      void Storage.setItem(CODE_OFFERED, now).catch(() => {});
    },
  };
}
