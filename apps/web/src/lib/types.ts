export interface User {
  id: string;
  email: string;
}

export type VersionStatus = "queued" | "processing" | "ready" | "failed" | "superseded";

export interface Overview {
  summary: string;
  keyPoints: string[];
  suggestedQuestions: string[];
}

export interface Version {
  id: string;
  documentId: string;
  version: number;
  filename: string;
  mimeType: string;
  sizeBytes: number;
  status: VersionStatus;
  error: string | null;
  pageCount: number | null;
  chunkCount: number | null;
  warnings: string[];
  overview: Overview | null;
  /** pending = still being written (worth polling); failed = it will never arrive. */
  overviewStatus: "pending" | "ready" | "failed";
  createdAt: number;
  readyAt: number | null;
}

export interface DocumentSummary {
  id: string;
  title: string;
  createdAt: number;
  updatedAt: number;
  current: Version | null;
  pending: Version | null;
  versionCount: number;
}

export interface Citation {
  n: number;
  chunkId: number;
  documentId: string;
  versionId: string;
  version: number;
  title: string;
  heading: string;
  pageStart: number | null;
  pageEnd: number | null;
  quote: string;
  /** The quote was found word for word in the cited passage. */
  verified: boolean;
  /** The quote supports the sentence citing it (model-checked); null = not checked. */
  supported: boolean | null;
}

export type MessageStatus = "answered" | "partial" | "not_found" | "unverified" | "error" | "redacted" | null;

export interface Message {
  id: string;
  role: "user" | "assistant";
  content: string;
  status: MessageStatus;
  citations: Citation[];
  createdAt: number;
  /** Client-only: optimistic message still waiting for the server. */
  pending?: boolean;
}

export interface ConversationSummary {
  id: string;
  title: string;
  createdAt: number;
  updatedAt: number;
}

export interface Passage {
  id: number;
  text: string;
  heading: string;
  pageStart: number | null;
  pageEnd: number | null;
  version: number;
  isCurrent: boolean;
  title: string;
}
