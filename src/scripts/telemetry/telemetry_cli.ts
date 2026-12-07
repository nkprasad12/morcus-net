import { spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import {
  mkdir,
  readdir,
  readFile,
  rename,
  rm,
  stat,
  unlink,
  writeFile,
} from "node:fs/promises";
import { basename, dirname, join, resolve, sep } from "node:path";
import { S3Client, sanitizeUriCredentials } from "@/common/s3";
import { loadTelemetryUriVar } from "@/scripts/telemetry/env";
import {
  cachePaths,
  checkSourceStaleness,
  DEFAULT_TELEMETRY_CACHE_DIR,
  diffMirrorObjects,
  diffParquetPartitions,
  parseRawObjectKey,
  partitionKey,
  partitionManifestFilename,
  rawRelPathForKey,
  type MirrorManifest,
  type PartitionManifest,
} from "@/scripts/telemetry/manifest";
import { ensureTelemetryPythonEnv } from "@/scripts/telemetry/python_env";

const TELEMETRY_DUCKDB_SCRIPT = resolve(
  __dirname,
  "../../devops/telemetry/telemetry_duckdb.py"
);
const TELEMETRY_DASHBOARD_SCRIPT = resolve(
  __dirname,
  "../../devops/telemetry/dashboard.py"
);

export interface SourceHealthSummary {
  readonly source: string;
  readonly newestHealthMs: number | null;
  readonly healthRows: number;
  readonly newestApiMs: number | null;
  readonly apiRows: number;
}

export interface TelemetryCliDeps {
  readonly cacheDir?: string;
  readonly envTelemetryPath?: string;
  readonly s3Client?: S3Client;
  readonly now?: () => number;
  readonly ensurePython?: (venvDir: string) => string;
  readonly runPython?: (
    pythonBin: string,
    args: readonly string[],
    interactive?: boolean
  ) => { status: number; stdout: string };
  readonly runMarimo?: (
    pythonBin: string,
    args: readonly string[],
    env: Readonly<Record<string, string>>
  ) => number;
  readonly runCheckCommand?: (cmd: string, args: readonly string[]) => number;
}

function errorCode(err: unknown): string | undefined {
  return typeof err === "object" && err !== null && "code" in err
    ? String(err.code)
    : undefined;
}

async function writeJsonAtomic(path: string, data: unknown): Promise<void> {
  await mkdir(dirname(path), { recursive: true });
  const tmpPath = `${path}.tmp-${process.pid}`;
  await writeFile(tmpPath, `${JSON.stringify(data, null, 2)}\n`, "utf8");
  await rename(tmpPath, path);
}

async function readJsonOrNull(path: string): Promise<unknown> {
  try {
    const raw = await readFile(path, "utf8");
    return JSON.parse(raw);
  } catch (err) {
    if (errorCode(err) === "ENOENT") {
      return null;
    }
    throw err;
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function resolveSourcePrefsPath(defaultPath: string): string {
  const override = process.env.TELEMETRY_SOURCE_PREFS_PATH?.trim();
  return override && override.length > 0 ? override : defaultPath;
}

function parseSourcePrefs(value: unknown): Set<string> | null {
  if (value === null) {
    return new Set();
  }
  if (!isRecord(value) || !Array.isArray(value.archived)) {
    return null;
  }
  return new Set(
    value.archived.filter(
      (s): s is string => typeof s === "string" && s.length > 0
    )
  );
}

async function loadArchivedSources(prefsPath: string): Promise<Set<string>> {
  const resolvedPath = resolveSourcePrefsPath(prefsPath);
  try {
    const parsed = await readJsonOrNull(resolvedPath);
    const result = parseSourcePrefs(parsed);
    if (result === null) {
      console.warn(
        `[telemetry] Ignoring malformed source prefs at ${resolvedPath}: expected { "archived": string[] }.`
      );
      return new Set();
    }
    return result;
  } catch (err) {
    console.warn(
      `[telemetry] Could not read source prefs at ${resolvedPath}: ${
        err instanceof Error ? err.message : String(err)
      }`
    );
    return new Set();
  }
}

function parseMirrorManifest(value: unknown): MirrorManifest | null {
  if (!isRecord(value) || !isRecord(value.objects)) {
    return null;
  }
  const objects: MirrorManifest["objects"] = {};
  for (const [k, v] of Object.entries(value.objects)) {
    if (!isRecord(v) || typeof v.size !== "number") continue;
    objects[k] = {
      size: v.size,
      ...(typeof v.etag === "string" ? { etag: v.etag } : {}),
      ...(typeof v.lastModified === "string"
        ? { lastModified: v.lastModified }
        : {}),
    };
  }
  return { objects };
}

function parsePartitionManifest(value: unknown): PartitionManifest | null {
  if (
    !isRecord(value) ||
    typeof value.source !== "string" ||
    typeof value.collection !== "string" ||
    typeof value.dt !== "string" ||
    !isRecord(value.files)
  ) {
    return null;
  }
  const files: PartitionManifest["files"] = {};
  for (const [k, v] of Object.entries(value.files)) {
    if (!isRecord(v) || typeof v.size !== "number") continue;
    files[k] = {
      size: v.size,
      ...(typeof v.etag === "string" ? { etag: v.etag } : {}),
    };
  }
  return {
    source: value.source,
    collection: value.collection,
    dt: value.dt,
    files,
  };
}

function parseSourceSummaries(rawJson: string): SourceHealthSummary[] {
  if (!rawJson.trim()) return [];
  const parsed: unknown = JSON.parse(rawJson);
  if (!Array.isArray(parsed)) return [];
  const out: SourceHealthSummary[] = [];
  for (const item of parsed) {
    if (!isRecord(item) || typeof item.source !== "string") continue;
    out.push({
      source: item.source,
      newestHealthMs:
        typeof item.newestHealthMs === "number" ? item.newestHealthMs : null,
      healthRows: typeof item.healthRows === "number" ? item.healthRows : 0,
      newestApiMs:
        typeof item.newestApiMs === "number" ? item.newestApiMs : null,
      apiRows: typeof item.apiRows === "number" ? item.apiRows : 0,
    });
  }
  return out;
}

async function collectLocalRawSizes(
  rawDir: string
): Promise<Map<string, number>> {
  const sizes = new Map<string, number>();
  const walk = async (dir: string, relPrefix: string) => {
    let entries;
    try {
      entries = await readdir(dir, { withFileTypes: true });
    } catch (err) {
      if (errorCode(err) === "ENOENT") return;
      throw err;
    }
    for (const entry of entries) {
      if (entry.name.startsWith(".")) continue;
      const full = join(dir, entry.name);
      const rel = relPrefix ? `${relPrefix}/${entry.name}` : entry.name;
      if (entry.isDirectory()) {
        await walk(full, rel);
      } else if (entry.isFile()) {
        const info = await stat(full);
        sizes.set(`raw/${rel}`, info.size);
      }
    }
  };
  await walk(rawDir, "");
  return sizes;
}

async function loadExistingParquetAndManifests(
  parquetDir: string,
  manifestsDir: string
): Promise<{
  existingParquetPaths: Set<string>;
  prevManifests: Map<string, PartitionManifest>;
}> {
  const existingParquetPaths = new Set<string>();
  const walkParquet = async (dir: string) => {
    let entries;
    try {
      entries = await readdir(dir, { withFileTypes: true });
    } catch (err) {
      if (errorCode(err) === "ENOENT") return;
      throw err;
    }
    for (const entry of entries) {
      const full = join(dir, entry.name);
      if (entry.isDirectory()) {
        await walkParquet(full);
      } else if (entry.isFile() && entry.name.endsWith(".parquet")) {
        existingParquetPaths.add(full);
      }
    }
  };
  await walkParquet(parquetDir);

  const prevManifests = new Map<string, PartitionManifest>();
  const manifestEntries = await readdir(manifestsDir).catch((err: unknown) => {
    if (errorCode(err) === "ENOENT") return [];
    throw err;
  });
  for (const name of manifestEntries) {
    if (!name.endsWith(".json") || name.startsWith(".")) continue;
    const parsed = parsePartitionManifest(
      await readJsonOrNull(join(manifestsDir, name))
    );
    if (parsed !== null) {
      prevManifests.set(
        partitionKey(parsed.source, parsed.collection, parsed.dt),
        parsed
      );
    }
  }
  return { existingParquetPaths, prevManifests };
}

function defaultRunPython(
  pythonBin: string,
  args: readonly string[],
  interactive: boolean = false
): { status: number; stdout: string } {
  if (interactive) {
    const res = spawnSync(pythonBin, [TELEMETRY_DUCKDB_SCRIPT, ...args], {
      stdio: "inherit",
    });
    return { status: res.status ?? 1, stdout: "" };
  }
  const res = spawnSync(pythonBin, [TELEMETRY_DUCKDB_SCRIPT, ...args], {
    encoding: "utf8",
  });
  if (res.status !== 0 && res.stderr) {
    process.stderr.write(res.stderr);
  }
  return { status: res.status ?? 1, stdout: res.stdout ?? "" };
}

function getS3Client(deps: TelemetryCliDeps): S3Client {
  if (deps.s3Client) {
    return deps.s3Client;
  }
  const config = loadTelemetryUriVar("TELEMETRY_READ_URI", {
    envTelemetryPath: deps.envTelemetryPath,
    fallbackEnv: process.env,
  });
  return new S3Client(config);
}

function getPython(deps: TelemetryCliDeps, venvDir: string): string {
  return (
    deps.ensurePython ?? ((dir) => ensureTelemetryPythonEnv({ venvDir: dir }))
  )(venvDir);
}

const SYNC_DOWNLOAD_CONCURRENCY = 8;
const SYNC_PROGRESS_STEP = 25;
const SYNC_PROGRESS_INTERVAL_MS = 2_000;

async function runWithConcurrency<T>(
  items: readonly T[],
  concurrency: number,
  worker: (item: T) => Promise<void>
): Promise<void> {
  if (items.length === 0) return;
  let nextIndex = 0;
  let hasError = false;
  let firstError: unknown;
  const workerCount = Math.min(Math.max(1, concurrency), items.length);
  await Promise.allSettled(
    Array.from({ length: workerCount }, async () => {
      while (!hasError && nextIndex < items.length) {
        const current = items[nextIndex++];
        try {
          await worker(current);
        } catch (err) {
          if (!hasError) {
            hasError = true;
            firstError = err;
          }
          break;
        }
      }
    })
  );
  if (hasError) {
    throw firstError;
  }
}

/**
 * Mirrors `raw/` from R2 into `.cache/telemetry/raw/` incrementally and
 * rebuilds Parquet partitions whose input files changed.
 */
export async function syncTelemetry(
  options: { readonly source?: string } & TelemetryCliDeps = {}
): Promise<{
  downloaded: number;
  unchangedRemote: number;
  rebuiltPartitions: number;
  unchangedPartitions: number;
  staleWarnings: string[];
}> {
  const paths = cachePaths(options.cacheDir ?? DEFAULT_TELEMETRY_CACHE_DIR);
  const s3 = getS3Client(options);
  const nowFn = options.now ?? (() => Date.now());
  const nowMs = nowFn();
  const runPy = options.runPython ?? defaultRunPython;

  const listPrefix =
    options.source !== undefined && options.source.length > 0
      ? `raw/source=${options.source}/`
      : "raw/";

  console.log(`[telemetry sync] Listing objects under ${listPrefix}...`);
  let remoteObjects;
  try {
    remoteObjects = await s3.listObjectsV2(listPrefix);
  } catch (err) {
    throw new Error(
      sanitizeUriCredentials(err instanceof Error ? err.message : String(err))
    );
  }

  const prevMirror = parseMirrorManifest(
    await readJsonOrNull(paths.mirrorManifestPath)
  ) ?? {
    objects: {},
  };
  const existingSizes = await collectLocalRawSizes(paths.rawDir);
  const mirrorDiff = diffMirrorObjects(
    remoteObjects,
    prevMirror,
    existingSizes
  );

  console.log(
    `[telemetry sync] Found ${remoteObjects.length} remote object(s) ` +
      `(${mirrorDiff.toDownload.length} to download, ${mirrorDiff.unchangedCount} unchanged).`
  );

  const missingKeys = new Set<string>();
  const resolvedRawDir = resolve(paths.rawDir);
  const rawDirPrefix = resolvedRawDir.endsWith(sep)
    ? resolvedRawDir
    : `${resolvedRawDir}${sep}`;
  const totalDownloads = mirrorDiff.toDownload.length;
  let completedDownloads = 0;
  let lastProgressMs = nowFn();
  await runWithConcurrency(
    mirrorDiff.toDownload,
    SYNC_DOWNLOAD_CONCURRENCY,
    async (obj) => {
      const localPath = join(paths.rawDir, rawRelPathForKey(obj.key));
      if (!resolve(localPath).startsWith(rawDirPrefix)) {
        throw new Error(
          `Refusing to write telemetry key outside raw cache: ${obj.key}`
        );
      }
      const body = await s3.getObject(obj.key);
      if (body === null) {
        missingKeys.add(obj.key);
        delete mirrorDiff.nextManifest.objects[obj.key];
      } else {
        await mkdir(dirname(localPath), { recursive: true });
        const tmpPath = join(
          dirname(localPath),
          `.${basename(localPath)}.tmp-${process.pid}-${randomUUID()}`
        );
        try {
          await writeFile(tmpPath, body);
          await rename(tmpPath, localPath);
        } catch (err) {
          await unlink(tmpPath).catch(() => {});
          throw err;
        }
      }
      completedDownloads++;
      const tickMs = nowFn();
      if (
        completedDownloads < totalDownloads &&
        (completedDownloads % SYNC_PROGRESS_STEP === 0 ||
          tickMs - lastProgressMs >= SYNC_PROGRESS_INTERVAL_MS)
      ) {
        lastProgressMs = tickMs;
        console.log(
          `[telemetry sync] Downloaded ${completedDownloads}/${totalDownloads} object(s)...`
        );
      }
    }
  );

  // When filtering by `--source`, preserve other sources' mirror records while
  // pruning keys deleted remotely under `raw/source=<source>/`.
  const mergedObjects: Record<string, MirrorManifest["objects"][string]> = {};
  if (options.source) {
    for (const [k, v] of Object.entries(prevMirror.objects)) {
      if (!k.startsWith(listPrefix)) {
        mergedObjects[k] = v;
      }
    }
  }
  Object.assign(mergedObjects, mirrorDiff.nextManifest.objects);
  for (const k of missingKeys) {
    delete mergedObjects[k];
  }
  await writeJsonAtomic(paths.mirrorManifestPath, { objects: mergedObjects });

  const { existingParquetPaths, prevManifests } =
    await loadExistingParquetAndManifests(paths.parquetDir, paths.manifestsDir);
  const partitionDiff = diffParquetPartitions({
    objects: mergedObjects,
    rawDir: paths.rawDir,
    parquetDir: paths.parquetDir,
    manifestsDir: paths.manifestsDir,
    prevManifests,
    existingParquetPaths,
    sourceFilter: options.source,
  });

  if (partitionDiff.toRebuild.length > 0) {
    console.log(
      `[telemetry sync] Rebuilding ${partitionDiff.toRebuild.length} Parquet partition(s)...`
    );
    const pythonBin = getPython(options, paths.venvDir);
    const planPath = join(paths.root, `.rebuild-plan-${process.pid}.json`);
    await mkdir(paths.root, { recursive: true });
    await writeFile(
      planPath,
      JSON.stringify({
        partitions: partitionDiff.toRebuild.map((p) => ({
          collection: p.collection,
          files: p.rawFiles,
          outPath: p.outPath,
        })),
      }),
      "utf8"
    );
    try {
      const res = runPy(pythonBin, ["rebuild", "--plan", planPath], false);
      if (res.status !== 0) {
        throw new Error(
          `DuckDB Parquet rebuild exited with status ${res.status}`
        );
      }
    } finally {
      await unlink(planPath).catch(() => {});
    }

    for (const rebuilt of partitionDiff.toRebuild) {
      const manifestName = partitionManifestFilename(
        rebuilt.source,
        rebuilt.collection,
        rebuilt.dt
      );
      await writeJsonAtomic(
        join(paths.manifestsDir, manifestName),
        rebuilt.manifest
      );
    }
  }

  const downloadedCount = mirrorDiff.toDownload.length - missingKeys.size;
  console.log(
    `[telemetry sync] Mirror: ${downloadedCount} downloaded, ${mirrorDiff.unchangedCount} unchanged. ` +
      `Parquet: ${partitionDiff.toRebuild.length} rebuilt, ${partitionDiff.unchangedCount} up-to-date.`
  );

  // Check ServerHealth staleness for the queried / synced source(s).
  const staleWarnings: string[] = [];
  const sourcesSeen = new Set<string>();
  for (const key of Object.keys(mergedObjects)) {
    const parsed = parseRawObjectKey(key);
    if (parsed !== null) {
      if (!options.source || parsed.source === options.source) {
        sourcesSeen.add(parsed.source);
      }
    }
  }
  if (options.source) {
    sourcesSeen.add(options.source);
  }

  let summaries: SourceHealthSummary[] = [];
  if (existsSync(paths.parquetDir)) {
    try {
      const pythonBin = getPython(options, paths.venvDir);
      const res = runPy(
        pythonBin,
        ["sources", "--parquet-dir", paths.parquetDir],
        false
      );
      if (res.status === 0 && res.stdout.trim().length > 0) {
        summaries = parseSourceSummaries(res.stdout);
      }
    } catch {
      // Fall back below if Parquet query isn't available.
    }
  }

  const archivedSources = await loadArchivedSources(paths.sourcePrefsPath);
  const bySource = new Map(summaries.map((s) => [s.source, s]));
  for (const source of [...sourcesSeen].sort()) {
    if (archivedSources.has(source) && options.source !== source) {
      continue;
    }
    const summary = bySource.get(source);
    const staleness = checkSourceStaleness(
      source,
      summary?.newestHealthMs ?? null,
      nowMs
    );
    if (staleness.stale && staleness.message) {
      console.warn(`[telemetry sync] ${staleness.message}`);
      staleWarnings.push(staleness.message);
    }
  }

  return {
    downloaded: downloadedCount,
    unchangedRemote: mirrorDiff.unchangedCount,
    rebuiltPartitions: partitionDiff.toRebuild.length,
    unchangedPartitions: partitionDiff.unchangedCount,
    staleWarnings,
  };
}

/**
 * Lists known sources in the local telemetry cache, their row counts,
 * last-seen `ServerHealth` time, and staleness warnings.
 */
export async function listTelemetrySources(
  options: TelemetryCliDeps = {}
): Promise<{
  sources: SourceHealthSummary[];
  staleWarnings: string[];
}> {
  const paths = cachePaths(options.cacheDir ?? DEFAULT_TELEMETRY_CACHE_DIR);
  const nowMs = (options.now ?? (() => Date.now()))();
  const runPy = options.runPython ?? defaultRunPython;

  if (!existsSync(paths.parquetDir)) {
    console.log(
      "[telemetry sources] No local Parquet cache found. Run `./morcus.sh telemetry sync` first."
    );
    return { sources: [], staleWarnings: [] };
  }

  const pythonBin = getPython(options, paths.venvDir);
  const res = runPy(
    pythonBin,
    ["sources", "--parquet-dir", paths.parquetDir],
    false
  );
  if (res.status !== 0) {
    throw new Error(`DuckDB sources exited with status ${res.status}`);
  }
  const sources = parseSourceSummaries(res.stdout);

  if (sources.length === 0) {
    console.log("[telemetry sources] No telemetry sources in local cache.");
    return { sources: [], staleWarnings: [] };
  }

  const archivedSources = await loadArchivedSources(paths.sourcePrefsPath);
  const activeSources = sources.filter((s) => !archivedSources.has(s.source));
  const archivedList = sources.filter((s) => archivedSources.has(s.source));

  const formatSourceLine = (s: SourceHealthSummary, ageMs: number | null) => {
    const lastSeen =
      s.newestHealthMs !== null
        ? new Date(s.newestHealthMs).toISOString()
        : "never";
    const ageStr =
      ageMs !== null ? `${(ageMs / (60 * 60 * 1000)).toFixed(1)}h ago` : "n/a";
    return (
      `${s.source.padEnd(16)} ServerHealth=${String(s.healthRows).padEnd(8)} ` +
      `ApiCalls=${String(s.apiRows).padEnd(
        10
      )} lastHealth=${lastSeen} (${ageStr})`
    );
  };

  const staleWarnings: string[] = [];
  for (const s of activeSources) {
    const staleness = checkSourceStaleness(s.source, s.newestHealthMs, nowMs);
    console.log(formatSourceLine(s, staleness.ageMs));
    if (staleness.stale && staleness.message) {
      console.warn(`[telemetry sources] ${staleness.message}`);
      staleWarnings.push(staleness.message);
    }
  }
  if (archivedList.length > 0) {
    console.log("\n[archived]");
    for (const s of archivedList) {
      const ageMs =
        s.newestHealthMs !== null
          ? Math.max(0, nowMs - s.newestHealthMs)
          : null;
      console.log(formatSourceLine(s, ageMs));
    }
  }
  return { sources, staleWarnings };
}

/**
 * Runs an ad hoc SQL query (or opens an interactive DuckDB prompt when `sql`
 * is omitted) against the local telemetry views.
 */
export async function queryTelemetry(
  options: { readonly sql?: string } & TelemetryCliDeps = {}
): Promise<number> {
  const paths = cachePaths(options.cacheDir ?? DEFAULT_TELEMETRY_CACHE_DIR);
  const runPy = options.runPython ?? defaultRunPython;
  const pythonBin = getPython(options, paths.venvDir);
  const args = ["query", "--parquet-dir", paths.parquetDir];
  if (options.sql !== undefined) {
    args.push("--sql", options.sql);
  }
  const res = runPy(pythonBin, args, true);
  return res.status;
}

async function newestCacheTimestamp(
  paths: ReturnType<typeof cachePaths>
): Promise<string> {
  let newestMs = 0;
  const checkFile = async (p: string) => {
    try {
      const s = await stat(p);
      if (s.mtimeMs > newestMs) {
        newestMs = s.mtimeMs;
      }
    } catch {
      // Ignore missing cache metadata files.
    }
  };
  await checkFile(paths.mirrorManifestPath);
  const manifestEntries = await readdir(paths.manifestsDir).catch(() => []);
  for (const name of manifestEntries) {
    if (name.endsWith(".json")) {
      await checkFile(join(paths.manifestsDir, name));
    }
  }
  if (newestMs === 0) {
    await checkFile(paths.parquetDir);
  }
  return newestMs > 0 ? new Date(newestMs).toISOString() : "unknown";
}

/**
 * Syncs telemetry (when `mode === "run"`) and launches the marimo dashboard
 * (`run` or `edit`) with `TELEMETRY_PARQUET_DIR` pointed at the local cache.
 */
export async function launchTelemetryDashboard(
  options: {
    readonly mode: "run" | "edit";
    readonly source?: string;
  } & TelemetryCliDeps
): Promise<number> {
  const paths = cachePaths(options.cacheDir ?? DEFAULT_TELEMETRY_CACHE_DIR);
  if (options.mode === "run") {
    try {
      await syncTelemetry({
        ...options,
        source: options.source,
      });
    } catch (err) {
      if (!existsSync(paths.parquetDir)) {
        throw err;
      }
      const msg = sanitizeUriCredentials(
        err instanceof Error ? err.message : String(err)
      );
      const asOf = await newestCacheTimestamp(paths);
      console.warn(
        `[telemetry dashboard] sync failed (${msg}); showing cached data as of ${asOf}.`
      );
    }
  }
  const pythonBin = getPython(options, paths.venvDir);
  const env: Record<string, string> = {
    TELEMETRY_PARQUET_DIR: paths.parquetDir,
  };
  const args = ["-m", "marimo", options.mode, TELEMETRY_DASHBOARD_SCRIPT];
  if (options.runMarimo) {
    return options.runMarimo(pythonBin, args, env);
  }
  const res = spawnSync(pythonBin, args, {
    stdio: "inherit",
    env: { ...process.env, ...env },
  });
  return res.status ?? 1;
}

export async function checkTelemetry(
  options: TelemetryCliDeps = {}
): Promise<boolean> {
  const paths = cachePaths(options.cacheDir ?? DEFAULT_TELEMETRY_CACHE_DIR);
  const pythonBin = getPython(options, paths.venvDir);
  const runCmd =
    options.runCheckCommand ??
    ((cmd: string, args: readonly string[]) => {
      const res = spawnSync(cmd, args, { stdio: "inherit" });
      return res.status ?? 1;
    });
  const telemetryDir = resolve(__dirname, "../../devops/telemetry");
  const steps: Array<[string, string, readonly string[]]> = [
    [
      "pyright",
      "npx",
      [
        "pyright",
        "-p",
        join(telemetryDir, "pyrightconfig.json"),
        "--pythonpath",
        pythonBin,
      ],
    ],
    [
      "marimo check",
      pythonBin,
      ["-m", "marimo", "check", join(telemetryDir, "dashboard.py")],
    ],
    [
      "telemetry_views_smoke.py",
      pythonBin,
      [join(telemetryDir, "telemetry_views_smoke.py")],
    ],
    [
      "telemetry_dashboard_smoke.py",
      pythonBin,
      [join(telemetryDir, "telemetry_dashboard_smoke.py")],
    ],
  ];
  try {
    for (const [label, cmd, cmdArgs] of steps) {
      console.log(`[telemetry check] Running ${label}...`);
      const code = runCmd(cmd, cmdArgs);
      if (code !== 0) {
        console.error(`[telemetry check] ${label} exited with status ${code}.`);
        return false;
      }
    }
    return true;
  } finally {
    await rm(join(telemetryDir, "__marimo__"), {
      recursive: true,
      force: true,
    }).catch(() => {});
  }
}

export async function runTelemetryCli(args: {
  readonly action: string;
  readonly source?: string;
  readonly sql?: string;
  readonly archives?: string;
  readonly mongo?: string;
  readonly storageUri?: string;
  readonly dryRun?: boolean;
  readonly force?: boolean;
}): Promise<boolean> {
  try {
    if (args.action === "sync") {
      await syncTelemetry({
        source: args.source || undefined,
      });
      return true;
    }
    if (args.action === "sources") {
      await listTelemetrySources();
      return true;
    }
    if (args.action === "query") {
      const code = await queryTelemetry({
        sql: args.sql || undefined,
      });
      return code === 0;
    }
    if (args.action === "dashboard" || args.action === "edit") {
      const code = await launchTelemetryDashboard({
        mode: args.action === "dashboard" ? "run" : "edit",
        source: args.source || undefined,
      });
      return code === 0;
    }
    if (args.action === "check") {
      return checkTelemetry();
    }
    if (args.action === "backfill") {
      const { runTelemetryBackfill } = await import(
        "@/scripts/telemetry/backfill"
      );
      const res = await runTelemetryBackfill({
        archivesDir: args.archives || undefined,
        mongoUri: args.mongo || undefined,
        storageUri: args.storageUri || undefined,
        dryRun: Boolean(args.dryRun),
        force: Boolean(args.force),
      });
      console.log(
        `[telemetry backfill] Complete: ${res.partitions.length} partition(s), ` +
          `${res.uniqueDocsAfterDedup} unique doc(s), ` +
          `${res.skippedPostCutoff} post-cutoff, ${res.skippedBadSource} invalid-source.`
      );
      return true;
    }
    console.error(`Unknown telemetry action '${args.action}'.`);
    return false;
  } catch (err) {
    const msg = sanitizeUriCredentials(
      err instanceof Error ? err.message : String(err)
    );
    console.error(`[telemetry] ${msg}`);
    return false;
  }
}
