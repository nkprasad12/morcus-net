/**
 * Styled `TextRun` helpers, span-aware boundary carry-over splitting, and
 * non-letter (lacuna / metrological) line parsing for v2 PHI JSON works.
 */

import type {
  PhiFontCode,
  PhiLineContent,
} from "@/common/library/phi/phi_config";

const TRAILING_HYPHEN_CLOSER_RE = /[-‐‑](['"’”)\]⟩]*)$/;
const CLAUSE_ENDERS = new Set([".", ";", ":", "!", "?"]);
const CLOSING_PUNCT_RE = /['"’”)\]⟩]/;
const ABBREV_BEFORE_DOT_RE =
  /(?:^|[^\p{L}])(?:[A-Z]|Cn|Sp|Ti|Ap|Sex|Ser|Mam|Man|Post|Vol|Vib|Oct|Dec|M'|Kal|Non|Id|Cos|Pr)$/u;
const TERMINAL_PUNCT_RE = /[.;:!?]['"’”)\]]*$/;
const EXACT_LACUNA_MARKERS = new Set(["*", "* * *", ". . ."]);
const LACUNA_WITH_TRAILING_PUNCT_RE = /^(\* \* \*|\*|\. \. \.)(['"’”.,;:!?]+)$/;
const METROLOGICAL_LINE_RE = /^[=\u2013\u2014\-·.,\s]+$/;
const METRICAL_PLACEHOLDER_SPLIT_RE = /([\u23D1-\u23D9]+)/;

function pushRunSplittingMetrical(
  runs: TextRun[],
  text: string,
  editorial: boolean,
  serviusAuctus: boolean,
  fonts: PhiFontCode[]
): void {
  if (text.length === 0) {
    return;
  }
  if (editorial || !METRICAL_PLACEHOLDER_SPLIT_RE.test(text)) {
    runs.push({ text, editorial, serviusAuctus, fonts });
    return;
  }
  for (const piece of text.split(METRICAL_PLACEHOLDER_SPLIT_RE)) {
    if (piece.length === 0) {
      continue;
    }
    const isMetrical = METRICAL_PLACEHOLDER_SPLIT_RE.test(piece);
    runs.push({
      text: piece,
      editorial: isMetrical,
      serviusAuctus,
      fonts: [...fonts],
    });
  }
}

export interface TextRun {
  text: string;
  editorial: boolean;
  serviusAuctus: boolean;
  fonts: PhiFontCode[];
  isGap?: boolean;
  isBr?: boolean;
}

export interface CarrySplitResult {
  carried: TextRun[];
  remaining: TextRun[];
}

export function containsLatinOrGreek(input: string): boolean {
  return (
    input.length === 0 || /[\p{Script=Latin}\p{Script=Greek}]/u.test(input)
  );
}

export function normalizeLineContent(content: PhiLineContent): TextRun[] {
  const runs: TextRun[] = [];
  if (typeof content === "string") {
    pushRunSplittingMetrical(runs, content, false, false, []);
    return runs;
  }
  for (const part of content) {
    if (typeof part === "string") {
      pushRunSplittingMetrical(runs, part, false, false, []);
    } else if (part.text.length > 0) {
      const scopes = part.scopes ?? [];
      pushRunSplittingMetrical(
        runs,
        part.text,
        scopes.includes(0) || scopes.includes(1),
        scopes.includes(43),
        part.fonts ? [...part.fonts] : []
      );
    }
  }
  return runs;
}

export function runsPlainText(runs: readonly TextRun[]): string {
  return runs.map((r) => r.text).join("");
}

export function trimRuns(runs: TextRun[]): TextRun[] {
  const out = runs.map((r) => ({ ...r, fonts: [...r.fonts] }));
  while (out.length > 0 && !out[0].isGap) {
    out[0].text = out[0].text.trimStart();
    if (out[0].text.length === 0) {
      out.shift();
    } else {
      break;
    }
  }
  while (out.length > 0 && !out[out.length - 1].isGap) {
    const last = out[out.length - 1];
    last.text = last.text.trimEnd();
    if (last.text.length === 0) {
      out.pop();
    } else {
      break;
    }
  }
  return out;
}

function findLastNonEditorialRunIndex(runs: readonly TextRun[]): number {
  for (let i = runs.length - 1; i >= 0; i--) {
    if (runs[i].isGap) {
      return -1;
    }
    if (!runs[i].editorial && runs[i].text.trim().length > 0) {
      return i;
    }
  }
  return -1;
}

export function endsWithTrailingHyphen(runs: readonly TextRun[]): boolean {
  const idx = findLastNonEditorialRunIndex(runs);
  if (idx === -1) {
    return false;
  }
  const trimmed = runs[idx].text.trimEnd();
  return TRAILING_HYPHEN_CLOSER_RE.test(trimmed);
}

export function stripTrailingHyphen(runs: TextRun[]): void {
  const idx = findLastNonEditorialRunIndex(runs);
  if (idx === -1) {
    return;
  }
  const trimmed = runs[idx].text.trimEnd();
  const match = TRAILING_HYPHEN_CLOSER_RE.exec(trimmed);
  if (match !== null) {
    runs[idx].text = trimmed.slice(0, match.index) + match[1];
    if (runs[idx].text.length === 0) {
      runs.splice(idx, 1);
    }
  }
}

export function endsWithTerminalPunctuation(runs: readonly TextRun[]): boolean {
  const idx = findLastNonEditorialRunIndex(runs);
  if (idx === -1) {
    return true;
  }
  return TERMINAL_PUNCT_RE.test(runs[idx].text.trimEnd());
}

export function hasAnyGap(runs: readonly TextRun[]): boolean {
  return runs.some((r) => r.isGap === true);
}

export function isAllEditorial(runs: readonly TextRun[]): boolean {
  let hasText = false;
  for (const r of runs) {
    if (r.isGap) {
      return false;
    }
    if (r.text.trim().length > 0) {
      hasText = true;
      if (!r.editorial) {
        return false;
      }
    }
  }
  return hasText;
}

export function appendRuns(
  target: TextRun[],
  addition: TextRun[],
  joinWithSpace: boolean
): void {
  if (addition.length === 0) {
    return;
  }
  if (joinWithSpace && target.length > 0) {
    const prev = target[target.length - 1];
    const next = addition[0];
    const prevEndsWs = !prev.isGap && /\s$/.test(prev.text);
    const nextStartsWs = !next.isGap && /^\s/.test(next.text);
    if (!prevEndsWs && !nextStartsWs) {
      const sharedFonts =
        !prev.isGap && !next.isGap
          ? prev.fonts.filter((f) => next.fonts.includes(f))
          : [];
      target.push({
        text: " ",
        editorial:
          !prev.isGap && !next.isGap && prev.editorial && next.editorial,
        serviusAuctus:
          !prev.isGap &&
          !next.isGap &&
          prev.serviusAuctus &&
          next.serviusAuctus,
        fonts: sharedFonts,
      });
    }
  }
  for (const r of addition) {
    target.push(r);
  }
}

/**
 * Splits `lineRuns` for carry-over, skipping any leading `editorial` runs
 * (which stay on `remaining`). Returns `undefined` if no split is performed
 * (e.g. unpunctuated carry when no clause end exists on the continuation line).
 */
export function splitForCarryOver(
  lineRuns: TextRun[],
  mode: "word" | "clause",
  requireClauseEnd: boolean
): CarrySplitResult | undefined {
  // Find the first non-editorial run; leading editorial runs stay on the new row.
  let firstNonEd = 0;
  while (
    firstNonEd < lineRuns.length &&
    (lineRuns[firstNonEd].editorial || lineRuns[firstNonEd].text.trim() === "")
  ) {
    if (lineRuns[firstNonEd].isGap) {
      return undefined;
    }
    firstNonEd++;
  }
  if (firstNonEd >= lineRuns.length || lineRuns[firstNonEd].isGap) {
    return undefined;
  }

  // Collect contiguous non-editorial, non-gap runs starting at `firstNonEd`.
  let endNonEd = firstNonEd;
  while (
    endNonEd < lineRuns.length &&
    !lineRuns[endNonEd].editorial &&
    !lineRuns[endNonEd].isGap
  ) {
    endNonEd++;
  }

  const leadingEditorial = lineRuns.slice(0, firstNonEd);
  const spanRuns = lineRuns.slice(firstNonEd, endNonEd);
  const trailingAfter = lineRuns.slice(endNonEd);
  const combined = runsPlainText(spanRuns);

  let splitOffset = -1; // exclusive end index in `combined`
  if (mode === "word") {
    const wsMatch = /\s/.exec(combined);
    splitOffset = wsMatch ? wsMatch.index : combined.length;
  } else {
    // mode === "clause"
    let clauseEnd = -1;
    for (let i = 0; i < combined.length; i++) {
      const ch = combined[i];
      if (!CLAUSE_ENDERS.has(ch)) {
        continue;
      }
      // Skip abbreviation periods (e.g. `M.`, `R.`, `Cn.`, `L.`, `Kal.`).
      if (ch === "." && ABBREV_BEFORE_DOT_RE.test(combined.slice(0, i))) {
        continue;
      }
      clauseEnd = i;
      break;
    }
    if (clauseEnd !== -1) {
      let endOffset = clauseEnd + 1;
      while (
        endOffset < combined.length &&
        CLOSING_PUNCT_RE.test(combined[endOffset])
      ) {
        endOffset++;
      }
      splitOffset = endOffset;
    } else if (requireClauseEnd) {
      return undefined;
    } else {
      const lastSpace = combined.lastIndexOf(" ");
      splitOffset = lastSpace !== -1 ? lastSpace : combined.length;
    }
  }

  // Slice `spanRuns` at `splitOffset`.
  const carried: TextRun[] = [];
  const remainingMid: TextRun[] = [];
  let cursor = 0;
  for (const run of spanRuns) {
    const nextCursor = cursor + run.text.length;
    if (nextCursor <= splitOffset) {
      carried.push({ ...run, fonts: [...run.fonts] });
    } else if (cursor >= splitOffset) {
      remainingMid.push({ ...run, fonts: [...run.fonts] });
    } else {
      const cut = splitOffset - cursor;
      const leftText = run.text.slice(0, cut);
      const rightText = run.text.slice(cut);
      if (leftText.length > 0) {
        carried.push({ ...run, text: leftText, fonts: [...run.fonts] });
      }
      if (rightText.length > 0) {
        remainingMid.push({ ...run, text: rightText, fonts: [...run.fonts] });
      }
    }
    cursor = nextCursor;
  }

  const remaining = trimRuns([
    ...leadingEditorial,
    ...trimRuns(remainingMid),
    ...trailingAfter,
  ]);
  return { carried: trimRuns(carried), remaining };
}

export function parseNonLetterRuns(
  trimmedText: string,
  runs: TextRun[],
  workId: string
): TextRun[] | null {
  if (trimmedText.length === 0) {
    return null;
  }
  if (EXACT_LACUNA_MARKERS.has(trimmedText)) {
    return [
      {
        text: "",
        editorial: false,
        serviusAuctus: false,
        fonts: [],
        isGap: true,
      },
    ];
  }
  const lacunaWithPunct = LACUNA_WITH_TRAILING_PUNCT_RE.exec(trimmedText);
  if (lacunaWithPunct !== null) {
    return [
      {
        text: "",
        editorial: false,
        serviusAuctus: false,
        fonts: [],
        isGap: true,
      },
      {
        text: lacunaWithPunct[2],
        editorial: false,
        serviusAuctus: false,
        fonts: [],
      },
    ];
  }
  if (trimmedText.includes("=") && METROLOGICAL_LINE_RE.test(trimmedText)) {
    return runs;
  }
  throw new Error(
    `${workId}: unexpected non-Latin/Greek line: '${trimmedText}'`
  );
}
