import { announce, computed, createMotion, effect, type JSX, keymap, platform, signal, Text, untracked, View, type ViewRef } from "nsh";
import { Button, IconButton, icons, SWAP } from "../ui";
import { type Dictation, type Dictations, LEVEL_TIME, LONGEST } from "./dictation";
import { errorText, t } from "./i18n";
import { Wave } from "./Wave";

/** So many seconds before the end, the time left takes the place of the time passed. */
const ENDING = 30;

const minutes = (seconds: number) => `${Math.floor(seconds / 60)}:${String(seconds % 60).padStart(2, "0")}`;

/** What becomes of a recording. */
export const aboutDictation = (dictations: Dictations) => t(dictations.local() ? "dictation.here" : "dictation.service");

export function DictateButton(props: { dictations: Dictations; onPress: () => void }) {
  return (
    <If when={props.dictations.available()}>
      <IconButton ghost label={t("dictation.start")} about={aboutDictation(props.dictations)} icon={icons.mic} disabled={props.dictations.busy()} onPress={props.onPress} />
    </If>
  );
}

/** Stands where the buttons of a message field are while somebody dictates into it, and is as high as they are. */
export function DictationBar(props: { dictation: Dictation; /** Whether the field can also send what was said. */ sends: boolean }) {
  const { state, finish, cancel } = props.dictation;
  const recording = () => { const now = state(); return now.step === "recording" ? now : undefined; };
  const failed = () => { const now = state(); return now.step === "failed" ? now : undefined; };
  const time = () => {
    const passed = Math.floor((recording()?.levels.length ?? 0) * LEVEL_TIME / 1000);
    const left = Math.max(0, LONGEST - passed);
    return left > ENDING ? { text: minutes(passed), ending: false } : { text: t("dictation.left", { time: minutes(left) }), ending: true };
  };
  const ending = computed(() => time().ending);
  let bar: ViewRef | undefined;
  effect(() => { if (recording()?.levels.length === 0) announce(t("dictation.recording")); });
  effect(() => { if (ending()) announce(untracked(time).text); });
  // Superwhisper's keys: Escape discards, and stopping and sending have one each. A button in the bar that has the focus keeps Enter and Space.
  const focused = signal(false);
  const within = signal(false);
  effect(() => { if (within()) keymap.bind("escape", cancel, { when: "always", overFocused: true }); });
  effect(() => {
    if (!focused()) return;
    keymap.bind("enter", () => finish(props.sends), { forFocus: true });
    keymap.bind("space", () => finish(false), { forFocus: true });
  });
  return (
    <View ref={(view: ViewRef) => { bar = view; if (platform.desktop) requestAnimationFrame(() => bar?.focus()); }} role="group" focusable accessibilityLabel={t("dictation.start")}
      onFocus={() => focused.set(true)} onBlur={() => focused.set(false)} onFocusIn={() => within.set(true)} onFocusOut={() => within.set(false)}
      class="min-h-(--height-composer) flex-row items-center gap-1 rounded-(--radius-icon) focus-visible:ring-2 focus-visible:ring-ring pointer-coarse:min-h-(--touch)" style={createMotion({ enter: SWAP }).style}>
      <IconButton ghost label={t(failed() ? "common.dismiss" : "dictation.cancel")} icon={icons.x} onPress={cancel} />
      <If when={failed()} else={<>
        <View class="h-6 min-w-0 flex-1 flex-row items-center gap-2">
          <If when={recording()} else={<Swapped><Text role="status" class="truncate text-sm leading-5 text-muted-foreground">{t(state().step === "starting" ? "dictation.starting" : "dictation.writing")}</Text></Swapped>}>
            {(now) => <>
              <Swapped><Wave began={now().began} levels={now().levels} /></Swapped>
              <Text class="text-sm tabular-nums text-foreground">{time().text}</Text>
            </>}
          </If>
        </View>
        <IconButton ghost label={t("dictation.stop")} icon={icons.stop} disabled={!recording()} onPress={() => finish(false)} />
        <If when={props.sends}><IconButton primary label={t("composer.send")} icon={icons.arrowUp} disabled={!recording()} onPress={() => finish(true)} /></If>
      </>}>
        {(now) => <>
          <Text role="alert" class="min-w-0 flex-1 text-sm leading-5 text-destructive">{reasonOf(now().reason)}</Text>
          <If when={now().again}>{(again) => <Button label={t("common.tryAgain")} icon={icons.rotateCw} onPress={again()} />}</If>
        </>}
      </If>
    </View>
  );
}

const reasonOf = (reason: Extract<ReturnType<Dictation["state"]>, { step: "failed" }>["reason"]) =>
  reason === "denied" || reason === "unavailable" || reason === "failed" ? t(`dictation.${reason}`) : errorText(reason);

function Swapped(props: { children?: JSX.Element }) {
  return <View class="h-full min-w-0 flex-1 justify-center" style={createMotion({ enter: SWAP }).style}>{props.children}</View>;
}
