import { signal, Text, View, type JSX, type ViewRef } from "nsh";
import { type AlertDialogAction, Dialog } from "nsh/base";
import { Button } from "./Button";

interface Question {
  title: string;
  description: string;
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
          // No fade: a question asked again at once would show beside the last one leaving.
          <Dialog open role="alertdialog" animation="none" accessibilityLabel={asked().title} accessibilityDescription={asked().description}
            onOpenChange={({ open }) => { if (!open) asked().answer(); }}
            class="m-auto w-[94%] max-w-sm gap-4 rounded-(--radius-dialog) border border-border bg-popover p-5 shadow-md" backdropClass="bg-neutral-950/40">
            <View class="gap-2">
              <Text role="header" class="text-base font-medium text-foreground">{asked().title}</Text>
              <Text class="text-sm leading-5 text-muted-foreground">{asked().description}</Text>
            </View>
            <If when={asked().actions.length < 2} else={
              <View class="gap-2">
                <Each of={asked().actions} key={({ id }) => id}>
                  {(action) => <Button wide size="md" variant={action().role === "destructive" ? "danger" : "outline"} label={action().label} onPress={() => asked().answer(action().id)} />}
                </Each>
                <Button wide size="md" ref={focus} label={asked().cancel} onPress={() => asked().answer()} />
              </View>
            }>
              <View class="flex-row flex-wrap justify-end gap-2">
                <Button size="md" ref={(node) => { if (!only() || only()?.role === "destructive") focus(node); }} label={asked().cancel} onPress={() => asked().answer()} />
                <If when={only()}>{(action) => <Button size="md" ref={(node) => { if (action().role !== "destructive") focus(node); }} variant={action().role === "destructive" ? "danger" : "primary"} label={action().label} onPress={() => asked().answer(action().id)} />}</If>
              </View>
            </If>
          </Dialog>
        );
      }}
    </If>
  );
}
