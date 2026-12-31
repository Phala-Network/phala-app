import { host, openUrl, platform } from "nsh";

/** Any other kind could start a program on the device. */
const OPENS = /^(?:https?|mailto):/i;

let question: ((url: string) => Promise<boolean>) | undefined;
/** For a page that shows what strangers wrote: `openLink` asks this before it opens anything. */
export const askBeforeOpening = (ask: (url: string) => Promise<boolean>) => { question = ask; };

/** Opens a web page or a new mail outside the app, and no other address. In a browser the page around the app does it (`app/host.js` says why). */
export function openNow(url: string) {
  if (OPENS.test(url)) void (platform.os === "web" ? host.call("page.open", url) : openUrl(url));
}

export function openLink(url: string) {
  if (!question) openNow(url);
  else if (OPENS.test(url)) void question(url).then((yes) => { if (yes) openNow(url); });
}
