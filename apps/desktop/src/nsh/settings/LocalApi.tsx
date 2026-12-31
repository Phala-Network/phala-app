import { View } from "nsh";
import type { JSX } from "nsh";
import { api, applyState, notify, state } from "../session";
import { clientKeyView } from "../client-key";
import { Button, SheetContent } from "../ui";
import { DEFAULT_LOCAL_API_CONFIG } from "../../shared/contracts";
import { maskClientKey } from "../../shared/lib/format";
import { listenerDraft, localAddressKind } from "../../shared/lib/local-api-config";
import { Code, confirm, failure, Notice, SectionTitle, operation, Row } from "./controls";
import { ListenerFields, listenerAddress, listenerChanged, listenerForm, portToSave } from "./Listener";
import { serviceReason, t } from "../i18n";

const LOCAL_API_MIN_PORT = 1024;

/** The endpoint and token agents and tools use, and the listener behind them. */
export function LocalApi(props: { onClose: () => void }): JSX.Element {
  const { key: clientKey, visible, toggle, unavailable, error, rotate: rotateKey } = clientKeyView();
  const keyOps = operation();
  const draft = listenerForm(() => state().localApi);
  const saving = operation();
  const disconnected = () => state().backendConnected === false;
  const frozen = () => disconnected() || state().status === "verifying";
  const tokenHint = () => disconnected() ? t("localApi.tokenOffline")
    : unavailable() ? t("localApi.tokenLost")
    : t("localApi.tokenHint");

  const copy = (name: "endpoint" | "token", value: string | undefined, secret = false) => {
    if (!value) return;
    void api.copyText(value, secret).then(() => notify(t(`localApi.copied.${name}`)), (error: unknown) => keyOps.error.set(failure(t(`localApi.copyFailed.${name}`), error)));
  };
  const rotate = () => keyOps.run(async () => {
    if (!await confirm({
      title: t("localApi.rotateTitle"),
      message: t("localApi.rotateText"),
      confirmLabel: t("localApi.rotateConfirm"),
      destructive: true,
    })) return;
    await rotateKey();
  });
  const save = () => saving.run(async () => {
    const current = draft();
    const port = portToSave(current, LOCAL_API_MIN_PORT);
    const kind = localAddressKind(current.listenAddress);
    const networkAccess = Boolean(kind && kind !== "loopback");
    if (networkAccess && !await confirm({
      title: t("common.allowNetwork"),
      message: t("localApi.networkText", { address: listenerAddress(current.listenAddress, port) }),
      confirmLabel: t("common.allowSave"),
      destructive: true,
    })) return;
    await applyState(api.saveLocalApiConfig({ ...current, port, allowNetworkAccess: networkAccess }));
    draft.set(listenerDraft(state().localApi));
    notify(t("localApi.saved"));
  });

  const changed = () => listenerChanged(draft(), state().localApi);
  return <SheetContent footer={
    <>
      <Button label={t("common.useDefault")} disabled={frozen() || saving.busy()} onPress={() => draft.set(listenerDraft(DEFAULT_LOCAL_API_CONFIG))} />
      <If when={changed() || saving.busy()} else={<Button label={t("common.done")} onPress={props.onClose} />}>
        <Button label={t("common.revert")} disabled={saving.busy()} onPress={() => { draft.set(listenerDraft(state().localApi)); saving.clear(); }} />
        <Button label={saving.busy() ? t("common.saving") : t("common.save")} variant="primary" loading={saving.busy()} disabled={frozen() || saving.busy()} onPress={() => void save()} />
      </If>
    </>
  }>
    <View>
      <Row title={t("common.endpoint")} description={state().endpointError ? serviceReason(state().endpointError ?? "", state().endpointErrorCode) : state().proxyUrl ? undefined : t("localApi.notListening")}>
        <If when={Boolean(state().proxyUrl)}><Code text={state().proxyUrl ?? ""} /></If>
        <Button label={t("common.copy")} disabled={!state().proxyUrl} onPress={() => copy("endpoint", state().proxyUrl)} />
      </Row>
      <Row title={t("common.apiToken")} description={tokenHint()}>
        <If when={Boolean(clientKey())}><Code text={visible() ? clientKey() ?? "" : maskClientKey(clientKey() ?? "")} /></If>
        <Button label={visible() ? t("common.hide") : t("common.show")} disabled={!clientKey()} onPress={toggle} />
        <Button label={t("common.copy")} disabled={!clientKey()} onPress={() => copy("token", clientKey(), true)} />
        <Button label={t("localApi.rotate")} variant="danger" disabled={frozen() || keyOps.busy()} onPress={() => void rotate()} />
      </Row>
    </View>
    <Notice text={keyOps.error() ?? (error() ? failure(t("localApi.tokenFailed"), error()) : undefined)} />
    <SectionTitle title={t("common.listener")} />
    <ListenerFields disabled={frozen() || saving.busy()} value={draft()} access="token" clientHostNote={t("localApi.hostNote")} onChange={(next) => draft.set(next)} />
    <Notice text={saving.error()} />
    <Notice tone="neutral" text={state().status === "verifying" ? t("localApi.locked") : undefined} />
  </SheetContent>;
}
