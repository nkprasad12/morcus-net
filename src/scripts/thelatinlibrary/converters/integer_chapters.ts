import { textOf, wordTokens } from "@/scripts/thelatinlibrary/converters/html";
import {
  checkNoTextLost,
  fail,
  readPageContent,
  type PageConversion,
} from "@/scripts/thelatinlibrary/converters/page";

/**
 * Converter for TheLatinLibrary pages whose chapters open with an Arabic
 * integer followed by a period at the start of a paragraph:
 *
 *   <p>1. Cum omnis res ab imperatore delegata ...</p>   -> 1
 *   <p>2. Neque enim ullum omnis actus ...</p>           -> 2
 *
 * Supports continuation pages that start at a chapter number greater than 1
 * (e.g. Frontinus `aqua2.shtml` starting at chapter 64) and an optional
 * trailing editorial legend block (e.g. `SIGNORUM CONSPECTUS:` after ch. 63
 * in Frontinus `aqua1.shtml`) that is excluded from the text rows and
 * accounted for in the text-loss check.
 */

export interface IntegerChaptersOptions {
  /** Book number to prepend to row ids (`[String(book), chapterId]`). */
  book?: number;
  /** First expected chapter number on this page (defaults to 1). */
  startChapter?: number;
  /** Label used in error messages. */
  label?: string;
  /** Whether unnumbered paragraphs before `startChapter` become `"pr"`. */
  allowLeadingPr?: boolean;
  /**
   * Exact visible text of a trailing editorial legend heading paragraph.
   * That paragraph and any paragraphs after it are excluded from rows and
   * counted in the text-loss check. Fails if configured but not found.
   */
  trailingLegendHeading?: string;
}

const LEADING_INTEGER_MARKER = /^(\d+)\.(?:\s|$)/;

export function convertIntegerChapters(
  html: string,
  options: IntegerChaptersOptions = {}
): PageConversion {
  const {
    book,
    startChapter = 1,
    allowLeadingPr = false,
    trailingLegendHeading,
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
  let expected = startChapter;
  let markerTokens = 0;
  let legendParagraphs = 0;
  let legendTokens = 0;

  const flush = () => {
    if (current === undefined) return;
    const text = currentParts.join(" ").trim();
    if (text.length === 0) {
      fail(`${label}: empty chapter ${current}.`);
    }
    rows.push([makeId(String(current)), text]);
    currentParts = [];
  };

  for (let i = 0; i < content.paragraphs.length; i++) {
    const pText = textOf(content.paragraphs[i]);
    if (
      trailingLegendHeading !== undefined &&
      pText === trailingLegendHeading
    ) {
      for (let j = i; j < content.paragraphs.length; j++) {
        legendParagraphs += 1;
        legendTokens += wordTokens(textOf(content.paragraphs[j])).length;
      }
      break;
    }

    const match = LEADING_INTEGER_MARKER.exec(pText);
    if (match !== null) {
      const n = Number(match[1]);
      if (n !== expected) {
        fail(
          `${label}: chapter '${n}.' found where '${expected}.' was expected.`
        );
      }
      if (current === undefined && prParts.length > 0) {
        rows.push([makeId("pr"), prParts.join(" ").trim()]);
        prParts.length = 0;
      } else {
        flush();
      }
      const rest = pText.slice(match[0].length).trim();
      current = n;
      currentParts = rest.length > 0 ? [rest] : [];
      expected += 1;
      markerTokens += 1;
      continue;
    }

    if (current === undefined) {
      if (!allowLeadingPr) {
        fail(
          `${label}: unnumbered paragraph before chapter ${startChapter}: '${pText.slice(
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
  if (trailingLegendHeading !== undefined && legendParagraphs === 0) {
    fail(
      `${label}: expected trailing legend heading '${trailingLegendHeading}' was not found.`
    );
  }

  const hasPr = rows[0]?.[0].at(-1) === "pr";
  const report = [
    `chapters: ${hasPr ? "pr + " : ""}${startChapter}..${current} in order`,
  ];
  if (legendParagraphs > 0) {
    report.push(
      `legend: excluded ${legendParagraphs} trailing paragraph(s) from '${trailingLegendHeading}' (${legendTokens} tokens)`
    );
  }
  report.push(
    checkNoTextLost(content.paragraphs, rows, markerTokens + legendTokens)
  );

  return {
    rows,
    pageTitle: content.pageTitle,
    bodyText: content.bodyText,
    report,
  };
}
