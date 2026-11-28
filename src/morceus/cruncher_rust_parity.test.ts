import fs from "fs";
import os from "os";
import path from "path";
import { cleanLemma, crunchWord, MorceusCruncher } from "@/morceus/crunch";
import { CruncherRust } from "@/morceus/cruncher_rust";
import { MorceusTables } from "@/morceus/cruncher_tables";
import {
  CruncherOptions,
  type Cruncher,
  type CruncherTables,
  type CrunchResult,
  type LatinWordAnalysis,
} from "@/morceus/cruncher_types";
import {
  packWordInflectionData,
  wordInflectionDataToArray,
} from "@/morceus/inflection_data_utils";

interface RustCrunchResult {
  lemma: string;
  grammaticalData: number;
  stem?: unknown;
  end?: unknown;
}

const PARITY_OPTIONS: CruncherOptions = {
  ...CruncherOptions.DEFAULT,
  skipConsolidation: true,
};

function projectCrunchResult(r: CrunchResult) {
  return {
    lemma: r.lemma,
    form: r.form,
    isVerb: r.isVerb,
    relaxedCase: r.relaxedCase,
    relaxedVowelLengths: r.relaxedVowelLengths,
    enclitic: r.enclitic,
    tags: r.tags,
    internalTags:
      r.internalTags === undefined ? undefined : [...r.internalTags].sort(),
    grammaticalData: r.grammaticalData,
    display: wordInflectionDataToArray(r.grammaticalData).join(" "),
  };
}

function projectAnalyses(analyses: LatinWordAnalysis[]) {
  return analyses.map((a) => ({
    lemma: a.lemma,
    inflectedForms: a.inflectedForms.map((f) => ({
      form: f.form,
      inflectionData: f.inflectionData.map(projectCrunchResult),
    })),
  }));
}

describe("Morceus TS vs Rust parity", () => {
  let tmpDir: string;
  let tablesPath: string;
  let tables: CruncherTables;
  let tsCruncher: Cruncher;
  let rustCruncher: CruncherRust;
  let rustConsolidated: Cruncher;

  beforeAll(async () => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "morceus-parity-"));
    tablesPath = path.join(tmpDir, "morceusTables.json");
    await MorceusTables.save(undefined, tablesPath);
    tables = MorceusTables.make();
    tsCruncher = MorceusCruncher.make(tables);
    rustCruncher = new CruncherRust(tablesPath);
    rustConsolidated = rustCruncher.asCruncher();
  }, 30_000);

  afterAll(() => {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  function assertParity(
    word: string,
    expectResults: "non-empty" | "empty" | "any"
  ) {
    const tsPairs = crunchWord(word, tables, PARITY_OPTIONS).map((r) => [
      cleanLemma(r.lemma),
      packWordInflectionData(r.grammaticalData),
    ]);
    const rustRaw: RustCrunchResult[] = JSON.parse(
      rustCruncher.crunchWord(word)
    );
    for (const r of rustRaw) {
      expect(r.stem).toBeUndefined();
      expect(r.end).toBeUndefined();
    }
    const rustPairs = rustRaw.map((r) => [
      cleanLemma(r.lemma),
      r.grammaticalData,
    ]);

    expect(rustPairs).toEqual(tsPairs);

    const tsAnalyses = tsCruncher(word, CruncherOptions.DEFAULT);
    const rustAnalyses = rustConsolidated(word, CruncherOptions.DEFAULT);
    expect(projectAnalyses(rustAnalyses)).toEqual(projectAnalyses(tsAnalyses));

    if (expectResults === "non-empty") {
      expect(tsPairs.length).toBeGreaterThan(0);
      expect(tsAnalyses.length).toBeGreaterThan(0);
    } else if (expectResults === "empty") {
      expect(tsPairs).toEqual([]);
      expect(tsAnalyses).toEqual([]);
    }
  }

  it("matches on regular nouns, verbs, and adjectives", () => {
    for (const word of [
      "puella",
      "puellae",
      "servus",
      "marmor",
      "dies",
      "accepta",
      "acerbum",
      "abitum",
      "amare",
      "amat",
      "amaverunt",
      "bonus",
      "melior",
      "optimus",
      "fortis",
      "celer",
    ]) {
      assertParity(word, "non-empty");
    }
  });

  it("matches on irregular forms and stems", () => {
    for (const word of [
      "est",
      "sunt",
      "fero",
      "tulit",
      "latus",
      "volo",
      "vis",
      "vult",
      "plus",
      "plures",
      "senex",
      "senis",
      "compar",
      "complures",
      "ite",
      "eo",
    ]) {
      assertParity(word, "non-empty");
    }
  });

  it("matches on enclitics (-que, -ne, -ve)", () => {
    for (const word of [
      "armaque",
      "estne",
      "sive",
      "bonave",
      "aiuntque",
      "senatusque",
    ]) {
      assertParity(word, "non-empty");
    }
  });

  it("matches on V->U and V->u relaxation", () => {
    for (const word of ["Vt", "Vrbs", "Vbi", "Vnus", "Veni"]) {
      assertParity(word, "non-empty");
    }
  });

  it("matches on i/j and u/v relaxation", () => {
    for (const word of [
      "aiunt",
      "iam",
      "iustus",
      "uiuo",
      "seruus",
      "iuuenis",
      "uirtus",
    ]) {
      assertParity(word, "non-empty");
    }
  });

  it("matches on comp_only, no_fut, and no_fut_part filtering", () => {
    // comp_only stems/endings (e.g. euntur, didit, iens)
    for (const word of ["euntur", "didit", "iens"]) {
      assertParity(word, "any");
    }

    // no_fut (soleo: solebit/soliturus rejected; solitus allowed)
    // no_fut_part (ruo: ruturus rejected; rutus allowed)
    for (const word of ["solitus", "rutus"]) {
      assertParity(word, "non-empty");
    }
    for (const word of ["solebit", "soliturus", "ruturus"]) {
      assertParity(word, "empty");
    }
  });

  it("matches on adverbial gender forms", () => {
    for (const word of [
      "bene",
      "male",
      "celeriter",
      "fortiter",
      "facile",
      "optime",
      "magis",
      "maxime",
    ]) {
      assertParity(word, "non-empty");
    }
  });

  it("matches on mixed case inputs", () => {
    for (const word of [
      "Roma",
      "Gallus",
      "SENATUS",
      "SeNaTuS",
      "CAESAR",
      "Populus",
    ]) {
      assertParity(word, "non-empty");
    }
  });

  it("matches on trailing '*' editorial markers", () => {
    for (const word of ["est*", "ab*", "vi*", "marmor*", "servus*"]) {
      assertParity(word, "empty");
    }
  });

  it("supports CruncherRust.make and skipConsolidation", () => {
    const made = CruncherRust.make(tablesPath);
    expect(projectAnalyses(made("puella"))).toEqual(
      projectAnalyses(tsCruncher("puella", CruncherOptions.DEFAULT))
    );
    expect(projectAnalyses(made("puella", PARITY_OPTIONS))).toEqual(
      projectAnalyses(tsCruncher("puella", PARITY_OPTIONS))
    );
  });

  it("throws a clear error when tablesPath does not exist", () => {
    const missingPath = path.join(tmpDir, "does-not-exist.json");
    expect(() => new CruncherRust(missingPath)).toThrow(
      new RegExp(
        `Failed to read Morceus tables at '${missingPath}'.*--morceus_tables`
      )
    );
  });

  it("throws a clear JS Error instead of aborting on corrupt tables JSON", () => {
    const bogusPath = path.join(tmpDir, "bogus.json");
    fs.writeFileSync(bogusPath, '{"bogus":1}');
    expect(() => new CruncherRust(bogusPath)).toThrow(
      new RegExp(
        `Failed to parse Morceus tables JSON from '${bogusPath}'.*--morceus_tables`
      )
    );
  });

  it("rejects non-default lookup options", () => {
    expect(() => rustConsolidated("puella", { relaxCase: false })).toThrow(
      /CruncherRust only supports default CruncherOptions/
    );
  });
});
