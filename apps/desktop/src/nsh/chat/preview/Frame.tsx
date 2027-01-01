import { cleanup, colorScheme, host, platform, signal, Text, untracked, View, WebView, type WebViewRef } from "nsh";
import mermaid from "../../../../node_modules/@mermaid-js/tiny/dist/mermaid.tiny.js?url";
import { t } from "../i18n";
import { appFile } from "../part";
import type { PreviewItem } from "./find";
import frame from "./frame.html?url";
import run from "./run.html?url";

const read = async (asset: string) => (await appFile(asset)).text();
/** Where the web server has a file of the app. A frame made of text instead would have the policy of the page around it, which lets no model's page show at all. */
const address = async (asset: string) => String(await host.call("asset.url", asset));

/** Whether the scripts of a page can run here without a way out. No web view of an app has a means for it: `run.html` says which. */
export const canRun = async () => platform.os === "web" && Boolean(await host.call("preview.canRun", await address(run)).catch(() => false));

/** What the model wrote, in a web view of its own that has no access to anything. Mount a new one for anything else to show. */
export function Frame(props: { item: PreviewItem; label: string; /** Runs its scripts, where `canRun` says so. */ running?: boolean; /** `unloaded`: only its file did not load. */ onUnavailable: (why: "unavailable" | "unloaded") => void }) {
  const { item, label, running } = untracked(() => ({ item: props.item, label: props.label, running: props.running }));
  const page = signal<{ src?: string; html?: string; library?: string } | undefined>(undefined);
  let live = true;
  cleanup(() => { live = false; });
  let web: WebViewRef | undefined;
  const load = async () => {
    const library = item.kind === "diagram" ? await read(mermaid) : undefined;
    const src = platform.os === "web" ? await address(running ? run : frame) : undefined;
    // A frame does not say that its file is missing.
    if (src) await appFile(src, { method: "HEAD" });
    const loaded = src ? { src } : { html: await read(frame) };
    if (live) page.set({ ...loaded, library });
  };
  void WebView.available().catch(() => false).then((available) => { if (!available && live) props.onUnavailable("unavailable"); });
  void load().catch(() => { if (live) props.onUnavailable("unloaded"); });
  const show = () => web?.postMessage(JSON.stringify({
    kind: item.kind, source: item.source, label, failed: t("preview.failed"), library: untracked(page)?.library, dark: untracked(colorScheme) === "dark",
  }));
  return (
    <If when={page()} else={<View class="flex-1 items-center justify-center"><Text role="status" class="text-sm text-muted-foreground">{t("preview.loading")}</Text></View>}>
      {(loaded) => (
        <WebView ref={(view) => { web = view; }} role="group" accessibilityLabel={label} class="min-h-0 flex-1" incognito
          src={loaded().src} html={loaded().html}
          // A browser asks the page's own policy. An app has nowhere to go from here.
          allowOrigin={loaded().src && new URL(loaded().src!).origin} allowNavigation={loaded().src ? undefined : []}
          onLoad={show} onError={() => props.onUnavailable("unavailable")} />
      )}
    </If>
  );
}
