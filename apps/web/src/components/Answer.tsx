"use client";

import { useEffect, useState } from "react";
import ReactMarkdown, { type Components } from "react-markdown";
import remarkGfm from "remark-gfm";
import { ApiError, api } from "@/lib/api";
import type { Citation, Message, Passage } from "@/lib/types";
import { Icon, Modal, Spinner, cx, formatPages } from "./ui";

/**
 * Renders an assistant answer. Model output is never rendered as HTML:
 * react-markdown builds React elements, raw HTML is not allowed, images are
 * dropped, and links are not rendered as links (they'd be an exfiltration
 * channel for prompt-injected documents). The only "links" are our own
 * citation markers, rewritten to #cite-n before rendering.
 */
export function Answer({ message }: { message: Message }) {
  const [active, setActive] = useState<Citation | null>(null);
  const byN = new Map(message.citations.map((c) => [c.n, c]));

  const md = message.content
    .replace(/\[(\d+)\](?!\()/g, (m, d: string) => (byN.has(Number(d)) ? `[${d}](#cite-${d})` : m))
    .replace(/\[\?\](?!\()/g, "[?](#uncited)");

  const components: Components = {
    a: ({ href, children }) => {
      if (href === "#uncited")
        return (
          <span
            title="No source was given for this statement. Check it against your documents before relying on it."
            className="mx-0.5 inline-flex h-5 -translate-y-px items-center rounded bg-amber-50 px-1 align-baseline text-[11px] font-semibold text-amber-700 ring-1 ring-amber-200"
          >
            no source
          </span>
        );
      const n = href?.startsWith("#cite-") ? Number(href.slice(6)) : NaN;
      const c = byN.get(n);
      if (!c) return <span>{children}</span>;
      return (
        <button
          type="button"
          onClick={() => setActive(c)}
          title={`${c.title}${formatPages(c.pageStart, c.pageEnd) ? `, ${formatPages(c.pageStart, c.pageEnd)}` : ""}`}
          className={cx(
            "mx-0.5 inline-flex h-5 min-w-5 -translate-y-px items-center justify-center rounded px-1 align-baseline text-[11px] font-semibold",
            isBacked(c) ? "bg-indigo-100 text-indigo-700 hover:bg-indigo-200" : "bg-amber-100 text-amber-800 hover:bg-amber-200",
          )}
        >
          {n}
        </button>
      );
    },
    img: () => null,
    table: ({ children }) => (
      <div className="my-2 overflow-x-auto">
        <table className="text-sm">{children}</table>
      </div>
    ),
  };

  const body = (
    <div className="prose-answer">
      <ReactMarkdown remarkPlugins={[remarkGfm]} components={components} skipHtml>
        {md}
      </ReactMarkdown>
    </div>
  );

  return (
    <div className="space-y-3">
      <StatusBanner status={message.status} />
      {message.status === "redacted" ? (
        <p className="text-sm italic text-slate-500">{message.content}</p>
      ) : message.status === "unverified" ? (
        // Shown, never as fact: fenced off under the warning banner so it can't be
        // mistaken for a verified answer, with every source marked as it checked out.
        <div className="rounded-lg border border-dashed border-red-300 bg-red-50/40 px-3 py-2" aria-label="Unverified answer">
          <div className="mb-1 text-xs font-semibold uppercase tracking-wide text-red-700">Unverified</div>
          {body}
        </div>
      ) : (
        body
      )}

      {message.citations.length > 0 && message.status !== "redacted" && (
        <div className="space-y-1.5 border-t border-slate-100 pt-3">
          <div className="text-xs font-medium uppercase tracking-wide text-slate-400">Sources</div>
          {message.citations.map((c) => (
            <button
              key={c.n}
              type="button"
              onClick={() => setActive(c)}
              className="flex w-full items-start gap-2 rounded-lg p-2 text-left text-sm hover:bg-slate-50"
            >
              <span
                className={cx(
                  "mt-0.5 inline-flex h-5 min-w-5 items-center justify-center rounded px-1 text-[11px] font-semibold",
                  isBacked(c) ? "bg-indigo-100 text-indigo-700" : "bg-amber-100 text-amber-800",
                )}
              >
                {c.n}
              </span>
              <span className="min-w-0 flex-1">
                <span className="font-medium text-slate-800">{c.title}</span>
                <span className="text-slate-500">
                  {" "}
                  · v{c.version}
                  {formatPages(c.pageStart, c.pageEnd) && ` · ${formatPages(c.pageStart, c.pageEnd)}`}
                  {c.heading && ` · ${c.heading}`}
                </span>
                <span className="mt-0.5 block truncate text-slate-600">“{c.quote}”</span>
              </span>
              <VerifiedBadge citation={c} />
            </button>
          ))}
        </div>
      )}

      {active && <PassageModal citation={active} onClose={() => setActive(null)} />}
    </div>
  );
}

/** Shown as backed only if the quote is in the source AND wasn't judged not to support its sentence. */
const isBacked = (c: Citation) => c.verified && c.supported !== false;

function VerifiedBadge({ citation: c }: { citation: Citation }) {
  if (c.verified && c.supported === false)
    return (
      <span
        className="mt-0.5 inline-flex shrink-0 items-center gap-1 text-xs text-amber-700"
        title="The quote is in the source, but a check found it doesn't support the statement it's cited for. Read the passage and judge for yourself."
      >
        <Icon name="warn" className="size-3.5" /> Doesn&apos;t back claim
      </span>
    );
  return c.verified ? (
    <span
      className="mt-0.5 inline-flex shrink-0 items-center gap-1 text-xs text-emerald-700"
      title={
        c.supported
          ? "This exact quote was found in the source passage, and a check found it supports the statement."
          : "This exact quote was found in the source passage."
      }
    >
      <Icon name="check" className="size-3.5" /> Verified
    </span>
  ) : (
    <span className="mt-0.5 inline-flex shrink-0 items-center gap-1 text-xs text-amber-700" title="We couldn't find this quote in the source passage. Check it yourself.">
      <Icon name="warn" className="size-3.5" /> Not verified
    </span>
  );
}

function StatusBanner({ status }: { status: Message["status"] }) {
  const map: Partial<Record<NonNullable<Message["status"]>, [string, string, "info" | "warn"]>> = {
    not_found: ["bg-slate-50 text-slate-700 ring-slate-200", "Not found in your documents. Nothing was guessed.", "info"],
    partial: ["bg-amber-50 text-amber-900 ring-amber-200", "Only partly answered by your documents. See what's missing below.", "warn"],
    unverified: [
      "bg-red-50 text-red-800 ring-red-200",
      "We couldn't verify this answer: none of its quotes was found in your documents and backed its claim. Check the sources before relying on it.",
      "warn",
    ],
    error: ["bg-red-50 text-red-800 ring-red-200", "The answer couldn't be generated.", "warn"],
  };
  const s = status ? map[status] : undefined;
  if (!s) return null;
  return (
    <div className={cx("flex items-start gap-2 rounded-lg px-3 py-2 text-sm ring-1", s[0])}>
      <Icon name={s[2] === "info" ? "info" : "warn"} className="mt-0.5" />
      <span>{s[1]}</span>
    </div>
  );
}

/** Shows the full stored passage with the quoted span highlighted. */
function PassageModal({ citation, onClose }: { citation: Citation; onClose: () => void }) {
  const [state, setState] = useState<{ passage?: Passage; error?: string; loading: boolean }>({ loading: true });
  useEffect(() => {
    let live = true;
    api
      .passage(citation.documentId, citation.chunkId)
      .then(({ passage }) => live && setState({ passage, loading: false }))
      .catch((e) => live && setState({ error: e instanceof ApiError ? e.message : "Couldn't load the passage.", loading: false }));
    return () => {
      live = false;
    };
  }, [citation.documentId, citation.chunkId]);
  const pages = formatPages(citation.pageStart, citation.pageEnd);
  return (
    <Modal open onClose={onClose} title={`Source ${citation.n}: ${citation.title}`}>
      <div className="space-y-3 text-sm">
        <div className="flex flex-wrap items-center gap-x-3 gap-y-1 text-slate-500">
          <span>Version {citation.version}</span>
          {pages && <span>{pages}</span>}
          {citation.heading && <span className="truncate">{citation.heading}</span>}
          <VerifiedBadge citation={citation} />
        </div>
        {!citation.verified && (
          <p className="rounded-lg bg-amber-50 px-3 py-2 text-amber-900">
            The quote the assistant gave wasn&apos;t found word-for-word in this passage. Read the passage and judge for yourself.
          </p>
        )}
        {citation.verified && citation.supported === false && (
          <p className="rounded-lg bg-amber-50 px-3 py-2 text-amber-900">
            This quote is in the passage, but it doesn&apos;t appear to support the statement it was cited for. Read the passage
            and judge for yourself.
          </p>
        )}
        <blockquote className="rounded-lg border-l-4 border-indigo-300 bg-indigo-50/60 px-3 py-2 text-slate-800">“{citation.quote}”</blockquote>
        <div className="max-h-[50vh] overflow-y-auto rounded-lg border border-slate-200 bg-slate-50 p-3">
          {state.loading && (
            <span className="inline-flex items-center gap-2 text-slate-500">
              <Spinner /> Loading passage…
            </span>
          )}
          {state.error && <p className="text-slate-600">{state.error}</p>}
          {state.passage && (
            <>
              {!state.passage.isCurrent && (
                <p className="mb-2 text-amber-800">This passage is from an older version of the document.</p>
              )}
              <Highlighted text={state.passage.text} quote={citation.quote} />
            </>
          )}
        </div>
        <div className="flex justify-end">
          <button type="button" onClick={onClose} className="rounded-lg px-3 py-1.5 font-medium text-slate-700 hover:bg-slate-100">
            Close
          </button>
        </div>
      </div>
    </Modal>
  );
}

/** Highlight the quote inside the passage (case/whitespace-insensitive), rendered as plain text. */
function Highlighted({ text, quote }: { text: string; quote: string }) {
  const words = quote.split(/\s+/).filter(Boolean).slice(0, 40).map((w) => w.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"));
  let match: RegExpExecArray | null = null;
  if (words.length) {
    try {
      match = new RegExp(words.join("[\\s|]+"), "i").exec(text);
    } catch {
      match = null;
    }
  }
  const cls = "whitespace-pre-wrap font-mono text-[12.5px] leading-relaxed text-slate-700";
  if (!match) return <div className={cls}>{text}</div>;
  return (
    <div className={cls}>
      {text.slice(0, match.index)}
      <mark className="rounded bg-yellow-200 px-0.5 text-slate-900">{match[0]}</mark>
      {text.slice(match.index + match[0].length)}
    </div>
  );
}
