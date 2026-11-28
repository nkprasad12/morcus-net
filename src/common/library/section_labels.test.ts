import {
  compactRomanLawTokens,
  elideRomanLawTitleZero,
  expandBiblicalCitationAliases,
  expandRomanLawCitationAliases,
  expandRomanLawCompactPrTokens,
  formatCitationId,
  formatRomanLawGutter,
  formatSectionLabel,
  formatSectionPath,
} from "@/common/library/section_labels";

describe("formatSectionLabel", () => {
  test("capitalizes the part name before a numeric token", () => {
    expect(formatSectionLabel("chapter", "2")).toBe("Chapter 2");
    expect(formatSectionLabel("Book", "1")).toBe("Book 1");
  });

  test("uses the name alone for named tokens", () => {
    expect(formatSectionLabel("chapter", "pr")).toBe("Praefatio");
    expect(formatSectionLabel("chapter", "praef")).toBe("Praefatio");
    expect(formatSectionLabel("poem", "prologus")).toBe("Prologus");
    expect(formatSectionLabel("poem", "epilogus")).toBe("Epilogus");
    expect(formatSectionLabel("book", "appendix")).toBe("Appendix");
    expect(formatSectionLabel("book", "index")).toBe("Index");
    expect(formatSectionLabel("chapter", "sigla")).toBe("Sigla");
    expect(formatSectionLabel("chapter", "arg")).toBe("Argumentum");
    expect(formatSectionLabel("chapter", "fragments")).toBe("Fragmenta");
    expect(formatSectionLabel("section", "thema")).toBe("Thema");
  });

  test("matches named tokens case-insensitively", () => {
    expect(formatSectionLabel("chapter", "Pr")).toBe("Praefatio");
  });

  test("numbers appendix items", () => {
    expect(formatSectionLabel("chapter", "appendix2")).toBe("Appendix 2");
    expect(formatSectionPath(["chapter"], ["appendix4"])).toBe("Appendix 4");
  });

  test("leaves other non-numeric tokens alone", () => {
    expect(formatSectionLabel("book", "4a")).toBe("Book 4a");
    expect(formatSectionLabel("poem", "ep")).toBe("Poem ep");
    expect(formatSectionLabel("book", "Jul")).toBe("Book Jul");
    expect(formatSectionLabel("section", "fr1")).toBe("Section fr1");
  });

  test("omits the trailing space for an empty token", () => {
    expect(formatSectionLabel("section", "")).toBe("Section");
  });
});

describe("prologues of plays", () => {
  test("labels a prologue act or scene as Prologus", () => {
    expect(formatSectionLabel("act", "prologue")).toBe("Prologus");
    expect(formatSectionLabel("scene", "prologue", "1")).toBe("Prologus");
  });

  test("labels a pr scene inside a prologue act as the prologue", () => {
    expect(formatSectionLabel("scene", "pr", "prologue")).toBe("Prologus");
    expect(formatSectionLabel("scene", "pr2", "prologue")).toBe("Prologus 2");
    // Elsewhere `pr` is still a praefatio.
    expect(formatSectionLabel("chapter", "pr", "1")).toBe("Praefatio");
    expect(formatSectionLabel("scene", "pr2", "1")).toBe("Scene pr2");
  });

  test("formats a whole citation without repeating the prologue", () => {
    const parts = ["act", "scene", "line"];
    expect(formatSectionPath(parts, ["prologue", "pr"])).toBe("Prologus");
    expect(formatSectionPath(parts, ["prologue", "pr1"])).toBe("Prologus 1");
    expect(formatSectionPath(parts, ["1", "prologue"])).toBe("Act 1, Prologus");
    expect(formatSectionPath(parts, ["2", "3"])).toBe("Act 2, Scene 3");
    expect(formatSectionPath(["book", "chapter"], ["1", "pr"])).toBe(
      "Book 1, Praefatio"
    );
  });
});

describe("Livy's Periochae", () => {
  test("labels the group Periochae and each chapter in it a periocha", () => {
    expect(formatSectionLabel("book", "per")).toBe("Periochae");
    expect(formatSectionLabel("chapter", "49", "per")).toBe("Periocha 49");
    // Elsewhere a chapter is still a chapter.
    expect(formatSectionLabel("chapter", "49", "45")).toBe("Chapter 49");
  });

  test("formats a whole citation without repeating the group", () => {
    const parts = ["book", "chapter", "section"];
    expect(formatSectionPath(parts, ["per", "142"])).toBe("Periocha 142");
    expect(formatSectionPath(parts, ["45", "1"])).toBe("Book 45, Chapter 1");
  });
});

describe("citationStyle: roman_law", () => {
  const DIGEST_PARTS = ["book", "title", "lex", "paragraph"];

  test("renders pr as Principium under roman_law and Praefatio by default", () => {
    expect(formatSectionLabel("paragraph", "pr", "1", "roman_law")).toBe(
      "Principium"
    );
    expect(formatSectionLabel("paragraph", "PR", undefined, "roman_law")).toBe(
      "Principium"
    );
    expect(formatSectionLabel("paragraph", "pr", "1", "default")).toBe(
      "Praefatio"
    );
    expect(formatSectionLabel("paragraph", "pr")).toBe("Praefatio");

    expect(
      formatSectionPath(DIGEST_PARTS, ["1", "1", "1", "pr"], "roman_law")
    ).toBe("Book 1, Title 1, Lex 1, Principium");
    expect(
      formatSectionPath(DIGEST_PARTS, ["1", "1", "1pr"], "roman_law")
    ).toBe("Book 1, Title 1, Lex 1, Principium");
    expect(formatSectionPath(DIGEST_PARTS, ["1", "1", "1", "pr"])).toBe(
      "Book 1, Title 1, Lex 1, Praefatio"
    );
  });

  test("omits Title 0 in Digest Books 30–32 labels", () => {
    expect(formatSectionLabel("title", "0", "30", "roman_law")).toBe("");
    expect(formatSectionLabel("title", "0", "30", "default")).toBe("Title 0");
    expect(formatSectionLabel("title", "1", "30", "roman_law")).toBe("Title 1");

    expect(formatSectionPath(["book", "title"], ["30", "0"], "roman_law")).toBe(
      "Book 30"
    );
    expect(
      formatSectionPath(DIGEST_PARTS, ["30", "0", "79", "1"], "roman_law")
    ).toBe("Book 30, Lex 79, Paragraph 1");
    expect(
      formatSectionPath(DIGEST_PARTS, ["30", "0", "1", "pr"], "roman_law")
    ).toBe("Book 30, Lex 1, Principium");
  });

  test("formats compact pr citations (1.1.1pr) and local gutter labels (1pr) while keeping raw dotId", () => {
    expect(compactRomanLawTokens(["1", "1", "1", "pr"])).toEqual([
      "1",
      "1",
      "1pr",
    ]);
    expect(expandRomanLawCompactPrTokens(["1", "1", "1pr"])).toEqual([
      "1",
      "1",
      "1",
      "pr",
    ]);
    expect(
      elideRomanLawTitleZero(["30", "0", "79", "1"], DIGEST_PARTS)
    ).toEqual(["30", "79", "1"]);
    expect(
      formatCitationId(["1", "1", "1", "pr"], "roman_law", DIGEST_PARTS)
    ).toBe("1.1.1pr");
    expect(
      formatCitationId(["30", "0", "1", "pr"], "roman_law", DIGEST_PARTS)
    ).toBe("30.1pr");
    expect(
      formatCitationId(["30", "0", "79", "1"], "roman_law", DIGEST_PARTS)
    ).toBe("30.79.1");

    const principium = formatRomanLawGutter(
      ["1", "1", "1", "pr"],
      ["1", "1"],
      "roman_law",
      DIGEST_PARTS
    );
    expect(principium).toEqual({
      dotId: "1.1.1.pr",
      localId: "1pr",
      prefix: "1.1.",
      aliasIds: ["1.1.1pr", "1.1.1"],
    });

    const lex2Pr = formatRomanLawGutter(
      ["1", "1", "2", "pr"],
      ["1", "1"],
      "roman_law",
      DIGEST_PARTS
    );
    expect(lex2Pr.localId).toBe("2pr");
    expect(lex2Pr.dotId).toBe("1.1.2.pr");
    expect(lex2Pr.aliasIds).toContain("1.1.2pr");

    const numberedPara = formatRomanLawGutter(
      ["1", "1", "1", "1"],
      ["1", "1"],
      "roman_law",
      DIGEST_PARTS
    );
    expect(numberedPara).toEqual({
      dotId: "1.1.1.1",
      localId: "1",
      prefix: "1.1.1.",
      aliasIds: [],
    });

    const book30Pr = formatRomanLawGutter(
      ["30", "0", "1", "pr"],
      ["30", "0"],
      "roman_law",
      DIGEST_PARTS
    );
    expect(book30Pr.dotId).toBe("30.0.1.pr");
    expect(book30Pr.localId).toBe("1pr");
    expect(book30Pr.prefix).toBe("30.");
    expect(book30Pr.aliasIds).toEqual(
      expect.arrayContaining(["30.1pr", "30.0.1pr", "30.1.pr", "30.1"])
    );

    expect(expandRomanLawCitationAliases("30.79.1", DIGEST_PARTS)).toEqual(
      expect.arrayContaining(["30.79.1", "30.0.79.1"])
    );
    expect(expandRomanLawCitationAliases("30.1pr", DIGEST_PARTS)).toEqual(
      expect.arrayContaining(["30.1pr", "30.1.pr", "30.0.1.pr", "30.0.1pr"])
    );
    expect(expandRomanLawCitationAliases("1.1.1pr", DIGEST_PARTS)).toEqual(
      expect.arrayContaining(["1.1.1pr", "1.1.1.pr"])
    );
  });

  it("shows full citation ID in localId on range pages when secId does not start with pageId", () => {
    expect(formatRomanLawGutter(["2", "3"], ["1"])).toEqual({
      dotId: "2.3",
      localId: "2.3",
      prefix: "",
      aliasIds: [],
    });
    expect(formatRomanLawGutter(["1", "3"], ["1"])).toEqual({
      dotId: "1.3",
      localId: "3",
      prefix: "1.",
      aliasIds: [],
    });
    // Leaf-depth chunked page within one parent (e.g. Servius Book 1 chunk):
    expect(formatRomanLawGutter(["1", "207"], ["1", "206"])).toEqual({
      dotId: "1.207",
      localId: "207",
      prefix: "1.",
      aliasIds: [],
    });
  });
});

describe("citationStyle: biblical", () => {
  const BIBLE_PARTS = ["book", "chapter", "verse"];

  test("formats book titles without 'Book ' prefix and drops 'Psalmi, ' for Psalms", () => {
    expect(formatSectionLabel("book", "Gen", undefined, "biblical")).toBe(
      "Genesis"
    );
    expect(formatSectionLabel("book", "1Rg", undefined, "biblical")).toBe(
      "I Regum (I Samuelis)"
    );
    expect(formatSectionLabel("book", "Ps", undefined, "biblical")).toBe(
      "Psalmi"
    );
    expect(formatSectionLabel("chapter", "22", "Ps", "biblical")).toBe(
      "Psalm 22"
    );
    expect(formatSectionLabel("chapter", "1", "Gen", "biblical")).toBe(
      "Chapter 1"
    );
    expect(formatSectionPath(BIBLE_PARTS, ["Gen", "1"], "biblical")).toBe(
      "Genesis, Chapter 1"
    );
    expect(formatSectionPath(BIBLE_PARTS, ["Ps", "22"], "biblical")).toBe(
      "Psalm 22"
    );
    expect(formatSectionPath(BIBLE_PARTS, ["Ps", "22", "1"], "biblical")).toBe(
      "Psalm 22, Verse 1"
    );
    expect(formatSectionPath(["book"], ["Ps"], "biblical")).toBe("Psalmi");
  });

  test("expands biblical citation aliases with canonical book casing and disambiguation", () => {
    const cases: [string, string[]][] = [
      ["gen.1.5", ["Gen.1.5"]],
      ["1cor.13.4", ["1Cor.13.4"]],
      ["1 Cor 13:4", ["1Cor.13.4"]],
      ["I Cor 13:4", ["1Cor.13.4"]],
      ["PS 22", ["Ps.22"]],
      ["Ps 22:1", ["Ps.22.1"]],
      ["Psalm 22:1", ["Ps.22.1"]],
      ["John 3:16", ["Io.3.16"]],
      ["JHN 3:16", ["Io.3.16"]],
      ["Rev 22:21", ["Apoc.22.21"]],
      ["Phlm 5", ["Phlm.1.5"]],
      ["Phlm 1:5", ["Phlm.1.5"]],
      ["Jude 9", ["Iud.1.9"]],
      ["John", ["Io.1"]],
      ["Io", ["Io.1"]],
      ["Ps", ["Ps.1"]],
      ["1 Kings 8:41", ["3Rg.8.41"]],
      ["2 Kings 2:11", ["4Rg.2.11"]],
      ["1 Samuel 17:4", ["1Rg.17.4"]],
      ["II Sam 11:2", ["2Rg.11.2"]],
      ["Ezra 1:1", ["1Esd.1.1"]],
      ["Nehemiah 2:1", ["2Esd.2.1"]],
      ["Ez 37:1", ["Ez.37.1"]],
      ["Ezek 37:1", ["Ez.37.1"]],
      ["Song of Songs 2:1", ["Cant.2.1"]],
      // Clementine/Douay + Nova Vulgata abbreviations (R3):
      ["Eccli 2:1", ["Sir.2.1"]],
      ["Matth 5:3", ["Mt.5.3"]],
      ["Marc 1:1", ["Mc.1.1"]],
      ["Luc 2:1", ["Lc.2.1"]],
      ["Joan 3:16", ["Io.3.16"]],
      ["1 Joan 5:7", ["1Io.5.7"]],
      ["2 Petr 1:4", ["2Pt.1.4"]],
      ["Hebr 11:1", ["Heb.11.1"]],
      ["Judic 4:4", ["Idc.4.4"]],
      ["Levit 19:18", ["Lev.19.18"]],
      ["Thren 3:22", ["Lam.3.22"]],
      ["Rt 1:16", ["Ruth.1.16"]],
      ["Ne 2:1", ["2Esd.2.1"]],
      ["Eccle 3:1", ["Eccl.3.1"]],
      ["Zac 9:9", ["Zach.9.9"]],
      ["1Mc 1:1", ["1Mac.1.1"]],
      ["2Mc 7:1", ["2Mac.7.1"]],
      // Comma separators, verse ranges, and 2-part clamping (R4):
      ["Io 3,16", ["Io.3.16"]],
      ["Gn 1,1", ["Gen.1.1"]],
      ["Io 3:16-18", ["Io.3.16"]],
      ["Io 3,16–18", ["Io.3.16"]],
      ["Mt 5 3 4", ["Mt.5.3"]],
      // Intentionally omitted ambiguous aliases:
      ["1 Esdras 1:1", []],
      ["Jo 3:16", []],
      // Bare numeric input stays unexpanded so TOC prefix filtering works:
      ["1", []],
    ];
    for (const [input, expected] of cases) {
      expect(expandBiblicalCitationAliases(input)).toEqual(expected);
    }
  });
});
