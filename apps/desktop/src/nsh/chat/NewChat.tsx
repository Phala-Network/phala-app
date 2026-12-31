// A chat before its first message: a greeting and the message box. It is also the home of the app.
import { keyboardFrame, safeArea, Scroll, signal, Text, View, windowSize, type JSX } from "nsh";
import { Button, icons, Rise, StartMark } from "../ui";
import type { Project } from "./engine/types";
import { t } from "./i18n";
import { projectAbout } from "./Projects";
import type { ChatStore } from "./store";

/** The bar above, and about how high the greeting and an empty box are. */
const BAR = 48;
const HEIGHT = 176;

export function NewChat(props: { store: ChatStore; composer: () => JSX.Element; onProject: (project: Project) => void }) {
  const temporary = () => Boolean(props.store.selected().temporary);
  const project = () => props.store.project();
  const about = () => { const current = project(); return current && projectAbout(current); };
  const plain = () => !temporary() && !project();
  // Of the whole screen: `safeAreaInsets()` is 0 at the top below the bar of a page.
  const free = () => windowSize().height - safeArea().top - BAR - HEIGHT;
  /** A phone on its side with the keyboard up: there is room for the message box alone. */
  const low = () => keyboardFrame().height > 0 && free() < keyboardFrame().height;
  /** How high they are now: the box grows with what is written. */
  const height = signal(HEIGHT);
  /** What the keyboard, or the foot of the screen, leaves above them. */
  const spare = () => free() + HEIGHT - height() - Math.max(keyboardFrame().height, safeArea().bottom);
  // A little above the middle, as the eye wants it. On a phone it is high enough that the
  // keyboard finds it in its place; where there is too little room for that, it makes way.
  const top = () => {
    if (low()) return 8;
    const screen = windowSize();
    const place = plain() ? free() * (screen.width < 720 ? 0.36 : 0.42) : screen.height * 0.22;
    return Math.round(Math.max(8, Math.min(place, spare())));
  };
  return (
    <Scroll class="min-h-0 flex-1" keyboardShouldPersistTaps="handled" contentClass="pb-6" style={{ paddingTop: 0 }}>
      <View style={{ marginTop: top() }} onLayout={({ bounds }) => height.set(bounds.size.height)}>
        <If when={!low()}><If when={plain()} else={
          <View class="items-center gap-2 px-4 pb-5">
            <Text role="header" class="text-center text-2xl font-semibold text-foreground">{temporary() ? t("page.temporary") : project()?.name}</Text>
            <Text class="max-w-md text-pretty text-center text-sm leading-5 text-muted-foreground">{temporary() ? t("page.temporaryAbout") : about()}</Text>
            <If when={project()}>{(current) => <Button label={t("project.edit")} icon={icons.pencil} onPress={() => props.onProject(current())} />}</If>
          </View>
        }>
          <View class="w-full max-w-3xl flex-row items-center justify-center gap-3 self-center px-3 pb-6">
            <StartMark size={32} />
            <Rise step={0} class="min-w-0 shrink"><Text role="header" class="text-3xl leading-9 font-medium tracking-tight text-foreground">{t("page.welcome")}</Text></Rise>
          </View>
        </If></If>
        {props.composer()}
      </View>
    </Scroll>
  );
}
