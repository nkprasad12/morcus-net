import { assert } from "@/common/assert";
import { MorceusCruncher } from "@/morceus/crunch";
import {
  CruncherOptions,
  type Cruncher,
  type CrunchResult,
} from "@/morceus/cruncher_types";
import { unpackWordInflectionData } from "@/morceus/inflection_data_utils";

export const DEFAULT_MORCEUS_TABLES_PATH =
  "build/morceus/processed/morceusTables.json";

interface WireCrunchResult {
  lemma: string;
  form: string;
  relaxedCase?: true;
  relaxedVowelLengths?: true;
  enclitic?: string;
  isVerb?: boolean;
  grammaticalData: number;
  tags?: string[];
  internalTags?: string[];
}

interface NativeCruncherInstance {
  crunch(word: string): string;
  loadError(): string | undefined | null;
}

interface NativeCruncherBinding {
  Cruncher: new (tablesPath: string) => NativeCruncherInstance;
}

function assertDefaultRustOptions(options?: CruncherOptions): void {
  if (options === undefined) {
    return;
  }
  assert(
    (options.vowelLength === undefined ||
      options.vowelLength === CruncherOptions.DEFAULT.vowelLength) &&
      (options.relaxCase === undefined ||
        options.relaxCase === CruncherOptions.DEFAULT.relaxCase) &&
      (options.relaxIandJ === undefined ||
        options.relaxIandJ === CruncherOptions.DEFAULT.relaxIandJ) &&
      (options.relaxUandV === undefined ||
        options.relaxUandV === CruncherOptions.DEFAULT.relaxUandV) &&
      (options.handleEnclitics === undefined ||
        options.handleEnclitics === CruncherOptions.DEFAULT.handleEnclitics),
    `CruncherRust only supports default CruncherOptions (got ${JSON.stringify(
      options
    )})`
  );
}

function unpackWireResult(raw: WireCrunchResult): CrunchResult {
  const result: CrunchResult = {
    lemma: raw.lemma,
    form: raw.form,
    isVerb: raw.isVerb,
    grammaticalData: unpackWordInflectionData(raw.grammaticalData),
  };
  if (raw.relaxedCase === true) {
    result.relaxedCase = true;
  }
  if (raw.relaxedVowelLengths === true) {
    result.relaxedVowelLengths = true;
  }
  if (raw.enclitic !== undefined) {
    result.enclitic = raw.enclitic;
  }
  if (raw.tags !== undefined) {
    result.tags = raw.tags;
  }
  if (raw.internalTags !== undefined) {
    result.internalTags = raw.internalTags;
  }
  return result;
}

/**
 * A morphological analyzer backed by the Rust `morceus` crate via NAPI,
 * paired with the standard TypeScript consolidation and grouping shell.
 *
 * Build the Rust bindings with:
 * `npm run setup-node-bindgen`
 *
 * Build the Morceus tables with:
 * `./morcus.sh build --morceus_tables`
 */
export class CruncherRust {
  private readonly cruncher: NativeCruncherInstance;

  constructor(tablesPath?: string) {
    const resolvedPath = tablesPath ?? DEFAULT_MORCEUS_TABLES_PATH;
    let rustBinding: NativeCruncherBinding;
    try {
      // eslint-disable-next-line @typescript-eslint/no-require-imports
      rustBinding = require(`${process.cwd()}/build/corpus-rust-bindings`);
    } catch {
      throw new Error(
        "Missing Rust morceus bindings. Run `npm run setup-node-bindgen`."
      );
    }
    this.cruncher = new rustBinding.Cruncher(resolvedPath);
    const loadError = this.cruncher.loadError();
    if (loadError !== undefined && loadError !== null) {
      throw new Error(loadError);
    }
  }

  /** Returns the raw JSON string from the Rust NAPI cruncher (unconsolidated). */
  crunchWord(word: string): string {
    return this.cruncher.crunch(word);
  }

  /** Returns unpacked raw (unconsolidated) `CrunchResult` entries from Rust. */
  crunchRaw(word: string): CrunchResult[] {
    const wireResults: WireCrunchResult[] = JSON.parse(
      this.cruncher.crunch(word)
    );
    return wireResults.map(unpackWireResult);
  }

  /**
   * Returns a `MorceusCruncher`-compatible `Cruncher` function running Rust
   * lookup followed by the standard TS consolidation and grouping pipeline.
   *
   * Note: the underlying NAPI binding always runs `CruncherOptions::default()`;
   * `options?.skipConsolidation` is respected in TS, while non-default lookup
   * options will throw an assertion error.
   */
  asCruncher(): Cruncher {
    return MorceusCruncher.fromRawCruncher((word, options) => {
      assertDefaultRustOptions(options);
      return this.crunchRaw(word);
    });
  }

  /** Convenience factory matching `MorceusCruncher.make`. */
  static make(tablesPath?: string): Cruncher {
    return new CruncherRust(tablesPath).asCruncher();
  }
}
