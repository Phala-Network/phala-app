// What pays and how much of it is used. Only to read: whatever changes it is done on the provider's website.
import { Text, View } from "nsh";
import { SERVICE_PROVIDERS } from "../../shared/contracts";
import { formatMoney, formatNearDay } from "../../shared/lib/intl";
import { Button, icons, Muted, Section } from "../ui";
import { type Account, type AccountStore, type Payer, offersBilling, payerOf } from "./account-store";
import { t } from "./i18n";
import { SettingRow } from "./SettingRow";

/** A saved choice says nothing about whether the next message will be covered. */
export function planRow({ funding, plan, withoutPlan }: Payer): { title: string; about?: string } {
  if (withoutPlan) return { title: t("plan.none"), about: funding === "credits" ? t("plan.balanceSelected") : undefined };
  if (funding === "credits") return { title: t("plan.balanceSelected") };
  if (funding !== "subscription") return { title: t("plan.unknown") };
  const title = plan?.name ?? t("plan.selected");
  if (plan?.inactive) return { title, about: t("plan.inactive") };
  return { title, about: plan?.overflows ? t("plan.overflows") : undefined };
}

function Allowance(props: { plan: Payer["plan"] }) {
  const used = () => props.plan?.usedPercent;
  const usedUp = () => used() === 100;
  return (
    <View class="gap-2 py-3">
      <If when={used() !== undefined} else={<Muted text={t("plan.usageUnknown")} />}>
        <View class="flex-row flex-wrap items-center justify-between gap-x-3">
          <Text class="text-sm font-medium text-foreground">{t("plan.allowance")}</Text>
          <Text class={`text-sm ${usedUp() ? "text-warning" : "text-muted-foreground"}`}>{usedUp() ? t("plan.usedUp") : t("payer.used", { percent: used() ?? 0 })}</Text>
        </View>
        <View accessible={false} class="h-1.5 overflow-hidden rounded-full bg-accent">
          <View class={`h-full rounded-full ${usedUp() ? "bg-warning" : "bg-primary"}`} style={{ width: `${used() ?? 0}%` }} />
        </View>
      </If>
      <If when={props.plan?.resetsAt}>{(resets) => <Text class="text-sm text-muted-foreground">{t("plan.resets", { day: formatNearDay(resets().getTime()) })}</Text>}</If>
    </View>
  );
}

export function PlanSettings(props: { accounts: AccountStore; account: Account; onPayer: () => void }) {
  void props.accounts.refresh();
  const payer = () => payerOf(props.account);
  const row = () => planRow(payer());
  const billing = () => offersBilling(payer());
  const status = () => {
    const { reading, failed, funding, balance } = payer();
    if (reading) return t("plan.reading");
    if (failed) return t("plan.failed");
    if (props.account.provider === "redpill" && funding === "credits" && !balance) return t("plan.balanceUnknown");
    return undefined;
  };
  return <>
    <Section title={t("plan.title")}>
      <SettingRow title={row().title} description={row().about} />
      <If when={props.accounts.severalPayers}>
        <SettingRow title={t("payer.title")} description={payer().workspace} last={!billing() && !payer().balance}><Button label={t("payer.change")} onPress={props.onPayer} /></SettingRow>
      </If>
      <If when={status()}>{(text) => <View role="status" class="py-2.5"><Muted text={text()} /></View>}</If>
      <If when={payer().balance}>{(balance) => <SettingRow title={t("payer.balance")} description={formatMoney(balance().amount)} last={!billing()} />}</If>
      <If when={billing()}>
        <SettingRow title={t("common.billing")} description={t("plan.website", { provider: SERVICE_PROVIDERS[props.account.provider].label })} last>
          <Button label={t("common.openWebsite")} accessibilityLabel={t("settings.open", { name: t("common.billing") })} icon={icons.externalLink} onPress={() => void props.accounts.openBilling()} />
        </SettingRow>
      </If>
    </Section>
    <If when={payer().funding === "subscription" && !payer().withoutPlan && !payer().plan?.inactive && !payer().failed && (!payer().reading || payer().plan)}>
      <Section title={t("common.usage")}><Allowance plan={payer().plan} /></Section>
    </If>
  </>;
}
