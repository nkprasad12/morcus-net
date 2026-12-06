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
  /**
   * Treat a work whose `.IDT` leaf is `"line"` (e.g. Plautus *Argumenta*,
   * Iulius Valerius *Carmina*) as verse, preserving line breaks and leaf IDs.
   */
  isVerse?: boolean;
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
 * Author display name aliases mapping PHI 5.3 author spellings onto existing
 * Morcus author names so works by the same author share a single author slug
 * and `/library` card.
 */
export const PHI_AUTHOR_ALIASES: Readonly<Record<string, string>> = {
  "Annius Florus": "Florus, Lucius Annaeus",
  "Apuleius Madaurensis": "Apuleius",
  "Aulus Cornelius Celsus": "Celsus",
  "Aurelius Augustinus": "Augustine, Saint",
  "C. Iulius Caesar": "Julius Caesar",
  "C. Plinius Caecilius Secundus (Pliny the Younger)": "Pliny the Younger",
  "Claudius Caesar Germanicus": "Germanicus",
  "Gaius Suetonius Tranquillus": "C. Suetonius Tranquillus",
  "L. Annaeus Seneca Iunior (Seneca the Younger)": "L. Annaeus Seneca iunior",
  "M. Porcius Cato (Cato the Elder)": "Cato, Marcus Porcius",
  "Marcus Annaeus Lucanus": "Lucan",
  "Publius Ovidius Naso": "P. Ovidius Naso",
  "Quintus Tullius Cicero": "Q. Tullius Cicero",
};

/**
 * All 396 strict `<= 1930` public-domain PHI 5.3 works configured for the v2
 * ingestion pipeline: 2 baseline works, 13 structured-prose works, 10 major
 * scholia works (Servius & Porphyrio), 34 page/line prose treatises, and 337
 * verse and prose fragment works (Phases 3 & 4).
 */
export const STRICT_PD_PHI_WORKS: ReadonlySet<string> = new Set<string>([
  "phi-json-lat0004.001",
  "phi-json-lat0005.001",
  "phi-json-lat0007.001",
  "phi-json-lat0010.001",
  "phi-json-lat0013.001",
  "phi-json-lat0016.001",
  "phi-json-lat0022.003",
  "phi-json-lat0022.004",
  "phi-json-lat0022.005",
  "phi-json-lat0022.006",
  "phi-json-lat0022.007",
  "phi-json-lat0022.008",
  "phi-json-lat0022.009",
  "phi-json-lat0022.011",
  "phi-json-lat0022.012",
  "phi-json-lat0027.001",
  "phi-json-lat0028.001",
  "phi-json-lat0043.002",
  "phi-json-lat0043.003",
  "phi-json-lat0043.004",
  "phi-json-lat0043.006",
  "phi-json-lat0043.007",
  "phi-json-lat0046.001",
  "phi-json-lat0058.001",
  "phi-json-lat0061.001",
  "phi-json-lat0061.002",
  "phi-json-lat0064.001",
  "phi-json-lat0070.001",
  "phi-json-lat0076.001",
  "phi-json-lat0079.001",
  "phi-json-lat0091.001",
  "phi-json-lat0094.001",
  "phi-json-lat0094.002",
  "phi-json-lat0094.003",
  "phi-json-lat0097.001",
  "phi-json-lat0100.001",
  "phi-json-lat0103.001",
  "phi-json-lat0106.001",
  "phi-json-lat0112.001",
  "phi-json-lat0112.002",
  "phi-json-lat0112.003",
  "phi-json-lat0112.004",
  "phi-json-lat0112.005",
  "phi-json-lat0112.007",
  "phi-json-lat0116.001",
  "phi-json-lat0116.002",
  "phi-json-lat0117.001",
  "phi-json-lat0119.021",
  "phi-json-lat0119.022",
  "phi-json-lat0122.001",
  "phi-json-lat0125.001",
  "phi-json-lat0137.001",
  "phi-json-lat0143.001",
  "phi-json-lat0146.001",
  "phi-json-lat0149.001",
  "phi-json-lat0300.001",
  "phi-json-lat0303.001",
  "phi-json-lat0312.001",
  "phi-json-lat0315.001",
  "phi-json-lat0321.001",
  "phi-json-lat0327.001",
  "phi-json-lat0330.001",
  "phi-json-lat0400.001",
  "phi-json-lat0400.002",
  "phi-json-lat0400.003",
  "phi-json-lat0401.001",
  "phi-json-lat0402.001",
  "phi-json-lat0404.001",
  "phi-json-lat0405.001",
  "phi-json-lat0406.002",
  "phi-json-lat0409.001",
  "phi-json-lat0410.001",
  "phi-json-lat0412.001",
  "phi-json-lat0413.001",
  "phi-json-lat0413.002",
  "phi-json-lat0414.001",
  "phi-json-lat0416.001",
  "phi-json-lat0418.001",
  "phi-json-lat0418.002",
  "phi-json-lat0419.001",
  "phi-json-lat0420.001",
  "phi-json-lat0425.001",
  "phi-json-lat0432.001",
  "phi-json-lat0442.002",
  "phi-json-lat0448.004",
  "phi-json-lat0448.005",
  "phi-json-lat0448.006",
  "phi-json-lat0448.007",
  "phi-json-lat0448.008",
  "phi-json-lat0450.001",
  "phi-json-lat0451.001",
  "phi-json-lat0452.002",
  "phi-json-lat0456.001",
  "phi-json-lat0466.001",
  "phi-json-lat0474.061",
  "phi-json-lat0474.066",
  "phi-json-lat0474.067",
  "phi-json-lat0474.068",
  "phi-json-lat0474.069",
  "phi-json-lat0474.070",
  "phi-json-lat0474.073",
  "phi-json-lat0478.002",
  "phi-json-lat0484.001",
  "phi-json-lat0484.002",
  "phi-json-lat0486.001",
  "phi-json-lat0488.001",
  "phi-json-lat0492.001",
  "phi-json-lat0494.001",
  "phi-json-lat0496.001",
  "phi-json-lat0502.001",
  "phi-json-lat0514.001",
  "phi-json-lat0515.001",
  "phi-json-lat0518.001",
  "phi-json-lat0522.001",
  "phi-json-lat0524.001",
  "phi-json-lat0527.001",
  "phi-json-lat0528.001",
  "phi-json-lat0530.002",
  "phi-json-lat0532.001",
  "phi-json-lat0533.001",
  "phi-json-lat0533.002",
  "phi-json-lat0534.001",
  "phi-json-lat0538.001",
  "phi-json-lat0540.001",
  "phi-json-lat0546.001",
  "phi-json-lat0552.001",
  "phi-json-lat0552.002",
  "phi-json-lat0556.001",
  "phi-json-lat0558.001",
  "phi-json-lat0562.001",
  "phi-json-lat0564.001",
  "phi-json-lat0568.001",
  "phi-json-lat0574.001",
  "phi-json-lat0576.001",
  "phi-json-lat0576.002",
  "phi-json-lat0586.001",
  "phi-json-lat0587.001",
  "phi-json-lat0590.001",
  "phi-json-lat0591.001",
  "phi-json-lat0592.001",
  "phi-json-lat0596.001",
  "phi-json-lat0600.002",
  "phi-json-lat0616.001",
  "phi-json-lat0616.002",
  "phi-json-lat0618.001",
  "phi-json-lat0622.001",
  "phi-json-lat0624.001",
  "phi-json-lat0628.001",
  "phi-json-lat0630.001",
  "phi-json-lat0631.003",
  "phi-json-lat0634.001",
  "phi-json-lat0634.002",
  "phi-json-lat0636.001",
  "phi-json-lat0638.002",
  "phi-json-lat0640.001",
  "phi-json-lat0642.001",
  "phi-json-lat0644.001",
  "phi-json-lat0646.001",
  "phi-json-lat0646.002",
  "phi-json-lat0648.001",
  "phi-json-lat0650.001",
  "phi-json-lat0652.001",
  "phi-json-lat0656.002",
  "phi-json-lat0658.001",
  "phi-json-lat0661.001",
  "phi-json-lat0662.001",
  "phi-json-lat0664.001",
  "phi-json-lat0670.001",
  "phi-json-lat0670.002",
  "phi-json-lat0676.001",
  "phi-json-lat0678.001",
  "phi-json-lat0680.001",
  "phi-json-lat0682.001",
  "phi-json-lat0682.002",
  "phi-json-lat0684.001",
  "phi-json-lat0684.002",
  "phi-json-lat0684.003",
  "phi-json-lat0684.005",
  "phi-json-lat0684.006",
  "phi-json-lat0684.008",
  "phi-json-lat0684.010",
  "phi-json-lat0684.012",
  "phi-json-lat0684.013",
  "phi-json-lat0684.014",
  "phi-json-lat0684.015",
  "phi-json-lat0684.016",
  "phi-json-lat0684.017",
  "phi-json-lat0686.001",
  "phi-json-lat0694.001",
  "phi-json-lat0703.001",
  "phi-json-lat0709.001",
  "phi-json-lat0721.001",
  "phi-json-lat0724.001",
  "phi-json-lat0727.001",
  "phi-json-lat0800.001",
  "phi-json-lat0803.001",
  "phi-json-lat0803.002",
  "phi-json-lat0803.003",
  "phi-json-lat0803.004",
  "phi-json-lat0803.005",
  "phi-json-lat0809.001",
  "phi-json-lat0812.001",
  "phi-json-lat0812.003",
  "phi-json-lat0812.004",
  "phi-json-lat0812.005",
  "phi-json-lat0812.006",
  "phi-json-lat0812.007",
  "phi-json-lat0815.001",
  "phi-json-lat0824.001",
  "phi-json-lat0836.001",
  "phi-json-lat0836.003",
  "phi-json-lat0842.001",
  "phi-json-lat0845.001",
  "phi-json-lat0851.001",
  "phi-json-lat0854.001",
  "phi-json-lat0863.001",
  "phi-json-lat0866.001",
  "phi-json-lat0869.001",
  "phi-json-lat0869.002",
  "phi-json-lat0875.001",
  "phi-json-lat0878.001",
  "phi-json-lat0881.003",
  "phi-json-lat0884.001",
  "phi-json-lat0890.001",
  "phi-json-lat0905.002",
  "phi-json-lat0908.001",
  "phi-json-lat0917.002",
  "phi-json-lat0920.001",
  "phi-json-lat0923.001",
  "phi-json-lat0932.002",
  "phi-json-lat0938.001",
  "phi-json-lat0944.001",
  "phi-json-lat0959.011",
  "phi-json-lat0959.012",
  "phi-json-lat0963.002",
  "phi-json-lat0981.001",
  "phi-json-lat0981.004",
  "phi-json-lat0981.005",
  "phi-json-lat0987.001",
  "phi-json-lat0987.002",
  "phi-json-lat0990.001",
  "phi-json-lat0993.001",
  "phi-json-lat0996.003",
  "phi-json-lat1000.001",
  "phi-json-lat1005.001",
  "phi-json-lat1014.002",
  "phi-json-lat1017.016",
  "phi-json-lat1017.018",
  "phi-json-lat1023.001",
  "phi-json-lat1029.001",
  "phi-json-lat1032.001",
  "phi-json-lat1041.001",
  "phi-json-lat1047.001",
  "phi-json-lat1050.001",
  "phi-json-lat1103.001",
  "phi-json-lat1203.001",
  "phi-json-lat1209.001",
  "phi-json-lat1212.006",
  "phi-json-lat1218.001",
  "phi-json-lat1224.001",
  "phi-json-lat1227.001",
  "phi-json-lat1229.001",
  "phi-json-lat1229.002",
  "phi-json-lat1234.001",
  "phi-json-lat1234.002",
  "phi-json-lat1234.003",
  "phi-json-lat1234.004",
  "phi-json-lat1234.005",
  "phi-json-lat1234.006",
  "phi-json-lat1234.007",
  "phi-json-lat1234.008",
  "phi-json-lat1234.009",
  "phi-json-lat1234.010",
  "phi-json-lat1234.011",
  "phi-json-lat1234.012",
  "phi-json-lat1234.013",
  "phi-json-lat1234.014",
  "phi-json-lat1234.015",
  "phi-json-lat1234.016",
  "phi-json-lat1234.017",
  "phi-json-lat1234.018",
  "phi-json-lat1234.019",
  "phi-json-lat1236.001",
  "phi-json-lat1242.004",
  "phi-json-lat1248.017",
  "phi-json-lat1260.001",
  "phi-json-lat1279.001",
  "phi-json-lat1285.001",
  "phi-json-lat1291.001",
  "phi-json-lat1318.003",
  "phi-json-lat1327.001",
  "phi-json-lat1336.001",
  "phi-json-lat1339.001",
  "phi-json-lat1348.001",
  "phi-json-lat1348.002",
  "phi-json-lat1348.003",
  "phi-json-lat1348.005",
  "phi-json-lat1348.006",
  "phi-json-lat1357.002",
  "phi-json-lat1363.001",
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
  "phi-json-lat1380.001",
  "phi-json-lat1512.001",
  "phi-json-lat1512.002",
  "phi-json-lat1512.003",
  "phi-json-lat1512.004",
  "phi-json-lat1512.005",
  "phi-json-lat1512.006",
  "phi-json-lat1512.007",
  "phi-json-lat1515.001",
  "phi-json-lat1515.002",
  "phi-json-lat1518.001",
  "phi-json-lat1604.001",
  "phi-json-lat1672.001",
  "phi-json-lat1908.001",
  "phi-json-lat2000.001",
  "phi-json-lat2002.001",
  "phi-json-lat2002.002",
  "phi-json-lat2028.001",
  "phi-json-lat2097.001",
  "phi-json-lat2123.003",
  "phi-json-lat2300.001",
  "phi-json-lat2301.001",
  "phi-json-lat2302.001",
  "phi-json-lat2305.001",
  "phi-json-lat2335.001",
  "phi-json-lat2349.001",
  "phi-json-lat2349.002",
  "phi-json-lat2349.003",
  "phi-json-lat2349.004",
  "phi-json-lat2349.005",
  "phi-json-lat2349.006",
  "phi-json-lat2349.007",
  "phi-json-lat2434.001",
  "phi-json-lat2456.001",
  "phi-json-lat2468.001",
  "phi-json-lat9221.001",
  "phi-json-lat9254.001",
  "phi-json-lat9500.001",
  "phi-json-lat9500.002",
  "phi-json-lat9500.003",
  "phi-json-lat9500.004",
  "phi-json-lat9500.005",
  "phi-json-lat9500.006",
  "phi-json-lat9500.007",
  "phi-json-lat9500.008",
  "phi-json-lat9500.009",
  "phi-json-lat9500.010",
  "phi-json-lat9500.011",
  "phi-json-lat9500.012",
  "phi-json-lat9500.013",
  "phi-json-lat9500.014",
  "phi-json-lat9500.015",
  "phi-json-lat9500.016",
  "phi-json-lat9500.017",
  "phi-json-lat9500.018",
  "phi-json-lat9500.019",
  "phi-json-lat9500.020",
  "phi-json-lat9500.021",
  "phi-json-lat9500.022",
  "phi-json-lat9500.023",
  "phi-json-lat9500.024",
  "phi-json-lat9500.025",
  "phi-json-lat9500.026",
  "phi-json-lat9500.027",
  "phi-json-lat9500.028",
  "phi-json-lat9500.029",
  "phi-json-lat9500.030",
  "phi-json-lat9500.031",
  "phi-json-lat9500.032",
  "phi-json-lat9500.033",
  "phi-json-lat9500.034",
  "phi-json-lat9500.035",
  "phi-json-lat9500.036",
  "phi-json-lat9500.037",
  "phi-json-lat9500.039",
  "phi-json-lat9500.040",
  "phi-json-lat9500.041",
  "phi-json-lat9505.001",
  "phi-json-lat9505.002",
  "phi-json-lat9505.003",
  "phi-json-lat9505.004",
  "phi-json-lat9510.001",
]);

/**
 * The 2 PHI works already live in production prior to the strict-PD expansion:
 * Seneca (*Naturales Quaestiones*) and Suetonius (*De Vita Caesarum*).
 */
export const BASELINE_PHI_WORKS: ReadonlySet<string> = new Set<string>([
  "phi-json-lat1017.016",
  "phi-json-lat1348.001",
]);

/**
 * Works currently enabled for production ingestion by `processPhiJson()`.
 * Held at `BASELINE_PHI_WORKS` while the `/library` UX and corpus vetting for
 * the remaining 394 works in `STRICT_PD_PHI_WORKS` are finalized. Flip to
 * `STRICT_PD_PHI_WORKS` to enable the full set.
 */
export const ENABLED_PHI_WORKS: ReadonlySet<string> = BASELINE_PHI_WORKS;

/** Per-work overrides and audited collision resolutions. */
export const PHI_WORK_CONFIG: Readonly<Record<string, PhiWorkConfig>> = {
  // Suetonius, De Vita Caesarum (Ihm 1908): preserve existing "Book" label
  // instead of ".IDT" "Life", and opt into unpunctuated clause carry-over.
  "phi-json-lat1348.001": {
    textParts: ["Book", "Chapter", "Section"],
    carryUnpunctuated: true,
  },
  // Phase 1 author grouping & audited unpunctuated clause carry-over:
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
  // Plautus Argumenta (19 acrostic/non-acrostic iambic senarii works) and
  // Iulius Valerius Carmina: PHI `.IDT` tags their leaf as "line" instead of
  // "verse", so force verse mode to preserve metrical line breaks & acrostics.
  "phi-json-lat1234.001": { isVerse: true },
  "phi-json-lat1234.002": { isVerse: true },
  "phi-json-lat1234.003": { isVerse: true },
  "phi-json-lat1234.004": { isVerse: true },
  "phi-json-lat1234.005": { isVerse: true },
  "phi-json-lat1234.006": { isVerse: true },
  "phi-json-lat1234.007": { isVerse: true },
  "phi-json-lat1234.008": { isVerse: true },
  "phi-json-lat1234.009": { isVerse: true },
  "phi-json-lat1234.010": { isVerse: true },
  "phi-json-lat1234.011": { isVerse: true },
  "phi-json-lat1234.012": { isVerse: true },
  "phi-json-lat1234.013": { isVerse: true },
  "phi-json-lat1234.014": { isVerse: true },
  "phi-json-lat1234.015": { isVerse: true },
  "phi-json-lat1234.016": { isVerse: true },
  "phi-json-lat1234.017": { isVerse: true },
  "phi-json-lat1234.018": { isVerse: true },
  "phi-json-lat1234.019": { isVerse: true },
  "phi-json-lat1672.001": { isVerse: true },
  // Quintus Serenus, Liber Medicinalis, capitula: 64 Roman-numeral TOC entries.
  "phi-json-lat1515.002": {
    capitulaIds: new Set(["1"]),
  },
};
