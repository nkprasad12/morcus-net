/**
 * Orchestrator for v2 PHI 5.3 JSON ingestion (`$PHI_JSON_ROOT/works/lat*.json`).
 *
 * Delegates domain-specific concerns to focused helpers under `./phi/`:
 * - `phi_config.ts`: v2 schema types, `ENABLED_PHI_WORKS`, and `PHI_WORK_CONFIG`
 * - `phi_runs.ts`: styled `TextRun` ops, span-aware carry-over, and lacuna parsing
 * - `phi_xml.ts`: nested XML tree builder (`editorial` -> `servius-auctus` -> `rend`)
 * - `phi_pagination.ts`: range-page `cardStarts` chunking and coverage checks
 */

import { assert } from "@/common/assert";
import { envVar } from "@/common/env_vars";
import type {
  DocumentInfo,
  ProcessedWork2,
} from "@/common/library/library_types";
import {
  ENABLED_PHI_WORKS,
  PHI_AUTHOR_ALIASES,
  PHI_WORK_CONFIG,
  type PhiBoundaryCarryMode,
  type PhiCarryOverStats,
  type PhiWorkConfig,
  type PhiWorkJson,
} from "@/common/library/phi/phi_config";
import {
  computeCardStarts,
  validatePageCoverage,
} from "@/common/library/phi/phi_pagination";
import {
  appendRuns,
  containsLatinOrGreek,
  endsWithTerminalPunctuation,
  endsWithTrailingHyphen,
  hasAnyGap,
  isAllEditorial,
  normalizeLineContent,
  parseNonLetterRuns,
  runsPlainText,
  splitForCarryOver,
  stripTrailingHyphen,
  trimRuns,
  type TextRun,
} from "@/common/library/phi/phi_runs";
import { buildRowNode } from "@/common/library/phi/phi_xml";
import {
  assertOutputInvariants,
  buildNavTree,
  divideWork,
} from "@/common/library/process_work";
import fs from "fs";
import path from "path";

export {
  BASELINE_PHI_WORKS,
  ENABLED_PHI_WORKS,
  PHI_WORK_CONFIG,
  STRICT_PD_PHI_WORKS,
  type NonContiguousIdResolution,
  type PhiBoundaryCarryMode,
  type PhiCarryOverStats,
  type PhiDecodedLine,
  type PhiDecodedSpan,
  type PhiEditionInfo,
  type PhiFontCode,
  type PhiLineContent,
  type PhiScopeCode,
  type PhiWorkConfig,
  type PhiWorkJson,
} from "@/common/library/phi/phi_config";
export { containsLatinOrGreek } from "@/common/library/phi/phi_runs";

const WORKS_SUBDIR = "works";
const PHI_TITLE_TAG_RE = /^(?:t\d*|\d+t\d*)$/;
const SAFE_ID_PART_RE = /^[A-Za-z0-9()_,-]+$/;

interface IdtLayout {
  textParts: string[];
  isVerseWork: boolean;
  isSingleLineProse: boolean;
  stripLeafLine: boolean;
}

interface PendingRow {
  id: string[];
  /** Dot-joined pre-resolution citable key (empty for headings). */
  rawKey: string;
  isHeading: boolean;
  runs: TextRun[];
  endsWithGap: boolean;
  /** Deduplicated `desc["0xe3"]` witness citations attached to this row. */
  witnesses: string[];
}

function titleCase(label: string): string {
  return label.length === 0
    ? label
    : label.charAt(0).toUpperCase() + label.slice(1).toLowerCase();
}

function resolveIdtLayout(raw: PhiWorkJson, config?: PhiWorkConfig): IdtLayout {
  const levels = raw.idtLevels;
  assert(levels.length > 0, `${raw.workId}: empty idtLevels`);
  const rawLeaf = levels[levels.length - 1].toLowerCase();
  if (rawLeaf === "verse" || config?.isVerse === true) {
    const defaultParts = [...levels.slice(0, -1).map(titleCase), "line"];
    return {
      textParts: config?.textParts ?? defaultParts,
      isVerseWork: true,
      isSingleLineProse: false,
      stripLeafLine: false,
    };
  }
  if (levels.length === 1 && rawLeaf === "line") {
    return {
      textParts: config?.textParts ?? ["Section"],
      isVerseWork: false,
      isSingleLineProse: true,
      stripLeafLine: false,
    };
  }
  assert(
    levels.length >= 2 && rawLeaf === "line",
    `${raw.workId}: unsupported idtLevels ${JSON.stringify(levels)}`
  );
  const defaultParts = levels.slice(0, -1).map(titleCase);
  return {
    textParts: config?.textParts ?? defaultParts,
    isVerseWork: false,
    isSingleLineProse: false,
    stripLeafLine: true,
  };
}

function defaultBoundaryCarry(
  rawLevels: readonly string[],
  isVerseWork: boolean
): PhiBoundaryCarryMode {
  const leaf = rawLevels[rawLevels.length - 1].toLowerCase();
  if (isVerseWork) {
    return "word";
  }
  if (rawLevels.length === 1 && leaf === "line") {
    return "word";
  }
  const parent = rawLevels[rawLevels.length - 2].toLowerCase();
  if (parent === "section" || parent === "chapter") {
    return "clause";
  }
  if (parent === "page") {
    return "word";
  }
  return "none";
}

function normalizeAndValidateIdPart(part: string, workId: string): string {
  assert(
    SAFE_ID_PART_RE.test(part),
    `${workId}: unsafe citation id part '${part}'`
  );
  // Normalize numeric ranges `10-11` -> `10_11` so `parseLineNumber` in
  // `work_preprocessor.ts` recognizes them for every-fifth-line numbering.
  return part.replace(/(\d+)-(\d+)/g, "$1_$2");
}

function getDocumentInfo(
  raw: PhiWorkJson,
  config?: PhiWorkConfig
): DocumentInfo {
  return {
    title: config?.title ?? raw.title,
    author: config?.author ?? PHI_AUTHOR_ALIASES[raw.author] ?? raw.author,
    editor: config?.editor ?? raw.edition.editor,
    attribution: "publicDomain",
    workId: raw.workId,
  };
}

export function convertRawPhiWithStats(raw: PhiWorkJson): {
  work: ProcessedWork2;
  stats: PhiCarryOverStats;
} {
  assert(
    raw.schemaVersion === 2 && raw.layer === "work",
    `${raw.workId}: expected schemaVersion 2 layer "work"`
  );
  assert(
    raw.workId === `phi-json-lat${raw.authorCode}.${raw.workCode}`,
    `${raw.workId}: workId mismatch with authorCode/workCode`
  );
  assert(raw.lines.length > 0, `${raw.workId}: no lines`);

  const config = PHI_WORK_CONFIG[raw.workId];
  const layout = resolveIdtLayout(raw, config);
  const boundaryCarry =
    config?.boundaryCarry ??
    defaultBoundaryCarry(raw.idtLevels, layout.isVerseWork);
  const carryUnpunctuated = config?.carryUnpunctuated === true;

  // Index explicit non-contiguous ID resolutions and assert each matches once.
  const resolutionMap = new Map<
    string,
    { replacementLeaf: string; matched: number }
  >();
  for (const res of config?.nonContiguousIdResolutions ?? []) {
    const key = `${res.id}#${res.occurrence}`;
    assert(
      !resolutionMap.has(key),
      `${raw.workId}: duplicate nonContiguousIdResolution ${key}`
    );
    resolutionMap.set(key, {
      replacementLeaf: res.replacementLeaf,
      matched: 0,
    });
  }

  const stats: PhiCarryOverStats = {
    workId: raw.workId,
    idtLevels: raw.idtLevels,
    boundaryCarry,
    carryUnpunctuated,
    totalBoundaries: 0,
    hyphenCarryCount: 0,
    unpunctuatedBoundaries: 0,
    unpunctuatedCarryCount: 0,
    unpunctuatedRatio: 0,
  };

  const pendingRows: PendingRow[] = [];
  const runCountById = new Map<string, number>();
  const positionBSplitCount = new Map<string, number>();
  let lastRawCitableKey: string | undefined = undefined;
  let lastResolvedCitableId: string[] | undefined = undefined;
  let singleLineRunId: string[] | undefined = undefined;
  let lastVerseWitness: { parent: string; witness: string } | undefined =
    undefined;

  // Intra-row hyphen merge state.
  let mergeNextLineWithoutSpace = false;

  function computePreviousRowCarryState(): "none" | "hyphen" | "unpunctuated" {
    const prev = pendingRows[pendingRows.length - 1];
    if (prev === undefined || prev.isHeading || prev.endsWithGap) {
      return "none";
    }
    if (boundaryCarry === "none") {
      return "none";
    }
    if (endsWithTrailingHyphen(prev.runs)) {
      return "hyphen";
    }
    if (!layout.isVerseWork && boundaryCarry === "clause") {
      if (!endsWithTerminalPunctuation(prev.runs)) {
        return "unpunctuated";
      }
    }
    return "none";
  }

  for (const lineTuple of raw.lines) {
    const rawId = lineTuple[0];
    const content = lineTuple[1];
    const desc = lineTuple.length >= 3 ? lineTuple[2] : undefined;
    const witness = desc?.["0xe3"]?.trim();
    assert(
      rawId.length === raw.idtLevels.length,
      `${raw.workId}: line id length ${rawId.length} != idtLevels ${raw.idtLevels.length}`
    );
    const normalizedRawId = rawId.map((p) =>
      normalizeAndValidateIdPart(p, raw.workId)
    );
    const titleIdx = rawId.findIndex((p) => PHI_TITLE_TAG_RE.test(p));
    const isHeading = titleIdx !== -1;

    let runs = trimRuns(normalizeLineContent(content));
    const plain = runsPlainText(runs).trim();
    if (plain.length === 0) {
      continue;
    }

    if (
      !isHeading &&
      config?.editorialLinePatterns?.some((re) => re.test(plain))
    ) {
      runs = runs.map((r) => ({ ...r, editorial: true }));
    }

    if (isHeading) {
      // Headings reset carry-over, single-line prose collapse runs, and verse witness dedup.
      mergeNextLineWithoutSpace = false;
      singleLineRunId = undefined;
      lastVerseWitness = undefined;
      const headId = normalizedRawId.slice(
        0,
        Math.min(titleIdx, layout.textParts.length)
      );
      // Do not merge consecutive title lines: emit one <head> per physical line.
      pendingRows.push({
        id: headId,
        rawKey: "",
        isHeading: true,
        runs,
        endsWithGap: false,
        witnesses: [],
      });
      continue;
    }

    // Handle non-letter lines (lacunae, metrological symbols, etc.).
    let isGapLine = false;
    if (!containsLatinOrGreek(plain)) {
      const parsed = parseNonLetterRuns(plain, runs, raw.workId);
      if (parsed === null) {
        continue;
      }
      runs = parsed;
      isGapLine = hasAnyGap(runs);
    }

    // Compute citable row ID.
    let rowId: string[];
    let rawKey: string;
    let isSameRowAsPrevious = false;
    if (layout.isSingleLineProse) {
      if (singleLineRunId === undefined) {
        singleLineRunId = [normalizedRawId[0]];
      } else {
        isSameRowAsPrevious = true;
      }
      rowId = singleLineRunId;
      rawKey = rowId.join(".");
    } else if (layout.isVerseWork) {
      rowId = normalizedRawId;
      rawKey = rowId.join(".");
    } else {
      rowId = normalizedRawId.slice(0, -1);
      rawKey = rowId.join(".");
      const prev = pendingRows[pendingRows.length - 1];
      if (
        prev !== undefined &&
        !prev.isHeading &&
        prev.rawKey === rawKey &&
        lastRawCitableKey === rawKey
      ) {
        isSameRowAsPrevious = true;
      }
    }

    // Resolve non-contiguous ID collisions on new citable runs, and
    // disambiguate mid-section Position B splits (e.g. Columella `29.1` ->
    // `<head>` -> `29.1b`) so every section block has a unique `id="sec-..."`.
    if (!isSameRowAsPrevious) {
      if (rawKey !== lastRawCitableKey) {
        const count = (runCountById.get(rawKey) ?? 0) + 1;
        runCountById.set(rawKey, count);
        lastRawCitableKey = rawKey;
        const res = resolutionMap.get(`${rawKey}#${count}`);
        if (res !== undefined) {
          res.matched++;
          rowId = [...rowId.slice(0, -1), res.replacementLeaf];
        }
        lastResolvedCitableId = rowId;
      } else if (lastResolvedCitableId !== undefined) {
        // Same citable ID resumed immediately after an inline Position B <head>:
        // give the resumed half a deterministic suffix (`b`, `c`, ... or `_2`)
        // so both halves have unique `#sec-` anchors and gutters.
        const splitIdx = (positionBSplitCount.get(rawKey) ?? 0) + 1;
        positionBSplitCount.set(rawKey, splitIdx);
        const baseLeaf =
          lastResolvedCitableId[lastResolvedCitableId.length - 1];
        const suffixedLeaf = /[a-z]$/i.test(baseLeaf)
          ? `${baseLeaf}_${splitIdx + 1}`
          : `${baseLeaf}${String.fromCharCode(97 + splitIdx)}`;
        rowId = [...lastResolvedCitableId.slice(0, -1), suffixedLeaf];
      }
    }

    if (isSameRowAsPrevious) {
      const current = pendingRows[pendingRows.length - 1];
      if (witness && !current.witnesses.includes(witness)) {
        current.witnesses.push(witness);
      }
      if (isGapLine) {
        appendRuns(current.runs, runs, true);
        current.endsWithGap = true;
        mergeNextLineWithoutSpace = false;
        continue;
      }
      if (mergeNextLineWithoutSpace) {
        stripTrailingHyphen(current.runs);
        appendRuns(current.runs, runs, false);
      } else if (config?.capitulaIds?.has(rawKey) && /^[A-Z]/.test(plain)) {
        current.runs.push({
          text: "",
          editorial: false,
          serviusAuctus: false,
          fonts: [],
          isBr: true,
        });
        appendRuns(current.runs, runs, false);
      } else {
        appendRuns(current.runs, runs, true);
      }
      current.endsWithGap = false;
      mergeNextLineWithoutSpace = endsWithTrailingHyphen(runs);
      continue;
    }

    // Starting a new citable row: inspect carry-over from previous row.
    const pendingCarry = computePreviousRowCarryState();
    const prev = pendingRows[pendingRows.length - 1];
    if (
      prev !== undefined &&
      !prev.isHeading &&
      !prev.endsWithGap &&
      !isGapLine &&
      boundaryCarry !== "none"
    ) {
      stats.totalBoundaries++;
      if (pendingCarry === "unpunctuated") {
        stats.unpunctuatedBoundaries++;
      }
      if (pendingCarry === "hyphen") {
        const split = splitForCarryOver(runs, boundaryCarry, false);
        if (split !== undefined && split.carried.length > 0) {
          stripTrailingHyphen(prev.runs);
          appendRuns(prev.runs, split.carried, false);
          runs = split.remaining;
          stats.hyphenCarryCount++;
        }
      } else if (pendingCarry === "unpunctuated" && carryUnpunctuated) {
        const split = splitForCarryOver(runs, "clause", true);
        if (split !== undefined && split.carried.length > 0) {
          appendRuns(prev.runs, split.carried, true);
          runs = split.remaining;
          stats.unpunctuatedCarryCount++;
        }
      }
    }

    // If carry-over consumed the entire line in a prose row, skip creating an
    // empty row (subsequent lines with the same ID will still open it).
    if (runs.length === 0 && !isGapLine && !layout.isVerseWork) {
      mergeNextLineWithoutSpace = false;
      continue;
    }

    // Deduplicate repeated `0xe3` witness citations across consecutive verse
    // lines under the same parent (with no intervening heading) so each witness
    // appears once at the start of its fragment/run rather than on every line.
    let rowWitnesses: string[] = [];
    if (witness) {
      if (layout.isVerseWork) {
        const parent = rowId.length >= 2 ? rowId.slice(0, -1).join(".") : "";
        if (
          lastVerseWitness === undefined ||
          lastVerseWitness.parent !== parent ||
          lastVerseWitness.witness !== witness
        ) {
          rowWitnesses = [witness];
        }
        lastVerseWitness = { parent, witness };
      } else {
        rowWitnesses = [witness];
      }
    } else if (layout.isVerseWork) {
      lastVerseWitness = undefined;
    }

    pendingRows.push({
      id: rowId,
      rawKey,
      isHeading: false,
      runs,
      endsWithGap: isGapLine,
      witnesses: rowWitnesses,
    });
    mergeNextLineWithoutSpace = !isGapLine && endsWithTrailingHyphen(runs);
  }

  for (const [key, entry] of resolutionMap.entries()) {
    assert(
      entry.matched === 1,
      `${raw.workId}: expected nonContiguousIdResolution ${key} to match once, matched ${entry.matched} times`
    );
  }

  stats.unpunctuatedRatio =
    stats.totalBoundaries > 0
      ? stats.unpunctuatedBoundaries / stats.totalBoundaries
      : 0;

  // Build final XmlNode rows and track headingRows / editorialRows.
  const rows: ProcessedWork2["rows"] = [];
  const headingRows = new Set<number>();
  const editorialRows = new Set<number>();
  for (const pending of pendingRows) {
    const idx = rows.length;
    if (pending.isHeading) {
      headingRows.add(idx);
      if (isAllEditorial(pending.runs)) {
        editorialRows.add(idx);
      }
      rows.push([pending.id, buildRowNode(pending.runs, "head")]);
    } else {
      const finalRuns =
        pending.witnesses.length > 0
          ? [
              ...pending.runs,
              {
                text: " ",
                editorial: false,
                serviusAuctus: false,
                fonts: [],
              },
              {
                text: `[${pending.witnesses.join("; ")}]`,
                editorial: true,
                serviusAuctus: false,
                fonts: [],
              },
            ]
          : pending.runs;
      rows.push([pending.id, buildRowNode(finalRuns, "span")]);
    }
  }

  const cardStarts = computeCardStarts(
    rows,
    layout.textParts,
    headingRows,
    layout.isVerseWork,
    config
  );
  const pages = divideWork(rows, layout.textParts, headingRows, cardStarts, {
    attachMidWorkTopHeadings: true,
  });

  assertOutputInvariants(
    { rows, pages, textParts: layout.textParts },
    { headingRows, editorialRows }
  );
  validatePageCoverage(rows.length, pages, raw.workId);

  const work: ProcessedWork2 = {
    info: getDocumentInfo(raw, config),
    textParts: layout.textParts,
    rows,
    pages,
    navTree: buildNavTree(pages),
  };
  return { work, stats };
}

export function convertRawPhi(raw: PhiWorkJson): ProcessedWork2 {
  return convertRawPhiWithStats(raw).work;
}

export function processPhiJson(
  root: string = envVar("PHI_JSON_ROOT")
): ProcessedWork2[] {
  const worksDir = path.join(root, WORKS_SUBDIR);
  if (!fs.existsSync(worksDir)) {
    throw new Error(
      `PHI JSON works directory not found at ${worksDir}: point PHI_JSON_ROOT at a v2 phi-public-domain-json checkout.`
    );
  }
  const results: ProcessedWork2[] = [];
  const entries = fs
    .readdirSync(worksDir, { withFileTypes: true })
    .filter((d) => d.isFile() && d.name.endsWith(".json"))
    .map((d) => d.name)
    .sort();
  for (const name of entries) {
    const filePath = path.join(worksDir, name);
    const raw: PhiWorkJson = JSON.parse(fs.readFileSync(filePath, "utf8"));
    if (!ENABLED_PHI_WORKS.has(raw.workId)) {
      continue;
    }
    const { work, stats } = convertRawPhiWithStats(raw);
    if (stats.totalBoundaries > 0) {
      const pct = (stats.unpunctuatedRatio * 100).toFixed(1);
      console.log(
        `[PHI] ${stats.workId}: carry=${stats.boundaryCarry} hyphen=${stats.hyphenCarryCount} ` +
          `unpunct=${stats.unpunctuatedBoundaries}/${stats.totalBoundaries} (${pct}%) ` +
          `carriedUnpunct=${stats.unpunctuatedCarryCount}`
      );
    }
    results.push(work);
  }
  return results;
}
