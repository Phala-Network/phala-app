import { Scroll, signal, Text, View, type JSX, type ViewRef } from "nsh";
import type { AlertDialogAction } from "nsh/base";
import { ReleaseButton } from "./ReleaseButton";
import { Dialog } from "./Dialog";
import { PANEL } from "./motion";

interface Question {
  title: string;
  description: string;
  note?: string;
  actions: readonly AlertDialogAction[];
  cancel: string;
  answer: (id?: string) => void;
}

const question = signal<Question | undefined>(undefined);

/** Asks where the system has no alert of its own. `Choices` shows it. */
export const askChoice = (asked: Omit<Question, "answer">) => new Promise<string | undefined>((resolve) => {
  question()?.answer();
  question.set({ ...asked, answer: (id) => { question.set(undefined); resolve(id); } });
});

/** One action beside the way out, several below each other. The way out has the focus, unless nothing can be lost. */
export function Choices(): JSX.Element {
  return (
    <If when={question()}>
      {(asked) => {
        const only = () => asked().actions[0];
        // As it opens rather than in `onOpen`: a quick Return would find nothing.
        const focus = (node: ViewRef) => queueMicrotask(() => node.focus());
        return (
          <Dialog open role="alertdialog" accessibilityLabel={asked().title} accessibilityDescription={[asked().description, asked().note].filter(Boolean).join(" ")}
            onOpenChange={({ open }) => { if (!open) asked().answer(); }}
            class={`m-auto max-h-[94%] w-[94%] max-w-sm overflow-hidden rounded-(--radius-dialog) ${PANEL}`}>
            {/* All of it: on a low screen the buttons alone may take more than there is. */}
            <Scroll class="min-h-0 shrink" contentClass="gap-4 p-5">
              <View class="gap-2">
                <Text role="header" class="text-base font-semibold text-foreground">{asked().title}</Text>
                <Text class="text-sm text-foreground">{asked().description}</Text>
                <If when={asked().note}><Text class="text-sm text-muted-foreground">{asked().note}</Text></If>
              </View>
              <If when={asked().actions.length < 2} else={
                <View class="gap-2">
                  <Each of={asked().actions} key={({ id }) => id}>
                    {(action) => <ReleaseButton wide size="md" variant={action().role === "destructive" ? "danger" : "outline"} label={action().label} onPress={() => asked().answer(action().id)} />}
                  </Each>
                  <ReleaseButton wide size="md" ref={focus} label={asked().cancel} onPress={() => asked().answer()} />
                </View>
              }>
                <View class="flex-row flex-wrap justify-end gap-2">
                  <ReleaseButton size="md" ref={(node) => { if (!only() || only()?.role === "destructive") focus(node); }} label={asked().cancel} onPress={() => asked().answer()} />
                  <If when={only()}>{(action) => <ReleaseButton size="md" ref={(node) => { if (action().role !== "destructive") focus(node); }} variant={action().role === "destructive" ? "danger" : "primary"} label={action().label} onPress={() => asked().answer(action().id)} />}</If>
                </View>
              </If>
            </Scroll>
          </Dialog>
        );
      }}
    </If>
  );
}
