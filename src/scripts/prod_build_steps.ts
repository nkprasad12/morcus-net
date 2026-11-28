/* istanbul ignore file */

import chalk from "chalk";
import { GenerateLs } from "@/common/lewis_and_short/ls_generate";
import { assert } from "@/common/assert";
import { LIB_DEFAULT_DIR } from "@/common/library/library_lookup";
import { processLibrary } from "@/common/library/process_library";
import { writeCommitId } from "@/scripts/write_source_version";
import {
  StepConfig,
  runPipeline,
  runtimeMessage,
} from "@/scripts/script_utils";
import { createCleanDir } from "@/utils/file_utils";
import { generateShArtifacts } from "@/common/smith_and_hall/sh_generate";
import { MorceusTables } from "@/morceus/cruncher_tables";
import { processRiddleArnold } from "@/common/dictionaries/riddle_arnold/process_riddle_arnold";
import { ALL_SUPPORTED_WORKS } from "@/common/library/library_constants";
import { generateGaffiotArtifacts } from "@/common/gaffiot/gaf_generate";
import { processGeorges } from "@/common/dictionaries/georges/process_georges";
import { processPozo } from "@/common/dictionaries/pozo/process_pozo";
import { processGesner } from "@/common/dictionaries/gesner/process_gesner";
import { processForcellini } from "@/common/dictionaries/forcellini/process_forcellini";
import { buildV2Bundle } from "@/bundler/client.rsbuild";
import { buildCompletionsDb } from "@/web/ui/dict/search/completions_db.server";
import { buildStaticPagesDb } from "@/web/ui/static_pages_seed.server";
import { extractGithubOwnerRepo } from "@/common/experimental_texts/catalog_types";
import { buildExperimentalTextsCatalog } from "@/scripts/experimental_texts/catalog_builder";
import { pinnedDownload, upstreamSource } from "@/scripts/upstream/lock";

const CANONICAL_LATINLIT_DIR = "canonical-latinlit";
// The directories `cloneRepo` creates for these pinned upstreams.
const THELATINLIBRARY_DIR = "TheLatinLibrary";
const PATROLOGIA_LATINA_DIR = "patrologia_latina-dev";
const VULGATE_TSV_PATH = "modern-douay-rheims/vulgata_clementina_verses.tsv";

const SETUP_DIRS: StepConfig = {
  operation: () => createCleanDir(LIB_DEFAULT_DIR).then(() => {}),
  label: "Setting up directories",
};
const SAVE_TABLES: StepConfig = {
  operation: MorceusTables.save,
  label: "Saving Morceus tables",
};
const MAKE_LS: StepConfig = {
  operation: GenerateLs.saveArtifacts,
  label: "Lewis and Short DB creation",
  dlInfo: pinnedDownload("lexica"),
};
const MAKE_GAF: StepConfig = {
  operation: generateGaffiotArtifacts,
  label: "Gaffiot DB creation",
  dlInfo: pinnedDownload("gaffiot"),
};
const MAKE_RA: StepConfig = {
  operation: processRiddleArnold,
  label: "Riddle and Arnold DB creation",
  dlInfo: pinnedDownload("riddle-arnold"),
};
const MAKE_SH: StepConfig = {
  operation: generateShArtifacts,
  label: "Smith and Hall DB creation",
  dlInfo: pinnedDownload("smithandhall"),
};
const MAKE_GEORGES: StepConfig = {
  operation: processGeorges,
  label: "Georges DB creation",
  dlInfo: pinnedDownload("Georges1910"),
};
const MAKE_POZO: StepConfig = {
  operation: processPozo,
  label: "Pozo DB creation",
  dlInfo: pinnedDownload("latin-dictionary"),
};
const MAKE_GESNER: StepConfig = {
  operation: processGesner,
  label: "Gesner DB creation",
  dlInfo: pinnedDownload("gesner"),
};
const MAKE_FORCELLINI: StepConfig = {
  operation: processForcellini,
  label: "Forcellini DB creation",
  dlInfo: pinnedDownload("forcellini-words"),
};
const MAKE_COMPLETIONS_DB: StepConfig = {
  operation: () => buildCompletionsDb(),
  label: "Dictionary completions DB creation",
};
const PROCESS_LAT_LIB: StepConfig = {
  operation: () =>
    processLibrary({
      outputDir: LIB_DEFAULT_DIR,
      works: ALL_SUPPORTED_WORKS.map(
        (resource) => `${CANONICAL_LATINLIT_DIR}/${resource}`
      ),
      theLatinLibraryRoot: THELATINLIBRARY_DIR,
      vulgatePath: VULGATE_TSV_PATH,
      shouldBuildCorpus: true,
    }),
  label: "Latin library processing",
  repoInfo: {
    repos: [
      upstreamSource("canonical-latinlit"),
      upstreamSource("hypotactic"),
      upstreamSource("phi-public-domain-json"),
      upstreamSource("thelatinlibrary"),
      upstreamSource("modern-douay-rheims"),
    ],
  },
};
const BUILD_EXPERIMENTAL_TEXTS_CATALOG: StepConfig = {
  operation: () => {
    const plSource = upstreamSource("patrologia_latina-dev");
    const llSource = upstreamSource("thelatinlibrary");
    buildExperimentalTextsCatalog(undefined, {
      patrologiaLatina: {
        rootDir: PATROLOGIA_LATINA_DIR,
        commit: plSource.commit,
        repo: extractGithubOwnerRepo(plSource.repo),
      },
      theLatinLibrary: {
        rootDir: THELATINLIBRARY_DIR,
        commit: llSource.commit,
        repo: extractGithubOwnerRepo(llSource.repo),
      },
    });
  },
  label: "Experimental Texts catalog creation",
  repoInfo: {
    repos: [
      upstreamSource("patrologia_latina-dev"),
      upstreamSource("thelatinlibrary"),
    ],
  },
};
const MAKE_V2_BUNDLE: StepConfig = {
  operation: () => buildV2Bundle(/* minify= */ true),
  label: "Building UI V2 assets",
};
const WRITE_COMMIT_ID: StepConfig = {
  operation: writeCommitId,
  label: "Writing commit hash",
};
// Last: it renders pages, so it needs everything above (the library DB, the
// corpus author list, the bundle manifest and the commit id).
const PRERENDER_STATIC_PAGES: StepConfig = {
  operation: () => buildStaticPagesDb(),
  label: "Pre-rendering static pages",
};
const ALL_STEPS = [
  SETUP_DIRS,
  WRITE_COMMIT_ID,
  MAKE_V2_BUNDLE,
  SAVE_TABLES,
  MAKE_SH,
  MAKE_GAF,
  MAKE_LS,
  MAKE_RA,
  MAKE_GEORGES,
  MAKE_POZO,
  MAKE_GESNER,
  MAKE_FORCELLINI,
  MAKE_COMPLETIONS_DB,
  PROCESS_LAT_LIB,
  BUILD_EXPERIMENTAL_TEXTS_CATALOG,
  PRERENDER_STATIC_PAGES,
];

export async function prodBuildSteps(): Promise<boolean> {
  const overallStart = performance.now();
  const success = await runPipeline(ALL_STEPS);
  runtimeMessage(overallStart, success, "Prod Build Steps");
  console.log(
    (success ? chalk.bgGreen : chalk.bgRed)(
      `\nSetup ${success ? "complete!" : "failed."}\n`
    )
  );
  return success;
}

if (process.env.MAIN === "build") {
  void prodBuildSteps().then((success) => assert(success));
}
