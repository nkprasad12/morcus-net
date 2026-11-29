import type { RowText } from "@/common/library/process_thelatinlibrary";
import {
  isElement,
  isText,
  textOf,
  type HtmlElement,
} from "@/scripts/thelatinlibrary/converters/html";
import {
  checkNoTextLost,
  fail,
  readPageContent,
  type PageConversion,
} from "@/scripts/thelatinlibrary/converters/page";

/**
 * Converters for short prose pages without standard chapter markup, and for
 * multi-part fragment pages where only one part is onboarded (e.g. Cornelia's
 * Epistula in `nepos/nepos.fragmenta.shtml`).
 */

function normalizeWs(s: string): string {
  return s
    .replace(/\u00a0/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

/** Whether `p` consists solely of a single `<b>` / `<strong>` element. */
function standaloneBoldText(p: HtmlElement): string | undefined {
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
  const txt = normalizeWs(textOf(boldEl));
  return txt.length > 0 ? txt : undefined;
}

export interface ParagraphSectionsOptions {
  /** Optional outer section id (e.g. `"1"` -> rows `["1", "1"]`..`["1", "N"]`). */
  prefixId?: string;
  label?: string;
}

/**
 * Converts a short prose page whose content paragraphs have no chapter numbers
 * (e.g. Probus's *Vita Persii*) into sequentially numbered rows.
 */
export function convertParagraphSections(
  html: string,
  options: ParagraphSectionsOptions = {}
): PageConversion {
  const { prefixId, label = "Page" } = options;
  const content = readPageContent(html, label);
  if (content.nav !== undefined) {
    fail(`${label}: unexpected internal_navigation block.`);
  }
  if (content.headings.length > 0) {
    fail(`${label}: unexpected heading(s): ${content.headings.join(", ")}`);
  }
  if (content.paragraphs.length === 0) {
    fail(`${label}: no paragraphs found.`);
  }

  const rows: [string[], string][] = content.paragraphs.map((p, idx) => {
    const id =
      prefixId !== undefined ? [prefixId, String(idx + 1)] : [String(idx + 1)];
    return [id, textOf(p)];
  });

  const report = [
    `paragraphs: ${rows.length} section(s)`,
    checkNoTextLost(content.paragraphs, rows, 0),
  ];

  return {
    rows,
    pageTitle: content.pageTitle,
    bodyText: content.bodyText,
    report,
  };
}

export interface SlicedFragmentsOptions {
  /** Standalone bold heading that opens the target part (prefix match). */
  startHeadingPrefix: string;
  /** Optional standalone bold heading that ends the target part (prefix match). */
  stopHeadingPrefix?: string;
  label?: string;
}

/**
 * Slices a named part from a multi-part fragment page (e.g. Part `I.` of
 * `nepos/nepos.fragmenta.shtml`, excluding Part `II.`). Each bold rubric
 * paragraph (`<b>...</b>`) attaches as an `editorial` segment to the following
 * fragment paragraph, producing fragment rows `["1"]`, `["2"]`, ...
 */
export function convertSlicedFragments(
  html: string,
  options: SlicedFragmentsOptions
): PageConversion {
  const { startHeadingPrefix, stopHeadingPrefix, label = "Page" } = options;
  const content = readPageContent(html, label);
  if (content.nav !== undefined) {
    fail(`${label}: unexpected internal_navigation block.`);
  }
  if (content.headings.length > 0) {
    fail(`${label}: unexpected heading(s): ${content.headings.join(", ")}`);
  }

  const startIdx = content.paragraphs.findIndex((p) =>
    standaloneBoldText(p)?.startsWith(startHeadingPrefix)
  );
  if (startIdx < 0) {
    fail(`${label}: start heading '${startHeadingPrefix}' not found.`);
  }

  const sliced: HtmlElement[] = [];
  for (let i = startIdx; i < content.paragraphs.length; i++) {
    const p = content.paragraphs[i];
    if (
      i > startIdx &&
      stopHeadingPrefix !== undefined &&
      standaloneBoldText(p)?.startsWith(stopHeadingPrefix)
    ) {
      break;
    }
    sliced.push(p);
  }

  if (sliced.length === 0) {
    fail(`${label}: no paragraphs found in slice.`);
  }

  const rows: [string[], RowText][] = [];
  let pendingEditorial: string | undefined;
  let fragNum = 0;

  for (const p of sliced) {
    const bold = standaloneBoldText(p);
    if (bold !== undefined) {
      if (pendingEditorial !== undefined) {
        fail(`${label}: consecutive editorial headings without fragment text.`);
      }
      pendingEditorial = bold;
      continue;
    }
    fragNum += 1;
    const text = textOf(p);
    const rowText: RowText =
      pendingEditorial !== undefined
        ? [{ editorial: pendingEditorial, style: "smallcaps" }, text]
        : text;
    rows.push([[String(fragNum)], rowText]);
    pendingEditorial = undefined;
  }

  if (pendingEditorial !== undefined) {
    fail(`${label}: trailing editorial heading with no fragment text.`);
  }
  if (rows.length === 0) {
    fail(`${label}: no fragment paragraphs found in slice.`);
  }

  const bodyText = sliced.map((p) => textOf(p)).join("\n");
  const report = [
    `fragments: ${rows.length} fragment(s) sliced`,
    checkNoTextLost(sliced, rows, 0),
  ];

  return {
    rows,
    pageTitle: content.pageTitle,
    bodyText,
    report,
  };
}
