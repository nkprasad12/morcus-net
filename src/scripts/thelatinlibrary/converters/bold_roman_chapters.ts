import { checkSequentialIds } from "@/scripts/thelatinlibrary/converters/checks";
import {
  isElement,
  isText,
  textOf,
  type HtmlElement,
} from "@/scripts/thelatinlibrary/converters/html";
import {
  checkNoTextLost,
  fail,
  parseRoman,
  readPageContent,
  toRoman,
  type PageConversion,
} from "@/scripts/thelatinlibrary/converters/page";

/**
 * Converter for TheLatinLibrary pages whose chapters open with a bold Roman
 * numeral followed by a period:
 *
 *   <p><b>I.</b></p>
 *   <p>Chapter text ...</p>                          -> 1
 *
 *   <p><b>I. DE MUNDO.</b> Mundus appellatur ...</p> -> 1 (or <book>.1)
 *   <p><b>DE SPHAERA.</b> Sphaera est ...</p>        -> stays in chapter 1
 *
 *   <p><b>IV. CORONAM</b> humero sinistro ...</p>    -> 4 ("CORONAM humero ...")
 *
 * Only the leading Roman numeral (`I.`, `II.`, ...) is removed as the chapter
 * marker; any title or sentence-initial word inside the same `<b>` tag is kept
 * in the chapter text. Unnumbered paragraphs after a chapter opening are
 * appended to that chapter. Chapters must run I, II, III, ... in strict order.
 */

export interface BoldRomanChaptersOptions {
  /** Book number to prepend to row ids (`[String(book), chapterId]`). */
  book?: number;
  /** Label used in error messages (defaults to `"Book <n>"` or `"Page"`). */
  label?: string;
  /** Whether unnumbered paragraphs before chapter `I.` become `"pr"`. */
  allowLeadingPr?: boolean;
  /**
   * Whether chapter numerals inside a leading `<b>` tag may be preceded by an
   * editorial opening bracket `[` or `<` (e.g. Ampelius `[IV. ...]`, `<XLV. ...>`).
   */
  allowBracketedRoman?: boolean;
  /**
   * Whether plain (non-bold) leading Roman numerals (`<p>I. ...`) also open
   * chapters (e.g. Ps.-Sallust `sall.ep1.html`, `sall.ep2.html`).
   */
  allowPlainRoman?: boolean;
}

const LEADING_ROMAN_MARKER = /^([IVXLC]+)\.(?:\s|$)/;
const LEADING_BRACKETED_ROMAN_MARKER = /^([[<]?)([IVXLC]+)\.(?:\s|$)/;

/**
 * Returns the first visible child element of `p` if it is a `<b>` or
 * `<strong>` tag (ignoring leading whitespace and `<br>` tags).
 */
function leadingBoldElement(p: HtmlElement): HtmlElement | undefined {
  for (const child of p.childNodes) {
    if (isText(child)) {
      if (child.value.trim().length === 0) continue;
      return undefined;
    }
    if (isElement(child)) {
      if (child.tagName === "br") continue;
      return child.tagName === "b" || child.tagName === "strong"
        ? child
        : undefined;
    }
  }
  return undefined;
}

export function convertBoldRomanChapters(
  html: string,
  options: BoldRomanChaptersOptions = {}
): PageConversion {
  const {
    book,
    allowLeadingPr = false,
    allowBracketedRoman = false,
    allowPlainRoman = false,
  } = options;
  const label = options.label ?? (book !== undefined ? `Book ${book}` : "Page");
  const content = readPageContent(html, label);
  if (content.nav !== undefined) {
    fail(`${label}: unexpected internal_navigation block.`);
  }
  if (content.headings.length > 0) {
    fail(`${label}: unexpected heading(s): ${content.headings.join(", ")}`);
  }

  const makeId = (chapterId: string): string[] =>
    book !== undefined ? [String(book), chapterId] : [chapterId];

  const rows: [string[], string][] = [];
  const prParts: string[] = [];
  let current: number | undefined = undefined;
  let currentParts: string[] = [];
  let expected = 1;
  let markerTokens = 0;

  const flush = () => {
    if (current === undefined) return;
    const text = currentParts.join(" ").trim();
    if (text.length === 0) {
      fail(`${label}: empty chapter ${current}.`);
    }
    rows.push([makeId(String(current)), text]);
    currentParts = [];
  };

  for (const p of content.paragraphs) {
    const pText = textOf(p);
    const bold = leadingBoldElement(p);
    let openBracket = "";
    let numeral: string | undefined;

    if (bold !== undefined) {
      const boldText = textOf(bold);
      if (allowBracketedRoman) {
        const m = LEADING_BRACKETED_ROMAN_MARKER.exec(boldText);
        if (m !== null) {
          openBracket = m[1];
          numeral = m[2];
        }
      } else {
        const m = LEADING_ROMAN_MARKER.exec(boldText);
        if (m !== null) {
          numeral = m[1];
        }
      }
    } else if (allowPlainRoman) {
      const m = LEADING_ROMAN_MARKER.exec(pText);
      if (m !== null) {
        numeral = m[1];
      }
    }

    if (numeral !== undefined) {
      const n = parseRoman(numeral);
      if (n === undefined) {
        fail(`${label}: invalid Roman chapter numeral '${numeral}.'.`);
      }
      if (n !== expected) {
        fail(
          `${label}: chapter '${numeral}.' found where '${toRoman(
            expected
          )}.' was expected.`
        );
      }
      if (current === undefined && prParts.length > 0) {
        rows.push([makeId("pr"), prParts.join(" ").trim()]);
        prParts.length = 0;
      } else {
        flush();
      }
      const prefix = `${openBracket}${numeral}.`;
      if (!pText.startsWith(prefix)) {
        fail(
          `${label}: chapter '${prefix}' is not at the start of its paragraph.`
        );
      }
      const afterPrefix = pText.slice(prefix.length).trim();
      const rest =
        openBracket.length > 0 && afterPrefix.length > 0
          ? `${openBracket}${afterPrefix}`
          : afterPrefix;
      current = n;
      currentParts = rest.length > 0 ? [rest] : [];
      expected += 1;
      markerTokens += 1;
      continue;
    }

    if (current === undefined) {
      if (!allowLeadingPr) {
        fail(
          `${label}: unnumbered paragraph before chapter I: '${pText.slice(
            0,
            60
          )}'`
        );
      }
      prParts.push(pText);
      continue;
    }

    currentParts.push(pText);
  }

  flush();
  if (current === undefined) {
    fail(`${label}: no chapters found.`);
  }

  checkSequentialIds(
    rows.map(([id]) => id[id.length - 1]),
    label
  );

  const hasPr = rows[0]?.[0].at(-1) === "pr";
  const report = [
    `chapters: ${hasPr ? "pr + " : ""}I..${toRoman(current)} in order`,
    checkNoTextLost(content.paragraphs, rows, markerTokens),
  ];

  return {
    rows,
    pageTitle: content.pageTitle,
    bodyText: content.bodyText,
    report,
  };
}
