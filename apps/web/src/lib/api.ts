import type { ConversationSummary, DocumentSummary, Message, Passage, User } from "./types";

export class ApiError extends Error {
  constructor(
    public status: number,
    message: string,
    public code: string,
    public details?: Record<string, unknown>,
  ) {
    super(message);
  }
}

/**
 * Called when a request comes back 401: the session expired or was revoked.
 * Set once by the app root, so every caller signs the user out the same way
 * instead of each component remembering to check.
 */
let onUnauthorized: (() => void) | undefined;
export function setUnauthorizedHandler(fn: () => void) {
  onUnauthorized = fn;
  return () => {
    if (onUnauthorized === fn) onUnauthorized = undefined;
  };
}

async function call<T>(method: string, url: string, body?: unknown): Promise<T> {
  const isForm = typeof FormData !== "undefined" && body instanceof FormData;
  let res: Response;
  try {
    res = await fetch(url, {
      method,
      credentials: "same-origin",
      headers: {
        // Required by the API on every state-changing request (CSRF defence).
        "x-doclens-csrf": "1",
        ...(body !== undefined && !isForm ? { "content-type": "application/json" } : {}),
      },
      body: body === undefined ? undefined : isForm ? body : JSON.stringify(body),
    });
  } catch {
    throw new ApiError(0, "Can't reach the server. Check that it's running and try again.", "network");
  }
  const data = await res.json().catch(() => null);
  if (!res.ok) {
    const e = data?.error;
    // Under /api/auth/ a 401 means "wrong password" (login, account deletion), not an expired session.
    if (res.status === 401 && !url.startsWith("/api/auth/")) onUnauthorized?.();
    // The API always answers errors with {error: {code, message}}. A 5xx without
    // that envelope came from the Next.js proxy in front of it: the API is down.
    if (!e && res.status >= 500) throw new ApiError(0, "Can't reach the server. Check that it's running and try again.", "network");
    throw new ApiError(res.status, e?.message ?? `Request failed (${res.status}).`, e?.code ?? "error", e?.details);
  }
  return data as T;
}

export const api = {
  me: () => call<{ user: User | null }>("GET", "/api/auth/me"),
  signup: (email: string, password: string) => call<{ user: User }>("POST", "/api/auth/signup", { email, password }),
  login: (email: string, password: string) => call<{ user: User }>("POST", "/api/auth/login", { email, password }),
  logout: () => call<{ ok: true }>("POST", "/api/auth/logout"),
  deleteAccount: (password: string) => call<{ ok: true }>("DELETE", "/api/auth/account", { password }),

  documents: () => call<{ documents: DocumentSummary[] }>("GET", "/api/documents"),
  upload: (file: File, opts: { replaceDocumentId?: string; keepBoth?: boolean } = {}) => {
    const form = new FormData();
    if (opts.replaceDocumentId) form.append("replaceDocumentId", opts.replaceDocumentId);
    if (opts.keepBoth) form.append("keepBoth", "true");
    form.append("file", file);
    return call<{ documentId: string; version: number }>("POST", "/api/documents", form);
  },
  renameDocument: (id: string, title: string) => call("PATCH", `/api/documents/${id}`, { title }),
  deleteDocument: (id: string) => call<{ ok: true }>("DELETE", `/api/documents/${id}`),
  passage: (documentId: string, chunkId: number) =>
    call<{ passage: Passage }>("GET", `/api/documents/${documentId}/passages/${chunkId}`),

  conversations: () => call<{ conversations: ConversationSummary[] }>("GET", "/api/conversations"),
  conversation: (id: string) =>
    call<{ conversation: ConversationSummary & { messages: Message[] } }>("GET", `/api/conversations/${id}`),
  deleteConversation: (id: string) => call<{ ok: true }>("DELETE", `/api/conversations/${id}`),
  ask: (question: string, conversationId?: string, documentIds?: string[]) =>
    call<{ conversationId: string; userMessage: Message; assistantMessage: Message }>("POST", "/api/chat", {
      question,
      conversationId,
      documentIds: documentIds?.length ? documentIds : undefined,
    }),
};
