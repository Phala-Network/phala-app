import { announce, Text, View, type ViewRef } from "nsh";
import { Button, IconButton, icons } from "../ui";
import type { Dictation, DictationState } from "./dictation";
import { errorText, sentences, t } from "./i18n";

const minutes = (seconds: number) => `${Math.floor(seconds / 60)}:${String(seconds % 60).padStart(2, "0")}`;

/** Stands where the buttons of the message field are while somebody dictates. */
export function DictationBar(props: { dictation: Dictation }) {
  const { state, local, stop, cancel } = props.dictation;
  const recording = () => { const now = state(); return now?.step === "recording" ? now : undefined; };
  const failed = () => { const now = state(); return now?.step === "failed" ? now : undefined; };
  const where = () => t(local() ? "dictation.here" : "dictation.service");
  // The button that had the focus is gone.
  const focus = (button: ViewRef) => { requestAnimationFrame(() => button.focus()); announce(sentences(t("dictation.recording"), where())); };
  return (
    <View role="group" accessibilityLabel={t("dictation.start")} class="gap-1">
      <View class="flex-row items-center gap-2">
        <IconButton ghost label={t(failed() ? "common.dismiss" : "dictation.cancel")} icon={icons.x} onPress={cancel} />
        <If when={recording()} else={
          <Text role={failed() ? "alert" : "status"} class="min-w-0 flex-1 text-sm leading-5" classList={{ "text-destructive": Boolean(failed()), "text-muted-foreground": !failed() }}>
            {failed() ? reasonOf(failed()!) : t(state()?.step === "starting" ? "dictation.starting" : "dictation.writing")}
          </Text>
        }>
          <Levels values={recording()!.levels} />
          <Text class="text-sm tabular-nums text-foreground">{minutes(recording()!.seconds)}</Text>
          <IconButton primary ref={focus} label={t("dictation.stop")} icon={icons.check} onPress={() => void stop()} />
        </If>
        <If when={failed()?.again}>{(again) => <Button label={t("common.tryAgain")} icon={icons.rotateCw} onPress={again()} />}</If>
      </View>
      <If when={!failed()}><Text class="px-3 pb-1 text-xs leading-4 text-muted-foreground">{where()}</Text></If>
    </View>
  );
}

const reasonOf = ({ reason }: Extract<DictationState, { step: "failed" }>) =>
  reason === "denied" || reason === "unavailable" || reason === "failed" ? t(`dictation.${reason}`) : errorText(reason);

/** The last few seconds, the newest at the end. */
function Levels(props: { values: readonly number[] }) {
  return (
    <View accessibilityElementsHidden class="h-9 min-w-0 flex-1 flex-row items-center justify-end gap-0.5 overflow-hidden">
      <Each of={props.values}>{(value) => <View class="w-1 shrink-0 rounded-full bg-foreground" style={{ height: 4 + value() * 24 }} />}</Each>
    </View>
  );
}
