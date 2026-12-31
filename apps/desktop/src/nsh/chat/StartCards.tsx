// How the space under the box of a new chat shows what start.ts knows. Only the look is here.
import { Text, type JSX } from "nsh";
import { PressTarget, StartCard, StartCards, StartFact, StartNote } from "../ui";
import { t } from "./i18n";
import type { Start } from "./start";
import { Around, type ChatParts } from "./surround";

function Row(props: { text: string; onPress: () => void }) {
  return (
    <PressTarget onPress={props.onPress} class="min-h-8 pointer-coarse:min-h-(--touch) -mx-1.5 flex-row items-center rounded-(--radius-nav) px-1.5 hover:bg-muted">
      <Text class="min-w-0 flex-1 truncate text-sm text-foreground">{props.text}</Text>
    </PressTarget>
  );
}

const partsOf = (start: Start): ChatParts => ({
  start: () => (
    <If when={start.chats().length} else={
      <StartCard title={t("start.ideas")}><Each of={start.ideas()}>{(idea) => <Row text={idea()} onPress={() => start.useIdea(idea())} />}</Each></StartCard>
    }>
      <StartCard title={t("start.continue")}><Each of={start.chats()} key={({ id }) => id}>{(chat) => <Row text={chat().title} onPress={() => start.openChat(chat().id)} />}</Each></StartCard>
    </If>
  ),
  get plan() {
    if (!start.plan()) return undefined;
    return () => (
      <If when={start.plan()}>
        {(plan) => (
          <StartCard title={plan().title} openLabel={t("common.billing")} onOpen={start.openBilling}>
            <StartFact text={plan().fact} />
            <If when={plan().note}>{(note) => <StartNote text={note()} />}</If>
          </StartCard>
        )}
      </If>
    );
  },
});

/** The cards for a page of Chat, whether an app is around it or not. */
export function startCards(start: Start): () => JSX.Element {
  const around = Around();
  const parts = partsOf(start);
  return () => around ? around.cards(parts) : <StartCards count={2}>{parts.start()}<If when={parts.plan}>{(plan) => <>{plan()()}</>}</If></StartCards>;
}
