"use client";

import { useRef, useState } from "react";
import { ApiError, api } from "@/lib/api";
import type { DocumentSummary } from "@/lib/types";
import { Button, Icon, Modal, Spinner, cx, formatBytes } from "./ui";

const ACCEPT = ".pdf,.docx,.txt,.md,.csv";

interface Props {
  documents: DocumentSummary[];
  loaded: boolean;
  refresh: () => Promise<void>;
  onDeleted: () => void;
  selected: Set<string>;
  toggleSelected: (id: string) => void;
  onAsk: (question: string) => void;
}

type Conflict = { file: File; existingId: string; title: string };

export function DocumentsPanel({ documents, loaded, refresh, onDeleted, selected, toggleSelected, onAsk }: Props) {
  const input = useRef<HTMLInputElement>(null);
  const versionInput = useRef<HTMLInputElement>(null);
  const [versionTarget, setVersionTarget] = useState<DocumentSummary | null>(null);
  const [uploading, setUploading] = useState<string[]>([]);
  const [errors, setErrors] = useState<string[]>([]);
  const [conflicts, setConflicts] = useState<Conflict[]>([]);
  const [toDelete, setToDelete] = useState<DocumentSummary | null>(null);
  const [deleting, setDeleting] = useState(false);
  const [expanded, setExpanded] = useState<string | null>(null);
  const [dragging, setDragging] = useState(false);

  async function uploadOne(file: File, opts: { replaceDocumentId?: string; keepBoth?: boolean } = {}) {
    setUploading((u) => [...u, file.name]);
    try {
      await api.upload(file, opts);
    } catch (e) {
      if (e instanceof ApiError && e.code === "duplicate_title") {
        const d = e.details as { existingDocumentId: string; title: string };
        setConflicts((c) => [...c, { file, existingId: d.existingDocumentId, title: d.title }]);
      } else {
        setErrors((x) => [...x, `${file.name}: ${e instanceof ApiError ? e.message : "upload failed"}`]);
      }
    } finally {
      setUploading((u) => u.filter((n) => n !== file.name));
      await refresh();
    }
  }

  async function uploadMany(files: FileList | File[]) {
    setErrors([]);
    await Promise.all([...files].map((f) => uploadOne(f)));
  }

  async function resolveConflict(choice: "version" | "both" | "skip") {
    const [c, ...rest] = conflicts;
    setConflicts(rest);
    if (!c || choice === "skip") return;
    await uploadOne(c.file, choice === "version" ? { replaceDocumentId: c.existingId } : { keepBoth: true });
  }

  async function confirmDelete() {
    if (!toDelete) return;
    setDeleting(true);
    try {
      await api.deleteDocument(toDelete.id);
      if (selected.has(toDelete.id)) toggleSelected(toDelete.id);
      setToDelete(null);
      onDeleted();
    } catch (e) {
      setErrors([e instanceof ApiError ? e.message : "Delete failed"]);
    } finally {
      setDeleting(false);
      await refresh();
    }
  }

  const conflict = conflicts[0];

  return (
    <div
      className={cx("flex min-h-0 flex-1 flex-col", dragging && "bg-indigo-50/60")}
      onDragOver={(e) => {
        e.preventDefault();
        setDragging(true);
      }}
      onDragLeave={() => setDragging(false)}
      onDrop={(e) => {
        e.preventDefault();
        setDragging(false);
        if (e.dataTransfer.files.length) void uploadMany(e.dataTransfer.files);
      }}
    >
      <div className="flex items-center justify-between px-4 pb-2 pt-4">
        <h2 className="text-xs font-semibold uppercase tracking-wide text-slate-500">Documents</h2>
        <Button variant="secondary" className="px-2.5 py-1.5 text-xs" onClick={() => input.current?.click()}>
          <Icon name="upload" className="size-3.5" /> Upload
        </Button>
        <input
          ref={input}
          type="file"
          accept={ACCEPT}
          multiple
          hidden
          onChange={(e) => {
            if (e.target.files?.length) void uploadMany(e.target.files);
            e.target.value = "";
          }}
        />
        <input
          ref={versionInput}
          type="file"
          accept={ACCEPT}
          hidden
          onChange={(e) => {
            const f = e.target.files?.[0];
            if (f && versionTarget) void uploadOne(f, { replaceDocumentId: versionTarget.id });
            setVersionTarget(null);
            e.target.value = "";
          }}
        />
      </div>

      <div className="min-h-0 flex-1 overflow-y-auto px-2 pb-4">
        {errors.map((e) => (
          <p key={e} role="alert" className="mx-2 mb-2 rounded-lg bg-red-50 px-3 py-2 text-xs text-red-700">
            {e}
          </p>
        ))}
        {uploading.map((n) => (
          <div key={n} className="mx-2 mb-1 flex items-center gap-2 rounded-lg px-2 py-2 text-sm text-slate-500">
            <Spinner /> Uploading {n}…
          </div>
        ))}

        {loaded && documents.length === 0 && uploading.length === 0 && (
          <button
            type="button"
            onClick={() => input.current?.click()}
            className="mx-2 mt-2 flex w-[calc(100%-1rem)] flex-col items-center gap-2 rounded-xl border-2 border-dashed border-slate-300 px-4 py-8 text-center text-sm text-slate-500 hover:border-indigo-400 hover:text-indigo-600"
          >
            <Icon name="upload" className="size-6" />
            <span className="font-medium">Drop files here or click to upload</span>
            <span className="text-xs">PDF, Word, Markdown, text or CSV · up to 25 MB</span>
          </button>
        )}

        <ul className="space-y-1">
          {documents.map((d) => {
            const cur = d.current;
            const pend = d.pending;
            const isOpen = expanded === d.id;
            const busy = pend && (pend.status === "queued" || pend.status === "processing");
            const warnings = cur?.warnings ?? [];
            return (
              <li key={d.id} className={cx("rounded-lg", isOpen && "bg-slate-50 ring-1 ring-slate-200")}>
                <div className="group flex items-start gap-2 px-2 py-2">
                  <input
                    type="checkbox"
                    aria-label={`Limit questions to ${d.title}`}
                    title="Limit questions to selected documents"
                    disabled={!cur}
                    checked={selected.has(d.id)}
                    onChange={() => toggleSelected(d.id)}
                    className="mt-1 size-3.5 accent-indigo-600"
                  />
                  <button type="button" className="min-w-0 flex-1 text-left" onClick={() => setExpanded(isOpen ? null : d.id)}>
                    <div className="flex items-center gap-1.5">
                      <span className="truncate text-sm font-medium text-slate-800">{d.title}</span>
                      {warnings.length > 0 && <Icon name="warn" className="size-3.5 text-amber-500" />}
                    </div>
                    <div className="mt-0.5 flex flex-wrap items-center gap-x-2 text-xs text-slate-500">
                      {cur ? (
                        <span>
                          v{cur.version}
                          {cur.pageCount ? ` · ${cur.pageCount} pages` : ""} · {formatBytes(cur.sizeBytes)}
                        </span>
                      ) : null}
                      {busy && (
                        <span className="inline-flex items-center gap-1 text-indigo-600">
                          <Spinner className="size-3" /> {cur ? `Processing v${pend.version}…` : "Processing…"}
                        </span>
                      )}
                      {pend?.status === "failed" && <span className="text-red-600">v{pend.version} failed</span>}
                    </div>
                  </button>
                  <div className="flex opacity-60 transition group-hover:opacity-100">
                    <button
                      type="button"
                      title="Upload a new version"
                      aria-label={`Upload a new version of ${d.title}`}
                      className="rounded p-1 text-slate-500 hover:bg-slate-200 hover:text-slate-800"
                      onClick={() => {
                        setVersionTarget(d);
                        versionInput.current?.click();
                      }}
                    >
                      <Icon name="plus" className="size-3.5" />
                    </button>
                    <button
                      type="button"
                      title="Delete"
                      aria-label={`Delete ${d.title}`}
                      className="rounded p-1 text-slate-500 hover:bg-red-100 hover:text-red-700"
                      onClick={() => setToDelete(d)}
                    >
                      <Icon name="trash" className="size-3.5" />
                    </button>
                  </div>
                </div>

                {isOpen && (
                  <div className="space-y-3 px-3 pb-3 text-xs text-slate-600">
                    {pend?.status === "failed" && (
                      <p className="rounded-md bg-red-50 px-2 py-1.5 text-red-700">
                        v{pend.version} ({pend.filename}): {pend.error}
                        {cur && ` Answers still use v${cur.version}.`}
                      </p>
                    )}
                    {warnings.map((w) => (
                      <p key={w} className="rounded-md bg-amber-50 px-2 py-1.5 text-amber-900">
                        {w}
                      </p>
                    ))}
                    {cur?.overview ? (
                      <>
                        <p className="leading-relaxed text-slate-700">{cur.overview.summary}</p>
                        {cur.overview.keyPoints.length > 0 && (
                          <ul className="list-disc space-y-1 pl-4">
                            {cur.overview.keyPoints.map((k) => (
                              <li key={k}>{k}</li>
                            ))}
                          </ul>
                        )}
                        {cur.overview.suggestedQuestions.length > 0 && (
                          <div className="space-y-1">
                            <div className="font-medium text-slate-500">Try asking</div>
                            {cur.overview.suggestedQuestions.map((q) => (
                              <button
                                key={q}
                                type="button"
                                onClick={() => onAsk(q)}
                                className="block w-full rounded-md bg-white px-2 py-1.5 text-left text-slate-700 ring-1 ring-slate-200 hover:ring-indigo-300"
                              >
                                {q}
                              </button>
                            ))}
                          </div>
                        )}
                      </>
                    ) : cur?.overviewStatus === "pending" ? (
                      <p className="text-slate-400">Overview is being written…</p>
                    ) : cur ? (
                      <p className="text-slate-400">
                        No overview for this version (it couldn&apos;t be generated). You can still ask questions about it.
                      </p>
                    ) : null}
                    {cur && (
                      <p className="text-slate-400">
                        {cur.filename} · {cur.chunkCount} passages indexed
                        {d.versionCount > 1 && ` · ${d.versionCount} versions uploaded, only v${cur.version} is searched`}
                      </p>
                    )}
                  </div>
                )}
              </li>
            );
          })}
        </ul>
      </div>

      <Modal open={!!conflict} onClose={() => void resolveConflict("skip")} title="A document with this name already exists">
        {conflict && (
          <div className="space-y-4 text-sm text-slate-600">
            <p>
              You already have <strong className="text-slate-900">{conflict.title}</strong>. Is{" "}
              <strong className="text-slate-900">{conflict.file.name}</strong> a newer version of it?
            </p>
            <p className="text-xs text-slate-500">
              A new version replaces the old one in answers as soon as it finishes processing. The old version stops being used.
            </p>
            <div className="flex flex-wrap justify-end gap-2">
              <Button variant="ghost" onClick={() => void resolveConflict("skip")}>
                Cancel
              </Button>
              <Button variant="secondary" onClick={() => void resolveConflict("both")}>
                Keep both
              </Button>
              <Button onClick={() => void resolveConflict("version")}>Upload as new version</Button>
            </div>
          </div>
        )}
      </Modal>

      <Modal open={!!toDelete} onClose={() => !deleting && setToDelete(null)} title={`Delete “${toDelete?.title ?? ""}”?`}>
        <div className="space-y-4 text-sm text-slate-600">
          <p>This permanently deletes the document and all of its versions. It can&apos;t be undone.</p>
          <p>Answers in your chats that used this document will be removed too.</p>
          <div className="flex justify-end gap-2">
            <Button variant="ghost" onClick={() => setToDelete(null)} disabled={deleting}>
              Cancel
            </Button>
            <Button variant="danger" onClick={() => void confirmDelete()} disabled={deleting}>
              {deleting && <Spinner />} Delete permanently
            </Button>
          </div>
        </div>
      </Modal>
    </div>
  );
}
