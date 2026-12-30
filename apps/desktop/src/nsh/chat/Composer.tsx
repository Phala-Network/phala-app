import { Image, platform, signal, Text, View, type InputRef } from "nsh";
import { Input } from "nsh/base";
import { Button, Icon, IconButton, icons, ModelMark, Select, toneColor } from "../ui";
import type { ImageAttachment, UserMessage } from "./engine/types";
import { MAX_IMAGES, pickImages } from "./images";
import type { ChatStore } from "./store";

const LINE = 24;

/** Writes a new message, or a new version of `editing`. */
export function Composer(props: { store: ChatStore; editing?: UserMessage; onEditEnd: () => void }) {
  const { store } = props;
  const text = signal(props.editing?.text ?? "");
  const images = signal<readonly ImageAttachment[]>([]);
  const height = signal(LINE);
  const problem = signal("");
  let input: InputRef | undefined;

  const acceptsImages = () => store.selectedModel()?.acceptsImages ?? false;
  const wrongModel = () => Boolean(images().length || props.editing?.images.length) && !acceptsImages();
  const canSend = () => store.ready() && !wrongModel() && Boolean(text().trim() || images().length || props.editing?.images.length);

  const send = () => {
    if (!canSend() || store.streaming()) return;
    if (props.editing) store.engine.edit(props.editing.id, text(), store.model());
    else if (!store.engine.send({ text: text(), images: images() }, store.model())) return;
    text.set("");
    images.set([]);
    problem.set("");
    // An input method may still be composing: end it, so the field shows the empty draft.
    input?.commitComposition();
    if (props.editing) props.onEditEnd();
  };
  const attach = async () => {
    try {
      const picked = await pickImages(MAX_IMAGES - images().length);
      images.update((current) => [...current, ...picked].slice(0, MAX_IMAGES));
      problem.set("");
    } catch {
      problem.set("This image could not be read.");
    }
  };

  return (
    <View class="w-full max-w-3xl gap-2 self-center px-3 pb-3 pt-1">
      <If when={store.channel().state === "failed"}>
        <View role="alert" class="flex-row flex-wrap items-center gap-2 rounded-(--radius-group) border border-destructive/30 bg-destructive/10 px-3 py-2.5">
          <Icon source={icons.shieldX} color={toneColor("danger")} />
          <Text class="min-w-0 flex-1 basis-48 text-sm leading-5 text-foreground">Verification failed. Sending is blocked until the check passes.</Text>
          <Button size="xs" label="Check again" icon={icons.rotateCw} onPress={() => void store.connect()} />
        </View>
      </If>
      <View class="gap-1 rounded-3xl border border-input bg-card p-1.5 shadow-xs">
        <If when={props.editing}>
          <View class="flex-row items-center gap-2 pl-3">
            <Text class="min-w-0 flex-1 text-xs text-muted-foreground">Editing a message. The replies after it are replaced.</Text>
            <IconButton ghost size="sm" label="Cancel editing" icon={icons.x} onPress={props.onEditEnd} />
          </View>
        </If>
        <If when={images().length}>
          <View class="flex-row flex-wrap gap-2 px-2 pt-2">
            <Each of={images()} key={(image) => image.id}>
              {(image) => (
                <View>
                  <Image src={image().dataUrl} accessibilityLabel={image().name} style={{ width: 64, height: 64, borderRadius: 12, objectFit: "cover" }} />
                  <View class="absolute right-1 top-1">
                    <IconButton size="xs" label={`Remove ${image().name}`} icon={icons.x} onPress={() => images.update((all) => all.filter(({ id }) => id !== image().id))} />
                  </View>
                </View>
              )}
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
          onChange={({ value }) => text.set(value)}
          // Return sends where there is a keyboard, Shift+Return adds a line. Phones keep Return for lines.
          submitBehavior={platform.desktop ? "submit" : "newline"}
          onSubmit={send}
          onContentSizeChange={({ size }) => height.set(Math.min(LINE * 7, Math.max(LINE, size.height)))}
          testID="composer"
          class="px-3 py-2 text-[15px] leading-6 text-foreground placeholder:text-muted-foreground"
          style={{ height: height() + 16 }}
        />
        <If when={wrongModel() || problem()}>
          <Text class="px-3 text-xs text-destructive">{problem() || "This model reads text only. Choose another model or remove the image."}</Text>
        </If>
        <View class="flex-row items-center gap-1">
          <IconButton ghost label="Add an image" icon={icons.image}
            disabled={!acceptsImages() || Boolean(props.editing) || images().length >= MAX_IMAGES} onPress={() => void attach()} />
          <View class="min-w-0 flex-1 items-start">
            <Select compact label="Model" placeholder="No models" value={store.model()} disabled={!store.models().length}
              renderMark={(id) => <ModelMark id={id()} />}
              options={store.models().map(({ id, name }) => ({ value: id, label: name }))} onChange={store.model.set} />
          </View>
          <If when={store.streaming()} else={<SendButton disabled={!canSend()} onPress={send} />}>
            <IconButton label="Stop the reply" icon={icons.circleStop} onPress={store.engine.stop} />
          </If>
        </View>
      </View>
    </View>
  );
}

function SendButton(props: { disabled: boolean; onPress: () => void }) {
  return <IconButton primary label="Send" icon={icons.arrowUp} disabled={props.disabled} onPress={props.onPress} />;
}
