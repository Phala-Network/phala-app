// Between the sign-in and the chats: making the key to them, or getting it onto this device.
import { batch, effect, type InputRef, type Signal, signal, Text, View, type JSX } from "nsh";
import { Button, Disclosure, Field, Icon, icons, type IconSource, Value } from "../ui";
import type { AccountStore } from "./account-store";
import { SignInSheet } from "./Account";
import { t } from "./i18n";
import { choose } from "../ui/alert";
import { askSignOut } from "./sign-out";
import { StartPage } from "./StartPage";
import { downloadFile } from "./save-file";
import type { ChatHost } from "./store";
import { CodeBox, codeDone } from "./RecoveryCode";
import type { VaultState, VaultStore } from "./vault-store";
import { codeError, VaultError } from "./VaultError";
import { ChatSets, lastDay, madeOn } from "./VaultSettings";

type Shown<State extends VaultState["state"]> = Extract<VaultState, { state: State }>;

/** For every state of the store, until the chats are open and no passkey is offered any more. */
export function VaultPage(props: Pick<ChatHost, "saveFile" | "copySecret"> & { vault: VaultStore; accounts: AccountStore; corner?: JSX.Element }) {
  const { vault } = props;
  const is = <State extends VaultState["state"]>(name: State) => {
    const state = vault.state();
    return state.state === name ? state as Shown<State> : undefined;
  };
  const signingIn = signal(false);
  /** Kept here, as a code for new chats is shown in between. */
  const place = signal<Place>("ways");
  const retry = (label: string) => <Button wide size="md" variant="primary" label={label} icon={icons.rotateCw} onPress={vault.retry} />;
  return (
    <StartPage corner={props.corner}>
      <If when={signingIn()}>
        <SignInSheet account={props.accounts} title={t("account.again")} description={t("account.againAbout")} onClose={() => { signingIn.set(false); vault.retry(); }} />
      </If>
      <If when={is("checking")}>
        <View role="status" class="flex-row items-center gap-2">
          <View class="animate-spin motion-reduce:animate-none"><Icon source={icons.loaderCircle} muted /></View>
          <Text class="text-sm text-muted-foreground">{t("vault.checking")}</Text>
        </View>
      </If>
      <If when={is("unreachable")}>
        <Step icon={icons.wifiOff} title={t("channel.unreachable.title")} text={t("channel.unreachable.text")}>{retry(t("common.tryAgain"))}</Step>
      </If>
      <If when={is("expired")}>
        <Step icon={icons.lock} title={t("vault.expired")} text={t("account.againAbout")}>
          <Button wide size="md" variant="primary" label={t("account.again")} onPress={() => signingIn.set(true)} />
        </Step>
      </If>
      <If when={is("unsupported")}>
        <Step icon={icons.lock} title={t("error.accountUnsupported")} text={t("vault.unsupportedText")}>{retry(t("common.tryAgain"))}</Step>
      </If>
      <If when={is("failed")}>
        {(state) => (
          <Step icon={icons.shieldX} title={t("reply.failed.title")} text={t(`vault.failed.${state().check ?? "other"}`)}>
            {retry(t("composer.checkAgain"))}
            <Disclosure centered label={t("vault.details")}><Value mono text={state().detail} /></Disclosure>
          </Step>
        )}
      </If>
      <If when={is("tampered")}><Step icon={icons.shieldX} title={t("vault.tampered")} text={t("vault.tamperedText")} /></If>
      <If when={is("new")}>
        <Step icon={icons.lock} title={t("vault.new")} text={t(vault.canPasskey() ? "vault.newPasskey" : "vault.newText")}>
          <Create vault={vault} withCode={vault.create} />
          <VaultError vault={vault} />
        </Step>
      </If>
      <If when={is("saveCode")}>{(state) => <SaveCode vault={vault} code={state().code} saveFile={props.saveFile ?? downloadFile} copySecret={props.copySecret} />}</If>
      <If when={is("locked")}>{(state) => <Locked vault={vault} state={state()} place={place} />}</If>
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
            <Text class="max-w-full truncate text-sm text-muted-foreground">{t("vault.signedIn", { name: account().email ?? account().name })}</Text>
            <Button variant="ghost" label={t("common.signOut")} onPress={() => void askSignOut({ accounts: props.accounts, vault })} />
          </View>
        )}
      </If>
    </StartPage>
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

/** A new key: by a passkey where that works, else by a code. */
function Create(props: { vault: VaultStore; withCode: () => void }) {
  const { vault } = props;
  return (
    <If when={vault.canPasskey()} else={<Button wide size="md" variant="primary" label={t("vault.create")} disabled={vault.busy()} onPress={props.withCode} />}>
      <Button wide size="md" variant="primary" label={t("vault.createPasskey")} loading={vault.busy()} onPress={() => void vault.createWithPasskey()} />
      <Button wide size="md" variant="ghost" label={t("vault.createCode")} disabled={vault.busy()} onPress={props.withCode} />
    </If>
  );
}

function SaveCode(props: Pick<ChatHost, "saveFile" | "copySecret"> & { vault: VaultStore; code: string }) {
  const { vault } = props;
  const kept = signal(false);
  return (
    <Step icon={icons.lock} title={t("vault.code")} text={t("vault.codeText")}>
      <CodeBox code={props.code} kept={kept} saveFile={props.saveFile} copySecret={props.copySecret} />
      <Button wide size="md" variant={kept() ? "primary" : "outline"} label={codeDone(kept())} loading={vault.busy()} onPress={() => void vault.codeSaved()} />
      <Button wide size="md" variant="ghost" label={t("vault.back")} disabled={vault.busy()} onPress={vault.back} />
      <VaultError vault={vault} />
    </Step>
  );
}

/** Before the key to the chats of this device's copy is replaced. */
export const askLoss = () => choose({
  title: t("vault.loseTitle"), description: t("vault.loseAbout"), cancel: t("common.cancel"),
  answers: [{ id: "read" as const, label: t("vault.readCopy") }, { id: "replace" as const, label: t("vault.lose"), destructive: true }],
});

/** Where one is before chats that are locked: the ways to open them, the code to type, what is left without either, and new chats. */
type Place = "ways" | "code" | "lost" | "begin";

function Locked(props: { vault: VaultStore; state: Shown<"locked">; place: Signal<Place> }) {
  const { vault, place } = props;
  // What went wrong on one page is not about the other.
  const go = (to: Place) => batch(() => { vault.error.set(undefined); place.set(to); });
  const back = (to: Place) => <Button wide size="md" variant="ghost" label={t("vault.back")} disabled={vault.busy()} onPress={() => go(to)} />;
  const readCopy = () => (
    <If when={props.state.hasCopy}>
      <Button wide size="md" variant="outline" label={t("vault.readCopy")} disabled={vault.busy()} onPress={() => void vault.readCopy()} />
    </If>
  );
  const known = () => props.state.vaults.length > 0;
  /** What the user must have lost to have no way in here. */
  const lost = () => t(!known() ? "vault.lost" : !vault.hasPasskey() && vault.hasCode() ? "vault.lostCode" : vault.hasCode() ? "vault.lostBoth" : "vault.lostPasskey");
  const toLost = () => <Button wide size="md" variant="ghost" label={lost()} disabled={vault.busy()} onPress={() => go("lost")} />;
  /** Days tell several sets apart, and how long is left where a deletion was asked for. */
  const sets = () => props.state.vaults.length > 1 || props.state.vaults.some(({ deletesOn }) => deletesOn) ? props.state.vaults : [];
  return <>
    <If when={place() === "ways" && !known()}>
      <Step icon={icons.lock} title={t("vault.missing")} text={t("vault.missingText")}>
        <Button wide size="md" variant="primary" label={t("common.tryAgain")} icon={icons.rotateCw} onPress={vault.retry} />
        {readCopy()}
        {toLost()}
      </Step>
    </If>
    <If when={place() === "ways" && known()}>
      <Step icon={icons.lock} title={t("vault.locked")} text={t(vault.hasPasskey() ? "vault.lockedPasskey" : vault.hasCode() ? "vault.lockedCode" : "vault.lockedElsewhere")}>
        <If when={vault.hasPasskey()} else={
          <If when={vault.hasCode()} else={<Button wide size="md" variant="primary" label={t("common.tryAgain")} icon={icons.rotateCw} onPress={vault.retry} />}>
            <CodeForm vault={vault} />
          </If>
        }>
          <Button wide size="md" variant="primary" label={t("vault.usePasskey")} loading={vault.busy()} onPress={() => void vault.unlockWithPasskey()} />
          <If when={vault.hasCode()}>
            <Button wide size="md" variant="outline" label={t("vault.useCode")} disabled={vault.busy()} onPress={() => go("code")} />
          </If>
        </If>
        <VaultError vault={vault} />
        {readCopy()}
        {toLost()}
        <If when={sets().length}>
          <View class="gap-1">
            <Each of={sets()} key={({ id }) => id}>
              {(set) => <Text class="text-center text-sm leading-5 text-muted-foreground">{`${madeOn(set())} · ${lastDay(set())}`}</Text>}
            </Each>
          </View>
        </If>
      </Step>
    </If>
    <If when={place() === "code"}>
      <Step icon={icons.lock} title={t("vault.enterCode")} text={t("vault.lockedCode")}>
        <CodeForm vault={vault} />
        <VaultError vault={vault} />
        {back("ways")}
      </Step>
    </If>
    <If when={place() === "lost"}>
      <Step icon={icons.lock} title={lost()} text={[
        ...known() ? [t(vault.hasCode() ? "vault.lostWay" : "vault.lostNoCode")] : [], t(props.state.hasCopy ? "vault.lostCopy" : "vault.lostText"),
      ].join("\n\n")}>
        <Button wide size="md" variant="primary" label={t("vault.begin")} disabled={vault.busy()} onPress={() => vault.canPasskey() ? go("begin") : void vault.startNew()} />
        {back("ways")}
        <VaultError vault={vault} />
        <If when={known()}><View class="pt-6"><ChatSets vault={vault} sets={props.state.vaults} /></View></If>
      </Step>
    </If>
    <If when={place() === "begin"}>
      <Step icon={icons.lock} title={t("vault.begin")} text={t("vault.newPasskey")}>
        <Create vault={vault} withCode={vault.startNew} />
        {back("lost")}
        <VaultError vault={vault} />
      </Step>
    </If>
  </>;
}

function CodeForm(props: { vault: VaultStore }) {
  const { vault } = props;
  const code = signal("");
  let field: InputRef | undefined;
  const type = (text: string) => batch(() => { vault.error.set(undefined); code.set(text); });
  effect(() => { if (codeError(vault)) requestAnimationFrame(() => field?.focus()); });
  const unlock = () => { if (code().trim()) void vault.unlockWithCode(code()); };
  return <>
    <Field label={t("vault.codeLabel")} value={code()} mono ref={(node) => { field = node; }} error={codeError(vault)} onChange={type} onSubmit={unlock} />
    <Button wide size="md" variant="primary" label={t("vault.unlock")} loading={vault.busy()} disabled={!code().trim()} onPress={unlock} />
  </>;
}
