import { signal, View } from "nsh";
import type { JSX } from "nsh";
import { api, applyState, isWeb, notify, state } from "../session";
import { Button, SheetContent, Field } from "../ui";
import { DEFAULT_WEB_UI_CONFIG, WEB_UI_PASSWORD_MIN_LENGTH, type WebUiConfig, type WebUiStatus } from "../../shared/contracts";
import { AuthoredError } from "../../shared/lib/error-message";
import { listenerDraft, localAddressKind } from "../../shared/lib/local-api-config";
import { Code, confirm, failure, Notice, SectionTitle, operation, Row, Toggle } from "./controls";
import { ListenerFields, listenerAddress, listenerChanged, listenerForm, portToSave } from "./Listener";
import { serviceReason, t } from "../i18n";

const WEB_UI_MIN_PORT = 1;

/** The saved settings behind a status, without listener results. */
function webUiConfig({ enabled, listenAddress, allowNetworkAccess, port, clientHost }: WebUiStatus): WebUiConfig {
  return { enabled, listenAddress, allowNetworkAccess, port, clientHost };
}

function sameConfig(left: WebUiConfig, right: WebUiConfig): boolean {
  return left.enabled === right.enabled && left.listenAddress === right.listenAddress
    && left.port === right.port && (left.clientHost ?? "") === (right.clientHost ?? "");
}

/** One scannable line for the listener, as the original Settings row. */
export function webUiSummary(status: WebUiStatus): string {
  if (!status.enabled) return t("webUi.off");
  if (!status.url) return status.error ? serviceReason(status.error, status.errorCode) : t("overview.starting");
  const network = localAddressKind(status.listenAddress) !== "loopback";
  return `${listenerAddress(status.listenAddress, status.port)} · ${network ? t("webUi.network") : t("webUi.local")}`;
}

/**
 * The service-hosted browser UI. Browsers never see the password; the
 * desktop app and the CLI manage it.
 */
export function WebUi(props: { onClose: () => void }): JSX.Element {
  const draft = listenerForm(() => webUiConfig(state().webUi));
  /** The saved password; `null` while only an earlier version's hash is kept. */
  const savedPassword = signal<string | null | undefined>(undefined);
  /** What the user typed; `undefined` until they edit the password. */
  const passwordDraft = signal<string | undefined>(undefined);
  const passwordShown = signal(false);
  const saving = operation();
  const passwordOps = operation();
  const busy = () => saving.busy() || passwordOps.busy();
  if (!isWeb) void api.getWebUiPassword().then((value) => savedPassword.update((current) => current === undefined ? value : current), (error: unknown) => passwordOps.error.set(failure(t("webUi.readFailed"), error)));
  const password = () => passwordDraft() ?? savedPassword() ?? "";

  const generate = () => passwordOps.run(async () => {
    if (!await confirm({ title: t("webUi.generateTitle"), message: t("webUi.generateText"), confirmLabel: t("webUi.generate"), destructive: true })) return;
    savedPassword.set(await api.rotateWebUiPassword());
    passwordDraft.set(undefined);
    passwordShown.set(true);
  });
  const copyPassword = () => passwordOps.run(async () => {
    await api.copyText(password(), true);
    notify(t("webUi.passwordCopied"));
  });
  const save = () => saving.run(async () => {
    const current = draft();
    const typed = passwordDraft();
    const port = portToSave(current, WEB_UI_MIN_PORT);
    const passwordChanged = typed !== undefined && typed !== (savedPassword() ?? "");
    if (passwordChanged && [...typed].length < WEB_UI_PASSWORD_MIN_LENGTH) {
      throw new AuthoredError(t("webUi.tooShort", { count: WEB_UI_PASSWORD_MIN_LENGTH }));
    }
    const kind = localAddressKind(current.listenAddress);
    const networkAccess = Boolean(kind && kind !== "loopback");
    const config: WebUiConfig = { ...current, port, allowNetworkAccess: networkAccess };
    const status = state().webUi;
    const configChanged = !sameConfig(config, webUiConfig(status));
    if (configChanged && networkAccess && !await confirm({
      title: t("common.allowNetwork"),
      message: t("webUi.networkText", { address: listenerAddress(current.listenAddress, port) }),
      confirmLabel: t("common.allowSave"),
      destructive: true,
    })) return;
    if (isWeb && status.enabled && !config.enabled && !await confirm({
      title: t("webUi.offTitle"),
      message: t("webUi.offText"),
      confirmLabel: t("common.turnOff"),
    })) return;
    if (passwordChanged) {
      await applyState(api.setWebUiPassword(typed));
      savedPassword.set(typed);
      passwordDraft.set(undefined);
    }
    if (configChanged) await applyState(api.saveWebUi(config));
    draft.set(listenerDraft(webUiConfig(state().webUi)));
    notify(t("webUi.saved"));
  });

  const changed = () => listenerChanged(draft(), state().webUi) || draft().enabled !== state().webUi.enabled
    || (passwordDraft() !== undefined && passwordDraft() !== (savedPassword() ?? ""));
  return <SheetContent footer={
    <>
      <Button label={t("common.useDefault")} disabled={saving.busy()} onPress={() => draft.set({ ...listenerDraft(DEFAULT_WEB_UI_CONFIG), enabled: draft().enabled })} />
      <If when={changed() || saving.busy()} else={<Button label={t("common.done")} onPress={props.onClose} />}>
        <Button label={t("common.revert")} disabled={busy()} onPress={() => { draft.set(listenerDraft(webUiConfig(state().webUi))); passwordDraft.set(undefined); saving.clear(); }} />
        <Button label={saving.busy() ? t("common.saving") : t("common.save")} variant="primary" loading={saving.busy()} disabled={busy()} onPress={() => void save()} />
      </If>
    </>
  }>
    <View>
      <Row title={t("common.status")} description={webUiSummary(state().webUi)}>
        <If when={!isWeb && Boolean(state().webUi.url)}>
          <Code text={state().webUi.url ?? ""} />
          <Button label={t("webUi.open")} onPress={() => void api.openWebUi().catch((error: unknown) => saving.error.set(failure(t("webUi.openFailed"), error)))} />
        </If>
      </Row>
      <Toggle title={t("common.webUi")} description={t("webUi.onSave")} checked={draft().enabled} disabled={saving.busy()} onToggle={() => draft.set({ ...draft(), enabled: !draft().enabled })} />
    </View>
    <SectionTitle title={t("common.listener")} />
    <ListenerFields disabled={saving.busy()} value={draft()} access="password" clientHostNote={t("webUi.hostNote")} onChange={(next) => draft.set(next)} />
    <If when={!isWeb}>
      <View class="mt-5">
        <Field disabled={busy()} label={t("shell.password")} secret={!passwordShown()} value={password()} placeholder={savedPassword() === null ? t("webUi.hidden") : t("webUi.minimum", { count: WEB_UI_PASSWORD_MIN_LENGTH })} onChange={(next) => passwordDraft.set(next)} />
        <View class="mt-2 flex-row flex-wrap justify-end gap-2">
          <Button label={passwordShown() ? t("common.hide") : t("common.show")} disabled={!password()} onPress={() => passwordShown.set(!passwordShown())} />
          <Button label={t("common.copy")} disabled={!password() || passwordOps.busy()} onPress={() => void copyPassword()} />
          <Button label={t("webUi.generate")} variant="danger" disabled={busy()} onPress={() => void generate()} />
        </View>
        <Notice text={passwordOps.error()} />
      </View>
    </If>
    <Notice text={saving.error()} />
  </SheetContent>;
}
