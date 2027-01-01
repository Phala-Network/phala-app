// What pays and how much of it is used. Only to read: whatever changes it is done on the provider's website.
import { signal, Text, View } from "nsh";
import { SERVICE_PROVIDERS } from "../../shared/contracts";
import { formatMoney, formatNearDay } from "../../shared/lib/intl";
import { Button, icons, Muted, Section } from "../ui";
import { type Account, type AccountStore, type Payer, payerOf } from "./account-store";
import { t } from "./i18n";
import { SettingRow } from "./SettingRow";

/** What pays, and nothing that the provider does not say: of a plan that does not pay here, Phala tells nothing. */
export function planRow({ funding, plan, withoutPlan }: Payer): { title: string; about?: string } {
  if (funding === "subscription") return { title: plan?.name ?? t("payer.planNameless"), about: plan?.inactive ? t("plan.inactive") : plan?.overflows ? t("plan.overflows") : t("plan.pays") };
  if (funding === "credits") return withoutPlan ? { title: t("plan.none"), about: t("plan.balancePays") } : { title: t("plan.balancePays"), about: t("plan.balanceAbout") };
  return { title: t("plan.unknown") };
}

function Week(props: { plan: Payer["plan"]; reading: boolean }) {
  const used = () => props.plan?.usedPercent;
  const usedUp = () => (used() ?? 0) >= 100;
  return (
    <If when={used() !== undefined} else={<View role="status" class="py-2.5"><Muted text={t(props.reading ? "plan.reading" : "plan.usageUnknown")} /></View>}>
      <View class="gap-2 py-3">
        <View class="flex-row flex-wrap items-center justify-between gap-x-3">
          <Text class="text-sm font-medium text-foreground">{t("plan.week")}</Text>
          <Text class={`text-sm ${usedUp() ? "text-warning" : "text-muted-foreground"}`}>{usedUp() ? t("plan.usedUp") : t("payer.used", { percent: used()! })}</Text>
        </View>
        {/* The text above says the same. */}
        <View accessible={false} class="h-1.5 overflow-hidden rounded-full bg-accent">
          <View class={`h-full rounded-full ${usedUp() ? "bg-warning" : "bg-primary"}`} style={{ width: `${Math.min(100, used()!)}%` }} />
        </View>
        <If when={props.plan?.resetsAt}>{(resets) => <Text class="text-sm text-muted-foreground">{t("plan.resets", { day: formatNearDay(resets().getTime()) })}</Text>}</If>
      </View>
    </If>
  );
}

export function PlanSettings(props: { accounts: AccountStore; account: Account; onPayer: () => void }) {
  const reading = signal(true);
  void props.accounts.refresh().finally(() => reading.set(false));
  const payer = () => payerOf(props.account);
  const row = () => planRow(payer());
  return <>
    <Section title={t("plan.title")}>
      <SettingRow title={row().title} description={row().about} />
      <If when={props.accounts.severalPayers}>
        <SettingRow title={t("payer.title")} description={payer().workspace}><Button label={t("payer.change")} onPress={props.onPayer} /></SettingRow>
      </If>
      <If when={payer().balance}>{(balance) => <SettingRow title={t("payer.balance")} description={formatMoney(balance().amount)} last={payer().withoutBilling} />}</If>
      <If when={!payer().withoutBilling}>
        <SettingRow title={t("common.billing")} description={t("plan.website", { provider: SERVICE_PROVIDERS[props.account.provider].label })} last>
          <Button label={t("common.openWebsite")} accessibilityLabel={t("settings.open", { name: t("common.billing") })} icon={icons.externalLink} onPress={() => void props.accounts.openBilling()} />
        </SettingRow>
      </If>
    </Section>
    <If when={payer().funding === "subscription" && !payer().plan?.inactive}>
      <Section title={t("common.usage")}><Week plan={payer().plan} reading={reading()} /></Section>
    </If>
  </>;
}
