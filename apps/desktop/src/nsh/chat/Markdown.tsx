import { openUrl, Text, View, type JSX } from "nsh";
import { TextView } from "nsh/base";
import { Button, Icon, icons } from "../ui";
import { displayMath } from "./engine/markdown";
import { t } from "./i18n";

/**
 * A reply's Markdown. Remote images are never loaded: the request alone would
 * tell their host who reads the reply, and a prompt could smuggle text out in
 * the address. The address shows instead, and opens only when the user asks.
 */
export function Markdown(props: { text: string; streaming: boolean }): JSX.Element {
  return (
    <TextView
      selectable
      links="open"
      markdown={displayMath(props.text)}
      options={{ streaming: props.streaming }}
      streamingCaret={props.streaming ? <Caret /> : undefined}
      codeBlockActions={[{ id: "copy", label: t("message.copyCode") }]}
      renderImage={(image) => <ImageLink source={image.src} alt={image.alt} />}
      class="gap-3 text-[15px] leading-6 text-foreground"
      classes={{
        heading1: "text-xl leading-7",
        heading2: "text-lg leading-7",
        heading3: "text-base leading-6",
        link: "text-success",
      }}
    />
  );
}

export function Caret() {
  return <View class="ml-0.5 h-4 w-1.5 animate-pulse rounded-sm bg-muted-foreground motion-reduce:animate-none" />;
}

function ImageLink(props: { source: string; alt?: string }) {
  const web = () => /^https?:/i.test(props.source);
  return (
    <View class="max-w-full gap-2 self-start rounded-(--radius-group) border border-border p-3">
      <View class="flex-row items-center gap-2">
        <Icon source={icons.image} muted />
        <Text class="min-w-0 shrink text-sm font-medium text-foreground">{props.alt || t("message.image")}</Text>
      </View>
      <Text class="text-xs text-muted-foreground" style={{ numberOfLines: 2 }}>
        {web() ? t("message.imageBlocked", { address: props.source }) : t("message.imageInvalid")}
      </Text>
      <If when={web()}>
        <View class="flex-row"><Button size="xs" label={t("message.openBrowser")} icon={icons.externalLink} onPress={() => void openUrl(props.source)} /></View>
      </If>
    </View>
  );
}
