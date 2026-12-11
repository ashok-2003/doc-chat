import { readFile } from "node:fs/promises";
import { extname } from "node:path";
import mammoth from "mammoth";
import { extractText, getDocumentProxy } from "unpdf";

/**
 * Text of one corpus file as a parser sees it: one string per page for a PDF (text layer only),
 * a single string for DOCX (mammoth raw text) and Markdown/plain text (the file itself).
 */
export async function corpusText(path: string): Promise<{ pages: string[] | null; all: string }> {
  const bytes = await readFile(path);
  const ext = extname(path).toLowerCase();
  if (ext === ".pdf") {
    const pdf = await getDocumentProxy(new Uint8Array(bytes));
    const { text } = await extractText(pdf, { mergePages: false });
    await pdf.loadingTask.destroy();
    return { pages: text, all: text.join("\n") };
  }
  if (ext === ".docx") {
    const { value } = await mammoth.extractRawText({ buffer: bytes });
    return { pages: null, all: value };
  }
  if (ext === ".md" || ext === ".txt") {
    return { pages: null, all: bytes.toString("utf8") };
  }
  throw new Error(`no extractor for ${path}`);
}

export async function pdfPageCount(path: string): Promise<number> {
  const pdf = await getDocumentProxy(new Uint8Array(await readFile(path)));
  const n = pdf.numPages;
  await pdf.loadingTask.destroy();
  return n;
}

/** Match form for evidence checks: NFKC, whitespace collapsed. Deliberately no case or punctuation folding. */
export function collapse(s: string): string {
  return s.normalize("NFKC").replace(/\s+/g, " ").trim();
}
