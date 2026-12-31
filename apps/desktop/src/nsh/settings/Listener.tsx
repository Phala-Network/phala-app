import { computed, linkedSignal, resource, Text, View } from "nsh";
import type { JSX } from "nsh";
import { Select } from "nsh/base";
import { api } from "../session";
import { Field, Muted } from "../ui";
import type { ListenConfig } from "../../shared/contracts";
import { AuthoredError } from "../../shared/lib/error-message";
import { listenerDraft, listenerPort, localAddressKind, type ListenerDraft } from "../../shared/lib/local-api-config";
import { Notice } from "./controls";
import { t } from "../i18n";

/** Bracket IPv6 literals so the port is unambiguous. */
export function listenerAddress(address: string, port: number): string {
  const host = address.includes(":") ? "[" + address + "]" : address;
  return host + ":" + port;
}

/** Keep edits until the saved listener itself changes, including changes from the CLI. */
export function listenerForm<T extends ListenConfig>(saved: () => T) {
  const config = computed(saved, { equals: (a, b) => JSON.stringify(a) === JSON.stringify(b) });
  return linkedSignal(() => listenerDraft(config()));
}

/** The port to save; throws what to fix first, which the forms show instead of the browser's validation. */
export function portToSave(draft: ListenerDraft, minPort: number): number {
  const port = listenerPort(draft, minPort);
  if (typeof port === "string") throw new AuthoredError(t(`listener.invalid.${port}`, { min: minPort }));
  return port;
}

export function listenerChanged(draft: ListenerDraft, saved: ListenConfig): boolean {
  return draft.listenAddress !== saved.listenAddress || draft.port !== String(saved.port)
    || (draft.clientHost ?? "") !== (saved.clientHost ?? "");
}

/**
 * Listen address, port and client host shared by the Local API and the web
 * UI; `listenerPort` checks them on save.
 */
export function ListenerFields<Draft extends ListenerDraft>(props: {
  value: Draft;
  disabled: boolean;
  /** What protects the listener once other devices can connect. */
  access: "token" | "password";
  clientHostNote: string;
  onChange: (value: Draft) => void;
}): JSX.Element {
  const addresses = resource(() => api.listListenAddresses());
  const update = <Key extends keyof Draft>(key: Key, next: Draft[Key]) => props.onChange({ ...props.value, [key]: next });
  const kind = () => localAddressKind(props.value.listenAddress);
  const suggestions = () => [...new Set(["127.0.0.1", "::1", ...(addresses() ?? []).map((item) => item.address), "0.0.0.0", "::"])];
  const nameOf = (address: string) => address === "0.0.0.0" || address === "::" ? t("listener.all") : addresses()?.find((item) => item.address === address)?.name;
  return <View class="@container/listener gap-3">
    <View class="flex-row flex-wrap items-end gap-3">
      <View class="min-w-36 flex-1">
        <Field disabled={props.disabled} label={t("listener.address")} value={props.value.listenAddress} placeholder="127.0.0.1" onChange={(next) => update("listenAddress", next.trim())} />
      </View>
      {/* Typed addresses stay free-form; the menu offers this device's interfaces, as the original combobox did. */}
      <Select
        accessibilityLabel={t("listener.choose")}
        disabled={props.disabled}
        searchable
        searchPlaceholder={t("listener.filter")}
        empty={<Text class="p-2 text-sm text-muted-foreground">{t("listener.noMatch")}</Text>}
        items={suggestions().map((address) => ({ value: address, title: nameOf(address) ? `${address} · ${nameOf(address)}` : address }))}
        value={suggestions().includes(props.value.listenAddress) ? props.value.listenAddress : null}
        onChange={({ value }) => { if (value) update("listenAddress", value); }}
        trigger={<View class="h-9 flex-row items-center rounded-(--radius-control) border border-input bg-muted px-3 hover:bg-accent"><Text class="text-sm text-foreground">{t("listener.chooseShort")}</Text></View>}
        popupClass="min-w-64 rounded-lg border border-border bg-popover shadow-lg"
        searchClass="h-9 px-3 text-sm text-popover-foreground"
        itemClass="px-3 py-1.5 text-sm text-popover-foreground hover:bg-accent focus:bg-accent"
      />
      <View class="w-28 @max-[440px]/listener:grow">
        <Field disabled={props.disabled} label={t("listener.port")} value={props.value.port} placeholder="4180" onChange={(next) => update("port", next)} />
      </View>
    </View>
    <If when={Boolean(addresses.error())}><Muted text={t("listener.interfacesFailed")} /></If>
    <If when={Boolean(kind()) && kind() !== "loopback"}>
      <Notice tone="warning" text={t(`listener.exposed.${props.access}`)} />
    </If>
    <Field disabled={props.disabled} label={t("listener.clientHost")} value={props.value.clientHost ?? ""} placeholder={t("listener.sameHost")} onChange={(next) => update("clientHost", (next.trim() || undefined) as Draft["clientHost"])} />
    <Muted text={kind() === "unspecified" ? t("listener.hostRequired") : props.clientHostNote} />
  </View>;
}
