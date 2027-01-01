// Pages that the user linked: whether they may be read, and what a reply shows of each one.
import { Text, View } from "nsh";
import { Button, Icon, icons, LIT_QUIET, PressTarget } from "../ui";
import { choose } from "../ui/alert";
import { siteOf } from "./engine/links";
import type { PagePart } from "./engine/types";
import { sentences, t } from "./i18n";
import type { PreviewItem } from "./preview/find";
import type { ChatStore } from "./store";

/** Whether something is to be asked, or waited for, before a message with this text goes. */
export const asksAboutLinks = (store: ChatStore, text: string): boolean => Boolean(store.linksWait(text)) || store.linksToAsk(text).length > 0;

/** Asks once whether linked pages may be read, and about each address that may hold a secret. The message goes either way. */
export async function askAboutLinks(store: ChatStore, text: string): Promise<void> {
  await store.linksWait(text);
  if (!store.linksToAsk(text).length) return;
  const provider = store.features().search!.provider;
  if (store.settings().links === undefined) {
    const links = await choose({ title: t("links.title"), description: t("links.first", { provider }), note: t("links.later"), cancel: t("links.no"), answers: [{ id: "yes", label: t("links.yes") }] });
    store.engine.setLinks(links === "yes");
  }
  for (const link of store.linksToAsk(text)) {
    const opens = await choose({ title: t("links.secretTitle"), description: t("links.secret", { provider, site: siteOf(link) }), cancel: t("links.secretNo"), answers: [{ id: "yes", label: t("links.secretYes") }] });
    store.decideLink(link, opens === "yes");
  }
}

/** How much of the page the model got. */
const amountOf = ({ text, more, stored }: NonNullable<PagePart["read"]>) =>
  sentences(t(more ? "links.beginning" : "links.whole", { count: [...text].length }), stored && t("links.stored"));

const ERRORS = ["notLinked", "private", "limit", "signIn", "refused", "notFound", "empty", "tooLarge"] as const;
/** In these cases nothing left. */
const UNSENT: readonly string[] = ["notLinked", "private", "limit"];

/** The text that was read, as it opens beside the chat. */
export const readingOf = (messageId: string, { read, passages }: PagePart): PreviewItem =>
  ({ kind: "reading", messageId, place: -read!.n, title: read!.title || siteOf(read!.url), source: read!.text, passages });

/** One linked page of a reply. A stranger wrote its title and its text, so both are shown as text and nothing else. */
export function LinkedPage(props: { part: PagePart; active: boolean; open: boolean; onToggle: () => void; /** Opens the text beside the chat. */ onText?: () => void }) {
  const site = () => siteOf(props.part.read?.url ?? props.part.address);
  const label = () => {
    const { read, error } = props.part;
    if (error) return t(`links.${ERRORS.find((known) => known === error) ?? "unreachable"}`, { site: site() });
    if (!read) return t(props.active ? "links.running" : "links.unfinished", { site: site() });
    return read.title ? t("links.done", { title: read.title, site: site() }) : t("links.doneUntitled", { site: site() });
  };
  const sent = () => !UNSENT.includes(props.part.error ?? "");
  return (
    <View class="gap-2">
      <PressTarget disabled={!sent()} accessibilityLabel={[label(), props.part.read && amountOf(props.part.read)].filter(Boolean).join(", ")} accessibilityState={{ expanded: props.open }} onPress={props.onToggle}
        class={`-ml-2 min-h-8 pointer-coarse:min-h-(--touch) max-w-full flex-row items-center gap-1.5 self-start rounded-(--radius-control) px-2 ${LIT_QUIET}`}>
        <Icon source={icons.link} size={14} muted />
        <View class="min-w-0 shrink py-1">
          <Text class="text-sm leading-5 text-muted-foreground">{label()}</Text>
          <If when={props.part.read}>{(read) => <Text class="text-xs leading-4 text-muted-foreground">{amountOf(read())}</Text>}</If>
        </View>
        <If when={sent()}><Icon source={props.open ? icons.chevronDown : icons.chevronRight} size={14} muted /></If>
      </PressTarget>
      <If when={props.open && sent()}>
        <View class="gap-3 border-l-2 border-border pl-3">
          <View class="gap-1">
            <Text class="text-xs font-medium text-muted-foreground">{t("webSearch.sent")}</Text>
            <Text class="select-text text-sm leading-5 text-foreground">{props.part.address}</Text>
          </View>
          <If when={props.part.passages?.length}>
            <View class="gap-2">
              <Text class="text-xs font-medium text-muted-foreground">{t("links.passages")}</Text>
              <Each of={props.part.passages!}>{(passage) => <Text class="select-text border-l-2 border-border pl-2.5 text-sm leading-5 text-foreground">{passage()}</Text>}</Each>
            </View>
          </If>
          <If when={props.part.read && props.onText}>{(open) => <View class="items-start"><Button size="xs" label={t("links.open")} icon={icons.fileText} onPress={() => open()()} /></View>}</If>
        </View>
      </If>
    </View>
  );
}
