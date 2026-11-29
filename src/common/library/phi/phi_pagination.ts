/**
 * Range-page chunking (`cardStarts`) and contiguous page-coverage validation
 * for v2 PHI JSON works (§4.2, §4.8).
 */

import { assert } from "@/common/assert";
import type { ProcessedWork2 } from "@/common/library/library_types";
import type { PhiWorkConfig } from "@/common/library/phi/phi_config";

const SHORT_RANGE_MAX_ROWS = 250;
const SHORT_RANGE_MAX_WORDS = 3000;

export function validatePageCoverage(
  rowCount: number,
  pages: ProcessedWork2["pages"],
  workId: string
): void {
  let next = 0;
  for (const page of pages) {
    assert(
      page.rows[0] === next,
      `${workId}: rows ${next}..${page.rows[0] - 1} are on no page`
    );
    next = page.rows[1];
  }
  assert(next === rowCount, `${workId}: rows ${next}.. are on no page`);
}

function estimateRowWordCount(node: ProcessedWork2["rows"][number][1]): number {
  const text = node.toString().replace(/<[^>]+>/g, " ");
  const matches = text.match(/\S+/g);
  return matches ? matches.length : 0;
}

function estimateWordCount(rows: ProcessedWork2["rows"]): number {
  let count = 0;
  for (const [, node] of rows) {
    count += estimateRowWordCount(node);
  }
  return count;
}

export function computeCardStarts(
  rows: ProcessedWork2["rows"],
  textParts: string[],
  headingRows: ReadonlySet<number>,
  isVerseWork: boolean,
  config?: PhiWorkConfig
): { id: string[]; rowIdx: number }[] {
  const n = textParts.length;
  const firstCitable = rows.find(
    ([id], idx) => id.length === n && !headingRows.has(idx)
  );
  if (firstCitable === undefined) {
    return [];
  }

  // Explicit configured balanced word-target chunking (e.g. Servius book-scoped chunks).
  if (config?.chunkWords !== undefined) {
    return buildBalancedWordCardStarts(rows, n, headingRows, config.chunkWords);
  }

  // Explicit configured chunkSize (row-count chunks, parent-scoped in multi-level works).
  if (config?.chunkSize !== undefined) {
    return buildChunkedCardStarts(rows, n, headingRows, config.chunkSize);
  }

  const wordCount = estimateWordCount(rows);

  // 1-level works: single range page if short, chunked if long.
  if (n === 1) {
    if (
      rows.length <= SHORT_RANGE_MAX_ROWS &&
      wordCount <= SHORT_RANGE_MAX_WORDS
    ) {
      return [{ id: [firstCitable[0][0]], rowIdx: 0 }];
    }
    const partLower = textParts[0].toLowerCase();
    const targetSize = isVerseWork ? 150 : partLower === "page" ? 20 : 30;
    return buildChunkedCardStarts(rows, 1, headingRows, targetSize);
  }

  // Sparse 2-level fragment/argument works (e.g. ["Fragment", "line"]).
  if (n === 2 && (textParts[0] === "Fragment" || textParts[0] === "Argument")) {
    if (
      rows.length <= SHORT_RANGE_MAX_ROWS &&
      wordCount <= SHORT_RANGE_MAX_WORDS
    ) {
      return [{ id: [firstCitable[0][0]], rowIdx: 0 }];
    }
    return buildTwoLevelFragmentCardStarts(rows, headingRows, 150);
  }

  // Sparse multi-level `*/Fragment` prose collections (e.g. `Letter/Fragment`,
  // `Work/Fragment`, `Book/Fragment`): keep short collections on one page so
  // tiny books/letters don't explode; longer works (e.g. Sallust Historiae,
  // Cicero Orat. deperd.) fall through to natural per-book/per-oration pages.
  if (
    n >= 2 &&
    textParts[n - 1] === "Fragment" &&
    rows.length <= SHORT_RANGE_MAX_ROWS &&
    wordCount <= SHORT_RANGE_MAX_WORDS
  ) {
    return [{ id: [firstCitable[0][0]], rowIdx: 0 }];
  }

  // Sparse 3-level `*/Fragment/line` works (e.g. Plautus Fragmenta `Play/Fragment/line`,
  // Varro Carmina `Book/Fragment/line`): keep short collections on a single page and
  // chunk longer ones by top-level word target so 1-line fragments never explode.
  if (n === 3 && textParts[1] === "Fragment") {
    if (
      rows.length <= SHORT_RANGE_MAX_ROWS &&
      wordCount <= SHORT_RANGE_MAX_WORDS
    ) {
      return [{ id: [firstCitable[0][0]], rowIdx: 0 }];
    }
    return buildTopLevelWordCardStarts(rows, n, headingRows, 2500);
  }

  return [];
}

/**
 * Builds `cardStarts` chunks of approximately `targetSize` rows, scoped per
 * parent prefix in multi-level schemes (so no chunk ever crosses a parent
 * boundary) and aligned on heading rows where present.
 */
function buildChunkedCardStarts(
  rows: ProcessedWork2["rows"],
  depth: number,
  headingRows: ReadonlySet<number>,
  targetSize: number
): { id: string[]; rowIdx: number }[] {
  const starts: { id: string[]; rowIdx: number }[] = [];
  const usedIds = new Set<string>();
  const minWindow = Math.max(1, Math.floor(targetSize * 0.6));

  let currentParent: string | undefined = undefined;
  let chunkStartIdx = 0;
  let rowsInChunk = 0;

  function findFirstCitableInRange(from: number): string[] | undefined {
    for (let k = from; k < rows.length; k++) {
      if (rows[k][0].length === depth && !headingRows.has(k)) {
        return rows[k][0];
      }
    }
    return undefined;
  }

  function pushStart(rowIdx: number, id: string[]): void {
    const key = id.join(".");
    if (usedIds.has(key)) {
      return;
    }
    usedIds.add(key);
    starts.push({ id, rowIdx });
    chunkStartIdx = rowIdx;
    rowsInChunk = 0;
  }

  // Initial chunk starts at 0.
  const initialId = findFirstCitableInRange(0);
  if (initialId === undefined) {
    return [];
  }
  currentParent = depth >= 2 ? initialId.slice(0, -1).join(".") : "";
  pushStart(0, initialId);

  for (let i = 0; i < rows.length; i++) {
    const [id] = rows[i];
    const isCitable = id.length === depth && !headingRows.has(i);
    if (depth >= 2 && isCitable) {
      const parent = id.slice(0, -1).join(".");
      if (parent !== currentParent) {
        // Walk back over any immediately preceding headings belonging to the new parent.
        let boundary = i;
        while (
          boundary > chunkStartIdx + 1 &&
          headingRows.has(boundary - 1) &&
          (rows[boundary - 1][0].length === 0 ||
            rows[boundary - 1][0].join(".") === parent)
        ) {
          boundary--;
        }
        currentParent = parent;
        if (boundary > chunkStartIdx) {
          pushStart(boundary, id);
        }
      }
    }

    if (
      i > chunkStartIdx &&
      rowsInChunk >= minWindow &&
      headingRows.has(i) &&
      (depth < 2 ||
        rows[i][0].length === 0 ||
        rows[i][0].join(".") === currentParent)
    ) {
      const nextId = findFirstCitableInRange(i);
      if (
        nextId !== undefined &&
        (depth < 2 || nextId.slice(0, -1).join(".") === currentParent)
      ) {
        pushStart(i, nextId);
      }
    } else if (i > chunkStartIdx && rowsInChunk >= targetSize && isCitable) {
      // Never start a chunk right after a heading; walk back if the previous row is a heading.
      let boundary = i;
      while (boundary > chunkStartIdx + 1 && headingRows.has(boundary - 1)) {
        boundary--;
      }
      if (boundary > chunkStartIdx) {
        pushStart(boundary, id);
      }
    }
    rowsInChunk++;
  }

  return starts;
}

/**
 * Chunks a 2-level `["Fragment", "line"]` or `["Argument", "line"]` work by
 * top-level unit so a fragment is never split across pages and each page holds
 * ~`targetRows` rows.
 */
function buildTwoLevelFragmentCardStarts(
  rows: ProcessedWork2["rows"],
  headingRows: ReadonlySet<number>,
  targetRows: number
): { id: string[]; rowIdx: number }[] {
  const starts: { id: string[]; rowIdx: number }[] = [];
  const usedIds = new Set<string>();
  let rowsInChunk = 0;
  let currentTop: string | undefined = undefined;

  for (let i = 0; i < rows.length; i++) {
    const [id] = rows[i];
    const isCitable = id.length === 2 && !headingRows.has(i);
    if (!isCitable) {
      rowsInChunk++;
      continue;
    }
    const top = id[0];
    if (starts.length === 0) {
      usedIds.add(top);
      starts.push({ id: [top], rowIdx: 0 });
      currentTop = top;
      rowsInChunk = 1;
      continue;
    }
    if (top !== currentTop && rowsInChunk >= targetRows && !usedIds.has(top)) {
      let boundary = i;
      while (
        boundary > starts[starts.length - 1].rowIdx + 1 &&
        headingRows.has(boundary - 1)
      ) {
        boundary--;
      }
      usedIds.add(top);
      starts.push({ id: [top], rowIdx: boundary });
      rowsInChunk = i - boundary + 1;
    } else {
      rowsInChunk++;
    }
    currentTop = top;
  }
  return starts;
}

/**
 * Packs top-level units (`id[0]`) of a multi-level fragment collection onto
 * pages of ~`targetWords` words without splitting a top-level unit across pages.
 */
function buildTopLevelWordCardStarts(
  rows: ProcessedWork2["rows"],
  depth: number,
  headingRows: ReadonlySet<number>,
  targetWords: number
): { id: string[]; rowIdx: number }[] {
  const starts: { id: string[]; rowIdx: number }[] = [];
  const usedIds = new Set<string>();
  let wordsInChunk = 0;
  let currentTop: string | undefined = undefined;

  for (let i = 0; i < rows.length; i++) {
    const [id, node] = rows[i];
    const rowWords = estimateRowWordCount(node);
    const isCitable = id.length === depth && !headingRows.has(i);
    if (!isCitable) {
      wordsInChunk += rowWords;
      continue;
    }
    const top = id[0];
    if (starts.length === 0) {
      usedIds.add(top);
      starts.push({ id: [top], rowIdx: 0 });
      currentTop = top;
      wordsInChunk = rowWords;
      continue;
    }
    if (
      top !== currentTop &&
      wordsInChunk >= targetWords &&
      !usedIds.has(top)
    ) {
      let boundary = i;
      while (
        boundary > starts[starts.length - 1].rowIdx + 1 &&
        headingRows.has(boundary - 1)
      ) {
        boundary--;
      }
      usedIds.add(top);
      starts.push({ id: [top], rowIdx: boundary });
      wordsInChunk = 0;
      for (let r = boundary; r <= i; r++) {
        wordsInChunk += estimateRowWordCount(rows[r][1]);
      }
    } else {
      wordsInChunk += rowWords;
    }
    currentTop = top;
  }
  return starts;
}

/**
 * Splits each parent group (e.g. each book in a `["Book", "Verse"]` work) into
 * `Math.max(1, Math.round(parentWords / targetWords))` balanced word-weight
 * chunks so no chunk crosses a parent boundary and no book ends with a tiny
 * tail page.
 */
function buildBalancedWordCardStarts(
  rows: ProcessedWork2["rows"],
  depth: number,
  headingRows: ReadonlySet<number>,
  targetWords: number
): { id: string[]; rowIdx: number }[] {
  const rowWords = rows.map(([, node]) => estimateRowWordCount(node));

  // Partition `rows` into contiguous parent spans [start, end).
  const groups: Array<{ start: number; end: number; parent: string }> = [];
  let currentParent: string | undefined = undefined;
  for (let i = 0; i < rows.length; i++) {
    const [id] = rows[i];
    const isCitable = id.length === depth && !headingRows.has(i);
    if (!isCitable) {
      continue;
    }
    const parent = depth >= 2 ? id.slice(0, -1).join(".") : "";
    if (currentParent === undefined) {
      currentParent = parent;
      groups.push({ start: 0, end: rows.length, parent });
    } else if (parent !== currentParent) {
      let boundary = i;
      const prevStart = groups[groups.length - 1].start;
      while (
        boundary > prevStart + 1 &&
        headingRows.has(boundary - 1) &&
        (rows[boundary - 1][0].length === 0 ||
          rows[boundary - 1][0].join(".") === parent)
      ) {
        boundary--;
      }
      groups[groups.length - 1].end = boundary;
      currentParent = parent;
      groups.push({ start: boundary, end: rows.length, parent });
    }
  }

  const starts: { id: string[]; rowIdx: number }[] = [];
  const usedIds = new Set<string>();

  function pushStart(rowIdx: number, id: string[]): boolean {
    const key = id.join(".");
    if (usedIds.has(key)) {
      return false;
    }
    usedIds.add(key);
    starts.push({ id, rowIdx });
    return true;
  }

  for (const group of groups) {
    const citableIndices: number[] = [];
    let groupWords = 0;
    for (let i = group.start; i < group.end; i++) {
      groupWords += rowWords[i];
      if (rows[i][0].length === depth && !headingRows.has(i)) {
        citableIndices.push(i);
      }
    }
    if (citableIndices.length === 0) {
      continue;
    }

    pushStart(group.start, rows[citableIndices[0]][0]);

    const numChunks = Math.min(
      citableIndices.length,
      Math.max(1, Math.round(groupWords / targetWords))
    );
    if (numChunks <= 1) {
      continue;
    }

    const chunkTarget = groupWords / numChunks;
    let cumWords = 0;
    let nextChunk = 1;
    let lastStartIdx = group.start;

    for (
      let ci = 0;
      ci < citableIndices.length && nextChunk < numChunks;
      ci++
    ) {
      const idx = citableIndices[ci];
      const rangeEnd =
        ci + 1 < citableIndices.length ? citableIndices[ci + 1] : group.end;
      const rangeStart = ci === 0 ? group.start : idx;
      for (let r = rangeStart; r < rangeEnd; r++) {
        cumWords += rowWords[r];
      }

      const target = nextChunk * chunkTarget;
      if (cumWords >= target && ci + 1 < citableIndices.length) {
        // Walk back over any immediately preceding headings so a chunk never
        // splits a heading from its first citable row.
        let boundary = citableIndices[ci + 1];
        while (boundary > lastStartIdx + 1 && headingRows.has(boundary - 1)) {
          boundary--;
        }
        if (boundary > lastStartIdx) {
          if (pushStart(boundary, rows[citableIndices[ci + 1]][0])) {
            lastStartIdx = boundary;
          }
        }
        nextChunk++;
      }
    }
  }

  return starts;
}
