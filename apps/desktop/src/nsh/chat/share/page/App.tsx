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
import { setCodeColors } from "../../code-colors";
import { workerColors } from "../../code-colors-web";
import { t } from "../../i18n";
import { askBeforeOpening, openNow } from "../../open-link";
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

/** An address longer than this is cut, so that the answers stay in view. */
const ADDRESS = 300;

/** The text of a link may name another address than the one it leads to. */
const mayLeave = async (url: string) => {
  const { href, host: site, pathname } = new URL(url);
  return Boolean(await choose({
    title: t("share.page.leave"), description: `${t("share.page.leaveAbout", { site: site || pathname })}\n\n${href.length > ADDRESS ? `${href.slice(0, ADDRESS)}…` : href}`, cancel: t("common.cancel"),
    answers: [{ id: "open", label: t("share.page.leaveOpen") }],
  }));
};

export async function startShare({ services, report }: ShareConfig) {
  applyPlatform();
  askBeforeOpening(mayLeave);
  setCodeColors(workerColors);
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
            {(shared) => <>
              <Note id={reading()?.id} report={report} />
              <SharedChatView messages={shared().messages} header={<About chat={shared()} />} />
            </>}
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

/** What stands above the messages, and goes with them. */
function About(props: { chat: SharedChat }) {
  return (
    <View class="w-full max-w-3xl gap-1 self-center px-4 pb-3 pt-4">
      <Text role="header" accessibilityLevel={1} class="select-text text-xl font-semibold leading-7 text-foreground">{props.chat.title}</Text>
      <Text class="text-xs leading-4 text-muted-foreground">{t("share.page.dates", { made: dayOf(props.chat.sharedAt), until: dayOf(props.chat.expiresAt) })}</Text>
    </View>
  );
}

/** What is known of the copy. It stays in view, however far one reads. */
function Note(props: { id?: string; report?: string }) {
  const report = async (to: string) => {
    const answer = await choose({ title: t("share.page.report"), description: t("share.page.reportAbout"), cancel: t("common.cancel"), answers: [{ id: "open", label: t("share.page.reportOpen") }] });
    if (answer) openNow(`mailto:${to}?subject=${encodeURIComponent(t("share.page.reportSubject"))}&body=${encodeURIComponent(t("share.page.reportBody", { id: props.id ?? "" }))}`);
  };
  return (
    <View class="border-b border-border bg-card">
      <View class="w-full max-w-3xl flex-row flex-wrap items-center gap-x-3 gap-y-2 self-center px-4 py-2.5">
        <View class="min-w-64 flex-1 flex-row items-start gap-2.5">
          <View class="pt-0.5"><Icon source={icons.info} muted /></View>
          <Text class="min-w-0 flex-1 text-sm leading-5 text-foreground">{t("share.page.about")}</Text>
        </View>
        <If when={props.report}>{(to) => <Button size="xs" label={t("share.page.report")} onPress={() => void report(to())} />}</If>
      </View>
    </View>
  );
}
