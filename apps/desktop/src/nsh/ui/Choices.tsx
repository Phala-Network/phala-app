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

/** Asks where a browser has no alert of its own with room for several actions. `Choices` shows it. */
export const askChoice = (asked: Omit<Question, "answer">) => new Promise<string | undefined>((resolve) => {
  question()?.answer();
  question.set({ ...asked, answer: (id) => { question.set(undefined); resolve(id); } });
});

/** The actions below each other, as the systems do when they are long. The way out is last, and has the focus. */
export function Choices(): JSX.Element {
  return (
    <If when={question()}>
      {(asked) => {
        let cancel: ViewRef | undefined;
        return (
          <Dialog open role="alertdialog" animation="fade" accessibilityLabel={asked().title} accessibilityDescription={asked().description}
            autoFocus={false} onOpen={() => cancel?.focus()} onOpenChange={({ open }) => { if (!open) asked().answer(); }}
            class="m-auto w-[94%] max-w-sm gap-4 rounded-(--radius-dialog) border border-border bg-card p-5 shadow-md" backdropClass="bg-neutral-950/40">
            <View class="gap-2">
              <Text role="header" class="text-base font-semibold text-foreground">{asked().title}</Text>
              <Text class="text-sm leading-5 text-muted-foreground">{asked().description}</Text>
            </View>
            <View class="gap-2">
              <Each of={asked().actions} key={({ id }) => id}>
                {(action) => <Button wide size="md" variant={action().role === "destructive" ? "danger" : "outline"} label={action().label} onPress={() => asked().answer(action().id)} />}
              </Each>
              <Button wide size="md" ref={(node) => { cancel = node; }} label={asked().cancel} onPress={() => asked().answer()} />
            </View>
          </Dialog>
        );
      }}
    </If>
  );
}
