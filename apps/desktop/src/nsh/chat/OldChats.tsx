// What the import says of a package of the old RedPill Chat: before, what will not come along, and after, what came of it.
import { signal, Text, View } from "nsh";
import { Button, Muted } from "../ui";
import type { Account } from "./account-store";
import { LOSSES, type Losses, type OldChats, type Unread } from "./engine/import-redpill";
import { MAX_MEMORIES } from "./engine/memory";
import type { Moved } from "./engine/move";
import { MAX_INSTRUCTIONS, type ChatSettings, type Memory } from "./engine/types";
import { countText, errorText, t } from "./i18n";

const UNREAD: readonly Unread[] = ["locked", "failed", "damaged", "tooLarge", "memory", "elsewhere"];
/** So many chats with what they lose are shown at once. */
const SHOWN = 8;

/** Whether the chats are those of somebody else than who is signed in, as far as that can be told: Phala and RedPill do not know each other's accounts. */
export const isOthers = ({ account: { id } }: OldChats, account: Account | undefined) => account?.provider === "redpill" && account.id !== `redpill-${id}`;

/** Every chat of the account that is not in the package: by its title, or else how many there are. */
const missingOf = ({ unread }: OldChats) => UNREAD.flatMap((why) => {
  const all = unread.filter((one) => one.why === why);
  const unnamed = all.filter(({ title }) => !title).length;
  return [...all.flatMap(({ title }) => title ? t(`old.unread.${why}`, { title }) : []), ...unnamed ? [countText(`old.${why}`, unnamed)] : []];
});
const lossesIn = (losses: Losses) => LOSSES.flatMap((loss) => losses[loss] ? countText(`old.loss.${loss}`, losses[loss]) : []);

/** What stays behind, of each chat and folder by its name. */
function Lost(props: { old: OldChats; /** Every chat that is not in the package is said elsewhere. */ alone?: boolean }) {
  const all = signal(false);
  const { old } = props;
  const lines = [...props.alone ? [] : missingOf(old), ...lossesIn(old.losses), ...old.damaged.map((path) => t("old.entry", { path })), ...old.oversized.map((path) => t("old.largeEntry", { path }))];
  const shown = () => all() ? old.lost : old.lost.slice(0, SHOWN);
  return (
    <If when={lines.length || old.lost.length}>
      <View class="gap-3">
        <Text class="text-sm font-medium text-foreground">{t("old.losses")}</Text>
        <If when={lines.length}><View class="gap-1"><Each of={lines}>{(line) => <Muted text={line()} />}</Each></View></If>
        <Each of={shown()}>
          {(one) => (
            <View class="gap-1">
              <Text class="text-sm leading-5 text-foreground">{one().title}</Text>
              <Each of={lossesIn(one().losses)}>{(line) => <Muted text={line()} />}</Each>
            </View>
          )}
        </Each>
        <If when={!all() && old.lost.length > SHOWN}><View class="items-start"><Button label={t("old.showAll", { count: old.lost.length })} onPress={() => all.set(true)} /></View></If>
      </View>
    </If>
  );
}

export function OldChatsAbout(props: { old: OldChats; account?: Account; codeMissing: boolean }) {
  const { email } = props.old.account;
  return (
    <View class="gap-3">
      <If when={isOthers(props.old, props.account)} else={<If when={email}>{(address) => <Muted text={t("old.account", { email: address() })} />}</If>}>
        <Text role="alert" class="text-sm leading-5 text-warning">{t("old.otherAccount", { email: email ?? "?" })}</Text>
      </If>
      <If when={props.codeMissing}><Text role="alert" class="text-sm leading-5 text-foreground">{t("old.codeFirst")}</Text></If>
      <Lost old={props.old} />
      <Muted text={t("old.keep")} />
    </View>
  );
}

/**
 * What of the settings in the file is saved after the chats, and what is said of it. `before`: the settings as they
 * were when the user chose, `now`: as they are after all chats came, or nothing when not all of them had their turn.
 * What was changed meanwhile, here or on another device, counts more.
 */
export const includesPrompt = (here: string, text: string) => ("\n\n" + here + "\n\n").includes("\n\n" + text + "\n\n");

export function reviewed(chosen: { instructions?: string; memories: readonly Memory[] }, before: ChatSettings, now: ChatSettings | undefined): { instructions?: string; memories?: Memory[]; told: string[] } {
  const { instructions, memories } = chosen;
  if (instructions === undefined && !memories.length) return { told: [] };
  if (!now) return { told: [t("old.settingsLeft")] };
  const appended = [before.instructions, instructions].filter(Boolean).join("\n\n");
  const isOther = now.instructions !== before.instructions || appended.length > MAX_INSTRUCTIONS;
  const add = instructions && !includesPrompt(now.instructions, instructions);
  const own = now.memories ?? [];
  const known = new Set(own.map((memory) => memory.text));
  const fresh = memories.filter(({ text }) => !known.has(text) && known.add(text)).slice(0, Math.max(0, MAX_MEMORIES - own.length))
    .map(({ text, createdAt }) => ({ id: crypto.randomUUID(), text, createdAt }));
  return {
    ...add && !isOther && { instructions: appended }, ...fresh.length && { memories: [...own, ...fresh] },
    told: [
      ...!add ? [] : [t(isOther ? "old.instructionsChanged" : "old.instructionsSaved")],
      ...!memories.length ? [] : [fresh.length === memories.length ? countText("old.memoriesSaved", fresh.length) : t("old.memoriesPart", { count: fresh.length, all: memories.length })],
    ],
  };
}

const losesAny = ({ losses, lost, damaged, oversized }: OldChats) => Boolean(oversized.length || damaged.length || lost.length || Object.keys(losses).length);
/** All of the account is here, as it was. */
export const isComplete = ({ whole, leftOut, folders }: Moved, old: OldChats) => whole && !leftOut.length && !folders.length && !old.unread.length && !losesAny(old);

/** What came of it, in sentences. The first says whether it is done. `settings`: what became of those. */
export function outcomeOf({ added, separate, preserved, same, messages, projects, leftOut, folders, whole, stopped, abandoned }: Moved, old: OldChats, settings: readonly string[]): string[] {
  const isMissing = leftOut.length || old.oversized.length || old.damaged.length || old.unread.length || old.lost.some(({ losses }) => losses.sealed);
  return [
    whole ? t(isMissing ? "old.doneBut" : folders.length || losesAny(old) ? "old.doneLosing" : "old.done") : stopped ? `${errorText(stopped.kind)} ${t("old.again")}` : t("old.again"),
    ...added ? [countText("old.added", added)] : [], ...same ? [countText("old.same", same)] : [],
    ...messages ? [countText("old.messages", messages)] : [], ...projects ? [countText("old.projects", projects)] : [], ...settings,
    ...whole && (leftOut.some(({ why }) => ["differs", "unread", "refused"].includes(why)) || folders.some(({ why }) => why === "differs" || why === "refused")) ? [t("old.hidden")] : [],
    ...abandoned ? [t("old.abandoned")] : [],
    ...preserved.map((title) => t("old.preserved", { title })),
    ...separate.map((title) => t("old.separateDone", { title })),
    ...leftOut.map(({ title, why }) => t(`old.left.${why}`, { title })),
    ...folders.map(({ name, why }) => t(`old.folder.${why}`, { name })),
    ...missingOf(old),
  ];
}

export function OldChatsOutcome(props: { moved: Moved; old: OldChats; settings: readonly string[] }) {
  const [first, ...others] = outcomeOf(props.moved, props.old, props.settings);
  return (
    <View class="gap-3">
      <Text role="status" class="text-sm font-medium leading-5 text-foreground">{first}</Text>
      <View class="gap-1"><Each of={others}>{(line) => <Text class="select-text text-sm text-muted-foreground">{line()}</Text>}</Each></View>
      <Muted text={t("old.checked")} />
      <Lost old={props.old} alone />
      <If when={!isComplete(props.moved, props.old)}><Muted text={t("old.keep")} /></If>
    </View>
  );
}
