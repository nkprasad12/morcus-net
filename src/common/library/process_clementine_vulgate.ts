import fs from "fs";
import { assert } from "@/common/assert";
import { envVar } from "@/common/env_vars";
import {
  BIBLICAL_BOOKS,
  biblicalBookByUsfm,
} from "@/common/library/biblical_books";
import type {
  DocumentInfo,
  ProcessedWork2,
} from "@/common/library/library_types";
import {
  assertOutputInvariants,
  buildNavTree,
  divideWork,
} from "@/common/library/process_work";
import { XmlNode } from "@/common/xml/xml_node";

export const VULGATE_RAW_PATH_ENV = "VULGATE_RAW_PATH";
export const CLEMENTINE_VULGATE_WORK_ID = "clementine-vulgate";

const VERSE_LINE_RE = /^([0-9A-Z]{3}) (\d+):(\d+)\t(.+)$/;
const TEXT_PARTS = ["book", "chapter", "verse"];
const BOOK_ORDER_BY_USFM: ReadonlyMap<string, number> = new Map(
  BIBLICAL_BOOKS.map((book, index) => [book.usfm, index])
);

/**
 * Strips French typographical spaces before `:;?!` while preserving authentic
 * 1592 Clementine orthography (`æ`, `Æ`, `œ`, `ë`, `j`).
 */
export function cleanVulgateVerseText(text: string): string {
  return text.replace(/ ([;:?!])/g, "$1").trim();
}

/**
 * Converts the headerless `vulgata_clementina_verses.tsv` contents into a
 * `ProcessedWork2` (1 unified work: `Biblia Sacra Vulgata`), asserting
 * canonical 73-book coverage, monotonic book/chapter/verse ordering, and all
 * `assertOutputInvariants` checks.
 */
export function convertClementineVulgate(
  tsvContent: string,
  file: string = "vulgata_clementina_verses.tsv"
): ProcessedWork2 {
  const rawLines = tsvContent.endsWith("\n")
    ? tsvContent.slice(0, -1).split("\n")
    : tsvContent.split("\n");

  assert(rawLines.length > 0 && rawLines[0] !== "", `${file}: empty TSV`);

  const rows: ProcessedWork2["rows"] = [];
  const seenBooks = new Set<string>();
  const seenVerseIds = new Set<string>();

  let prevBookIdx = -1;
  let prevChapter = 0;
  let prevVerse = 0;

  for (let i = 0; i < rawLines.length; i++) {
    const lineNo = i + 1;
    const line = rawLines[i];
    const match = VERSE_LINE_RE.exec(line);
    if (match === null) {
      throw new Error(
        `${file}:${lineNo}: malformed TSV line: ${JSON.stringify(line)}`
      );
    }

    const [, usfm, chapterStr, verseStr, rawText] = match;
    const book = biblicalBookByUsfm(usfm);
    if (book === undefined) {
      throw new Error(`${file}:${lineNo}: unknown USFM book code "${usfm}"`);
    }

    const bookIdx = BOOK_ORDER_BY_USFM.get(usfm)!;
    const chapter = Number(chapterStr);
    const verse = Number(verseStr);
    assert(
      chapter >= 1 && verse >= 1,
      () => `${file}:${lineNo}: invalid chapter/verse ${chapter}:${verse}`
    );

    if (bookIdx !== prevBookIdx) {
      assert(
        bookIdx > prevBookIdx,
        () =>
          `${file}:${lineNo}: book "${usfm}" is out of canonical order (after "${BIBLICAL_BOOKS[prevBookIdx].usfm}")`
      );
      assert(
        chapter === 1,
        () =>
          `${file}:${lineNo}: book "${usfm}" starts at chapter ${chapter}, expected 1`
      );
      prevBookIdx = bookIdx;
      prevChapter = chapter;
      prevVerse = verse;
    } else if (chapter !== prevChapter) {
      assert(
        chapter === prevChapter + 1,
        () =>
          `${file}:${lineNo}: non-contiguous chapter ${usfm} ${chapter} after ${prevChapter}`
      );
      prevChapter = chapter;
      prevVerse = verse;
    } else {
      assert(
        verse > prevVerse,
        () =>
          `${file}:${lineNo}: non-increasing verse ${usfm} ${chapter}:${verse} after ${prevVerse}`
      );
      prevVerse = verse;
    }

    const verseIdKey = `${book.code}.${chapter}.${verse}`;
    assert(
      !seenVerseIds.has(verseIdKey),
      () => `${file}:${lineNo}: duplicate verse ID "${verseIdKey}"`
    );
    seenVerseIds.add(verseIdKey);
    seenBooks.add(usfm);

    const cleanedText = cleanVulgateVerseText(rawText);
    assert(
      cleanedText.length > 0,
      () => `${file}:${lineNo}: empty verse text for "${verseIdKey}"`
    );

    rows.push([
      [book.code, String(chapter), String(verse)],
      new XmlNode("span", [], [cleanedText]),
    ]);
  }

  const missingBooks = BIBLICAL_BOOKS.filter((b) => !seenBooks.has(b.usfm)).map(
    (b) => b.usfm
  );
  assert(
    missingBooks.length === 0,
    () =>
      `${file}: missing ${
        missingBooks.length
      } canonical book(s): ${missingBooks.join(", ")}`
  );

  const pages = divideWork(rows, TEXT_PARTS);
  const navTree = buildNavTree(pages);
  assertOutputInvariants({ rows, pages, textParts: TEXT_PARTS });

  const info: DocumentInfo = {
    workId: CLEMENTINE_VULGATE_WORK_ID,
    author: "Vulgata Clementina",
    title: "Biblia Sacra Vulgata (Clementina, 1592)",
    shortTitle: "Biblia Sacra Vulgata",
    editor: "Sixto-Clementine Commission (1592)",
    attribution: "publicDomain",
    licence: "CC0 1.0 Universal (Public Domain Dedication)",
    sourceRef: ["https://github.com/nkprasad12/modern-douay-rheims"],
    citationStyle: "biblical",
  };

  return {
    info,
    textParts: TEXT_PARTS,
    rows,
    pages,
    navTree,
  };
}

/**
 * Reads and converts `vulgata_clementina_verses.tsv`. The prod build passes
 * the path inside its clone of the pinned commit; local builds read
 * `VULGATE_RAW_PATH` (`.env` via `set_up_or_update.sh`). Throws if neither is
 * provided or the file is missing, so a build cannot silently ship without
 * the Clementine Vulgata.
 */
export function processClementineVulgate(
  tsvPath: string = envVar(VULGATE_RAW_PATH_ENV)
): ProcessedWork2 {
  if (!fs.existsSync(tsvPath)) {
    throw new Error(
      `Clementine Vulgata TSV not found at ${tsvPath}: point ${VULGATE_RAW_PATH_ENV} at vulgata_clementina_verses.tsv in a checkout of the pinned modern-douay-rheims upstream (\`./morcus.sh upstream status\`).`
    );
  }
  const content = fs.readFileSync(tsvPath, "utf8");
  return convertClementineVulgate(content, tsvPath);
}
