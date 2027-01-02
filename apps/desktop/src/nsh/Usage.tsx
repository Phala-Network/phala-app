import { cleanup, computed, linkedSignal, resource, Scroll, signal, Text, UrlScheme, View, windowSize, type JSX } from "nsh";
import { Calendar, Popover, type CalendarEntry, type CalendarValue } from "nsh/base";
import type { UsagePage, UsageQuery } from "../shared/contracts";
import { api, backendUnavailable, desktopUsageFilters, isWeb, state, webAddress } from "./session";
import { PICKER, AgentMark, Button, Card, CardHeader, Empty, FLOATING, Icon, IconButton, icons, popup, SECTION_TITLE, Segmented, Select, Stat, SURFACE } from "./ui";
import { protectedShare, type UsageMetric } from "../shared/lib/format";
import { formatCount, inLanguage } from "../shared/lib/intl";
import { agentName, formatMediaUsage, formatMoney, formatTokens } from "./pages/format";
import { agentsView } from "./pages/agents";
import { modelNames } from "./pages/models";
import { receiptSheet, UsageList } from "./pages/receipt";
import { UsageChart, UsageChartPlaceholder } from "./pages/usage-chart";
import { DATE_PRESETS, USAGE_PAGE_SIZES, dayKey, usageDateBounds, usageDateLabel } from "./pages/usage-data";
import { DEFAULT_FILTERS, formatUsageSearch, parseUsageSearch, USAGE_PATH, type UsageFilters } from "./pages/usage-search";
import { countText, t } from "./i18n";

const monthFormat = inLanguage((language) => new Intl.DateTimeFormat(language, { month: "short" }));
const monthName = (month: number) => monthFormat().format(new Date(2000, month - 1, 1));
/** Beside the sidebar there is room for two only in a wide window. */
const twoMonths = () => windowSize().width >= 1024;

function calendarItem(item: CalendarEntry) {
  switch (item.kind) {
    case "previous": return <Icon source={icons.chevronLeft} />;
    case "next": return <Icon source={icons.chevronRight} />;
    case "weekday": return <Text class="text-xs text-muted-foreground">{t("usage.weekdays").split(" ")[item.value]}</Text>;
    case "month": return <Text>{monthName(item.value)}</Text>;
    case "monthToggle": return <Text class="font-medium">{twoMonths() ? t("usage.monthYear", { month: monthName(item.month), year: item.year }) : monthName(item.month)}</Text>;
    default: return <Text class={item.today && !item.outside ? "font-semibold" : ""}>{String(item.value)}</Text>;
  }
}

/** The last selection and one first page, discarded with the signed-in workspace. */
export interface UsageCache {
  selection?: { backend?: string; filters: UsageFilters; metric: UsageMetric };
  first?: { key: string; revision: number; page: UsagePage };
}

interface UsageRecords extends Pick<UsagePage, "items" | "nextCursor"> { filter: string; index: number }

export function usageSelection(cache: UsageCache) {
  return cache.selection?.backend === state().backendInstance ? cache.selection : undefined;
}

/** Usage history: filters, totals, a chart by model and the paged records with their receipts. */
export function Usage(props: { cache: UsageCache }): JSX.Element {
  const selection = usageSelection(props.cache);
  // Only the sidebar restores filters. View all and Open Usage start with the full history.
  const current = signal<UsageFilters>(isWeb ? parseUsageSearch(webAddress().search) : desktopUsageFilters() ?? DEFAULT_FILTERS);
  const metric = signal<UsageMetric>(selection?.metric ?? "tokens");
  cleanup(() => {
    props.cache.selection = { backend: state().backendInstance, filters: current(), metric: metric() };
  });
  const receipt = receiptSheet();
  const agentFilter = () => current().agent;
  const modelFilter = () => current().model;
  const range = () => current().range;
  const pageSize = () => current().rows;
  /** Each filter change creates a browser history entry. */
  const update = (next: Partial<UsageFilters>) => {
    const filters = { ...current(), ...next };
    current.set(filters);
    if (isWeb && webAddress().pathname === USAGE_PATH) {
      const search = formatUsageSearch(filters);
      if (search !== webAddress().search) UrlScheme.setUrl(USAGE_PATH + search, { history: "push" });
    }
  };
  if (isWeb) {
    // Back and Forward between filters, and a link edited in the address bar.
    const restore = () => {
      if (webAddress().pathname === USAGE_PATH) current.set(parseUsageSearch(webAddress().search));
    };
    cleanup(UrlScheme.on("change", restore));
  }
  const filters = computed((): UsageQuery => {
    const { since, until } = usageDateBounds(range());
    return { agent: agentFilter() || undefined, model: modelFilter() || undefined, since, until, limit: pageSize() };
  });
  const filterKey = computed(() => JSON.stringify([state().backendInstance, filters()]));
  // A cursor belongs to one filter set. A usage refresh keeps the current page.
  // The totals, the chart and the first records come in one answer, which takes long
  // for a long history. The pages after it ask for their records alone.
  const cursors = linkedSignal<(string | undefined)[]>(() => {
    filterKey();
    return [undefined];
  });
  const pageIndex = () => cursors().length - 1;
  // New records go on top. On a later page the totals stay as they were when it was
  // reached, so that its numbers and its records go on fitting; the first page has them all.
  const revision = computed((kept: number | undefined) => pageIndex() === 0 || kept === undefined ? state().usageRevision : kept);
  // A refresh can retain the current results, but a different filter or service
  // must never show the previous records and totals.
  const query = computed(() => ({ key: filterKey(), revision: revision() }), {
    equals: (a, b) => a.key === b.key && a.revision === b.revision,
  });
  // Revalidate on every visit, starting from an exact match so the chart stays in place.
  const cached = props.cache.first;
  const initialValue = cached?.key === filterKey() && cached.revision === query().revision ? cached : undefined;
  const result = resource(query, async ({ key, revision }, { signal }) => {
    const response = { key, revision, page: await api.queryUsage(filters()) };
    if (!signal.aborted) props.cache.first = response;
    return response;
  }, { initialValue });
  const page = () => result()?.key === filterKey() ? result()?.page : undefined;
  const pageKey = computed(() => JSON.stringify([filterKey(), cursors().at(-1), state().usageRevision]));
  const later = resource(() => pageIndex() > 0 && pageKey(), async (key, { signal }) => {
    const [index, cursor] = [pageIndex(), cursors().at(-1)];
    const { items, nextCursor } = await api.queryUsage({ ...filters(), cursor, itemsOnly: true });
    // Nothing is left there once the history is cleared.
    if (!items.length && !signal.aborted) cursors.set([undefined]);
    return { key, filter: filterKey(), index, items, nextCursor };
  });
  /** The records in view, with the page that they belong to: until the next ones are there, those before them. */
  const records = computed<UsageRecords | undefined>((shown: UsageRecords | undefined) => {
    const first = page();
    if (pageIndex() === 0) return first && { filter: filterKey(), index: 0, items: first.items, nextCursor: first.nextCursor };
    const next = later();
    return next?.key === pageKey() ? next : shown?.filter === filterKey() ? shown : undefined;
  });
  const source = () => pageIndex() === 0 ? result : later;
  const loading = () => result.loading() || pageIndex() > 0 && later.loading();
  const failed = () => source().error() && !loading();
  // A revision can also mean history was cleared. Keep the chart layout, never the old figures.
  const restoringChart = () => !page() && !result.error() && cached?.key === filterKey() && Boolean(cached.page.summary.requests);
  const bounds = () => {
    const { start, end } = usageDateBounds(range());
    return { start, end };
  };
  const agentOptions = () => [...new Set([
    ...(agentFilter() ? [agentFilter()] : []),
    ...agentsView.agents().map((entry) => entry.id),
    ...(page()?.agents ?? []),
  ])];
  const modelOptions = () => [...new Set([...(modelFilter() ? [modelFilter()] : []), ...(page()?.models ?? [])])];
  const filtered = () => Boolean(agentFilter() || modelFilter() || range().preset !== DEFAULT_FILTERS.range.preset);
  // Clearing filters preserves the page size.
  const clearFilters = () => update({ agent: "", model: "", range: DEFAULT_FILTERS.range });
  const position = () => {
    const current = records();
    if (!current?.items.length) return "";
    const first = current.index * pageSize() + 1;
    return t("usage.position", { first: formatCount(first), last: formatCount(first + current.items.length - 1), total: formatCount(page()?.summary.requests ?? 0) });
  };
  const paged = () => pageIndex() > 0 || Boolean(records()?.nextCursor);
  const calendarOpen = signal(false);
  const calendarHeight = signal<number | undefined>(undefined);
  const draft = signal<CalendarValue>(null);
  const applyRange = () => {
    const dates = draft();
    if (Array.isArray(dates) && dates[0] && dates[1]) {
      update({ range: { preset: "custom", from: dates[0], to: dates[1] } });
      calendarOpen.set(false);
    }
  };
  const complete = () => {
    const dates = draft();
    return Array.isArray(dates) && Boolean(dates[0] && dates[1]);
  };
  const customRange = (): CalendarValue => {
    const current = range();
    if (current.preset === "custom") return [current.from, current.to];
    const { start, end } = usageDateBounds(current);
    return start && end ? [dayKey(start), dayKey(end)] : null;
  };
  return (
    <View class="@container/usage gap-4" classList={{ hidden: backendUnavailable() }}>
      <View role="group" accessibilityLabel={t("usage.filters")} class="flex-row flex-wrap items-center gap-2">
        <View class="max-w-56 @max-[480px]/usage:max-w-none @max-[480px]/usage:basis-[40%] @max-[480px]/usage:grow">
          <Select inline label={t("common.agent")} renderMark={(id) => <AgentMark compact id={id()} name={agentName(id())} />} value={agentFilter()} onChange={(value) => update({ agent: value })} searchable={agentOptions().length >= 8}
            options={[{ value: "", label: t("usage.allAgents") }, ...agentOptions().map((entry) => ({ value: entry, label: agentName(entry) }))]} />
        </View>
        <View class="max-w-72 @max-[480px]/usage:max-w-none @max-[480px]/usage:basis-[40%] @max-[480px]/usage:grow">
          <Select inline label={t("common.model")} value={modelFilter()} onChange={(value) => update({ model: value })} searchable={modelOptions().length >= 8}
            options={[{ value: "", label: t("usage.allModels") }, ...modelOptions().map((entry) => ({ value: entry, label: modelNames(state().catalog?.models)(entry) }))]} />
        </View>
        <View class="@max-[480px]/usage:w-full">
          <Popover open={calendarOpen()} align="start" offset={6} margin={12}
            onOpenChange={({ open }) => {
              if (open) draft.set(customRange());
              calendarOpen.set(open);
            }}
            onPosition={({ available }) => calendarHeight.set(available.height)}
            popupStyle={{ maxHeight: calendarHeight() }}
            {...popup(`w-[312px] rounded-(--radius-popup) ${FLOATING} p-3 lg:w-[560px]`)}
            trigger={<View class={PICKER} accessibilityLabel={t("usage.dateRange", { range: usageDateLabel(range()) })}>
              <Icon source={icons.calendarRange} />
              <Text class="min-w-0 shrink truncate text-sm pointer-coarse:text-[16px] text-foreground">{usageDateLabel(range())}</Text>
              <View class="ml-auto"><Icon source={icons.chevronDown} muted /></View>
            </View>}>
            <Scroll class="min-h-0 shrink">
              <View class="gap-3">
                <Select label={t("usage.quickRange")} placeholder={t("usage.customRange")} value={range().preset === "custom" ? undefined : range().preset} onChange={(value) => {
                  if (value === "24h" || value === "7d" || value === "30d" || value === "90d" || value === "all") {
                    update({ range: { preset: value } });
                    calendarOpen.set(false);
                  }
                }} options={DATE_PRESETS.map((value) => ({ value, label: t(`usage.preset.${value}`) }))} />
                <Calendar range numberOfMonths={twoMonths() ? 2 : 1}
                  value={draft()} onChangeStart={({ value }) => draft.set(value)} onChange={({ value }) => draft.set(value)}
                  previousAccessibilityLabel={t("usage.previousMonth")} nextAccessibilityLabel={t("usage.nextMonth")}
                  class="gap-1" headerClass="flex-row items-center justify-between" bodyClass="gap-3"
                  itemClass="h-8 min-w-8 items-center justify-center rounded-md text-sm text-foreground hover:bg-muted focus-visible:ring-2 focus-visible:ring-ring selected:bg-brand selected:text-brand-foreground data-range-middle:rounded-none data-range-middle:bg-muted data-range-middle:text-foreground data-range-preview-middle:bg-muted data-outside:text-muted-foreground selected:data-outside:bg-transparent selected:data-outside:text-muted-foreground data-range-middle:data-outside:bg-transparent data-range-middle:data-outside:text-muted-foreground disabled:opacity-40"
                  renderItem={calendarItem}
                  disabledMatcher={{ before: "1970-01-01", after: dayKey(new Date()) }} />
              </View>
            </Scroll>
            <View class="mt-3 flex-row flex-wrap items-center justify-end gap-2">
              <Text class="max-w-full grow text-xs text-muted-foreground">{Intl.DateTimeFormat().resolvedOptions().timeZone}</Text>
              <View class="flex-row gap-2">
                <Button label={t("common.cancel")} onPress={() => calendarOpen.set(false)} />
                <Button label={t("usage.apply")} disabled={!complete()} variant="primary" onPress={applyRange} />
              </View>
            </View>
          </Popover>
        </View>
      </View>
      <UsageStats page={page()} />
      <If when={page()?.summary.requests || restoringChart()}>
        <Card>
          <View class="flex-row flex-wrap items-center justify-between gap-3">
            <Text role="header" class={SECTION_TITLE}>{t("usage.byModel")}</Text>
            <Segmented<UsageMetric>
              label={t("usage.metric")}
              value={metric()}
              options={[{ value: "tokens", label: t("common.tokens") }, { value: "cost", label: t("common.cost") }, { value: "requests", label: t("common.requests") }]}
              onChange={(value) => metric.set(value)}
            />
          </View>
          <If when={page()} else={<UsageChartPlaceholder />}>
            {(usage) => <UsageChart page={usage()} metric={metric()} bounds={bounds()} />}
          </If>
        </Card>
      </If>
      <If when={!page() && !result.error() && !restoringChart()}>
        <View class="h-52 items-center justify-center rounded-(--radius-card) bg-card" role="status">
          <Text class="text-sm text-muted-foreground">{t("usage.loading")}</Text>
        </View>
      </If>
      <If when={page() || failed()}>
        <Card>
          <CardHeader title={t("usage.history")} description={page() ? countText("usage.kept", page()?.summary.requests ?? 0) : undefined} />
          <If when={failed()}>
            <Empty text={page() ? t("usage.refreshFailed") : t("usage.loadFailed")}>
              <Button label={t("common.retry")} onPress={() => source().refetch()} />
            </Empty>
          </If>
          <If when={records()?.items.length === 0}>
            <If when={filtered()} else={<Empty text={t("usage.none")} />}>
              <Empty text={t("usage.noMatch")}><Button label={t("usage.clearFilters")} onPress={clearFilters} /></Empty>
            </If>
          </If>
          <If when={(records()?.items.length ?? 0) > 0}>
            <UsageList items={records()?.items ?? []} onOpen={receipt.open} />
          </If>
          {/* All of a short list is in view, and the title counts it. */}
          <If when={paged() || (page()?.summary.requests ?? 0) > USAGE_PAGE_SIZES[0]}>
            <View class="flex-row items-center justify-end gap-6 @max-[480px]/usage:justify-between">
              <View class="flex-row items-center gap-3 @max-[480px]/usage:hidden">
                <Text class="text-sm text-muted-foreground" accessibilityElementsHidden>{t("usage.rows")}</Text>
                <Select compact label={t("usage.rows")} value={String(pageSize())} disabled={loading()}
                  options={USAGE_PAGE_SIZES.map((size) => ({ value: String(size), label: String(size) }))}
                  onChange={(value) => { const size = USAGE_PAGE_SIZES.find((entry) => String(entry) === value); if (size) update({ rows: size }); }} />
              </View>
              <Text role="status" class="text-sm text-muted-foreground" style={{ fontVariant: ["tabular-nums"] }}>{position()}</Text>
              <If when={paged()}>
                <View class="flex-row items-center gap-1">
                  <IconButton ghost label={t("usage.previousPage")} icon={icons.chevronLeft} disabled={loading() || pageIndex() === 0} onPress={() => cursors.update((stack) => stack.slice(0, -1))} />
                  <IconButton ghost label={t("usage.nextPage")} icon={icons.chevronRight} disabled={loading() || records()?.index !== pageIndex() || !records()?.nextCursor} onPress={() => {
                    const next = records()?.nextCursor;
                    if (next) cursors.update((stack) => [...stack, next]);
                  }} />
                </View>
              </If>
            </View>
          </If>
        </Card>
      </If>
      {receipt.view()}
    </View>
  );
}

function UsageStats(props: { page?: UsagePage }): JSX.Element {
  const summary = () => props.page?.summary;
  const forwarded = () => Math.max(0, (summary()?.requests ?? 0) - (summary()?.blockedLocally ?? 0));
  const stats = () => {
    const s = summary();
    const failedOrRejected = (s?.blockedLocally ?? 0) + (s?.failedProof ?? 0);
    return [
      // Billed media goes with the requests, as on the RedPill web.
      { label: t("common.requests"), value: s ? formatCount(s.requests) : "—", detail: s ? [t("usage.rejected", { count: formatCount(failedOrRejected) }), formatMediaUsage(s)].filter(Boolean).join(" · ") : "—" },
      { label: t("common.tokens"), value: s ? formatTokens(s.inputTokens + s.outputTokens) : "—", detail: s ? t("usage.inOut", { input: formatTokens(s.inputTokens), output: formatTokens(s.outputTokens) }) : "—" },
      { label: t("common.cost"), value: s ? formatMoney(s.costUsd) : "—", detail: t("usage.reported") },
      { label: t("outcome.protected"), value: forwarded() ? protectedShare(s?.protected ?? 0, forwarded()) : "—", detail: s ? t("usage.responses", { count: formatCount(s.protected), total: formatCount(forwarded()) }) : "—" },
    ];
  };
  return (
    <View class="flex-row flex-wrap gap-4">
      <Each of={stats()} key={(stat) => stat.label}>
        {(stat) => (
          <View class={`min-w-40 flex-1 @max-[688px]/usage:min-w-[45%] @max-[300px]/usage:min-w-full ${SURFACE}`}>
            <Stat label={stat().label} value={stat().value} detail={stat().detail} />
          </View>
        )}
      </Each>
    </View>
  );
}
