import { AuthoredError } from "../shared/lib/error-message";
import { t } from "./i18n";

export function openAllowed(url: string | undefined): void {
  if (!url) throw new AuthoredError(t("web.linkUnavailable"));
  const parsed = new URL(url);
  if (parsed.protocol !== "https:") throw new AuthoredError(t("web.linkInsecure"));
  window.open(parsed.href, "_blank", "noopener,noreferrer");
}
