import { colorScheme, Image, Text, token, View, type ImageAsset } from "nsh";
import claudeCodeIcon from "@lobehub/icons-static-svg/icons/claudecode-color.svg";
import deepSeekIcon from "@lobehub/icons-static-svg/icons/deepseek-color.svg";
import hermesIcon from "@lobehub/icons-static-svg/icons/hermesagent.svg";
import openCodeIcon from "@lobehub/icons-static-svg/icons/opencode.svg";
import openClawIcon from "@lobehub/icons-static-svg/icons/openclaw-color.svg";
import piIcon from "@lobehub/icons-static-svg/icons/pi.svg";
import codexIcon from "../assets/codex.svg";
import ohMyPiIcon from "../assets/oh-my-pi.svg";
import phala from "../assets/service-phala.svg";
import redpill from "../assets/service-redpill.png";
import type { ServiceProvider } from "../../shared/contracts";
import { Icon } from "./Icon";
import { icons } from "./icons";

/**
 * A mark stands on the page itself, in its own colors. In a theme where it would hardly be seen,
 * it takes the color of the text: `plain` says in which.
 */
interface Mark { source: ImageAsset; plain?: "light" | "dark" | "always" }

const agentIcons = new Map<string, Mark>([
  ["codex", { source: codexIcon }],
  ["claude-code", { source: claudeCodeIcon }],
  ["dsh", { source: deepSeekIcon }],
  ["opencode", { source: openCodeIcon, plain: "always" }],
  ["pi", { source: piIcon, plain: "always" }],
  ["oh-my-pi", { source: ohMyPiIcon, plain: "light" }],
  ["hermes", { source: hermesIcon, plain: "always" }],
  ["openclaw", { source: openClawIcon }],
]);

function MarkImage(props: { mark: Mark; large?: boolean }) {
  const plain = () => props.mark.plain === "always" || props.mark.plain === colorScheme();
  return <Image src={props.mark.source} accessibilityElementsHidden class={props.large ? "size-6" : "size-5"}
    style={{ objectFit: "contain", tintColor: plain() ? token("foreground") : undefined }} />;
}

/** History can include the Local API and clients absent from the current installation. */
export function AgentMark(props: { id?: string; name: string; compact?: boolean }) {
  const source = () => agentIcons.get(props.id ?? "");
  return <View class="shrink-0 items-center justify-center"
    classList={{ "size-6": !!props.compact, "size-8": !props.compact }}>
    <If when={source()} else={
      <If when={props.id && props.id !== "local-tools"} else={<Icon source={props.id ? icons.monitor : icons.bot} muted />}>
        <Text class="text-xs font-semibold text-muted-foreground">{props.name.slice(0, 2).toUpperCase()}</Text>
      </If>
    }>
      {(mark) => <MarkImage mark={mark()} large={!props.compact} />}
    </If>
  </View>;
}

const providerMarks: Record<ServiceProvider, ImageAsset> = {
  phala, redpill, custom: icons.network,
};

export function providerMark(provider?: ServiceProvider) {
  return provider ? providerMarks[provider] : undefined;
}

export function BrandMark(props: { source: ImageAsset; large?: boolean; selected?: boolean }) {
  return <If when={props.source === icons.network} else={
    <Image src={props.source} accessibilityElementsHidden class={props.large ? "size-6 shrink-0" : "size-4 shrink-0"} style={{ objectFit: "contain" }} />
  }>
    <Icon source={icons.network} muted color={props.selected ? token("segment-on-foreground") : undefined} />
  </If>;
}
