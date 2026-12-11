import crypto from "node:crypto";

export const newId = () => crypto.randomUUID();
export const now = () => Date.now();
export const sha256 = (data: string | Buffer) => crypto.createHash("sha256").update(data).digest("hex");
