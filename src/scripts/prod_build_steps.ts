/* istanbul ignore file */

import chalk from "chalk";
import { spawn } from "child_process";
import os from "os";
import { GenerateLs } from "@/common/lewis_and_short/ls_generate";
import { LIB_DEFAULT_DIR } from "@/common/library/library_lookup";
import { processLibrary } from "@/common/library/process_library";
import { writeCommitId } from "@/scripts/write_source_version";
import {
  StepConfig,
  TS_NODE,
  cleanupRepoDirs,
  cloneRepo,
  runStep,
  runtimeMessage,
} from "@/scripts/script_utils";
import {
  SharedResource,
  resolveConcurrency,
  runDag,
} from "@/scripts/dag_runner";
import {
  BUILD_STEP_IDS,
  BuildStepId,
  BuildStepInput,
  wireBuildDagSteps,
} from "@/scripts/build_dag_steps";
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

const SHARED_THELATINLIBRARY_ID = "thelatinlibrary";

const SETUP_DIRS: StepConfig = {
  operation: () => createCleanDir(LIB_DEFAULT_DIR).then(() => {}),
  label: "Setting up directories",
};
const WRITE_COMMIT_ID: StepConfig = {
  operation: writeCommitId,
  label: "Writing commit hash",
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
  // `thelatinlibrary` is cloned once as a shared resource and cleaned up after
  // both `PROCESS_LAT_LIB` and `BUILD_EXPERIMENTAL_TEXTS_CATALOG` finish.
  repoInfo: {
    repos: [
      upstreamSource("canonical-latinlit"),
      upstreamSource("hypotactic"),
      upstreamSource("phi-public-domain-json"),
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
  // `thelatinlibrary` is provided by the shared resource.
  repoInfo: {
    repos: [upstreamSource("patrologia_latina-dev")],
  },
};
const MAKE_V2_BUNDLE: StepConfig = {
  operation: () => buildV2Bundle(/* minify= */ true),
  label: "Building UI V2 assets",
};
// Last: it renders pages, so it needs everything above (the library DB, the
// corpus author list, the bundle manifest and the commit id).
const PRERENDER_STATIC_PAGES: StepConfig = {
  operation: () => buildStaticPagesDb(),
  label: "Pre-rendering static pages",
};

const CHILD_STEPS: Record<BuildStepId, StepConfig> = {
  [BUILD_STEP_IDS.SAVE_TABLES]: SAVE_TABLES,
  [BUILD_STEP_IDS.MAKE_V2_BUNDLE]: MAKE_V2_BUNDLE,
  [BUILD_STEP_IDS.MAKE_SH]: MAKE_SH,
  [BUILD_STEP_IDS.MAKE_GAF]: MAKE_GAF,
  [BUILD_STEP_IDS.MAKE_LS]: MAKE_LS,
  [BUILD_STEP_IDS.MAKE_RA]: MAKE_RA,
  [BUILD_STEP_IDS.MAKE_GEORGES]: MAKE_GEORGES,
  [BUILD_STEP_IDS.MAKE_POZO]: MAKE_POZO,
  [BUILD_STEP_IDS.MAKE_GESNER]: MAKE_GESNER,
  [BUILD_STEP_IDS.MAKE_FORCELLINI]: MAKE_FORCELLINI,
  [BUILD_STEP_IDS.MAKE_COMPLETIONS_DB]: MAKE_COMPLETIONS_DB,
  [BUILD_STEP_IDS.PROCESS_LAT_LIB]: PROCESS_LAT_LIB,
  [BUILD_STEP_IDS.BUILD_EXPERIMENTAL_TEXTS_CATALOG]:
    BUILD_EXPERIMENTAL_TEXTS_CATALOG,
  [BUILD_STEP_IDS.PRERENDER_STATIC_PAGES]: PRERENDER_STATIC_PAGES,
};

function pipeWithPrefix(
  stream: NodeJS.ReadableStream | null,
  prefix: string,
  dest: NodeJS.WriteStream
): void {
  if (stream === null) {
    return;
  }
  let remainder = "";
  stream.setEncoding("utf8");
  stream.on("data", (chunk: string) => {
    const combined = remainder + chunk;
    const lines = combined.split(/\r?\n/);
    remainder = lines.pop() ?? "";
    for (const line of lines) {
      dest.write(`${prefix} ${line}\n`);
    }
  });
  stream.on("end", () => {
    if (remainder.length > 0) {
      dest.write(`${prefix} ${remainder}\n`);
      remainder = "";
    }
  });
}

function runStepInChildProcess(
  stepId: string,
  label: string,
  signal: AbortSignal
): Promise<boolean> {
  return new Promise((resolve) => {
    if (signal.aborted) {
      resolve(false);
      return;
    }
    const [cmd, ...baseArgs] = TS_NODE;
    const child = spawn(cmd, [...baseArgs, "src/scripts/prod_build_steps.ts"], {
      stdio: ["ignore", "pipe", "pipe"],
      env: {
        ...process.env,
        NODE_ENV: "production",
        MAIN: "build",
        PROD_BUILD_STEP: stepId,
        ...(process.stdout.isTTY && process.env.FORCE_COLOR === undefined
          ? { FORCE_COLOR: "1" }
          : {}),
      },
    });
    const prefix = chalk.dim(`[${stepId}]`);
    pipeWithPrefix(child.stdout, prefix, process.stdout);
    pipeWithPrefix(child.stderr, prefix, process.stderr);

    const onAbort = (): void => {
      child.kill("SIGTERM");
    };
    signal.addEventListener("abort", onAbort, { once: true });

    const cleanup = (): void => {
      signal.removeEventListener("abort", onAbort);
    };

    child.on("error", (err) => {
      cleanup();
      console.error(
        chalk.red(`Failed to spawn child process for "${label}" (${stepId}):`)
      );
      console.error(chalk.red(err));
      resolve(false);
    });
    child.on("close", (code, signalName) => {
      cleanup();
      if (code === 0) {
        resolve(true);
        return;
      }
      if (!signal.aborted) {
        console.error(
          chalk.red(
            `Child process for "${label}" (${stepId}) exited with ${
              signalName ? `signal ${signalName}` : `code ${code}`
            }.`
          )
        );
      }
      resolve(false);
    });
  });
}

function makeChildDagStep(
  id: BuildStepId,
  sharedResources?: readonly string[]
): BuildStepInput {
  const label = CHILD_STEPS[id].label ?? id;
  return {
    id,
    label,
    sharedResources,
    run: (signal) => runStepInChildProcess(id, label, signal),
  };
}

function createTheLatinLibraryResource(): SharedResource {
  let clonedDir: string | undefined;
  return {
    id: SHARED_THELATINLIBRARY_ID,
    acquire: async () => {
      const source = upstreamSource("thelatinlibrary");
      clonedDir = await cloneRepo(
        source.repo,
        source.commit,
        source.sparsePaths
      );
      return clonedDir !== undefined;
    },
    release: async () => {
      if (clonedDir !== undefined) {
        await cleanupRepoDirs([clonedDir]);
        clonedDir = undefined;
      }
    },
  };
}

export async function prodBuildSteps(): Promise<boolean> {
  const overallStart = performance.now();

  // Phase 0: Fast setup steps run sequentially in-process so `WRITE_COMMIT_ID`
  // populates `process.env.COMMIT_ID` for all spawned child workers.
  for (const step of [SETUP_DIRS, WRITE_COMMIT_ID]) {
    const ok = await runStep(step);
    if (!ok) {
      runtimeMessage(overallStart, false, "Prod Build Steps");
      console.log(chalk.bgRed("\nSetup failed.\n"));
      return false;
    }
  }

  const concurrency = resolveConcurrency(
    process.env.BUILD_CONCURRENCY,
    os.cpus().length
  );
  console.log(
    chalk.blue(`Running prod build DAG with concurrency=${concurrency}`)
  );

  const dagSteps = wireBuildDagSteps([
    makeChildDagStep(BUILD_STEP_IDS.SAVE_TABLES),
    makeChildDagStep(BUILD_STEP_IDS.PROCESS_LAT_LIB, [
      SHARED_THELATINLIBRARY_ID,
    ]),
    makeChildDagStep(BUILD_STEP_IDS.BUILD_EXPERIMENTAL_TEXTS_CATALOG, [
      SHARED_THELATINLIBRARY_ID,
    ]),
    makeChildDagStep(BUILD_STEP_IDS.MAKE_LS),
    makeChildDagStep(BUILD_STEP_IDS.MAKE_GAF),
    makeChildDagStep(BUILD_STEP_IDS.MAKE_SH),
    makeChildDagStep(BUILD_STEP_IDS.MAKE_RA),
    makeChildDagStep(BUILD_STEP_IDS.MAKE_GEORGES),
    makeChildDagStep(BUILD_STEP_IDS.MAKE_POZO),
    makeChildDagStep(BUILD_STEP_IDS.MAKE_GESNER),
    makeChildDagStep(BUILD_STEP_IDS.MAKE_FORCELLINI),
    makeChildDagStep(BUILD_STEP_IDS.MAKE_V2_BUNDLE),
    makeChildDagStep(BUILD_STEP_IDS.MAKE_COMPLETIONS_DB),
    makeChildDagStep(BUILD_STEP_IDS.PRERENDER_STATIC_PAGES),
  ]);

  const success = await runDag(dagSteps, {
    concurrency,
    sharedResources: [createTheLatinLibraryResource()],
  });

  runtimeMessage(overallStart, success, "Prod Build Steps");
  console.log(
    (success ? chalk.bgGreen : chalk.bgRed)(
      `\nSetup ${success ? "complete!" : "failed."}\n`
    )
  );
  return success;
}

const CHILD_STEP_MAP = new Map<string, StepConfig>(Object.entries(CHILD_STEPS));

async function runSingleChildStep(stepId: string): Promise<boolean> {
  const config = CHILD_STEP_MAP.get(stepId);
  if (config === undefined) {
    console.error(chalk.red(`Unknown PROD_BUILD_STEP: "${stepId}"`));
    return false;
  }
  return runStep(config);
}

if (process.env.MAIN === "build") {
  const childStep = process.env.PROD_BUILD_STEP;
  const run = childStep ? runSingleChildStep(childStep) : prodBuildSteps();
  void run
    .then((success) => {
      if (!success) {
        process.exitCode = 1;
      }
    })
    .catch((err) => {
      console.error(err);
      process.exitCode = 1;
    });
}
