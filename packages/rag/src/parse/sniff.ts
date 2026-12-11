import { fileKindFromName, type FileKind } from "@doc-chat/shared";

const PDF_MAGIC = [0x25, 0x50, 0x44, 0x46, 0x2d]; // "%PDF-"
const PDF_MAGIC_WITHIN = 1024; // readers accept leading junk before the header, within the first 1 KB
const ZIP_MAGIC = [0x50, 0x4b, 0x03, 0x04]; // "PK\x03\x04"

const startsAt = (bytes: Uint8Array, at: number, magic: number[]): boolean =>
  magic.every((b, i) => bytes[at + i] === b);

function isUtf8WithoutNul(bytes: Uint8Array): boolean {
  if (bytes.includes(0)) return false;
  try {
    // stream: a head cut in the middle of a multi-byte character is still valid UTF-8
    new TextDecoder("utf-8", { fatal: true }).decode(bytes, { stream: true });
    return true;
  } catch {
    return false;
  }
}

/** The file type from its first bytes. The name only picks between formats the bytes cannot tell apart. */
export function sniffKind(head: Uint8Array, fileName: string): FileKind | null {
  const window = head.subarray(0, PDF_MAGIC_WITHIN);
  for (let i = 0; i + PDF_MAGIC.length <= window.length; i++) if (startsAt(window, i, PDF_MAGIC)) return "pdf";

  const byName = fileKindFromName(fileName);
  // any zip passes this; the API checks for word/document.xml with checkDocxZip
  if (startsAt(head, 0, ZIP_MAGIC)) return byName === "docx" ? "docx" : null;
  if ((byName === "txt" || byName === "md") && isUtf8WithoutNul(head)) return byName;
  return null;
}
