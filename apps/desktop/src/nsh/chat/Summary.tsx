// The place in a chat down to which models read a summary.
import { Text, View } from "nsh";
import { Icon, icons, PressTarget } from "../ui";
import { proofOf } from "./engine/reply";
import { textOf } from "./engine/tree";
import type { AssistantMessage } from "./engine/types";
import { ReplyLock } from "./Encryption";
import { t } from "./i18n";
import { Markdown } from "./Markdown";
import type { SaveFile } from "./save-file";

const Line = () => <View class="h-px min-w-4 flex-1 bg-border" />;

export function Summary(props: { compaction: AssistantMessage; modelName: string; open: boolean; onToggle: () => void; sample?: string; saveFile?: SaveFile }) {
  const tokens = () => props.compaction.responses.reduce((sum, { usage }) => sum + (usage ? usage.inputTokens + usage.outputTokens : 0), 0);
  return (
    <View class="gap-2 py-2">
      <View class="min-h-8 flex-row items-center gap-3">
        <Line />
        <If when={props.compaction.status !== "streaming"} else={<Text role="status" class="text-xs text-muted-foreground">{t("compact.running")}</Text>}>
          <PressTarget accessibilityLabel={t("compact.done")} accessibilityState={{ expanded: props.open }} onPress={props.onToggle}
            class="min-h-8 pointer-coarse:min-h-(--touch) flex-row items-center gap-1 rounded-(--radius-control)">
            <Text class="text-xs text-muted-foreground">{t("compact.done")}</Text>
            <Icon source={props.open ? icons.chevronDown : icons.chevronRight} size={14} muted />
          </PressTarget>
        </If>
        <Line />
      </View>
      <If when={props.open && props.compaction.status !== "streaming"}>
        <View class="gap-3 rounded-(--radius-group) border border-border px-4 py-3">
          <Text class="text-xs leading-4 text-muted-foreground">{t("compact.about")}</Text>
          <Markdown text={textOf(props.compaction)} streaming={false} saveFile={props.saveFile} />
          <View class="flex-row flex-wrap items-center gap-x-2 gap-y-1">
            <Text class="text-xs text-muted-foreground">{props.modelName}</Text>
            <If when={proofOf(props.compaction)}>
              {(verification) => <ReplyLock message={props.compaction} verification={verification()} modelName={props.modelName} sample={props.sample} saveFile={props.saveFile} />}
            </If>
            <If when={tokens()}><Text class="text-xs text-muted-foreground">{t("compact.cost", { count: tokens().toLocaleString(t("language.tag")) })}</Text></If>
          </View>
        </View>
      </If>
    </View>
  );
}
