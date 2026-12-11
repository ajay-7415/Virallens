/**
 * Workspace async ordering. Answers drive real decisions, so an answer must
 * never appear under a different chat than the one it was asked in, whatever
 * order the network replies arrive in.
 */
import { act, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { api } from "@/lib/api";
import type { ConversationSummary, DocumentSummary, Message, Version } from "@/lib/types";
import { Workspace } from "./Workspace";

vi.mock("@/lib/api", async (importOriginal) => {
  const real = await importOriginal<typeof import("@/lib/api")>();
  return {
    ...real,
    api: {
      documents: vi.fn(),
      conversations: vi.fn(),
      conversation: vi.fn(),
      ask: vi.fn(),
      logout: vi.fn(),
    },
  };
});
const m = vi.mocked(api);

/** A promise the test resolves by hand, to control reply order. */
function deferred<T>() {
  let resolve!: (v: T) => void;
  const promise = new Promise<T>((r) => (resolve = r));
  return { promise, resolve };
}

function version(over: Partial<Version> = {}): Version {
  return {
    id: "v1",
    documentId: "d1",
    version: 1,
    filename: "lease.md",
    mimeType: "text/markdown",
    sizeBytes: 100,
    status: "ready",
    error: null,
    pageCount: null,
    chunkCount: 1,
    warnings: [],
    overview: { summary: "A lease.", keyPoints: [], suggestedQuestions: [] },
    overviewStatus: "ready",
    createdAt: 0,
    readyAt: 0,
    ...over,
  };
}
const doc = (over: Partial<Version> = {}): DocumentSummary => ({
  id: "d1",
  title: "Lease",
  createdAt: 0,
  updatedAt: 0,
  current: version(over),
  pending: null,
  versionCount: 1,
});
const conv = (id: string): ConversationSummary => ({ id, title: `Chat ${id}`, createdAt: 0, updatedAt: 0 });
const msg = (id: string, role: Message["role"], content: string): Message => ({
  id,
  role,
  content,
  status: role === "assistant" ? "answered" : null,
  citations: [],
  createdAt: 0,
});
const thread = (id: string) => ({
  conversation: { ...conv(id), messages: [msg(`${id}-q`, "user", `Question in ${id}`), msg(`${id}-a`, "assistant", `Answer in ${id}`)] },
});

async function renderWorkspace() {
  render(<Workspace user={{ id: "u1", email: "u@example.com" }} onSignedOut={() => undefined} />);
  await screen.findByText("Chat A");
}

beforeEach(() => {
  vi.resetAllMocks();
  window.history.replaceState(null, "", "/"); // the open chat lives in the URL: don't leak it between tests
  Element.prototype.scrollIntoView = vi.fn();
  m.documents.mockResolvedValue({ documents: [doc()] });
  m.conversations.mockResolvedValue({ conversations: [conv("A"), conv("B")] });
});

describe("Workspace: replies land in the chat they belong to", () => {
  it("an answer that arrives after switching chats does not appear in the new chat", async () => {
    await renderWorkspace();
    m.conversation.mockResolvedValueOnce(thread("A"));
    fireEvent.click(screen.getByText("Chat A"));
    await screen.findByText("Answer in A");

    const answer = deferred<Awaited<ReturnType<typeof api.ask>>>();
    m.ask.mockReturnValueOnce(answer.promise);
    fireEvent.change(screen.getByRole("textbox"), { target: { value: "late question" } });
    fireEvent.click(screen.getByRole("button", { name: "Ask" }));
    await screen.findByText(/Searching your documents/);

    m.conversation.mockResolvedValueOnce(thread("B"));
    fireEvent.click(screen.getByText("Chat B"));
    await screen.findByText("Answer in B");
    // The in-flight question belongs to A: no spinner and no optimistic bubble in B.
    expect(screen.queryByText(/Searching your documents/)).toBeNull();
    expect(screen.queryByText("late question")).toBeNull();

    await act(async () => {
      answer.resolve({
        conversationId: "A",
        userMessage: msg("A-q2", "user", "late question"),
        assistantMessage: msg("A-a2", "assistant", "Late answer for A"),
      });
    });
    expect(screen.getByText("Answer in B")).toBeInTheDocument();
    expect(screen.queryByText("Late answer for A")).toBeNull();
    expect(screen.queryByText("late question")).toBeNull();
    // B stays the selected chat.
    expect(screen.getByText("Chat B").className).toMatch(/indigo/);
    expect(screen.getByText("Chat A").className).not.toMatch(/indigo/);
  });

  it("when two chats are opened quickly, a slow reply for the first can't overwrite the second", async () => {
    await renderWorkspace();
    const a = deferred<ReturnType<typeof thread>>();
    const b = deferred<ReturnType<typeof thread>>();
    m.conversation.mockReturnValueOnce(a.promise).mockReturnValueOnce(b.promise);

    fireEvent.click(screen.getByText("Chat A"));
    fireEvent.click(screen.getByText("Chat B"));
    await act(async () => b.resolve(thread("B")));
    await act(async () => a.resolve(thread("A")));

    expect(screen.getByText("Answer in B")).toBeInTheDocument();
    expect(screen.queryByText("Answer in A")).toBeNull();
  });

  it("an answer in the chat on screen is shown, and the chat becomes current", async () => {
    await renderWorkspace();
    m.ask.mockResolvedValueOnce({
      conversationId: "C",
      userMessage: msg("C-q", "user", "fresh question"),
      assistantMessage: msg("C-a", "assistant", "Fresh answer"),
    });
    fireEvent.change(screen.getByRole("textbox"), { target: { value: "fresh question" } });
    fireEvent.click(screen.getByRole("button", { name: "Ask" }));
    await screen.findByText("Fresh answer");
    expect(screen.getAllByText("fresh question")).toHaveLength(1); // optimistic bubble replaced, not duplicated
  });
});

describe("Workspace: the open chat lives in the URL", () => {
  it("opens the chat named in the URL on load (refresh keeps your place)", async () => {
    window.history.replaceState(null, "", "/?c=B");
    m.conversation.mockResolvedValueOnce(thread("B"));
    await renderWorkspace();
    await screen.findByText("Answer in B");
    expect(m.conversation).toHaveBeenCalledWith("B");
  });

  it("clicking a chat puts it in the URL, and Back returns to the previous chat", async () => {
    await renderWorkspace();
    m.conversation.mockResolvedValueOnce(thread("A"));
    fireEvent.click(screen.getByText("Chat A"));
    await screen.findByText("Answer in A");
    expect(window.location.search).toBe("?c=A");

    m.conversation.mockResolvedValueOnce(thread("B"));
    fireEvent.click(screen.getByText("Chat B"));
    await screen.findByText("Answer in B");
    expect(window.location.search).toBe("?c=B");

    m.conversation.mockResolvedValueOnce(thread("A"));
    await act(async () => {
      window.history.replaceState(null, "", "/?c=A"); // what the browser does on Back, before firing popstate
      window.dispatchEvent(new PopStateEvent("popstate"));
    });
    await screen.findByText("Answer in A");
  });

  it("a new chat gets its id in the URL once the first answer arrives", async () => {
    await renderWorkspace();
    m.ask.mockResolvedValueOnce({
      conversationId: "N",
      userMessage: msg("N-q", "user", "first"),
      assistantMessage: msg("N-a", "assistant", "First answer"),
    });
    fireEvent.change(screen.getByRole("textbox"), { target: { value: "first" } });
    fireEvent.click(screen.getByRole("button", { name: "Ask" }));
    await screen.findByText("First answer");
    expect(window.location.search).toBe("?c=N");
    expect(m.conversation).not.toHaveBeenCalled(); // already on screen: no reload
  });

  it("a chat id that no longer exists clears the URL and says so", async () => {
    window.history.replaceState(null, "", "/?c=gone");
    const { ApiError } = await import("@/lib/api");
    m.conversation.mockRejectedValueOnce(new ApiError(404, "Not found", "not_found"));
    await renderWorkspace();
    await screen.findByText("That chat no longer exists.");
    expect(window.location.search).toBe("");
  });
});

describe("Workspace: document polling", () => {
  it("polls while an overview is pending", async () => {
    m.documents.mockResolvedValue({ documents: [doc({ overview: null, overviewStatus: "pending" })] });
    await renderWorkspace();
    await waitFor(() => expect(m.documents.mock.calls.length).toBeGreaterThan(1), { timeout: 3500 });
  });

  it("stops polling when the overview failed, instead of polling forever", async () => {
    m.documents.mockResolvedValue({ documents: [doc({ overview: null, overviewStatus: "failed" })] });
    await renderWorkspace();
    // Assert "no further polls", not "exactly one call": how many loads happen
    // before the first render settles isn't the behaviour under test, and
    // counting them made this flaky on slower machines.
    const afterLoad = m.documents.mock.calls.length;
    await new Promise((r) => setTimeout(r, 4500)); // two 2s poll intervals, with slack
    expect(m.documents.mock.calls.length).toBe(afterLoad);
  }, 10_000);
});
