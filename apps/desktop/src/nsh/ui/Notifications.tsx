import { cleanup, context, effect, Overlay, platform, safeArea, Scroll, signal, Text, untracked, View, windowSize } from "nsh";
import { Toast, ToastStack } from "nsh/base";
import { Button, IconButton } from "./Button";
import { toneColor } from "./Display";
import { Icon } from "./Icon";
import { icons } from "./icons";
import { labels } from "./labels";

const marks = { success: icons.check, danger: icons.triangleAlert, neutral: icons.info };
type NoticeTone = keyof typeof marks;
interface NoticeAction {
  label: string;
  onPress: () => void;
}
const notice = signal<{ message: string; tone: NoticeTone; action?: NoticeAction } | undefined>(undefined);
/** The window around what is drawn. Most apps have only the main one. */
export const NoticeWindow = context("main");
/** The window the user works in, or did last: a question of the system has the focus for itself. */
export const windowInUse = signal("main");
/** The open sheets, the one on top last. */
const sheets = signal<readonly { place: string }[]>([]);
/** The height at the bottom of the chat page that a notice must not cover: the message field. */
export const noticeAbove = signal(0);
/** The height of a notice over the foot of a list, which leaves that much room at its end. */
export const noticeOver = signal(0);
/** Where the focus goes from a notice that is dismissed. */
export const noticeField: { focus?: () => void } = {};

/** Returns what takes this notice away, and no later one. */
export function notify(message: string, tone: NoticeTone = "success", action?: NoticeAction) {
  const shown = message ? { message, tone, action } : undefined;
  notice.set(shown);
  return () => { if (untracked(notice) === shown) notice.set(undefined); };
}

// Shown once, in the window in use: over the page, or in the open sheet, where a backdrop does not
// cover it, and only in the one on top. There it is a row like any other, so that it covers nothing itself.
export function Notifications(props: { inSheet?: boolean; /** Over the foot of what it is in, where the rows are pressed one after another and must not move. */ over?: boolean; /** The page shown has no message field. */ noField?: boolean }) {
  const place = NoticeWindow();
  const sheet = props.inSheet ? { place } : undefined;
  if (sheet) {
    effect(() => untracked(() => sheets.set([...sheets(), sheet])));
    cleanup(() => sheets.update((open) => open.filter((other) => other !== sheet)));
  }
  /** The pointer is on it, or a finger down on it. */
  const expanded = signal(false);
  /** One of its buttons has the focus. */
  const focused = signal(false);
  const dismiss = () => notify("");
  /** By one of its buttons, which has the focus. */
  const close = () => { dismiss(); if (!props.inSheet && place === "main") noticeField.focus?.(); };
  const Act = (own: { action?: NoticeAction }) => <If when={own.action}>{(action) => <Button size="sm" label={action().label} onPress={() => { close(); action().onPress(); }} />}</If>;
  const current = () => windowInUse() === place && sheets().findLast((open) => open.place === place) === sheet ? notice() : undefined;
  effect(() => {
    const shown = current();
    if (shown?.tone !== "success" || expanded() || focused()) return;
    // An action takes time to reach.
    const timer = setTimeout(dismiss, shown.action ? 10_000 : 4000);
    return () => clearTimeout(timer);
  });
  /** On a phone, and over a page, the text would be a narrow column beside the button. A short one to undo something stays beside it. */
  const isBelow = () => current()?.tone === "danger" && (!props.inSheet || windowSize().width < 480);
  const stack = () => (
    <ToastStack class={props.inSheet ? "w-full" : "w-80 max-w-full"} placement="bottomRight" closeOnEscape={false} onExpandedChange={({ expanded: open }) => expanded.set(open)}>
      <If when={current()}>
        {(item) => { cleanup(() => focused.set(false)); return (
          <Toast transitionStatus="present" onFocusIn={() => focused.set(true)} onFocusOut={() => focused.set(false)} role={item().tone === "danger" ? "alert" : "status"}
            // On iPhone the label would make it one element, which hides its buttons.
            accessible={platform.os === "ios" ? false : undefined}
            accessibilityLabel={item().message} onDismissRequest={dismiss}
            class={`flex-row items-center gap-2 rounded-(--radius-toast) border border-border py-2 pl-4 pr-2 ${isBelow() ? "flex-wrap" : ""} ${props.inSheet && !props.over ? "bg-muted" : "bg-popover shadow-lg"}`}>
            <Icon source={marks[item().tone]} color={toneColor(item().tone)} />
            <Scroll class="min-w-0 flex-1 max-h-40">
              <Text class="text-sm text-foreground">{item().message}</Text>
            </Scroll>
            <If when={!isBelow()}><Act action={item().action} /></If>
            <IconButton ghost size="sm" icon={icons.x} label={labels.dismiss()} onPress={close} />
            <If when={isBelow() && item().action}><View class="w-full items-start pb-1 pl-6"><Act action={item().action} /></View></If>
          </Toast>
        ); }}
      </If>
    </ToastStack>
  );
  const Over = () => {
    cleanup(() => noticeOver.set(0));
    return <View class="absolute inset-x-0 bottom-0 px-3 pb-2" style={{ pointerEvents: "box-none" }} onLayout={({ bounds }) => noticeOver.set(bounds.size.height)}>{stack()}</View>;
  };
  if (props.over) return <If when={current()}><Over /></If>;
  if (props.inSheet) return <If when={current()}><View class="px-4 pt-3 md:px-5">{stack()}</View></If>;
  return (
    <Overlay class="inset-x-0 bottom-0 items-end px-4" style={{ pointerEvents: "box-none", paddingBottom: safeArea().bottom + 16 + (props.noField ? 0 : noticeAbove()) }}>
      {stack()}
    </Overlay>
  );
}
