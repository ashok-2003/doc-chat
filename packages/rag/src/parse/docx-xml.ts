import { DOMParser, onWarningStopParsing, type Element, type Node } from "@xmldom/xmldom";
import { CorruptFileError } from "./errors.js";

/** Deeper element nesting is rejected: Word never writes it, and recursive readers (mammoth among them) overflow. */
export const MAX_XML_DEPTH = 256;

const isElement = (n: Node | null): n is Element => n?.nodeType === 1;
const nextElement = (n: Node | null): Element | null => {
  while (n && !isElement(n)) n = n.nextSibling;
  return n;
};

/** True when elements nest deeper than MAX_XML_DEPTH (the root is level 1), walked without recursion. */
function tooDeep(root: Element): boolean {
  let node: Element = root;
  let depth = 1;
  for (;;) {
    const down = nextElement(node.firstChild);
    if (down) {
      node = down;
      if (++depth > MAX_XML_DEPTH) return true;
      continue;
    }
    for (;;) {
      if (node === root) return false;
      const across = nextElement(node.nextSibling);
      if (across) {
        node = across;
        break;
      }
      node = node.parentNode as Element;
      depth--;
    }
  }
}

/** Parses one package part; a DOCTYPE, malformed XML or nesting past MAX_XML_DEPTH makes the file corrupt. */
export function parseXml(xml: string): Element {
  if (/<!DOCTYPE/iu.test(xml)) throw new CorruptFileError("The DOCX contains a DOCTYPE, which Word never writes.");
  let root: Element | null;
  try {
    root = new DOMParser({ onError: onWarningStopParsing }).parseFromString(
      xml.replace(/^\uFEFF/u, ""),
      "text/xml",
    ).documentElement;
  } catch (cause) {
    throw new CorruptFileError("The DOCX contains malformed XML.", { cause });
  }
  if (!root) throw new CorruptFileError("The DOCX contains malformed XML.");
  if (tooDeep(root)) throw new CorruptFileError(`The DOCX nests elements more than ${MAX_XML_DEPTH} levels deep.`);
  return root;
}
