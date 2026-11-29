import { assert, assertEqual } from "@/common/assert";
import { envVar } from "@/common/env_vars";
import { buildCorpus } from "@/common/library/corpus/build_corpus";
import {
  LIB_CORPUS_INPUT_DIR,
  saveAsCorpusInputWork,
} from "@/common/library/corpus/corpus_library_utils";
import {
  EnglishTranslations,
  LOCAL_REPO_WORKS,
} from "@/common/library/library_constants";
import {
  SHORT_TITLE_BY_WORK_ID,
  shortWorkTitle,
  URL_NAME_BY_WORK_ID,
  urlifyAuthor,
  urlifyWork,
} from "@/common/library/library_slugs";
export { SHORT_TITLE_BY_WORK_ID, URL_NAME_BY_WORK_ID };
import { LIB_DEFAULT_DIR } from "@/common/library/library_lookup";
import {
  loadPatches,
  type LibraryPatch,
  type LibraryPatchMap,
} from "@/common/library/library_patches";
import {
  LibraryWorkMetadata,
  type DocumentInfo,
  type ProcessedWork2,
  type TranslationInfo,
} from "@/common/library/library_types";
import { processClementineVulgate } from "@/common/library/process_clementine_vulgate";
import { processHypotactic } from "@/common/library/process_hypotactic";
import { processPhiJson } from "@/common/library/process_phi_json";
import { processTheLatinLibrary } from "@/common/library/process_thelatinlibrary";
import { processTei2 } from "@/common/library/process_work";
import { preprocessWorkToV2 } from "@/common/library/preprocess/work_preprocessor";
import type { V2PreprocessedWork } from "@/common/library/preprocess/preprocessed_types";
import { readCtsMetadata, type CtsMetadata } from "@/common/xml/tei_utils";
import { XmlNode } from "@/common/xml/xml_node";
import { parseRawXml } from "@/common/xml/xml_utils";
import { MorceusCruncher } from "@/morceus/crunch";
import { MorceusTables } from "@/morceus/cruncher_tables";
import { CruncherOptions } from "@/morceus/cruncher_types";
import { parseRomanNumeral } from "@/morceus/numerals/roman_numerals";
import { V2LibraryDbWriter } from "@/web/ui/reader/reader_loader.server";
import fs from "fs";
import path from "path";

// TODO: We should just crawl some root.
const LOCAL_REPO_ROOT = "texts/latin/perseus";

const LOCAL_REPO_WORK_PATHS = LOCAL_REPO_WORKS.map(
  (work) => `${LOCAL_REPO_ROOT}/${work}`
);

/** Index just past the `<!DOCTYPE ...>` that starts at `start`. */
function endOfDoctype(xml: string, start: number): number {
  let inSubset = false;
  let quote: string | undefined = undefined;
  for (let i = start + "<!DOCTYPE".length; i < xml.length; i++) {
    const c = xml[i];
    if (quote !== undefined) {
      if (c === quote) quote = undefined;
    } else if (c === '"' || c === "'") {
      quote = c;
    } else if (inSubset && xml.startsWith("<!--", i)) {
      const close = xml.indexOf("-->", i + 4);
      assert(close >= 0, "Unterminated comment in DOCTYPE");
      i = close + 2;
    } else if (c === "[") {
      inSubset = true;
    } else if (c === "]") {
      inSubset = false;
    } else if (c === ">" && !inSubset) {
      return i + 1;
    }
  }
  throw new Error("Unterminated DOCTYPE");
}

/**
 * Removes the XML prolog: everything before the root element. That is the
 * XML declaration, processing instructions (upstream Perseus files carry one
 * or two `<?xml-model ...?>`), comments, and a `<!DOCTYPE>` with or without an
 * internal subset (the TEI P4 one that remains in some files declares
 * parameter entities, which the XML parser cannot handle). The parser expects
 * exactly one top-level element, so none of these may reach it.
 *
 * Exported for testing.
 */
export function stripXmlProlog(xml: string): string {
  let i = xml.charCodeAt(0) === 0xfeff ? 1 : 0;
  for (;;) {
    while (i < xml.length && /\s/.test(xml[i])) i++;
    if (xml.startsWith("<?", i)) {
      const close = xml.indexOf("?>", i + 2);
      assert(close >= 0, "Unterminated processing instruction");
      i = close + 2;
    } else if (xml.startsWith("<!--", i)) {
      const close = xml.indexOf("-->", i + 4);
      assert(close >= 0, "Unterminated comment");
      i = close + 3;
    } else if (xml.startsWith("<!DOCTYPE", i)) {
      i = endOfDoctype(xml, i);
    } else {
      return xml.slice(i);
    }
  }
}

function processTeiCts2(
  root: XmlNode,
  workId: string,
  patches?: LibraryPatch[],
  translationId?: string,
  ctsMetadata?: CtsMetadata
): ProcessedWork2 {
  const words = new Set<string>();
  const onWord = (word: string) => {
    const trimmed = word.trim();
    if (parseRomanNumeral(trimmed) !== undefined) {
      return;
    }
    const cruncher = MorceusCruncher.make(MorceusTables.CACHED.get());
    if (cruncher(trimmed, CruncherOptions.DEFAULT).length === 0) {
      words.add(trimmed);
    }
  };
  const debugRoot: string | undefined = envVar("DEBUG_OUT", "unsafe");
  const debugHelper = debugRoot === undefined ? undefined : { onWord };
  const result = processTei2(
    root,
    { workId, translationId, ctsMetadata },
    { patches, sideChannel: debugHelper }
  );
  const debugName = result.info.title.replaceAll(" ", "_");
  const outputPath = debugRoot?.concat("/", debugName, ".debug.txt");
  if (outputPath !== undefined) {
    fs.writeFileSync(outputPath, Array.from(words).sort().join("\n"));
  }
  return result;
}

function pathToId(filePath: string): string {
  return path.basename(filePath).replace(/\.[^/.]+$/, "");
}

function isTranslationId(workId: string): boolean {
  return Object.values(EnglishTranslations).some(
    (translation) => translation === workId
  );
}

/** Exported for testing. */
export function decorateDocumentInfo(info: DocumentInfo): DocumentInfo {
  const decorated: DocumentInfo = { ...info };
  decorated.shortTitle = shortWorkTitle(info.workId, info.title);
  return decorated;
}

/** Exported for testing. */
export function extractWorkMetadata(
  id: string,
  info: DocumentInfo,
  args?: {
    isTranslation?: boolean;
    translationId?: string;
  }
): LibraryWorkMetadata {
  return {
    id,
    author: info.author,
    name: info.shortTitle ?? info.title,
    urlAuthor: urlifyAuthor(info.author),
    urlName: urlifyWork(id, info.title),
    translationId: args?.translationId,
    isTranslation: args?.isTranslation,
    attribution: info.attribution ?? "perseus",
  };
}

export interface PreprocessPerseusOptions {
  patches: LibraryPatchMap;
  /** Called after `processTei2` succeeds for each file (incl. translations). */
  onProcessed?: (work: ProcessedWork2, isTranslation: boolean) => void;
  /** Called with each non-translation work's V2 output. */
  onV2Work: (v2: V2PreprocessedWork, work: ProcessedWork2) => void;
  /** If set, a throwing work is reported here and skipped; else it throws. */
  onError?: (workId: string, error: unknown) => void;
}

/**
 * Runs the Perseus TEI files at `workPaths` through the reader pipeline:
 * parse → `processTei2` (with patches) → `preprocessWorkToV2`, attaching each
 * work's English translation. Translations are processed first so they can be
 * attached; they produce no V2 work of their own, and are released as soon as
 * their paired Latin work(s) finish `preprocessWorkToV2`. Returns the ids of
 * the files that processed. Shared by `processLibrary` and
 * `./morcus.sh library render`.
 */
export function preprocessPerseusWorks(
  workPaths: string[],
  options: PreprocessPerseusOptions
): string[] {
  const { patches, onProcessed, onV2Work, onError } = options;
  const workIds: string[] = [];
  const sortedWorks = workPaths
    .map((p) => [p, pathToId(p)] as const)
    .sort((a) => (isTranslationId(a[1]) ? -1 : 1))
    .map((a) => a[0]);

  // Track how many Latin works in this batch reference each translation so we
  // can drop each parsed translation from memory as soon as it is no longer
  // needed.
  const remainingTranslationRefs = new Map<string, number>();
  for (const workPath of sortedWorks) {
    const workId = pathToId(workPath);
    if (isTranslationId(workId)) continue;
    const translationId = EnglishTranslations[workId];
    if (translationId !== undefined) {
      remainingTranslationRefs.set(
        translationId,
        (remainingTranslationRefs.get(translationId) ?? 0) + 1
      );
    }
  }

  const translationDataById = new Map<string, TranslationInfo>();
  const translationWorksById = new Map<string, ProcessedWork2>();

  for (const workPath of sortedWorks) {
    // We should use the Perseus URN instead.
    const workId = pathToId(workPath);
    const isTranslation = isTranslationId(workId);
    const translationId = isTranslation
      ? undefined
      : EnglishTranslations[workId];
    try {
      const rawXml = parseRawXml(
        // fast-xml-parser has an option to skip the DOCTYPE, but it doesn't
        // work, so the prolog is removed before parsing.
        stripXmlProlog(fs.readFileSync(workPath).toString()),
        {
          keepWhitespace: true,
        }
      );
      const result = processTeiCts2(
        rawXml,
        workId,
        patches.get(workId),
        translationId,
        readCtsMetadata(workPath)
      );
      result.info.isTranslation = isTranslation;
      result.info.translationInfo = translationId
        ? translationDataById.get(translationId)
        : undefined;
      result.info = decorateDocumentInfo(result.info);
      workIds.push(workId);
      onProcessed?.(result, isTranslation);

      if (isTranslation) {
        translationDataById.set(workId, {
          id: workId,
          translator: result.info.translator,
          title: result.info.title,
        });
        translationWorksById.set(workId, result);
        continue;
      }

      const metadata = extractWorkMetadata(workId, result.info, {
        isTranslation,
        translationId,
      });
      const translationWork = translationId
        ? translationWorksById.get(translationId)
        : undefined;
      onV2Work(preprocessWorkToV2(result, metadata, translationWork), result);
    } catch (e) {
      if (onError === undefined) {
        const message = e instanceof Error ? e.message : String(e);
        throw new Error(`${workId}: ${message}`, { cause: e });
      }
      onError(workId, e);
    } finally {
      if (!isTranslation && translationId !== undefined) {
        const remaining =
          (remainingTranslationRefs.get(translationId) ?? 1) - 1;
        if (remaining <= 0) {
          remainingTranslationRefs.delete(translationId);
          translationWorksById.delete(translationId);
          translationDataById.delete(translationId);
        } else {
          remainingTranslationRefs.set(translationId, remaining);
        }
      }
    }
  }
  translationWorksById.clear();
  translationDataById.clear();
  return workIds;
}

export async function processLibrary({
  outputDir = LIB_DEFAULT_DIR,
  works = LOCAL_REPO_WORK_PATHS,
  shouldBuildCorpus = false,
  corpusInputDir = LIB_CORPUS_INPUT_DIR,
  theLatinLibraryRoot,
  vulgatePath,
}: {
  outputDir?: string;
  works?: string[];
  shouldBuildCorpus?: boolean;
  corpusInputDir?: string;
  /**
   * The Latin Library checkout to read `works/` from. The prod build passes
   * its clone of the pinned commit; otherwise `THELATINLIBRARY_ROOT`.
   */
  theLatinLibraryRoot?: string;
  /**
   * Path to `vulgata_clementina_verses.tsv`. The prod build passes its clone
   * of the pinned commit; otherwise `VULGATE_RAW_PATH`.
   */
  vulgatePath?: string;
} = {}) {
  fs.rmSync(corpusInputDir, { recursive: true, force: true });
  fs.mkdirSync(corpusInputDir, { recursive: true });
  const patches = loadPatches();
  const allWorkIds: string[] = [];
  const writer = new V2LibraryDbWriter(outputDir);

  try {
    const processGenericWork = (work: ProcessedWork2) => {
      const workId = work.info.workId;
      work.info = decorateDocumentInfo(work.info);
      saveAsCorpusInputWork(work, corpusInputDir);
      const metadata = extractWorkMetadata(workId, work.info);
      allWorkIds.push(workId);
      writer.addWork(preprocessWorkToV2(work, metadata));
    };

    processPhiJson().forEach(processGenericWork);
    processHypotactic().forEach(processGenericWork);
    processTheLatinLibrary(theLatinLibraryRoot).forEach(processGenericWork);
    processGenericWork(processClementineVulgate(vulgatePath));

    allWorkIds.push(
      ...preprocessPerseusWorks(works, {
        patches,
        onProcessed: (work, isTranslation) => {
          if (!isTranslation) {
            saveAsCorpusInputWork(work, corpusInputDir);
          }
        },
        onV2Work: (v2) => writer.addWork(v2),
      })
    );
    const duplicateIds = allWorkIds.filter(
      (id, i, arr) => arr.indexOf(id) !== i
    );
    assertEqual(
      duplicateIds.length,
      0,
      "Duplicate work IDs found in library index"
    );
    writer.commit();
    console.log(`Preprocessed ${writer.workCount} V2 works into ${outputDir}`);
  } catch (err) {
    writer.abort();
    throw err;
  }

  if (shouldBuildCorpus) {
    await buildCorpus(corpusInputDir);
  }
}
