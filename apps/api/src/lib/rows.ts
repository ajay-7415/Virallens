import { z } from "zod";

/**
 * Typed boundaries for rows coming out of node:sqlite.
 *
 * node:sqlite returns `Record<string, SQLOutputValue>`, so without a check a
 * schema drift or a corrupt JSON column flows through the app as the wrong
 * type and fails somewhere far away (or worse, renders). These helpers parse
 * every row with zod and throw CorruptRowError at the repo boundary instead.
 *
 * Privacy: the error names the row shape, the field paths and zod's issue
 * codes only. It never includes values, because rows hold document text,
 * quotes and answers, and errors end up in logs.
 */
export class CorruptRowError extends Error {
  override name = "CorruptRowError";
  constructor(
    public readonly what: string,
    issues: readonly z.core.$ZodIssue[] | string,
  ) {
    super(
      `Stored ${what} row failed validation: ` +
        (typeof issues === "string"
          ? issues
          : issues
              .slice(0, 5)
              .map((i) => `${i.path.join(".") || "(root)"}: ${i.code}`)
              .join("; ")),
    );
  }
}

/** Parse one row (or undefined, for `.get()` with no match). */
export function row<T>(schema: z.ZodType<T>, what: string, r: unknown): T {
  const p = schema.safeParse(r);
  if (!p.success) throw new CorruptRowError(what, p.error.issues);
  return p.data;
}

export function optionalRow<T>(schema: z.ZodType<T>, what: string, r: unknown): T | undefined {
  return r === undefined ? undefined : row(schema, what, r);
}

export function rows<T>(schema: z.ZodType<T>, what: string, rs: unknown[]): T[] {
  return rs.map((r) => row(schema, what, r));
}

/**
 * A zod schema for a TEXT column holding JSON: parses the string, then
 * validates the decoded value. Bad JSON and a wrong shape both surface as a
 * zod issue on that column, so `row()` reports them as CorruptRowError.
 */
export function jsonColumn<T extends z.ZodType>(inner: T) {
  return z
    .string()
    .transform((s, ctx): unknown => {
      try {
        return JSON.parse(s);
      } catch {
        ctx.addIssue({ code: "custom", message: "invalid JSON" });
        return z.NEVER;
      }
    })
    .pipe(inner);
}

/** SQLite has no boolean: 0/1 integers come back as numbers. */
export const sqlBool = z.union([z.literal(0), z.literal(1)]).transform((n) => n === 1);

/** BLOB columns come back as Uint8Array. */
export const sqlBlob = z.instanceof(Uint8Array);
