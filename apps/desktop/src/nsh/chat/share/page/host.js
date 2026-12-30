// The page around the one that shows a shared chat.
export const createHost = () => {
  // Another link put into the same tab changes only what is after `#`.
  addEventListener("hashchange", () => location.reload());
  return {
    call(name, value) {
      if (name === "page.address") return location.href;
      // Starts the mail program, and the page stays.
      if (name === "page.open" && typeof value === "string" && /^mailto:/i.test(value)) return location.assign(value);
      // As in the web app's host: in a task of its own.
      if (name === "page.open" && typeof value === "string" && /^https?:/i.test(value)) return void setTimeout(() => window.open(value, "_blank", "noopener"));
      throw new Error(`No host function ${name}`);
    },
  };
};
