// Between the sign-in and the chats: making the key to them, or getting it onto this device.
import { Scroll, signal, Text, View, type JSX } from "nsh";
import { Button, Disclosure, Field, Icon, icons, type IconSource, Value } from "../ui";
import { notify } from "../ui/Notifications";
import type { AccountStore } from "./account-store";
import { copyItem } from "./clipboard";
import { t } from "./i18n";
import { downloadFile, type SaveFile } from "./save-file";
import type { VaultState, VaultStore } from "./vault-store";
import { ChatSets, lastDay, madeOn, VaultError } from "./VaultSettings";

type Shown<State extends VaultState["state"]> = Extract<VaultState, { state: State }>;

/** For every state of the store, until the chats are open and no passkey is offered any more. */
export function VaultPage(props: { vault: VaultStore; accounts: AccountStore; saveFile?: SaveFile; corner?: JSX.Element }) {
  const { vault } = props;
  const is = <State extends VaultState["state"]>(name: State) => {
    const state = vault.state();
    return state.state === name ? state as Shown<State> : undefined;
  };
  const retry = (label: string) => <Button wide size="md" variant="primary" label={label} icon={icons.rotateCw} onPress={vault.retry} />;
  return (
    <View class="flex-1 bg-background pt-[env(safe-area-inset-top)]">
      <View class="h-12 flex-row items-center justify-end px-2">{props.corner}</View>
      <Scroll class="min-h-0 flex-1" contentClass="min-h-full justify-center">
        <View class="w-full max-w-sm items-center gap-6 self-center px-4 pb-16 pt-4">
          <If when={is("checking")}>
            <View role="status" class="flex-row items-center gap-2">
              <View class="animate-spin motion-reduce:animate-none"><Icon source={icons.loaderCircle} muted /></View>
              <Text class="text-sm text-muted-foreground">{t("vault.checking")}</Text>
            </View>
          </If>
          <If when={is("unreachable")}>
            <Step icon={icons.wifiOff} title={t("channel.unreachable.title")} text={t("channel.unreachable.text")}>{retry(t("common.tryAgain"))}</Step>
          </If>
          <If when={is("failed")}>
            {(state) => (
              <Step icon={icons.shieldX} title={t("reply.failed.title")} text={t(`vault.failed.${state().check ?? "other"}`)}>
                {retry(t("composer.checkAgain"))}
                <Disclosure label={t("vault.details")}><Value mono text={state().detail} /></Disclosure>
              </Step>
            )}
          </If>
          <If when={is("tampered")}><Step icon={icons.shieldX} title={t("vault.tampered")} text={t("vault.tamperedText")} /></If>
          <If when={is("new")}>
            <Step icon={icons.lock} title={t("vault.new")} text={t("vault.newText")}>
              <Button wide size="md" variant="primary" label={t("vault.create")} onPress={vault.create} />
              <VaultError vault={vault} />
            </Step>
          </If>
          <If when={is("saveCode")}>{(state) => <SaveCode vault={vault} code={state().code} saveFile={props.saveFile ?? downloadFile} />}</If>
          <If when={is("locked")}>{(state) => <Locked vault={vault} state={state()} />}</If>
          <If when={is("open")}>
            <Step icon={icons.lockOpen} title={t("vault.passkey")} text={t("vault.passkeyText")}>
              <Button wide size="md" variant="primary" label={t("vault.addPasskey")} loading={vault.busy()} onPress={() => void vault.addPasskey()} />
              <Button wide size="md" variant="ghost" label={t("vault.skipPasskey")} disabled={vault.busy()} onPress={vault.skipPasskey} />
              <VaultError vault={vault} />
            </Step>
          </If>
          <If when={!is("saveCode") && !is("open") ? props.accounts.account() : undefined}>
            {(account) => (
              <View class="max-w-full items-center gap-1">
                <Text class="max-w-full truncate text-xs text-muted-foreground">{t("vault.signedIn", { name: account().email ?? account().name })}</Text>
                <Button variant="ghost" label={t("common.signOut")} onPress={() => void props.accounts.signOut()} />
              </View>
            )}
          </If>
        </View>
      </Scroll>
    </View>
  );
}

function Step(props: { icon: IconSource; title: string; text: string; children?: JSX.Element }) {
  return (
    <View class="w-full items-center gap-6">
      <View class="size-12 items-center justify-center rounded-full bg-muted"><Icon source={props.icon} size={22} /></View>
      <View class="items-center gap-2">
        <Text role="header" class="text-center text-xl font-semibold text-foreground">{props.title}</Text>
        <Text class="text-pretty text-center text-sm leading-5 text-muted-foreground">{props.text}</Text>
      </View>
      <View class="w-full gap-3">{props.children}</View>
    </View>
  );
}

function SaveCode(props: { vault: VaultStore; code: string; saveFile?: SaveFile }) {
  const { vault } = props;
  const copy = async () => { if (await copyItem({ text: props.code })) notify(t("common.copied")); };
  const save = async () => {
    try {
      await props.saveFile?.("phala-recovery-code.txt", `${props.code}\n`);
    } catch {
      notify(t("export.failed"), "danger");
    }
  };
  return (
    <Step icon={icons.lock} title={t("vault.code")} text={t("vault.codeText")}>
      <View class="items-center rounded-(--radius-group) border border-border bg-card px-3 py-4">
        <Text accessibilityLabel={`${t("vault.codeLabel")}: ${props.code}`} class="select-text text-center font-mono text-base leading-6 text-foreground">{props.code}</Text>
      </View>
      <View class="flex-row justify-center gap-2">
        <Button size="md" label={t("vault.copy")} icon={icons.copy} onPress={() => void copy()} />
        <If when={props.saveFile}><Button size="md" label={t("vault.saveFile")} icon={icons.download} onPress={() => void save()} /></If>
      </View>
      <Button wide size="md" variant="primary" label={t("vault.codeSaved")} loading={vault.busy()} onPress={() => void vault.codeSaved()} />
      <Button wide size="md" variant="ghost" label={t("vault.back")} disabled={vault.busy()} onPress={vault.back} />
      <VaultError vault={vault} />
    </Step>
  );
}

function Locked(props: { vault: VaultStore; state: Shown<"locked"> }) {
  const { vault } = props;
  const code = signal("");
  /** The user has neither the code nor the passkey. */
  const lost = signal(false);
  const unlock = () => { if (code().trim()) void vault.unlockWithCode(code()); };
  return (
    <If when={!lost()} else={
      <Step icon={icons.lock} title={t("vault.lost")} text={t("vault.lostText")}>
        <Button wide size="md" variant="primary" label={t("vault.startNew")} disabled={vault.busy()} onPress={vault.startNew} />
        <Button wide size="md" variant="ghost" label={t("vault.back")} disabled={vault.busy()} onPress={() => lost.set(false)} />
        {/* The others are about the way in, and were said there. */}
        <If when={vault.error() === "failed"}><VaultError vault={vault} /></If>
        <View class="pt-3"><ChatSets vault={vault} sets={props.state.vaults} /></View>
      </Step>
    }>
      <Step icon={icons.lock} title={t("vault.locked")} text={t(vault.hasPasskey() ? "vault.lockedPasskey" : "vault.lockedCode")}>
        <If when={vault.hasPasskey()}>
          <Button wide size="md" variant="primary" label={t("vault.usePasskey")} disabled={vault.busy()} onPress={() => void vault.unlockWithPasskey()} />
        </If>
        <Field label={t("vault.codeLabel")} value={code()} onChange={code.set} onSubmit={unlock} disabled={vault.busy()} />
        <Button wide size="md" variant={vault.hasPasskey() ? "outline" : "primary"} label={t("vault.unlock")} loading={vault.busy() && Boolean(code())} disabled={!code().trim() || vault.busy()} onPress={unlock} />
        <VaultError vault={vault} />
        <Button wide size="md" variant="ghost" label={t("vault.cannot")} disabled={vault.busy()} onPress={() => lost.set(true)} />
        <View class="gap-1">
          <Each of={props.state.vaults} key={({ id }) => id}>
            {(set) => <Text class="text-center text-xs leading-4 text-muted-foreground">{`${madeOn(set())} · ${lastDay(set())}`}</Text>}
          </Each>
        </View>
      </Step>
    </If>
  );
}
