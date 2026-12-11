import type { Config } from "./config.js";
import type { DB } from "./db.js";
import type { IngestQueue } from "./ingest/pipeline.js";
import type { AI } from "./rag/ai.js";

export interface Ctx {
  cfg: Config;
  db: DB;
  ai: AI;
  queue: IngestQueue;
}
