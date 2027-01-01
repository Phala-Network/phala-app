// What the import says of a package of the old RedPill Chat: before, what will not come along, and after, what came of it.
import { Text, View } from "nsh";
import { Muted } from "../ui";
import type { Account } from "./account-store";
import { LOSSES, type OldChats, type Unread } from "./engine/import-redpill";
import type { Moved } from "./engine/move";
import { countText, errorText, t } from "./i18n";

const UNREAD: readonly Unread[] = ["locked", "failed", "damaged", "elsewhere"];

/** Whether the chats are those of somebody else than who is signed in, as far as that can be told: Phala and RedPill do not know each other's accounts. */
export const isOthers = ({ account: { id } }: OldChats, account: Account | undefined) => account?.provider === "redpill" && Boolean(id) && account.id !== `redpill-${id}`;

/** What is in the package and does not come along as it was, and every chat that is not in it. */
export function lossesOf({ losses, unread }: OldChats): string[] {
  const missing = UNREAD.flatMap((why) => { const { length } = unread.filter((one) => one.why === why); return length ? countText(`old.${why}`, length) : []; });
  return [...missing, ...LOSSES.flatMap((loss) => losses[loss] ? countText(`old.loss.${loss}`, losses[loss]) : [])];
}

export function OldChatsAbout(props: { old: OldChats; account?: Account; codeMissing: boolean }) {
  const { email } = props.old.account;
  const lines = lossesOf(props.old);
  return (
    <View class="gap-3">
      <If when={isOthers(props.old, props.account)} else={<If when={email}>{(address) => <Muted text={t("old.account", { email: address() })} />}</If>}>
        <Text role="alert" class="text-sm leading-5 text-warning">{t("old.otherAccount", { email: email ?? "?" })}</Text>
      </If>
      <If when={props.codeMissing}><Text role="alert" class="text-sm leading-5 text-foreground">{t("old.codeFirst")}</Text></If>
      <If when={lines.length}>
        <View class="gap-1">
          <Text class="text-sm font-medium text-foreground">{t("old.losses")}</Text>
          <Each of={lines}>{(line) => <Muted text={line()} />}</Each>
        </View>
      </If>
      <Muted text={t("old.keep")} />
    </View>
  );
}

/** What came of it, in sentences. The first says whether it is done. */
export function outcomeOf({ added, grown, same, messages, leftOut, whole, stopped }: Moved): string[] {
  return [
    whole ? t(leftOut.length ? "old.doneBut" : "old.done") : stopped ? `${errorText(stopped.kind)} ${t("old.again")}` : t("old.again"),
    ...added ? [countText("old.added", added)] : [], ...grown ? [countText("old.grown", grown)] : [], ...same ? [countText("old.same", same)] : [],
    ...messages ? [countText("old.messages", messages)] : [],
    ...leftOut.map(({ title, why }) => t(`old.left.${why}`, { title })),
  ];
}

export function OldChatsOutcome(props: { moved: Moved }) {
  const [first, ...others] = outcomeOf(props.moved);
  return (
    <View class="gap-3">
      <Text role="status" class="text-sm font-medium leading-5 text-foreground">{first}</Text>
      <View class="gap-1"><Each of={others}>{(line) => <Muted text={line()} />}</Each></View>
    </View>
  );
}
