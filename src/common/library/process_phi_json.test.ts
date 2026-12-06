import { extractRowText } from "@/common/library/corpus/corpus_library_utils";
import { preprocessWorkToV2 } from "@/common/library/preprocess/work_preprocessor";
import {
  convertRawPhi,
  convertRawPhiWithStats,
  ENABLED_PHI_WORKS,
  PHI_WORK_CONFIG,
  processPhiJson,
  STRICT_PD_PHI_WORKS,
  type PhiDecodedLine,
  type PhiWorkJson,
} from "@/common/library/process_phi_json";
import fs from "fs";
import os from "os";
import path from "path";

function createPhiWorkJson(
  lines: PhiDecodedLine[],
  overrides: Partial<PhiWorkJson> = {}
): PhiWorkJson {
  const authorCode = overrides.authorCode ?? "0690";
  const workCode = overrides.workCode ?? "001";
  return {
    schemaVersion: 2,
    layer: "work",
    workId: overrides.workId ?? `phi-json-lat${authorCode}.${workCode}`,
    authorCode,
    workCode,
    author: "Test Author",
    title: "Test Work",
    edition: {
      publishedTitle: "Test Published Title",
      editor: "Test Editor",
      publishedYear: 1900,
      sourceEdition: "Test Published Title, ed. Test Editor, 1900",
      pdStatus: "PD_STRICT",
    },
    idtLevels: ["book", "chapter", "section", "line"],
    lines,
    ...overrides,
  };
}

function preprocessForTest(work: ReturnType<typeof convertRawPhi>) {
  return preprocessWorkToV2(work, {
    id: work.info.workId,
    name: work.info.title,
    author: work.info.author,
    urlAuthor: "test_author",
    urlName: "test_work",
    attribution: "publicDomain",
  });
}

describe("convertRawPhi (v2)", () => {
  describe("schema validation", () => {
    it("rejects non-v2 or non-work payloads", () => {
      const bad = createPhiWorkJson([[["1", "1", "1", "1"], "Salve"]]);
      expect(() =>
        convertRawPhi({ ...bad, schemaVersion: 1 as unknown as 2 })
      ).toThrow();
      expect(() =>
        convertRawPhi({ ...bad, layer: "raw" as unknown as "work" })
      ).toThrow();
    });
  });

  describe("single-pass .IDT -> textParts mapping (§4.1)", () => {
    it("strips leaf 'line' for depth >= 2 prose works (including book/verse/line)", () => {
      const servius = createPhiWorkJson(
        [
          [["1", "1", "1"], "Arma virumque cano."],
          [["1", "1", "2"], "Continuatio commentarii."],
        ],
        { idtLevels: ["book", "verse", "line"] }
      );
      const result = convertRawPhi(servius);
      // Must NOT cascade into verse mode!
      expect(result.textParts).toEqual(["Book", "Verse"]);
      expect(result.rows).toHaveLength(1);
      expect(result.rows[0][0]).toEqual(["1", "1"]);
      expect(extractRowText(result.rows[0][1])).toBe(
        "Arma virumque cano. Continuatio commentarii."
      );
    });

    it("maps 1-level ['line'] to ['Section'] and collapses runs between headings", () => {
      const work = createPhiWorkJson(
        [
          [["t"], [{ text: "VITA HORATI", scopes: [1] }]],
          [["1"], "Quintus Horatius Flaccus Vene-"],
          [["2"], "sinus fuit."],
          [["t2"], [{ text: "ALTERA PARS", scopes: [1] }]],
          [["3"], "Secunda pars incipit."],
          [["4"], "Et hic finitur."],
        ],
        { idtLevels: ["line"] }
      );
      const result = convertRawPhi(work);
      expect(result.textParts).toEqual(["Section"]);
      expect(result.rows).toHaveLength(4);
      expect(result.rows[0][0]).toEqual([]);
      expect(result.rows[0][1].name).toBe("head");
      expect(result.rows[1][0]).toEqual(["1"]);
      expect(extractRowText(result.rows[1][1])).toBe(
        "Quintus Horatius Flaccus Venesinus fuit."
      );
      expect(result.rows[2][0]).toEqual([]);
      expect(result.rows[2][1].name).toBe("head");
      expect(result.rows[3][0]).toEqual(["3"]);
      expect(extractRowText(result.rows[3][1])).toBe(
        "Secunda pars incipit. Et hic finitur."
      );
    });

    it("maps */verse to title-cased prefix + lowercase 'line' and preserves line breaks", () => {
      const verse = createPhiWorkJson(
        [
          [["1", "1"], "Arma virumque cano"],
          [["1", "2"], "Troiae qui primus ab oris"],
        ],
        { idtLevels: ["fragment", "verse"] }
      );
      const result = convertRawPhi(verse);
      expect(result.textParts).toEqual(["Fragment", "line"]);
      expect(result.rows).toHaveLength(2);
      expect(result.rows[0][0]).toEqual(["1", "1"]);
      expect(result.rows[1][0]).toEqual(["1", "2"]);
    });

    it("applies Suetonius textParts override ['Book', 'Chapter', 'Section']", () => {
      const suet = createPhiWorkJson(
        [[["Jul", "1", "1", "1"], "Annum agens sextum decimum."]],
        {
          authorCode: "1348",
          workCode: "001",
          workId: "phi-json-lat1348.001",
          idtLevels: ["life", "chapter", "section", "line"],
        }
      );
      const result = convertRawPhi(suet);
      expect(result.textParts).toEqual(["Book", "Chapter", "Section"]);
    });
  });

  describe("nested XML emission, spans & U+2010 hyphens (§4.6)", () => {
    it("nests editorial -> servius-auctus -> rend and avoids spurious space before punctuation", () => {
      const work = createPhiWorkJson(
        [
          [
            ["1", "1", "1"],
            [
              { text: "ARMA", scopes: [43], fonts: [7] },
              { text: ", id est bellum.", scopes: [43] },
              " ",
              { text: "addit codex", scopes: [1], fonts: [3] },
              " ",
              { text: "BOLD", fonts: [1] },
              " ",
              { text: "X", fonts: ["overline"] },
            ],
          ],
        ],
        { idtLevels: ["book", "verse", "line"] }
      );
      const result = convertRawPhi(work);
      const rowXml = result.rows[0][1];
      const v2 = preprocessForTest(result);
      const html = v2.pages[0].singleHtml;

      // Single outer servius-auctus span containing smallcaps + ", id est bellum."
      expect(html).toContain(
        '<span class="reader-servius-auctus italic"><span class="smallcaps">ARMA</span>, id est bellum.</span>'
      );
      // Editorial span is marked data-no-tokenize and excluded from corpus.
      expect(html).toContain(
        '<span data-no-tokenize="true"><span class="italic">addit codex</span></span>'
      );
      expect(html).toContain('<span class="bold">BOLD</span>');
      expect(html).toContain('<span class="overline">X</span>');

      // Corpus indexes servius-auctus, uppercases smallcaps, skips editorial.
      const corpusText = extractRowText(rowXml);
      expect(corpusText).toContain("ARMA, id est bellum.");
      expect(corpusText).not.toContain("addit codex");
      expect(corpusText).toContain("BOLD");
      expect(corpusText).toContain("X");
    });

    it("inserts a single space at editorial <-> non-editorial word seams", () => {
      const work = createPhiWorkJson(
        [
          [
            ["1", "1", "1", "1"],
            [{ text: "Nonius", scopes: [1] }, "dixit"],
          ],
        ],
        { idtLevels: ["book", "chapter", "section", "line"] }
      );
      const result = convertRawPhi(work);
      const v2 = preprocessForTest(result);
      expect(v2.pages[0].singleHtml).toContain(
        '<span data-no-tokenize="true">Nonius</span> dixit'
      );
    });

    it("merges adjacent runs with identical styles across hyphenated and spaced line joins (P1-1)", () => {
      const work = createPhiWorkJson(
        [
          [["1", "1", "1"], [{ text: "roma\u2010", fonts: [7] }]],
          [["1", "1", "2"], [{ text: "nvs est", fonts: [7] }]],
          [["1", "1", "3"], [{ text: "rex", fonts: [7] }]],
        ],
        { idtLevels: ["book", "verse", "line"] }
      );
      const result = convertRawPhi(work);
      const v2 = preprocessForTest(result);
      expect(v2.pages[0].singleHtml).toContain(
        '<span class="smallcaps">romanvs est rex</span>'
      );
      expect(extractRowText(result.rows[0][1])).toBe("ROMANVS EST REX");
    });

    it("groups shared smallcaps outer span across [overline, 7] + [7] runs without space before punctuation", () => {
      const work = createPhiWorkJson(
        [
          [
            ["1", "1", "1"],
            [
              { text: "v", fonts: ["overline", 7] },
              { text: ". dc;", fonts: [7] },
            ],
          ],
        ],
        { idtLevels: ["book", "verse", "line"] }
      );
      const result = convertRawPhi(work);
      const v2 = preprocessForTest(result);
      expect(v2.pages[0].singleHtml).toContain(
        '<span class="smallcaps"><span class="overline">v</span>. dc;</span>'
      );
      expect(extractRowText(result.rows[0][1])).toBe("V. DC;");
    });

    it("recognizes Unicode U+2010 hyphen in needsWordBreak and corpus_library_utils", () => {
      const work = createPhiWorkJson(
        [
          [
            ["1", "1", "1", "1"],
            [
              { text: "lon\u2010", fonts: [7] },
              { text: "gitudo", fonts: [1] },
            ],
          ],
        ],
        { idtLevels: ["book", "chapter", "section", "line"] }
      );
      const result = convertRawPhi(work);
      const v2 = preprocessForTest(result);
      expect(v2.pages[0].singleHtml).toContain(
        '<span class="smallcaps">lon\u2010</span><span class="bold">gitudo</span>'
      );
      expect(extractRowText(result.rows[0][1])).toBe("LON\u2010gitudo");
    });

    it("preserves mid-word span seams without spurious spaces in reader HTML and corpus text", () => {
      const work = createPhiWorkJson(
        [
          // 2349.005@10.150: qvid|ve across smallcaps -> servius-auctus smallcaps
          [
            ["10", "150", "1"],
            [
              { text: "qvid", fonts: [7] },
              { text: "ve", scopes: [43], fonts: [7] },
            ],
          ],
          // 2349.007@1.278: evmenides|qve
          [
            ["1", "278", "1"],
            [
              { text: "evmenides", fonts: [7] },
              { text: "qve satae", scopes: [43], fonts: [7] },
            ],
          ],
          // 2349.005@4.131: hyphen-joined across line break ve‐|nabvla
          [["4", "131", "1"], [{ text: "lato ve\u2010", fonts: [7] }]],
          [
            ["4", "131", "2"],
            [{ text: "nabvla ferro", scopes: [43], fonts: [7] }],
          ],
          // Adjacent styled spans mid-word: ii|s (smallcaps -> italic)
          [
            ["9", "96", "1"],
            [
              { text: "ii", fonts: [7] },
              { text: "s", fonts: [3] },
            ],
          ],
        ],
        { idtLevels: ["book", "verse", "line"] }
      );
      const result = convertRawPhi(work);
      const v2 = preprocessForTest(result);
      const allHtml = v2.pages.map((p) => p.singleHtml).join("\n");

      expect(allHtml).toContain(
        '<span class="smallcaps">qvid</span><span class="reader-servius-auctus italic"><span class="smallcaps">ve</span></span>'
      );
      expect(extractRowText(result.rows[0][1])).toBe("QVIDVE");

      expect(allHtml).toContain(
        '<span class="smallcaps">evmenides</span><span class="reader-servius-auctus italic"><span class="smallcaps">qve satae</span></span>'
      );
      expect(extractRowText(result.rows[1][1])).toBe("EVMENIDESQVE SATAE");

      expect(allHtml).toContain(
        '<span class="smallcaps">lato ve</span><span class="reader-servius-auctus italic"><span class="smallcaps">nabvla ferro</span></span>'
      );
      expect(extractRowText(result.rows[2][1])).toBe("LATO VENABVLA FERRO");

      expect(allHtml).toContain(
        '<span class="smallcaps">ii</span><span class="italic">s</span>'
      );
      expect(extractRowText(result.rows[3][1])).toBe("IIs");
    });
  });

  describe("title tags, Position A & B headings, and corpus indexing (§4.3)", () => {
    it("emits separate <head> rows for consecutive title lines and excludes editorial headings from corpus", () => {
      const work = createPhiWorkJson([
        [["t", "1", "1", "1"], [{ text: "DE VITA CAESARVM", scopes: [1] }]],
        [["1", "t", "1", "1"], [{ text: "LIBER I", scopes: [1] }]],
        [["1", "t", "1", "2"], "DIVVS IVLIVS"],
        [["1", "1", "1", "1"], "Textus primus."],
      ]);
      const result = convertRawPhi(work);
      expect(result.rows).toHaveLength(4);
      expect(result.rows[0][1].name).toBe("head");
      expect(result.rows[1][1].name).toBe("head");
      expect(result.rows[2][1].name).toBe("head");
      // Editorial headings produce empty corpus text; authorial headings are indexed.
      expect(extractRowText(result.rows[0][1])).toBe("");
      expect(extractRowText(result.rows[1][1])).toBe("");
      expect(extractRowText(result.rows[2][1])).toBe("DIVVS IVLIVS");
    });

    it("handles Position A mid-work top-level [] headings and Position B leaf-level title tags", () => {
      const work = createPhiWorkJson(
        [
          [["t", "1"], [{ text: "TITVLVS PRIMVS", scopes: [1] }]],
          [["1", "1"], "Prima pagina."],
          [["1", "2t"], [{ text: "SVBTITVLVS", scopes: [1] }]],
          [["1", "3"], "Continuatio primae paginae."],
          [["t1", "1"], [{ text: "TITVLVS MEDIVS", scopes: [1] }]],
          [["2", "1"], "Secunda pagina."],
        ],
        { idtLevels: ["page", "line"] }
      );
      const result = convertRawPhi(work);
      // Position B <head> at id=["1"] must NOT receive id="sec-1" or a gutter!
      const v2 = preprocessForTest(result);
      const html = v2.pages[0].singleHtml;
      const sec1Matches = html.match(/id="sec-1"/g) ?? [];
      expect(sec1Matches).toHaveLength(1);
      // Mid-section Position B split disambiguates the resumed half to `1b`
      // so both halves get unique anchors and gutters.
      expect(html).toContain('id="sec-1b"');
      expect(html).toContain("SVBTITVLVS");
      expect(html).toContain("TITVLVS MEDIVS");
    });

    it("disambiguates Columella-style mid-section Position B rubrics into unique section IDs", () => {
      const work = createPhiWorkJson(
        [
          [["29", "1", "1t"], [{ text: "De salice et genista.", scopes: [1] }]],
          [["29", "1", "1"], "Salicem et genistam serito."],
          [["29", "1", "5t"], [{ text: "De harundine.", scopes: [1] }]],
          [["29", "1", "5"], "Harundo optime seritur."],
        ],
        {
          authorCode: "0845",
          workCode: "001",
          workId: "phi-json-lat0845.001",
          idtLevels: ["chapter", "section", "line"],
        }
      );
      const result = convertRawPhi(work);
      expect(result.rows.map(([id, n]) => `${id.join(".")}:${n.name}`)).toEqual(
        ["29.1:head", "29.1:span", "29.1:head", "29.1b:span"]
      );
      const v2 = preprocessForTest(result);
      const html = v2.pages[0].singleHtml;
      expect(html).toContain('id="sec-29.1"');
      expect(html).toContain('id="sec-29.1b"');
    });

    it("renders deduplicated desc['0xe3'] witness citations as editorial spans excluded from corpus", () => {
      const work = createPhiWorkJson(
        [
          [
            ["3", "2", "1"],
            "ita respondeant cur dicant deos,",
            { "0xe3": "Serv. Dan. A. 12.139", "0xfa": "1" },
          ],
          [
            ["3", "2", "2"],
            "dixerint divos.",
            { "0xe3": "Serv. Dan. A. 12.139", "0xfa": "1" },
          ],
        ],
        { idtLevels: ["book", "chapter", "line"] }
      );
      const result = convertRawPhi(work);
      const v2 = preprocessForTest(result);
      const html = v2.pages[0].singleHtml;
      expect(html).toContain(
        'dixerint divos. <span data-no-tokenize="true">[Serv. Dan. A. 12.139]</span>'
      );
      // Witness must appear only once (deduplicated) and NOT leak into corpus text.
      expect(html.match(/Serv\. Dan\. A\. 12\.139/g)).toHaveLength(1);
      const corpusText = extractRowText(result.rows[0][1]);
      expect(corpusText).toBe(
        "ita respondeant cur dicant deos, dixerint divos."
      );
      expect(corpusText).not.toContain("Serv");
    });

    it("preserves capitula line breaks in Varro RR 1.ca.1 and marks Rhet. Her. subscriptions editorial", () => {
      const rr = createPhiWorkJson(
        [
          [["1", "ca", "1", "1"], "Qui Graeci scripserint"],
          [["1", "ca", "1", "2"], "Qui sit ager optumus et qui"],
          [["1", "ca", "1", "3"], "deinceps"],
          [["1", "ca", "1", "4"], "De vineis"],
        ],
        {
          authorCode: "0684",
          workCode: "002",
          workId: "phi-json-lat0684.002",
          idtLevels: ["book", "chapter", "section", "line"],
        }
      );
      const rrV2 = preprocessForTest(convertRawPhi(rr));
      expect(rrV2.pages[0].singleHtml).toContain(
        "Qui Graeci scripserint<br>Qui sit ager optumus et qui deinceps<br>De vineis"
      );

      const rh = createPhiWorkJson(
        [
          [["4", "18", "1"], "Prima sententia."],
          [["4", "18", "2"], "[M. Tulli Ciceronis ad Herennium liber V]"],
        ],
        {
          authorCode: "0474",
          workCode: "073",
          workId: "phi-json-lat0474.073",
          idtLevels: ["book", "section", "line"],
        }
      );
      const rhWork = convertRawPhi(rh);
      expect(rhWork.info.author).toBe("Pseudo-Cicero");
      expect(extractRowText(rhWork.rows[0][1])).toBe("Prima sententia.");
      expect(preprocessForTest(rhWork).pages[0].singleHtml).toContain(
        '<span data-no-tokenize="true">[M. Tulli Ciceronis ad Herennium liber V]</span>'
      );
    });
  });

  describe("citation IDs & non-letter lines (§4.4, §4.5)", () => {
    it("normalizes hyphenated range IDs 10-11 -> 10_11 and rejects unsafe IDs", () => {
      const good = createPhiWorkJson([[["10-11"], "Versus duplex."]], {
        idtLevels: ["verse"],
      });
      expect(convertRawPhi(good).rows[0][0]).toEqual(["10_11"]);

      const bad = createPhiWorkJson([[['1"bad'], "Textus."]], {
        idtLevels: ["verse"],
      });
      expect(() => convertRawPhi(bad)).toThrow(/unsafe citation id part/);
    });

    it("handles empty lines, lacuna markers, lacuna with trailing quote, metrological lines, and fails fast on unexpected", () => {
      const work = createPhiWorkJson(
        [
          [["1"], ""],
          [["2"], "*"],
          [["3"], "* * *"],
          [["4"], ". . ."],
          [["5"], "* * *'"],
          [["6"], "= \u2013."],
          [["7"], "Finis."],
        ],
        { idtLevels: ["verse"] }
      );
      const result = convertRawPhi(work);
      expect(result.rows.map(([id]) => id[0])).toEqual([
        "2",
        "3",
        "4",
        "5",
        "6",
        "7",
      ]);
      expect(result.rows[0][1].toString()).toContain("<gap");
      expect(result.rows[3][1].toString()).toContain("<gap");
      expect(result.rows[3][1].toString()).toContain("'");
      expect(extractRowText(result.rows[4][1])).toBe("= \u2013.");

      const unexpected = createPhiWorkJson([[["1"], "@@@"]], {
        idtLevels: ["verse"],
      });
      expect(() => convertRawPhi(unexpected)).toThrow(
        /unexpected non-Latin\/Greek line/
      );
    });
  });

  describe("prose merging, de-hyphenation & boundary carry-over (§4.5)", () => {
    it("recombines intra-row and cross-section hyphenated words (including U+2010) and handles carryOverBreak === -1", () => {
      const work = createPhiWorkJson([
        [["1", "1", "1", "1"], "vener\u2010"],
        [["1", "1", "1", "2"], "abile tempus con\u2010"],
        [["1", "1", "2", "1"], "servare."],
        [["1", "1", "2", "2"], "Secunda sententia."],
      ]);
      const { work: result, stats } = convertRawPhiWithStats(work);
      expect(extractRowText(result.rows[0][1])).toBe(
        "venerabile tempus conservare."
      );
      expect(extractRowText(result.rows[1][1])).toBe("Secunda sententia.");
      expect(stats.hyphenCarryCount).toBe(1);
    });

    it("carries single-word continuation line without space/clause-end instead of crashing", () => {
      const work = createPhiWorkJson([
        [["1", "1", "1", "1"], "incom\u2010"],
        [["1", "1", "2", "1"], "pletum"],
        [["1", "1", "2", "2"], "sequens."],
      ]);
      const result = convertRawPhi(work);
      expect(extractRowText(result.rows[0][1])).toBe("incompletum");
      expect(extractRowText(result.rows[1][1])).toBe("sequens.");
    });

    it("supports carryUnpunctuated for Suetonius, keeps closing quotes with clause, and skips Latin abbreviations (P1-3)", () => {
      const suet = createPhiWorkJson(
        [
          [["Jul", "1", "1", "1"], "Annum agens sextum"],
          [["Jul", "1", "2", "1"], "decimum amisit.' Quare fugit."],
          [
            ["Tib", "12", "2", "1"],
            "alieniorem sibi sensit ex criminationibus",
          ],
          [
            ["Tib", "12", "3", "1"],
            "M. Lolli comitis et rectoris eius. uenit etiam.",
          ],
          [["Aug", "9", "1", "1"], "quartum aduersus Sextum"],
          [
            ["Aug", "10", "1", "1"],
            "Pompeium Cn. f(ilium). omnium bellorum initium.",
          ],
        ],
        {
          authorCode: "1348",
          workCode: "001",
          workId: "phi-json-lat1348.001",
          idtLevels: ["life", "chapter", "section", "line"],
        }
      );
      const { work: result, stats } = convertRawPhiWithStats(suet);
      expect(extractRowText(result.rows[0][1])).toBe(
        "Annum agens sextum decimum amisit.'"
      );
      expect(extractRowText(result.rows[1][1])).toBe("Quare fugit.");
      expect(extractRowText(result.rows[2][1])).toBe(
        "alieniorem sibi sensit ex criminationibus M. Lolli comitis et rectoris eius."
      );
      expect(extractRowText(result.rows[3][1])).toBe("uenit etiam.");
      expect(extractRowText(result.rows[4][1])).toBe(
        "quartum aduersus Sextum Pompeium Cn. f(ilium)."
      );
      expect(extractRowText(result.rows[5][1])).toBe(
        "omnium bellorum initium."
      );
      expect(stats.unpunctuatedBoundaries).toBe(3);
      expect(stats.unpunctuatedCarryCount).toBe(3);
    });

    it("skips leading editorial spans during carry-over and resets across headings/lacunae", () => {
      const work = createPhiWorkJson([
        [["1", "1", "1", "1"], "ver\u2010"],
        [
          ["1", "1", "2", "1"],
          [{ text: "[ed]", scopes: [1] }, "bum. Sequens."],
        ],
        [["1", "1", "2", "2"], "lacuna\u2010"],
        [["1", "1", "2", "3"], "* * *"],
        [["1", "1", "3", "1"], "NonCarry."],
      ]);
      const result = convertRawPhi(work);
      expect(extractRowText(result.rows[0][1])).toBe("verbum.");
      expect(extractRowText(result.rows[1][1])).toContain("Sequens.");
      expect(extractRowText(result.rows[2][1])).toBe("NonCarry.");
    });

    it("applies word-only carry on verse works and disables carry on fragments", () => {
      const verse = createPhiWorkJson(
        [
          [["1"], "prosimetricum ver\u2010"],
          [["2"], "bum sequitur hic"],
        ],
        { idtLevels: ["verse"] }
      );
      const vResult = convertRawPhi(verse);
      expect(extractRowText(vResult.rows[0][1])).toBe("prosimetricum verbum");
      expect(extractRowText(vResult.rows[1][1])).toBe("sequitur hic");

      const frag = createPhiWorkJson(
        [
          [["1", "1"], "fragmentum pri\u2010"],
          [["2", "1"], "mum alterum."],
        ],
        { idtLevels: ["fragment", "line"] }
      );
      const fResult = convertRawPhi(frag);
      expect(extractRowText(fResult.rows[0][1])).toBe("fragmentum pri\u2010");
      expect(extractRowText(fResult.rows[1][1])).toBe("mum alterum.");
    });
  });

  describe("non-contiguous ID collision resolution (§4.7)", () => {
    it("resolves audited multi-line collisions using PHI_WORK_CONFIG and asserts exact match count (P1-2)", () => {
      expect(PHI_WORK_CONFIG["phi-json-lat2349.007"]).toBeDefined();
      const serviusGeorg = createPhiWorkJson(
        [
          [["1", "72", "1"], "Prima nota ad 72."],
          [["1", "71", "1"], "Nota ad 71."],
          [["1", "72", "1"], "Secunda nota Ver\u2010"],
          [["1", "72", "2"], "gilius re\u2010"],
          [["1", "72", "3"], "creandorum."],
        ],
        {
          authorCode: "2349",
          workCode: "007",
          workId: "phi-json-lat2349.007",
          idtLevels: ["book", "verse", "line"],
        }
      );
      const result = convertRawPhi(serviusGeorg);
      expect(result.rows.map(([id]) => id.join("."))).toEqual([
        "1.72",
        "1.71",
        "1.72b",
      ]);
      expect(extractRowText(result.rows[2][1])).toBe(
        "Secunda nota Vergilius recreandorum."
      );

      // Fails if a declared resolution does not match!
      const noCollision = createPhiWorkJson([[["1", "71", "1"], "Una nota."]], {
        authorCode: "2349",
        workCode: "007",
        workId: "phi-json-lat2349.007",
        idtLevels: ["book", "verse", "line"],
      });
      expect(() => convertRawPhi(noCollision)).toThrow(/to match once/);
    });
  });

  describe("range-page pagination & titles (§4.2)", () => {
    it("puts short 1-level fragment works on a single range page with formatted title", () => {
      const work = createPhiWorkJson(
        [
          [["1", "1"], "Fragmentum primum."],
          [["2", "1"], "Fragmentum secundum."],
          [["3", "1"], "Fragmentum tertium."],
        ],
        { idtLevels: ["fragment", "line"] }
      );
      const result = convertRawPhi(work);
      expect(result.pages).toHaveLength(1);
      expect(result.pages[0].id).toEqual(["1"]);
      const v2 = preprocessForTest(result);
      expect(v2.pages[0].title).toBe("Fragments 1–3");
      // Row 2 doesn't start with page.id ["1"], so localId shows full ID "2".
      expect(v2.pages[0].singleHtml).toContain(
        '<span class="cite-local">2</span>'
      );
    });

    it("chunks long 1-level verse works into range pages", () => {
      const lines: PhiDecodedLine[] = [];
      for (let i = 1; i <= 310; i++) {
        lines.push([[String(i)], `Versus numerus ${i} in carmine.`]);
      }
      const work = createPhiWorkJson(lines, { idtLevels: ["verse"] });
      const result = convertRawPhi(work);
      expect(result.pages.length).toBeGreaterThan(1);
      const v2 = preprocessForTest(result);
      expect(v2.pages[0].title).toMatch(/^Lines 1–\d+$/);
    });

    it("splits multi-level books into balanced word-weight chunks when chunkWords is configured", () => {
      // Book 1 has ~11,000 words -> 2 balanced chunks (~5.5k each) under chunkWords: 5500.
      // Book 2 has ~2,000 words -> 1 chunk (no tiny tail page).
      const sentence50 = Array.from(
        { length: 50 },
        (_, i) => `verbum${i}`
      ).join(" ");
      const lines: PhiDecodedLine[] = [
        [["1", "t", "1"], [{ text: "LIBER I", scopes: [1] }]],
      ];
      for (let v = 1; v <= 22; v++) {
        for (let l = 1; l <= 10; l++) {
          lines.push([["1", String(v), String(l)], `${sentence50}.`]);
        }
      }
      lines.push([["2", "t", "1"], [{ text: "LIBER II", scopes: [1] }]]);
      for (let v = 1; v <= 4; v++) {
        for (let l = 1; l <= 10; l++) {
          lines.push([["2", String(v), String(l)], `${sentence50}.`]);
        }
      }
      const work = createPhiWorkJson(lines, {
        authorCode: "2349",
        workCode: "005",
        workId: "phi-json-lat2349.005",
        idtLevels: ["book", "verse", "line"],
      });
      const result = convertRawPhi(work);
      expect(result.pages).toHaveLength(3);
      expect(result.pages[0].id[0]).toBe("1");
      expect(result.pages[1].id[0]).toBe("1");
      expect(result.pages[2].id).toEqual(["2", "1"]);
      const v2 = preprocessForTest(result);
      expect(v2.pages[0].title).toMatch(/^Book 1, Verses 1–\d+$/);
      expect(v2.pages[1].title).toMatch(/^Book 1, Verses \d+–22$/);
      expect(v2.pages[2].title).toBe("Book 2, Verses 1–4");
    });
  });
});

describe("processPhiJson", () => {
  let tempDir: string;

  beforeEach(() => {
    tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "phi-json-v2-test-"));
  });

  afterEach(() => {
    if (fs.existsSync(tempDir)) {
      fs.rmSync(tempDir, { recursive: true, force: true });
    }
  });

  it("throws if works/ subdirectory does not exist", () => {
    expect(() => processPhiJson(tempDir)).toThrow(/works directory not found/);
  });

  it("reads sorted works/ and emits only ENABLED_PHI_WORKS", () => {
    const worksDir = path.join(tempDir, "works");
    fs.mkdirSync(worksDir);

    const seneca = createPhiWorkJson(
      [[["1", "1", "1", "1"], "Naturales quaestiones."]],
      {
        authorCode: "1017",
        workCode: "016",
        workId: "phi-json-lat1017.016",
      }
    );
    const suetonius = createPhiWorkJson(
      [[["Jul", "1", "1", "1"], "De vita Caesarum."]],
      {
        authorCode: "1348",
        workCode: "001",
        workId: "phi-json-lat1348.001",
        idtLevels: ["life", "chapter", "section", "line"],
      }
    );
    const staged = createPhiWorkJson([[["1", "1"], "Staged strict-PD work."]], {
      authorCode: "0684",
      workCode: "001",
      workId: "phi-json-lat0684.001",
      idtLevels: ["page", "line"],
    });
    const disabled = createPhiWorkJson([[["1", "1"], "Not yet enabled."]], {
      authorCode: "9999",
      workCode: "001",
      workId: "phi-json-lat9999.001",
      idtLevels: ["page", "line"],
    });

    fs.writeFileSync(
      path.join(worksDir, "lat1348.001.json"),
      JSON.stringify(suetonius)
    );
    fs.writeFileSync(
      path.join(worksDir, "lat1017.016.json"),
      JSON.stringify(seneca)
    );
    fs.writeFileSync(
      path.join(worksDir, "lat0684.001.json"),
      JSON.stringify(staged)
    );
    fs.writeFileSync(
      path.join(worksDir, "lat9999.001.json"),
      JSON.stringify(disabled)
    );
    // Root-level manifest.json must be ignored (no walkDir).
    fs.writeFileSync(
      path.join(tempDir, "manifest.json"),
      JSON.stringify({ schemaVersion: 2 })
    );

    expect(ENABLED_PHI_WORKS.has("phi-json-lat1017.016")).toBe(true);
    expect(ENABLED_PHI_WORKS.has("phi-json-lat1348.001")).toBe(true);
    expect(ENABLED_PHI_WORKS.has("phi-json-lat0684.001")).toBe(false);
    expect(ENABLED_PHI_WORKS.has("phi-json-lat1236.001")).toBe(false);
    expect(ENABLED_PHI_WORKS.has("phi-json-lat9999.001")).toBe(false);

    const results = processPhiJson(tempDir);
    expect(results.map((w) => w.info.workId)).toEqual([
      "phi-json-lat1017.016",
      "phi-json-lat1348.001",
    ]);
  });

  it("handles multiple inline headings within a single page/line page without citation collision", () => {
    const raw = createPhiWorkJson(
      [
        [["8", "1"], "Prima pars paginae."],
        [["8", "12t"], "PAVLO POST"],
        [["8", "13"], "Secunda pars paginae."],
        [["8", "20t"], "STATIM"],
        [["8", "21"], "Tertia pars paginae."],
      ],
      {
        authorCode: "0803",
        workCode: "001",
        workId: "phi-json-lat0803.001",
        idtLevels: ["page", "line"],
      }
    );

    const work = convertRawPhi(raw);
    expect(work.rows.map(([id, node]) => [id.join("."), node.name])).toEqual([
      ["8", "span"],
      ["8", "head"],
      ["8b", "span"],
      ["8", "head"],
      ["8c", "span"],
    ]);
  });

  it("joins bracket-trailing EOL hyphens while preserving the closing bracket", () => {
    const raw = createPhiWorkJson(
      [
        [["100", "1"], "et eam ⟨sig‐⟩"],
        [["100", "2"], "nificari per ⟨ma‐⟩"],
        [["100", "3"], "tronae nomen."],
      ],
      {
        authorCode: "1236",
        workCode: "001",
        workId: "phi-json-lat1236.001",
        idtLevels: ["page", "line"],
      }
    );

    const work = convertRawPhi(raw);
    expect(work.rows).toHaveLength(1);
    const text = extractRowText(work.rows[0][1]);
    expect(text).toBe("et eam ⟨sig⟩nificari per ⟨ma⟩tronae nomen.");
    expect(work.rows[0][1].toString()).toBe(
      "<span>et eam ⟨sig⟩nificari per ⟨ma⟩tronae nomen.</span>"
    );
  });

  it("recognizes \\d+t\\d+ heading tags (e.g. Asconius 10t1/10t2 ENARRATIO)", () => {
    const raw = createPhiWorkJson(
      [
        [["10", "1"], "Finis argumenti."],
        [["10", "10t1"], "ENARRATIO"],
        [["10", "10t2"], "CIRCA VERSVM A PRIMO"],
        [["10", "11"], "Initium enarrationis."],
      ],
      {
        authorCode: "0803",
        workCode: "001",
        workId: "phi-json-lat0803.001",
        idtLevels: ["page", "line"],
      }
    );

    const work = convertRawPhi(raw);
    expect(work.rows.map(([id, node]) => [id.join("."), node.name])).toEqual([
      ["10", "span"],
      ["10", "head"],
      ["10", "head"],
      ["10b", "span"],
    ]);
  });

  it("aliases PHI author spellings to existing Morcus authors", () => {
    const shortWork = createPhiWorkJson([[["1", "1"], "Arma virumque cano."]], {
      authorCode: "0959",
      workCode: "011",
      workId: "phi-json-lat0959.011",
      author: "Publius Ovidius Naso",
      title: "Medea",
      idtLevels: ["fragment", "verse"],
    });
    const convertedShort = convertRawPhi(shortWork);
    expect(convertedShort.info.author).toBe("P. Ovidius Naso");
  });

  it("keeps short 3-level play/fragment/verse collections on a single page", () => {
    const raw = createPhiWorkJson(
      [
        [["Ach", "1", "1"], "Primum fragmentum."],
        [["Add", "1", "1"], "Secundum fragmentum."],
        [["Agr", "1", "1"], "Tertium fragmentum."],
      ],
      {
        authorCode: "0119",
        workCode: "022",
        workId: "phi-json-lat0119.022",
        idtLevels: ["play", "fragment", "verse"],
      }
    );
    const work = convertRawPhi(raw);
    expect(work.textParts).toEqual(["Play", "Fragment", "line"]);
    expect(work.pages).toHaveLength(1);
    expect(work.pages[0].rows).toEqual([0, 3]);
  });

  it("tracks all 396 strict-PD PHI works while enabling only the 2 baseline works", () => {
    expect(STRICT_PD_PHI_WORKS.size).toBe(396);
    expect(STRICT_PD_PHI_WORKS.has("phi-json-lat1518.001")).toBe(true);
    expect(STRICT_PD_PHI_WORKS.has("phi-json-lat0097.001")).toBe(true);
    expect(STRICT_PD_PHI_WORKS.has("phi-json-lat0890.001")).toBe(true);
    expect(STRICT_PD_PHI_WORKS.has("phi-json-lat1285.001")).toBe(true);
    expect(ENABLED_PHI_WORKS.size).toBe(2);
    expect(ENABLED_PHI_WORKS.has("phi-json-lat1017.016")).toBe(true);
    expect(ENABLED_PHI_WORKS.has("phi-json-lat1348.001")).toBe(true);
  });

  it("forces verse mode for Plautus Argumenta (argument/line) and preserves line breaks", () => {
    const raw = createPhiWorkJson(
      [
        [
          ["ar1", "1"],
          [{ text: "P", fonts: [1] }, "rofecto domino"],
        ],
        [
          ["ar1", "2"],
          [{ text: "E", fonts: [1] }, "mit atque curat"],
        ],
      ],
      {
        authorCode: "1234",
        workCode: "013",
        workId: "phi-json-lat1234.013",
        idtLevels: ["argument", "line"],
      }
    );
    const work = convertRawPhi(raw);
    expect(work.textParts).toEqual(["Argument", "line"]);
    expect(work.rows).toHaveLength(2);
    expect(work.rows[0][0]).toEqual(["ar1", "1"]);
    expect(work.rows[1][0]).toEqual(["ar1", "2"]);
  });

  it("wraps metrical scansion placeholders in kind=editorial so corpus excludes them", () => {
    const raw = createPhiWorkJson(
      [[["1", "1"], "– ⏑ ⏑ – arma virumque ⏔ cano"]],
      {
        authorCode: "0097",
        workCode: "001",
        workId: "phi-json-lat0097.001",
        idtLevels: ["satire", "verse"],
      }
    );
    const work = convertRawPhi(raw);
    expect(work.rows[0][1].toString()).toContain(
      '<span kind="editorial">⏑</span>'
    );
    expect(work.rows[0][1].toString()).toContain(
      '<span kind="editorial">⏔</span>'
    );
    const corpusText = extractRowText(work.rows[0][1]);
    expect(corpusText).not.toContain("⏑");
    expect(corpusText).not.toContain("⏔");
    expect(corpusText).toContain("arma virumque");
    expect(corpusText).toContain("cano");
  });

  it("keeps short multi-level */Fragment prose works on one page and chunks long 3-level fragment works", () => {
    const shortMulti = createPhiWorkJson(
      [
        [["1", "1", "1"], "Primum fragmentum libri primi."],
        [["2", "1", "1"], "Primum fragmentum libri secundi."],
        [["3", "1", "1"], "Primum fragmentum libri tertii."],
      ],
      {
        authorCode: "0684",
        workCode: "012",
        workId: "phi-json-lat0684.012",
        idtLevels: ["letter", "fragment", "line"],
      }
    );
    const convertedShort = convertRawPhi(shortMulti);
    expect(convertedShort.textParts).toEqual(["Letter", "Fragment"]);
    expect(convertedShort.pages).toHaveLength(1);

    // 300 rows (> 250 SHORT_RANGE_MAX_ROWS) in a 3-level Play/Fragment/line work
    // must chunk by word target rather than falling back to 1 page per fragment.
    const longThreeLevel = createPhiWorkJson(
      Array.from({ length: 300 }, (_, i) => [
        [`P${Math.floor(i / 50)}`, String((i % 50) + 1), "1"],
        "Arma virumque cano Troiae qui primus ab oris",
      ]),
      {
        authorCode: "0119",
        workCode: "022",
        workId: "phi-json-lat0119.022",
        idtLevels: ["play", "fragment", "verse"],
      }
    );
    const convertedLong = convertRawPhi(longThreeLevel);
    expect(convertedLong.pages.length).toBeLessThanOrEqual(10);
  });

  it("deduplicates repeated 0xe3 witness citations across consecutive verse lines", () => {
    const raw = createPhiWorkJson(
      [
        [["1", "1"], "Haec tibi, rex, Phoebus", { "0xe3": "Iul. Val. 1.23" }],
        [["1", "2"], "Nomen si pergis aevo", { "0xe3": "Iul. Val. 1.23" }],
        [["1", "3"], "urbs tibi condenda est", { "0xe3": "Iul. Val. 1.23" }],
        [["2", "1"], "Prae cuncta vitae", { "0xe3": "Iul. Val. 1.23" }],
      ],
      {
        authorCode: "1672",
        workCode: "001",
        workId: "phi-json-lat1672.001",
        idtLevels: ["fragment", "line"],
      }
    );
    const work = convertRawPhi(raw);
    expect(work.rows[0][1].toString()).toContain("[Iul. Val. 1.23]");
    expect(work.rows[1][1].toString()).not.toContain("[Iul. Val. 1.23]");
    expect(work.rows[2][1].toString()).not.toContain("[Iul. Val. 1.23]");
    // New parent ("2") re-prints its witness citation.
    expect(work.rows[3][1].toString()).toContain("[Iul. Val. 1.23]");
  });
});
