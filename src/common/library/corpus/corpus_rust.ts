import { assertType } from "@/common/assert";
import {
  CORPUS_DIR,
  MAX_QUERY_BODY_LENGTH,
  queryBodyLength,
  type CorpusQueryRequest,
} from "@/common/library/corpus/corpus_common";
import { singletonOf } from "@/common/misc_utils";
import { timed } from "@/common/timing/timed_invocation";
import { isNumber, matchesObject } from "@/web/utils/rpc/parsing";

function loadCorpusRustBindings(): any {
  try {
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    return require(`${process.cwd()}/build/corpus-rust-bindings`);
  } catch {
    throw "Missing Rust corpus bindings. Run `npm run setup-node-bindgen`.";
  }
}

export interface RustBuildCorpusConfig {
  inputDir: string;
  tablesPath: string;
  outputDir: string;
  jsonPathPrefix?: string;
  numThreads?: number;
}

export interface RustBuildCorpusStats {
  totalWorks: number;
  totalWords: number;
  numTokens: number;
  uniqueWords: number;
  uniqueLemmata: number;
  breaksHardPushes: number;
}

const isRustBuildCorpusStats = matchesObject<RustBuildCorpusStats>({
  totalWorks: isNumber,
  totalWords: isNumber,
  numTokens: isNumber,
  uniqueWords: isNumber,
  uniqueLemmata: isNumber,
  breaksHardPushes: isNumber,
});

/**
 * Builds the 7 core corpus files via the native Rust corpus builder NAPI binding.
 */
export function buildCorpusCore(
  config: RustBuildCorpusConfig
): RustBuildCorpusStats {
  const bindings = loadCorpusRustBindings();
  const raw: string = bindings.buildCorpusCore(
    config.inputDir,
    config.tablesPath,
    config.outputDir,
    config.jsonPathPrefix,
    config.numThreads
  );
  return assertType(JSON.parse(raw), isRustBuildCorpusStats);
}

/**
 * A query engine that uses Rust for querying the corpus.
 * This is a wrapper around the Rust implementation that allows it to be used in JavaScript.
 *
 * Build the Rust bindings with:
 * `npm run setup-node-bindgen`.
 *
 * The rust code is located in `corpus_rust/`.
 */
export class RustCorpusQueryEngine {
  private readonly engine: any;

  constructor(corpusDir: string) {
    const query_engine = loadCorpusRustBindings();
    this.engine = new query_engine.QueryEngineWrapper(corpusDir);
  }

  queryCorpus(request: CorpusQueryRequest): string {
    if (queryBodyLength(request.query) > MAX_QUERY_BODY_LENGTH) {
      throw new Error("Query is too long");
    }
    const contextLen = Math.max(1, Math.min(100, request.contextLen ?? 25));
    const pageData = request.pageData;
    return this.engine.query(
      request.query,
      pageData === undefined ? undefined : JSON.stringify(pageData),
      request.pageSize ?? 50,
      contextLen,
      request.strictMode ?? false
    );
  }
}

export interface CorpusQueryHandler {
  initialize: () => void;
  runQuery: (request: CorpusQueryRequest) => string;
}

export function rustCorpusApiHandler(): CorpusQueryHandler {
  const engine = singletonOf(() =>
    timed(() => new RustCorpusQueryEngine(CORPUS_DIR), "Rust corpus init")
  );
  return {
    initialize: () => engine.get(),
    runQuery: (request) => engine.get().queryCorpus(request),
  };
}
