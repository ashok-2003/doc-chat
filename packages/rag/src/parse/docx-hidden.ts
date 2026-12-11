import { DOMParser, onWarningStopParsing, XMLSerializer, type Element, type Node } from "@xmldom/xmldom";
import { CorruptFileError } from "./errors.js";

/** Transitional and strict WordprocessingML: mammoth reads both as "w:". Elements are matched by namespace. */
const W_NS = [
  "http://schemas.openxmlformats.org/wordprocessingml/2006/main",
  "http://purl.oclc.org/ooxml/wordprocessingml/main",
];
const OFF = new Set(["0", "false", "off"]);
const MIN_HALF_POINTS = 2; // under 1 pt, as in the PDF rule
const NO_BACKGROUND = /^(?:auto|ffffff|none|white)?$/iu;
const PT_PER_UNIT: Record<string, number> = { pt: 1, mm: 72 / 25.4, cm: 72 / 2.54, in: 72, pc: 12, pi: 12 };

type Props = { vanish?: boolean; halfPoints?: number; color?: string };
type Style = { basedOn: string | null; props: Props };

const isElement = (n: Node | null): n is Element => n?.nodeType === 1;
const isW = (n: Node | null, local: string): n is Element =>
  isElement(n) && W_NS.includes(n.namespaceURI ?? "") && n.localName === local;
const children = (el: Element): Element[] => Array.from(el.childNodes).filter(isElement);
const child = (el: Element | undefined, local: string): Element | undefined =>
  el ? children(el).find((c) => isW(c, local)) : undefined;
const wAttr = (el: Element | undefined, name: string): string | null => {
  for (const ns of W_NS) if (el?.hasAttributeNS(ns, name)) return el.getAttributeNS(ns, name);
  return null;
};
const elementsByName = (root: Element, local: string): Element[] =>
  W_NS.flatMap((ns) => Array.from(root.getElementsByTagNameNS(ns, local)));

function halfPoints(value: string | null): number | undefined {
  const m = value === null ? null : /^\s*(-?\d+(?:\.\d+)?)\s*(pt|mm|cm|in|pc|pi)?\s*$/u.exec(value);
  if (!m) return undefined;
  return m[2] ? Number(m[1]) * PT_PER_UNIT[m[2]]! * 2 : Number(m[1]);
}

/** Direct children of a w:rPr only: a w:rPrChange inside it holds formatting from before a tracked change. */
function readProps(rPr: Element | undefined): Props {
  const props: Props = {};
  const vanish = child(rPr, "vanish") ?? child(rPr, "specVanish");
  if (vanish) props.vanish = !OFF.has((wAttr(vanish, "val") ?? "true").toLowerCase());
  const size = halfPoints(wAttr(child(rPr, "sz"), "val"));
  if (size !== undefined) props.halfPoints = size;
  const color = wAttr(child(rPr, "color"), "val");
  if (color !== null) props.color = color;
  return props;
}

/**
 * Styles stack onto each other; hiding is a toggle in styles, so any style in the stack that hides counts (this errs
 * toward dropping), while size and colour come from the nearest level that sets them.
 */
const stack = (base: Props, over: Props): Props => ({
  vanish: Boolean(base.vanish) || Boolean(over.vanish),
  halfPoints: over.halfPoints ?? base.halfPoints,
  color: over.color ?? base.color,
});

function parse(xml: string): Element {
  if (/<!DOCTYPE/iu.test(xml)) throw new CorruptFileError("The DOCX contains a DOCTYPE, which Word never writes.");
  try {
    const root = new DOMParser({ onError: onWarningStopParsing }).parseFromString(
      xml.replace(/^\uFEFF/u, ""),
      "text/xml",
    ).documentElement;
    if (!root) throw new Error("no root element");
    return root;
  } catch (cause) {
    throw new CorruptFileError("The DOCX contains malformed XML.", { cause });
  }
}

/** Shading or highlight behind the run (run, paragraph, table cell, table or page), so white text there is visible. */
function onBackground(run: Element, rPr: Element | undefined): boolean {
  const filled = (el: Element | undefined): boolean => !NO_BACKGROUND.test(wAttr(el, "fill") ?? "");
  if (filled(child(rPr, "shd")) || !NO_BACKGROUND.test(wAttr(child(rPr, "highlight"), "val") ?? "")) return true;
  for (let n = run.parentNode; isElement(n); n = n.parentNode) {
    if (isW(n, "p") && filled(child(child(n, "pPr"), "shd"))) return true;
    if (isW(n, "tc") && filled(child(child(n, "tcPr"), "shd"))) return true;
    if (isW(n, "tbl") && filled(child(child(n, "tblPr"), "shd"))) return true;
    if (isW(n, "document") && !NO_BACKGROUND.test(wAttr(child(n, "background"), "color") ?? "")) return true;
  }
  return false;
}

/**
 * Returns a filter for one WordprocessingML part: it removes runs that Word does not show (w:vanish, w:specVanish,
 * under 1 pt), directly or through styles, and reports visible white text not on a shaded background.
 */
export function createRunFilter(stylesXml?: string): (xml: string) => { xml: string; white: boolean } {
  const styles = new Map<string, Style>();
  let defaults: Props = {};
  let defaultParagraphStyle: string | null = null;
  if (stylesXml) {
    const root = parse(stylesXml);
    defaults = readProps(child(child(child(root, "docDefaults"), "rPrDefault"), "rPr"));
    for (const style of elementsByName(root, "style")) {
      const id = wAttr(style, "styleId");
      if (id === null) continue;
      styles.set(id, { basedOn: wAttr(child(style, "basedOn"), "val"), props: readProps(child(style, "rPr")) });
      const isDefault = !OFF.has((wAttr(style, "default") ?? "0").toLowerCase());
      if (wAttr(style, "type") === "paragraph" && isDefault) defaultParagraphStyle = id;
    }
  }
  const styleProps = (id: string | null, seen = new Set<string>()): Props => {
    const style = id === null ? undefined : styles.get(id);
    if (!style || seen.has(id!)) return {};
    seen.add(id!);
    return stack(styleProps(style.basedOn, seen), style.props);
  };

  return (xml) => {
    const root = parse(xml);
    let white = false;
    for (const run of elementsByName(root, "r")) {
      const rPr = child(run, "rPr");
      let paragraph: Node | null = run.parentNode;
      while (paragraph && !isW(paragraph, "p")) paragraph = paragraph.parentNode;
      const paragraphStyle = isW(paragraph, "p")
        ? (wAttr(child(child(paragraph, "pPr"), "pStyle"), "val") ?? defaultParagraphStyle)
        : null;
      const inherited = stack(
        stack(defaults, styleProps(paragraphStyle)),
        styleProps(wAttr(child(rPr, "rStyle"), "val")),
      );
      const direct = readProps(rPr);
      const vanish = direct.vanish ?? inherited.vanish;
      const size = direct.halfPoints ?? inherited.halfPoints;
      if (vanish || (size !== undefined && size < MIN_HALF_POINTS)) {
        run.parentNode?.removeChild(run);
        continue;
      }
      const color = direct.color ?? inherited.color;
      const hasText = elementsByName(run, "t").some((t) => (t.textContent ?? "").trim() !== "");
      if (hasText && /^ffffff$/iu.test(color ?? "") && !onBackground(run, rPr)) white = true;
    }
    return { xml: new XMLSerializer().serializeToString(root), white };
  };
}
