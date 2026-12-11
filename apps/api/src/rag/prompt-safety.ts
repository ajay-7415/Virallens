import crypto from "node:crypto";

/**
 * Per-request random tag for delimiting untrusted text. A document can't
 * close a delimiter it can't predict, so it can't "break out" of the source block.
 */
export const nonce = () => crypto.randomBytes(6).toString("hex");

/** Remove anything that looks like our own delimiter syntax from untrusted text. */
export const neutralize = (text: string) => text.replace(/<\/?\s*(source|doc|question|conversation|latest|item|claim|quote)[^>]*>/gi, "");
