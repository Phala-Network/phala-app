// What was deleted, erased or replaced in the last days, and the way back for each.
import { signal, Text, View } from "nsh";
import { Button, Muted, Sheet } from "../ui";
import { notify } from "../ui/Notifications";
import { dayOf } from "./dialogs";
import type { RemovedEntry, RemovedList } from "./engine/records";
import { ChatError } from "./engine/types";
import { t } from "./i18n";
import type { ChatStore } from "./store";
import { Trouble } from "./Trouble";

/** How long the service keeps it. */
const DAY = 24 * 60 * 60_000;
const KEPT = 7 * DAY;
const idOf = ({ chat, message, at }: RemovedEntry) => `${chat} ${message?.id ?? ""} ${at}`;
const titleOf = ({ title }: RemovedEntry) => title || t("page.newChat");
/** What it is, in one line. */
const lineOf = (entry: RemovedEntry) => entry.kind === "computer" ? t("computer.files.title") : entry.message ? entry.message.text.replace(/\s+/g, " ").trim() || t("removed.picture") : titleOf(entry);

export function RemovedSheet(props: { store: ChatStore; onClose: () => void }) {
  const { store } = props;
  const list = signal<RemovedList | "failed" | undefined>(undefined);
  const busy = signal<string | undefined>(undefined);
  const read = () => store.engine.removed().then(list.set, () => list.set("failed"));
  void read();
  const found = () => { const now = list(); return typeof now === "object" ? now : undefined; };
  const restore = async (entry: RemovedEntry) => {
    busy.set(idOf(entry));
    try {
      await store.engine.bringBack(entry);
      notify(t(entry.kind === "project" || entry.kind === "computer" ? "removed.backAlone" : "removed.back", { title: entry.message ? titleOf(entry) : lineOf(entry) }), "success");
    } catch (error) {
      notify(t(error instanceof ChatError && error.kind === "network" ? "removed.failed" : "removed.gone"), "danger");
    }
    await read();
    busy.set(undefined);
  };
  return (
    <Sheet open title={t("removed.title")} onClose={props.onClose} footer={null}>
      <View class="gap-3">
        <If when={list() !== "failed"} else={<Trouble text={t("removed.unread")} onAgain={() => { list.set(undefined); void read(); }} />}>
          <Muted text={t(!found() ? "removed.reading" : found()!.entries.length ? "removed.about" : "removed.none")} />
          <If when={found()?.evicted}><Text role="status" class="text-sm leading-5 text-warning">{t("removed.evicted")}</Text></If>
          <View role="group" accessibilityLabel={t("removed.title")}>
            <Each of={found()?.entries ?? []} key={idOf}>
              {(entry) => (
                <View class="min-h-(--height-row) flex-row items-center gap-3 border-b border-border py-1.5 last:border-b-0">
                  <View class="min-w-0 flex-1 gap-0.5">
                    <Text class="truncate text-sm text-foreground">{lineOf(entry())}</Text>
                    <Muted text={t(entry().message ? "removed.message" : `removed.${entry().kind ?? "chat"}`, { title: titleOf(entry()), date: dayOf(entry().at + KEPT) })} />
                  </View>
                  <Button size="sm" label={t("bin.restore")} accessibilityLabel={t("bin.restoreChat", { title: lineOf(entry()) })} disabled={busy() !== undefined} onPress={() => void restore(entry())} />
                </View>
              )}
            </Each>
          </View>
        </If>
      </View>
    </Sheet>
  );
}
