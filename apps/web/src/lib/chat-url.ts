/**
 * The open chat lives in the URL (`/?c=<conversationId>`), so a refresh keeps
 * it, the back button moves between chats, and a chat can be bookmarked.
 *
 * Next.js supports the native history API alongside its router. We read
 * window.location directly rather than useSearchParams: the latter would need a
 * Suspense boundary on this prerendered page and a router in unit tests, for no gain.
 */
const CHANGE = "doclens:chat-url";

/** Calls onChange whenever the chat in the URL may have changed. Returns an unsubscribe function. */
export function subscribeUrlChat(onChange: () => void) {
  window.addEventListener("popstate", onChange); // back / forward
  window.addEventListener(CHANGE, onChange); // our own push/replace
  return () => {
    window.removeEventListener("popstate", onChange);
    window.removeEventListener(CHANGE, onChange);
  };
}

/** The chat id in the URL, or undefined for a new chat. */
export const readUrlChat = () => new URLSearchParams(window.location.search).get("c") ?? undefined;

/** Point the URL at a chat (or at a new chat). push = a new history entry; replace = rewrite the current one. */
export function setUrlChat(id: string | undefined, mode: "push" | "replace") {
  const params = new URLSearchParams(window.location.search);
  if (id) params.set("c", id);
  else params.delete("c");
  const query = params.toString();
  const url = `${window.location.pathname}${query ? `?${query}` : ""}`;
  if (url === `${window.location.pathname}${window.location.search}`) return;
  if (mode === "push") window.history.pushState(null, "", url);
  else window.history.replaceState(null, "", url);
  window.dispatchEvent(new Event(CHANGE));
}
