import { LIMITS } from "@doc-chat/shared";
import { fromBufferPromise } from "yauzl";
import { ZipFile as ZipWriter } from "yazl";
import { CorruptFileError } from "./errors.js";

const CENTRAL_RECORD = 0x02014b50; // "PK\x01\x02"
const toBuffer = (bytes: Uint8Array): Buffer => Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength);

/**
 * Zip-bomb guard from the central directory alone: nothing is inflated. The sizes it checks are only declared;
 * `readDocxParts` holds the inflation to them.
 */
export async function checkDocxZip(bytes: Uint8Array): Promise<"ok" | "zip_bomb" | "corrupt"> {
  const { maxEntries, maxRatio, maxUncompressedBytes } = LIMITS.docx;
  try {
    const buffer = toBuffer(bytes);
    const zip = await fromBufferPromise(buffer, { lazyEntries: true });
    if (zip.entryCount > maxEntries) {
      zip.close();
      return "zip_bomb";
    }
    let total = 0;
    let hasDocument = false;
    for await (const entry of zip.eachEntry()) {
      const { compressedSize: packed, uncompressedSize: size } = entry;
      total += size;
      const ratio = packed > 0 ? size / packed : size > 0 ? Infinity : 0;
      if (total > maxUncompressedBytes || ratio > maxRatio) return "zip_bomb"; // leaving the loop closes the zip
      if (entry.fileName === "word/document.xml") hasDocument = true;
    }
    // yauzl reads exactly the end record's entry count; another record right after them is a listing other zip
    // readers would see and this check would not
    // yauzl's private cursor (typed as boolean in @types/yauzl); yauzl is pinned exactly and a test covers this check
    const cursor = (zip as unknown as { readEntryCursor: number }).readEntryCursor;
    if (cursor + 4 <= buffer.length && buffer.readUInt32LE(cursor) === CENTRAL_RECORD) return "corrupt";
    return hasDocument ? "ok" : "corrupt";
  } catch {
    return "corrupt";
  }
}

/**
 * The parts mammoth reads, at the paths `checkRelationships` holds them to; media is never read. mammoth reads a part
 * only when it is in the zip it is given, so it can never reach a part that was not checked.
 */
const MAMMOTH_PARTS = new Set([
  "[Content_Types].xml",
  "_rels/.rels",
  "word/document.xml",
  "word/_rels/document.xml.rels",
  "word/styles.xml",
  "word/numbering.xml",
  "word/footnotes.xml",
  "word/_rels/footnotes.xml.rels",
  "word/endnotes.xml",
  "word/_rels/endnotes.xml.rels",
]);

/**
 * Inflates only the parts mammoth reads, each held to its declared size (yauzl validateEntrySizes) and all of them
 * together to LIMITS.docx.maxUncompressedBytes; a stream is destroyed the moment either limit is passed.
 */
export async function readDocxParts(bytes: Uint8Array): Promise<Map<string, Buffer>> {
  const parts = new Map<string, Buffer>();
  let budget = LIMITS.docx.maxUncompressedBytes;
  try {
    const zip = await fromBufferPromise(toBuffer(bytes), { lazyEntries: true, validateEntrySizes: true });
    for await (const entry of zip.eachEntry()) {
      if (!MAMMOTH_PARTS.has(entry.fileName) || parts.has(entry.fileName)) continue;
      if (entry.uncompressedSize > budget) throw new Error("declared size over the budget");
      const chunks: Buffer[] = [];
      for await (const chunk of await zip.openReadStreamPromise(entry)) {
        budget -= (chunk as Buffer).length;
        if (budget < 0) throw new Error("inflated size over the budget"); // leaving the loop destroys the stream
        chunks.push(chunk as Buffer);
      }
      parts.set(entry.fileName, Buffer.concat(chunks));
    }
  } catch (cause) {
    throw new CorruptFileError("The DOCX could not be unpacked within its size limits.", { cause });
  }
  return parts;
}

/** A zip of the given parts, stored without compression, so its reader inflates nothing. */
export async function storedZip(parts: Map<string, Buffer>): Promise<Buffer> {
  const zip = new ZipWriter();
  const mtime = new Date("2026-01-01T00:00:00Z");
  for (const [name, data] of parts) zip.addBuffer(data, name, { compress: false, mtime });
  zip.end();
  const out: Buffer[] = [];
  for await (const chunk of zip.outputStream) out.push(chunk as Buffer);
  return Buffer.concat(out);
}
