import { Scroll, Text, View } from "nsh";
import { Button, IconButton, icons, PressTarget } from "../ui";
import type { ChatStore } from "./store";

export function ConversationList(props: { store: ChatStore; onChosen?: () => void }) {
  const { store } = props;
  return (
    <View class="min-h-0 flex-1 gap-2 p-3">
      <Button label="New chat" icon={icons.squarePen} size="md" onPress={() => { store.engine.create(); props.onChosen?.(); }} />
      <Scroll class="min-h-0 flex-1">
        <View accessibilityLabel="Conversations" class="gap-0.5">
          <Each of={store.conversations()} key={({ id }) => id}>
            {(conversation) => {
              const selected = () => store.selected().id === conversation().id;
              const title = () => conversation().title || "New chat";
              return (
                <View class="group flex-row items-center rounded-(--radius-nav) pr-1"
                  classList={{ "bg-accent": selected(), "hover:bg-muted": !selected() }}>
                  <PressTarget accessibilityLabel={title()} accessibilityState={{ selected: selected() }}
                    onPress={() => { store.engine.select(conversation().id); props.onChosen?.(); }}
                    class="h-10 min-w-0 flex-1 justify-center rounded-(--radius-nav) pl-3">
                    <Text class="truncate text-sm text-foreground" classList={{ "font-medium": selected() }}>{title()}</Text>
                  </PressTarget>
                  <If when={selected() && conversation().messages.length}>
                    <IconButton ghost size="sm" label={`Delete ${title()}`} icon={icons.trash} onPress={() => store.engine.remove(conversation().id)} />
                  </If>
                </View>
              );
            }}
          </Each>
        </View>
      </Scroll>
    </View>
  );
}
