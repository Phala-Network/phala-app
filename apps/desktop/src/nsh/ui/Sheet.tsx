import { cleanup, context, platform, Scroll, Text, View, type JSX } from "nsh";
import { Dialog as SystemSheet, Sheet as BottomSheet } from "nsh/base";
import { Button, IconButton } from "./Button";
import { Dialog } from "./Dialog";
import { icons } from "./icons";
import { labels } from "./labels";
import { Layer } from "./Layer";
import { Notifications } from "./Notifications";
import { isMobileApp } from "./platform";

/** A workspace can defer menu commands while a page owns a sheet. */
export const PageSheets = context<(() => () => void) | undefined>(undefined);

/** Names what scrolls in a sheet. */
const Title = context((): string => "");

interface FrameProps {
  open: boolean;
  title: string;
  /** What its head says in place of the title: the open part. */
  heading?: string;
  description?: string;
  mark?: JSX.Element;
  /** For a column beside its content: wider, and as high as it may be whatever it shows. */
  wide?: boolean;
  onClose: () => void;
  children?: JSX.Element;
}

/** The sheet itself: the system's on iPhone, from the bottom on Android, and a panel in the middle elsewhere. */
function Panel(props: { open: boolean; title: string; wide?: boolean; onClose: () => void; children?: JSX.Element }): JSX.Element {
  const onOpenChange = ({ open }: { open: boolean }) => { if (!open) props.onClose(); };
  if (platform.os === "ios") {
    return (
      <SystemSheet open={props.open} presentation="pageSheet" detents={["medium", "large"]} grabber accessibilityLabel={props.title} onOpenChange={onOpenChange}
        class="flex-1 bg-popover pt-3 pb-[env(safe-area-inset-bottom)]">
        <Layer />
        {props.children}
      </SystemSheet>
    );
  }
  if (platform.os === "android") {
    return (
      <BottomSheet open={props.open} closeOnSwipe grabber accessibilityLabel={props.title} onOpenChange={onOpenChange}
        grabberClass="mt-3 h-1 w-8 self-center rounded-full bg-muted-foreground"
        popupClass="max-h-[92%] rounded-t-(--radius-sheet) bg-popover pb-[env(safe-area-inset-bottom)]" backdropClass="bg-neutral-950/40">
        <Layer />
        {props.children}
      </BottomSheet>
    );
  }
  return (
    <Dialog
      open={props.open}
      accessibilityLabel={props.title}
      onOpenChange={onOpenChange}
      class={`m-auto max-h-[88%] w-[94%] ${props.wide ? "h-160 max-w-3xl" : "max-w-xl"} shrink overflow-hidden rounded-(--radius-dialog) border border-border bg-popover shadow-md`}
    >
      {props.children}
    </Dialog>
  );
}

/** Keep the same native dialog mounted when a sheet switches between list and editor. */
export function SheetFrame(props: FrameProps): JSX.Element {
  const register = PageSheets();
  if (register) cleanup(register());
  return (
    <Panel open={props.open} title={props.title} wide={props.wide} onClose={props.onClose}>
      <View class="gap-1 border-b border-border px-4 py-3 md:px-5">
        <View class="flex-row items-center justify-between gap-2">
          {props.mark}
          <Text role="header" class="min-w-0 flex-1 text-base font-medium text-foreground">{props.heading ?? props.title}</Text>
          <View class="-mr-2 pointer-coarse:mr-[calc(-4px-var(--touch-over))]"><IconButton ghost size="sm" label={labels.close()} icon={icons.x} onPress={props.onClose} /></View>
        </View>
        <If when={props.description}>
          <Text class="text-sm text-muted-foreground">{props.description}</Text>
        </If>
      </View>
      <If when={props.open}><Notifications inSheet /></If>
      <Title.Provider value={() => props.title}>{props.children}</Title.Provider>
    </Panel>
  );
}

/** How far a sheet is scrolled, for one that comes back where it was. */
type Place = { offset: number };

/** What scrolls in a sheet. */
export function SheetScroll(props: { children?: JSX.Element; place?: Place }): JSX.Element {
  const { place } = props;
  const title = Title();
  return (
    // A Tab stop wherever there is a Tab key: Firefox makes it one anyway, and from one that NSH 0.10.0 does not know, Tab goes back to the first control. On a phone it could hide the text inside from TalkBack.
    <Scroll focusable={!isMobileApp} role={isMobileApp ? undefined : "group"} accessibilityLabel={isMobileApp ? undefined : title()} class="min-h-0 shrink focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring" contentOffset={place && { y: place.offset }} onScroll={place && (({ offset }) => { place.offset = offset.y; })}>
      <View class="px-4 py-4 md:px-5">{props.children}</View>
    </Scroll>
  );
}

export function SheetContent(props: { children?: JSX.Element; footer: JSX.Element; place?: Place }): JSX.Element {
  return <>
    <SheetScroll place={props.place}>{props.children}</SheetScroll>
    <View class="flex-row flex-wrap items-center justify-end gap-2 border-t border-border px-4 py-3 md:px-5">
      {props.footer}
    </View>
  </>;
}

export function Sheet(props: FrameProps & { footer?: JSX.Element; place?: Place }): JSX.Element {
  return <SheetFrame open={props.open} title={props.title} description={props.description} mark={props.mark} onClose={props.onClose}>
    <SheetContent place={props.place} footer={props.footer ?? <Button label={labels.done()} onPress={props.onClose} />}>
      {props.children}
    </SheetContent>
  </SheetFrame>;
}
