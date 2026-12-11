import { ERROR_MESSAGES, type ErrorCode } from "./errors.js";
import { LIMITS } from "./limits.js";

export type FileKind = "pdf" | "docx" | "txt" | "md";

const KINDS: readonly FileKind[] = ["pdf", "docx", "txt", "md"];

export function fileKindFromName(name: string): FileKind | null {
  const dot = name.lastIndexOf(".");
  if (dot < 0) return null;
  const ext = name.slice(dot + 1).toLowerCase();
  return KINDS.find((k) => k === ext) ?? null;
}

export function checkFileClientSide(
  f: { name: string; size: number },
  usage: { documents: number; bytes: number },
): { ok: true; kind: FileKind } | { ok: false; code: ErrorCode; message: string } {
  const fail = (code: ErrorCode) => ({ ok: false as const, code, message: ERROR_MESSAGES[code] });
  const kind = fileKindFromName(f.name);
  if (!kind) return fail("unsupported_type");
  if (f.size > LIMITS.file.maxBytes) return fail("file_too_large");
  if (usage.documents >= LIMITS.user.maxDocuments) return fail("quota_documents");
  if (usage.bytes + f.size > LIMITS.user.maxTotalBytes) return fail("quota_storage");
  return { ok: true, kind };
}
