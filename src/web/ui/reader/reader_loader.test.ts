import {
  LatinWorks,
  WORK_ID_ALIASES,
} from "@/common/library/library_constants";
import type { V2PreprocessedWork } from "@/common/library/preprocess/preprocessed_types";
import { preprocessWorkToV2 } from "@/common/library/preprocess/work_preprocessor";
import { BIBLICAL_BOOKS } from "@/common/library/biblical_books";
import { convertClementineVulgate } from "@/common/library/process_clementine_vulgate";
import { convertTheLatinLibraryWork } from "@/common/library/process_thelatinlibrary";
import { getDifferentialCitationLabel } from "@/web/ui/reader/reader_types.server";
import {
  getV2LibrarySummaries,
  getV2Work,
  LEGACY_AUTHOR_SLUGS,
  resolvePageInWork,
  saveV2LibraryDb,
  V2LibraryDbWriter,
} from "@/web/ui/reader/reader_loader.server";
import fs from "fs";
import os from "os";
import path from "path";

const OLD_DE_OFFICIIS = "phi0474.phi055.perseus-lat1";

function fakeWork(id: string, urlName: string): V2PreprocessedWork {
  return {
    id,
    title: urlName,
    author: "M. Tullius Cicero",
    urlAuthor: "cicero",
    urlName,
    attribution: "perseus",
    hasMacra: false,
    hasTranslation: false,
    textParts: ["book", "section"],
    paginationDepth: 1,
    tocHtml: "",
    pages: [
      {
        id: ["1"],
        title: "Book 1",
        sectionCount: 1,
        citationRange: ["1.1", "1.1"],
        singleHtml: "<p>Quamquam te, Marce fili</p>",
      },
    ],
  };
}

describe("work id aliases", () => {
  let libDir = "";

  beforeEach(() => {
    libDir = fs.mkdtempSync(path.join(os.tmpdir(), "reader-loader-test-"));
  });

  afterEach(() => {
    fs.rmSync(libDir, { recursive: true, force: true });
  });

  test("an old id resolves to its successor", async () => {
    expect(WORK_ID_ALIASES[OLD_DE_OFFICIIS]).toBe(
      LatinWorks.CICERO_DE_OFFICIIS
    );
    saveV2LibraryDb(libDir, [
      fakeWork(LatinWorks.CICERO_DE_OFFICIIS, "de_officiis"),
    ]);

    const work = await getV2Work(OLD_DE_OFFICIIS, libDir);

    expect(work?.id).toBe(LatinWorks.CICERO_DE_OFFICIIS);
    expect(work?.pages[0].singleHtml).toContain("Marce fili");
  });

  test("an old id whose successor is not in the library is not found", async () => {
    saveV2LibraryDb(libDir, [fakeWork(LatinWorks.CAESAR_DBG, "dbg")]);

    expect(await getV2Work(OLD_DE_OFFICIIS, libDir)).toBeNull();
  });

  test("a work still shipped under an aliased id wins over the alias", async () => {
    saveV2LibraryDb(libDir, [
      fakeWork(OLD_DE_OFFICIIS, "old_de_officiis"),
      fakeWork(LatinWorks.CICERO_DE_OFFICIIS, "de_officiis"),
    ]);

    expect((await getV2Work(OLD_DE_OFFICIIS, libDir))?.id).toBe(
      OLD_DE_OFFICIIS
    );
  });
});

describe("legacy author slugs", () => {
  let libDir = "";

  beforeEach(() => {
    libDir = fs.mkdtempSync(path.join(os.tmpdir(), "reader-loader-test-"));
  });

  afterEach(() => {
    fs.rmSync(libDir, { recursive: true, force: true });
  });

  function senecaWork(id: string, urlName: string): V2PreprocessedWork {
    return {
      ...fakeWork(id, urlName),
      author: "Seneca, Lucius Annaeus",
      urlAuthor: "seneca_younger",
    };
  }

  test("Seneca's old author slug resolves to the work", async () => {
    expect(LEGACY_AUTHOR_SLUGS.get("seneca_younger")).toContain(
      "seneca,_lucius_annaeus"
    );
    saveV2LibraryDb(libDir, [
      senecaWork("phi1017.phi014.perseus-lat2", "de_clementia"),
    ]);

    const legacy = await getV2Work(
      "seneca,_lucius_annaeus/de_clementia",
      libDir
    );
    const canonical = await getV2Work("seneca_younger/de_clementia", libDir);

    expect(legacy?.id).toBe("phi1017.phi014.perseus-lat2");
    expect(canonical?.id).toBe("phi1017.phi014.perseus-lat2");
  });

  test("other authors get no legacy slug", async () => {
    saveV2LibraryDb(libDir, [
      fakeWork(LatinWorks.CICERO_DE_OFFICIIS, "de_officiis"),
    ]);

    expect(
      await getV2Work("seneca,_lucius_annaeus/de_officiis", libDir)
    ).toBeNull();
  });
});

describe("resolvePageInWork section fallback", () => {
  function lineWork(lineCount: number): V2PreprocessedWork {
    const lines = Array.from(
      { length: lineCount },
      (_, i) => `<span id="sec-${i + 1}">versus ${i + 1}</span>`
    );
    return {
      ...fakeWork("phi0690.phi001.perseus-lat2", "ciris"),
      textParts: ["line"],
      paginationDepth: 1,
      pages: [
        {
          id: ["1"],
          title: `Lines 1–${lineCount}`,
          sectionCount: lineCount,
          citationRange: ["1", `${lineCount}`],
          singleHtml: lines.join(""),
        },
      ],
    };
  }

  test("a line in a single-page line work finds its page", () => {
    const work = lineWork(80);

    expect(resolvePageInWork(work, "57")).toMatchObject({
      pageIndex: 0,
      matched: true,
    });
  });

  test("a line the work lacks still misses", () => {
    const work = lineWork(80);

    expect(resolvePageInWork(work, "81").matched).toBe(false);
    // `sec-5` must not match inside `sec-57`.
    const onlyLine57: V2PreprocessedWork = {
      ...work,
      pages: [{ ...work.pages[0], singleHtml: '<span id="sec-57">x</span>' }],
    };
    expect(resolvePageInWork(onlyLine57, "5").matched).toBe(false);
    expect(resolvePageInWork(onlyLine57, "57").matched).toBe(true);
  });

  test("finds the right page among several", () => {
    const work: V2PreprocessedWork = {
      ...fakeWork("phi0959.phi001.perseus-lat2", "amores"),
      pages: [
        {
          id: ["1"],
          title: "Book 1",
          sectionCount: 1,
          citationRange: ["a1", "a1"],
          singleHtml: '<span id="sec-a1">x</span>',
        },
        {
          id: ["2"],
          title: "Book 2",
          sectionCount: 1,
          citationRange: ["b7", "b7"],
          singleHtml: '<span id="sec-b7">y</span>',
        },
      ],
    };

    expect(resolvePageInWork(work, "b7")).toMatchObject({
      pageIndex: 1,
      matched: true,
    });
  });

  test("resolves a bare section number in a chapter.section work", () => {
    const work: V2PreprocessedWork = {
      ...fakeWork("phi0474.phi038.perseus-lat2", "brutus"),
      textParts: ["chapter", "section"],
      paginationDepth: 1,
      pages: [
        {
          id: ["40"],
          title: "Chapter 40",
          sectionCount: 2,
          citationRange: ["40.148", "40.149"],
          singleHtml:
            '<span id="sec-40.148">a</span><span id="sec-40.149">b</span>',
        },
        {
          id: ["41"],
          title: "Chapter 41",
          sectionCount: 2,
          citationRange: ["41.150", "41.151"],
          singleHtml:
            '<span id="sec-41.150">c</span><span id="sec-41.151">d</span>',
        },
      ],
    };

    expect(resolvePageInWork(work, "150")).toMatchObject({
      pageIndex: 1,
      matched: true,
    });
  });

  test("resolves roman_law compact pr and Digest Books 30–32 Title 0 elided citations", async () => {
    const digest: V2PreprocessedWork = {
      ...fakeWork("tll.justinian.digest", "digest"),
      author: "Justinian",
      urlAuthor: "justinian",
      textParts: ["book", "title", "lex", "paragraph"],
      paginationDepth: 2,
      citationStyle: "roman_law",
      pages: [
        {
          id: ["1", "1"],
          title: "Book 1, Title 1",
          sectionCount: 2,
          citationRange: ["1.1.1pr", "1.1.1.1"],
          singleHtml:
            '<div class="reader-section" id="sec-1.1.1pr"><span id="sec-1.1.1.pr"></span></div>',
        },
        {
          id: ["30", "0"],
          title: "Book 30",
          sectionCount: 3,
          citationRange: ["30.1pr", "30.79.1"],
          singleHtml:
            '<div class="reader-section" id="sec-30.1pr"><span id="sec-30.0.1.pr"></span></div><div class="reader-section" id="sec-30.79.1"><span id="sec-30.0.79.1"></span></div>',
        },
        {
          id: ["31", "0"],
          title: "Book 31",
          sectionCount: 1,
          citationRange: ["31.1.1", "31.1.1"],
          singleHtml: '<div class="reader-section" id="sec-31.1.1"></div>',
        },
        {
          id: ["32", "0"],
          title: "Book 32",
          sectionCount: 1,
          citationRange: ["32.1.1", "32.1.1"],
          singleHtml: '<div class="reader-section" id="sec-32.1.1"></div>',
        },
      ],
    };

    for (const q of ["1.1.1pr", "1.1.1.pr"]) {
      expect(resolvePageInWork(digest, q)).toMatchObject({
        pageIndex: 0,
        matched: true,
      });
    }

    for (const q of ["30.79.1", "30.79", "30.1pr", "30.0.1.pr", "30.0.79.1"]) {
      expect(resolvePageInWork(digest, q)).toMatchObject({
        pageIndex: 1,
        matched: true,
      });
    }

    expect(resolvePageInWork(digest, "31.1.1")).toMatchObject({
      pageIndex: 2,
      matched: true,
    });
    expect(resolvePageInWork(digest, "32.1.1")).toMatchObject({
      pageIndex: 3,
      matched: true,
    });

    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "reader-digest-"));
    try {
      const summaries = saveV2LibraryDb(tmpDir, [digest]);
      expect(summaries[0].citationStyle).toBe("roman_law");
      const loaded = await getV2Work("justinian/digest", tmpDir);
      expect(loaded?.citationStyle).toBe("roman_law");
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }

    // Non-roman_law work does not apply Roman-law alias rewrites even if textParts has "title"
    const defaultWork: V2PreprocessedWork = {
      ...digest,
      citationStyle: undefined,
      pages: [
        {
          id: ["30", "0"],
          title: "Book 30, Title 0",
          sectionCount: 1,
          citationRange: ["30.0.79.1", "30.0.79.1"],
          singleHtml: '<div class="reader-section" id="sec-30.0.79.1"></div>',
        },
      ],
    };
    expect(resolvePageInWork(defaultWork, "30.79.1").matched).toBe(false);
  });
});

describe("resolvePageInWork sectionId", () => {
  // Rendered by the real preprocessor, so the alias anchors in the gutter
  // are exactly what the reader serves.
  function renderedDigest(): V2PreprocessedWork {
    const processed = convertTheLatinLibraryWork({
      workId: "thelatinlibrary-justinian-digesta",
      author: "Justinian",
      title: "Digesta",
      source: {
        url: "https://www.thelatinlibrary.com/justinian.html",
        retrieved: "2026-10-30",
        sha256: "abc",
        statedEdition: null,
      },
      textParts: ["book", "title", "lex", "paragraph"],
      citationStyle: "roman_law",
      pageDepth: 2,
      rows: [
        [["1", "1"], "De iustitia et iure.", "heading"],
        [["1", "1", "1", "pr"], "Iuri operam daturum."],
        [["1", "1", "1", "1"], "Cuius merito."],
        [["1", "1", "2"], "Huius studii."],
        [["30", "0"], "De legatis et fideicommissis.", "heading"],
        [["30", "0", "1", "pr"], "Per omnia exaequata sunt legata."],
        [["30", "0", "79", "1"], "Si quis legaverit."],
      ],
    });
    return preprocessWorkToV2(processed, {
      author: "Justinian",
      name: "Digesta",
      id: "thelatinlibrary-justinian-digesta",
      urlAuthor: "justinian",
      urlName: "digesta",
      attribution: "theLatinLibrary",
    });
  }

  test("an alias citation gives the canonical section, not its anchor", () => {
    const digest = renderedDigest();
    const cases: [string, number, string][] = [
      ["1.1.1pr", 0, "1.1.1.pr"],
      ["1.1.1.pr", 0, "1.1.1.pr"],
      ["1.1.1", 0, "1.1.1.pr"],
      ["Lex 1.1.1pr", 0, "1.1.1.pr"],
      ["1.1.1.1", 0, "1.1.1.1"],
      ["1.1.2", 0, "1.1.2"],
      ["30.79.1", 1, "30.0.79.1"],
      ["30.1pr", 1, "30.0.1.pr"],
      ["30.1", 1, "30.0.1.pr"],
    ];
    for (const [citation, pageIndex, sectionId] of cases) {
      expect(resolvePageInWork(digest, citation)).toMatchObject({
        pageIndex,
        matched: true,
        sectionId,
      });
      const html = digest.pages[pageIndex].singleHtml;
      expect(html).toContain(`class="reader-section" id="sec-${sectionId}"`);
    }
  });

  test("a citation of the page itself or a level above names no section", () => {
    const digest = renderedDigest();
    for (const citation of ["1.1", "1", "Book 30", "30", "30.0"]) {
      const resolved = resolvePageInWork(digest, citation);
      expect(resolved.matched).toBe(true);
      expect(resolved.sectionId).toBeUndefined();
    }
  });

  test("a section the page lacks names no section", () => {
    const digest = renderedDigest();
    expect(resolvePageInWork(digest, "1.1.9")).toMatchObject({
      pageIndex: 0,
      matched: true,
      sectionId: undefined,
    });
  });

  test("a bare section number on a chapter page gives the full id", () => {
    const work: V2PreprocessedWork = {
      ...fakeWork("phi0474.phi038.perseus-lat2", "brutus"),
      textParts: ["chapter", "section"],
      pages: [
        {
          id: ["41"],
          title: "Chapter 41",
          sectionCount: 1,
          citationRange: ["41.150", "41.150"],
          singleHtml: '<p id="sec-41.150">Tum Brutus</p>',
        },
      ],
    };
    expect(resolvePageInWork(work, "150").sectionId).toBe("41.150");
    expect(resolvePageInWork(work, "41.150").sectionId).toBe("41.150");
    expect(resolvePageInWork(work, "41").sectionId).toBeUndefined();
  });

  test("resolves biblical citations with canonical casing, aliases, and single-chapter shorthand", () => {
    const overrides = new Map<string, string[]>([
      [
        "GEN",
        [
          "GEN 1:1\tIn principio creavit Deus cælum et terram.",
          "GEN 1:5\tAppellavitque lucem Diem.",
        ],
      ],
      [
        "1KI",
        [
          "1KI 1:1\tEt rex David senuerat.",
          "1KI 2:1\tAppropinquaverunt autem dies David.",
          "1KI 3:1\tConfirmatum est igitur regnum.",
          "1KI 4:1\tErat autem rex Salomon.",
          "1KI 5:1\tMisit quoque Hiram.",
          "1KI 6:1\tFactum est igitur.",
          "1KI 7:1\tDomum autem suam ædificavit.",
          "1KI 8:1\tTunc congregati sunt.",
          "1KI 8:41\tInsuper et alienigena.",
        ],
      ],
      [
        "PSA",
        Array.from(
          { length: 22 },
          (_, idx) => `PSA ${idx + 1}:1\tPsalmus ${idx + 1}.`
        ),
      ],
      [
        "JHN",
        [
          "JHN 1:1\tIn principio erat Verbum.",
          "JHN 2:1\tEt die tertia nuptiæ factæ sunt.",
          "JHN 3:1\tErat autem homo ex pharisæis.",
          "JHN 3:16\tSic enim Deus dilexit mundum.",
        ],
      ],
      [
        "1CO",
        Array.from({ length: 13 }, (_, idx) =>
          idx === 12
            ? "1CO 13:1\tSi linguis hominum loquar.\n1CO 13:4\tCaritas patiens est."
            : `1CO ${idx + 1}:1\tCaput ${idx + 1}.`
        ).flatMap((s) => s.split("\n")),
      ],
      [
        "PHM",
        [
          "PHM 1:1\tPaulus vinctus Christi Jesu.",
          "PHM 1:5\tAudiens caritatem tuam.",
        ],
      ],
    ]);
    const tsv =
      BIBLICAL_BOOKS.flatMap(
        (b) => overrides.get(b.usfm) ?? [`${b.usfm} 1:1\tVerbum in ${b.title}.`]
      ).join("\n") + "\n";

    const processed = convertClementineVulgate(tsv);
    const vulgate = preprocessWorkToV2(processed, {
      author: "Vulgata Clementina",
      name: "Biblia Sacra Vulgata",
      id: "clementine-vulgate",
      urlAuthor: "vulgate",
      urlName: "biblia_sacra",
      attribution: "publicDomain",
    });

    const sectionCases: [string, string, string | undefined][] = [
      ["gen.1.5", "Gen.1", "Gen.1.5"],
      ["1cor.13.4", "1Cor.13", "1Cor.13.4"],
      ["PS 22", "Ps.22", undefined],
      ["John 3:16", "Io.3", "Io.3.16"],
      ["Phlm 5", "Phlm.1", "Phlm.1.5"],
      ["1 Kings 8:41", "3Rg.8", "3Rg.8.41"],
      ["John", "Io.1", undefined],
      ["Io", "Io.1", undefined],
    ];
    for (const [query, expectedPageId, expectedSectionId] of sectionCases) {
      const resolved = resolvePageInWork(vulgate, query);
      expect(resolved.matched).toBe(true);
      const pageId = Array.isArray(resolved.page.id)
        ? resolved.page.id.join(".")
        : resolved.page.id;
      expect(pageId).toBe(expectedPageId);
      expect(resolved.sectionId).toBe(expectedSectionId);
    }

    expect(
      getDifferentialCitationLabel(
        ["Gen", "50"],
        ["Ex", "1"],
        vulgate.textParts,
        vulgate.citationStyle
      )
    ).toBe("Exodus");
    expect(
      getDifferentialCitationLabel(
        ["Ps", "21"],
        ["Ps", "22"],
        vulgate.textParts,
        vulgate.citationStyle
      )
    ).toBe("Psalm 22");
  });
});

describe("V2LibraryDbWriter", () => {
  let libDir = "";

  beforeEach(() => {
    libDir = fs.mkdtempSync(path.join(os.tmpdir(), "v2-db-writer-test-"));
  });

  afterEach(() => {
    fs.rmSync(libDir, { recursive: true, force: true });
  });

  test("atomically commits library.db and assigns deterministic sort_order regardless of insertion order", async () => {
    const vergil: V2PreprocessedWork = {
      ...fakeWork("vergil.aeneid", "aeneid"),
      author: "Vergil",
      title: "Aeneid",
      urlAuthor: "vergil",
    };
    const ciceroOff: V2PreprocessedWork = {
      ...fakeWork("cicero.off", "de_officiis"),
      author: "Cicero",
      title: "De Officiis",
      urlAuthor: "cicero",
    };
    const ciceroAm: V2PreprocessedWork = {
      ...fakeWork("cicero.am", "de_amicitia"),
      author: "Cicero",
      title: "De Amicitia",
      urlAuthor: "cicero",
    };

    const writer = new V2LibraryDbWriter(libDir);
    writer.addWork(vergil);
    writer.addWork(ciceroOff);
    writer.addWork(ciceroAm);

    // Final library.db must not exist until commit().
    expect(fs.existsSync(path.join(libDir, "library.db"))).toBe(false);
    expect(writer.workCount).toBe(3);

    const summaries = writer.commit();
    expect(summaries.map((s) => s.id)).toEqual([
      "cicero.am",
      "cicero.off",
      "vergil.aeneid",
    ]);

    // No temp files left behind after commit.
    expect(fs.readdirSync(libDir).filter((f) => f.includes(".tmp"))).toEqual(
      []
    );
    expect(fs.existsSync(path.join(libDir, "library.db"))).toBe(true);

    // Reloading from SQLite respects sort_order.
    const loadedSummaries = await getV2LibrarySummaries(libDir);
    expect(loadedSummaries.map((s) => s.id)).toEqual([
      "cicero.am",
      "cicero.off",
      "vergil.aeneid",
    ]);
    const loaded = await getV2Work("vergil/aeneid", libDir);
    expect(loaded?.id).toBe("vergil.aeneid");
    expect(loaded?.pages[0].singleHtml).toContain("Marce fili");

    // Further writes or commits after commit() throw.
    expect(() => writer.addWork(vergil)).toThrow(/finalized/);
    expect(() => writer.commit()).toThrow(/finalized/);
  });

  test("abort() cleans up temp files and preserves any previously committed library.db", async () => {
    const initial = fakeWork("initial.work", "initial_work");
    saveV2LibraryDb(libDir, [initial]);
    expect((await getV2Work("initial.work", libDir))?.id).toBe("initial.work");

    const writer = new V2LibraryDbWriter(libDir);
    writer.addWork(fakeWork("uncommitted.work", "uncommitted_work"));
    writer.abort();
    // Second abort() is a safe no-op.
    writer.abort();

    expect(fs.readdirSync(libDir).filter((f) => f.includes(".tmp"))).toEqual(
      []
    );
    expect((await getV2Work("initial.work", libDir))?.id).toBe("initial.work");
    expect(await getV2Work("uncommitted.work", libDir)).toBeNull();
  });

  test("breaks (author, title) ties deterministically by code-unit id and produces byte-identical DBs across insertion orders", () => {
    const phiSallust: V2PreprocessedWork = {
      ...fakeWork("phi-json-lat0631.003", "historiae_phi"),
      author: "Sallust",
      title: "Historiae",
      urlAuthor: "sallust",
    };
    const perseusSallust: V2PreprocessedWork = {
      ...fakeWork("phi0631.phi003.perseus-lat2", "historiae_perseus"),
      author: "Sallust",
      title: "Historiae",
      urlAuthor: "sallust",
    };

    const dirA = fs.mkdtempSync(path.join(os.tmpdir(), "v2-db-repro-a-"));
    const dirB = fs.mkdtempSync(path.join(os.tmpdir(), "v2-db-repro-b-"));
    try {
      const writerA = new V2LibraryDbWriter(dirA);
      writerA.addWork(phiSallust);
      writerA.addWork(perseusSallust);
      const summariesA = writerA.commit();

      const writerB = new V2LibraryDbWriter(dirB);
      writerB.addWork(perseusSallust);
      writerB.addWork(phiSallust);
      const summariesB = writerB.commit();

      expect(summariesA.map((s) => s.id)).toEqual([
        "phi-json-lat0631.003",
        "phi0631.phi003.perseus-lat2",
      ]);
      expect(summariesB.map((s) => s.id)).toEqual(summariesA.map((s) => s.id));

      const bytesA = fs.readFileSync(path.join(dirA, "library.db"));
      const bytesB = fs.readFileSync(path.join(dirB, "library.db"));
      expect(bytesA.equals(bytesB)).toBe(true);
    } finally {
      fs.rmSync(dirA, { recursive: true, force: true });
      fs.rmSync(dirB, { recursive: true, force: true });
    }
  });

  test("addWork rejects duplicate work IDs with a clear error", () => {
    const writer = new V2LibraryDbWriter(libDir);
    try {
      const work = fakeWork("dup.work", "dup_work");
      writer.addWork(work);
      expect(() => writer.addWork(work)).toThrow(
        /Duplicate work ID.*dup\.work/
      );
    } finally {
      writer.abort();
    }
  });

  test("commit() failure partway through cleans up all temp files", () => {
    const writer = new V2LibraryDbWriter(libDir);
    writer.addWork(fakeWork("commit.fail", "commit_fail"));
    // Place a non-empty directory at the target path so fs.renameSync throws.
    const blockerDir = path.join(libDir, "library.db");
    fs.mkdirSync(blockerDir);
    fs.writeFileSync(path.join(blockerDir, "keep"), "x");

    expect(() => writer.commit()).toThrow();
    expect(fs.readdirSync(libDir).filter((f) => f.includes(".tmp"))).toEqual(
      []
    );
  });

  test("overwrites leftover temp files from a previously interrupted run", () => {
    fs.writeFileSync(path.join(libDir, "library.db.tmp"), "stale");
    fs.writeFileSync(path.join(libDir, "library.db.vacuum.tmp"), "stale");

    const writer = new V2LibraryDbWriter(libDir);
    writer.addWork(fakeWork("fresh.work", "fresh_work"));
    writer.commit();

    expect(fs.readdirSync(libDir).filter((f) => f.includes(".tmp"))).toEqual(
      []
    );
    expect(fs.existsSync(path.join(libDir, "library.db"))).toBe(true);
  });
});
