import { createHash } from "node:crypto";

export function buildPrefix(docTitle: string, headingPath: string[], caption: string | null): string {
  return [docTitle, ...headingPath, caption ?? ""].filter((s) => s.length > 0).join(" › ");
}

export function chunkHash(prefix: string, content: string): string {
  return createHash("sha256").update(`${prefix}\n${content}`).digest("hex");
}
