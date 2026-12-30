import { signal } from "nsh";
import { AlertDialog } from "nsh/base";
import { Button, Field, Sheet } from "../ui";
import { notify } from "../ui/Notifications";
import { fileName, toJson, toMarkdown } from "./engine/history";
import type { Conversation } from "./engine/types";
import { saveFile } from "./save-file";
import type { ChatStore } from "./store";

async function confirmed(title: string, description: string, confirmLabel: string): Promise<boolean> {
  const { action } = await AlertDialog.show({
    title, description,
    actions: [
      { label: "Cancel", role: "cancel", id: "cancel" },
      { label: confirmLabel, role: "destructive", id: "confirm" },
    ],
  });
  return action === "confirm";
}

export async function deleteConversation(store: ChatStore, { id, title }: Conversation) {
  if (await confirmed("Delete this chat?", `“${title}” is removed from this device. This cannot be undone.`, "Delete")) store.engine.remove(id);
}

export async function deleteAll(store: ChatStore) {
  if (await confirmed("Delete all chats?", "Every chat of this account is removed from this device. This cannot be undone.", "Delete All")) {
    store.engine.removeAll();
  }
}

async function save(name: string, content: string, type: string) {
  try {
    await saveFile(name, content, type);
  } catch {
    notify("The file could not be saved.", "danger");
  }
}

export function exportConversation(store: ChatStore, conversation: Conversation) {
  const modelName = (id: string) => store.models().find((model) => model.id === id)?.name ?? id;
  void save(fileName(conversation.title, "md"), toMarkdown(conversation, modelName), "text/markdown");
}

export function exportAll(store: ChatStore) {
  const now = Date.now();
  void save(`chats-${new Date(now).toISOString().slice(0, 10)}.json`, toJson(store.conversations(), now), "application/json");
}

export function RenameSheet(props: { store: ChatStore; conversation: Conversation; onClose: () => void }) {
  const title = signal(props.conversation.title);
  const rename = () => {
    if (!title().trim()) return;
    props.store.engine.rename(props.conversation.id, title());
    props.onClose();
  };
  return (
    <Sheet open title="Rename chat" onClose={props.onClose} footer={<>
      <Button label="Cancel" onPress={props.onClose} />
      <Button variant="primary" label="Rename" disabled={!title().trim()} onPress={rename} />
    </>}>
      <Field autoFocus label="Name" value={title()} onChange={title.set} onSubmit={rename} />
    </Sheet>
  );
}
