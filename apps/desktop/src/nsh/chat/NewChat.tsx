// A chat before its first message: a greeting, the message box, and quiet cards under it.
// It is also the home of the app. The box comes first and keeps its place whatever loads below.
import { keyboardFrame, Scroll, signal, Text, View, windowSize, type JSX } from "nsh";
import { Button, icons } from "../ui";
import type { Project } from "./engine/types";
import { t } from "./i18n";
import { projectAbout } from "./Projects";
import { ProtectionSheet } from "./Protection";
import type { ChatStore } from "./store";

export function NewChat(props: { store: ChatStore; composer: () => JSX.Element; cards: () => JSX.Element; onProject: (project: Project) => void; sample?: string }) {
  const explaining = signal(false);
  const temporary = () => Boolean(props.store.selected().temporary);
  const project = () => props.store.project();
  const about = () => { const current = project(); return current && projectAbout(current); };
  const plain = () => !temporary() && !project();
  const top = () => keyboardFrame().height ? 8 : Math.round(windowSize().height * (plain() ? 0.1 : 0.22));
  return (
    <Scroll class="min-h-0 flex-1" keyboardShouldPersistTaps="handled" contentClass="gap-5 pb-6" style={{ paddingTop: 0 }}>
      <View class="items-center gap-2 px-4" style={{ paddingTop: top() }}>
        <Text role="header" class="text-center text-2xl font-semibold text-foreground">{temporary() ? t("page.temporary") : project()?.name ?? t("page.welcome")}</Text>
        <If when={plain()} else={
          <Text class="max-w-md text-pretty text-center text-sm leading-5 text-muted-foreground">{temporary() ? t("page.temporaryAbout") : about()}</Text>
        }>
          <Button variant="link" size="xs" label={t("protect.link")} onPress={() => explaining.set(true)} />
        </If>
        <If when={project()}>{(current) => <Button label={t("project.edit")} icon={icons.pencil} onPress={() => props.onProject(current())} />}</If>
        <If when={explaining()}><ProtectionSheet store={props.store} sample={props.sample} onClose={() => explaining.set(false)} /></If>
      </View>
      {props.composer()}
      <If when={plain()}>{props.cards()}</If>
    </Scroll>
  );
}
