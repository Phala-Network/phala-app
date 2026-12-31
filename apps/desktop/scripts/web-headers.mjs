// What a web server must send with a build of ours, in the format that
// Cloudflare Pages reads from the file `_headers` of the served folder: the rules apply in
// their order, and `! Name` takes back what one above set.

const FEATURES = ["camera", "display-capture", "geolocation", "microphone", "midi", "payment", "serial", "usb"];

/**
 * For good: `nsh package` names these files after what is in them and in all they import, so another content is another file.
 * The headers are kept with them, and a worker obeys the policy that came with its script: a changed policy
 * reaches a worker only under a new name.
 */
const KEPT = { "! Cache-Control": "", "Cache-Control": "public, max-age=31536000, immutable" };

/** What Cloudflare Pages answers for a file that is not there, beside `_headers`. Without it that would be the page itself, as if it were the file. */
export const NOT_FOUND = `<!doctype html>
<html lang="en">
<meta charset="utf-8">
<meta name="viewport" content="width=device-width">
<meta name="color-scheme" content="light dark">
<title>Phala</title>
<p>This page does not exist. <a href="/">Go to the start</a></p>
<p lang="zh">此页面不存在。<a href="/">返回首页</a></p>
</html>
`;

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
    ...Object.fromEntries(["/*.js", "/*.css", "/*.wasm", "/*.bin", "/assets/*"].map((place) => [place, KEPT])),
    ...single,
    // They name the files of the newest version.
    "/": newest, "/index.html": newest, "/manifest.webmanifest": newest,
  };
  return Object.entries(all).map(([place, lines]) => `${place}\n${Object.entries(lines).map(([name, value]) => value ? `  ${name}: ${value}\n` : `  ${name}\n`).join("")}`).join("\n");
}
