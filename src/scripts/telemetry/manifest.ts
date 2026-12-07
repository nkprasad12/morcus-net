import { join } from "node:path";
import type { S3ObjectInfo } from "@/common/s3";

export const DEFAULT_TELEMETRY_CACHE_DIR = ".cache/telemetry";
export const STALE_HEALTH_THRESHOLD_MS = 2 * 60 * 60 * 1000;

export const PARQUET_ELIGIBLE_COLLECTIONS = new Set<string>([
  "ApiCalls",
  "ServerHealth",
]);

const RAW_OBJECT_KEY_PATTERN =
  /^raw\/source=([^/]+)\/([^/]+)\/dt=(\d{4}-\d{2}-\d{2})\/([^/]+)$/;

export interface ParsedRawObjectKey {
  readonly key: string;
  readonly relPath: string;
  readonly source: string;
  readonly collection: string;
  readonly dt: string;
  readonly fileName: string;
  readonly isParquetEligible: boolean;
}

export interface MirrorObjectEntry {
  readonly size: number;
  readonly etag?: string;
  readonly lastModified?: string;
}

export interface MirrorManifest {
  readonly objects: Record<string, MirrorObjectEntry>;
}

export interface PartitionFileEntry {
  readonly size: number;
  readonly etag?: string;
}

export interface PartitionManifest {
  readonly source: string;
  readonly collection: string;
  readonly dt: string;
  readonly files: Record<string, PartitionFileEntry>;
}

export interface PartitionBuildPlan {
  readonly source: string;
  readonly collection: "ApiCalls" | "ServerHealth";
  readonly dt: string;
  readonly rawFiles: readonly string[];
  readonly outPath: string;
  readonly manifestPath: string;
  readonly manifest: PartitionManifest;
}

export interface StalenessResult {
  readonly stale: boolean;
  readonly ageMs: number | null;
  readonly message?: string;
}

export function cachePaths(cacheDir: string = DEFAULT_TELEMETRY_CACHE_DIR) {
  return {
    root: cacheDir,
    rawDir: join(cacheDir, "raw"),
    parquetDir: join(cacheDir, "parquet"),
    manifestsDir: join(cacheDir, "manifests"),
    mirrorManifestPath: join(cacheDir, "mirror_manifest.json"),
    sourcePrefsPath: join(cacheDir, "source_prefs.json"),
    venvDir: join(cacheDir, "venv"),
  };
}

/**
 * Parses an R2 key of the form
 * `raw/source=<source>/<collection>/dt=<YYYY-MM-DD>/<fileName>`.
 */
export function parseRawObjectKey(key: string): ParsedRawObjectKey | null {
  const match = RAW_OBJECT_KEY_PATTERN.exec(key);
  if (!match) {
    return null;
  }
  const source = match[1];
  const collection = match[2];
  const dt = match[3];
  const fileName = match[4];
  return {
    key,
    relPath: key.slice("raw/".length),
    source,
    collection,
    dt,
    fileName,
    isParquetEligible: PARQUET_ELIGIBLE_COLLECTIONS.has(collection),
  };
}

export function rawRelPathForKey(key: string): string {
  return key.startsWith("raw/") ? key.slice("raw/".length) : key;
}

export function partitionKey(
  source: string,
  collection: string,
  dt: string
): string {
  return `${source}\u0000${collection}\u0000${dt}`;
}

export function partitionManifestFilename(
  source: string,
  collection: string,
  dt: string
): string {
  const safeSource = encodeURIComponent(source);
  return `${safeSource}__${collection}__${dt}.json`;
}

export function partitionParquetPath(
  parquetDir: string,
  source: string,
  collection: string,
  dt: string
): string {
  return join(
    parquetDir,
    `source=${source}`,
    collection,
    `dt=${dt}`,
    "data.parquet"
  );
}

/**
 * Determines which remote objects need to be downloaded into the local mirror.
 */
export function diffMirrorObjects(
  remoteObjects: readonly S3ObjectInfo[],
  prevManifest: MirrorManifest,
  existingLocalSizes: ReadonlyMap<string, number>
): {
  toDownload: S3ObjectInfo[];
  unchangedCount: number;
  nextManifest: MirrorManifest;
} {
  const toDownload: S3ObjectInfo[] = [];
  const nextObjects: Record<string, MirrorObjectEntry> = {};
  let unchangedCount = 0;

  for (const obj of remoteObjects) {
    const prev = prevManifest.objects[obj.key];
    const localSize = existingLocalSizes.get(obj.key);
    const sameSize =
      prev !== undefined &&
      localSize !== undefined &&
      localSize === obj.size &&
      prev.size === obj.size;
    const sameEtag =
      obj.etag === undefined ||
      prev?.etag === undefined ||
      prev.etag === obj.etag;
    if (sameSize && sameEtag) {
      unchangedCount++;
    } else {
      toDownload.push(obj);
    }
    nextObjects[obj.key] = {
      size: obj.size,
      ...(obj.etag !== undefined ? { etag: obj.etag } : {}),
      ...(obj.lastModified !== undefined
        ? { lastModified: obj.lastModified }
        : {}),
    };
  }

  return {
    toDownload,
    unchangedCount,
    nextManifest: { objects: nextObjects },
  };
}

function stableFilesEqual(
  a: Readonly<Record<string, PartitionFileEntry>>,
  b: Readonly<Record<string, PartitionFileEntry>>
): boolean {
  const keysA = Object.keys(a).sort();
  const keysB = Object.keys(b).sort();
  if (keysA.length !== keysB.length) {
    return false;
  }
  for (let i = 0; i < keysA.length; i++) {
    const k = keysA[i];
    if (k !== keysB[i]) return false;
    const va = a[k];
    const vb = b[k];
    if (va.size !== vb.size || va.etag !== vb.etag) {
      return false;
    }
  }
  return true;
}

/**
 * Groups Parquet-eligible mirrored objects (`ApiCalls`, `ServerHealth`) by
 * `(source, collection, dt)` and returns only the partitions whose file set
 * changed or whose output `.parquet` file is missing.
 */
export function diffParquetPartitions(params: {
  readonly objects: Readonly<Record<string, MirrorObjectEntry>>;
  readonly rawDir: string;
  readonly parquetDir: string;
  readonly manifestsDir: string;
  readonly prevManifests: ReadonlyMap<string, PartitionManifest>;
  readonly existingParquetPaths: ReadonlySet<string>;
  readonly sourceFilter?: string;
}): {
  toRebuild: PartitionBuildPlan[];
  unchangedCount: number;
} {
  const grouped = new Map<
    string,
    {
      source: string;
      collection: "ApiCalls" | "ServerHealth";
      dt: string;
      files: Record<string, PartitionFileEntry>;
      rawFiles: string[];
    }
  >();

  for (const key of Object.keys(params.objects).sort()) {
    const parsed = parseRawObjectKey(key);
    if (parsed === null || !parsed.isParquetEligible) {
      continue;
    }
    if (
      params.sourceFilter !== undefined &&
      parsed.source !== params.sourceFilter
    ) {
      continue;
    }
    const collection =
      parsed.collection === "ApiCalls" ? "ApiCalls" : "ServerHealth";
    const groupKey = partitionKey(parsed.source, collection, parsed.dt);
    let group = grouped.get(groupKey);
    if (!group) {
      group = {
        source: parsed.source,
        collection,
        dt: parsed.dt,
        files: {},
        rawFiles: [],
      };
      grouped.set(groupKey, group);
    }
    const entry = params.objects[key];
    group.files[parsed.fileName] = {
      size: entry.size,
      ...(entry.etag !== undefined ? { etag: entry.etag } : {}),
    };
    group.rawFiles.push(join(params.rawDir, parsed.relPath));
  }

  const toRebuild: PartitionBuildPlan[] = [];
  let unchangedCount = 0;

  for (const [groupKey, group] of [...grouped.entries()].sort((a, b) =>
    a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0
  )) {
    const outPath = partitionParquetPath(
      params.parquetDir,
      group.source,
      group.collection,
      group.dt
    );
    const manifestName = partitionManifestFilename(
      group.source,
      group.collection,
      group.dt
    );
    const manifestPath = join(params.manifestsDir, manifestName);
    const prev = params.prevManifests.get(groupKey);
    const upToDate =
      params.existingParquetPaths.has(outPath) &&
      prev !== undefined &&
      stableFilesEqual(prev.files, group.files);

    if (upToDate) {
      unchangedCount++;
    } else {
      toRebuild.push({
        source: group.source,
        collection: group.collection,
        dt: group.dt,
        rawFiles: group.rawFiles,
        outPath,
        manifestPath,
        manifest: {
          source: group.source,
          collection: group.collection,
          dt: group.dt,
          files: group.files,
        },
      });
    }
  }

  return { toRebuild, unchangedCount };
}

/**
 * Evaluates whether the newest `ServerHealth` timestamp for a source is
 * older than `thresholdMs` (default 2 hours), indicating a stuck uploader.
 */
export function checkSourceStaleness(
  source: string,
  newestHealthMs: number | null,
  nowMs: number = Date.now(),
  thresholdMs: number = STALE_HEALTH_THRESHOLD_MS
): StalenessResult {
  if (newestHealthMs === null) {
    return {
      stale: true,
      ageMs: null,
      message: `Warning: source '${source}' has no ServerHealth rows yet.`,
    };
  }
  const ageMs = Math.max(0, nowMs - newestHealthMs);
  if (ageMs > thresholdMs) {
    const ageHours = (ageMs / (60 * 60 * 1000)).toFixed(1);
    return {
      stale: true,
      ageMs,
      message: `Warning: newest ServerHealth for source '${source}' is ${ageHours}h old (last seen ${new Date(
        newestHealthMs
      ).toISOString()}); check the uploader.`,
    };
  }
  return { stale: false, ageMs };
}
