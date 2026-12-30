// The page around the web app. The app runs in a frame without an address of its
// own, and knows its files by `asset:/` addresses, which only NSH resolves.
export const createHost = (player) => ({
  call(name, value) {
    if (name === "asset.url" && typeof value === "string" && value.startsWith("asset:/")) return new URL(player.asset(value), location.href).href;
    if (name === "page.address") return location.href;
    if (name === "page.go" && typeof value === "string" && /^https?:/.test(value)) return location.assign(value);
    // Takes a sign-in's code out of the address and the history.
    if (name === "page.dropQuery") return history.replaceState(null, "", location.pathname);
    throw new Error(`No host function ${name}`);
  },
});
