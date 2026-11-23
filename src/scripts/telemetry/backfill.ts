import { createReadStream } from "node:fs";
import { readdir } from "node:fs/promises";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { pipeline } from "node:stream/promises";
import { createGunzip, gzipSync } from "node:zlib";
import {
  Decimal128,
  Long,
  MongoClient,
  ObjectId,
  ServerApiVersion,
} from "mongodb";
import {
  parseTelemetryStorageUri,
  S3Client,
  S3HttpError,
  sanitizeUriCredentials,
  sha256Hex,
  type S3Config,
  type S3ObjectInfo,
} from "@/common/s3";
import { loadTelemetryUriVar } from "@/scripts/telemetry/env";
import { parseRawObjectKey } from "@/scripts/telemetry/manifest";
import { validateTelemetrySource } from "@/web/telemetry/spool";

export const BACKFILL_COLLECTIONS = [
  "ApiCalls",
  "ServerHealth",
  "ClientEvents",
] as const;

export type BackfillCollection = (typeof BACKFILL_COLLECTIONS)[number];

export interface RawBackfillDoc {
  readonly collection: BackfillCollection;
  readonly doc: Record<string, unknown>;
}

export interface BackfillOptions {
  readonly archivesDir?: string;
  readonly mongoUri?: string;
  readonly storageUri?: string;
  readonly envTelemetryPath?: string;
  readonly dryRun?: boolean;
  readonly force?: boolean;
  readonly s3Client?: S3Client;
  readonly readMongoDocs?: (
    mongoUri: string,
    collections: readonly BackfillCollection[]
  ) => AsyncIterable<RawBackfillDoc>;
}

export interface BackfillPartitionResult {
  readonly source: string;
  readonly collection: BackfillCollection;
  readonly dt: string;
  readonly key: string;
  readonly rowCount: number;
  readonly gzipBytes: number;
  readonly status: "uploaded" | "skipped-identical" | "dry-run";
}

export interface BackfillResult {
  readonly partitions: BackfillPartitionResult[];
  readonly totalInputDocs: number;
  readonly uniqueDocsAfterDedup: number;
  readonly skippedPostCutoff: number;
  readonly skippedBadSource: number;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isBackfillCollection(name: string): name is BackfillCollection {
  return (
    name === "ApiCalls" || name === "ServerHealth" || name === "ClientEvents"
  );
}

/**
 * Extracts a normalized string ID and optional ObjectId timestamp (ms) from
 * a document's `_id` (supporting BSON `ObjectId`, hex string, or `{ $oid }`).
 */
export function extractDocId(rawId: unknown): {
  idKey: string | null;
  objectIdTimeMs: number | null;
} {
  if (rawId instanceof ObjectId) {
    return {
      idKey: rawId.toHexString(),
      objectIdTimeMs: rawId.getTimestamp().getTime(),
    };
  }
  if (typeof rawId === "string" && rawId.length > 0) {
    const timeMs = /^[0-9a-f]{24}$/i.test(rawId)
      ? parseInt(rawId.slice(0, 8), 16) * 1000
      : null;
    return { idKey: rawId, objectIdTimeMs: timeMs };
  }
  if (isRecord(rawId) && typeof rawId.$oid === "string" && rawId.$oid) {
    const hex = rawId.$oid;
    const timeMs = /^[0-9a-f]{24}$/i.test(hex)
      ? parseInt(hex.slice(0, 8), 16) * 1000
      : null;
    return { idKey: hex, objectIdTimeMs: timeMs };
  }
  return { idKey: null, objectIdTimeMs: null };
}

function stripId(
  doc: Readonly<Record<string, unknown>>
): Record<string, unknown> {
  const copy: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(doc)) {
    if (k !== "_id") {
      copy[k] = v;
    }
  }
  return copy;
}

function extractTimestampMs(
  rawTimestamp: unknown,
  objectIdTimeMs: number | null
): number | null {
  if (typeof rawTimestamp === "number" && Number.isFinite(rawTimestamp)) {
    return rawTimestamp;
  }
  if (rawTimestamp instanceof Date) {
    const ms = rawTimestamp.getTime();
    return Number.isFinite(ms) ? ms : objectIdTimeMs;
  }
  if (typeof rawTimestamp === "string" && rawTimestamp.trim().length > 0) {
    const ms = Date.parse(rawTimestamp);
    return Number.isFinite(ms) ? ms : objectIdTimeMs;
  }
  if (isRecord(rawTimestamp) && "$date" in rawTimestamp) {
    const inner = rawTimestamp.$date;
    if (typeof inner === "number" && Number.isFinite(inner)) {
      return inner;
    }
    if (typeof inner === "string" && inner.trim().length > 0) {
      const ms = Date.parse(inner);
      return Number.isFinite(ms) ? ms : objectIdTimeMs;
    }
    if (isRecord(inner) && typeof inner.$numberLong === "string") {
      const ms = Number(inner.$numberLong);
      return Number.isFinite(ms) ? ms : objectIdTimeMs;
    }
  }
  return objectIdTimeMs;
}

function toPlainJson(value: unknown): unknown {
  if (
    value === null ||
    value === undefined ||
    typeof value === "string" ||
    typeof value === "number" ||
    typeof value === "boolean"
  ) {
    return value;
  }
  if (typeof value === "bigint") {
    const num = Number(value);
    return Number.isSafeInteger(num) ? num : value.toString();
  }
  if (value instanceof Date) {
    return Number.isFinite(value.getTime()) ? value.toISOString() : null;
  }
  if (value instanceof ObjectId) {
    return value.toHexString();
  }
  if (value instanceof Long || value instanceof Decimal128) {
    const num = Number(value.toString());
    return Number.isFinite(num) ? num : value.toString();
  }
  if (Array.isArray(value)) {
    return value.map(toPlainJson);
  }
  if (typeof value === "object") {
    if ("_bsontype" in value && typeof value._bsontype === "string") {
      if (
        value._bsontype === "ObjectId" &&
        "toHexString" in value &&
        typeof value.toHexString === "function"
      ) {
        return String(value.toHexString());
      }
      if (
        value._bsontype === "Long" ||
        value._bsontype === "Int32" ||
        value._bsontype === "Double" ||
        value._bsontype === "Decimal128"
      ) {
        const str = String(value);
        const num = Number(str);
        return Number.isFinite(num) ? num : str;
      }
    }
    if (isRecord(value)) {
      const out: Record<string, unknown> = {};
      for (const [k, v] of Object.entries(value)) {
        if (v !== undefined) {
          out[k] = toPlainJson(v);
        }
      }
      return out;
    }
  }
  return String(value);
}

function toPlainJsonRecord(
  doc: Readonly<Record<string, unknown>>
): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(doc)) {
    if (v !== undefined) {
      out[k] = toPlainJson(v);
    }
  }
  return out;
}

function canonicalJson(value: unknown): string {
  if (Array.isArray(value)) {
    return `[${value.map(canonicalJson).join(",")}]`;
  }
  if (isRecord(value)) {
    const keys = Object.keys(value).sort();
    const entries = keys
      .filter((k) => value[k] !== undefined)
      .map((k) => `${JSON.stringify(k)}:${canonicalJson(value[k])}`);
    return `{${entries.join(",")}}`;
  }
  return JSON.stringify(value);
}

function detectCollectionFromArchivePath(
  relParts: readonly string[],
  fileName: string
): BackfillCollection | null {
  for (const part of relParts) {
    if (isBackfillCollection(part)) {
      return part;
    }
  }
  for (const col of BACKFILL_COLLECTIONS) {
    if (fileName.startsWith(`${col}-`)) {
      return col;
    }
  }
  return null;
}

async function* readArchivesDocs(
  archivesDir: string,
  targetCollection?: BackfillCollection
): AsyncIterable<RawBackfillDoc> {
  const archiveFiles: Array<{
    path: string;
    collection: BackfillCollection;
  }> = [];

  const walk = async (dir: string, relParts: string[]) => {
    const entries = await readdir(dir, { withFileTypes: true });
    entries.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
    for (const entry of entries) {
      if (entry.name.startsWith(".")) continue;
      const fullPath = join(dir, entry.name);
      if (entry.isDirectory()) {
        await walk(fullPath, [...relParts, entry.name]);
      } else if (entry.isFile() && entry.name.endsWith(".jsonl.gz")) {
        const col = detectCollectionFromArchivePath(relParts, entry.name);
        if (
          col !== null &&
          (targetCollection === undefined || col === targetCollection)
        ) {
          archiveFiles.push({ path: fullPath, collection: col });
        }
      }
    }
  };
  await walk(archivesDir, []);

  for (const item of archiveFiles) {
    const src = createReadStream(item.path);
    const gunzip = createGunzip();
    const pipePromise = pipeline(src, gunzip);
    pipePromise.catch(() => {});
    const rl = createInterface({ input: gunzip, crlfDelay: Infinity });
    try {
      for await (const line of rl) {
        const trimmed = line.trim();
        if (!trimmed) continue;
        const parsed: unknown = JSON.parse(trimmed);
        if (isRecord(parsed)) {
          yield { collection: item.collection, doc: parsed };
        }
      }
      await pipePromise;
    } finally {
      rl.close();
      src.destroy();
      gunzip.destroy();
    }
  }
}

async function* readMongoDocsDefault(
  mongoUri: string,
  collections: readonly BackfillCollection[]
): AsyncIterable<RawBackfillDoc> {
  const client = new MongoClient(mongoUri, {
    serverApi: {
      version: ServerApiVersion.v1,
      strict: true,
      deprecationErrors: true,
    },
  });
  await client.connect();
  try {
    const db = client.db();
    for (const collection of collections) {
      const cursor = db.collection(collection).find({});
      for await (const doc of cursor) {
        if (isRecord(doc)) {
          yield { collection, doc };
        }
      }
    }
  } finally {
    await client.close().catch(() => {});
  }
}

async function gunzipJsonLines(
  gzData: Buffer
): Promise<Record<string, unknown>[]> {
  const { gunzipSync } = await import("node:zlib");
  const text = gunzipSync(gzData).toString("utf8");
  const rows: Record<string, unknown>[] = [];
  for (const line of text.split("\n")) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    const parsed: unknown = JSON.parse(trimmed);
    if (isRecord(parsed)) {
      rows.push(parsed);
    }
  }
  return rows;
}

/**
 * Finds the strict minimum sink-written timestamp per `(source, collection)` so
 * backfill can skip all rows at or after the sink's first timestamp (`>= minTs`).
 */
async function computeSinkCutoffs(
  s3: S3Client,
  remoteObjects: readonly S3ObjectInfo[]
): Promise<Map<string, number>> {
  const earliestDtByGroup = new Map<
    string,
    { dt: string; objects: S3ObjectInfo[] }
  >();

  for (const obj of remoteObjects) {
    const parsed = parseRawObjectKey(obj.key);
    if (parsed === null || parsed.fileName.startsWith("backfill-")) {
      continue;
    }
    const groupKey = `${parsed.source}\u0000${parsed.collection}`;
    const current = earliestDtByGroup.get(groupKey);
    if (!current || parsed.dt < current.dt) {
      earliestDtByGroup.set(groupKey, { dt: parsed.dt, objects: [obj] });
    } else if (parsed.dt === current.dt) {
      current.objects.push(obj);
    }
  }

  const cutoffs = new Map<string, number>();
  for (const [groupKey, info] of earliestDtByGroup.entries()) {
    let minTimestampMs = Infinity;
    for (const obj of info.objects) {
      const body = await s3.getObject(obj.key);
      if (body === null) continue;
      for (const row of await gunzipJsonLines(body)) {
        if (
          typeof row.timestamp === "number" &&
          Number.isFinite(row.timestamp) &&
          row.timestamp < minTimestampMs
        ) {
          minTimestampMs = row.timestamp;
        }
      }
    }
    if (Number.isFinite(minTimestampMs)) {
      cutoffs.set(groupKey, minTimestampMs);
    }
  }
  return cutoffs;
}

function resolveBackfillS3Client(options: BackfillOptions): S3Client {
  if (options.s3Client) {
    return options.s3Client;
  }
  let config: S3Config | null = null;
  if (options.storageUri && options.storageUri.trim().length > 0) {
    config = parseTelemetryStorageUri(options.storageUri);
    if (config === null) {
      throw new Error("Invalid --storage-uri: URI cannot be empty.");
    }
  } else {
    config = loadTelemetryUriVar("TELEMETRY_WRITE_URI", {
      envTelemetryPath: options.envTelemetryPath,
      fallbackEnv: process.env,
    });
  }
  return new S3Client(config);
}

/**
 * Rewrites legacy telemetry from `--archives` and/or `--mongo` into R2 under
 * `raw/source=<source>/<collection>/dt=<dt>/backfill-<sha256_12>.jsonl.gz`.
 */
export async function runTelemetryBackfill(
  options: BackfillOptions
): Promise<BackfillResult> {
  if (!options.archivesDir && !options.mongoUri) {
    throw new Error(
      "Backfill requires at least one of --archives <dir> or --mongo <uri>."
    );
  }
  const s3 = resolveBackfillS3Client(options);
  const dryRun = options.dryRun ?? false;
  const force = options.force ?? false;

  const remoteObjects = await s3.listObjectsV2("raw/");
  const cutoffs = await computeSinkCutoffs(s3, remoteObjects);

  const existingBackfillsByPartition = new Map<string, string[]>();
  for (const obj of remoteObjects) {
    const parsed = parseRawObjectKey(obj.key);
    if (parsed !== null && parsed.fileName.startsWith("backfill-")) {
      const partKey = `${parsed.source}\u0000${parsed.collection}\u0000${parsed.dt}`;
      const list = existingBackfillsByPartition.get(partKey) ?? [];
      list.push(obj.key);
      existingBackfillsByPartition.set(partKey, list);
    }
  }

  let totalInputDocs = 0;
  let uniqueDocsAfterDedup = 0;
  let skippedPostCutoff = 0;
  let skippedBadSource = 0;
  const results: BackfillPartitionResult[] = [];

  for (const collection of BACKFILL_COLLECTIONS) {
    const seenIds = new Set<string>();
    const partitionsMap = new Map<
      string,
      {
        source: string;
        collection: BackfillCollection;
        dt: string;
        rows: Array<{ ts: number; json: string }>;
      }
    >();

    const ingestDoc = (item: RawBackfillDoc) => {
      if (item.collection !== collection) {
        return;
      }
      totalInputDocs++;
      const { idKey, objectIdTimeMs } = extractDocId(item.doc._id);
      if (idKey !== null) {
        if (seenIds.has(idKey)) {
          return;
        }
        seenIds.add(idKey);
      }
      uniqueDocsAfterDedup++;

      const rawSource =
        typeof item.doc.source === "string" && item.doc.source.trim().length > 0
          ? item.doc.source.trim()
          : "unspecified";
      let source: string;
      try {
        source = validateTelemetrySource(rawSource);
      } catch {
        skippedBadSource++;
        return;
      }

      const rowTs = extractTimestampMs(item.doc.timestamp, objectIdTimeMs);
      if (rowTs === null) {
        return;
      }

      const cutoffMinMs = cutoffs.get(`${source}\u0000${collection}`);
      if (cutoffMinMs !== undefined && rowTs >= cutoffMinMs) {
        skippedPostCutoff++;
        return;
      }

      const cleaned = toPlainJsonRecord(stripId(item.doc));
      cleaned.timestamp = rowTs;
      cleaned.source = source;
      const json = canonicalJson(cleaned);

      const dt = new Date(rowTs).toISOString().slice(0, 10);
      const partKey = `${source}\u0000${collection}\u0000${dt}`;
      let partition = partitionsMap.get(partKey);
      if (!partition) {
        partition = {
          source,
          collection,
          dt,
          rows: [],
        };
        partitionsMap.set(partKey, partition);
      }
      partition.rows.push({ ts: rowTs, json });
    };

    if (options.archivesDir) {
      for await (const item of readArchivesDocs(
        options.archivesDir,
        collection
      )) {
        ingestDoc(item);
      }
    }
    if (options.mongoUri) {
      const mongoReader = options.readMongoDocs ?? readMongoDocsDefault;
      for await (const item of mongoReader(options.mongoUri, [collection])) {
        ingestDoc(item);
      }
    }

    for (const [partKey, partition] of [...partitionsMap.entries()].sort(
      (a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0)
    )) {
      partition.rows.sort(
        (a, b) =>
          a.ts - b.ts || (a.json < b.json ? -1 : a.json > b.json ? 1 : 0)
      );
      const jsonl = `${partition.rows.map((r) => r.json).join("\n")}\n`;
      const rawBuf = Buffer.from(jsonl, "utf8");
      const rawSha256 = sha256Hex(rawBuf);
      const hash12 = rawSha256.slice(0, 12);
      const key = `raw/source=${partition.source}/${partition.collection}/dt=${partition.dt}/backfill-${hash12}.jsonl.gz`;
      const gzBuf = gzipSync(rawBuf, { level: 6 });

      const existing = existingBackfillsByPartition.get(partKey) ?? [];
      const differentExisting = existing.filter((k) => k !== key);
      if (differentExisting.length > 0 && !force) {
        throw new Error(
          `Refusing to backfill ${key}: different backfill object(s) already exist in partition (${differentExisting.join(
            ", "
          )}). Re-run with --force to write a second backfill-* object alongside it (which duplicates rows in that partition).`
        );
      }

      if (existing.includes(key)) {
        const head = await s3.headObject(key);
        if (head !== null && head.metadata["raw-sha256"] === rawSha256) {
          results.push({
            source: partition.source,
            collection: partition.collection,
            dt: partition.dt,
            key,
            rowCount: partition.rows.length,
            gzipBytes: gzBuf.byteLength,
            status: "skipped-identical",
          });
          continue;
        }
      }

      if (dryRun) {
        console.log(
          `[telemetry backfill] DRY RUN: would upload ${key} (${partition.rows.length} rows, ${gzBuf.byteLength} B)`
        );
        results.push({
          source: partition.source,
          collection: partition.collection,
          dt: partition.dt,
          key,
          rowCount: partition.rows.length,
          gzipBytes: gzBuf.byteLength,
          status: "dry-run",
        });
        continue;
      }

      try {
        await s3.putObject(key, gzBuf, {
          contentType: "application/gzip",
          ifNoneMatch: "*",
          metadata: { "raw-sha256": rawSha256 },
        });
        results.push({
          source: partition.source,
          collection: partition.collection,
          dt: partition.dt,
          key,
          rowCount: partition.rows.length,
          gzipBytes: gzBuf.byteLength,
          status: "uploaded",
        });
      } catch (err) {
        if (err instanceof S3HttpError && err.status === 412) {
          const head = await s3.headObject(key);
          if (head !== null && head.metadata["raw-sha256"] === rawSha256) {
            results.push({
              source: partition.source,
              collection: partition.collection,
              dt: partition.dt,
              key,
              rowCount: partition.rows.length,
              gzipBytes: gzBuf.byteLength,
              status: "skipped-identical",
            });
            continue;
          }
        }
        throw new Error(
          sanitizeUriCredentials(
            err instanceof Error ? err.message : String(err)
          )
        );
      }
    }
  }

  return {
    partitions: results,
    totalInputDocs,
    uniqueDocsAfterDedup,
    skippedPostCutoff,
    skippedBadSource,
  };
}
