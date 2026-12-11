import type { Element } from "@xmldom/xmldom";
import { parseXml } from "./docx-xml.js";
import { CorruptFileError } from "./errors.js";

const RELATIONSHIPS_NS = "http://schemas.openxmlformats.org/package/2006/relationships";
/** Transitional and strict relationship types; mammoth looks only for the first, Word for both. */
const TYPE_PREFIXES = [
  "http://schemas.openxmlformats.org/officeDocument/2006/relationships/",
  "http://purl.oclc.org/ooxml/officeDocument/relationships/",
];
/** Parts of the main document that mammoth reads, each only from its default path word/<name>.xml. */
const DOCUMENT_PARTS = ["styles", "numbering", "footnotes", "endnotes", "comments"];

type Relationship = { name: string; target: string | null };

/** The relationships of one .rels part whose type ends in a name we check, with targets resolved from `base`. */
function relationships(xml: string, base: string): Relationship[] {
  const root = parseXml(xml);
  const out: Relationship[] = [];
  for (let n = root.firstChild; n; n = n.nextSibling) {
    if (n.nodeType !== 1) continue;
    const el = n as Element;
    if (el.namespaceURI !== RELATIONSHIPS_NS || el.localName !== "Relationship") continue;
    const type = el.getAttribute("Type") ?? "";
    const prefix = TYPE_PREFIXES.find((p) => type.startsWith(p));
    if (!prefix) continue;
    const external = el.getAttribute("TargetMode") === "External";
    const target = el.getAttribute("Target");
    out.push({ name: type.slice(prefix.length), target: external || target === null ? null : resolve(base, target) });
  }
  return out;
}

/** A part name from a relative or absolute target, lower-cased (part names compare case-insensitively); null if it climbs above the root. */
function resolve(base: string, target: string): string | null {
  const segments: string[] = [];
  for (const segment of (target.startsWith("/") ? target : base + target).split("/")) {
    if (segment === "" || segment === ".") continue;
    if (segment === "..") {
      if (segments.pop() === undefined) return null;
      continue;
    }
    segments.push(segment);
  }
  return segments.join("/").toLowerCase();
}

/**
 * The parts Word shows must be the parts mammoth reads: the main document is word/document.xml and its styles,
 * numbering, notes and comments sit at their default paths. Anything else is treated as a corrupt file.
 */
export function checkRelationships(packageRels: string | undefined, documentRels: string | undefined): void {
  if (packageRels === undefined) throw new CorruptFileError("The DOCX has no package relationships.");
  const main = relationships(packageRels, "").filter((r) => r.name === "officeDocument");
  if (main.length === 0 || main.some((r) => r.target !== "word/document.xml")) {
    throw new CorruptFileError("The DOCX main document is not word/document.xml.");
  }
  if (documentRels === undefined) return;
  for (const r of relationships(documentRels, "word/")) {
    if (DOCUMENT_PARTS.includes(r.name) && r.target !== `word/${r.name}.xml`) {
      throw new CorruptFileError(`The DOCX keeps its ${r.name} outside word/${r.name}.xml.`);
    }
  }
}
