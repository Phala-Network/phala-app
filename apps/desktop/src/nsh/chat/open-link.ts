import { host, openUrl, platform } from "nsh";

/** Opens a web page outside the app. In a browser the page around the app does it (`app/host.js` says why). */
export function openLink(url: string) {
  void (platform.os === "web" ? host.call("page.open", url) : openUrl(url));
}
