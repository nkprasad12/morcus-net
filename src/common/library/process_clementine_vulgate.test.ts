import fs from "fs";
import os from "os";
import path from "path";
import { BIBLICAL_BOOKS } from "@/common/library/biblical_books";
import {
  cleanVulgateVerseText,
  CLEMENTINE_VULGATE_WORK_ID,
  convertClementineVulgate,
  processClementineVulgate,
} from "@/common/library/process_clementine_vulgate";
import { preprocessWorkToV2 } from "@/common/library/preprocess/work_preprocessor";
import { extractWorkMetadata } from "@/common/library/process_library";

function buildMinimal73BookTsv(overrides?: Map<string, string[]>): string {
  const lines: string[] = [];
  for (const book of BIBLICAL_BOOKS) {
    const custom = overrides?.get(book.usfm);
    if (custom) {
      lines.push(...custom);
    } else {
      lines.push(`${book.usfm} 1:1\tVerbum Domini in ${book.title}.`);
    }
  }
  return lines.join("\n") + "\n";
}

describe("cleanVulgateVerseText", () => {
  it("strips French spaces before : ; ? ! while preserving Clementine orthography", () => {
    expect(
      cleanVulgateVerseText(
        "Dixitque Deus : Fiat lux ; et quare ? Ecce ! In cælo cœpit Israël ejus Ægyptum."
      )
    ).toBe(
      "Dixitque Deus: Fiat lux; et quare? Ecce! In cælo cœpit Israël ejus Ægyptum."
    );
  });
});

describe("convertClementineVulgate", () => {
  it("parses all 73 canonical books, preserves orthography, and passes output invariants", () => {
    const tsv = buildMinimal73BookTsv(
      new Map([
        [
          "GEN",
          [
            "GEN 1:1\tIn principio creavit Deus cælum et terram.",
            "GEN 1:2\tTerra autem erat inanis : et tenebræ erant.",
            "GEN 2:1\tIgitur perfecti sunt cæli.",
          ],
        ],
        ["PSA", ["PSA 1:1\tBeatus vir.", "PSA 2:1\tQuare fremuerunt gentes ?"]],
        [
          "JHN",
          [
            "JHN 1:1\tIn principio erat Verbum.",
            "JHN 1:2\tHoc erat in principio apud Deum.",
          ],
        ],
      ])
    );

    const work = convertClementineVulgate(tsv);

    expect(work.info).toEqual({
      workId: CLEMENTINE_VULGATE_WORK_ID,
      author: "Vulgata Clementina",
      title: "Biblia Sacra Vulgata (Clementina, 1592)",
      shortTitle: "Biblia Sacra Vulgata",
      editor: "Sixto-Clementine Commission (1592)",
      attribution: "publicDomain",
      licence: "CC0 1.0 Universal (Public Domain Dedication)",
      sourceRef: ["https://github.com/nkprasad12/modern-douay-rheims"],
      citationStyle: "biblical",
    });
    expect(work.textParts).toEqual(["book", "chapter", "verse"]);
    expect(work.navTree.children).toHaveLength(73);
    expect(work.navTree.children[0].id).toEqual(["Gen"]);
    expect(work.navTree.children[72].id).toEqual(["Apoc"]);
    // 73 books + 1 extra chapter in GEN + 1 extra chapter in PSA = 75 pages.
    expect(work.pages).toHaveLength(75);
    expect(work.rows[0][0]).toEqual(["Gen", "1", "1"]);
    expect(work.rows[1][1].children).toEqual([
      "Terra autem erat inanis: et tenebræ erant.",
    ]);

    // Verify V2 preprocessing surfaces the CC0 licence and biblical page titles.
    const metadata = extractWorkMetadata(work.info.workId, work.info);
    expect(metadata.urlAuthor).toBe("vulgate");
    expect(metadata.urlName).toBe("biblia_sacra");
    expect(metadata.name).toBe("Biblia Sacra Vulgata");

    const v2 = preprocessWorkToV2(work, metadata);
    expect(v2.license).toBe("CC0 1.0 Universal (Public Domain Dedication)");
    expect(v2.citationStyle).toBe("biblical");
    expect(v2.pages[0].title).toBe("Genesis, Chapter 1");
    const ps2 = v2.pages.find(
      (p) => (Array.isArray(p.id) ? p.id.join(".") : p.id) === "Ps.2"
    );
    expect(ps2?.title).toBe("Psalm 2");
  });

  it("rejects missing canonical books", () => {
    expect(() =>
      convertClementineVulgate("GEN 1:1\tIn principio creavit Deus.\n")
    ).toThrow(/missing 72 canonical book/);
  });

  it("rejects malformed TSV lines", () => {
    expect(() => convertClementineVulgate("GEN 1:1 no tab here\n")).toThrow(
      /malformed TSV line/
    );
  });

  it("rejects unknown USFM book codes", () => {
    expect(() => convertClementineVulgate("XYZ 1:1\tUnknown book.\n")).toThrow(
      /unknown USFM book code "XYZ"/
    );
  });

  it("rejects out-of-order books", () => {
    const tsv = "EXO 1:1\tExodus.\nGEN 1:1\tGenesis.\n";
    expect(() => convertClementineVulgate(tsv)).toThrow(
      /out of canonical order/
    );
  });

  it("rejects non-contiguous chapters", () => {
    const tsv = buildMinimal73BookTsv(
      new Map([["GEN", ["GEN 1:1\tOne.", "GEN 3:1\tThree."]]])
    );
    expect(() => convertClementineVulgate(tsv)).toThrow(
      /non-contiguous chapter/
    );
  });

  it("rejects duplicate or non-increasing verses", () => {
    const tsv = buildMinimal73BookTsv(
      new Map([["GEN", ["GEN 1:1\tOne.", "GEN 1:1\tDuplicate."]]])
    );
    expect(() => convertClementineVulgate(tsv)).toThrow(/non-increasing verse/);
  });

  it("rejects empty verse text after trimming", () => {
    const tsv = buildMinimal73BookTsv(new Map([["GEN", ["GEN 1:1\t   "]]]));
    expect(() => convertClementineVulgate(tsv)).toThrow(/empty verse text/);
  });
});

describe("processClementineVulgate", () => {
  it("throws a clear error when the TSV file is missing", () => {
    expect(() =>
      processClementineVulgate("/nonexistent/vulgata_clementina_verses.tsv")
    ).toThrow(/VULGATE_RAW_PATH/);
  });

  it("reads and converts a TSV file from disk", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "vulgate-test-"));
    try {
      const filePath = path.join(dir, "vulgata_clementina_verses.tsv");
      fs.writeFileSync(filePath, buildMinimal73BookTsv(), "utf8");
      const work = processClementineVulgate(filePath);
      expect(work.info.workId).toBe(CLEMENTINE_VULGATE_WORK_ID);
      expect(work.pages).toHaveLength(73);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});
