// The line under the message box: where models work in the open chat, and whether they search the web.
import { Text, View } from "nsh";
import { ActionMenu, type ActionSection, Hint, Icon, icons, LIT_QUIET, PressTarget } from "../ui";
import { notify } from "../ui/Notifications";
import { hasComputer } from "./Computer";
import { t } from "./i18n";
import type { ChatStore, ComputerUse } from "./store";
import { turnSearchOn } from "./WebSearch";

/** Where the computer has its files. services/computer makes it, and models are told of it. */
const FOLDER = "/workspace";
/** The user cannot have it there now, whatever they choose. */
const WHY = { temporary: "computer.temporary", otherModel: "computer.otherModel", settings: "computer.offInSettings", unavailable: "computer.unavailable", research: "computer.research" } as const;
const isBarred = (use: ComputerUse): use is keyof typeof WHY => use in WHY;

const PART = `h-7 pointer-coarse:h-(--touch) min-w-0 flex-row items-center gap-1.5 rounded-(--radius-control) px-1.5 ${LIT_QUIET} focus-visible:ring-2 focus-visible:ring-ring`;

/** `short`: there is only room for a few words. */
export function WorkLine(props: { store: ChatStore; short: boolean; onDone: () => void }) {
  const { store } = props;
  return (
    // It keeps its place until the service has said what it offers.
    <View role="group" accessibilityLabel={t("place.line")} class="h-7 pointer-coarse:h-(--touch) w-full cursor-default flex-row items-center gap-1 px-1">
      <If when={store.features().workspace}><Place store={store} short={props.short} onDone={props.onDone} /></If>
      <If when={store.features().search}><Search store={store} short={props.short} onDone={props.onDone} /></If>
    </View>
  );
}

function Place(props: { store: ChatStore; short: boolean; onDone: () => void }) {
  const { store } = props;
  const inUse = () => hasComputer(store.messages().at(-1));
  const use = store.computerUse;
  const isCloud = () => ["on", "preparing", "offline"].includes(use());
  const name = (short = props.short) => t(!isCloud() ? "place.none" : short ? "place.cloudShort" : "place.cloud");
  /** What is to know of it now. A run that has begun keeps the computer, whatever is chosen meanwhile. */
  const now = (short = props.short) => {
    const is = inUse() ? isCloud() ? "inUse" : "ending" : use();
    return is === "off" ? "" : t(`place.${is}${short ? "Short" : ""}`);
  };
  const choose = (cloud: boolean) => { store.setChatComputer(cloud); props.onDone(); };
  // A folder of this device will be one more place here.
  const places = (): ActionSection[] => {
    const why = use();
    const barred = isBarred(why);
    return [{ title: t("place.title"), detail: t(barred ? WHY[why] : "place.about"), actions: [
      { label: t("place.cloud"), icon: icons.monitor, symbol: "desktopcomputer", checked: isCloud(), disabled: barred, onSelect: () => choose(true) },
      { label: t("place.none"), icon: icons.x, symbol: "xmark", checked: !isCloud(), disabled: barred, onSelect: () => choose(false) },
    ] }];
  };
  return (
    <ActionMenu placement="top" sections={places()} class={`${PART} shrink aria-expanded:bg-foreground/8`}
      label={[`${t("place.title")}: ${name(false)}`, isCloud() && FOLDER, now(false)].filter(Boolean).join(", ")}>
      <Icon source={icons.monitor} size={14} muted />
      <Text class={`shrink-0 text-xs ${isCloud() ? "text-foreground" : "text-muted-foreground"}`}>{name()}</Text>
      <If when={isCloud() || now()}><Text class="min-w-0 shrink truncate text-xs text-muted-foreground">{`${isCloud() ? `${FOLDER} ` : ""}· ${now()}`}</Text></If>
      <Icon source={icons.chevronDown} size={12} muted />
    </ActionMenu>
  );
}

function Search(props: { store: ChatStore; short: boolean; onDone: () => void }) {
  const { store } = props;
  const researches = () => store.researching() && store.researches(store.model()) && !store.selected().temporary;
  /** Why it is as it is, whatever the user chose for the chat. */
  const fixed = () => researches() ? t("webSearch.research") : store.selectedModel() && !store.searches(store.model()) ? t("webSearch.otherModel") : undefined;
  const isOn = () => researches() || (Boolean(store.selected().search) && store.searches(store.model()));
  const press = () => {
    const why = fixed();
    if (why) return notify(why, "passing");
    void (store.selected().search ? Promise.resolve(store.engine.setSearch(false)) : turnSearchOn(store)).then(props.onDone);
  };
  return (
    <PressTarget role="switch" accessibilityLabel={[t("webSearch.on"), fixed()].filter(Boolean).join(". ")} accessibilityState={{ checked: isOn() }}
      tooltip={fixed() ? <Hint label={fixed()!} /> : undefined} onPress={press} class={`${PART} shrink-0`}>
      <Icon source={icons.globe} size={14} muted />
      <Text class={`text-xs ${isOn() ? "text-foreground" : "text-muted-foreground"}`}>{t(`webSearch.line.${isOn() ? "on" : "off"}${props.short ? "Short" : ""}`)}</Text>
    </PressTarget>
  );
}
