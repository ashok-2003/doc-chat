import { XMLSerializer, type Element, type Node } from "@xmldom/xmldom";
import { parseXml } from "./docx-xml.js";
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
const MAX_STYLE_CHAIN = 256; // basedOn levels; Word documents use a handful

type Props = { vanish?: boolean; halfPoints?: number; color?: string };
type Style = { basedOn: string | null; props: Props };
type Resolved = { props: Props; length: number };
/** What a run inherits from its ancestors: the nearest paragraph, and whether anything above it is shaded. */
type Context = { paragraph: Element | null; shaded: boolean };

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

const filled = (el: Element | undefined): boolean => !NO_BACKGROUND.test(wAttr(el, "fill") ?? "");

/** Shading on this element itself (paragraph, table cell, table or page background) that white text would show on. */
function ownShading(el: Element): boolean {
  if (isW(el, "p")) return filled(child(child(el, "pPr"), "shd"));
  if (isW(el, "tc")) return filled(child(child(el, "tcPr"), "shd"));
  if (isW(el, "tbl")) return filled(child(child(el, "tblPr"), "shd"));
  if (isW(el, "document")) return !NO_BACKGROUND.test(wAttr(child(el, "background"), "color") ?? "");
  return false;
}

/** Run-level shading or highlight. */
const runShaded = (rPr: Element | undefined): boolean =>
  filled(child(rPr, "shd")) || !NO_BACKGROUND.test(wAttr(child(rPr, "highlight"), "val") ?? "");

/**
 * Returns a filter for one WordprocessingML part: it removes runs that Word does not show (w:vanish, w:specVanish,
 * under 1 pt), directly or through styles, and reports visible white text not on a shaded background.
 */
export function createRunFilter(stylesXml?: string): (xml: string) => { xml: string; white: boolean } {
  const styles = new Map<string, Style>();
  let defaults: Props = {};
  let defaultParagraphStyle: string | null = null;
  if (stylesXml) {
    const root = parseXml(stylesXml);
    defaults = readProps(child(child(child(root, "docDefaults"), "rPrDefault"), "rPr"));
    for (const style of elementsByName(root, "style")) {
      const id = wAttr(style, "styleId");
      if (id === null) continue;
      const basedOn = wAttr(child(style, "basedOn"), "val");
      styles.set(id, { basedOn: basedOn === id ? null : basedOn, props: readProps(child(style, "rPr")) });
      const isDefault = !OFF.has((wAttr(style, "default") ?? "0").toLowerCase());
      if (wAttr(style, "type") === "paragraph" && isDefault) defaultParagraphStyle = id;
    }
  }

  // each style is resolved once: walk up to the first resolved (or root) style, then fold back down
  const resolved = new Map<string, Resolved>();
  const styleProps = (id: string | null): Props => {
    if (id === null || !styles.has(id)) return {};
    const pending: string[] = [];
    const onPath = new Set<string>();
    let at: string | null = id;
    while (at !== null && styles.has(at) && !resolved.has(at)) {
      if (onPath.has(at)) throw new CorruptFileError("The DOCX has styles based on each other in a loop.");
      if (pending.length >= MAX_STYLE_CHAIN) throw new CorruptFileError("The DOCX has an overlong style chain.");
      onPath.add(at);
      pending.push(at);
      at = styles.get(at)!.basedOn;
    }
    let base: Resolved = (at !== null && resolved.get(at)) || { props: {}, length: 0 };
    for (const sid of pending.reverse()) {
      base = { props: stack(base.props, styles.get(sid)!.props), length: base.length + 1 };
      if (base.length > MAX_STYLE_CHAIN) throw new CorruptFileError("The DOCX has an overlong style chain.");
      resolved.set(sid, base);
    }
    return resolved.get(id)!.props;
  };

  return (xml) => {
    const root = parseXml(xml);
    // each ancestor's context is computed once, so a run never walks further than the nearest known ancestor
    const contexts = new Map<Node, Context>();
    const contextOf = (start: Node | null): Context => {
      const path: Element[] = [];
      let n = start;
      while (isElement(n) && !contexts.has(n)) {
        path.push(n);
        n = n.parentNode;
      }
      let context = (isElement(n) && contexts.get(n)) || { paragraph: null, shaded: false };
      for (const el of path.reverse()) {
        context = { paragraph: isW(el, "p") ? el : context.paragraph, shaded: context.shaded || ownShading(el) };
        contexts.set(el, context);
      }
      return context;
    };

    // decide on every run while the tree is whole, then remove the hidden ones
    const hidden: Element[] = [];
    let white = false;
    for (const run of elementsByName(root, "r")) {
      const rPr = child(run, "rPr");
      const { paragraph, shaded } = contextOf(run.parentNode);
      const paragraphStyle = paragraph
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
        hidden.push(run);
        continue;
      }
      const color = direct.color ?? inherited.color;
      const hasText = children(run).some((c) => isW(c, "t") && (c.textContent ?? "").trim() !== "");
      if (hasText && /^ffffff$/iu.test(color ?? "") && !shaded && !runShaded(rPr)) white = true;
    }
    for (const run of hidden) run.parentNode?.removeChild(run);
    return { xml: new XMLSerializer().serializeToString(root), white };
  };
}
