// All links to copies of the user's chats, with a way to end each.
import { signal, Text, View } from "nsh";
import { Button, createRows, icons, IconButton, Muted, Sheet } from "../../ui";
import { confirmed } from "../../ui/alert";
import { notify } from "../../ui/Notifications";
import { copySecret } from "../clipboard";
import { dayOf } from "../dialogs";
import { t } from "../i18n";
import type { SharedLink } from "../service/shares";
import type { ChatStore } from "../store";

export function LinksSheet(props: { store: ChatStore; onClose: () => void }) {
  const { store } = props;
  const { links } = store;
  const failed = signal(false);
  const busy = signal(false);
  const read = () => {
    failed.set(false);
    void links.refresh().catch(() => failed.set(true));
  };
  read();
  const shown = () => links.known() ?? [];
  const rows = createRows(() => shown().map(({ id }) => id));
  const titleOf = ({ chat }: SharedLink) => store.conversations().find(({ id }) => id === chat)?.title ?? t("share.unknown");
  /** The notice shows also after the sheet was closed: no link stays on in silence. */
  const act = async (end: () => Promise<void>, failed: "share.linkOn" | "share.linksOn") => {
    busy.set(true);
    await end().catch(() => notify(t(failed), "danger", { label: t("common.tryAgain"), onPress: () => void act(end, failed) }));
    busy.set(false);
  };
  const end = async (link: SharedLink) => {
    if (!link.removed && !await confirmed({ title: t("share.endTitle"), description: t("share.endAbout"), confirm: t("share.end"), cancel: t("common.cancel") })) return;
    rows.hold(link.id);
    await act(() => links.end(link.id), "share.linkOn");
  };
  const endAll = async () => {
    if (await confirmed({ title: t("share.endAllTitle"), description: t("share.endAbout"), confirm: t("share.endAll"), cancel: t("common.cancel") })) await act(links.endAll, "share.linksOn");
  };
  return (
    <Sheet open title={t("share.links")} onClose={props.onClose} footer={shown().length ? <Button variant="danger" label={t("share.endAll")} disabled={busy()} onPress={() => void endAll()} /> : null}>
      <View class="gap-3">
        <If when={failed()}>
          <View class="flex-row flex-wrap items-center gap-2">
            <Text role="alert" class="min-w-0 shrink text-sm text-destructive">{t("share.unread")}</Text>
            <Button size="xs" label={t("common.tryAgain")} onPress={read} />
          </View>
        </If>
        <Muted text={shown().length ? t("share.endAbout") : failed() ? "" : links.known() ? t("share.none") : t("share.reading")} />
        <View role="group" accessibilityLabel={t("share.links")}>
          <Each of={shown()} key={({ id }) => id}>
            {(link) => (
              <View class="min-h-(--height-row) flex-row items-center gap-1 border-b border-border py-1.5">
                <View class="min-w-0 flex-1 gap-0.5 py-1">
                  <Text class="truncate text-sm text-foreground">{titleOf(link())}</Text>
                  <Text class="text-xs leading-4" classList={{ "text-destructive": link().removed, "text-muted-foreground": !link().removed }}>
                    {link().removed ? t("share.removed") : t("share.dates", { made: dayOf(link().createdAt), until: dayOf(link().expiresAt) })}
                  </Text>
                </View>
                <If when={link().removed ? undefined : links.link(link())}>
                  {(address) => <IconButton ghost label={t("share.copyOf", { title: titleOf(link()) })} icon={icons.copy} onPress={() => void copySecret(address(), store.copySecret)} />}
                </If>
                <Button ref={rows.ref(() => link().id)} size="sm" label={link().removed ? t("common.dismiss") : t("share.end")} accessibilityLabel={`${link().removed ? t("common.dismiss") : t("share.end")}: ${titleOf(link())}`}
                  disabled={busy()} onPress={() => void end(link())} />
              </View>
            )}
          </Each>
        </View>
      </View>
    </Sheet>
  );
}
