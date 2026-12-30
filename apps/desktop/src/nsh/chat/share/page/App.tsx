// The page that a link to a shared chat opens: a build of its own on a host of its
// own, without the sign-in, the user's keys or anything else of the chat app.
// scripts/stage-share.mjs writes the entry that calls it with its settings.
import { host, mount, Scroll, signal, Text, View } from "nsh";
import { Window } from "nsh/desktop";
import { Head } from "nsh/web";
import { applyPlatform, Button, Icon, icons } from "../../../ui";
import { choose } from "../../../ui/alert";
import { Choices } from "../../../ui/Choices";
import { Notifications } from "../../../ui/Notifications";
import { t } from "../../i18n";
import { openLink } from "../../open-link";
import type { SharedChat } from "../copy";
import { SharedChatView } from "../SharedChatView";
import { type Reading, readLink, textOfTrouble, type Trouble } from "./read";

interface ShareConfig {
  /** Any of the chat service's instances gives out the copies. */
  services: readonly string[];
  /** Who gets reports. Without it there is no button for one. */
  report?: string;
}

const dayOf = (time: number) => new Date(time).toLocaleDateString(t("language.tag"), { year: "numeric", month: "long", day: "numeric" });

export async function startShare({ services, report }: ShareConfig) {
  applyPlatform();
  const address = String(await host.call("page.address"));
  const reading = signal<Reading | undefined>(undefined);
  const read = async () => {
    reading.set(undefined);
    reading.set(await readLink(address, services));
  };
  void read();
  const chat = () => {
    const now = reading();
    return now && "chat" in now ? now.chat : undefined;
  };
  const trouble = () => {
    const now = reading();
    return now && "trouble" in now ? now.trouble : undefined;
  };
  mount(() => (
    <Window id="main">
      {() => (
        <View class="flex-1 bg-background">
          <Head lang={t("language.tag")} meta={[{ name: "robots", content: "noindex, nofollow" }, { name: "referrer", content: "no-referrer" }]} />
          <If when={chat()} else={<Without trouble={trouble()} onRetry={() => void read()} />}>
            {(shared) => <SharedChatView messages={shared().messages} header={<About chat={shared()} id={reading()?.id} report={report} />} />}
          </If>
          <Notifications noField />
          <Choices />
        </View>
      )}
    </Window>
  ));
}

function Without(props: { trouble?: Trouble; onRetry: () => void }) {
  return (
    <Scroll class="flex-1" contentClass="min-h-full items-center justify-center gap-3 px-4 py-6">
      <Text role={props.trouble ? "alert" : "status"} class="max-w-sm text-center text-sm leading-5 text-muted-foreground">{t(props.trouble ? textOfTrouble(props.trouble) : "share.page.opening")}</Text>
      <If when={props.trouble === "unreachable" || props.trouble === "busy"}><Button label={t("common.tryAgain")} icon={icons.rotateCw} onPress={props.onRetry} /></If>
    </Scroll>
  );
}

/** What stands above the messages: which chat, and what is known of it. */
function About(props: { chat: SharedChat; id?: string; report?: string }) {
  const report = async (to: string) => {
    const answer = await choose({ title: t("share.page.report"), description: t("share.page.reportAbout"), cancel: t("common.cancel"), answers: [{ id: "open", label: t("share.page.reportOpen") }] });
    if (answer) openLink(`mailto:${to}?subject=${encodeURIComponent(t("share.page.reportSubject"))}&body=${encodeURIComponent(t("share.page.reportBody", { id: props.id ?? "" }))}`);
  };
  return (
    <View class="w-full max-w-3xl gap-3 self-center px-4 pb-3 pt-4">
      <View class="gap-1">
        <Text role="header" accessibilityLevel={1} class="select-text text-xl font-semibold leading-7 text-foreground">{props.chat.title}</Text>
        <Text class="text-xs leading-4 text-muted-foreground">{t("share.page.dates", { made: dayOf(props.chat.sharedAt), until: dayOf(props.chat.expiresAt) })}</Text>
      </View>
      <View class="flex-row items-start gap-2.5 rounded-(--radius-group) border border-border bg-card px-3 py-2.5">
        <View class="pt-0.5"><Icon source={icons.info} muted /></View>
        <View class="min-w-0 flex-1 gap-2">
          <Text class="text-sm leading-5 text-foreground">{t("share.page.about")}</Text>
          <If when={props.report}>{(to) => <View class="flex-row"><Button size="xs" label={t("share.page.report")} onPress={() => void report(to())} /></View>}</If>
        </View>
      </View>
    </View>
  );
}
