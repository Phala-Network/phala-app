import { cleanup, computed, context, keyboardFrame, platform, safeArea, Scroll, type Signal, signal, Text, View, windowSize, type JSX, type ViewRef } from "nsh";
import { Dialog as SystemSheet, Sheet as BottomSheet } from "nsh/base";
import { IconButton } from "./Button";
import { Dialog } from "./Dialog";
import { icons } from "./icons";
import { labels } from "./labels";
import { Layer } from "./Layer";
import { PANEL } from "./motion";
import { Notifications } from "./Notifications";
import { isMobileApp } from "./platform";
import { isCramped, isLow, isTiny } from "./room";

/** A workspace can defer menu commands while a page owns a sheet. */
export const PageSheets = context<(() => () => void) | undefined>(undefined);

/** Names what scrolls in a sheet. */
const Title = context((): string => "");

/** The head of the sheet around it, and how many take it along: a new part of it may come before the old one is gone. */
const Head = context<{ head: () => JSX.Element; taken: Signal<number>; /** How high the head is where it stands beside a column. */ room: () => number; /** Whether it does. */ beside: () => boolean } | undefined>(undefined);

/** At the top of what scrolls in a sheet: its head, where that and a field do not fit together. A finger moves nothing but what scrolls. */
export function SheetHead(): JSX.Element {
  const frame = Head();
  if (!frame) return null;
  frame.taken.update((count) => count + 1);
  cleanup(() => frame.taken.update((count) => count - 1));
  return <If when={isTiny() && !frame.beside()}>{frame.head()}</If>;
}

/** The place of a head that stands beside a column, over the part it names. */
export function SheetHeadRoom(): JSX.Element {
  const frame = Head();
  return <View class="shrink-0" style={{ height: frame?.room() ?? 0 }} />;
}

interface FrameProps {
  open: boolean;
  title: string;
  /** What its head says in place of the title: the open part. */
  heading?: string;
  description?: string;
  mark?: JSX.Element;
  /** Buttons in its head, before the one that closes it. */
  actions?: JSX.Element;
  /** Leave the keyboard with a field that moves into the sheet. */
  autoFocusClose?: boolean;
  /** For a column beside its content: wider, and as high as it may be whatever it shows. */
  wide?: boolean;
  /** The width of a column as high as the sheet, which the head stands beside. The head stays the same one without it. What is beside the column starts with a `SheetHeadRoom`. */
  column?: number;
  /** Over the whole screen, for a page of its own on a phone. */
  full?: boolean;
  /** At full height from the start on iPhone, for a question to be seen whole: at half height the rest is behind the buttons, with no hint of it. */
  tall?: boolean;
  onClose: () => void;
  children?: JSX.Element;
}

/** Beside a camera cut-out, for a phone held sideways. */
const SIDES = "pl-[env(safe-area-inset-left)] pr-[env(safe-area-inset-right)]";

/** The sheet itself: the system's on iPhone, from the bottom on Android, and a panel in the middle elsewhere. It has the whole screen where little height is left; what it holds stays the same meanwhile, with what was typed. */
function Panel(props: { open: boolean; title: string; wide?: boolean; full?: boolean; tall?: boolean; onClose: () => void; children?: JSX.Element }): JSX.Element {
  const onOpenChange = ({ open }: { open: boolean }) => { if (!open) props.onClose(); };
  const fills = () => props.full || isLow();
  if (platform.os === "ios") {
    return (
      <SystemSheet open={props.open} presentation={props.full ? "fullScreen" : "pageSheet"} detents={fills() || props.tall ? ["large"] : ["medium", "large"]} grabber={!props.full} accessibilityLabel={props.title} onOpenChange={onOpenChange}
        class={`flex-1 bg-dialog ${SIDES} pb-[env(safe-area-inset-bottom)] ${props.full ? "pt-[env(safe-area-inset-top)]" : "pt-3"}`}>
        <Layer />
        {/* The system lets the keyboard cover the foot of a sheet. */}
        <View class="min-h-0 grow shrink" style={{ paddingBottom: Math.max(0, keyboardFrame().height - safeArea().bottom) }}>{props.children}</View>
      </SystemSheet>
    );
  }
  if (platform.os === "android") {
    return (
      // It starts below the status bar by itself while the keyboard is up.
      <BottomSheet open={props.open} closeOnSwipe={!props.full} grabber accessibilityLabel={props.title} onOpenChange={onOpenChange}
        // Hidden, not taken away: NSH 0.12 would put it back below the content.
        grabberClass={fills() ? "hidden" : "mt-3 h-1 w-8 self-center rounded-full bg-muted-foreground"}
        popupClass={`bg-dialog ${SIDES} pb-[env(safe-area-inset-bottom)] ${!fills() ? "max-h-[92%] rounded-t-(--radius-sheet)" : keyboardFrame().height ? "h-full" : "h-full pt-[env(safe-area-inset-top)]"}`} backdropClass="bg-neutral-950/40">
        <Layer />
        <View class="min-h-0 shrink" classList={{ grow: fills() }}>{props.children}</View>
      </BottomSheet>
    );
  }
  return (
    <Dialog
      open={props.open}
      accessibilityLabel={props.title}
      onOpenChange={onOpenChange}
      class={fills() ? `size-full bg-dialog pt-[env(safe-area-inset-top)] ${SIDES}`
        : windowSize().width < 640 ? `mx-auto mb-0 mt-auto max-h-[90%] w-full shrink overflow-hidden rounded-t-(--radius-sheet) pb-[env(safe-area-inset-bottom)] ${PANEL}`
        : `m-auto max-h-[88%] w-[94%] ${props.wide ? "h-[680px] max-w-[900px]" : "max-w-xl"} shrink overflow-hidden rounded-(--radius-dialog) ${PANEL}`}
    >
      <View class="min-h-0 shrink" classList={{ grow: fills() || !!props.wide }} style={{ paddingBottom: fills() ? Math.max(keyboardFrame().height, safeArea().bottom) : 0 }}>{props.children}</View>
    </Dialog>
  );
}

/** Keep the same native dialog mounted when a sheet switches between list and editor. */
export function SheetFrame(props: FrameProps): JSX.Element {
  const register = PageSheets();
  if (register) cleanup(register());
  /** The first control has the focus at first, and Enter must not do one of the actions by surprise. */
  const focusClose = (close: ViewRef) => { if (props.actions && platform.desktop) requestAnimationFrame(() => { if (props.autoFocusClose !== false) close.focus(); }); };
  const taken = signal(0);
  const room = signal(0);
  const notices = signal(0);
  const beside = () => props.column !== undefined;
  const head = () => (
    <View class="gap-1 px-4 md:px-7" classList={{ "pb-2 pt-5": !isLow(), "py-1": isLow(), "absolute right-0 z-10": beside() }} style={{ left: props.column, top: beside() ? notices() : undefined }} onLayout={({ bounds }) => room.set(bounds.size.height)}>
      <View class="flex-row items-center justify-between gap-2">
        {props.mark}
        <Text role="header" class="min-w-0 flex-1 text-xl font-semibold tracking-[-0.015em] text-foreground" style={{ numberOfLines: isCramped() ? 1 : undefined }}>{props.heading ?? props.title}</Text>
        <View class="-mr-2 pointer-coarse:mr-[calc(-4px-var(--touch-over))] flex-row items-center gap-1 pointer-coarse:gap-0">{props.actions}<IconButton ref={focusClose} ghost size="sm" label={labels.close()} icon={icons.x} onPress={props.onClose} /></View>
      </View>
      <If when={isCramped() && keyboardFrame().height ? undefined : props.description}>
        <Text class="text-sm text-muted-foreground">{props.description}</Text>
      </If>
    </View>
  );
  return (
    <Panel open={props.open} title={props.title} wide={props.wide} full={props.full} tall={props.tall} onClose={props.onClose}>
      <If when={!(isTiny() && taken() && !beside())}>{head()}</If>
      <If when={props.open}><View onLayout={({ bounds }) => notices.set(bounds.size.height)}><Notifications inSheet /></View></If>
      <Title.Provider value={() => props.title}><Head.Provider value={{ head, taken, room, beside }}>{props.children}</Head.Provider></Title.Provider>
    </Panel>
  );
}

/** How far a sheet is scrolled, for one that comes back where it was. */
type Place = { offset: number };

/** What scrolls in a sheet. */
export function SheetScroll(props: { children?: JSX.Element; place?: Place; /** What stands over the head, and goes along with it. */ over?: () => JSX.Element }): JSX.Element {
  const { place } = props;
  const title = Title();
  return (
    // A Tab stop wherever there is a Tab key: Chromium and Firefox make it one anyway, Safari does not. On a phone it could hide the text inside from TalkBack.
    // On iPhone the system says how high the sheet is, not what it holds: there it fills it, so that the buttons stand at the foot.
    <Scroll keyboardShouldPersistTaps="handled" focusable={!isMobileApp} role={isMobileApp ? undefined : "group"} accessibilityLabel={isMobileApp ? undefined : title()} classList={{ grow: isLow() || platform.os === "ios" }} class="min-h-0 shrink focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring" contentOffset={place && { y: place.offset }} onScroll={place && (({ offset }) => { place.offset = offset.y; })}>
      <SheetHead />
      <If when={isTiny()}>{props.over?.()}</If>
      <View class="px-4 md:px-7" classList={{ "pb-6 pt-3": !isCramped(), "py-2": isCramped() }}>{props.children}</View>
    </Scroll>
  );
}

export function SheetContent(props: { children?: JSX.Element; footer?: JSX.Element; /** Why its main button did not do it. */ problem?: string; place?: Place }): JSX.Element {
  // Each reading of a prop builds its elements anew.
  const footer = computed(() => props.footer);
  /** In place of the title only where a line of its own would take the room of the field. */
  const overTitle = () => isCramped() && keyboardFrame().height > 0;
  const beside = () => isCramped() && !overTitle() ? undefined : props.problem;
  const Problem = (own: { text: string; class: string }) => <Text role="alert" class={`text-sm text-destructive ${own.class}`}>{own.text}</Text>;
  const foot = () => (
    <If when={footer()}>
      {/* In the head beside what closes it, as in the full-screen dialogs of Material, where a foot would leave nothing for a field. */}
      <View class={isCramped() ? `absolute top-1 right-14 flex-row items-start justify-end gap-2 bg-dialog ${beside() ? "left-4 md:left-7" : "pl-2"}`
        : `flex-row flex-wrap items-center justify-end gap-2 px-4 md:px-7 ${isLow() ? "py-1.5" : "pb-5 pt-3"}`}>
        {/* Beside the button, and not in the content, which may be scrolled away. */}
        <If when={beside()}>{(problem) => <Problem text={problem()} class="min-w-0 flex-1 basis-60 self-center" />}</If>
        <View class="max-w-full flex-row flex-wrap items-center justify-end gap-2">{footer()}</View>
      </View>
    </If>
  );
  return <>
    <If when={beside() ? undefined : props.problem}>{(problem) => <Problem text={problem()} class="px-4 pt-2 md:px-7" />}</If>
    <SheetScroll place={props.place} over={foot}>{props.children}</SheetScroll>
    <If when={!isTiny()}>{foot()}</If>
  </>;
}

export function Sheet(props: FrameProps & { /** What there is to do or to refuse. Where everything takes effect at once there is none: the head has the button that closes it. */ footer?: JSX.Element; /** Why its main button did not do it. */ problem?: string; place?: Place }): JSX.Element {
  return <SheetFrame open={props.open} title={props.title} description={props.description} mark={props.mark} tall={props.tall} onClose={props.onClose}>
    <SheetContent place={props.place} problem={props.problem} footer={props.footer}>
      {props.children}
    </SheetContent>
  </SheetFrame>;
}
