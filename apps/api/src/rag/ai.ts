import { GoogleGenAI, ThinkingLevel } from "@google/genai";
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
  let s = 0;
  for (let i = 0; i < v.length; i++) s += v[i]! * v[i]!;
  const n = Math.sqrt(s) || 1;
  const out = new Float32Array(v.length);
  for (let i = 0; i < v.length; i++) out[i] = v[i]! / n;
  return out;
}

/** The provider refused for a reason retrying won't fix soon (quota exhausted, bad key). */
export class AIUnavailableError extends Error {
  constructor(public reason: "quota" | "auth", message: string) {
    super(message);
    this.name = "AIUnavailableError";
  }
}

const EMBED_BATCH = 64;
const MAX_ATTEMPTS = 5;

async function withRetry<T>(what: string, fn: () => Promise<T>): Promise<T> {
  for (let attempt = 1; ; attempt++) {
    try {
      return await fn();
    } catch (err) {
      const status = (err as { status?: number }).status;
      const msg = String((err as Error)?.message ?? "");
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
    return v!;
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
    return JSON.parse(text);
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
      v[Math.abs(h) % this.dim]! += 1;
    }
    return normalize(v);
  }

  async embedDocuments(items: { title: string; text: string }[]) {
    return items.map((it) => this.vec(it.text));
  }
  async embedQuery(text: string) {
    return this.vec(text);
  }
  async generateJson(opts: Parameters<AI["generateJson"]>[0]) {
    if (this.generateHandler) return this.generateHandler(opts);
    if (opts.prompt.includes("<question>")) {
      const m = opts.prompt.match(/<source_(\w+) id="S1"[^>]*>\n([\s\S]*?)\n<\/source_\1>/);
      if (!m) return { status: "not_found", answer: "I couldn't find this in your documents.", citations: [] };
      const quote = m[2]!.split("\n").find((l) => l.trim().length > 0)!.slice(0, 80);
      return { status: "answered", answer: `According to the document [1].`, citations: [{ id: 1, source: "S1", quote }] };
    }
    if (opts.prompt.includes("<conversation>")) return { query: opts.prompt.split("<latest>")[1]?.split("</latest>")[0] ?? "" };
    return { summary: "A test document.", keyPoints: ["point"], suggestedQuestions: ["What is this?"] };
  }
}
