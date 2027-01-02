// The line under the message box: where models work in the open chat, whether they search the web, and which model answers.
import { type JSX, Text, View } from "nsh";
import { type Action, ActionMenu, type ActionSection, Hint, Icon, icons, LIT_QUIET, PressTarget } from "../ui";
import { notify } from "../ui/Notifications";
import { hasComputer } from "./Computer";
import { startFoldersOver } from "./folders-over";
import { t } from "./i18n";
import type { Asks, ChatStore } from "./store";
import { turnSearchOn } from "./WebSearch";

/** Where the computer has its files. services/computer makes it, and models are told of it. */
const FOLDER = "/workspace";
/** Why the user cannot have it, whatever they choose. */
const BARS = { temporary: "computer.temporary", otherModel: "computer.otherModel", settings: "computer.offInSettings", research: "computer.research" } as const;
/** The same where a folder could be chosen too. */
const BARS_ALL = { noKeyStore: "folder.noKeyStore", lostKey: "folder.lostKey", unavailable: "folder.unavailable", temporary: "place.temporary", otherModel: "place.otherModel", research: "place.research" } as const;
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
      <If when={store.features().workspace || store.features().folder || store.foldersOn().length}><Place {...props} /></If>
      <If when={store.features().search}><Search {...props} /></If>
      <View class="min-w-0 flex-1 items-end">{props.children}</View>
    </View>
  );
}

/** The cloud computer or folders of this device: a reply works in one of the two, so choosing one takes the other off. */
function Place(props: LineProps) {
  const { store } = props;
  const hasCloud = () => Boolean(store.features().workspace);
  const on = store.foldersOn;
  const folders = () => store.features().folder || on().length ? store.folders : undefined;
  const use = () => store.computerUse(props.asks);
  const folderUse = () => store.folderUse(props.asks);
  const folderBar = () => { const is = folders() && folderUse(); return is && is in BARS_ALL ? t(BARS_ALL[is as keyof typeof BARS_ALL]) : undefined; };
  /** Why neither can be chosen, or not the computer. */
  const bar = () => { const is = use(); return is in BARS ? folderUse() in BARS ? folderBar()! : t(BARS[is as keyof typeof BARS]) : hasCloud() ? undefined : folderBar(); };
  const isCloud = () => hasCloud() && !on().length && !bar() && use() !== "off";
  /** Something that happens with it, or is wrong. A run that has begun keeps it, whatever is chosen meanwhile. */
  const state = () => {
    if (on().length) {
      const is = folderUse();
      return is === "on" ? undefined : t(is === "offline" ? "place.offline" : is === "gone" ? "folder.gone" : "place.unavailable");
    }
    const is = hasCloud() ? use() : folderUse();
    if (is === "offline") return t("place.offline");
    if (hasComputer(store.messages().at(-1))) return t(isCloud() ? "place.inUse" : "place.ending");
    return is === "preparing" || is === "unavailable" ? t(`place.${is}`) : undefined;
  };
  const beside = () => props.short && !isCloud() && !on().length ? undefined : state() ?? (isCloud() && !props.short ? FOLDER : undefined);
  /** Folders are on a computer too, so beside them it is not called that. */
  const none = () => folders() ? "folder.none" : "place.none";
  const name = () => on().map((folder) => folder.name).join(", ") || t(isCloud() ? "place.cloud" : none());
  /** With a state beside it a narrow line has room for one word. */
  const seen = () => on().length > 1 ? `${on()[0]!.name} +${on().length - 1}` : props.short && isCloud() && state() ? t("place.cloudShort") : name();
  const fail = () => notify(t("folder.addFailed"), "danger");
  const choose = async (cloud: boolean) => {
    const chat = store.selected().id;
    for (const { id } of on()) await folders()!.remove(chat, id);
    if (hasCloud() && store.selected().id === chat) store.setChatComputer(cloud);
    props.onDone();
  };
  const known = (): Action[] => (folders()?.trusted() ?? []).map(({ id, name, path, available }, _, all) => {
    const isOn = on().some((folder) => folder.id === id);
    return {
      // Two of one name are told apart by where they are.
      label: all.filter((other) => other.name === name).length > 1 ? path : name,
      value: available ? undefined : t("folder.gone"), icon: icons.folder, checked: isOn,
      // One that is on can always be taken off.
      disabled: !isOn && (!available || Boolean(folderBar()) || folders()!.full(store.selected().id)),
      onSelect: () => void folders()![isOn ? "remove" : "add"](store.selected().id, id).then(props.onDone, fail),
    };
  });
  const add = (): Action => folders()!.blocked() === "lostKey" ? { label: t("folder.startOver"), icon: icons.trash, onSelect: () => void startFoldersOver(store).then(props.onDone) } : ({
    label: t("folder.add"), icon: icons.folderPlus, disabled: Boolean(folderBar()) || folders()!.full(store.selected().id),
    onSelect: () => void folders()!.choose(store.selected().id).then(props.onDone, fail),
  });
  /** Of what is checked. */
  const about = () => on().length ? folderBar() ?? t("folder.about") : bar() ?? (isCloud() ? t(NOTES[use() as keyof typeof NOTES]) : undefined);
  const places = (): ActionSection[] => [{ title: t("place.title"), detail: about(), actions: [
    ...hasCloud() ? [{ label: t("place.cloud"), value: FOLDER, icon: icons.monitor, symbol: "desktopcomputer", checked: isCloud(), disabled: use() in BARS, onSelect: () => void choose(true) }] : [],
    ...known(),
    { label: t(none()), icon: icons.x, symbol: "xmark", checked: !isCloud() && !on().length, disabled: !on().length && Boolean(bar()), onSelect: () => void choose(false) },
  ] }, ...folders() ? [{ ...folders()!.blocked() && { title: t("folder.trusted"), detail: folderBar() }, actions: [add()] }] : []];
  const quiet = () => !isCloud() && !on().length;
  return (
    <ActionMenu offset={6} sections={places()} class={`${PART} min-w-0 aria-expanded:bg-foreground/8 ${on().length ? "" : "shrink-0"}`}
      label={[`${t("place.title")}: ${name()}`, isCloud() && FOLDER, state() ?? (on().length ? undefined : bar()) ?? (isCloud() && use() === "on" && t("place.on"))].filter(Boolean).join(", ")}>
      <Icon source={on().length || !hasCloud() ? icons.folder : icons.monitor} size={14} muted />
      <Text class={`max-w-48 truncate text-xs ${quiet() ? "text-muted-foreground" : "text-foreground"}`}>{seen()}</Text>
      <If when={beside()}>{(words) => <Text class="shrink-0 text-xs text-muted-foreground">{words()}</Text>}</If>
      <Icon source={icons.chevronDown} size={12} muted />
    </ActionMenu>
  );
}

/** Off, the globe is struck through, as a microphone is. */
function Search(props: LineProps) {
  const { store } = props;
  const plans = () => props.asks.research;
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
