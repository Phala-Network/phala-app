import { computed, effect, signal, Text, View, type JSX } from "nsh";
import { Input } from "nsh/base";
import type { ModelKind, ModelSummary } from "../shared/contracts";
import { backendUnavailable, state } from "./session";
import { Button, Card, CardHeader, CONTROL, CONTROL_TEXT, Detail, Empty, Icon, IconButton, icons, ModelMark, Segmented, Sheet, Value, TEE } from "./ui";
import { ModelTable } from "./pages/ModelTable";
import { useCopy } from "./pages/use-copy";
import { formatCalendarDate, formatCount } from "./pages/format";
import { catalogLabel, displayName, hasContextWindow, hasOutputTokens, MODEL_KINDS, modelColumns, modelLifecycle, modelMatches, modelPrices } from "./pages/models";
import { countText, t } from "./i18n";

type Filter = ModelKind | "all";

/** About a screen of rows. */
const ROWS_AT_ONCE = 15;

/** The verified catalog by kind, with search, prices and each model's details. */
export function Models(): JSX.Element {
  const selected = signal<Filter>("all");
  const search = signal("");
  const details = signal<ModelSummary | undefined>(undefined);
  const { copy, isCopied } = useCopy();
  const models = () => state().catalog?.models ?? [];
  const kinds = () => MODEL_KINDS.filter((kind) => models().some((model) => model.kind === kind.value));
  const filter = (): Filter => kinds().some((kind) => kind.value === selected()) ? selected() : "all";
  // One table per kind, in the tabs' order, so a column's prices share a unit.
  const sections = computed(() => kinds().map((kind) => {
    const listed = models().filter((model) => model.kind === kind.value);
    return { kind, models: listed, columns: modelColumns(kind.value, listed) };
  }));
  const shown = computed(() => new Set(models().filter((model) => (filter() === "all" || model.kind === filter()) && modelMatches(model, search())).map(({ id }) => id)));
  const shownIn = (section: { models: ModelSummary[] }) => section.models.filter(({ id }) => shown().has(id)).length;
  // The page answers while a long catalog is drawn: some rows in each frame, those asked for first.
  // Every row then stays, and the filter only hides it, so that the browser finds all of them.
  const drawn = signal<ReadonlySet<string>>(new Set());
  effect(() => {
    const waiting = sections().flatMap((section) => section.models).filter(({ id }) => !drawn().has(id));
    if (!waiting.length) return;
    const next = [...waiting.filter(({ id }) => shown().has(id)), ...waiting.filter(({ id }) => !shown().has(id))].slice(0, ROWS_AT_ONCE);
    const draw = () => drawn.set(new Set([...drawn(), ...next.map(({ id }) => id)]));
    if (!drawn().size) return draw();
    const frame = requestAnimationFrame(draw);
    return () => cancelAnimationFrame(frame);
  });
  const description = () => state().catalog
    ? `${countText("models.count", models().length)} · ${state().status === "verified" ? t("models.verifiedService") : t("models.lastCatalog")}`
    : t("common.unavailable");
  return (
    <View class="@container/models gap-4" classList={{ hidden: backendUnavailable() }}>
      <Card>
        <CardHeader title={t("models.catalog")} description={description()} />
        <If when={models().length > 0}>
          <View class="flex-row flex-wrap items-center justify-between gap-2">
            <If when={kinds().length > 1}>
              <Segmented<Filter>
                label={t("models.kind")}
                value={filter()}
                options={[{ value: "all", label: t("models.all") }, ...kinds().map((kind) => ({ ...kind, label: t(kind.label) }))]}
                onChange={(value) => selected.set(value)}
              />
            </If>
            <View class={`${CONTROL} w-60 grow flex-row items-center gap-2 rounded-(--radius-control) border border-input bg-field px-3 @max-[640px]/models:w-full`}>
              <Icon source={icons.search} muted />
              <Input
                value={search()}
                placeholder={t("models.searchHint")}
                accessibilityLabel={t("models.search")}
                autoCorrect={false}
                autoCapitalize="none"
                onChange={({ value }) => search.set(value)}
                class={`h-full min-w-0 flex-1 bg-transparent ${CONTROL_TEXT} text-foreground placeholder:text-muted-foreground focus-visible:ring-2 focus-visible:ring-ring`}
              />
            </View>
          </View>
        </If>
        <If when={models().length > 0} else={<Empty text={t("models.empty")} />}>
          <If when={shown().size === 0}>
            <Empty text={t("models.noMatch")}><Button label={t("models.clearSearch")} onPress={() => search.set("")} /></Empty>
          </If>
          <View class="gap-5" classList={{ hidden: shown().size === 0 }}>
            <Each of={sections()} key={(section) => section.kind.value}>
              {(section) => (
                <View class="gap-1" classList={{ hidden: shownIn(section()) === 0 }}>
                  <If when={filter() === "all"}>
                    <View class="flex-row items-center gap-1.5 px-2 pb-1">
                      <Icon source={section().kind.icon} size={14} muted />
                      <Text role="header" class="text-sm font-medium text-foreground">{t(section().kind.label)}</Text>
                      <Text class="text-sm text-muted-foreground">{formatCount(shownIn(section()))}</Text>
                    </View>
                  </If>
                  <ModelTable label={t(section().kind.label)} models={section().models.filter(({ id }) => drawn().has(id))} isShown={(id) => shown().has(id)} columns={section().columns}
                    isCopied={isCopied} onCopy={(id) => void copy(id)} onOpen={details.set} />
                </View>
              )}
            </Each>
          </View>
        </If>
      </Card>
      <If when={details()}>
        {(model) => <ModelSheet model={model()} copied={isCopied(model().id)} onCopy={() => void copy(model().id)} onClose={() => details.set(undefined)} />}
      </If>
    </View>
  );
}

function ModelSheet(props: { model: ModelSummary; copied: boolean; onCopy: () => void; onClose: () => void }): JSX.Element {
  const m = () => props.model;
  const kind = () => { const known = MODEL_KINDS.find((entry) => entry.value === m().kind); return known ? t(known.label) : m().kind; };
  const lifecycle = () => modelLifecycle(m());
  const labels = (values: string[]) => values.map(catalogLabel).join(", ");
  const tokens = (count: number) => t("models.tokenCount", { count: formatCount(count) });
  return (
    <Sheet open mark={<ModelMark id={m().id} />} title={displayName(m())} description={[kind(), m().isTee && TEE, m().uncensored && t("models.uncensored")].filter(Boolean).join(" · ")} onClose={props.onClose}>
      <View class="gap-4">
        <If when={m().description}><Text class="select-text text-sm text-muted-foreground">{m().description}</Text></If>
        <Detail term={t("models.id")}>
          <View class="flex-row items-center gap-1">
            <Value mono text={m().id} />
            <IconButton ghost size="xs" label={t("models.copyId")} icon={props.copied ? icons.check : icons.copy} onPress={props.onCopy} />
          </View>
        </Detail>
        <If when={lifecycle()}>
          {(state) => <Detail term={t("models.deprecation")}><Value text={t(state().status === "deprecated" ? "models.deprecatedOn" : "models.deprecatesOn", { date: formatCalendarDate(state().date) })} /></Detail>}
        </If>
        <If when={m().inputModalities.length > 0}><Detail term={t("models.inputs")}><Value text={labels(m().inputModalities)} /></Detail></If>
        <If when={m().outputModalities.length > 0}><Detail term={t("models.outputs")}><Value text={labels(m().outputModalities)} /></Detail></If>
        <If when={hasContextWindow(m()) && m().contextLength}><Detail term={t("models.context")}><Value text={tokens(m().contextLength ?? 0)} /></Detail></If>
        <If when={hasOutputTokens(m()) && m().maxOutputLength}><Detail term={t("models.maxOutput")}><Value text={tokens(m().maxOutputLength ?? 0)} /></Detail></If>
        <If when={m().capabilities.length > 0}><Detail term={t("models.capabilities")}><Value text={labels(m().capabilities)} /></Detail></If>
        <Detail term={t("models.price")}>
          <If when={modelPrices(m()).length > 0} else={<Value text={t("models.notListed")} />}>
            <View class="gap-1.5">
              <Each of={modelPrices(m())} key={(price) => price.label}>
                {(price) => (
                  <View class="flex-row justify-between gap-4">
                    <Text class="text-sm text-muted-foreground">{price().label}</Text>
                    <Text class="text-sm text-foreground" style={{ fontVariant: ["tabular-nums"] }}>{price().value}</Text>
                  </View>
                )}
              </Each>
            </View>
          </If>
        </Detail>
      </View>
    </Sheet>
  );
}
