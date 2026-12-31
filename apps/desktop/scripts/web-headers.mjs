// What a web server must send with a build of ours, in the format that
// Cloudflare Pages reads from the file `_headers` of the served folder: the rules apply in
// their order, and `! Name` takes back what one above set.

const FEATURES = ["camera", "display-capture", "geolocation", "microphone", "midi", "payment", "serial", "usb"];

/** What the page may use: nobody anything, but for `features`. */
export const permissions = (features = {}) => FEATURES.map((name) => `${name}=(${features[name] ?? ""})`).join(", ");

/**
 * `hosts`: the servers the page reaches, as in `capabilities.network.http`.
 * `features`: who may use what is denied otherwise. `rules`: more headers for all files or for single ones.
 */
export function webHeaders({ hosts, frames = "'none'", features = {}, rules = {} }) {
  const reached = hosts.flatMap(({ host, schemes }) => schemes.map((scheme) => `${scheme}://${host}:*`));
  // NSH's strict policy (website/docs/web.md there) for a page that is in nobody's frame.
  const policy = [
    "default-src 'self'", "script-src 'self' 'wasm-unsafe-eval'", "style-src 'self'", "img-src 'self' blob: data:", `connect-src 'self' ${reached.join(" ")}`,
    `frame-src ${frames}`, "worker-src 'self'", "object-src 'none'", "base-uri 'none'", "form-action 'none'", "frame-ancestors 'none'",
  ];
  const newest = { "Cache-Control": "no-cache" };
  const { "/*": every, ...single } = rules;
  const all = {
    // First, so that a single file can take it back.
    "/*": {
      "Content-Security-Policy": policy.join("; "), "Permissions-Policy": permissions(features),
      "X-Content-Type-Options": "nosniff", "Referrer-Policy": "no-referrer", ...every,
    },
    ...single,
    // They name the files of the newest version.
    "/": newest, "/index.html": newest, "/manifest.webmanifest": newest,
  };
  return Object.entries(all).map(([place, lines]) => `${place}\n${Object.entries(lines).map(([name, value]) => value ? `  ${name}: ${value}\n` : `  ${name}\n`).join("")}`).join("\n");
}
