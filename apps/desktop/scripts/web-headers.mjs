// What a web server must send with a build of ours, in the format that Netlify and
// Cloudflare Pages read from the file `_headers` of the served folder.

const FEATURES = ["camera", "display-capture", "geolocation", "microphone", "midi", "payment", "serial", "usb"];

/**
 * `hosts`: the servers the page reaches, as in `capabilities.network.http`.
 * `features`: who may use what is denied otherwise. `rules`: more headers for all files or for single ones.
 */
export function webHeaders({ hosts, frames = "'none'", features = {}, rules = {} }) {
  const reached = hosts.flatMap(({ host, schemes }) => schemes.map((scheme) => `${scheme}://${host}:*`));
  // NSH's strict policy (website/docs/web.md there) for a page that is in nobody's frame.
  const policy = [
    "default-src 'self'", "script-src 'self' 'wasm-unsafe-eval'", "style-src 'self'", "img-src 'self' blob: data:", `connect-src 'self' ${reached.join(" ")}`,
    `frame-src ${frames}`, "object-src 'none'", "base-uri 'none'", "form-action 'none'", "frame-ancestors 'none'",
  ];
  const newest = { "Cache-Control": "no-cache" };
  const all = {
    ...rules,
    "/*": {
      "Content-Security-Policy": policy.join("; "), "Permissions-Policy": FEATURES.map((name) => `${name}=(${features[name] ?? ""})`).join(", "),
      "X-Content-Type-Options": "nosniff", "Referrer-Policy": "no-referrer", ...rules["/*"],
    },
    // They name the files of the newest version.
    "/": newest, "/index.html": newest, "/manifest.webmanifest": newest,
  };
  return Object.entries(all).map(([place, lines]) => `${place}\n${Object.entries(lines).map(([name, value]) => `  ${name}: ${value}\n`).join("")}`).join("\n");
}
