/**
 * Schema types, enabled-work allowlist, and per-work configuration for the
 * v2 PHI 5.3 JSON ingestion pipeline (`$PHI_JSON_ROOT/works/lat*.json`).
 */

export interface PhiEditionInfo {
  publishedTitle: string;
  editor: string;
  publishedYear: number;
  rawBib?: string;
  sourceEdition: string;
  pdStatus: "PD_STRICT" | "PD_REPRINT";
}

/** Structural PHI Beta Code brace scope numbers (0 = bare {}/{0}, 1 = {1}, 43 = {43} Servius Auctus). */
export type PhiScopeCode = 0 | 1 | 43;

/** Structural PHI Beta Code font/style codes (1 = &1 bold, 3 = &3 italic, 7 = &7 smallcaps, "overline" = <0>). */
export type PhiFontCode = 1 | 3 | 7 | "overline";

/**
 * Decoded inline text segment carrying structural PHI scope/font state.
 * Orthogonal fields preserve arbitrary nesting (e.g., `&7` lemma inside `{43}` Servius Auctus).
 */
export interface PhiDecodedSpan {
  text: string;
  /** Active enclosing `{N` ... `}N` scope numbers, sorted ascending (e.g. `[43]`, `[1]`, `[1, 43]`). */
  scopes?: PhiScopeCode[];
  /** Active font/style codes (e.g. `[7]`, `[1]`, `["overline"]`). */
  fonts?: PhiFontCode[];
}

/** Fast path: plain string when no scopes/fonts are active on a line (>90% of lines). */
export type PhiLineContent = string | (string | PhiDecodedSpan)[];

export type PhiDecodedLine =
  | [id: string[], content: PhiLineContent]
  | [id: string[], content: PhiLineContent, desc: Record<string, string>];

export interface PhiWorkJson {
  schemaVersion: 2;
  layer: "work";
  workId: string;
  authorCode: string;
  workCode: string;
  author: string;
  title: string;
  edition: PhiEditionInfo;
  idtLevels: string[];
  lines: PhiDecodedLine[];
}

export type PhiBoundaryCarryMode = "clause" | "word" | "none";

export interface NonContiguousIdResolution {
  /** Dot-joined citable row ID that recurs non-contiguously (e.g. "1.72"). */
  id: string;
  /** 1-based occurrence index of the non-contiguous run (e.g. 2 for the second run). */
  occurrence: number;
  /** Replacement leaf ID part (e.g. "72b" -> row ID becomes "1.72b"). */
  replacementLeaf: string;
}

export interface PhiWorkConfig {
  /** Override author display name to match existing Morcus author grouping. */
  author?: string;
  /** Override work display title if needed. */
  title?: string;
  /** Override editor display name when upstream metadata is generic. */
  editor?: string;
  /** Override derived `textParts` labels (e.g. Suetonius `"Life"` -> `"Book"`). */
  textParts?: string[];
  /** Override default boundary carry-over mode. */
  boundaryCarry?: PhiBoundaryCarryMode;
  /**
   * When true (with `boundaryCarry === "clause"`), carry continuation clauses
   * across unpunctuated section boundaries even without a trailing hyphen.
   */
  carryUnpunctuated?: boolean;
  /** Explicit range-page chunk size (rows per page, parent-scoped in multi-level works). */
  chunkSize?: number;
  /**
   * Target words per range page, parent-scoped in multi-level works. Each parent
   * (e.g. a book of Servius) is divided into `Math.max(1, Math.round(words / chunkWords))`
   * balanced chunks so pages have even weight and no tiny book-tail pages.
   */
  chunkWords?: number;
  /** Explicit per-ID resolutions for audited non-contiguous citable ID collisions. */
  nonContiguousIdResolutions?: readonly NonContiguousIdResolution[];
  /**
   * Dot-joined citable row IDs whose lines form a capitula/table-of-contents
   * list (e.g. Varro RR `1.ca.1`): insert `<br/>` before each new capitalized
   * entry instead of collapsing into a single wall-of-text paragraph.
   */
  capitulaIds?: ReadonlySet<string>;
  /**
   * Standalone line patterns that are manuscript subscriptions/paratext lacking
   * `{1}` in raw PHI, to be wrapped as `<span kind="editorial">`.
   */
  editorialLinePatterns?: readonly RegExp[];
}

export interface PhiCarryOverStats {
  workId: string;
  idtLevels: string[];
  boundaryCarry: PhiBoundaryCarryMode;
  carryUnpunctuated: boolean;
  totalBoundaries: number;
  hyphenCarryCount: number;
  unpunctuatedBoundaries: number;
  unpunctuatedCarryCount: number;
  unpunctuatedRatio: number;
}

/**
 * Works currently enabled for production ingestion by `processPhiJson()`.
 * Includes the 2 regenerated baseline works (`1017.016`, `1348.001`),
 * 13 structured-prose works, 10 major scholia works (Servius & Porphyrio),
 * and 34 page/line prose treatises and commentaries (59 works total).
 */
export const ENABLED_PHI_WORKS: ReadonlySet<string> = new Set<string>([
  // Baseline (regenerated in v2)
  "phi-json-lat1017.016",
  "phi-json-lat1348.001",
  // Structured Prose (13 works)
  "phi-json-lat0022.006",
  "phi-json-lat0425.001",
  "phi-json-lat0474.068",
  "phi-json-lat0474.070",
  "phi-json-lat0474.073",
  "phi-json-lat0631.003",
  "phi-json-lat0684.001",
  "phi-json-lat0684.002",
  "phi-json-lat0684.003",
  "phi-json-lat0684.012",
  "phi-json-lat0845.001",
  "phi-json-lat1014.002",
  "phi-json-lat1380.001",
  // Major Scholia: Servius & Porphyrio (10 works)
  "phi-json-lat1512.001",
  "phi-json-lat1512.002",
  "phi-json-lat1512.003",
  "phi-json-lat1512.004",
  "phi-json-lat1512.005",
  "phi-json-lat1512.006",
  "phi-json-lat1512.007",
  "phi-json-lat2349.005",
  "phi-json-lat2349.006",
  "phi-json-lat2349.007",
  // Prose treatises, commentaries, and grammarians (34 works)
  "phi-json-lat0803.001",
  "phi-json-lat0803.002",
  "phi-json-lat0803.003",
  "phi-json-lat0803.004",
  "phi-json-lat0803.005",
  "phi-json-lat0812.003",
  "phi-json-lat0812.004",
  "phi-json-lat0812.005",
  "phi-json-lat0812.006",
  "phi-json-lat0812.007",
  "phi-json-lat0963.002",
  "phi-json-lat1227.001",
  "phi-json-lat1229.001",
  "phi-json-lat1229.002",
  "phi-json-lat1236.001",
  "phi-json-lat1363.002",
  "phi-json-lat1370.001",
  "phi-json-lat1370.002",
  "phi-json-lat1370.003",
  "phi-json-lat1370.004",
  "phi-json-lat1374.001",
  "phi-json-lat1377.001",
  "phi-json-lat1377.002",
  "phi-json-lat1377.003",
  "phi-json-lat1377.004",
  "phi-json-lat1377.005",
  "phi-json-lat1377.006",
  "phi-json-lat1377.007",
  "phi-json-lat1377.008",
  "phi-json-lat2335.001",
  "phi-json-lat2349.001",
  "phi-json-lat2349.002",
  "phi-json-lat2349.003",
  "phi-json-lat2349.004",
]);

/** Per-work overrides and audited collision resolutions. */
export const PHI_WORK_CONFIG: Readonly<Record<string, PhiWorkConfig>> = {
  // Suetonius, De Vita Caesarum (Ihm 1908): preserve existing "Book" label
  // instead of ".IDT" "Life", and opt into unpunctuated clause carry-over.
  "phi-json-lat1348.001": {
    textParts: ["Book", "Chapter", "Section"],
    carryUnpunctuated: true,
  },
  // Phase 1 author grouping & audited unpunctuated clause carry-over:
  "phi-json-lat0022.006": {
    author: "Cato, Marcus Porcius",
  },
  "phi-json-lat0474.073": {
    author: "Pseudo-Cicero",
    carryUnpunctuated: true,
    editorialLinePatterns: [
      /^\[M\. Tulli Ciceronis ad Herennium liber [IVX]+\]$/,
    ],
  },
  "phi-json-lat0631.003": {
    author: "Sallust",
  },
  "phi-json-lat0684.001": {
    carryUnpunctuated: true,
  },
  "phi-json-lat0684.002": {
    carryUnpunctuated: true,
    capitulaIds: new Set(["1.ca.1"]),
  },
  "phi-json-lat0845.001": {
    author: "Columella",
    carryUnpunctuated: true,
  },
  "phi-json-lat1014.002": {
    author: "Seneca the Elder",
  },
  "phi-json-lat1380.001": {
    editor: "P. Mihaileanu",
  },
  // Prose treatises & grammarians: balanced range-page chunking and subscriptions.
  "phi-json-lat0963.002": {
    chunkSize: 10,
  },
  "phi-json-lat1236.001": {
    chunkSize: 8,
  },
  "phi-json-lat1370.001": {
    chunkSize: 11,
  },
  "phi-json-lat1374.001": {
    chunkSize: 13,
  },
  "phi-json-lat1377.002": {
    editorialLinePatterns: [/^explicit de accentibus\.$/],
  },
  // Audited non-contiguous citable ID collisions (§4.7):
  // Ilias Latina: line 874 appears bracketed before 873 and again in place after 873.
  "phi-json-lat0890.001": {
    nonContiguousIdResolutions: [
      { id: "874", occurrence: 1, replacementLeaf: "874a" },
    ],
  },
  // Porphyrio, In Horati Epistulas: 1.19.47 appears before and after 1.19.46.
  "phi-json-lat1512.006": {
    nonContiguousIdResolutions: [
      { id: "1.19.47", occurrence: 2, replacementLeaf: "47b" },
    ],
  },
  // Servius, In Georgicon Libros (52.6k w): balanced book-scoped chunks + 1.72 collision.
  "phi-json-lat2349.007": {
    chunkWords: 5500,
    nonContiguousIdResolutions: [
      { id: "1.72", occurrence: 2, replacementLeaf: "72b" },
    ],
  },
  // Servius, In Vergilii Aeneidos Libros (288k w): balanced book-scoped chunks.
  "phi-json-lat2349.005": {
    chunkWords: 5500,
  },
};
