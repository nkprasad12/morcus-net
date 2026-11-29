/**
 * @jest-environment jsdom
 */
import {
  CORPUS_INPUT_MANIFEST,
  extractRowText,
  latinWorksFromLibrary,
  toAuthorCode,
  writeCorpusInputManifest,
} from "@/common/library/corpus/corpus_library_utils";
import type { CorpusInputWork } from "@/common/library/corpus/corpus_common";
import fs from "fs";
import os from "os";
import path from "path";
import type {
  LibraryWorkMetadata,
  ProcessedWork2,
  ProcessedWorkContentNodeType,
} from "@/common/library/library_types";
import { preprocessWorkToV2 } from "@/common/library/preprocess/work_preprocessor";
import { transformContentNode } from "@/common/library/process_work";
import { processTokens } from "@/common/text_cleaning";
import { XmlNode } from "@/common/xml/xml_node";
import {
  isLatinWord,
  tokenizeSubtree,
} from "@/web/ui/core/text/tokenize.client";

type ContentNode = XmlNode<ProcessedWorkContentNodeType>;

function el(
  name: ProcessedWorkContentNodeType,
  attrs: [string, string][],
  ...children: (ContentNode | string)[]
): ContentNode {
  return new XmlNode<ProcessedWorkContentNodeType>(name, attrs, children);
}

function span(
  attrs: [string, string][],
  ...children: (ContentNode | string)[]
): ContentNode {
  return el("span", attrs, ...children);
}

const ITALIC: [string, string][] = [
  ["rend", "italic"],
  ["rendParent", "hi"],
];
const LINE: [string, string][] = [["l", "1"]];

function words(text: string): string[] {
  return Array.from(processTokens(text))
    .filter(([, isWord]) => isWord)
    .map(([token]) => token);
}

describe("extractRowText", () => {
  it("keeps a word whole across a bare inline wrapper", () => {
    const row = span([], "licentiore epist", span([], "u"), "la narrare");
    expect(extractRowText(row)).toBe("licentiore epistula narrare");
  });

  it("keeps a word whole across styled inline markup", () => {
    const row = span([], "ut ", span(ITALIC, "i"), "am e", span(ITALIC, "st"));
    expect(words(extractRowText(row))).toEqual(["ut", "iam", "est"]);
  });

  it("joins an enclitic to marked-up text", () => {
    const row = span([], "per ", span(ITALIC, "vallem"), "que Duriae");
    expect(words(extractRowText(row))).toEqual(["per", "vallemque", "Duriae"]);
  });

  it("breaks words between adjacent sibling elements", () => {
    const row = span(
      [],
      "compertum ",
      span(ITALIC, "se"),
      span(ITALIC, "habere"),
      " dilectum ",
      span(ITALIC, "et"),
      span([["origName", "corr"]], "legionibus")
    );
    expect(words(extractRowText(row))).toEqual([
      "compertum",
      "se",
      "habere",
      "dilectum",
      "et",
      "legionibus",
    ]);
  });

  it("joins a word hyphenated across adjacent sibling elements", () => {
    const row = span(
      [],
      "Europae ",
      span(ITALIC, "lon-"),
      span(ITALIC, "gitudo"),
      " est"
    );
    expect(words(extractRowText(row))).toEqual([
      "Europae",
      "lon-gitudo",
      "est",
    ]);
  });

  it("keeps source whitespace between ordinary words", () => {
    const row = span(
      [],
      "Gallia est ",
      span(ITALIC, "omnis"),
      " divisa in ",
      span([["origName", "corr"]], "partes"),
      " tres."
    );
    expect(extractRowText(row)).toBe("Gallia est omnis divisa in partes tres.");
  });

  it("does not add spaces before punctuation after inline markup", () => {
    const row = span([], span([["origName", "abbr"]], "Q"), ". Caecilius");
    expect(extractRowText(row)).toBe("Q. Caecilius");
  });

  it("breaks words at verse lines", () => {
    const row = span(
      [],
      span(LINE, "arma virumque"),
      span(LINE, "cano Troiae")
    );
    expect(extractRowText(row)).toBe("arma virumque\ncano Troiae");
  });

  it("breaks words at blocks, blockquotes, and headings", () => {
    const row = span(
      [],
      el("head", [], "Caput"),
      span([["block", "1"]], "unum"),
      span([["rend", "blockquote"]], "duo"),
      "tria"
    );
    expect(extractRowText(row)).toBe("Caput\nunum\nduo\ntria");
  });

  it("indents indented lines", () => {
    const row = span(
      [],
      span(LINE, "Hexameter"),
      span([...LINE, ["rend", "indent"]], " pentameter ")
    );
    expect(extractRowText(row)).toBe("Hexameter\n    pentameter");
  });

  it("indents upstream's align(indent) spelling like indent", () => {
    const tei = (rend: string) =>
      transformContentNode(
        new XmlNode("l", [["rend", rend]], [" pentameter "]),
        [" pentameter "]
      );
    const row = (rend: string) => span([], span(LINE, "Hexameter"), tei(rend));

    expect(extractRowText(row("align(indent)"))).toBe(
      "Hexameter\n    pentameter"
    );
    expect(extractRowText(row("align(indent)"))).toBe(
      extractRowText(row("indent"))
    );
  });

  it("breaks words at markers that contribute no text", () => {
    const row = span(
      [],
      "alpha",
      el("note", [["noteId", "0"]]),
      "beta",
      el("gap", []),
      "gamma",
      el("br", []),
      "delta"
    );
    expect(words(extractRowText(row))).toEqual([
      "alpha",
      "beta",
      "gamma",
      "delta",
    ]);
  });

  it("collapses whitespace runs and trims the row", () => {
    const row = span([], "\n  una  ", span([], "  duae \n"), "  tres  ");
    expect(extractRowText(row)).toBe("una duae tres");
  });

  it("upper-cases small caps", () => {
    const row = span([], "senatus ", span([["rend", "smallcaps"]], "populus"));
    expect(extractRowText(row)).toBe("senatus POPULUS");
  });

  it("joins sibling elements marked join='1' without inserting a word break", () => {
    const row = span(
      [],
      span([["rend", "smallcaps"]], "qvid"),
      span(
        [
          ["kind", "servius-auctus"],
          ["join", "1"],
        ],
        span([["rend", "smallcaps"]], "ve")
      )
    );
    expect(extractRowText(row)).toBe("QVIDVE");
  });
});

const METADATA: LibraryWorkMetadata = {
  author: "Pliny",
  name: "Naturalis Historia",
  id: "pliny.nh",
  urlAuthor: "pliny",
  urlName: "nh",
  attribution: "perseus",
};

function makeWork(rows: ContentNode[]): ProcessedWork2 {
  return {
    info: {
      title: "Naturalis Historia",
      author: "Pliny",
      workId: "pliny.nh",
      attribution: "perseus",
    },
    textParts: ["book", "chapter"],
    rows: rows.map((row, i) => [["1", `${i + 1}`], row]),
    pages: [{ id: ["1"], rows: [0, rows.length] }],
    navTree: { id: [], children: [] },
    notes: [new XmlNode("note", [], ["A note on the text."])],
  };
}

/** The `[wordIndex, word]` pairs the V2 reader links in each rendered row. */
function readerWords(work: ProcessedWork2): [number, string][][] {
  const html = preprocessWorkToV2(work, METADATA).pages[0].singleHtml;
  const root = document.createElement("div");
  root.innerHTML = html;
  document.body.replaceChildren(root);
  return Array.from(root.querySelectorAll<HTMLElement>(".reader-passage")).map(
    (passage) => {
      const linked: [number, string][] = [];
      tokenizeSubtree(passage, {
        // As the reader does (`reader_view.client.ts`, `enhancePassage`).
        joinAcrossInline: true,
        renderWord: (token, _cleanWord, wordIndex, _root, part) => {
          // A word split across elements is rendered in parts; record it once.
          if (part === undefined || part.index === 0) {
            linked.push([wordIndex, part?.word ?? token]);
          }
          const out = document.createElement("span");
          out.textContent = token;
          return out;
        },
      });
      return linked;
    }
  );
}

/** The `[wordIndex, word]` pairs the corpus indexes for a row, Latin words only. */
function corpusWords(row: ContentNode): [number, string][] {
  return words(extractRowText(row))
    .map((word, i): [number, string] => [i, word])
    .filter(([, word]) => isLatinWord(word, true).isLatin);
}

describe("corpus row text matches V2 reader tokens", () => {
  it("agrees on word offsets across inline markup and markers", () => {
    const rows = [
      span(
        [],
        "Libros Naturalis Historiae, novicium Camenis Quiritium tuorum opus, ",
        "natos apud me proxima fetura licentiore epist",
        span([], "u"),
        "la narrare constitui tibi."
      ),
      span(
        [],
        "Gallia est ",
        span([["origName", "corr"]], "omnis"),
        " divisa",
        el("note", [["noteId", "0"]]),
        " in partes ",
        el("gap", []),
        " tres, ",
        span(ITALIC, "quarum"),
        " unam incolunt Belgae."
      ),
      span(
        [],
        span(LINE, "arma virumque cano,"),
        span([...LINE, ["rend", "indent"]], "Troiae qui primus ab oris"),
        span([["rend", "blockquote"]], "Italiam fato profugus"),
        "Laviniaque venit"
      ),
    ];
    const work = makeWork(rows);

    expect(readerWords(work)).toEqual(rows.map(corpusWords));
  });

  it("finds the whole word that inline markup falls inside", () => {
    const row = span([], "licentiore epist", span([], "u"), "la narrare");
    const [linked] = readerWords(makeWork([row]));

    expect(linked).toContainEqual([1, "epistula"]);
    expect(corpusWords(row)).toContainEqual([1, "epistula"]);
  });

  it("agrees on word breaks where two sibling tags meet", () => {
    const rows = [
      // Livy 2.10.11, `</choice><choice>`.
      span([], "dixit ", span([], "tum"), span([], "Cocles"), " ait."),
      // Pliny 1.praef, `ping<add>endi</add><add>fingendi</add>que`.
      span(
        [],
        "rationem ping",
        span([["origName", "add"]], "endi"),
        span([["origName", "add"]], "fingendique"),
        " artis."
      ),
      span([], "compertum ", span(ITALIC, "se"), span(ITALIC, "habere"), "."),
    ];
    const linked = readerWords(makeWork(rows));

    expect(linked).toEqual(rows.map(corpusWords));
    expect(linked[0]).toContainEqual([1, "tum"]);
    expect(linked[1]).toContainEqual([2, "fingendique"]);
    expect(linked[2]).toContainEqual([2, "habere"]);
  });

  it("agrees on words that continue across inline styling", () => {
    const OVERLINE: [string, string][] = [["rend", "overline"]];
    const rows = [
      // Cicero phi0474.phi043 1.1, `<hi>im</hi>petu`.
      span([], span(ITALIC, "im"), "petu liberavissent."),
      // Livy 5.34.9, an enclitic after marked-up text.
      span([], "per ", span(ITALIC, "vallem"), "que Duriae."),
      // Pliny, a hyphenated word across adjacent tags (rule 3).
      span([], "Europae ", span(ITALIC, "lon-"), span(ITALIC, "gitudo"), "."),
      // Pliny 3.3, a partly overlined numeral.
      span([], "p. ", span(OVERLINE, "DC"), "VII et ora."),
      // A styled seam inside a word, then a note marker that still breaks.
      span(
        [],
        "ut ",
        span(ITALIC, "i"),
        "am",
        el("note", [["noteId", "0"]]),
        "que e",
        span([["rend", "bold"]], "st")
      ),
    ];
    const linked = readerWords(makeWork(rows));

    expect(linked).toEqual(rows.map(corpusWords));
    expect(linked[0]).toContainEqual([0, "impetu"]);
    expect(linked[1]).toContainEqual([1, "vallemque"]);
    expect(linked[2]).toContainEqual([1, "lon-gitudo"]);
    expect(linked[3]).toContainEqual([1, "DCVII"]);
    expect(linked[4]).toEqual([
      [0, "ut"],
      [1, "iam"],
      [2, "que"],
      [3, "est"],
    ]);
  });
});

describe("toAuthorCode", () => {
  it.each([
    // Shortened reader slugs.
    ["Cornelius Nepos", "Nepos"],
    ["Silius Italicus", "Silius"],
    ["Curtius Rufus, Quintus", "Curtius"],
    ["Florus, Lucius Annaeus", "Florus"],
    ["Ammianus Marcellinus", "Ammianus"],
    ["Pompeius Trogus", "Trogus"],
    ["Pliny the Elder", "PlinyElder"],
    ["Pliny the Younger", "PlinyYounger"],
    ["Seneca the Elder", "SenecaElder"],
    ["L. Annaeus Seneca iunior", "SenecaYounger"],
    ["L. Annaeus Seneca", "SenecaYounger"],
    ["Seneca, Lucius Annaeus", "SenecaYounger"],
    // Multi-word slugs.
    ["Scriptores Historiae Augustae", "HistoriaAugusta"],
    ["Q. Tullius Cicero", "QuintusCicero"],
    ["Valerius Flaccus", "ValeriusFlaccus"],
    ["Appendix Vergiliana", "AppendixVergiliana"],
    ["Pseudo-Caesar", "PseudoCaesar"],
    // Derived by `urlify`, with no custom slug.
    ["Minucius Felix", "MinuciusFelix"],
    ["Calpurnius Siculus", "CalpurniusSiculus"],
    ["Ausonius, Decimus Magnus", "Ausonius"],
    ["Boethius", "Boethius"],
  ])("maps %s to %s", (author, code) => {
    expect(toAuthorCode(author)).toBe(code);
  });

  it("derives a code for an author with no custom slug", () => {
    expect(toAuthorCode("Nobody Inparticular")).toBe("NobodyInparticular");
  });

  it("rejects an author whose code can't be a query token", () => {
    expect(() => toAuthorCode("Ennius 2")).toThrow(/corpus query/);
  });
});

describe("writeCorpusInputManifest", () => {
  let tmpDir: string;

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "morcus-manifest-test-"));
  });

  afterEach(() => {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  function writeWork(filename: string, work: Partial<CorpusInputWork>): void {
    const full: CorpusInputWork = {
      id: filename.slice(0, -5),
      workName: "Default Work",
      author: "Default Author",
      authorCode: "Default",
      rows: ["arma virumque cano"],
      rowIds: [["1"]],
      sectionDepth: 1,
      ...work,
    };
    fs.writeFileSync(path.join(tmpDir, filename), JSON.stringify(full), "utf8");
  }

  it("sorts by authorCode then shortTitle ?? workName and excludes SKIPS and manifest.json", () => {
    writeWork("vergil_aen.json", {
      authorCode: "Vergil",
      workName: "Aeneid",
    });
    writeWork("cicero_z.json", {
      authorCode: "Cicero",
      workName: "Zeta",
      shortTitle: "Alpha",
    });
    writeWork("cicero_b.json", {
      authorCode: "Cicero",
      workName: "Beta",
    });
    // Skipped duplicate Heroides work
    writeWork("phi0959.phi002.perseus-lat2.json", {
      authorCode: "Ovid",
      workName: "Heroides",
    });
    // Non-JSON file should also be ignored
    fs.writeFileSync(path.join(tmpDir, "notes.txt"), "ignore me", "utf8");
    // Pre-existing manifest.json should be excluded from input scan
    fs.writeFileSync(
      path.join(tmpDir, CORPUS_INPUT_MANIFEST),
      JSON.stringify({ works: ["stale.json"] }),
      "utf8"
    );

    const filenames = writeCorpusInputManifest(tmpDir);
    expect(filenames).toEqual([
      "cicero_z.json",
      "cicero_b.json",
      "vergil_aen.json",
    ]);

    const parsed = JSON.parse(
      fs.readFileSync(path.join(tmpDir, CORPUS_INPUT_MANIFEST), "utf8")
    );
    expect(parsed).toEqual({
      works: ["cicero_z.json", "cicero_b.json", "vergil_aen.json"],
    });

    // Round-trip: calling again with manifest.json present produces identical output,
    // and latinWorksFromLibrary matches the exact same order while ignoring manifest.json.
    expect(writeCorpusInputManifest(tmpDir)).toEqual(filenames);
    expect(Array.from(latinWorksFromLibrary(tmpDir)).map((w) => w.id)).toEqual([
      "cicero_z",
      "cicero_b",
      "vergil_aen",
    ]);
  });
});
