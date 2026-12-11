import path from "node:path";
import { z } from "zod";

const Env = z.object({
  NODE_ENV: z.enum(["development", "production", "test"]).default("development"),
  API_PORT: z.coerce.number().int().default(4000),
  DATA_DIR: z.string().default(path.resolve(import.meta.dirname, "../../../data")),
  MAX_UPLOAD_MB: z.coerce.number().positive().default(25),
  GEMINI_API_KEY: z.string().default(""),
  GEMINI_CHAT_MODEL: z.string().default("gemini-3.8-flash"),
  GEMINI_FAST_MODEL: z.string().default("gemini-3.5-flash-lite"),
  GEMINI_EMBED_MODEL: z.string().default("gemini-embedding-2"),
  EMBED_DIM: z.coerce.number().int().default(768),
  /** Memory budget for cached per-user vectors (LRU by bytes). */
  VECTOR_CACHE_MB: z.coerce.number().min(0).default(512),
  /** "gemini" in real use; "fake" gives deterministic offline providers for tests. */
  AI_PROVIDER: z.enum(["gemini", "fake"]).default("gemini"),
});

export type Config = z.infer<typeof Env>;

export function loadConfig(overrides: Partial<Record<keyof Config, string>> = {}): Config {
  const parsed = Env.safeParse({ ...process.env, ...overrides });
  if (!parsed.success) {
    throw new Error(`Invalid environment: ${parsed.error.message}`);
  }
  const cfg = parsed.data;
  if (cfg.AI_PROVIDER === "gemini" && !cfg.GEMINI_API_KEY) {
    throw new Error("GEMINI_API_KEY is not set. Copy .env.example to .env and add your key.");
  }
  return { ...cfg, DATA_DIR: path.resolve(cfg.DATA_DIR) };
}
