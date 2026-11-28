import { DagStep } from "@/scripts/dag_runner";

export const BUILD_STEP_IDS = {
  SAVE_TABLES: "save_tables",
  PROCESS_LAT_LIB: "process_lat_lib",
  BUILD_EXPERIMENTAL_TEXTS_CATALOG: "build_experimental_texts_catalog",
  MAKE_LS: "make_ls",
  MAKE_GAF: "make_gaf",
  MAKE_SH: "make_sh",
  MAKE_RA: "make_ra",
  MAKE_GEORGES: "make_georges",
  MAKE_POZO: "make_pozo",
  MAKE_GESNER: "make_gesner",
  MAKE_FORCELLINI: "make_forcellini",
  MAKE_V2_BUNDLE: "make_v2_bundle",
  MAKE_COMPLETIONS_DB: "make_completions_db",
  PRERENDER_STATIC_PAGES: "prerender_static_pages",
} as const;

export type BuildStepId = (typeof BUILD_STEP_IDS)[keyof typeof BUILD_STEP_IDS];

export const DICTIONARY_STEP_IDS: readonly BuildStepId[] = [
  BUILD_STEP_IDS.MAKE_SH,
  BUILD_STEP_IDS.MAKE_GAF,
  BUILD_STEP_IDS.MAKE_LS,
  BUILD_STEP_IDS.MAKE_RA,
  BUILD_STEP_IDS.MAKE_GEORGES,
  BUILD_STEP_IDS.MAKE_POZO,
  BUILD_STEP_IDS.MAKE_GESNER,
  BUILD_STEP_IDS.MAKE_FORCELLINI,
];

/**
 * Canonical dependency edges shared by `prod_build_steps.ts` and
 * `run_morcus.ts` so both pipelines stay in lockstep.
 */
export const CANONICAL_BUILD_DEPS: Readonly<
  Partial<Record<BuildStepId, readonly BuildStepId[]>>
> = {
  [BUILD_STEP_IDS.PROCESS_LAT_LIB]: [BUILD_STEP_IDS.SAVE_TABLES],
  [BUILD_STEP_IDS.MAKE_COMPLETIONS_DB]: DICTIONARY_STEP_IDS,
  [BUILD_STEP_IDS.PRERENDER_STATIC_PAGES]: [
    BUILD_STEP_IDS.MAKE_V2_BUNDLE,
    BUILD_STEP_IDS.SAVE_TABLES,
    BUILD_STEP_IDS.MAKE_COMPLETIONS_DB,
    BUILD_STEP_IDS.PROCESS_LAT_LIB,
    BUILD_STEP_IDS.BUILD_EXPERIMENTAL_TEXTS_CATALOG,
  ],
};

/**
 * Critical-path scheduling order: `save_tables` and `process_lat_lib` come
 * first so the longest step starts as soon as its prerequisites are satisfied.
 */
const STEP_SCHEDULE_ORDER: readonly BuildStepId[] = [
  BUILD_STEP_IDS.SAVE_TABLES,
  BUILD_STEP_IDS.PROCESS_LAT_LIB,
  BUILD_STEP_IDS.BUILD_EXPERIMENTAL_TEXTS_CATALOG,
  BUILD_STEP_IDS.MAKE_LS,
  BUILD_STEP_IDS.MAKE_GAF,
  BUILD_STEP_IDS.MAKE_SH,
  BUILD_STEP_IDS.MAKE_RA,
  BUILD_STEP_IDS.MAKE_GEORGES,
  BUILD_STEP_IDS.MAKE_POZO,
  BUILD_STEP_IDS.MAKE_GESNER,
  BUILD_STEP_IDS.MAKE_FORCELLINI,
  BUILD_STEP_IDS.MAKE_V2_BUNDLE,
  BUILD_STEP_IDS.MAKE_COMPLETIONS_DB,
  BUILD_STEP_IDS.PRERENDER_STATIC_PAGES,
];

export type BuildStepInput = Omit<DagStep, "id" | "dependsOn"> & {
  id: BuildStepId;
};

/**
 * Orders a subset of build steps along the critical path and wires canonical
 * `dependsOn` edges filtered to the steps present in `steps`.
 */
export function wireBuildDagSteps(steps: readonly BuildStepInput[]): DagStep[] {
  const presentIds = new Set<BuildStepId>(steps.map((s) => s.id));
  const orderIndex = new Map<BuildStepId, number>(
    STEP_SCHEDULE_ORDER.map((id, i) => [id, i])
  );
  return [...steps]
    .sort(
      (a, b) =>
        (orderIndex.get(a.id) ?? Number.MAX_SAFE_INTEGER) -
        (orderIndex.get(b.id) ?? Number.MAX_SAFE_INTEGER)
    )
    .map((step) => {
      const canonicalDeps = CANONICAL_BUILD_DEPS[step.id];
      const dependsOn = canonicalDeps?.filter((dep) => presentIds.has(dep));
      return {
        ...step,
        dependsOn: dependsOn && dependsOn.length > 0 ? dependsOn : undefined,
      };
    });
}
