// The page around the one that shows a shared chat.
export const createHost = (player) => {
  // Another link put into the same tab changes only what is after `#`.
  addEventListener("hashchange", () => location.reload());
  // The browser follows a link in the text by itself when it is to open in a new tab or
  // window. As a plain click it gets to the page, which shows the address first.
  const plain = (event) => {
    const link = event.composedPath().find((node) => node instanceof Element && node.matches("a[href]"));
    if (!link || !(event.button === 1 || event.ctrlKey || event.metaKey || event.shiftKey || event.altKey)) return;
    event.preventDefault();
    event.stopImmediatePropagation();
    link.click();
  };
  for (const kind of ["click", "auxclick"]) addEventListener(kind, plain, true);
  return {
    call(name, value) {
      if (name === "asset.url" && typeof value === "string" && value.startsWith("asset:/")) return new URL(player.asset(value), location.href).href;
      if (name === "page.address") return location.href;
      throw new Error(`No host function ${name}`);
    },
    // Starts the mail program, and the page stays. The browser opens the rest in a new tab.
    openUrl(url) {
      if (!/^mailto:/i.test(url)) return false;
      location.assign(url);
      return true;
    },
  };
};
