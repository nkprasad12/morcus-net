import fs from "fs";
import os from "os";
import path from "path";
import { cleanLemma, crunchWord } from "@/morceus/crunch";
import { CruncherRust } from "@/morceus/cruncher_rust";
import { MorceusTables } from "@/morceus/cruncher_tables";
import { CruncherOptions, type CruncherTables } from "@/morceus/cruncher_types";
import { packWordInflectionData } from "@/morceus/inflection_data_utils";

interface RustCrunchResult {
  lemma: string;
  grammaticalData: number;
}

const PARITY_OPTIONS: CruncherOptions = {
  ...CruncherOptions.DEFAULT,
  skipConsolidation: true,
};

describe("Morceus TS vs Rust parity", () => {
  let tmpDir: string;
  let tables: CruncherTables;
  let rustCruncher: CruncherRust;

  beforeAll(async () => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "morceus-parity-"));
    const tablesPath = path.join(tmpDir, "morceusTables.json");
    await MorceusTables.save(undefined, tablesPath);
    tables = MorceusTables.make();
    rustCruncher = new CruncherRust(tablesPath);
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
    const rustPairs = rustRaw.map((r) => [
      cleanLemma(r.lemma),
      r.grammaticalData,
    ]);

    expect(rustPairs).toEqual(tsPairs);
    if (expectResults === "non-empty") {
      expect(tsPairs.length).toBeGreaterThan(0);
    } else if (expectResults === "empty") {
      expect(tsPairs).toEqual([]);
    }
  }

  it("matches on regular nouns, verbs, and adjectives", () => {
    for (const word of [
      "puella",
      "servus",
      "marmor",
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
});
