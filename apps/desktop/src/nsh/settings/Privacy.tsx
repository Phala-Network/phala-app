import { Text, token, View } from "nsh";
import type { JSX } from "nsh";
import { navigate, state } from "../session";
import { Button, Icon, icons, Section } from "../ui";
import type { AppState, VerificationCheck } from "../../shared/contracts";
import { detailWithoutWarning, hasLiveVerification } from "../../shared/lib/protection";
import { formatTimestamp, hardwareName, shorten } from "../../shared/lib/format";
import { Notice, Row } from "./controls";
import { isKey, serviceText, t } from "../i18n";

const STATUS_CLASS = {
  success: "text-success",
  danger: "text-destructive",
  warning: "text-warning",
} as const;

function checkTone(check: VerificationCheck): keyof typeof STATUS_CLASS {
  if (check.status === "pass") return check.warning ? "warning" : "success";
  return check.status === "fail" ? "danger" : "warning";
}

function facts(current: AppState): Array<{ ok: boolean; title: string; detail: string }> {
  const verified = hasLiveVerification(current);
  const identity = current.identity;
  const passed = (id: string) => current.checks.some((check) => check.id === id && check.status === "pass");
  const proofs = current.activity.filter((item) => item.receiptId);
  const proven = proofs.filter((item) => item.verified === true).length;
  const failed = proofs.filter((item) => item.verified === false).length;
  return [
    {
      ok: verified && passed("id-6"),
      title: t("privacy.channel"),
      detail: verified
        ? t("privacy.channelText")
        : t("privacy.noConnection"),
    },
    {
      ok: verified && identity?.trustLevel === "hardware_verified",
      title: t("privacy.identity"),
      detail: verified && identity
        ? t("privacy.identityText", {
            hardware: hardwareName(identity.teeType),
            trust: trustText(identity.trustLevel).toLowerCase(),
            commit: identity.source.repoCommit ? shorten(identity.source.repoCommit, 11) : t("privacy.unknownCommit"),
          })
        : t("privacy.noIdentity"),
    },
    {
      ok: proofs.length > 0 && proven === proofs.length,
      title: t("privacy.receipts"),
      detail: proofs.length
        ? t("privacy.receiptsText", { verified: proven, failed, unknown: proofs.length - proven - failed })
        : t("privacy.noReceipts"),
    },
  ];
}

/** What the service attests about itself, by its own names where the app has no text. */
const trustText = (level: string): string => {
  const key = `privacy.trust.${level}`;
  return isKey(key) ? t(key) : level.replaceAll("_", " ");
};

const checkTitle = (check: VerificationCheck): string => {
  const key = `privacy.check.${check.id}`;
  return isKey(key) ? t(key) : check.title;
};

/** What protection proves about the service and this connection, and the checks behind it. */
export function Privacy(): JSX.Element {
  const verified = () => hasLiveVerification(state());
  // Why protection failed; a stopped background service is the problem, and its error the cause.
  const failureText = () => {
    const current = state();
    const failure = current.protection.tone === "danger" ? current.endpointError ?? current.error : undefined;
    if (!failure) return undefined;
    const cause = current.backendConnected === false && current.error !== failure ? `\n${t("overview.details", { text: serviceText(current.error ?? "", current.errorCode) })}` : "";
    return t("privacy.failure", { title: serviceText(current.protection.title, current.protection.titleCode), reason: serviceText(failure, current.endpointError ? current.endpointErrorCode : current.errorCode) }) + cause;
  };
  const identity = () => state().identity;
  const passed = (id: string) => state().checks.some((check) => check.id === id && check.status === "pass");
  return <View>
    <Notice text={failureText()} />
    <Notice
      icon={verified() ? icons.shieldCheck : state().status === "verifying" ? icons.refreshCw : icons.shieldX}
      tone={verified() ? "success" : state().status === "error" ? "danger" : "neutral"}
      text={verified() ? t("privacy.verified")
        : state().status === "verifying" ? t("privacy.checking")
        : t("privacy.notVerified")}
    />
    <View>
      <Each of={facts(state())} key={(fact) => fact.title}>
        {(fact) => <Row title={fact().title} description={fact().detail} leading={
          <View class={`size-5 items-center justify-center rounded-full ${fact().ok ? "bg-brand" : "bg-warning/10"}`}>
            <Icon source={fact().ok ? icons.check : icons.lockOpen} size={12} color={token(fact().ok ? "brand-foreground" : "warning")} />
          </View>
        } />}
      </Each>
    </View>
    <Text class="mt-3 text-xs text-muted-foreground">{`${passed("id-5") ? t("privacy.custodyPassed") : t("privacy.custodyUnknown")}${t("language.sentenceSpace")}${t("privacy.limits")}`}</Text>
    <View class="mt-3 flex-row justify-end">
      <Button label={t("privacy.openUsage")} onPress={() => navigate("usage")} />
    </View>
    <If when={identity()}>
      {(current) => <View class="mt-4">
        <Section plain title={verified() ? t("privacy.current") : t("privacy.last")}>
          <Row title={t("privacy.hardware")} description={hardwareName(current().teeType)} />
          <Row title={t("privacy.trust")} description={trustText(current().trustLevel)} />
          <Row title={t("privacy.commit")} description={current().source.repoCommit ?? t("privacy.unknown")} />
          <Row title={t("privacy.validUntil")} description={formatTimestamp(current().keysetNotAfter * 1_000, true)} />
          <Row title={t("privacy.serving")} description={current().serving} />
          <Row title={t("privacy.channelName")} description={verified() && passed("id-6") ? t("privacy.pinned") : t("privacy.notEstablished")} />
          <Row title={t("privacy.keyset")} description={current().keysetDigest} />
          <If when={current().tlsSpki}>{(spki) => <Row title={t("privacy.tlsKey")} description={spki()} />}</If>
          <If when={current().source.repoUrl}>{(url) => <Row title={t("privacy.repository")} description={url()} />}</If>
          <If when={current().source.imageDigest}>{(digest) => <Row title={t("privacy.image")} description={digest()} />}</If>
        </Section>
      </View>}
    </If>
    <If when={state().checks.length > 0}>
      <View class="mt-4">
        <Section plain title={t("privacy.checks")} detail={t("privacy.passedCount", { passed: state().checks.filter((check) => check.status === "pass").length, total: state().checks.length })}>
          <Each of={state().checks} key={(check) => check.id}>
            {(check) => <Row
              title={checkTitle(check())}
              description={[
                check().status === "pass" && check().warning ? t("overview.warning", { text: check().warning ?? "" }) : "",
                check().status === "pass" && check().warning ? detailWithoutWarning(check().detail, check().warning ?? "") : check().detail,
              ].filter(Boolean).join("\n")}
            >
              <Text class={`text-xs font-semibold ${STATUS_CLASS[checkTone(check())]}`}>{check().status === "pass" && check().warning ? t("privacy.passWarning") : t(`privacy.${check().status}`)}</Text>
            </Row>}
          </Each>
        </Section>
      </View>
    </If>
  </View>;
}
