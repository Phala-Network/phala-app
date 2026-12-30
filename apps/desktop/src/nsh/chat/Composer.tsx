import { platform, signal, Text, View, type InputRef } from "nsh";
import { Input } from "nsh/base";
import type { Tone } from "../../shared/contracts";
import { Button, Icon, IconButton, icons, Menu, MenuItem, toneColor, type IconSource } from "../ui";
import { AttachmentChip } from "./AttachmentChip";
import { attach, type Added, MAX_ATTACHMENTS, pickFiles, pickImages, sourceOf, sourceOfUri } from "./attachments";
import { attachmentsOf, textOf } from "./engine/tree";
import type { UserMessage } from "./engine/types";
import { ModelPicker } from "./ModelPicker";
import type { ChatStore } from "./store";

const LINE = 24;

/** Files on their way into the composer: dropped on the page, or pasted. */
export interface Incoming {
  files: readonly File[];
  uris: readonly string[];
}

/** Why the last files were refused, until the next change. */
const problems = signal<readonly string[]>([]);

/** Adds what `load` reads to the draft of the chat that is open now. */
export async function addAttachments(store: ChatStore, load: (limit: number) => Promise<Added>) {
  const write = store.draftWriter();
  const limit = MAX_ATTACHMENTS - store.draft().attachments.length;
  try {
    const added = await load(limit);
    problems.set(added.problems);
    write((draft) => ({ ...draft, attachments: [...draft.attachments, ...added.attachments].slice(0, MAX_ATTACHMENTS) }));
  } catch {
    problems.set(["The file could not be read."]);
  }
}

export const receive = (store: ChatStore, { files, uris }: Incoming) => addAttachments(store, async (limit) =>
  attach([...files.map(sourceOf), ...await Promise.all(uris.map(sourceOfUri))], limit));

/** Writes a new message, or another version of `editing`. */
export function Composer(props: { store: ChatStore; editing?: UserMessage; onEditEnd: () => void }) {
  const { store } = props;
  problems.set([]);
  const edited = signal(props.editing ? textOf(props.editing) : "");
  const height = signal(LINE);
  let input: InputRef | undefined;

  const text = () => props.editing ? edited() : store.draft().text;
  const setText = (value: string) => {
    if (props.editing) edited.set(value);
    else store.draftWriter()((draft) => ({ ...draft, text: value }));
  };
  const attachments = () => props.editing ? attachmentsOf(props.editing) : store.draft().attachments;
  const remove = (id: string) => {
    problems.set([]);
    store.draftWriter()((draft) => ({ ...draft, attachments: draft.attachments.filter((item) => item.id !== id) }));
  };
  const wrongModel = () => attachments().some(({ type }) => type === "image") && store.selectedModel()?.acceptsImages === false;
  const canSend = () => store.ready() && !wrongModel() && Boolean(text().trim() || attachments().length);

  const send = () => {
    if (!canSend() || store.streaming()) return;
    if (props.editing) store.engine.edit(props.editing.id, text(), store.model());
    else {
      const clear = store.draftWriter();
      if (!store.engine.send(store.draft(), store.model())) return;
      clear(() => ({ text: "", attachments: [] }));
    }
    problems.set([]);
    // An input method may still be composing: end it, so the field shows the empty draft.
    input?.commitComposition();
    if (props.editing) props.onEditEnd();
  };
  const full = () => attachments().length >= MAX_ATTACHMENTS;

  return (
    <View class="w-full max-w-3xl gap-2 self-center px-3 pb-3 pt-1">
      <Blocker store={store} />
      <View class="gap-1 rounded-3xl border border-input bg-card p-1.5 shadow-xs" classList={{ "border-dashed": Boolean(store.selected().temporary) }}>
        <If when={props.editing}>
          <View class="flex-row items-center gap-2 pl-3">
            <Text class="min-w-0 flex-1 text-xs text-muted-foreground">Editing a message. The earlier version stays.</Text>
            <IconButton ghost size="sm" label="Cancel editing" icon={icons.x} onPress={props.onEditEnd} />
          </View>
        </If>
        <If when={attachments().length}>
          <View class="flex-row flex-wrap gap-2 px-2 pt-2">
            <Each of={attachments()} key={({ id }) => id}>
              {(item) => <AttachmentChip attachment={item()} onRemove={props.editing ? undefined : () => remove(item().id)} />}
            </Each>
          </View>
        </If>
        <Input
          ref={input}
          multiline
          autoFocus={platform.desktop || Boolean(props.editing)}
          accessibilityLabel="Message"
          placeholder="Message"
          value={text()}
          onChange={({ value }) => setText(value)}
          // Return sends where there is a keyboard, Shift+Return adds a line. Phones keep Return for lines.
          submitBehavior={platform.desktop ? "submit" : "newline"}
          onSubmit={send}
          // Reported, not inserted: a file copied in a file manager also has its name on the clipboard.
          pasteBehavior="report"
          onPaste={({ text: pasted, files, uris }) => {
            if (!files.length && !uris.length) input?.insertText(pasted);
            else if (!props.editing) void receive(store, { files, uris });
          }}
          onContentSizeChange={({ size }) => height.set(Math.min(LINE * 7, Math.max(LINE, size.height)))}
          testID="composer"
          class="px-3 py-2 text-[15px] leading-6 text-foreground placeholder:text-muted-foreground"
          style={{ height: height() + 16 }}
        />
        <Each of={wrongModel() ? [...problems(), "This model reads text only. Choose another model or remove the image."] : problems()}>
          {(problem) => <Text role="alert" class="px-3 text-xs leading-4 text-destructive">{problem}</Text>}
        </Each>
        <View class="flex-row items-center gap-1">
          <If when={!props.editing}>
            <Menu placement="top" trigger={
              <View role="button" focusable accessibilityLabel="Attach" class="size-9 pointer-coarse:size-11 items-center justify-center rounded-full hover:bg-muted focus-visible:ring-2 focus-visible:ring-ring aria-expanded:bg-muted">
                <Icon source={icons.plus} />
              </View>
            }>
              <MenuItem label="Add images" icon={icons.image} disabled={full()} onSelect={() => void addAttachments(store, pickImages)} />
              <MenuItem label="Add files" icon={icons.paperclip} disabled={full()} onSelect={() => void addAttachments(store, pickFiles)} />
            </Menu>
          </If>
          <View class="min-w-0 flex-1 items-start"><ModelPicker store={store} /></View>
          <If when={store.streaming()} else={<IconButton primary label="Send" icon={icons.arrowUp} disabled={!canSend()} onPress={send} />}>
            <IconButton label={store.stopping() ? "Stopping the reply" : "Stop the reply"} icon={icons.circleStop} disabled={store.stopping()} onPress={store.engine.stop} />
          </If>
        </View>
      </View>
    </View>
  );
}

/** Why nothing can be sent now, or soon, when the reason is not in the composer itself. */
function Blocker(props: { store: ChatStore }) {
  const { store } = props;
  const reason = (): { tone: Tone; icon: IconSource; text: string; retry?: string } | undefined => {
    const { state } = store.channel();
    if (!store.online()) return { tone: "warning", icon: icons.wifiOff, text: "You are offline. You can still read your chats." };
    if (state === "failed") return { tone: "danger", icon: icons.shieldX, text: "Verification failed. Sending is blocked until the check passes.", retry: "Check again" };
    if (state === "unreachable") return { tone: "warning", icon: icons.wifiOff, text: "The service could not be reached.", retry: "Try again" };
    if (state === "verified" && store.models().length && !store.selectedModel()) {
      return { tone: "warning", icon: icons.triangleAlert, text: "This chat's model is not available any more. Choose another model to go on." };
    }
    if (state === "verified" && store.nearlyFull()) {
      return { tone: "warning", icon: icons.triangleAlert, text: "This chat is close to the length this model reads. For a new topic, start a new chat." };
    }
    return undefined;
  };
  return (
    <If when={reason()}>
      {(current) => (
        <View role="alert" class="min-h-11 flex-row flex-wrap items-center gap-2 rounded-(--radius-group) border px-3 py-2"
          classList={{ "border-destructive/30 bg-destructive/10": current().tone === "danger", "border-warning/30 bg-warning/10": current().tone === "warning" }}>
          <Icon source={current().icon} color={toneColor(current().tone)} />
          <Text class="min-w-0 flex-1 basis-48 text-sm leading-5 text-foreground">{current().text}</Text>
          <If when={current().retry}>{(label) => <Button size="xs" label={label()} icon={icons.rotateCw} onPress={() => void store.connect()} />}</If>
        </View>
      )}
    </If>
  );
}
