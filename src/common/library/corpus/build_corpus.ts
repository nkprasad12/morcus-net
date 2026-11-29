import {
  CORPUS_DIR,
  CORPUS_FILE,
  type CorpusAuthorsSource,
  type CorpusInputWork,
} from "@/common/library/corpus/corpus_common";
import {
  CORPUS_INPUT_MANIFEST,
  writeCorpusInputManifest,
} from "@/common/library/corpus/corpus_library_utils";
import { buildCorpusCore } from "@/common/library/corpus/corpus_rust";
import {
  writeAuthorsFile,
  writeLemmataFile,
} from "@/common/library/corpus/corpus_serialization";
import { bytesToMib } from "@/common/misc_utils";
import { MorceusTables } from "@/morceus/cruncher_tables";
import fs from "fs";
import os from "os";
import path from "path";

interface WrittenCorpusJson extends CorpusAuthorsSource {
  idTable: {
    lemma: Record<string, number>;
  };
}

function stageIterableWorks(works: Iterable<CorpusInputWork>): string {
  const stagedDir = fs.mkdtempSync(
    path.join(os.tmpdir(), "morcus-corpus-input-")
  );
  try {
    const filenames: string[] = [];
    let index = 0;
    for (const work of works) {
      const filename = `work_${index}.json`;
      fs.writeFileSync(
        path.join(stagedDir, filename),
        JSON.stringify(work),
        "utf8"
      );
      filenames.push(filename);
      index += 1;
    }
    fs.writeFileSync(
      path.join(stagedDir, CORPUS_INPUT_MANIFEST),
      JSON.stringify({ works: filenames }),
      "utf8"
    );
    return stagedDir;
  } catch (err) {
    fs.rmSync(stagedDir, { recursive: true, force: true });
    throw err;
  }
}

function printArtifactSummary(corpusDir: string): void {
  try {
    const files = fs.readdirSync(corpusDir);
    console.debug("Corpus directory contents:");
    for (const file of files) {
      if (file.endsWith("-wal") || file.endsWith("-shm")) {
        continue; // Skip SQLite WAL and SHM files.
      }
      const filePath = `${corpusDir}/${file}`;
      const stat = fs.statSync(filePath);
      if (stat.isFile()) {
        const content = fs.readFileSync(filePath);
        let hash = 0;
        for (let i = 0; i < content.length; i++) {
          const char = content[i];
          hash = (hash << 5) - hash + char;
          hash |= 0; // Convert to 32bit integer
        }
        console.debug(
          `  - ${file}: ${bytesToMib(stat.size)} MB, hash: ${hash.toString(16)}`
        );
      }
    }
  } catch (e) {
    console.error("Could not read corpus directory", e);
  }
}

/**
 * Builds the Latin corpus into `corpusDir` using the native Rust corpus builder
 * (`buildCorpusCore`) for the 7 core index/text files, followed by TypeScript
 * suggestion-index generation (`authors.json` and `lemmata.db`).
 *
 * Accepts either:
 * - A directory path (`string`): writes `manifest.json` into that directory in
 *   canonical sort order (`writeCorpusInputManifest`) and passes it directly to Rust.
 * - An in-memory `Iterable<CorpusInputWork>`: stages work JSONs and `manifest.json`
 *   in a temporary directory (cleaned up in `finally`), preserving iteration order.
 *
 * Fresh Morceus tables are always serialized to a temporary file before invoking
 * Rust (and cleaned up in `finally`), avoiding stale-table drift.
 *
 * Note: Rust publishes the 7 core corpus files into `corpusDir` before the TS
 * `writeAuthorsFile` (`VALID_WORK_CODE` / duplicate-code assertions) and
 * `writeLemmataFile` (`checkLemmataQueryable`) checks run, so a failure in those
 * checks leaves the newly published core files alongside any prior suggestion files.
 */
export async function buildCorpus(
  source: string | Iterable<CorpusInputWork>,
  corpusDir: string = CORPUS_DIR
): Promise<void> {
  const startTime = Date.now();
  let stagedInputDir: string | undefined = undefined;
  let tmpTablesDir: string | undefined = undefined;
  try {
    let inputDir: string;
    if (typeof source === "string") {
      writeCorpusInputManifest(source);
      inputDir = source;
    } else {
      stagedInputDir = stageIterableWorks(source);
      inputDir = stagedInputDir;
    }

    tmpTablesDir = fs.mkdtempSync(path.join(os.tmpdir(), "morcus-tables-"));
    const tmpTablesPath = path.join(tmpTablesDir, "morceusTables.json");
    await MorceusTables.save(undefined, tmpTablesPath);

    const stats = buildCorpusCore({
      inputDir,
      tablesPath: tmpTablesPath,
      outputDir: corpusDir,
    });

    const corpusJson: WrittenCorpusJson = JSON.parse(
      fs.readFileSync(path.join(corpusDir, CORPUS_FILE), "utf8")
    );
    writeAuthorsFile(corpusJson, corpusDir);
    writeLemmataFile(Object.keys(corpusJson.idTable.lemma), corpusDir);

    printArtifactSummary(corpusDir);
    console.debug(`Corpus stats:`, stats);
    console.debug(`Corpus indexing runtime: ${Date.now() - startTime}ms`);
  } finally {
    if (stagedInputDir !== undefined) {
      fs.rmSync(stagedInputDir, { recursive: true, force: true });
    }
    if (tmpTablesDir !== undefined) {
      fs.rmSync(tmpTablesDir, { recursive: true, force: true });
    }
  }
}
