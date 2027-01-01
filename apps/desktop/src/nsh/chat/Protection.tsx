// What protects a chat, in plain words. A line shows a check only when this
// device made it; whatever rests on the service's word says so.
import { Clipboard, platform, Text, View, type JSX } from "nsh";
import type { Tone } from "../../shared/contracts";
import { formatTimestamp } from "../../shared/lib/intl";
import { Button, Detail, Disclosure, Icon, icons, Section, Sheet, toneColor, TONE_TEXT, Value, type IconSource } from "../ui";
import { notify } from "../ui/Notifications";
import { type AssistantMessage, CHANNEL_CHECKS, type Verification } from "./engine/types";
import { t } from "./i18n";
import type { SaveFile } from "./save-file";
import type { ChatStore } from "./store";

/** Who found out what. What did not pass is worded as the question, never as a fact. */
type Result = "device" | "service" | "failed" | "waiting" | "none";
const RESULTS: Record<Result, { icon: IconSource; tone: Tone; text: "byDevice" | "byService" | "failed" | "waiting" | "none" }> = {
  device: { icon: icons.check, tone: "success", text: "byDevice" },
  service: { icon: icons.info, tone: "neutral", text: "byService" },
  failed: { icon: icons.x, tone: "danger", text: "failed" },
  waiting: { icon: icons.loaderCircle, tone: "neutral", text: "waiting" },
  none: { icon: icons.shield, tone: "neutral", text: "none" },
};

/** The channel: the checks, their results, what they do not cover, and the evidence. */
export function ProtectionSheet(props: { store: ChatStore; sample?: string; onClose: () => void }): JSX.Element {
  const { store } = props;
  const channel = () => store.channel();
  const proof = () => channel().proof;
  const made = (id: typeof CHANNEL_CHECKS[number]) => proof()?.checks.find((check) => check.id === id);
  const result = (id: typeof CHANNEL_CHECKS[number]): Result => {
    // Without genuine hardware, nothing else in its report counts.
    if (id !== "hardware" && made("hardware")?.passed === false) return "none";
    const check = made(id);
    if (check) return check.passed ? "device" : "failed";
    // The first one without a result is the one going on.
    return channel().state === "verifying" && CHANNEL_CHECKS.find((other) => !made(other)) === id ? "waiting" : "none";
  };
  const why = () => t(channel().clock ? "protect.why.clock" : `protect.why.${proof()?.checks.find(({ passed }) => !passed)?.id ?? (platform.os === "web" ? "unknownPage" : "unknown")}`);
  return (
    <Sheet open title={t("protect.title")} onClose={props.onClose}>
      <View class="gap-6">
        <View class="gap-3">
          <Sample text={props.sample} />
          <If when={channel().state === "failed"} else={
            <State verification={channel()} title={t(`channel.${channel().state as "verifying"}.title`)} text={t(`channel.${channel().state as "verifying"}.text`)}>
              <If when={channel().state === "verified" ? proof() : undefined}>{(current) => <Text class="text-sm text-muted-foreground">{t("protect.at", { time: formatTimestamp(current().at) })}</Text>}</If>
              <If when={channel().state === "unreachable"}>
                <View class="flex-row pt-1"><Button variant="primary" label={t("common.tryAgain")} icon={icons.rotateCw} onPress={() => void store.connect()} /></View>
              </If>
            </State>
          }>
            <State verification={channel()} title={t("protect.blocked")} text={why()}>
              <Text class="text-sm leading-5 text-foreground">{t("protect.blockedText")}</Text>
              <View class="flex-row pt-1"><Button variant="primary" label={t("composer.checkAgain")} icon={icons.rotateCw} onPress={() => void store.connect()} /></View>
            </State>
          </If>
        </View>
        <Section title={t("protect.checks")}>
          <Each of={CHANNEL_CHECKS}>{(id) => <Check title={t(`protect.${id()}`)} text={t(`protect.${id()}${result(id()) === "device" ? "Text" : "Ask"}`)} result={result(id())} />}</Each>
          <Check title={t("protect.models")} text={t("protect.modelsText")} result={channel().state === "verified" ? "service" : "none"} last />
        </Section>
        <Section plain title={t("protect.limits")}>
          <View class="gap-2">
            <Each of={["limitDevice", "limitAccount", ...(store.features().search ? ["limitSearch" as const] : []), ...(store.features().search?.links ? ["limitLinks" as const] : []), ...(platform.os === "web" ? ["limitPage" as const] : []), "limitFlaws", "limitAnswers"] as const}>
              {(limit) => (
                <View class="flex-row gap-2">
                  <Text class="text-sm leading-5 text-muted-foreground" accessibilityLabel="">•</Text>
                  <Text class="min-w-0 flex-1 text-sm leading-5 text-muted-foreground">{t(`protect.${limit()}`, { provider: store.features().search?.provider ?? "" })}</Text>
                </View>
              )}
            </Each>
          </View>
        </Section>
        <If when={proof()}>
          {(current) => (
            <Experts evidence={current().evidence} name="phala-chat-evidence" saveFile={store.saveFile}>
              <Each of={current().checks} key={({ id }) => id}>
                {(check) => <If when={check().detail}>{(detail) => <Detail term={t(`protect.${check().id}`)}><Value text={detail()} /></Detail>}</If>}
              </Each>
              <Each of={current().facts} key={({ name }) => name}>
                {(fact) => <Detail term={fact().name}><Value mono text={fact().value} /></Detail>}
              </Each>
            </Experts>
          )}
        </If>
      </View>
    </Sheet>
  );
}

/**
 * One reply. This device checks the receipt's signature and the hardware it
 * names; only the service can compare the receipt with the text.
 */
export function ReplyProofSheet(props: {
  message: AssistantMessage; verification: Verification; modelName: string; sample?: string; saveFile?: SaveFile; onClose: () => void;
}): JSX.Element {
  const state = () => props.verification.state;
  const receipts = () => props.message.responses.flatMap(({ receipt }) => receipt ?? []);
  return (
    <Sheet open title={t(`reply.${state()}.title`)} onClose={props.onClose}>
      <View class="gap-6">
        <View class="gap-3">
          <Sample text={props.sample} />
          <State verification={props.verification} text={t(props.verification.clock ? "reply.clock.text" : `reply.${state()}.text`)} />
        </View>
        <Section title={t("protect.checks")}>
          <Check title={t("receipt.signed")} text={t(state() === "verified" ? "receipt.signedText" : "receipt.signedAsk")} result={({ verified: "device", failed: "failed", verifying: "waiting", unreachable: "none", unproven: "none", stopped: "none", imported: "none" } as const)[state()]} />
          <Check title={t("receipt.belongs")} text={t(state() === "verified" ? "receipt.belongsText" : "receipt.belongsAsk")} result={state() === "verified" ? "service" : "none"} last />
        </Section>
        <Experts evidence={{ receipts: receipts() }} name="phala-chat-receipt" saveFile={props.saveFile}>
          <Detail term={t("receipt.model")}><Value text={props.modelName} /></Detail>
          <If when={props.verification.detail}>{(detail) => <Detail term={t("receipt.signed")}><Value text={detail()} /></Detail>}</If>
        </Experts>
      </View>
    </Sheet>
  );
}

const MARKS: Record<Verification["state"], { icon: IconSource; tone: Tone; frame: string }> = {
  verifying: { icon: icons.shield, tone: "neutral", frame: "border-border" },
  verified: { icon: icons.shieldCheck, tone: "success", frame: "border-success/30 bg-success/10" },
  failed: { icon: icons.shieldX, tone: "danger", frame: "border-destructive/30 bg-destructive/10" },
  unreachable: { icon: icons.wifiOff, tone: "warning", frame: "border-warning/30 bg-warning/10" },
  unproven: { icon: icons.shield, tone: "warning", frame: "border-warning/30 bg-warning/10" },
  stopped: { icon: icons.shield, tone: "neutral", frame: "border-border" },
  imported: { icon: icons.shield, tone: "neutral", frame: "border-border" },
};

function State(props: { verification: Verification; title?: string; text: string; children?: JSX.Element }) {
  const mark = () => MARKS[props.verification.state];
  return (
    <View role="status" class={`flex-row gap-3 rounded-(--radius-group) border px-4 py-3 ${mark().frame}`}>
      <View class="pt-0.5"><Icon source={mark().icon} size={20} color={toneColor(mark().tone)} /></View>
      <View class="min-w-0 flex-1 gap-1">
        <If when={props.title}><Text class="text-sm font-semibold text-foreground">{props.title}</Text></If>
        <Text class="text-sm leading-5 text-foreground">{props.text}</Text>
        {props.children}
      </View>
    </View>
  );
}

function Check(props: { title: string; text: string; result: Result; last?: boolean }) {
  const result = () => RESULTS[props.result];
  return (
    <View class="flex-row gap-3 py-3" classList={{ "border-b border-border": !props.last }}>
      <View class="pt-0.5"><Icon source={result().icon} color={toneColor(result().tone)} /></View>
      <View class="min-w-0 flex-1 gap-0.5">
        <Text class="text-sm font-medium text-foreground">{props.title}</Text>
        <Text class="text-sm leading-5 text-muted-foreground">{props.text}</Text>
        <Text class={`text-sm ${TONE_TEXT[result().tone]}`}>{t(`protect.${result().text}`)}</Text>
      </View>
    </View>
  );
}

function Sample(props: { text?: string }) {
  return (
    <If when={props.text}>
      {(text) => (
        <View class="flex-row items-center gap-2 rounded-(--radius-group) bg-warning/15 px-3 py-2">
          <Icon source={icons.flaskConical} size={14} color={toneColor("warning")} />
          <Text class="min-w-0 flex-1 text-sm font-medium text-warning">{text()}</Text>
        </View>
      )}
    </If>
  );
}

function Experts(props: { evidence: object; name: string; saveFile?: SaveFile; children?: JSX.Element }) {
  const evidence = () => `${JSON.stringify(props.evidence, null, 2)}\n`;
  const save = async () => {
    try {
      await props.saveFile?.(`${props.name}.json`, evidence());
    } catch {
      notify(t("export.failed"), "danger");
    }
  };
  const copy = async () => {
    await Clipboard.writeText(evidence());
    notify(t("common.copied"));
  };
  return (
    <Disclosure label={t("protect.experts")}>
      <View class="gap-3 px-0.5">
        {props.children}
        <View class="flex-row pt-1">
          <If when={props.saveFile} else={<Button label={t("protect.copy")} icon={icons.copy} onPress={() => void copy()} />}>
            <Button label={t("protect.download")} icon={icons.download} onPress={() => void save()} />
          </If>
        </View>
      </View>
    </Disclosure>
  );
}
