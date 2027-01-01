// The browser's share menu, where it has one.
import { host } from "nsh";

export const shareMenu = async () => await host.call("page.canShare") ? (link: string) => host.call<void>("page.share", link, { timeout: 0 }) : undefined;
