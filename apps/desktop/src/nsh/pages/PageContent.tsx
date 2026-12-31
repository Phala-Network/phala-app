import { Scroll, View, windowSize, type JSX } from "nsh";
import { backendUnavailable, startBackend, startingBackend, state } from "../session";
import { Button, Card, Muted } from "../ui";
import { serviceReason, t } from "../i18n";

/** Keeps a page and its heading on the same 960-point column beside a sidebar this wide. */
export function pageInset(sidebar: number) {
  const width = windowSize().width;
  return Math.max(width < 768 ? 12 : 24, (width - sidebar - 960) / 2);
}

/** One page of the proxy. It scrolls, and says so first when the service is away, unless `status` says that the page has that itself. */
export function PageContent(props: { inset: number; status?: boolean; children: JSX.Element }) {
  return (
    <Scroll class="flex-1">
      <View class="gap-4 py-4" style={{ paddingLeft: props.inset, paddingRight: props.inset }}>
        <If when={!props.status && backendUnavailable()}>
          <Card title={t("shell.serviceDown")}>
            <Muted text={state().error ? serviceReason(state().error ?? "", state().errorCode) : t("shell.serviceDownText")} />
            <Button label={t("shell.reconnect")} loading={startingBackend()} onPress={() => void startBackend()} />
          </Card>
        </If>
        {props.children}
      </View>
    </Scroll>
  );
}
