import {
  getAttr,
  isElement,
  isText,
  textOf,
  type HtmlElement,
  type HtmlNode,
} from "@/scripts/thelatinlibrary/converters/html";
import {
  checkNoTextLost,
  fail,
  readPageContent,
  type PageConversion,
} from "@/scripts/thelatinlibrary/converters/page";

/**
 * Converter for TheLatinLibrary verse pages (and individual poems sliced from
 * composite verse pages like `appvergcomp.html`).
 *
 * Supports three line-numbering layouts:
 * - `"sequential"` (default): lines split on `<br>`, numbered `1..N`.
 * - `"inline_brackets"`: Manilius Book 1 (`<font size=-1>[22]</FONT>`), where
 *   inline bracketed line numbers (including transposition markers such as
 *   `[724]`, `[845]`, `[840]`) are stripped and treated as authoritative line
 *   IDs; asterisk-only lacuna paragraphs receive a suffixed id (`<prev>a`) so
 *   canonical line numbering stays aligned.
 * - `"marginal_font"`: Manilius Books 2–5 (`<font size=2>10</FONT>`, `4a`,
 *   `278a`, `709a`, `30`, `709b`), where trailing `<font>` marginal line
 *   numbers are authoritative (handling Housman's transpositions and
 *   `a`/`b`-suffixed lines) and unmarked lines increment from the preceding
 *   line's numeric base.
 */

export type VerseLineNumberingMode =
  | "sequential"
  | "inline_brackets"
  | "marginal_font";

export interface VersePageOptions {
  /** Book number to prepend to row ids (`[String(book), lineId]`). */
  book?: number;
  /** Label used in error messages (defaults to `"Book <n>"` or `"Page"`). */
  label?: string;
  /** How line numbers are extracted or assigned. */
  lineNumbering?: VerseLineNumberingMode;
  /**
   * Optional bold heading text (e.g. `"AETNA"`, `"DE ROSIS NASCENTIBVS"`) to
   * slice a single poem out of a composite page such as `appvergcomp.html`.
   */
  sectionHeading?: string;
  /**
   * Optional 1-based physical-line-index -> lineId overrides for resumption
   * points where the source omits a transposition marker (e.g. Manilius 1
   * lines 721 and 726 after transposed 724–725).
   */
  lineIdOverrides?: Readonly<Record<number, string>>;
}

interface ParsedLine {
  text: string;
  marker?: string;
  markerTokens: number;
  isLacunaOnly: boolean;
}

const MARGINAL_LINE_NUMBER = /^(\d+)([a-z]?)$/;
const INLINE_BRACKET_MARKER = /^\[\d+\]$/;
const LACUNA_ONLY = /^[\s*]+$/;

function normalizeWs(s: string): string {
  return s
    .replace(/\u00a0/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

/** Whether `p` is a standalone bold heading paragraph (e.g. `<p><b>AETNA</b></p>`). */
function standaloneBoldHeading(p: HtmlElement): string | undefined {
  let boldEl: HtmlElement | undefined;
  for (const child of p.childNodes) {
    if (isText(child)) {
      if (normalizeWs(child.value).length > 0) return undefined;
      continue;
    }
    if (isElement(child)) {
      if (child.tagName === "br") continue;
      if (
        (child.tagName === "b" || child.tagName === "strong") &&
        boldEl === undefined
      ) {
        boldEl = child;
        continue;
      }
      return undefined;
    }
  }
  if (boldEl === undefined) return undefined;
  const heading = normalizeWs(textOf(boldEl));
  return heading.length > 0 ? heading : undefined;
}

/**
 * Slices paragraphs following `<p><b>sectionHeading</b></p>` up to the next
 * standalone bold heading (or end of page).
 */
function sliceSectionParagraphs(
  paragraphs: readonly HtmlElement[],
  sectionHeading: string,
  label: string
): HtmlElement[] {
  const target = normalizeWs(sectionHeading);
  let startIdx = -1;
  for (let i = 0; i < paragraphs.length; i++) {
    if (standaloneBoldHeading(paragraphs[i]) === target) {
      startIdx = i + 1;
      break;
    }
  }
  if (startIdx < 0) {
    fail(`${label}: section heading '${sectionHeading}' not found.`);
  }
  const sliced: HtmlElement[] = [];
  for (let i = startIdx; i < paragraphs.length; i++) {
    if (standaloneBoldHeading(paragraphs[i]) !== undefined) {
      break;
    }
    sliced.push(paragraphs[i]);
  }
  if (sliced.length === 0) {
    fail(`${label}: section '${sectionHeading}' has no content paragraphs.`);
  }
  return sliced;
}

/**
 * Splits a `<p>` element's child nodes on `<br>` boundaries into logical verse
 * lines, stripping `<font>` line markers according to `mode`.
 */
function splitParagraphIntoLines(
  p: HtmlElement,
  mode: VerseLineNumberingMode,
  label: string
): ParsedLine[] {
  const segments: HtmlNode[][] = [[]];
  for (const child of p.childNodes) {
    if (isElement(child) && child.tagName === "br") {
      segments.push([]);
    } else {
      segments[segments.length - 1].push(child);
    }
  }

  const lines: ParsedLine[] = [];
  for (const seg of segments) {
    let rawText = "";
    let marker: string | undefined;
    let markerTokens = 0;

    for (const node of seg) {
      if (isElement(node) && node.tagName === "font") {
        const fontText = normalizeWs(textOf(node));
        const sizeAttr = getAttr(node, "size")?.trim();
        if (
          mode === "inline_brackets" &&
          INLINE_BRACKET_MARKER.test(fontText)
        ) {
          if (marker !== undefined) {
            fail(
              `${label}: multiple inline markers on one line ('${marker}', '${fontText}').`
            );
          }
          marker = fontText.slice(1, -1);
          markerTokens += 1;
          continue;
        }
        if (
          mode === "marginal_font" &&
          (sizeAttr === "2" || sizeAttr === "-1") &&
          MARGINAL_LINE_NUMBER.test(fontText)
        ) {
          if (marker !== undefined) {
            fail(
              `${label}: multiple marginal markers on one line ('${marker}', '${fontText}').`
            );
          }
          marker = fontText;
          markerTokens += 1;
          continue;
        }
        rawText += textOf(node);
        continue;
      }
      rawText += isText(node) ? node.value : textOf(node);
    }

    const text = normalizeWs(rawText);
    if (text.length === 0) {
      if (marker !== undefined) {
        fail(`${label}: marginal marker '${marker}' on an empty line.`);
      }
      continue;
    }
    lines.push({
      text,
      marker,
      markerTokens,
      isLacunaOnly: LACUNA_ONLY.test(text),
    });
  }
  return lines;
}

export function convertVersePage(
  html: string,
  options: VersePageOptions = {}
): PageConversion {
  const {
    book,
    lineNumbering = "sequential",
    sectionHeading,
    lineIdOverrides,
  } = options;
  const label =
    options.label ??
    sectionHeading ??
    (book !== undefined ? `Book ${book}` : "Page");

  const content = readPageContent(html, label);
  if (content.nav !== undefined) {
    fail(`${label}: unexpected internal_navigation block.`);
  }
  if (content.headings.length > 0) {
    fail(`${label}: unexpected heading(s): ${content.headings.join(", ")}`);
  }

  const paragraphs =
    sectionHeading !== undefined
      ? sliceSectionParagraphs(content.paragraphs, sectionHeading, label)
      : content.paragraphs;

  if (paragraphs.length === 0) {
    fail(`${label}: no verse paragraphs found.`);
  }

  const makeId = (lineId: string): string[] =>
    book !== undefined ? [String(book), lineId] : [lineId];

  const rows: [string[], string][] = [];
  const seenIds = new Set<string>();
  const usedOverrides = new Set<number>();
  let physIndex = 0;
  let nextNum = 1;
  let lastNumericBase = 0;
  let lacunaSuffixCount = 0;
  let removedMarkerTokens = 0;

  for (const p of paragraphs) {
    const lines = splitParagraphIntoLines(p, lineNumbering, label);
    for (const line of lines) {
      physIndex += 1;
      removedMarkerTokens += line.markerTokens;
      const overrideId = lineIdOverrides?.[physIndex];
      if (overrideId !== undefined) {
        usedOverrides.add(physIndex);
      }
      const explicitMarker =
        overrideId ??
        (lineNumbering === "marginal_font" ||
        lineNumbering === "inline_brackets"
          ? line.marker
          : undefined);

      let lineId: string;
      if (explicitMarker !== undefined) {
        const m = MARGINAL_LINE_NUMBER.exec(explicitMarker);
        if (m === null) {
          fail(`${label}: invalid line number '${explicitMarker}'.`);
        }
        lineId = explicitMarker;
        lastNumericBase = Number(m[1]);
        nextNum = lastNumericBase + 1;
        lacunaSuffixCount = 0;
      } else if (
        lineNumbering === "inline_brackets" &&
        line.isLacunaOnly &&
        lastNumericBase > 0
      ) {
        // Unnumbered asterisk-only lacuna block (e.g. Manilius 1 after 560):
        // assign a suffixed id so subsequent canonical line numbers stay exact.
        const suffix = String.fromCharCode(97 + lacunaSuffixCount);
        lacunaSuffixCount += 1;
        lineId = `${lastNumericBase}${suffix}`;
      } else {
        lineId = String(nextNum);
        lastNumericBase = nextNum;
        nextNum += 1;
        lacunaSuffixCount = 0;
      }

      if (seenIds.has(lineId)) {
        fail(`${label}: duplicate verse line id '${lineId}'.`);
      }
      seenIds.add(lineId);
      rows.push([makeId(lineId), line.text]);
    }
  }

  if (lineIdOverrides !== undefined) {
    for (const key of Object.keys(lineIdOverrides)) {
      if (!usedOverrides.has(Number(key))) {
        fail(`${label}: unused lineIdOverride for physical line ${key}.`);
      }
    }
  }

  if (rows.length === 0) {
    fail(`${label}: no verse lines found.`);
  }

  const bodyText =
    sectionHeading !== undefined
      ? paragraphs.map((p) => textOf(p)).join("\n")
      : content.bodyText;

  const firstId = rows[0][0].at(-1);
  const lastId = rows.at(-1)?.[0].at(-1);
  const report = [
    `verse: ${rows.length} lines (${firstId}..${lastId}, mode=${lineNumbering})`,
    checkNoTextLost(paragraphs, rows, removedMarkerTokens),
  ];

  return {
    rows,
    pageTitle: sectionHeading ?? content.pageTitle,
    bodyText,
    report,
  };
}
