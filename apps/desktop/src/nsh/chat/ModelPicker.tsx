import { announce, cleanup, computed, effect, fontScale, type JSX, Scroll, type Signal, signal, Text, View, type ViewRef, windowSize } from "nsh";
import { Command, type CommandRef, HoverCard, type Placement, Popover } from "nsh/base";
import { formatCompact, shortCurrency } from "../../shared/lib/intl";
import { CONTROL_TEXT, FLOATING, Hint, Icon, IconButton, icons, isLow, isPhone, Layer, popup, Segmented, SheetFrame, SheetHead, TEE, TeeMark } from "../ui";
import { t } from "./i18n";
import type { ChatModel } from "./engine/types";
import { listModels, modelName, plainName, remarksOn } from "./models";
import type { ChatStore } from "./store";

/** Whether there are no models yet, but they are on their way. */
const areComing = (store: ChatStore) => !store.models().length && (store.channel().state === "verifying" || store.listing());

/** The list, the details beside it and the margins. */
const WIDE = 720;
/** The least height the list is of use in: the search, a few models and how long they think. */
const LEAST = 260;
/** Between the list and its button, and between the list and the edge of the window. */
const GAP = 6;
const EDGE = 8;

export function ModelPicker(props: { store: ChatStore; /** Whether the list is open. */ open: Signal<boolean>; /** Hands out what opens the list, for a button elsewhere. */ onReady?: (open: () => void) => void; /** One was chosen, and the list goes. */ onChosen?: () => void }) {
  const { store, open } = props;
  let trigger: ViewRef | undefined;
  /** The height beside the button. */
  const room = signal<number | undefined>(undefined);
  /** Stays as it opened, however short a search makes the list. */
  const side = signal<Placement>("bottom");
  const inSheet = signal(isPhone);
  const uncensored = () => store.selectedModel()?.uncensored ? t("models.uncensored") : undefined;
  const label = () => store.models().length ? modelName(store.models(), store.model(), store.selected().names) : t(areComing(store) ? "models.loading" : "models.none");
  /** Said only when it is not the usual one. */
  const choice = () => store.thinking()?.levels.find(({ value }) => value === store.thinking()?.chosen);
  const thinking = () => {
    const level = choice();
    return level && t(level.name === "thinking.off" ? "thinking.none" : level.name === "thinking.on" ? "thinking.title" : level.name);
  };
  const narrow = () => windowSize().width < 480;
  /** Below its button if there is room, else above it. A sheet where neither has enough, and in a narrow window, as in the phone app: the keyboard would cover a list below the box of a new chat. */
  const show = async (next: boolean) => {
    if (!next || !(store.models().length || areComing(store))) { open.set(false); return; }
    const at = isPhone || narrow() ? undefined : await trigger?.measure();
    const above = at ? at.pagePosition.y - GAP - EDGE : 0;
    const below = at ? windowSize().height - at.pagePosition.y - at.bounds.size.height - GAP - EDGE : 0;
    const least = LEAST * fontScale();
    const isBelow = below >= least || below >= above;
    inSheet.set(Math.max(above, below) < least);
    side.set(isBelow ? "bottom" : "top");
    // Before it opens: a list that is higher than that would go to the other side.
    room.set(isBelow ? below : above);
    open.set(true);
  };
  props.onReady?.(() => void show(true));
  const button = (onPress?: () => void) => (
    <View ref={(view: ViewRef) => { trigger = view; }} role="button" focusable accessibilityLabel={[t("models.label", { name: label() }), store.selectedModel() && TEE, thinking() && t("thinking.label", { level: thinking()! })].filter(Boolean).join(", ")} onPress={onPress}
      class="min-h-7 pointer-coarse:min-h-(--touch) max-w-full flex-row items-center gap-1.5 rounded-(--radius-control) px-1.5 hover:bg-foreground/8 active:bg-foreground/15 focus-visible:ring-2 focus-visible:ring-ring aria-expanded:bg-foreground/8">
      {/* In a narrow window, what else is chosen stands below the name. */}
      <View class="min-w-0 shrink" classList={{ "flex-row items-center gap-1.5": !narrow() }}>
        <Text class="min-w-0 shrink text-xs leading-4 text-foreground" style={{ numberOfLines: 1 }}>{store.selectedModel() ? plainName(store.selectedModel()!) : label()}</Text>
        {/* Apart from the name, so that a long name is cut before this is. */}
        <If when={narrow() && uncensored() && choice()?.name === "thinking.off"} else={
          <If when={[uncensored(), thinking()].filter(Boolean).join(" · ")}>
            {(more) => <Text class={`text-xs leading-4 text-muted-foreground ${narrow() ? "min-w-0" : "shrink-0"}`} style={{ numberOfLines: 1 }}>{narrow() ? more() : `· ${more()}`}</Text>}
          </If>
        }>
          <View class="flex-row items-center gap-1">
            <Text class="text-xs leading-4 text-muted-foreground">{uncensored()} ·</Text>
            <Icon source={icons.brain} size={12} muted />
            <Text class="text-xs leading-4 text-muted-foreground">{t("thinking.off")}</Text>
          </View>
        </If>
      </View>
      <If when={store.selectedModel()}><TeeMark /></If>
      <Icon source={icons.chevronDown} size={12} muted />
    </View>
  );
  const list = (beside: boolean) => <ModelList store={store} beside={beside} room={inSheet() ? undefined : room()} foot={<Thinking store={store} explained={inSheet()} />} onCancel={() => open.set(false)} onSelect={(id) => { store.chooseModel(id); open.set(false); props.onChosen?.(); }} />;
  const sheet = <If when={open() && inSheet()}><SheetFrame open title={t("models.title")} onClose={() => open.set(false)}>{list(false)}</SheetFrame></If>;
  if (isPhone) return <>{button(() => void show(true))}{sheet}</>;
  return <>
    <Popover
      open={open() && !inSheet()}
      onOpenChange={({ open: next }) => void show(next)}
      placement={side()} align="end" offset={GAP} margin={EDGE}
      onPosition={({ placement, available }) => { side.set(placement); room.set(available.height); }}
      popupStyle={{ maxHeight: room() }}
      {...popup(`max-w-full overflow-hidden rounded-(--radius-popup) ${FLOATING}`)}
      trigger={button()}
    >
      <Layer />
      <View class="min-h-0 w-88 max-w-full shrink">{list(windowSize().width >= WIDE)}</View>
    </Popover>
    {sheet}
  </>;
}

/** The model of a message that waits. It keeps the one it was written for. */
export function ModelName(props: { store: ChatStore; id: string }) {
  return <Text class="min-w-0 shrink px-1.5 text-xs leading-4 text-muted-foreground" style={{ numberOfLines: 1 }}>{modelName(props.store.models(), props.id, props.store.selected().names)}</Text>;
}

/** How long the chosen model thinks. What that costs is a tooltip of the choices, or a line where nothing hovers. */
function Thinking(props: { store: ChatStore; explained: boolean }) {
  const { store } = props;
  return (
    <If when={store.thinking()}>
      {(thinking) => (
        <View class="shrink-0 gap-1.5 border-t border-border px-4 py-2">
          <View class="flex-row flex-wrap items-center justify-between gap-x-3 gap-y-1.5">
            <Text class="text-sm text-foreground">{t("thinking.title")}</Text>
            <Segmented label={t("thinking.title")} dense value={thinking().chosen ?? thinking().usual} onChange={store.chooseThinking}
              options={thinking().levels.map(({ value, name }) => ({
                value, label: t(name), hint: value && value === thinking().usual ? `${t("thinking.usual")} ${t("thinking.cost")}` : t("thinking.cost"),
              }))} />
          </View>
          <If when={props.explained}><Text class="text-xs leading-4 text-muted-foreground">{t("thinking.cost")}</Text></If>
        </View>
      )}
    </If>
  );
}

/** The models to choose from, with a search. What is to know of one shows when asked for. */
export function ModelList(props: {
  store: ChatStore;
  /** The one marked, if not that of the chat. */
  current?: string;
  /** Leaves out those that read no images. */
  images?: boolean;
  /** Leaves out all others. */
  only?: (id: string) => boolean;
  /** Has room for the details in a card beside the row that a pointer or the keys rest on. Without it, and for a finger, they open in the row, by a button there, or by one at the search for the keyboard. */
  beside?: boolean;
  /** The height it has, if not that of a sheet. */
  room?: number;
  /** Below the list. */
  foot?: JSX.Element;
  onCancel: () => void;
  onSelect: (id: string) => void;
}) {
  const { store } = props;
  const query = signal("");
  const listed = computed(() => listModels(store.models().filter(({ id, acceptsImages }) => (acceptsImages || !props.images) && (props.only?.(id) ?? true))));
  const byId = (id?: string) => listed().find(({ model }) => model.id === id)?.model;
  /** The row with the card, and the one that is opened. */
  const about = signal<string | undefined>(undefined);
  const opened = signal<string | undefined>(undefined);
  const highlighted = signal<string | undefined>(undefined);
  const toggle = (id: string) => opened.set(opened() === id ? undefined : id);
  /** Escape with the card open is asked of the card alone. As without it, it first clears what was typed. */
  const leave = () => { if (query()) about.set(undefined); else props.onCancel(); };
  const chosen = () => props.current ?? store.model();
  const current = computed(() => byId(chosen())?.id);
  const command = signal<CommandRef | undefined>(undefined);
  // The list may be open before there are models.
  effect(() => { const id = current(); if (id) command()?.highlight(id); });
  // A finger does not rest on a row, whatever else the device has.
  let rests = true;
  let resting: ReturnType<typeof setTimeout> | undefined;
  cleanup(() => clearTimeout(resting));
  const rest = (id?: string) => {
    clearTimeout(resting);
    // The list opens at the current one: nobody asked about it yet.
    if (!about() && id === current()) return;
    resting = setTimeout(() => {
      if (!rests) return;
      about.set(id);
      const shown = byId(id);
      if (shown) announce([shown.fullName, ...factsOf(shown).map(({ term, value }) => `${term}: ${value}`)].join(". "));
    }, about() ? 0 : 400);
  };
  /** The search, the list and what is below it then scroll as one. Beside its button there is always enough for a few models between them, at the usual text size. */
  const low = () => props.room ? props.room < LEAST * fontScale() : isLow();
  /** Under the head of a sheet. The same elements stay when a keyboard comes, or the search would lose the focus. */
  const most = () => low() ? undefined : props.room ?? windowSize().height * 0.88 - 72;
  /** The name has the line to itself, and what is said of the model stands below it. */
  const stacked = () => Math.min(windowSize().width, 352) / fontScale() < 240;
  return (
    <Scroll class="min-h-0 shrink" classList={{ grow: low() && !props.room }} keyboardShouldPersistTaps="handled" contentStyle={{ maxHeight: most() }}>
    <SheetHead />
    <View class="min-h-0 shrink" onTouchStart={() => { rests = false; about.set(undefined); }} onMouseMove={({ pointerType }) => { rests = pointerType !== "touch"; }}>
      <Command
        ref={(list) => command.set(list)}
        class="min-h-0 shrink"
        autoFocus={!isPhone && windowSize().width >= 480}
        items={listed().map(({ model, group }) => {
          const { note } = remarksOn(model);
          return {
            id: model.id, label: [plainName(model), TEE, model.uncensored && t("models.uncensored"), note && t(note)].filter(Boolean).join(", "),
            keywords: [model.id, model.name, model.maker ?? "", model.description ?? ""],
            group: t(`models.group.${group}`), checked: model.id === chosen(),
          };
        })}
        placeholder={t("models.search")}
        accessibilityLabel={t("models.title")}
        searchAccessibilityLabel={t("models.search")}
        onCancel={props.onCancel}
        onQueryChange={(event) => query.set(event.query)}
        onSelect={({ id }) => props.onSelect(id)}
        onHighlightChange={(event) => { highlighted.set(event.highlighted ?? undefined); if (props.beside) rest(highlighted()); }}
        searchPrefix={<Icon source={icons.search} muted />}
        // Nothing in a row can take the focus, so this one button is for the row that the keys are on. It shows once reached.
        searchSuffix={<If when={props.beside ? undefined : byId(highlighted())}>
          {(shown) => <View class="-mr-2 opacity-0 focus-within:opacity-100"><IconButton ghost size="sm" icon={icons.info} label={t("models.details", { name: shown().name })} onPress={() => toggle(shown().id)} /></View>}
        </If>}
        searchBarClass="flex-row items-center gap-2.5 border-b border-border px-4"
        searchClass={`h-(--touch) min-w-0 flex-1 ${CONTROL_TEXT} text-foreground placeholder:text-muted-foreground`}
        listClass={low() ? "shrink-0 p-1" : "max-h-80 min-h-0 shrink p-1"}
        separator={false}
        groupClass="px-3 pt-2 pb-1 text-xs text-muted-foreground"
        // The highlight follows the pointer and the keys, so there is one.
        itemClass="group min-h-(--height-nav) pointer-coarse:min-h-(--touch) flex-row items-center rounded-(--radius-nav) px-3 py-1 focus:bg-popover-accent"
        renderItem={(entry) => {
          const item = () => byId(entry.id);
          const note = () => item() && remarksOn(item()!).note;
          let line: ViewRef | undefined;
          // Where all of it scrolls as one, the list brings no row into view by itself.
          effect(() => { if (low() && highlighted() === entry.id) void line?.measure().then(() => line?.reveal({ vertical: "nearest", animated: false })); });
          return (
            <View ref={(view: ViewRef) => { line = view; }} class="-my-1 min-w-0 flex-1 gap-1 py-1">
              <View class="w-full min-w-0 flex-row items-center gap-2">
                <View class="min-w-0 flex-1">
                  <View classList={{ "flex-row items-center gap-2": !stacked(), "items-start gap-1": stacked() }}>
                    <Text class="min-w-0 shrink text-sm text-foreground">{item() && plainName(item()!)}</Text>
                    <TeeMark />
                  </View>
                  <If when={stacked() ? note() : undefined}>{(short) => <Text class="text-xs leading-4 text-muted-foreground">{t(short())}</Text>}</If>
                </View>
                <If when={stacked() ? undefined : note()}>{(short) => <Text class="shrink-0 text-xs text-muted-foreground">{t(short())}</Text>}</If>
                <If when={entry.id === chosen()}><Icon source={icons.check} /></If>
                {/* Nothing hovers on a touch screen, however wide it is. */}
                <View accessibilityElementsHidden testID={`about-${entry.id}`} tooltip={<Hint label={t("models.details", { name: item()?.name ?? "" })} />}
                  onPress={() => toggle(entry.id)}
                  class={`size-(--height-button) pointer-coarse:size-(--touch) -my-1 -mr-2 pointer-coarse:-ml-2 shrink-0 items-center justify-center rounded-(--radius-control) hover:bg-foreground/8 pointer-coarse:hover:bg-transparent ${props.beside ? "hidden pointer-coarse:flex" : ""}`}><Icon source={icons.info} muted /></View>
              </View>
              <If when={opened() === entry.id ? item() : undefined}>{(shown) => <View class="pb-2"><Facts of={shown()} /></View>}</If>
              {/* Over the row, not around it: around it, it would take the tap that chooses the model. */}
              <If when={props.beside && about() === entry.id && opened() !== entry.id ? item() : undefined}>
                {(shown) => (
                  <HoverCard open onOpenChange={({ reason }) => { if (reason === "cancel") leave(); }} openDelay={Infinity} placement="left" align="start" offset={20} margin={8}
                    class="absolute inset-0" style={{ pointerEvents: "none" }} trigger={<View class="size-full" />}
                    {...popup(`w-76 rounded-(--radius-popup) ${FLOATING} p-3`)}>
                    <View testID="model-facts" class="gap-2">
                      <Text class="text-sm font-semibold text-foreground">{shown().fullName}</Text>
                      <Facts of={shown()} />
                    </View>
                  </HoverCard>
                )}
              </If>
            </View>
          );
        }}
        empty={<Text role="status" class="px-4 py-6 text-center text-sm text-muted-foreground">{t(areComing(store) ? "models.loading" : store.models().length ? "models.noMatch" : "models.none")}</Text>}
      />
      {props.foot}
    </View>
    </Scroll>
  );
}

/** What is known of a model. The service lists only those that the gateway holds to its signed list of accepted releases (`held` in link.rs), so where they run is the same for all. */
const factsOf = (model: ChatModel) => [
  { term: t("models.runsIn"), value: t("models.secureHardware"), secure: true },
  { term: t("models.maker"), value: model.maker },
  { term: t("models.reads"), value: t(model.acceptsImages ? "models.textAndImages" : "models.textOnly") },
  { term: t("models.context"), value: model.contextLength && t("models.tokens", { count: formatCompact(model.contextLength) }) },
  { term: t("models.price"), value: model.price && t("models.priceValue", { input: shortCurrency(model.price.input), output: shortCurrency(model.price.output) }) },
].filter(({ value }) => value);

function Facts(props: { of: ChatModel }) {
  return (
    <View class="gap-2">
      <If when={remarksOn(props.of).about}>{(text) => <Text class="text-xs leading-4 text-muted-foreground">{t(text())}</Text>}</If>
      <View class="gap-1">
        <Each of={factsOf(props.of)} key={({ term }) => term}>
          {(fact) => (
            <View class="flex-row gap-2">
              <Text class="w-14 shrink-0 text-xs leading-4 text-muted-foreground">{fact().term}</Text>
              <Text class={`min-w-0 flex-1 text-xs leading-4 ${"secure" in fact() ? "text-success" : "text-foreground"}`}>{fact().value}</Text>
            </View>
          )}
        </Each>
      </View>
    </View>
  );
}
