import { Text, View, type JSX } from "nsh";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "nsh/base";
import type { ModelSummary } from "../../shared/contracts";
import { Badge, Hint, ModelMark, IconButton, icons, pressRow, StateLabel, TeeMark } from "../ui";
import { formatCalendarDate } from "./format";
import { displayName, modelLifecycle, type ModelColumn } from "./models";
import { t } from "../i18n";

interface ModelTableProps {
  label: string;
  columns: ModelColumn[];
  models: ModelSummary[];
  /** A row that the filter leaves out stays, hidden: to draw it again takes long. */
  isShown?: (id: string) => boolean;
  isCopied: (id: string) => boolean;
  onCopy: (id: string) => void;
  onOpen: (model: ModelSummary) => void;
}

export function ModelTable(props: ModelTableProps) {
  return (
    <Table accessibilityLabel={props.label}>
      <TableHeader><HeaderRow columns={props.columns} /></TableHeader>
      <TableBody>
        <Each of={props.models} key={(model) => model.id}>
          {(model) => (
            <ModelRow model={model()} columns={props.columns} hidden={props.isShown?.(model().id) === false} copied={props.isCopied(model().id)}
              onCopy={() => props.onCopy(model().id)} onOpen={() => props.onOpen(model())} />
          )}
        </Each>
      </TableBody>
    </Table>
  );
}

const FIGURE = "w-24 px-2 @max-[420px]/models:w-auto @max-[420px]/models:px-0";
// A narrow table keeps the model and its price columns.
function figureClass(column: ModelColumn) {
  if (column.optional) return FIGURE + " @max-[920px]/models:hidden";
  return column.secondary ? FIGURE + " @max-[640px]/models:hidden" : FIGURE;
}

function HeaderRow(props: { columns: ModelColumn[] }): JSX.Element {
  return (
    <TableRow class="items-center px-2 py-1.5 @max-[420px]/models:hidden">
      <TableHead class="min-w-0 flex-1"><Text class="text-xs font-medium text-muted-foreground">{t("common.model")}</Text></TableHead>
      <Each of={props.columns} key={(column) => column.label}>
        {(column) => (
          <TableHead class={figureClass(column())}>
            <Text class="text-right text-xs font-medium text-muted-foreground">{t(column().label)}</Text>
          </TableHead>
        )}
      </Each>
    </TableRow>
  );
}

function ModelRow(props: { model: ModelSummary; columns: ModelColumn[]; hidden: boolean; copied: boolean; onCopy: () => void; onOpen: () => void }): JSX.Element {
  const lifecycle = () => modelLifecycle(props.model);
  const title = () => {
    const name = displayName(props.model);
    return props.model.uncensored ? name.replace(/ Uncensored(?= |$)/, "") : name;
  };
  const row = pressRow({ label: () => t("modelTable.details", { model: displayName(props.model) }), onPress: () => props.onOpen() });
  return (
    <TableRow class="border-t border-border" classList={{ hidden: props.hidden }}>
      <View {...row.area} classList={row.look()}
        class="flex-1 flex-row items-center rounded-(--radius-item) px-2 py-2 @max-[420px]/models:flex-wrap @max-[420px]/models:gap-x-4 @max-[420px]/models:gap-y-1.5 pointer-coarse:@max-[420px]/models:gap-y-(--touch-over)">
        <TableCell class="min-w-0 flex-1 flex-row items-center gap-2 @max-[420px]/models:min-w-full">
          <row.Target />
          <ModelMark id={props.model.id} />
          <View class="@container/identity min-w-0 flex-1">
            <View class="flex-row items-center gap-x-1.5 gap-y-1 @max-[320px]/identity:flex-wrap">
              <Text class="min-w-0 shrink truncate text-sm font-medium text-foreground @max-[320px]/identity:w-full">{title()}</Text>
              <If when={props.model.isTee}><TeeMark /></If>
              <If when={props.model.uncensored}><Badge text={t("models.uncensored")} /></If>
              <If when={lifecycle()}>
                {(state) => state().status === "deprecated"
                  ? <StateLabel tone="danger" text={t("modelTable.deprecated")} />
                  : <View tooltip={<Hint label={t("models.deprecatesOn", { date: formatCalendarDate(state().date) })} />}><StateLabel tone="warning" text={t("modelTable.deprecating")} /></View>}
              </If>
            </View>
            <View class="flex-row items-center gap-1">
              <Text class="min-w-0 shrink truncate font-mono text-xs text-muted-foreground">{props.model.id}</Text>
              <IconButton ghost size="xs" label={t("modelTable.copy", { id: props.model.id })} icon={props.copied ? icons.check : icons.copy} onPress={props.onCopy} />
            </View>
          </View>
        </TableCell>
        <Each of={props.columns} key={(column) => column.label}>
          {(column) => (
            <TableCell class={figureClass(column())}>
              <View class="items-end @max-[420px]/models:flex-row @max-[420px]/models:items-center @max-[420px]/models:gap-1">
                <Text class="hidden text-xs text-muted-foreground @max-[420px]/models:flex">{t(column().label)}</Text>
                <Text class={column().value(props.model) ? "text-right text-sm text-foreground" : "text-right text-sm text-muted-foreground/60"} style={{ fontVariant: ["tabular-nums"] }}>
                  {column().value(props.model) ?? "—"}
                </Text>
              </View>
            </TableCell>
          )}
        </Each>
      </View>
    </TableRow>
  );
}
