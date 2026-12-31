import { cleanup, computed, type JSX, signal, Text, View, type ViewRef, windowSize } from "nsh";
import { Command, Popover } from "nsh/base";
import { Icon, IconButton, icons, isPhone, ModelMark, Segmented, SheetFrame } from "../ui";
import { t } from "./i18n";
import { type ListedModel, listModels, modelName } from "./models";
import type { ChatStore } from "./store";

/** The list and the details beside it, with the margins. */
const WIDE = 720;
/** The least height the list is of use in: the search, a few models and how long they think. */
const LEAST = 300;

export function ModelPicker(props: { store: ChatStore; /** The message box around it. The list opens beside it, so that the text stays in view. */ box?: ViewRef }) {
  const { store } = props;
  const open = signal(false);
  /** The height beside the message box. */
  const room = signal<number | undefined>(undefined);
  const inSheet = signal(isPhone);
  const label = () => store.models().length ? modelName(store.models(), store.model()) : t(store.channel().state === "verifying" ? "models.loading" : "models.none");
  /** Said only when it is not the usual one. */
  const thinking = () => {
    const level = store.thinking()?.levels.find(({ value }) => value === store.thinking()?.chosen);
    return level && t(level.name === "thinking.off" ? "thinking.none" : level.name === "thinking.on" ? "thinking.title" : level.name);
  };
  const narrow = () => windowSize().width < 480;
  /** Beside the box, on the side with more room. A sheet where neither has enough, and in a narrow window, as in the phone app: the keyboard would cover a list below the box of a new chat. */
  const show = async (next: boolean) => {
    if (!next || !store.models().length) { open.set(false); return; }
    const at = isPhone || narrow() ? undefined : await props.box?.measure();
    const above = at?.pagePosition.y ?? 0;
    const below = at ? windowSize().height - above - at.bounds.size.height : 0;
    inSheet.set(Math.max(above, below) < LEAST);
    open.set(true);
  };
  const button = (onPress?: () => void) => (
    <View role="button" focusable accessibilityLabel={[t("models.label", { name: label() }), thinking() && t("thinking.label", { level: thinking()! })].filter(Boolean).join(", ")} onPress={onPress}
      class="min-h-(--height-input) pointer-coarse:min-h-(--touch) max-w-full flex-row items-center gap-1.5 rounded-(--radius-control) px-2 hover:bg-muted focus-visible:ring-2 focus-visible:ring-ring aria-expanded:bg-muted">
      {/* A narrow composer has room for the name alone, on two lines: its end tells an uncensored model from the other. */}
      <If when={narrow() ? undefined : store.model()}>{(id) => <ModelMark id={id()} />}</If>
      <View class="min-w-0 shrink" classList={{ "flex-row items-center gap-1.5": !narrow() }}>
        <Text class={`min-w-0 shrink text-foreground ${narrow() ? "text-xs leading-4" : "text-sm"}`} style={{ numberOfLines: narrow() ? 2 : 1 }}>{label()}</Text>
        <If when={thinking()}>{(level) => <Text class={`shrink-0 text-muted-foreground ${narrow() ? "text-xs leading-4" : "text-sm"}`}>{level()}</Text>}</If>
      </View>
      <Icon source={icons.chevronDown} size={14} muted />
    </View>
  );
  const list = (beside: boolean) => <ModelList store={store} beside={beside} foot={<Thinking store={store} />} onCancel={() => open.set(false)} onSelect={(id) => { store.chooseModel(id); open.set(false); }} />;
  const sheet = <If when={open() && inSheet()}><SheetFrame open title={t("models.title")} onClose={() => open.set(false)}>{list(false)}</SheetFrame></If>;
  if (isPhone) return <>{button(() => void show(true))}{sheet}</>;
  return <>
    <Popover
      open={open() && !inSheet()}
      onOpenChange={({ open: next }) => void show(next)}
      anchor={props.box} placement="top" align="end" offset={6} margin={8}
      onPosition={({ available }) => room.set(available.height)}
      popupStyle={{ maxHeight: room() }}
      popupClass="max-w-full overflow-hidden rounded-(--radius-popup) border border-border bg-popover shadow-lg"
      trigger={button()}
    >
      {list(windowSize().width >= WIDE)}
    </Popover>
    {sheet}
  </>;
}

/** How long the chosen model thinks. */
function Thinking(props: { store: ChatStore }) {
  const { store } = props;
  return (
    <If when={store.thinking()}>
      {(thinking) => {
        const usual = () => thinking().levels.find(({ value }) => value && value === thinking().usual);
        return (
          <View class="shrink-0 gap-2 border-t border-border px-4 py-3">
            <View class="flex-row items-center justify-between gap-2">
              <Text class="text-sm text-foreground">{t("thinking.title")}</Text>
              <If when={usual()}>{(level) => <Text class="text-xs text-muted-foreground">{t("thinking.default", { level: t(level().name) })}</Text>}</If>
            </View>
            <Segmented label={t("thinking.title")} value={thinking().chosen ?? thinking().usual} onChange={store.chooseThinking}
              options={thinking().levels.map(({ value, name }) => ({ value, label: t(name) }))} />
            <Text class="text-xs leading-4 text-muted-foreground">{t("thinking.cost")}</Text>
          </View>
        );
      }}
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
  /** Shows the details beside the list, of the model the pointer or the keys rest on. Without it, each row has a button for them, and the search one for the keyboard. */
  beside?: boolean;
  /** Below the list. */
  foot?: JSX.Element;
  onCancel: () => void;
  onSelect: (id: string) => void;
}) {
  const { store } = props;
  const listed = computed(() => listModels(store.models().filter(({ acceptsImages }) => acceptsImages || !props.images)));
  const byId = (id?: string) => listed().find(({ model }) => model.id === id);
  const about = signal<string | undefined>(undefined);
  const highlighted = signal<string | undefined>(undefined);
  const toggle = (id: string) => about.set(about() === id ? undefined : id);
  const current = () => props.current ?? store.model();
  let resting: ReturnType<typeof setTimeout> | undefined;
  cleanup(() => clearTimeout(resting));
  const rest = (id?: string) => {
    clearTimeout(resting);
    // The list opens at the current one: nobody asked about it yet.
    if (!about() && id === current()) return;
    resting = setTimeout(() => about.set(id), about() ? 0 : 400);
  };
  return (
    // Details on the left: the popup is held at its right edge, so the list stays under the pointer.
    <View class="min-h-0 shrink flex-row-reverse">
      <View class={`min-h-0 ${props.beside ? "w-88" : "w-90 max-w-full flex-1"}`}>
      <Command
        ref={(list) => { if (byId(current())) list.highlight(current()); }}
        class="min-h-0 shrink"
        autoFocus={!isPhone && windowSize().width >= 480}
        items={listed().map(({ model, group, note }) => ({
          id: model.id, label: [model.name, note && t(note)].filter(Boolean).join(", "),
          keywords: [model.id, model.maker ?? "", model.description ?? ""], group: t(`models.group.${group}`), checked: model.id === current(),
        }))}
        placeholder={t("models.search")}
        accessibilityLabel={t("models.title")}
        searchAccessibilityLabel={t("models.search")}
        onCancel={props.onCancel}
        onSelect={({ id }) => props.onSelect(id)}
        onHighlightChange={(event) => { highlighted.set(event.highlighted ?? undefined); if (props.beside) rest(highlighted()); }}
        searchPrefix={<Icon source={icons.search} muted />}
        // Nothing in a row can take the focus, so this one button is for the row that the keys are on. It shows once reached.
        searchSuffix={<If when={props.beside ? undefined : byId(highlighted())}>
          {(shown) => <View class="-mr-2 opacity-0 focus-within:opacity-100"><IconButton ghost size="sm" icon={icons.info} label={t("models.details", { name: shown().model.name })} onPress={() => toggle(shown().model.id)} /></View>}
        </If>}
        searchBarClass="flex-row items-center gap-2.5 border-b border-border px-4"
        searchClass="h-(--touch) min-w-0 flex-1 text-sm text-foreground placeholder:text-muted-foreground"
        listClass="max-h-100 min-h-0 shrink p-1.5"
        separator={false}
        groupClass="px-2.5 pt-3 pb-1 text-xs text-muted-foreground"
        itemClass="group min-h-(--height-nav) pointer-coarse:min-h-(--touch) flex-row items-center rounded-(--radius-nav) px-2.5 py-1.5 hover:bg-accent focus:bg-accent"
        renderItem={(entry) => {
          const item = () => byId(entry.id);
          return (
            <View class="min-w-0 flex-1 gap-1.5">
              <View class="min-w-0 flex-row items-center gap-2">
                <ModelMark id={entry.id} />
                {/* The heading of the uncensored ones says it already. */}
                <Text class="min-w-0 flex-1 text-sm text-foreground">{item()?.group === "uncensored" ? item()?.model.name.replace(" Uncensored", "") : item()?.model.name}</Text>
                <If when={item()?.note}>{(note) => <Text class="shrink-0 text-xs text-muted-foreground">{t(note())}</Text>}</If>
                <If when={entry.id === current()}><Icon source={icons.check} /></If>
                <If when={!props.beside}>
                  <View accessibilityElementsHidden testID={`about-${entry.id}`} tooltip={t("models.details", { name: item()?.model.name ?? "" })}
                    onPress={() => toggle(entry.id)}
                    class="size-(--height-button) pointer-coarse:size-(--touch) -my-1.5 -mr-2 pointer-coarse:-ml-2 shrink-0 items-center justify-center rounded-(--radius-control) hover:bg-muted"><Icon source={icons.info} muted /></View>
                </If>
              </View>
              <If when={!props.beside && about() === entry.id ? item() : undefined}>{(shown) => <View class="pl-8 pb-2"><Facts of={shown()} /></View>}</If>
            </View>
          );
        }}
        empty={<Text class="px-4 py-6 text-center text-sm text-muted-foreground">{t("models.noMatch")}</Text>}
      />
      {props.foot}
      </View>
      <If when={props.beside ? byId(about()) : undefined}>
        {(shown) => (
          <View accessibilityLiveRegion="polite" class="w-72 gap-3 border-r border-border p-4">
            <Text class="text-sm font-semibold text-foreground">{shown().model.name}</Text>
            <Facts of={shown()} />
          </View>
        )}
      </If>
    </View>
  );
}

const count = (tokens: number) => new Intl.NumberFormat(t("language.tag"), { notation: "compact", maximumSignificantDigits: 2 }).format(tokens);
const dollars = (price: number) => new Intl.NumberFormat(t("language.tag"), { style: "currency", currency: "USD", maximumFractionDigits: 6 }).format(price);

function Facts(props: { of: ListedModel }) {
  const { model, about } = props.of;
  const facts = () => [
    { term: t("models.fullName"), value: model.fullName !== model.name && model.fullName },
    { term: t("models.maker"), value: model.maker },
    { term: t("models.reads"), value: t(model.acceptsImages ? "models.textAndImages" : "models.textOnly") },
    { term: t("models.context"), value: model.contextLength && t("models.tokens", { count: count(model.contextLength) }) },
    { term: t("models.price"), value: model.price && t("models.priceValue", { input: dollars(model.price.input), output: dollars(model.price.output) }) },
  ];
  return (
    <View class="gap-3">
      <If when={about}>{(text) => <Text class="text-xs leading-5 text-muted-foreground">{t(text())}</Text>}</If>
      <View class="gap-1.5">
        <Each of={facts().filter(({ value }) => value)} key={({ term }) => term}>
          {(fact) => (
            <View class="flex-row gap-3">
              <Text class="w-16 shrink-0 text-xs leading-5 text-muted-foreground">{fact().term}</Text>
              <Text class="min-w-0 flex-1 text-xs leading-5 text-foreground">{fact().value}</Text>
            </View>
          )}
        </Each>
      </View>
    </View>
  );
}
