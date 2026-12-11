"use client";

import { useCallback, useEffect, useEffectEvent, useRef, useState } from "react";
import { ApiError, api } from "@/lib/api";
import { readUrlChat, setUrlChat, subscribeUrlChat } from "@/lib/chat-url";
import type { ConversationSummary, DocumentSummary, Message, User } from "@/lib/types";
import { Answer } from "./Answer";
import { DocumentsPanel } from "./DocumentsPanel";
import { Button, Icon, Modal, Spinner, cx } from "./ui";

export function Workspace({ user, onSignedOut }: { user: User; onSignedOut: () => void }) {
  const [documents, setDocuments] = useState<DocumentSummary[]>([]);
  const [docsLoaded, setDocsLoaded] = useState(false);
  const [conversations, setConversations] = useState<ConversationSummary[]>([]);
  const [conversationId, setConversationIdState] = useState<string | undefined>();
  // Mirror for async code and the URL effect, which must see the latest value synchronously.
  const shownChat = useRef<string | undefined>(undefined);
  const setConversationId = (id: string | undefined) => {
    shownChat.current = id;
    setConversationIdState(id);
  };
  const [messages, setMessages] = useState<Message[]>([]);
  const [selected, setSelected] = useState<Set<string>>(new Set());
  // Which chat is on screen, as a sequence number bumped on every navigation.
  // Async results (opening a chat, an answer arriving) are applied only if the
  // user is still looking at the chat they were for; otherwise one chat's
  // messages would land in another. The ref is for async code, the state for rendering.
  const viewRef = useRef(0);
  const [view, setView] = useState(0);
  // The view a question was asked from, while it's in flight. One question at a time.
  const [askingView, setAskingView] = useState<number | null>(null);
  const asking = askingView !== null;
  const [draft, setDraft] = useState("");
  const [loadingConv, setLoadingConv] = useState(false);
  const [sidebarOpen, setSidebarOpen] = useState(false);
  const [accountOpen, setAccountOpen] = useState(false);
  const bottom = useRef<HTMLDivElement>(null);

  const refreshDocs = useCallback(async () => {
    try {
      setDocuments((await api.documents()).documents);
      setDocsLoaded(true);
    } catch (e) {
      if (e instanceof ApiError && e.status === 401) onSignedOut();
    }
  }, [onSignedOut]);
  const refreshConvs = useCallback(async () => {
    try {
      setConversations((await api.conversations()).conversations);
    } catch {
      /* non-critical */
    }
  }, []);

  const [inlineError, setInlineError] = useState<string | null>(null);
  const errorTimer = useRef<ReturnType<typeof setTimeout>>(undefined);
  function alertInline(msg: string) {
    setInlineError(msg);
    // Restart the timer so an older error's timeout can't hide a newer error early.
    clearTimeout(errorTimer.current);
    errorTimer.current = setTimeout(() => setInlineError(null), 6000);
  }
  useEffect(() => () => clearTimeout(errorTimer.current), []);

  // Poll while anything is processing or an overview is still being written.
  // Overviews are best-effort: a failed one must stop the polling, not extend it forever.
  const busy = documents.some(
    (d) => (d.pending && ["queued", "processing"].includes(d.pending.status)) || d.current?.overviewStatus === "pending",
  );
  useEffect(() => {
    if (!busy) return;
    const t = setInterval(() => void refreshDocs(), 2000);
    return () => clearInterval(t);
  }, [busy, refreshDocs]);

  useEffect(() => {
    bottom.current?.scrollIntoView({ behavior: "smooth", block: "end" });
  }, [messages.length, askingView]);


  /** Start showing a different chat; returns the new view number. */
  function navigate() {
    viewRef.current += 1;
    setView(viewRef.current);
    return viewRef.current;
  }

  /**
   * quiet: reload the chat already on screen (e.g. after a deletion redacted
   * answers) without a spinner and without counting as navigation.
   */
  async function openConversation(id: string, quiet = false) {
    const v = quiet ? viewRef.current : navigate();
    if (!quiet) {
      setConversationId(id);
      setMessages([]);
      setLoadingConv(true);
      setSidebarOpen(false);
    }
    try {
      const { conversation } = await api.conversation(id);
      if (viewRef.current !== v) return; // the user has moved on; a newer navigation owns the screen
      setMessages((m) => {
        // A question answered while this reload was in flight is already on screen: keep it.
        const known = new Set(conversation.messages.map((x) => x.id));
        return [...conversation.messages, ...m.filter((x) => !known.has(x.id) && !x.pending)];
      });
    } catch (e) {
      if (viewRef.current !== v) return;
      if (e instanceof ApiError && e.status === 401) return onSignedOut();
      setConversationId(undefined);
      setMessages([]);
      setUrlChat(undefined, "replace"); // don't leave a dead chat id in the URL (or in a bookmark's next refresh)
      alertInline(e instanceof ApiError && e.status === 404 ? "That chat no longer exists." : "Couldn't open that chat.");
      void refreshConvs();
    } finally {
      if (viewRef.current === v) setLoadingConv(false);
    }
  }

  function showNewChat() {
    navigate();
    setConversationId(undefined);
    setMessages([]);
    setLoadingConv(false);
  }

  // The URL decides which chat is open. Clicks, back/forward and refresh all
  // change the URL; the screen follows it.
  const followUrl = useEffectEvent(() => {
    const id = readUrlChat();
    if (id === shownChat.current) return; // already showing it (e.g. a new chat just got its id)
    if (id) void openConversation(id);
    else showNewChat();
  });
  useEffect(() => subscribeUrlChat(() => followUrl()), []);

  useEffect(() => {
    let live = true;
    Promise.all([api.documents(), api.conversations()])
      .then(([d, c]) => {
        if (!live) return;
        setDocuments(d.documents);
        setConversations(c.conversations);
        setDocsLoaded(true);
        followUrl(); // a refresh or bookmark lands on the chat in the URL
      })
      .catch((e) => e instanceof ApiError && e.status === 401 && onSignedOut());
    return () => {
      live = false;
    };
  }, [onSignedOut]);

  function goToChat(id: string | undefined) {
    setSidebarOpen(false);
    setUrlChat(id, "push");
  }

  async function ask(question: string) {
    const q = question.trim();
    if (!q || asking) return;
    const v = viewRef.current;
    setDraft("");
    setAskingView(v);
    const optimistic: Message = { id: "tmp", role: "user", content: q, status: null, citations: [], createdAt: 0, pending: true };
    setMessages((m) => [...m, optimistic]);
    try {
      const res = await api.ask(q, conversationId, [...scope]);
      // Saved server-side either way; if the user switched chats meanwhile it shows up when they come back.
      if (viewRef.current === v) {
        setConversationId(res.conversationId);
        setUrlChat(res.conversationId, "replace"); // a new chat now has an address
        const fresh = new Set([res.userMessage.id, res.assistantMessage.id]);
        setMessages((m) => [...m.filter((x) => x.id !== "tmp" && !fresh.has(x.id)), res.userMessage, res.assistantMessage]);
      }
      void refreshConvs();
    } catch (e) {
      const msg = e instanceof ApiError ? e.message : "Couldn't send your question.";
      if (viewRef.current === v) {
        setMessages((m) => m.filter((x) => x.id !== "tmp"));
        setDraft(q);
        alertInline(msg);
      } else {
        alertInline(`Your question in another chat wasn't answered: ${msg}`);
      }
    } finally {
      setAskingView(null);
    }
  }

  async function deleteConversation(id: string) {
    await api.deleteConversation(id).catch(() => undefined);
    if (id === conversationId) setUrlChat(undefined, "replace"); // the deleted chat shouldn't stay reachable via the URL
    void refreshConvs();
  }

  const searchable = documents.filter((d) => d.current);
  // Scope = selected documents that still exist and are searchable (derived, never stale).
  const scope = new Set(searchable.filter((d) => selected.has(d.id)).map((d) => d.id));
  const scopeLabel =
    scope.size === 0
      ? `All documents (${searchable.length})`
      : `${scope.size} selected: ${searchable
          .filter((d) => scope.has(d.id))
          .map((d) => d.title)
          .slice(0, 2)
          .join(", ")}${scope.size > 2 ? "…" : ""}`;

  return (
    <div className="flex h-screen overflow-hidden bg-white">
      {/* Sidebar */}
      <aside
        className={cx(
          "fixed inset-y-0 left-0 z-30 flex w-80 flex-col border-r border-slate-200 bg-slate-50/80 backdrop-blur transition-transform lg:static lg:translate-x-0",
          sidebarOpen ? "translate-x-0" : "-translate-x-full",
        )}
      >
        <div className="flex items-center justify-between border-b border-slate-200 px-4 py-3">
          <div className="flex items-center gap-2 font-semibold text-slate-900">
            <Icon name="layers" className="size-5 text-indigo-600" /> DocLens
          </div>
          <Button variant="secondary" className="px-2.5 py-1.5 text-xs" onClick={() => goToChat(undefined)}>
            <Icon name="chat" className="size-3.5" /> New chat
          </Button>
        </div>

        <DocumentsPanel
          documents={documents}
          loaded={docsLoaded}
          refresh={refreshDocs}
          // Answers that used a deleted document are redacted server-side: reload the open chat.
          onDeleted={() => conversationId && void openConversation(conversationId, true)}
          selected={scope}
          toggleSelected={(id) =>
            setSelected((s) => {
              const n = new Set(s);
              if (n.has(id)) n.delete(id);
              else n.add(id);
              return n;
            })
          }
          onAsk={(q) => void ask(q)}
        />

        <div className="max-h-[35%] overflow-y-auto border-t border-slate-200 px-2 py-3">
          <h2 className="px-2 pb-2 text-xs font-semibold uppercase tracking-wide text-slate-500">Chats</h2>
          {conversations.length === 0 && <p className="px-2 text-xs text-slate-400">No chats yet.</p>}
          <ul className="space-y-0.5">
            {conversations.map((c) => (
              <li key={c.id} className="group flex items-center">
                <button
                  type="button"
                  onClick={() => goToChat(c.id)}
                  aria-current={c.id === conversationId ? "page" : undefined}
                  className={cx(
                    "min-w-0 flex-1 truncate rounded-md px-2 py-1.5 text-left text-sm",
                    c.id === conversationId ? "bg-indigo-50 font-medium text-indigo-800" : "text-slate-700 hover:bg-slate-100",
                  )}
                >
                  {c.title}
                </button>
                <button
                  type="button"
                  aria-label={`Delete chat ${c.title}`}
                  onClick={() => void deleteConversation(c.id)}
                  className="rounded p-1 text-slate-400 opacity-0 hover:text-red-600 group-hover:opacity-100"
                >
                  <Icon name="x" className="size-3.5" />
                </button>
              </li>
            ))}
          </ul>
        </div>

        <div className="flex items-center justify-between border-t border-slate-200 px-4 py-3 text-sm">
          <button type="button" className="truncate text-slate-600 hover:text-slate-900" onClick={() => setAccountOpen(true)}>
            {user.email}
          </button>
          <button
            type="button"
            title="Sign out"
            aria-label="Sign out"
            className="rounded p-1 text-slate-500 hover:bg-slate-200"
            onClick={async () => {
              await api.logout().catch(() => undefined);
              onSignedOut();
            }}
          >
            <Icon name="logout" />
          </button>
        </div>
      </aside>
      {sidebarOpen && <div className="fixed inset-0 z-20 bg-slate-900/30 lg:hidden" onClick={() => setSidebarOpen(false)} />}

      {/* Chat */}
      <main className="flex min-w-0 flex-1 flex-col">
        <header className="flex items-center gap-2 border-b border-slate-200 px-4 py-3 lg:hidden">
          <button type="button" aria-label="Open sidebar" onClick={() => setSidebarOpen(true)} className="rounded p-1 hover:bg-slate-100">
            <Icon name="chevron" />
          </button>
          <span className="font-semibold">DocLens</span>
        </header>

        <div className="min-h-0 flex-1 overflow-y-auto">
          <div className="mx-auto max-w-3xl px-4 py-6">
            {loadingConv ? (
              <div className="flex justify-center py-20 text-slate-400">
                <Spinner className="size-6" />
              </div>
            ) : messages.length === 0 ? (
              <EmptyState hasDocs={searchable.length > 0} processing={busy} documents={documents} onAsk={(q) => void ask(q)} />
            ) : (
              <div className="space-y-6">
                {messages.map((m) =>
                  m.role === "user" ? (
                    <div key={m.id} className="flex justify-end">
                      <div className="max-w-[85%] whitespace-pre-wrap rounded-2xl rounded-br-md bg-slate-900 px-4 py-2.5 text-sm text-white">
                        {m.content}
                      </div>
                    </div>
                  ) : (
                    <div key={m.id} className="rounded-2xl border border-slate-200 bg-white px-5 py-4 shadow-sm">
                      <Answer message={m} />
                    </div>
                  ),
                )}
                {askingView === view && (
                  <div className="flex items-center gap-2 rounded-2xl border border-slate-200 px-5 py-4 text-sm text-slate-500">
                    <Spinner /> Searching your documents and checking every quote…
                  </div>
                )}
              </div>
            )}
            <div ref={bottom} />
          </div>
        </div>

        <div className="border-t border-slate-200 bg-white px-4 pb-4 pt-3">
          <form
            className="mx-auto max-w-3xl"
            onSubmit={(e) => {
              e.preventDefault();
              void ask(draft);
            }}
          >
            {inlineError && (
              <p role="alert" className="mb-2 rounded-lg bg-red-50 px-3 py-2 text-sm text-red-700">
                {inlineError}
              </p>
            )}
            <div className="flex items-end gap-2 rounded-2xl border border-slate-300 bg-white p-2 focus-within:border-indigo-500 focus-within:ring-2 focus-within:ring-indigo-100">
              <textarea
                value={draft}
                onChange={(e) => setDraft(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === "Enter" && !e.shiftKey && !e.nativeEvent.isComposing) {
                    e.preventDefault();
                    void ask(draft);
                  }
                }}
                rows={1}
                maxLength={4000}
                placeholder={searchable.length ? "Ask a question about your documents…" : "Upload a document to start asking questions"}
                disabled={!searchable.length}
                className="max-h-40 min-h-10 flex-1 resize-none bg-transparent px-2 py-2 text-sm outline-none [field-sizing:content] disabled:cursor-not-allowed"
              />
              <Button
                type="submit"
                disabled={asking || !draft.trim() || !searchable.length}
                aria-label="Ask"
                title={asking && askingView !== view ? "Waiting for the answer to your question in another chat" : undefined}
                className="size-10 rounded-xl p-0"
              >
                {asking ? <Spinner /> : <Icon name="send" />}
              </Button>
            </div>
            <div className="mt-1.5 flex items-center justify-between px-1 text-xs text-slate-500">
              <span>
                Searching: <span className="font-medium text-slate-700">{scopeLabel}</span>
                {scope.size > 0 && (
                  <button type="button" className="ml-2 text-indigo-600 hover:underline" onClick={() => setSelected(new Set())}>
                    Search all
                  </button>
                )}
              </span>
              <span className="hidden sm:inline">Answers come only from your documents, with checked citations.</span>
            </div>
          </form>
        </div>
      </main>

      <AccountModal open={accountOpen} onClose={() => setAccountOpen(false)} email={user.email} onDeleted={onSignedOut} />
    </div>
  );
}

function EmptyState({
  hasDocs,
  processing,
  documents,
  onAsk,
}: {
  hasDocs: boolean;
  processing: boolean;
  documents: DocumentSummary[];
  onAsk: (q: string) => void;
}) {
  const suggestions = documents.flatMap((d) => d.current?.overview?.suggestedQuestions.slice(0, 2) ?? []).slice(0, 4);
  return (
    <div className="flex flex-col items-center py-16 text-center">
      <div className="mb-4 rounded-2xl bg-indigo-50 p-4 text-indigo-600">
        <Icon name="layers" className="size-8" />
      </div>
      <h1 className="text-xl font-semibold text-slate-900">
        {hasDocs ? "What do you want to know?" : processing ? "Processing your documents…" : "Upload a document to get started"}
      </h1>
      <p className="mt-2 max-w-md text-sm text-slate-500">
        {hasDocs
          ? "Ask in plain language. Every answer cites the exact passage it came from, and tells you when your documents don't say."
          : "Add contracts, policies, manuals or reports (PDF, Word, Markdown, text or CSV) using the Upload button or by dropping files on the sidebar."}
      </p>
      {suggestions.length > 0 && (
        <div className="mt-8 grid w-full max-w-xl gap-2 sm:grid-cols-2">
          {suggestions.map((q) => (
            <button
              key={q}
              type="button"
              onClick={() => onAsk(q)}
              className="rounded-xl border border-slate-200 px-4 py-3 text-left text-sm text-slate-700 hover:border-indigo-300 hover:bg-indigo-50/40"
            >
              {q}
            </button>
          ))}
        </div>
      )}
    </div>
  );
}

function AccountModal({ open, onClose, email, onDeleted }: { open: boolean; onClose: () => void; email: string; onDeleted: () => void }) {
  const [password, setPassword] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  return (
    <Modal open={open} onClose={onClose} title="Your account">
      <div className="space-y-4 text-sm text-slate-600">
        <p>
          Signed in as <strong className="text-slate-900">{email}</strong>.
        </p>
        <div className="rounded-lg border border-red-200 p-3">
          <h3 className="font-medium text-red-700">Delete account</h3>
          <p className="mt-1">Permanently deletes your account, every document and every chat. This can&apos;t be undone.</p>
          <form
            className="mt-3 flex gap-2"
            onSubmit={async (e) => {
              e.preventDefault();
              setBusy(true);
              setError(null);
              try {
                await api.deleteAccount(password);
                onDeleted();
              } catch (err) {
                setError(err instanceof ApiError ? err.message : "Couldn't delete the account.");
              } finally {
                setBusy(false);
              }
            }}
          >
            <input
              type="password"
              required
              placeholder="Confirm your password"
              autoComplete="current-password"
              value={password}
              onChange={(e) => setPassword(e.target.value)}
              className="min-w-0 flex-1 rounded-lg border border-slate-300 px-3 py-2 outline-none focus:border-red-400"
            />
            <Button variant="danger" type="submit" disabled={busy || !password}>
              {busy && <Spinner />} Delete
            </Button>
          </form>
          {error && <p className="mt-2 text-red-700">{error}</p>}
        </div>
        <div className="flex justify-end">
          <Button variant="ghost" onClick={onClose}>
            Close
          </Button>
        </div>
      </div>
    </Modal>
  );
}
