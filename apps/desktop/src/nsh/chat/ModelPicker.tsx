import { signal, Text, View } from "nsh";
import { Command, Popover } from "nsh/base";
import { Icon, icons, ModelMark } from "../ui";
import { t } from "./i18n";
import type { ChatStore } from "./store";

export function ModelPicker(props: { store: ChatStore }) {
  const { store } = props;
  const open = signal(false);
  const label = () => {
    const id = store.model();
    if (!store.models().length) return store.channel().state === "verifying" ? t("models.loading") : t("models.none");
    return store.selectedModel()?.name ?? id.slice(id.indexOf("/") + 1);
  };
  return (
    <Popover
      open={open()}
      onOpenChange={({ open: next }) => open.set(next && store.models().length > 0)}
      placement="top" align="start" offset={6} margin={8}
      popupClass="w-90 max-w-full overflow-hidden rounded-(--radius-popup) border border-border bg-popover shadow-lg"
      trigger={
        <View role="button" focusable accessibilityLabel={t("models.label", { name: label() })}
          class="h-(--height-input) pointer-coarse:h-(--touch) max-w-full flex-row items-center gap-1.5 rounded-(--radius-control) px-2 hover:bg-muted focus-visible:ring-2 focus-visible:ring-ring aria-expanded:bg-muted">
          <If when={store.model()}>{(id) => <ModelMark id={id()} />}</If>
          <Text class="min-w-0 shrink truncate text-sm text-foreground">{label()}</Text>
          <Icon source={icons.chevronDown} size={14} muted />
        </View>
      }
    >
      <ModelList store={store} onCancel={() => open.set(false)} onSelect={(id) => { store.chooseModel(id); open.set(false); }} />
    </Popover>
  );
}

/** The models to choose from, with a search. */
export function ModelList(props: { store: ChatStore; /** The one marked, if not that of the chat. */ current?: string; /** Leaves out those that read no images. */ images?: boolean; onCancel: () => void; onSelect: (id: string) => void }) {
  const { store } = props;
  const models = () => store.models().filter(({ acceptsImages }) => acceptsImages || !props.images);
  const byId = (id: string) => store.models().find((model) => model.id === id);
  return (
    <Command
      autoFocus
      items={models().map(({ id, name, description, acceptsImages }) => ({ id, label: [name, acceptsImages && t("models.images"), description].filter(Boolean).join(", "), keywords: [id], checked: id === (props.current ?? store.model()) }))}
      placeholder={t("models.search")}
      accessibilityLabel={t("models.title")}
      searchAccessibilityLabel={t("models.search")}
      onCancel={props.onCancel}
      onSelect={({ id }) => props.onSelect(id)}
      searchPrefix={<Icon source={icons.search} muted />}
      searchBarClass="flex-row items-center gap-2.5 border-b border-border px-4"
      searchClass="h-11 min-w-0 flex-1 text-sm text-foreground placeholder:text-muted-foreground"
      listClass="max-h-80 p-1.5"
      itemClass="group min-h-14 flex-row items-center rounded-(--radius-item) px-2.5 py-2 hover:bg-accent focus:bg-accent"
      renderItem={(entry) => {
        const model = byId(entry.id);
        return (
          <View class="min-w-0 flex-1 flex-row items-center gap-2.5">
            <ModelMark id={entry.id} />
            <View class="min-w-0 flex-1 gap-0.5">
              <View class="flex-row items-center gap-2">
                <Text class="min-w-0 shrink truncate text-sm font-medium text-foreground">{model?.name}</Text>
                <If when={model?.acceptsImages}>
                  <View class="flex-row items-center gap-1"><Icon source={icons.image} size={12} muted /><Text class="text-xs text-muted-foreground">{t("models.images")}</Text></View>
                </If>
              </View>
              <If when={model?.description}>{(text) => <Text class="text-xs leading-4 text-muted-foreground" style={{ numberOfLines: 2 }}>{text()}</Text>}</If>
            </View>
            <View class="opacity-0 group-checked:opacity-100"><Icon source={icons.check} /></View>
          </View>
        );
      }}
      empty={<Text class="px-4 py-6 text-center text-sm text-muted-foreground">{t("models.noMatch")}</Text>}
    />
  );
}
