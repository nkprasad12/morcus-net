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

function estimateWordCount(rows: ProcessedWork2["rows"]): number {
  let count = 0;
  for (const [, node] of rows) {
    const text = node.toString().replace(/<[^>]+>/g, " ");
    const matches = text.match(/\S+/g);
    if (matches) {
      count += matches.length;
    }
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

  // Explicit configured chunkSize (e.g. Servius Aen. book-scoped verse chunks).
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
