// The page that a link to a shared chat opens: a build of its own on a host of its
// own, without the sign-in, the user's keys or anything else of the chat app.
// scripts/stage-share.mjs writes the entry that calls it with its settings.
import { host, Image, mount, Scroll, signal, Text, View, type JSX } from "nsh";
import { Window } from "nsh/desktop";
import { Head } from "nsh/web";
import { applyPlatform, Button, Icon, icons, type IconSource } from "../../../ui";
import { choose } from "../../../ui/alert";
import { Choices } from "../../../ui/Choices";
import { Notifications } from "../../../ui/Notifications";
import phala from "../../../assets/service-phala.svg";
import { setCodeColors } from "../../code-colors";
import { workerColors } from "../../code-colors-web";
import { t } from "../../i18n";
import { askBeforeOpening, openNow } from "../../open-link";
import { PictureSheet } from "../../Picture";
import { Step } from "../../StartPage";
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
  /** The one that is shown as a whole. */
  const picture = signal<string | undefined>(undefined);
  mount(() => (
    <Window id="main">
      {() => (
        <View class="flex-1 bg-background">
          <Head lang={t("language.tag")} meta={[{ name: "robots", content: "noindex, nofollow" }, { name: "referrer", content: "no-referrer" }]} />
          <Top>{chat() && report ? <Report id={reading()?.id} to={report} /> : undefined}</Top>
          <If when={chat()} else={<Without trouble={trouble()} onRetry={() => void read()} />}>
            {(shared) => <>
              <Note />
              <SharedChatView messages={shared().messages} onPicture={picture.set} header={<About chat={shared()} />} />
            </>}
          </If>
          <If when={picture()}>{(source) => <PictureSheet source={source()} name={t("message.image")} onClose={() => picture.set(undefined)} />}</If>
          <Notifications noField />
          <Choices />
        </View>
      )}
    </Window>
  ));
}

/** Whose page it is, whatever the link holds. */
function Top(props: { children?: JSX.Element }) {
  return (
    <View class="h-14 shrink-0">
      <View class="w-full max-w-[768px] flex-1 flex-row items-center gap-2 self-center px-4 sm:px-5">
        <Image src={phala} accessibilityElementsHidden class="size-5" />
        <Text class="min-w-0 flex-1 text-sm font-semibold text-foreground">Phala</Text>
        {props.children}
      </View>
    </View>
  );
}

const ICONS: Readonly<Record<Trouble, IconSource>> = { incomplete: icons.link, gone: icons.link, damaged: icons.triangleAlert, newer: icons.rotateCw, busy: icons.link, unreachable: icons.wifiOff };

function Without(props: { trouble?: Trouble; onRetry: () => void }) {
  return (
    <Scroll class="flex-1" contentClass="min-h-full items-center justify-center px-4 pb-24 pt-6">
      <If when={props.trouble} else={<Text role="status" class="text-center text-sm leading-5 text-muted-foreground">{t("share.page.opening")}</Text>}>
        {(trouble) => (
          <View class="w-full max-w-sm">
            <Step icon={ICONS[trouble()]} title={t(textOfTrouble(trouble()).title)} text={t(textOfTrouble(trouble()).about)}>
              <If when={trouble() === "unreachable" || trouble() === "busy"}><Button wide size="md" variant="primary" label={t("common.tryAgain")} icon={icons.rotateCw} onPress={props.onRetry} /></If>
            </Step>
          </View>
        )}
      </If>
    </Scroll>
  );
}

/** What stands above the messages, and goes with them. */
function About(props: { chat: SharedChat }) {
  return (
    <View class="w-full max-w-[768px] gap-1 self-center px-4 pb-3 pt-6 sm:px-5">
      <Text role="header" accessibilityLevel={1} class="select-text text-2xl font-medium tracking-[-0.018em] text-foreground">{props.chat.title}</Text>
      <Text class="text-sm leading-5 text-muted-foreground">{t("share.page.dates", { made: dayOf(props.chat.sharedAt), until: dayOf(props.chat.expiresAt) })}</Text>
    </View>
  );
}

/** What is known of the copy. It stays in view, however far one reads. */
function Note() {
  return (
    <View class="w-full max-w-[768px] self-center px-4 sm:px-5">
      <View class="flex-row items-start gap-2.5 rounded-(--radius-group) bg-muted px-4 py-3">
        <View class="pt-0.5"><Icon source={icons.info} muted /></View>
        <Text class="min-w-0 flex-1 text-sm leading-5 text-foreground">{t("share.page.about")}</Text>
      </View>
    </View>
  );
}

function Report(props: { id?: string; to: string }) {
  const report = async () => {
    const answer = await choose({ title: t("share.page.report"), description: t("share.page.reportAbout"), cancel: t("common.cancel"), answers: [{ id: "open", label: t("share.page.reportOpen") }] });
    if (answer) openNow(`mailto:${props.to}?subject=${encodeURIComponent(t("share.page.reportSubject"))}&body=${encodeURIComponent(t("share.page.reportBody", { id: props.id ?? "" }))}`);
  };
  return <View class="-mr-3"><Button size="sm" variant="ghost" label={t("share.page.reportShort")} accessibilityLabel={t("share.page.report")} onPress={() => void report()} /></View>;
}
