/**
 * Nested XML tree builder for v2 PHI JSON rows (§4.6):
 * `<span kind="editorial">` -> `<span kind="servius-auctus">` ->
 * `<span rend="smallcaps">` -> other `<span rend="...">` -> plain text / `<gap/>` / `<br/>`.
 */

import type { ProcessedWorkContentNodeType } from "@/common/library/library_types";
import type { PhiFontCode } from "@/common/library/phi/phi_config";
import type { TextRun } from "@/common/library/phi/phi_runs";
import { XmlNode, type XmlChild } from "@/common/xml/xml_node";

type ContentXmlChild = XmlChild<ProcessedWorkContentNodeType>;

const WORD_CHAR_RE = /[\p{L}\p{N}]/u;

function fontCodeToRend(code: PhiFontCode): string {
  switch (code) {
    case 7:
      return "smallcaps";
    case 1:
      return "bold";
    case 3:
      return "italic";
    case "overline":
      return "overline";
  }
}

function wrapFonts(
  text: string,
  fonts: readonly PhiFontCode[]
): ContentXmlChild {
  let node: ContentXmlChild = text;
  // Nest from outermost to innermost so `smallcaps` sits on its own `<span>`
  // with exact `rend="smallcaps"` (required by `corpus_library_utils.ts`).
  const ordered = [...fonts].sort((a, b) => {
    if (a === 7) return 1;
    if (b === 7) return -1;
    return String(a).localeCompare(String(b));
  });
  for (let i = ordered.length - 1; i >= 0; i--) {
    node = new XmlNode<ProcessedWorkContentNodeType>(
      "span",
      [["rend", fontCodeToRend(ordered[i])]],
      [node]
    );
  }
  return node;
}

function pushCoalesced(
  children: ContentXmlChild[],
  child: ContentXmlChild
): void {
  if (typeof child === "string" && children.length > 0) {
    const prev = children[children.length - 1];
    if (typeof prev === "string") {
      children[children.length - 1] = prev + child;
      return;
    }
  }
  children.push(child);
}

function fontsEqual(
  a: readonly PhiFontCode[],
  b: readonly PhiFontCode[]
): boolean {
  if (a.length !== b.length) {
    return false;
  }
  return a.every((code, idx) => code === b[idx]);
}

function coalesceRuns(runs: readonly TextRun[]): TextRun[] {
  const out: TextRun[] = [];
  for (const run of runs) {
    const prev = out[out.length - 1];
    if (
      prev !== undefined &&
      !prev.isGap &&
      !prev.isBr &&
      !run.isGap &&
      !run.isBr &&
      prev.editorial === run.editorial &&
      prev.serviusAuctus === run.serviusAuctus &&
      fontsEqual(prev.fonts, run.fonts)
    ) {
      prev.text += run.text;
    } else {
      out.push({ ...run, fonts: [...run.fonts] });
    }
  }
  return out;
}

function emitFontRuns(runs: readonly TextRun[]): ContentXmlChild[] {
  const children: ContentXmlChild[] = [];
  for (const run of runs) {
    if (run.isGap) {
      children.push(new XmlNode<ProcessedWorkContentNodeType>("gap", [], []));
      continue;
    }
    if (run.isBr) {
      children.push(new XmlNode<ProcessedWorkContentNodeType>("br", [], []));
      continue;
    }
    if (run.text.length === 0) {
      continue;
    }
    if (run.fonts.length === 0) {
      pushCoalesced(children, run.text);
    } else {
      pushCoalesced(children, wrapFonts(run.text, run.fonts));
    }
  }
  return children;
}

function emitInnerRuns(runs: readonly TextRun[]): ContentXmlChild[] {
  // Group adjacent runs sharing `smallcaps` (7) inside one outer
  // `<span rend="smallcaps">` so `[overline, 7]` + `[7]` (e.g. `v` + `. dc;`)
  // avoids spurious `needsWordBreak` spaces before punctuation while still
  // uppercasing the entire subtree in `corpus_library_utils.ts`.
  const children: ContentXmlChild[] = [];
  let i = 0;
  while (i < runs.length) {
    if (!runs[i].isGap && runs[i].fonts.includes(7)) {
      const group: TextRun[] = [];
      while (i < runs.length && !runs[i].isGap && runs[i].fonts.includes(7)) {
        group.push({
          ...runs[i],
          fonts: runs[i].fonts.filter((f) => f !== 7),
        });
        i++;
      }
      const inner = emitFontRuns(group);
      if (inner.length > 0) {
        children.push(
          new XmlNode<ProcessedWorkContentNodeType>(
            "span",
            [["rend", "smallcaps"]],
            inner
          )
        );
      }
    } else {
      const group: TextRun[] = [];
      while (i < runs.length && (runs[i].isGap || !runs[i].fonts.includes(7))) {
        group.push(runs[i]);
        i++;
      }
      for (const child of emitFontRuns(group)) {
        pushCoalesced(children, child);
      }
    }
  }
  return children;
}

function emitServiusLayer(runs: readonly TextRun[]): ContentXmlChild[] {
  const children: ContentXmlChild[] = [];
  let i = 0;
  while (i < runs.length) {
    if (runs[i].serviusAuctus) {
      const group: TextRun[] = [];
      while (i < runs.length && runs[i].serviusAuctus) {
        group.push(runs[i]);
        i++;
      }
      const inner = emitInnerRuns(group);
      if (inner.length > 0) {
        children.push(
          new XmlNode<ProcessedWorkContentNodeType>(
            "span",
            [["kind", "servius-auctus"]],
            inner
          )
        );
      }
    } else {
      const group: TextRun[] = [];
      while (i < runs.length && !runs[i].serviusAuctus) {
        group.push(runs[i]);
        i++;
      }
      for (const child of emitInnerRuns(group)) {
        pushCoalesced(children, child);
      }
    }
  }
  return children;
}

function needsEditorialSeamSpace(left: TextRun, right: TextRun): boolean {
  if (left.isGap || right.isGap) {
    return false;
  }
  if (left.text.length === 0 || right.text.length === 0) {
    return false;
  }
  const lastChar = left.text[left.text.length - 1];
  const firstChar = right.text[0];
  return WORD_CHAR_RE.test(lastChar) && WORD_CHAR_RE.test(firstChar);
}

function inlineNodeText(node: ContentXmlChild): string {
  if (typeof node === "string") {
    return node;
  }
  if (node.name === "br" || node.name === "gap") {
    return "";
  }
  return node.children.map(inlineNodeText).join("");
}

function endsWithMarker(node: ContentXmlChild): boolean {
  if (typeof node === "string") {
    return false;
  }
  if (node.name === "br" || node.name === "gap") {
    return true;
  }
  for (let i = node.children.length - 1; i >= 0; i--) {
    const child = node.children[i];
    if (typeof child === "string" && child.length === 0) {
      continue;
    }
    return endsWithMarker(child);
  }
  return false;
}

function isFlushEligibleNode(
  node: ContentXmlChild
): node is XmlNode<ProcessedWorkContentNodeType> {
  return (
    node instanceof XmlNode &&
    node.name !== "br" &&
    node.name !== "gap" &&
    node.getAttr("kind") !== "editorial"
  );
}

/**
 * Marks adjacent inline element siblings that meet with no whitespace at their
 * boundary (`join="1"`). Unlike TEI XML (where whitespace between sibling tags
 * like `</choice><choice>` is omitted), PHI JSON preserves all source spaces
 * explicitly, so two touching styled spans (e.g. `qvid|ve` across smallcaps
 * and `{43}` Servius Auctus, or hyphen-joined `ve|nabvla`) are always flush
 * and must not receive a synthetic word-break space in reader or corpus.
 */
function markFlushSeams(node: XmlNode<ProcessedWorkContentNodeType>): void {
  for (let i = 0; i < node.children.length; i++) {
    const child = node.children[i];
    if (!(child instanceof XmlNode)) {
      continue;
    }
    if (i > 0 && isFlushEligibleNode(child)) {
      const prev = node.children[i - 1];
      if (isFlushEligibleNode(prev) && !endsWithMarker(prev)) {
        const before = inlineNodeText(prev);
        const after = inlineNodeText(child);
        if (
          before.trim().length > 0 &&
          after.trim().length > 0 &&
          !/\s$/.test(before) &&
          !/^\s/.test(after) &&
          child.getAttr("join") === undefined
        ) {
          child.attrs.push(["join", "1"]);
        }
      }
    }
    markFlushSeams(child);
  }
}

/**
 * Builds a nested XML tree outside -> inside (§4.6):
 * `<span kind="editorial">` -> `<span kind="servius-auctus">` -> `<span rend="...">` -> string / `<gap/>`.
 */
export function buildRowNode(
  rawRuns: readonly TextRun[],
  tag: ProcessedWorkContentNodeType
): XmlNode<ProcessedWorkContentNodeType> {
  const runs = coalesceRuns(rawRuns);
  const children: ContentXmlChild[] = [];
  let i = 0;
  let prevGroupLastRun: TextRun | undefined = undefined;
  while (i < runs.length) {
    const isEd = runs[i].editorial;
    const group: TextRun[] = [];
    while (i < runs.length && runs[i].editorial === isEd) {
      group.push(runs[i]);
      i++;
    }
    if (
      prevGroupLastRun !== undefined &&
      prevGroupLastRun.editorial !== isEd &&
      needsEditorialSeamSpace(prevGroupLastRun, group[0])
    ) {
      pushCoalesced(children, " ");
    }
    if (isEd) {
      const inner = emitServiusLayer(group);
      if (inner.length > 0) {
        children.push(
          new XmlNode<ProcessedWorkContentNodeType>(
            "span",
            [["kind", "editorial"]],
            inner
          )
        );
      }
    } else {
      for (const child of emitServiusLayer(group)) {
        pushCoalesced(children, child);
      }
    }
    prevGroupLastRun = group[group.length - 1];
  }
  const root = new XmlNode<ProcessedWorkContentNodeType>(tag, [], children);
  markFlushSeams(root);
  return root;
}
