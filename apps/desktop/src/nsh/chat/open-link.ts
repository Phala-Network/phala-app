import { host, openUrl, platform } from "nsh";

/** Any other kind could start a program on the device. */
const OPENS = /^(?:https?|mailto):/i;

/** Opens a web page or a new mail outside the app, and no other address. In a browser the page around the app does it (`app/host.js` says why). */
export function openLink(url: string) {
  if (OPENS.test(url)) void (platform.os === "web" ? host.call("page.open", url) : openUrl(url));
}
