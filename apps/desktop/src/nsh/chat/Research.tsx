// Deep research in a chat: the card of the plan, what a run does while it goes on, and
// what the user can say to it.
import { effect, signal, Text, untracked, View } from "nsh";
import { Input } from "nsh/base";
import { formatMoney } from "../../shared/lib/intl";
import { Button, CONTROL_TEXT, Icon, IconButton, icons, LIT_QUIET, PressTarget } from "../ui";
import { notify } from "../ui/Notifications";
import { chatTokens, doneIn, isNamed, MOST_STEPS, roundedEstimate, STEP_LENGTH, withoutMarks } from "./engine/research";
import { sourcesOf, textOf } from "./engine/tree";
import type { AssistantMessage, ChatModel, Conversation, OutcomePart, StepPart } from "./engine/types";
import { countText, sentences, t } from "./i18n";
import { SourceList } from "./SourceList";

const FIELD = `min-w-0 flex-1 rounded-(--radius-field) border border-input bg-field px-2.5 py-1.5 ${CONTROL_TEXT} text-foreground placeholder:text-muted-foreground focus:border-ring focus:ring-2 focus:ring-ring/30`;

/** Where a research may start, and with which model. */
interface Place {
  conversation: Conversation;
  /** The plan, which the research stands below. */
  planId: string;
  models: readonly ChatModel[];
  model: string;
}

export interface ResearchOffer {
  provider: string;
  price?: ChatModel["price"];
  /** Tokens of the chat, which the model reads in each of its calls. */
  chat: number;
  /** Whether it can start now. */
  ready: boolean;
  /** Whether the model can do it at all. */
  able: boolean;
  /** Why it cannot be done in this chat now. */
  blocked?: string;
  start: (steps: readonly string[]) => void;
}

export const offerAt = ({ conversation, planId, models, model }: Place, rest: Omit<ResearchOffer, "price" | "chat">): ResearchOffer =>
  ({ ...rest, price: models.find(({ id }) => id === model)?.price, chat: chatTokens(conversation, planId) });

/** What was changed on a card that was left, by its plan. Kept while the app runs. */
const changedPlans = new Map<string, readonly string[]>();

/** The plan, to be changed and started. Until then nothing was searched. `id`: of what it is for, to keep what is changed on it. */
export function PlanCard(props: { id: string; steps: readonly string[]; offer: ResearchOffer; /** In a sheet, which has the frame and the title. */ bare?: boolean }) {
  const steps = signal((changedPlans.get(props.id) ?? props.steps).map((text, index) => ({ id: index, text })));
  let next = steps().length;
  effect(() => { const now = steps().map(({ text }) => text); untracked(() => changedPlans.set(props.id, now)); });
  const written = () => steps().map(({ text }) => text.trim()).filter(Boolean);
  const change = (id: number, text: string) => steps.update((all) => all.map((step) => step.id === id ? { id, text } : step));
  const cost = () => {
    if (!props.offer.price || !written().length) return t("research.costUnknown");
    const [from, to] = roundedEstimate(props.offer.price, written().length, props.offer.chat);
    return t("research.cost", { from: formatMoney(from), to: formatMoney(to) });
  };
  const start = () => { changedPlans.delete(props.id); props.offer.start(written()); };
  return (
    <View role="group" accessibilityLabel={t("research.plan")} class={props.bare ? "gap-3" : "gap-3 rounded-(--radius-group) bg-muted p-4"}>
      <If when={!props.bare}><View class="flex-row items-center gap-2"><Icon source={icons.listChecks} muted /><Text role="header" accessibilityLevel={3} class="text-sm font-semibold text-foreground">{t("research.plan")}</Text></View></If>
      <View class="gap-2">
        <Each of={steps()} key={({ id }) => id}>
          {(step, index) => (
            <View class="flex-row items-center gap-2">
              <Text class="w-5 shrink-0 text-right text-sm tabular-nums text-muted-foreground">{index() + 1}</Text>
              <Input multiline accessibilityLabel={t("research.step", { number: index() + 1 })} value={step().text} maxLength={STEP_LENGTH} onChange={({ value }) => change(step().id, value.replace(/\n/g, " "))} class={FIELD} />
              <IconButton ghost size="sm" label={t("research.remove", { number: index() + 1 })} icon={icons.x} disabled={steps().length === 1} onPress={() => steps.update((all) => all.filter(({ id }) => id !== step().id))} />
            </View>
          )}
        </Each>
        <If when={steps().length < MOST_STEPS}>
          <View class="items-start pl-7"><Button size="xs" variant="ghost" label={t("research.add")} icon={icons.plus} onPress={() => steps.update((all) => [...all, { id: next++, text: "" }])} /></View>
        </If>
      </View>
      <View class="gap-1">
        <Text class="text-xs leading-4 text-muted-foreground">{t("research.leaves", { provider: props.offer.provider })}</Text>
        <Text class="text-xs leading-4 text-muted-foreground">{sentences(t("research.time"), cost())}</Text>
        <If when={props.offer.able ? props.offer.blocked : t("research.otherModel")}>{(why) => <Text role="status" class="text-xs leading-4 text-foreground">{why()}</Text>}</If>
      </View>
      <View class="items-start"><Button variant="primary" label={t("research.start")} disabled={!props.offer.ready || !props.offer.able || Boolean(props.offer.blocked) || !written().length} onPress={start} /></View>
    </View>
  );
}

const REASONS = ["room", "time", "limit", "user", "empty"] as const;

/** What a research has done, in one line that shows or hides the whole of it, and why it ended before its plan. */
export function WorkLine(props: { message: AssistantMessage; of?: number; cost?: number; open: boolean; onToggle: () => void }) {
  const outcome = () => props.message.parts.find((part): part is OutcomePart => part.type === "outcome");
  const why = () => { const reason = outcome()?.reason; return reason && t(`research.why.${REASONS.find((known) => known === reason) ?? "room"}`); };
  const label = () => {
    const { steps, searches, pages } = doneIn(props.message.parts);
    const of = outcome()?.of ?? props.of ?? steps;
    const begun = props.message.status === "streaming" && !outcome() ? t("research.running", { step: Math.min(steps + 1, of || 1), of: of || 1 }) : t("research.done", { done: outcome()?.done ?? steps, of });
    return [begun, why(), countText("research.searches", searches), countText("research.pages", pages), props.cost !== undefined && t("research.costWas", { cost: formatMoney(Number(props.cost.toPrecision(2))) })].filter(Boolean).join(" · ");
  };
  return (
    <PressTarget accessibilityLabel={label()} accessibilityState={{ expanded: props.open }} onPress={props.onToggle}
      class={`-ml-2 min-h-7 pointer-coarse:min-h-(--touch) max-w-full flex-row items-center gap-1.5 self-start rounded-(--radius-control) px-2 ${LIT_QUIET}`}>
      <Icon source={icons.listChecks} size={14} muted />
      <Text class="min-w-0 shrink text-sm text-muted-foreground">{label()}</Text>
      <Icon source={props.open ? icons.chevronDown : icons.chevronRight} size={14} muted />
    </PressTarget>
  );
}

/** One step of the plan, over its searches and pages. Its notes are the model's, and show as text. */
export function ResearchStep(props: { part: StepPart; /** Nothing works on it any more, and it has no notes. */ broken: boolean; open: boolean; onToggle: () => void }) {
  const noted = () => Boolean(props.part.notes);
  return (
    <View class="gap-2 pt-1">
      <PressTarget disabled={!noted()} accessibilityLabel={sentences(t("research.stepTitle", { number: props.part.index + 1, title: props.part.title }), noted() && t("research.notes"))} accessibilityState={{ expanded: props.open }} onPress={props.onToggle}
        class={`-ml-2 min-h-7 pointer-coarse:min-h-(--touch) max-w-full flex-row items-center gap-1.5 self-start rounded-(--radius-control) px-2 ${LIT_QUIET}`}>
        <Text class="min-w-0 shrink text-sm font-medium text-foreground">{t("research.stepTitle", { number: props.part.index + 1, title: props.part.title })}</Text>
        <If when={noted()}><Icon source={props.open ? icons.chevronDown : icons.chevronRight} size={14} muted /></If>
      </PressTarget>
      <If when={props.broken}><Text class="text-xs text-muted-foreground">{t("research.broken")}</Text></If>
      <If when={props.open && noted()}>
        <View class="gap-1 rounded-(--radius-group) bg-muted px-4 py-3">
          <Text class="text-xs font-medium text-muted-foreground">{t("research.notes")}</Text>
          <Text class="select-text text-sm text-foreground">{withoutMarks(props.part.notes!)}</Text>
        </View>
      </If>
    </View>
  );
}

/** While it goes on: say something more, or have the report now. Stop is where it is for every reply. */
export function SteerBar(props: { steer: (said: { text?: string; finish?: boolean }) => Promise<void> }) {
  const text = signal("");
  const sending = signal(false);
  const say = async (said: { text?: string; finish?: boolean }) => {
    if (sending()) return;
    sending.set(true);
    try {
      await props.steer(said);
      if (said.text) text.set("");
      notify(t(said.finish ? "research.finishing" : "research.noted"), "passing");
    } catch {
      notify(t("research.tooLate"), "neutral");
    } finally {
      sending.set(false);
    }
  };
  const add = () => { if (text().trim()) void say({ text: text().trim() }); };
  return (
    <View class="flex-row flex-wrap items-center gap-2 pt-1">
      <View class="min-w-48 flex-1 flex-row items-center gap-2">
        <Input accessibilityLabel={t("research.steer")} placeholder={t("research.steer")} value={text()} maxLength={2000} onChange={({ value }) => text.set(value)} onSubmit={add} class={`${FIELD} h-8 pointer-coarse:h-(--touch)`} />
        <Button label={t("research.say")} disabled={sending() || !text().trim()} onPress={add} />
      </View>
      <Button label={t("research.finish")} disabled={sending()} onPress={() => void say({ finish: true })} />
    </View>
  );
}

/** The pages that were read: those that the report names, then the others. */
export function ReadSources(props: { message: AssistantMessage }) {
  const named = (is: boolean) => sourcesOf(props.message).filter(({ n }) => isNamed(textOf(props.message), n) === is);
  return (
    <View class="gap-3 pt-2">
      <If when={named(true).length}><SourceList sources={named(true)} /></If>
      <If when={named(false).length}><SourceList title={t("research.unnamed")} sources={named(false)} /></If>
    </View>
  );
}
