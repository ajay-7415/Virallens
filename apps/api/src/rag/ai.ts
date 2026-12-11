import { GoogleGenAI, ThinkingLevel } from "@google/genai";
import { z } from "zod";
import type { Config } from "../config.js";
import { log } from "../lib/log.js";

/**
 * The only place that talks to a model provider. Everything else depends on
 * this interface, so tests run offline against FakeAI and swapping provider
 * is one file.
 */
export interface AI {
  /** Embed document passages. Returns L2-normalised vectors. */
  embedDocuments(items: { title: string; text: string }[]): Promise<Float32Array[]>;
  /** Embed a search query. Returns an L2-normalised vector. */
  embedQuery(text: string): Promise<Float32Array>;
  /** Generate JSON matching `schema` (JSON Schema). Caller validates the shape. */
  generateJson(opts: {
    model: "chat" | "fast";
    system: string;
    prompt: string;
    schema: object;
    maxOutputTokens?: number;
  }): Promise<unknown>;
}

export function createAI(cfg: Config): AI {
  return cfg.AI_PROVIDER === "fake" ? new FakeAI(cfg.EMBED_DIM) : new GeminiAI(cfg);
}

export function normalize(v: ArrayLike<number>): Float32Array {
  const out = Float32Array.from(v);
  let s = 0;
  for (const x of out) s += x * x;
  const n = Math.sqrt(s) || 1;
  return out.map((x) => x / n);
}

/** The provider refused for a reason retrying won't fix soon (quota exhausted, bad key). */
export class AIUnavailableError extends Error {
  constructor(public reason: "quota" | "auth", message: string) {
    super(message);
    this.name = "AIUnavailableError";
  }
}

const ProviderError = z.object({ status: z.number().optional(), message: z.string().optional() });

const EMBED_BATCH = 64;
const MAX_ATTEMPTS = 5;

async function withRetry<T>(what: string, fn: () => Promise<T>): Promise<T> {
  for (let attempt = 1; ; attempt++) {
    try {
      return await fn();
    } catch (err) {
      // Provider errors (ApiError) carry an HTTP status; network errors don't.
      const shape = ProviderError.safeParse(err).data;
      const status = shape?.status;
      const msg = shape?.message ?? "";
      // A 429 for an exhausted quota (not a momentary rate limit) won't clear in seconds: fail fast.
      if (status === 429 && /quota|billing/i.test(msg)) throw new AIUnavailableError("quota", "AI provider quota exhausted");
      if (status === 401 || status === 403) throw new AIUnavailableError("auth", "AI provider rejected the API key");
      const retryable = status === undefined || status === 429 || status >= 500;
      if (!retryable || attempt >= MAX_ATTEMPTS) throw err;
      const delay = Math.min(30_000, 1000 * 2 ** (attempt - 1)) * (0.5 + Math.random());
      log.warn("ai.retry", { what, attempt, status: status ?? null, delayMs: Math.round(delay) });
      await new Promise((r) => setTimeout(r, delay));
    }
  }
}

class GeminiAI implements AI {
  private client: GoogleGenAI;
  constructor(private cfg: Config) {
    this.client = new GoogleGenAI({ apiKey: cfg.GEMINI_API_KEY });
  }

  private async embed(texts: string[]): Promise<Float32Array[]> {
    const out: Float32Array[] = [];
    for (let i = 0; i < texts.length; i += EMBED_BATCH) {
      const batch = texts.slice(i, i + EMBED_BATCH);
      const res = await withRetry("embed", () =>
        this.client.models.embedContent({
          model: this.cfg.GEMINI_EMBED_MODEL,
          // One Content per input => one embedding per input (a bare string[] would be aggregated).
          contents: batch.map((text) => ({ role: "user", parts: [{ text }] })),
          config: { outputDimensionality: this.cfg.EMBED_DIM },
        }),
      );
      const embs = res.embeddings ?? [];
      if (embs.length !== batch.length) {
        throw new Error(`Embedding count mismatch: sent ${batch.length}, got ${embs.length}`);
      }
      for (const e of embs) out.push(normalize(e.values ?? []));
    }
    return out;
  }

  embedDocuments(items: { title: string; text: string }[]) {
    // gemini-embedding-2 takes the task as a text prefix rather than a taskType field.
    return this.embed(items.map((it) => `title: ${it.title || "none"} | text: ${it.text}`));
  }

  async embedQuery(text: string) {
    const [v] = await this.embed([`task: search result | query: ${text}`]);
    if (!v) throw new Error("Embedding count mismatch: sent 1, got 0");
    return v;
  }

  async generateJson(opts: Parameters<AI["generateJson"]>[0]) {
    const model = opts.model === "chat" ? this.cfg.GEMINI_CHAT_MODEL : this.cfg.GEMINI_FAST_MODEL;
    const res = await withRetry("generate", () =>
      this.client.models.generateContent({
        model,
        contents: [{ role: "user", parts: [{ text: opts.prompt }] }],
        config: {
          systemInstruction: opts.system,
          responseMimeType: "application/json",
          responseJsonSchema: opts.schema,
          maxOutputTokens: opts.maxOutputTokens ?? 8192,
          thinkingConfig: { thinkingLevel: opts.model === "chat" ? ThinkingLevel.MEDIUM : ThinkingLevel.LOW },
        },
      }),
    );
    const text = res.text;
    if (!text) {
      const reason = res.candidates?.[0]?.finishReason ?? res.promptFeedback?.blockReason ?? "unknown";
      throw new Error(`Model returned no text (reason: ${reason})`);
    }
    const parsed: unknown = JSON.parse(text);
    return parsed;
  }
}

/**
 * Deterministic offline stand-in. Embeddings are hashed bag-of-words (so
 * lexical overlap => similarity); generation returns a scripted answer that
 * quotes the first source, which is enough to exercise the whole pipeline.
 */
export class FakeAI implements AI {
  public generateHandler?: (opts: Parameters<AI["generateJson"]>[0]) => unknown;
  constructor(private dim: number) {}

  private vec(text: string) {
    const v = new Float32Array(this.dim);
    for (const tok of text.toLowerCase().match(/[a-z0-9]+/g) ?? []) {
      let h = 2166136261;
      for (let i = 0; i < tok.length; i++) h = Math.imul(h ^ tok.charCodeAt(i), 16777619);
      const i = Math.abs(h) % this.dim;
      v[i] = (v[i] ?? 0) + 1;
    }
    return normalize(v);
  }

  embedDocuments(items: { title: string; text: string }[]) {
    return Promise.resolve(items.map((it) => this.vec(it.text)));
  }
  embedQuery(text: string) {
    return Promise.resolve(this.vec(text));
  }
  generateJson(opts: Parameters<AI["generateJson"]>[0]): Promise<unknown> {
    // new Promise (not Promise.resolve) so a handler that throws still yields a rejection, as an async method would.
    return new Promise((resolve) => {
      resolve(this.generateHandler ? this.generateHandler(opts) : this.scripted(opts));
    });
  }

  private scripted(opts: Parameters<AI["generateJson"]>[0]): unknown {
    if (opts.prompt.includes("<claim>")) {
      // Claim-support check: judge every item supported (override with generateHandler to test failures).
      const ids = [...opts.prompt.matchAll(/<item_\w+ id="(\d+)">/g)].map(([, id = ""]) => Number(id));
      return { results: ids.map((id) => ({ id, supported: true })) };
    }
    if (opts.prompt.includes("<question>")) {
      const m = opts.prompt.match(/<source_(\w+) id="S1"[^>]*>\n([\s\S]*?)\n<\/source_\1>/);
      if (!m) return { status: "not_found", answer: "I couldn't find this in your documents.", citations: [] };
      const [, , body = ""] = m;
      const quote = (body.split("\n").find((l) => l.trim().length > 0) ?? "").slice(0, 80);
      return { status: "answered", answer: `According to the document [1].`, citations: [{ id: 1, source: "S1", quote }] };
    }
    if (opts.prompt.includes("<conversation>")) return { query: opts.prompt.split("<latest>")[1]?.split("</latest>")[0] ?? "" };
    return { summary: "A test document.", keyPoints: ["point"], suggestedQuestions: ["What is this?"] };
  }
}
