// The questions before something is done to all chats, over a service whose connection breaks the first time, for tests.
import { signal, Text, View } from "nsh";
import { Button } from "../../ui";
import { start } from "../app/start";
import { binAll, emptyBin } from "../dialogs";
import { offered } from "../engine/trial";
import type { ChatStore } from "../store";

Object.assign(offered, { binAll: true, deleteAll: true, emptyBin: true });

const chats = signal<readonly string[]>(["Old"]);
let broken = true;
const all = async () => {
  chats.set([]);
  const result = broken ? "left" : "done";
  broken = false;
  return result;
};
const store = {
  features: () => ({}), conversations: () => [], bin: () => [],
  asked: async () => ({ chats: [], unknown: false }),
  links: { ending: async () => undefined, maybe: () => undefined }, binAll: all, removeAll: all, emptyBin: all,
} as Partial<Record<keyof ChatStore, unknown>> as ChatStore;

void start(() => (
  <View class="gap-2 p-4">
    <Text>{`Chats: ${chats().join(", ") || "none"}`}</Text>
    <Button label="All chats" onPress={() => void binAll(store)} />
    <Button label="The bin" onPress={() => void emptyBin(store)} />
    <Button label="Write" onPress={() => chats.set([...chats(), "New"])} />
  </View>
));
