import {
  isArray,
  isBoolean,
  isNumber,
  isPair,
  isString,
  isTriplet,
  matchesObject,
  maybeUndefined,
} from "@/web/utils/rpc/parsing";

/** A corpus query, as the server-side engine takes it. */
export interface CorpusQueryRequest {
  query: string;
  pageData?: PageData;
  pageSize?: number;
  contextLen?: number;
  strictMode?: boolean;
}

/**
 * The longest a query (in the engine's syntax) may be, not counting its `[...]`
 * scope prefix: the scope narrows a search and adds almost no engine work, so
 * only the search terms count.
 */
export const MAX_QUERY_BODY_LENGTH = 100;

/** The length of an engine query without its leading `[...]` scope prefix. */
export function queryBodyLength(query: string): number {
  return query.replace(/^\s*\[[^\]]*\]\s*/, "").length;
}

export const CORPUS_DIR = "build/corpus";
export const CORPUS_FILE = `latin_corpus.json`;
const CORPUS_SUGGESTION_PREFIX = "latin_corpus_suggestions";
export const CORPUS_AUTHORS_LIST = `${CORPUS_SUGGESTION_PREFIX}_authors.json`;
export const CORPUS_LEMMATA_DB = `${CORPUS_SUGGESTION_PREFIX}_lemmata.db`;

// // // // // // // // // //
// Corpus Result Types   //
// // // // // // // // // //

interface CorpusQueryMatchMetadata {
  workId: string;
  workName: string;
  author: string;
  leaders: [string, number, number][];
}

const isCorpusQueryMatchMetadata = matchesObject<CorpusQueryMatchMetadata>({
  workId: isString,
  workName: isString,
  author: isString,
  leaders: isArray(isTriplet(isString, isNumber, isNumber)),
});

export interface CorpusQueryMatch {
  metadata: CorpusQueryMatchMetadata;
  text: [content: string, isMatchText: boolean][];
}

const isCorpusQueryMatch = matchesObject<CorpusQueryMatch>({
  metadata: isCorpusQueryMatchMetadata,
  text: isArray(isPair(isString, isBoolean)),
});

export interface PageData {
  resultIndex: number;
  resultId: number;
  candidateIndex: number;
}

const isPageData = matchesObject<PageData>({
  resultIndex: isNumber,
  resultId: isNumber,
  candidateIndex: isNumber,
});

interface QueryGlobalInfo {
  estimatedResults: number;
}

const isQueryGlobalInfo = matchesObject<QueryGlobalInfo>({
  estimatedResults: isNumber,
});

export interface CorpusQueryResult {
  matches: CorpusQueryMatch[];
  resultStats: QueryGlobalInfo;
  nextPage?: PageData;
  timing?: [string, number][];
}

export namespace CorpusQueryResult {
  export const isMatch = matchesObject<CorpusQueryResult>({
    matches: isArray(isCorpusQueryMatch),
    resultStats: isQueryGlobalInfo,
    nextPage: maybeUndefined(isPageData),
    timing: maybeUndefined(isArray(isPair(isString, isNumber))),
  });
}

// // // // // // // // // //
// Corpus Interface Types  //
// // // // // // // // // //

/** Defines a work that the corpus can consume. */
export interface CorpusInputWork {
  /** The unique ID of the work. */
  id: string;
  /** The name of the work. */
  workName: string;
  /** Optional short display title used for deterministic ordering. */
  shortTitle?: string;
  /** The author of the work. */
  author: string;
  /** A short and single-word code for the author. */
  authorCode: string;
  /** The text of the work, optionally broken down into chunks. */
  rows: string[];
  /** IDs for each row in the work. */
  rowIds: string[][];
  /** The depth of leaf sections in the work. */
  sectionDepth: number;
}

export interface CorpusWorkData {
  author: string;
  name: string;
}

export type CorpusWorkLookupEntry = [
  id: string,
  rowData: [rowId: string, startTokenId: number, endTokenId: number][],
  workData: CorpusWorkData
];

export interface CorpusAuthorsSource {
  /** Data about each work in the corpus. */
  workLookup: CorpusWorkLookupEntry[];
  /** Maps author names to their ranges in the `workLookup` array. */
  authorLookup: Record<string, [startIdx: number, endIdx: number]>;
}
