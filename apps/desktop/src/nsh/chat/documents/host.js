// The page around the web app. The app knows its files by `asset:/` addresses,
// which only NSH resolves; the browser needs the real one to start a worker.
export const createHost = (player) => ({
  call(name, uri) {
    if (name === "asset.url" && typeof uri === "string" && uri.startsWith("asset:/")) return new URL(player.asset(uri), location.href).href;
    throw new Error(`No host function ${name}`);
  },
});
