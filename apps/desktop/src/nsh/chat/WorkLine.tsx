// The line under the message box: where models work in the open chat, whether they search the web, and which model answers.
import { type JSX, Text, View } from "nsh";
import { ActionMenu, type ActionSection, Hint, Icon, icons, LIT_QUIET, PressTarget } from "../ui";
import { notify } from "../ui/Notifications";
import { hasComputer } from "./Computer";
import { t } from "./i18n";
import type { Asks, ChatStore } from "./store";
import { turnSearchOn } from "./WebSearch";

/** Where the computer has its files. services/computer makes it, and models are told of it. */
const FOLDER = "/workspace";
/** Why the user cannot have it, whatever they choose. */
const BARS = { temporary: "computer.temporary", otherModel: "computer.otherModel", settings: "computer.offInSettings", research: "computer.research" } as const;
/** What else is to know of it in the menu. */
const NOTES = { on: "place.about", off: "place.about", preparing: "place.about", offline: "place.offlineAbout", unavailable: "computer.unavailable" } as const;

const PART = `h-7 pointer-coarse:h-(--touch) flex-row items-center gap-1.5 rounded-(--radius-control) px-1.5 ${LIT_QUIET} focus-visible:ring-2 focus-visible:ring-ring`;

interface LineProps {
  store: ChatStore;
  /** What is being written there. */
  asks: Asks;
  /** Without room for the folder, and for the word beside the globe. */
  short: boolean;
  onDone: () => void;
}

export function WorkLine(props: LineProps & { /** The model. */ children?: JSX.Element }) {
  const { store } = props;
  return (
    // It is as high before the service has said what it offers.
    <View role="group" accessibilityLabel={t("place.line")} class="min-h-7 pointer-coarse:min-h-(--touch) w-full cursor-default flex-row items-center gap-1 px-1">
      <If when={store.features().workspace}><Place {...props} /></If>
      <If when={store.features().search}><Search {...props} /></If>
      <View class="min-w-0 flex-1 items-end">{props.children}</View>
    </View>
  );
}

function Place(props: LineProps) {
  const { store } = props;
  const use = () => store.computerUse(props.asks);
  const bar = () => { const is = use(); return is in BARS ? t(BARS[is as keyof typeof BARS]) : undefined; };
  const isCloud = () => !bar() && use() !== "off";
  /** Something that happens with it, or is wrong. A run that has begun keeps it, whatever is chosen meanwhile. */
  const state = () => {
    const is = use();
    if (is === "offline") return t("place.offline");
    if (hasComputer(store.messages().at(-1))) return t(isCloud() ? "place.inUse" : "place.ending");
    return is === "preparing" || is === "unavailable" ? t(`place.${is}`) : undefined;
  };
  const beside = () => props.short && !isCloud() ? undefined : state() ?? (isCloud() && !props.short ? FOLDER : undefined);
  const name = () => t(isCloud() ? "place.cloud" : "place.none");
  /** With a state beside it a narrow line has room for one word. */
  const seen = () => props.short && isCloud() && state() ? t("place.cloudShort") : name();
  const choose = (cloud: boolean) => { store.setChatComputer(cloud); props.onDone(); };
  // A folder of this device will be one more place here.
  const places = (): ActionSection[] => [{ title: t("place.title"), detail: bar() ?? t(NOTES[use() as keyof typeof NOTES]), actions: [
    { label: t("place.cloud"), value: FOLDER, icon: icons.monitor, symbol: "desktopcomputer", checked: isCloud(), disabled: Boolean(bar()), onSelect: () => choose(true) },
    { label: t("place.none"), icon: icons.x, symbol: "xmark", checked: !isCloud(), disabled: Boolean(bar()), onSelect: () => choose(false) },
  ] }];
  return (
    <ActionMenu placement="top" sections={places()} class={`${PART} shrink-0 aria-expanded:bg-foreground/8`}
      label={[`${t("place.title")}: ${name()}`, isCloud() && FOLDER, state() ?? bar() ?? (use() === "on" && t("place.on"))].filter(Boolean).join(", ")}>
      <Icon source={icons.monitor} size={14} muted />
      <Text class={`text-xs ${isCloud() ? "text-foreground" : "text-muted-foreground"}`}>{seen()}</Text>
      <If when={beside()}>{(words) => <Text class="text-xs text-muted-foreground">{words()}</Text>}</If>
      <Icon source={icons.chevronDown} size={12} muted />
    </ActionMenu>
  );
}

/** Off, the globe is struck through, as a microphone is. */
function Search(props: LineProps) {
  const { store } = props;
  const plans = () => props.asks.research && store.researches(props.asks.model) && !store.selected().temporary;
  const can = () => store.searches(props.asks.model) && !plans();
  /** Why it stays off, whatever the user chose for the chat. */
  const why = () => plans() ? t("webSearch.plan") : store.models().some(({ id }) => id === props.asks.model) && !can() ? t("webSearch.otherModel") : undefined;
  const isOn = () => Boolean(store.selected().search) && can();
  const press = () => {
    const reason = why();
    if (reason) return notify(reason, "passing");
    void (store.selected().search ? Promise.resolve(store.engine.setSearch(false)) : turnSearchOn(store)).then(props.onDone);
  };
  return (
    <PressTarget role="switch" accessibilityLabel={[t("webSearch.on"), why()].filter(Boolean).join(". ")} accessibilityState={{ checked: isOn() }}
      tooltip={<Hint label={why() ?? t(isOn() ? "webSearch.isOn" : "webSearch.isOff")} />} onPress={press} class={`${PART} shrink-0 justify-center ${props.short ? "pointer-coarse:w-(--touch)" : ""}`}>
      <Icon source={isOn() ? icons.globe : icons.globeOff} size={props.short ? 16 : 14} muted={!isOn()} />
      <If when={!props.short}><Text class={`text-xs ${isOn() ? "text-foreground" : "text-muted-foreground"}`}>{t("webSearch.short")}</Text></If>
    </PressTarget>
  );
}
