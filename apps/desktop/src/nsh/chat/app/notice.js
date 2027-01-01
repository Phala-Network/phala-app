// Shows the one sentence when a push service wakes this browser. The message is empty, and if
// something were in it, it would not be read. The worker takes no part in how the page loads:
// it answers no requests. Its address has the sentence, as the page alone knows the language.
const words = new URL(location.href).searchParams.get("words");

addEventListener("install", () => skipWaiting());
// Safari takes the permission away from whoever shows nothing. All replies share one notice, which sounds again.
addEventListener("push", (event) => event.waitUntil(registration.showNotification(words, { tag: "ready", renotify: true })));
addEventListener("notificationclick", (event) => {
  event.notification.close();
  event.waitUntil((async () => {
    // The page of the chats and no other: an error page, or a file that is open, is one of this site too.
    const { pathname } = new URL(registration.scope);
    const page = (await clients.matchAll({ type: "window", includeUncontrolled: true }))
      .find(({ url, frameType }) => frameType === "top-level" && new URL(url).pathname === pathname);
    return page ? page.focus() : clients.openWindow(registration.scope);
  })());
});
