/**
 * @jest-environment jsdom
 */
import fs from "fs";
import path from "path";
import * as he from "he";

import { checkPresent } from "@/common/assert";
import { processTei2 } from "@/common/library/process_work";
import {
  extractRowText,
  LIB_CORPUS_INPUT_DIR,
} from "@/common/library/corpus/corpus_library_utils";
import type { CorpusInputWork } from "@/common/library/corpus/corpus_common";
import { LIB_DEFAULT_DIR } from "@/common/library/library_lookup";
import type {
  LibraryWorkMetadata,
  ProcessedWork2,
  ProcessedWorkContentNodeType,
} from "@/common/library/library_types";
import { LIBRARY_DB } from "@/common/library/preprocess/preprocessed_types";
import { preprocessWorkToV2 } from "@/common/library/preprocess/work_preprocessor";
import { ReadOnlyDb } from "@/common/sql_helper";
import { processTokens } from "@/common/text_cleaning";
import { XmlNode } from "@/common/xml/xml_node";
import { parseRawXml } from "@/common/xml/xml_utils";
import {
  isLatinWord,
  tokenizeSubtree,
} from "@/web/ui/core/text/tokenize.client";

type ContentNode = XmlNode<ProcessedWorkContentNodeType>;

function el(
  name: ProcessedWorkContentNodeType,
  attrs: [string, string][] = [],
  ...children: (ContentNode | string)[]
): ContentNode {
  return new XmlNode<ProcessedWorkContentNodeType>(name, attrs, children);
}

function span(
  attrs: [string, string][] = [],
  ...children: (ContentNode | string)[]
): ContentNode {
  return el("span", attrs, ...children);
}

const ITALIC: [string, string][] = [
  ["rend", "italic"],
  ["rendParent", "hi"],
];
const BOLD: [string, string][] = [
  ["rend", "bold"],
  ["rendParent", "hi"],
];
const OVERLINE: [string, string][] = [
  ["rend", "overline"],
  ["rendParent", "hi"],
];
const SMALLCAPS: [string, string][] = [
  ["rend", "smallcaps"],
  ["rendParent", "hi"],
];
const LINE: [string, string][] = [["l", "1"]];

function extractPlainPassageText(passageHtml: string): string | null {
  let inner = passageHtml;
  if (
    inner.startsWith('<p class="reader-paragraph">') &&
    inner.endsWith("</p>")
  ) {
    inner = inner
      .slice('<p class="reader-paragraph">'.length, -"</p>".length)
      .trim();
  } else if (
    inner.startsWith('<span class="reader-line">') &&
    inner.endsWith("</span>")
  ) {
    inner = inner.slice('<span class="reader-line">'.length, -"</span>".length);
  } else if (
    inner.startsWith('<span class="reader-line indent">') &&
    inner.endsWith("</span>")
  ) {
    inner = inner.slice(
      '<span class="reader-line indent">'.length,
      -"</span>".length
    );
  } else {
    return null;
  }
  if (
    inner.startsWith('<span class="indent indent-para">') &&
    inner.endsWith("</span>")
  ) {
    inner = inner.slice(
      '<span class="indent indent-para">'.length,
      -"</span>".length
    );
  } else if (
    inner.startsWith('<span class="indent">') &&
    inner.endsWith("</span>")
  ) {
    inner = inner.slice('<span class="indent">'.length, -"</span>".length);
  }
  return inner.includes("<") ? null : inner;
}

/**
 * Returns true when `rowIdx` is an empty heading row whose ID is shared with a
 * subsequent non-empty row in the same contiguous run of identical IDs.
 */
function isEmptyDuplicateHeadingRow(
  rowKeys: string[],
  corpusRows: string[],
  rowIdx: number
): boolean {
  if (corpusRows[rowIdx] !== "") {
    return false;
  }
  const id = rowKeys[rowIdx];
  for (let j = rowIdx + 1; j < rowKeys.length && rowKeys[j] === id; j++) {
    if (corpusRows[j] !== "") {
      return true;
    }
  }
  return false;
}

/**
 * Aligns a rendered page's `sectionLines` (represented by `citedIds`, where
 * `undefined` marks an uncited row such as a `<h3 class="reader-subheading">`
 * heading) to a contiguous slice of `rowKeys` starting at or after `nextRow`.
 *
 * Returns the starting corpus row index, or `-1` if no valid alignment exists.
 */
function findPageStartRow(
  rowKeys: string[],
  corpusRows: string[],
  citedIds: (string | undefined)[],
  nextRow: number
): number {
  const numSections = citedIds.length;
  const maxStart = rowKeys.length - numSections;
  if (nextRow > maxStart) {
    return -1;
  }
  const firstCited = citedIds.findIndex((id) => id !== undefined);
  if (firstCited === -1) {
    return nextRow;
  }
  const targetId = checkPresent(citedIds[firstCited]);
  for (
    let rowIdx = rowKeys.indexOf(targetId, nextRow + firstCited);
    rowIdx !== -1;
    rowIdx = rowKeys.indexOf(targetId, rowIdx + 1)
  ) {
    const startIdx = rowIdx - firstCited;
    if (startIdx > maxStart) {
      break;
    }
    let allMatch = true;
    for (let k = 0; k < numSections; k++) {
      const id = citedIds[k];
      if (id === undefined) {
        continue;
      }
      const idx = startIdx + k;
      if (
        rowKeys[idx] !== id ||
        isEmptyDuplicateHeadingRow(rowKeys, corpusRows, idx)
      ) {
        allMatch = false;
        break;
      }
    }
    if (allMatch) {
      return startIdx;
    }
  }
  return -1;
}

const TEST_METADATA: LibraryWorkMetadata = {
  author: "Test Author",
  name: "Test Work",
  id: "test.work",
  urlAuthor: "test_author",
  urlName: "test_work",
  attribution: "perseus",
};

function makeWork(
  rows: ContentNode[],
  options?: { textParts?: string[]; notes?: XmlNode[] }
): ProcessedWork2 {
  const textParts = options?.textParts ?? ["book", "chapter"];
  return {
    info: {
      title: "Test Work",
      author: "Test Author",
      workId: "test.work",
      attribution: "perseus",
    },
    textParts,
    rows: rows.map((row, i) => [
      textParts.length === 1 ? [`${i + 1}`] : ["1", `${i + 1}`],
      row,
    ]),
    pages: [
      { id: textParts.length === 1 ? ["1"] : ["1"], rows: [0, rows.length] },
    ],
    navTree: { id: [], children: [] },
    notes: options?.notes ?? [
      new XmlNode("span", [], ["First apparatus note."]),
      new XmlNode("span", [], ["Second apparatus note."]),
    ],
  };
}

/**
 * Extracts `[wordIndex, word]` pairs as tokenized by the V2 reader on a
 * rendered `.reader-passage` element.
 */
function tokenizeReaderPassage(passage: HTMLElement): [number, string][] {
  const linked: [number, string][] = [];
  tokenizeSubtree(passage, {
    joinAcrossInline: true,
    renderWord: (token, _cleanWord, wordIndex, _root, part) => {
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

/**
 * Renders `work` via `preprocessWorkToV2` and returns the reader's tokenized
 * `[wordIndex, word]` sequence for each row on page 0.
 */
function readerWordsForWork(work: ProcessedWork2): [number, string][][] {
  const html = preprocessWorkToV2(work, TEST_METADATA).pages[0].singleHtml;
  const root = document.createElement("div");
  root.innerHTML = html;
  return Array.from(
    root.querySelectorAll<HTMLElement>(".reader-section > .reader-passage")
  ).map(tokenizeReaderPassage);
}

/**
 * Extracts `[wordIndex, word]` pairs as indexed by the corpus pipeline from
 * `extractRowText(row)`.
 */
function corpusWordsFromText(text: string): [number, string][] {
  return Array.from(processTokens(text))
    .filter(([, isWord]) => isWord)
    .map(([token], i): [number, string] => [i, token])
    .filter(([, word]) => isLatinWord(word, true).isLatin);
}

function corpusWordsForRow(row: ContentNode): [number, string][] {
  return corpusWordsFromText(extractRowText(row));
}

function assertRowParity(
  rows: ContentNode[],
  options?: { textParts?: string[]; notes?: XmlNode[] }
): [number, string][][] {
  const work = makeWork(rows, options);
  const actualReader = readerWordsForWork(work);
  const expectedCorpus = rows.map(corpusWordsForRow);
  expect(actualReader).toEqual(expectedCorpus);
  return actualReader;
}

const TEI_HEADER = `
<teiHeader xml:lang="eng">
  <fileDesc>
    <titleStmt>
      <title xml:lang="lat">Test Work</title>
      <author>Julius Caesar</author>
    </titleStmt>
    <sourceDesc><p>Test</p></sourceDesc>
  </fileDesc>
  <encodingDesc>
    <refsDecl>
      <refState unit="book" delim="."/>
      <refState unit="section"/>
    </refsDecl>
  </encodingDesc>
</teiHeader>`;

function parseTeiWork(
  sectionsXml: string[],
  leafUnit: "section" | "line" = "section"
): ProcessedWork2 {
  const header =
    leafUnit === "line"
      ? TEI_HEADER.replace('unit="section"', 'unit="line"')
      : TEI_HEADER;
  const body =
    leafUnit === "line"
      ? `<div type="textpart" subtype="book" n="1">${sectionsXml
          .map((s, i) => `<l n="${i + 1}">${s}</l>`)
          .join("\n")}</div>`
      : `<div type="textpart" subtype="book" n="1">${sectionsXml
          .map(
            (s, i) =>
              `<div type="textpart" subtype="section" n="${i + 1}">${s}</div>`
          )
          .join("\n")}</div>`;
  const xml = parseRawXml(
    `<TEI xmlns="http://www.tei-c.org/ns/1.0">${header}<text><body>${body}</body></text></TEI>`,
    { keepWhitespace: true }
  );
  return processTei2(xml, { workId: "test.work" });
}

describe("row_text_parity: extractRowText vs V2 reader tokenization", () => {
  describe("Rule 1: source whitespace decides where a tag meets text", () => {
    it("joins unstyled inline tags flush against surrounding text into one word", () => {
      const rows = [
        // `ping<add>endi</add>`
        span([], "rationem ping", span([], "endi"), " artis"),
        // `epist<add>u</add>la`
        span([], "licentiore epist", span([], "u"), "la narrare"),
      ];
      const result = assertRowParity(rows);
      expect(result[0]).toEqual([
        [0, "rationem"],
        [1, "pingendi"],
        [2, "artis"],
      ]);
      expect(result[1]).toEqual([
        [0, "licentiore"],
        [1, "epistula"],
        [2, "narrare"],
      ]);
    });

    it("joins styled inline spans (<hi>, <strong>, smallcaps, overline) flush with text", () => {
      const rows = [
        // `<hi>im</hi>petu`
        span([], span(ITALIC, "im"), "petu liberavissent"),
        // enclitic after italic: `<hi>vallem</hi>que`
        span([], "per ", span(ITALIC, "vallem"), "que Duriae"),
        // bold and italic within the same word
        span([], "ut ", span(ITALIC, "i"), "am e", span(BOLD, "st")),
        // partly overlined Roman numeral: `<hi rend="overline">DC</hi>VII`
        span([], "passus ", span(OVERLINE, "DC"), "VII et ora"),
        // smallcaps mid-word and whole-word (uppercased in source text, as in Perseus)
        span([], "senatus ", span(SMALLCAPS, "POPULUS"), "que Romanus"),
        // `<b>` (from `<label>`) flush with text
        span([], el("b", [], "C"), "aecilius Metellus"),
      ];
      const result = assertRowParity(rows);
      expect(result[0]).toEqual([
        [0, "impetu"],
        [1, "liberavissent"],
      ]);
      expect(result[1]).toEqual([
        [0, "per"],
        [1, "vallemque"],
        [2, "Duriae"],
      ]);
      expect(result[2]).toEqual([
        [0, "ut"],
        [1, "iam"],
        [2, "est"],
      ]);
      expect(result[3]).toEqual([
        [0, "passus"],
        [1, "DCVII"],
        [2, "et"],
        [3, "ora"],
      ]);
      expect(result[4]).toEqual([
        [0, "senatus"],
        [1, "POPULUSque"],
        [2, "Romanus"],
      ]);
      expect(result[5]).toEqual([
        [0, "Caecilius"],
        [1, "Metellus"],
      ]);
    });

    it("preserves word breaks when whitespace is inside or outside inline tags", () => {
      const rows = [
        span(
          [],
          "Gallia ",
          span(ITALIC, "est "),
          "omnis ",
          span(ITALIC, " divisa")
        ),
      ];
      const result = assertRowParity(rows);
      expect(result[0]).toEqual([
        [0, "Gallia"],
        [1, "est"],
        [2, "omnis"],
        [3, "divisa"],
      ]);
    });

    it("joins intra-word <del> ([...]) and <supplied> (⟨...⟩) spans from TEI into one word", () => {
      const work = parseTeiWork([
        'verbum obsole<del>n</del>tior et tacere<del>m</del> vel <del>s</del>et <supplied rend="smallcaps">T</supplied>K finis.',
      ]);
      const actualReader = readerWordsForWork(work);
      const expectedCorpus = work.rows.map(([, row]) => corpusWordsForRow(row));
      expect(actualReader).toEqual(expectedCorpus);
      expect(actualReader[0]).toEqual([
        [0, "verbum"],
        [1, "obsole[n]tior"],
        [2, "et"],
        [3, "tacere[m]"],
        [4, "vel"],
        [5, "[s]et"],
        [6, "⟨T⟩K"],
        [7, "finis"],
      ]);
    });
  });

  describe("Rule 2: two adjacent sibling tags with nothing between them break words", () => {
    it("breaks words at unstyled sibling seams (e.g. `</choice><choice>`, `</add><add>`)", () => {
      const rows = [
        // Livy `</choice><choice>`
        span(
          [],
          "dixit ",
          span([["origName", "reg"]], "tum"),
          span([["origName", "corr"]], "Cocles"),
          " ait"
        ),
        // Pliny `ping<add>endi</add><add>fingendi</add>que`
        span(
          [],
          "rationem ping",
          span([], "endi"),
          span([], "fingendi"),
          "que artis"
        ),
      ];
      const result = assertRowParity(rows);
      expect(result[0]).toEqual([
        [0, "dixit"],
        [1, "tum"],
        [2, "Cocles"],
        [3, "ait"],
      ]);
      expect(result[1]).toEqual([
        [0, "rationem"],
        [1, "pingendi"],
        [2, "fingendique"],
        [3, "artis"],
      ]);
    });

    it("breaks words at styled sibling seams (`</hi><hi>`, `<hi>...</hi><corr>...</corr>`)", () => {
      const rows = [
        span(
          [],
          "compertum ",
          span(ITALIC, "se"),
          span(ITALIC, "habere"),
          " dilectum ",
          span(ITALIC, "et"),
          span([["origName", "corr"]], "legionibus")
        ),
      ];
      const result = assertRowParity(rows);
      expect(result[0]).toEqual([
        [0, "compertum"],
        [1, "se"],
        [2, "habere"],
        [3, "dilectum"],
        [4, "et"],
        [5, "legionibus"],
      ]);
    });

    it("agrees end-to-end from TEI `<choice>...</choice><choice>...</choice>`", () => {
      const work = parseTeiWork([
        "dixit <choice><reg>tum</reg><orig>tunc</orig></choice><choice><corr>Cocles</corr><sic>Coclez</sic></choice> ait.",
        "rationem ping<add>endi</add><add>fingendi</add>que artis.",
      ]);
      const actualReader = readerWordsForWork(work);
      const expectedCorpus = work.rows.map(([, row]) => corpusWordsForRow(row));
      expect(actualReader).toEqual(expectedCorpus);
      expect(actualReader[0]).toEqual([
        [0, "dixit"],
        [1, "tum"],
        [2, "Cocles"],
        [3, "ait"],
      ]);
      expect(actualReader[1]).toEqual([
        [0, "rationem"],
        [1, "pingendi"],
        [2, "fingendique"],
        [3, "artis"],
      ]);
    });
  });

  describe('Rule 2 exception: `join="1"` flush seam', () => {
    it("joins sibling spans when the second carries `join='1'` (PHI mid-word span seam)", () => {
      const rows = [
        span(
          [],
          span(SMALLCAPS, "QVID"),
          span(
            [
              ["kind", "servius-auctus"],
              ["join", "1"],
            ],
            span(SMALLCAPS, "VE")
          ),
          " petat"
        ),
      ];
      const result = assertRowParity(rows);
      expect(result[0]).toEqual([
        [0, "QVIDVE"],
        [1, "petat"],
      ]);
    });
  });

  describe("Rule 2 exception: a superscript sibling is set flush", () => {
    it("joins a siglum and its superscript (Pliny's `<hi rend=bold>R</hi><hi rend=sup>2</hi>`)", () => {
      const SUP: [string, string][] = [
        ["rend", "sup"],
        ["rendParent", "hi"],
      ];
      const result = assertRowParity([
        span(
          [],
          "circuli spatio ",
          span(BOLD, "R"),
          span(SUP, "2"),
          " ",
          span(BOLD, "E"),
          span(SUP, "2"),
          " solaris"
        ),
      ]);
      expect(result[0]).toEqual([
        [0, "circuli"],
        [1, "spatio"],
        [4, "solaris"],
      ]);
    });
  });

  describe("Rule 3: adjacent sibling tags where the first ends in `-` join as one hyphenated word", () => {
    it("joins `<hi>lon-</hi><hi>gitudo</hi>` and unstyled `<span>lon-</span><span>gitudo</span>`", () => {
      const rows = [
        span(
          [],
          "Europae ",
          span(ITALIC, "lon-"),
          span(ITALIC, "gitudo"),
          " est"
        ),
        span([], "Europae ", span([], "lon-"), span([], "gitudo"), " est"),
        span([], "Europae ", span(ITALIC, "lon-"), span([], "gitudo"), " est"),
      ];
      const result = assertRowParity(rows);
      for (const rowTokens of result) {
        expect(rowTokens).toEqual([
          [0, "Europae"],
          [1, "lon-gitudo"],
          [2, "est"],
        ]);
      }
    });

    it('agrees end-to-end from TEI `<hi rend="italic">lon-</hi><hi rend="italic">gitudo</hi>`', () => {
      const work = parseTeiWork([
        'Europae <hi rend="italic">lon-</hi><hi rend="italic">gitudo</hi> est.',
      ]);
      const actualReader = readerWordsForWork(work);
      const expectedCorpus = work.rows.map(([, row]) => corpusWordsForRow(row));
      expect(actualReader).toEqual(expectedCorpus);
      expect(actualReader[0]).toEqual([
        [0, "Europae"],
        [1, "lon-gitudo"],
        [2, "est"],
      ]);
    });
  });

  describe("Rule 4: structural elements and markers always break words", () => {
    it("breaks words at <note>, <gap>, <space>, and <br> markers even without surrounding spaces", () => {
      const rows = [
        span(
          [],
          "alpha",
          el("note", [["noteId", "0"]]),
          "beta",
          el("gap"),
          "gamma",
          el("space"),
          "delta",
          el("br"),
          "epsilon"
        ),
        // Styled word split by a note marker: `<hi>i</hi>am<note/>que`
        span(
          [],
          "ut ",
          span(ITALIC, "i"),
          "am",
          el("note", [["noteId", "1"]]),
          "que e",
          span(BOLD, "st")
        ),
      ];
      const result = assertRowParity(rows);
      expect(result[0]).toEqual([
        [0, "alpha"],
        [1, "beta"],
        [2, "gamma"],
        [3, "delta"],
        [4, "epsilon"],
      ]);
      expect(result[1]).toEqual([
        [0, "ut"],
        [1, "iam"],
        [2, "que"],
        [3, "est"],
      ]);
    });

    it("breaks words at verse lines, blocks, blockquotes, indented elements, headings, and lists", () => {
      const rows = [
        // Verse lines inside a prose row
        span(
          [],
          span(LINE, "arma virumque"),
          span([...LINE, ["rend", "indent"]], "cano Troiae")
        ),
        // Heading, block, blockquote, indented paragraph
        span(
          [],
          el("head", [], "Caput"),
          span([["sectionHead", "1"]], "Titulus"),
          span([["block", "1"]], "unum"),
          span([["rend", "blockquote"]], "duo"),
          span(
            [
              ["rend", "indent"],
              ["rendParent", "p"],
            ],
            "tria"
          ),
          "quattuor"
        ),
        // List items
        span(
          [],
          el(
            "ul",
            [],
            el("li", [], el("b", [], "I"), span([], "primus")),
            el("li", [], span([], "secundus"))
          )
        ),
      ];
      const result = assertRowParity(rows);
      expect(result[0]).toEqual([
        [0, "arma"],
        [1, "virumque"],
        [2, "cano"],
        [3, "Troiae"],
      ]);
      expect(result[1]).toEqual([
        [0, "Caput"],
        [1, "Titulus"],
        [2, "unum"],
        [3, "duo"],
        [4, "tria"],
        [5, "quattuor"],
      ]);
      expect(result[2]).toEqual([
        [0, "I"],
        [1, "primus"],
        [2, "secundus"],
      ]);
    });

    it("agrees on verse works (where `isVerseWork` wraps rows in `.reader-line`)", () => {
      const work = parseTeiWork(
        [
          "Arma virumque cano, <note>Note 1</note>Troiae qui primus ab oris",
          '<hi rend="indent">Italiam fato profugus Laviniaque venit</hi>',
        ],
        "line"
      );
      const actualReader = readerWordsForWork(work);
      const expectedCorpus = work.rows.map(([, row]) => corpusWordsForRow(row));
      expect(actualReader).toEqual(expectedCorpus);
    });
  });

  describe("Rule 5: speaker labels are not words; drama markup agrees", () => {
    const kind = (k: string, ...children: (ContentNode | string)[]) =>
      span([["kind", k]], ...children);

    it("skips a dialogue's inline speaker label and a speaker quoted in prose", () => {
      const result = assertRowParity([
        span([], kind("speaker-inline", "VA."), " Quod est istud?"),
        span([], kind("speaker-inline", "SCIPIO."), "Saepe"),
        span(
          [],
          "Tum ",
          span([], kind("speaker", "H."), span(LINE, "Sed quid oculis"))
        ),
      ]);
      expect(result[0]).toEqual([
        [0, "Quod"],
        [1, "est"],
        [2, "istud"],
      ]);
      expect(result[1]).toEqual([[0, "Saepe"]]);
      expect(result[2]).toEqual([
        [0, "Tum"],
        [1, "Sed"],
        [2, "quid"],
        [3, "oculis"],
      ]);
    });

    it("gives speaker, stage and cast list rows no words", () => {
      const result = assertRowParity([
        kind("speaker", "Sosia"),
        kind("stage", "(SIMO. SOSIA.)"),
        span(
          [],
          kind(
            "cast-list",
            kind("cast-person", "CHREMES, ", kind("role-name", "senex.")),
            kind("cast-person", "DAVUS,", kind("role-name", "servus."))
          ),
          span([["block", "1"]], "ACTA LUDIS MEGALENSIBUS")
        ),
      ]);
      expect(result[0]).toEqual([]);
      expect(result[1]).toEqual([]);
      // The didascalia after the cast list is still text.
      expect(result[2]).toEqual([
        [0, "ACTA"],
        [1, "LUDIS"],
        [2, "MEGALENSIBUS"],
      ]);
    });

    it("gives editorial matter no words, inside a row or as a whole row", () => {
      const result = assertRowParity([
        // A letter's dateline and salutation (`<label rend="opener">`).
        el(
          "b",
          [],
          span(
            [
              ["kind", "editorial"],
              ["rend", "italic"],
              ["rendParent", "seg"],
            ],
            "Scr. Romae a. 689."
          ),
          el("br"),
          span([], "CICERO ATTICO salutem")
        ),
        // Sigla, a row of their own.
        span(
          [["kind", "editorial"]],
          el("head", [], "SIGLA"),
          span([["block", "1"]], "F = codex Florentinus"),
          span([["block", "1"]], "B = cod. Ottobonianus")
        ),
        // An English heading (Catullus 62).
        el("head", [["kind", "editorial"]], "Youths"),
        // Dateline and text, flush: still a word break.
        span([], span([["kind", "editorial"]], "Scr."), "Romae"),
      ]);
      expect(result).toEqual([
        [
          [0, "CICERO"],
          [1, "ATTICO"],
          [2, "salutem"],
        ],
        [],
        [],
        [[0, "Romae"]],
      ]);
    });

    it("keeps unclear letters in their word and breaks at a manuscript blank", () => {
      const result = assertRowParity([
        span(
          LINE,
          "comba",
          kind("unclear", "e"),
          "pumamitalme",
          kind("unclear", "t"),
          "lo est"
        ),
        span(LINE, "sapientiam tuam", kind("tei-space"), "haec quidem"),
      ]);
      expect(result[0]).toEqual([
        [0, "combaepumamitalmetlo"],
        [1, "est"],
      ]);
      expect(result[1]).toEqual([
        [0, "sapientiam"],
        [1, "tuam"],
        [2, "haec"],
        [3, "quidem"],
      ]);
    });

    it("agrees end-to-end on a play from TEI", () => {
      const xml = parseRawXml(
        `<TEI xmlns="http://www.tei-c.org/ns/1.0">
        <teiHeader><fileDesc><titleStmt><title>Amphitruo</title><author>Plautus</author></titleStmt>
        <sourceDesc><p>Test</p></sourceDesc></fileDesc>
        <encodingDesc><refsDecl xml:id="CTS">
          <citeStructure match="/TEI/text/body" use="@xml:base">
            <citeStructure unit="act" match="div/div[@subtype='act']" use="@n">
              <citeStructure unit="scene" match="div[@subtype='scene']" use="@n">
                <citeStructure unit="line" match="l" use="@n"/>
              </citeStructure>
            </citeStructure>
          </citeStructure>
        </refsDecl></encodingDesc></teiHeader>
        <text><body><div type="edition">
          <div type="textpart" subtype="act" n="1"><div type="textpart" subtype="scene" n="1">
            <stage>(SOSIA. MERCVRIVS.)</stage>
            <sp><speaker>Mercvrivs</speaker>
              <l n="292">Ibo ut erus quod imperavit.</l><lb ed="actscene" n="5"/>
              <l n="293" part="I">sed quis hic est homo?</l>
            </sp>
            <sp><speaker>Sosia</speaker>
              <l n="293b" part="F">Nullus comba<unclear>e</unclear>pumam <space/> est</l>
            </sp>
          </div></div>
        </div></body></text></TEI>`,
        { keepWhitespace: true }
      );
      const work = processTei2(xml, { workId: "test.work" });
      const actualReader = readerWordsForWork(work);
      const expectedCorpus = work.rows.map(([, row]) => corpusWordsForRow(row));
      expect(actualReader).toEqual(expectedCorpus);
      expect(actualReader).toEqual([
        [],
        [],
        [
          [0, "Ibo"],
          [1, "ut"],
          [2, "erus"],
          [3, "quod"],
          [4, "imperavit"],
        ],
        [
          [0, "sed"],
          [1, "quis"],
          [2, "hic"],
          [3, "est"],
          [4, "homo"],
        ],
        [],
        [
          [0, "Nullus"],
          [1, "combaepumam"],
          [2, "est"],
        ],
      ]);
    });
  });

  describe("page-to-corpus row alignment", () => {
    it("aligns a page starting with an inline heading that shares its ID with the section below", () => {
      // Mirrors phi-json-lat0845.001 (Columella): row 1 is an empty <head>
      // with id "2.1" immediately preceding the prose section "2.1".
      const rowKeys = ["1.6", "2.1", "2.1", "2.2"];
      const corpusRows = [
        "collem autem",
        "",
        "Peracta repastinatione",
        "si conpluribus",
      ];
      expect(
        findPageStartRow(rowKeys, corpusRows, [undefined, "2.1", "2.2"], 1)
      ).toBe(1);
    });

    it("aligns multiple leading headings including duplicate-ID headings at page 0", () => {
      // Mirrors phi-json-lat1380.001 (Philumenus) and phi-json-lat0474.070
      // (Cicero frr.): multiple uncited headings precede the first cited row.
      const rowKeys = ["", "1.103", "1.103", "1.104"];
      const corpusRows = ["", "", "Reumatizat venter", "constringere ventrem"];
      expect(
        findPageStartRow(
          rowKeys,
          corpusRows,
          [undefined, undefined, "1.103", "1.104"],
          0
        )
      ).toBe(0);
    });

    it("skips an unrendered empty heading row sharing an ID with a single-section page", () => {
      const rowKeys = ["2.1", "2.1"];
      const corpusRows = ["", "Peracta repastinatione"];
      expect(findPageStartRow(rowKeys, corpusRows, ["2.1"], 0)).toBe(1);
    });

    it("returns -1 for missing, extra, or reordered section rows", () => {
      const rowKeys = ["1.1", "1.2", "1.3"];
      const corpusRows = ["prima", "secunda", "tertia"];
      // Missing middle row
      expect(findPageStartRow(rowKeys, corpusRows, ["1.1", "1.3"], 0)).toBe(-1);
      // Extra row beyond corpus length
      expect(
        findPageStartRow(rowKeys, corpusRows, ["1.1", "1.2", "1.3", "1.4"], 0)
      ).toBe(-1);
      // Reordered rows
      expect(findPageStartRow(rowKeys, corpusRows, ["1.2", "1.1"], 0)).toBe(-1);
    });
  });

  const dbPath = path.resolve(process.cwd(), LIB_DEFAULT_DIR, LIBRARY_DB);
  const corpusDir = path.resolve(process.cwd(), LIB_CORPUS_INPUT_DIR);
  const runSweep =
    process.env.LIBRARY_PARITY_SWEEP === "1" &&
    fs.existsSync(dbPath) &&
    fs.existsSync(corpusDir);

  (runSweep ? describe : describe.skip)(
    "whole-library sweep (LIBRARY_PARITY_SWEEP=1)",
    () => {
      it("walks every row of every built work and checks corpus vs reader word parity", () => {
        const db = ReadOnlyDb.getDatabase(dbPath);
        const works = db
          .prepare("SELECT id FROM works ORDER BY sort_order ASC")
          .all() as { id: string }[];
        const selectPages = db.prepare(
          "SELECT page_index, single_html FROM pages WHERE work_id = ? ORDER BY page_index ASC"
        );

        let totalWorks = 0;
        let totalRows = 0;
        let mismatchedRows = 0;
        const mismatchesByWork = new Map<
          string,
          {
            count: number;
            examples: {
              rowIdx: number;
              rowId: string;
              firstDiffIdx: number;
              readerSlice: [number, string][];
              corpusSlice: [number, string][];
              corpusText: string;
              passageHtml: string;
            }[];
          }
        >();

        const passageEl = document.createElement("div");
        const PASSAGE_MARKER = '<div class="reader-passage">';
        const SECTION_END_SUFFIX = "</div></div>";

        let caseOnlyRows = 0;
        const caseOnlyByWork = new Map<string, number>();

        for (const { id: workId } of works) {
          const corpusFile = path.join(corpusDir, `${workId}.json`);
          if (!fs.existsSync(corpusFile)) {
            continue;
          }
          totalWorks++;
          const corpus: CorpusInputWork = JSON.parse(
            fs.readFileSync(corpusFile, "utf8")
          );
          const dbPages = selectPages.all(workId) as {
            page_index: number;
            single_html: string;
          }[];
          const rowKeys = corpus.rowIds.map((id) => id.join("."));
          // Each page renders a contiguous run of rows, one section per row,
          // but where a run starts depends on pagination details the corpus
          // input does not record (headings joined to the first page, rows
          // on no page). So each page is aligned on its first cited section.
          let nextRow = 0;

          for (let p = 0; p < dbPages.length; p++) {
            const sectionLines = dbPages[p].single_html.split(
              /\n(?=<div class="reader-section)/
            );
            const citedIds = sectionLines.map(
              (line) =>
                /^<div class="reader-section[^"]*" id="sec-([^"]+)"/.exec(
                  line
                )?.[1]
            );
            const startIdx = findPageStartRow(
              rowKeys,
              corpus.rows,
              citedIds,
              nextRow
            );
            expect(startIdx).toBeGreaterThanOrEqual(nextRow);
            const endIdx = startIdx + sectionLines.length;
            expect(endIdx).toBeLessThanOrEqual(rowKeys.length);
            citedIds.forEach((id, k) => {
              if (id !== undefined) {
                expect(rowKeys[startIdx + k]).toBe(id);
              }
            });
            nextRow = endIdx;

            for (let k = 0; k < sectionLines.length; k++) {
              const rowIdx = startIdx + k;
              totalRows++;
              const line = sectionLines[k];
              const markerIdx = line.indexOf(PASSAGE_MARKER);
              expect(markerIdx).toBeGreaterThanOrEqual(0);
              expect(line.endsWith(SECTION_END_SUFFIX)).toBe(true);
              const passageHtml = line.slice(
                markerIdx + PASSAGE_MARKER.length,
                line.length - SECTION_END_SUFFIX.length
              );

              let linked: [number, string][];
              const plainText = extractPlainPassageText(passageHtml);
              if (plainText !== null) {
                // Fast path: a single text node inside `<p class="reader-paragraph">`
                // or `<span class="reader-line">` with no inner markup produces one
                // text run in `tokenizeSubtree`, which feeds `processTokens` +
                // `isLatinWord` identically to `corpusWordsFromText`.
                linked = corpusWordsFromText(he.decode(plainText));
              } else {
                passageEl.innerHTML = passageHtml;
                delete passageEl.dataset.wordsEnhanced;
                linked = tokenizeReaderPassage(passageEl);
              }

              const expected = corpusWordsFromText(corpus.rows[rowIdx]);

              let firstBoundaryDiffIdx = -1;
              let hasCaseDiff = false;
              if (linked.length !== expected.length) {
                firstBoundaryDiffIdx = Math.min(linked.length, expected.length);
              }
              const limit = Math.min(linked.length, expected.length);
              for (let m = 0; m < limit; m++) {
                if (
                  linked[m][0] !== expected[m][0] ||
                  linked[m][1].toLowerCase() !== expected[m][1].toLowerCase()
                ) {
                  firstBoundaryDiffIdx = m;
                  break;
                }
                if (linked[m][1] !== expected[m][1]) {
                  hasCaseDiff = true;
                }
              }

              if (hasCaseDiff && firstBoundaryDiffIdx === -1) {
                caseOnlyRows++;
                caseOnlyByWork.set(
                  workId,
                  (caseOnlyByWork.get(workId) ?? 0) + 1
                );
              }

              if (firstBoundaryDiffIdx !== -1) {
                const firstDiffIdx = firstBoundaryDiffIdx;
                mismatchedRows++;
                let entry = mismatchesByWork.get(workId);
                if (!entry) {
                  entry = { count: 0, examples: [] };
                  mismatchesByWork.set(workId, entry);
                }
                entry.count++;
                if (entry.examples.length < 5) {
                  entry.examples.push({
                    rowIdx,
                    rowId: corpus.rowIds[rowIdx].join("."),
                    firstDiffIdx,
                    readerSlice: linked.slice(
                      Math.max(0, firstDiffIdx - 1),
                      firstDiffIdx + 3
                    ),
                    corpusSlice: expected.slice(
                      Math.max(0, firstDiffIdx - 1),
                      firstDiffIdx + 3
                    ),
                    corpusText: corpus.rows[rowIdx].slice(0, 200),
                    passageHtml: passageHtml.slice(0, 240),
                  });
                }
              }
            }
          }
        }

        console.log(
          `Parity sweep: ${totalRows} rows in ${totalWorks} works, ` +
            `${mismatchedRows} mismatched, ${caseOnlyRows} differing only in ` +
            `case (${caseOnlyByWork.size} works)`
        );
        if (mismatchedRows > 0) {
          const lines: string[] = [
            `Found ${mismatchedRows} mismatched row(s) across ${mismatchesByWork.size}/${totalWorks} works (${totalRows} rows checked):`,
          ];
          for (const [workId, info] of mismatchesByWork) {
            lines.push(`  ${workId}: ${info.count} row(s)`);
            for (const ex of info.examples) {
              lines.push(
                `    row ${ex.rowIdx} (${ex.rowId}) @ token #${ex.firstDiffIdx}:`
              );
              lines.push(`      reader: ${JSON.stringify(ex.readerSlice)}`);
              lines.push(`      corpus: ${JSON.stringify(ex.corpusSlice)}`);
              lines.push(`      text:   ${JSON.stringify(ex.corpusText)}`);
              lines.push(`      html:   ${JSON.stringify(ex.passageHtml)}`);
            }
          }
          throw new Error(lines.join("\n"));
        }

        expect(mismatchedRows).toBe(0);
      });
    }
  );
});
