import { effect } from "nsh";

/** The browser asks whoever leaves the page while it is `unsafe`, in its own words. Only then, as a page that may ask is not kept for the way back. */
export const guardClose = (unsafe: () => boolean) => void effect(() => {
  if (!unsafe()) return;
  const ask = (event: BeforeUnloadEvent) => event.preventDefault();
  window.addEventListener("beforeunload", ask);
  return () => window.removeEventListener("beforeunload", ask);
});
