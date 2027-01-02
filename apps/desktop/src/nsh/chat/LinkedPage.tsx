// Pages that the user linked: whether they may be read, and what a reply shows of each one.
import { Text, View } from "nsh";
import { Button, icons, Unfold } from "../ui";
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

export const pageSent = (part: PagePart) => !UNSENT.includes(part.error ?? "");

export function pageLabel({ read, error, address }: PagePart, active: boolean) {
  const site = siteOf(read?.url ?? address);
  if (error) return t(`links.${ERRORS.find((known) => known === error) ?? "unreachable"}`, { site });
  if (!read) return t(active ? "links.running" : "links.unfinished", { site });
  return read.title ? t("links.done", { title: read.title, site }) : t("links.doneUntitled", { site });
}

export const pageDescription = (part?: PagePart) => part?.read && [pageLabel(part, false), amountOf(part.read)].join(", ");

/** A stranger wrote the page, so its contents are shown as text and nothing else. */
export function PageDetails(props: { part: PagePart; onText?: (page: PagePart) => void }) {
  return (
    <Unfold class="gap-3 rounded-(--radius-group) bg-muted px-4 py-3">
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
      <If when={props.part.read && props.onText}>{(open) => <View class="items-start"><Button size="xs" label={t("links.open")} icon={icons.fileText} onPress={() => open()(props.part)} /></View>}</If>
    </Unfold>
  );
}
