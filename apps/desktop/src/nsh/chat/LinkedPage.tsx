// Pages that the user linked: whether they may be read, and what a reply shows of each one.
import { Text, View } from "nsh";
import { Button, Icon, icons, LIT_QUIET, PressTarget } from "../ui";
import { choose } from "../ui/alert";
import { mayHoldSecret, siteOf } from "./engine/links";
import type { PagePart } from "./engine/types";
import { countText, sentences, t } from "./i18n";
import type { PreviewItem } from "./preview/find";
import type { ChatStore } from "./store";

/** Whether something is to be asked, or waited for, before a message with this text goes. */
export const asksAboutLinks = (store: ChatStore, text: string): boolean => Boolean(store.linksWait(text)) || store.linksToAsk(text).length > 0;

/**
 * Asks once whether linked pages may be read, and about each address that may hold a secret or whose end is not
 * certain: the user sees it as it would be opened. False when they went back to the message, and nothing of it is kept.
 */
export async function askAboutLinks(store: ChatStore, text: string): Promise<boolean> {
  await store.linksWait(text);
  if (!store.linksToAsk(text).length) return true;
  const provider = store.features().search!.provider;
  const cancel = t("links.back");
  if (store.settings().links === undefined) {
    const links = await choose({ title: t("links.title"), description: t("links.first", { provider }), note: t("links.later"), cancel, answers: [{ id: "yes", label: t("links.yes") }, { id: "no", label: t("links.no") }] });
    if (!links) return false;
    store.engine.setLinks(links === "yes");
  }
  // Kept only once all are answered: who goes back has said nothing yet.
  const answers: (() => void)[] = [];
  for (const found of store.linksToAsk(text)) {
    const { link, longer } = found;
    const warning = (mayHoldSecret(link) || (longer && mayHoldSecret(longer))) && t("links.secret", { provider });
    const not = { id: "none", label: t("links.secretNo") };
    const opens = longer
      ? await choose({ title: t("links.whichTitle"), description: [t("links.which", { provider }), `1. ${link}`, `2. ${longer}`, warning].filter(Boolean).join("\n\n"), cancel, answers: [{ id: "link", label: t("links.openFirst") }, { id: "longer", label: t("links.openSecond") }, not] })
      : await choose({ title: t("links.secretTitle"), description: [link, warning].filter(Boolean).join("\n\n"), cancel, answers: [{ id: "link", label: t("links.secretYes") }, not] });
    if (!opens) return false;
    answers.push(() => store.decideLink(found, opens === "link" ? link : opens === "longer" ? longer! : false));
  }
  for (const keep of answers) keep();
  return true;
}

/** How much of the page the model got. */
const amountOf = ({ text, more, stored }: NonNullable<PagePart["read"]>) =>
  sentences(t(more ? "links.beginning" : "links.whole", { count: [...text].length }), stored && t("links.stored"));

const ERRORS = ["notLinked", "again", "noRoom", "private", "limit", "unavailable", "signIn", "refused", "notFound", "empty", "tooLarge"] as const;
/** In these cases nothing left. */
const UNSENT: readonly string[] = ["notLinked", "again", "noRoom", "private", "limit", "unavailable"];

/** The text that was read, as it opens beside the chat. */
export const readingOf = (messageId: string, { read, passages }: PagePart): PreviewItem =>
  ({ kind: "reading", messageId, place: -read!.n, title: read!.title || siteOf(read!.url), source: read!.text, passages });

/** The linked pages that a reply was written without, for the user to know. */
export const UnreadLinks = (props: { links: readonly string[] }) =>
  <Text class="select-text text-xs leading-4 text-muted-foreground">{countText("links.unread", props.links.length, { links: props.links.join(", ") })}</Text>;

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
        class={`-ml-2 min-h-7 pointer-coarse:min-h-(--touch) max-w-full flex-row items-center gap-1.5 self-start rounded-(--radius-control) px-2 ${LIT_QUIET}`}>
        <Icon source={icons.link} size={14} muted />
        <View class="min-w-0 shrink py-1">
          <Text class="text-sm text-muted-foreground">{label()}</Text>
          <If when={props.part.read?.more}><Text class="text-xs leading-4 text-muted-foreground">{t("links.shortened")}</Text></If>
        </View>
        <If when={sent()}><Icon source={props.open ? icons.chevronDown : icons.chevronRight} size={14} muted /></If>
      </PressTarget>
      <If when={props.open && sent()}>
        <View class="gap-3 rounded-(--radius-group) bg-muted px-4 py-3">
          <View class="gap-1">
            <Text class="text-xs font-medium text-muted-foreground">{t("webSearch.sent")}</Text>
            <Text class="select-text text-sm text-foreground">{props.part.address}</Text>
          </View>
          <If when={props.part.read}>{(read) => <Text class="text-xs leading-4 text-muted-foreground">{amountOf(read())}</Text>}</If>
          <If when={props.part.passages?.length}>
            <View class="gap-2">
              <Text class="text-xs font-medium text-muted-foreground">{t("links.passages")}</Text>
              <Each of={props.part.passages!}>{(passage) => <Text class="select-text border-l-2 border-input pl-2.5 text-sm text-foreground">{passage().text}</Text>}</Each>
            </View>
          </If>
          <If when={props.part.read && props.onText}>{(open) => <View class="items-start"><Button size="xs" label={t("links.open")} icon={icons.fileText} onPress={() => open()()} /></View>}</If>
        </View>
      </If>
    </View>
  );
}
