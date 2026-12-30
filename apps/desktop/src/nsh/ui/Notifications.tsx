import { cleanup, effect, Overlay, safeArea, Scroll, signal, Text, untracked } from "nsh";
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
const sheetOpen = signal(false);
/** The height at the bottom of the chat page that a notice must not cover: the message field. */
export const noticeAbove = signal(0);
/** Where the focus goes from a notice that is dismissed. */
export const noticeField: { focus?: () => void } = {};

export function notify(message: string, tone: NoticeTone = "success", action?: NoticeAction) {
  notice.set(message ? { message, tone, action } : undefined);
}

// NSH overlays belong to their window or dialog. Keep one interactive toast
// in the active root so a modal backdrop never covers its dismiss button.
export function Notifications(props: { inSheet?: boolean; /** The page shown has no message field. */ noField?: boolean }) {
  if (props.inSheet) {
    effect(() => untracked(() => sheetOpen.set(true)));
    cleanup(() => sheetOpen.set(false));
  }
  const expanded = signal(false);
  const dismiss = () => notify("");
  /** By one of its buttons, which has the focus. */
  const close = () => { dismiss(); if (!props.inSheet) noticeField.focus?.(); };
  const current = () => sheetOpen() === Boolean(props.inSheet) ? notice() : undefined;
  effect(() => {
    const shown = current();
    if (shown?.tone !== "success" || expanded()) return;
    // An action takes time to reach.
    const timer = setTimeout(dismiss, shown.action ? 10_000 : 4000);
    return () => clearTimeout(timer);
  });
  return (
    <Overlay class="inset-x-0 bottom-0 items-end px-4" style={{ pointerEvents: "box-none", paddingBottom: safeArea().bottom + 16 + (props.inSheet || props.noField ? 0 : noticeAbove()) }}>
      <ToastStack class="w-80 max-w-full" placement="bottomRight" closeOnEscape={false} onExpandedChange={({ expanded: open }) => expanded.set(open)}>
        <If when={current()}>
          {(item) => (
            <Toast transitionStatus="present" role={item().tone === "danger" ? "alert" : "status"}
              accessibilityLabel={item().message} onDismissRequest={dismiss}
              class="flex-row items-center gap-2 rounded-xl border border-border bg-popover py-2 pl-4 pr-2 shadow-lg">
              <Icon source={marks[item().tone]} color={toneColor(item().tone)} />
              <Scroll class="min-w-0 flex-1 max-h-40">
                <Text class="text-sm text-foreground">{item().message}</Text>
              </Scroll>
              <If when={item().action}>{(action) => <Button size="sm" label={action().label} onPress={() => { close(); action().onPress(); }} />}</If>
              <IconButton ghost size="sm" icon={icons.x} label={labels.dismiss()} onPress={close} />
            </Toast>
          )}
        </If>
      </ToastStack>
    </Overlay>
  );
}
