import {
  createReadStream,
  createWriteStream,
  existsSync,
  WriteStream,
} from "node:fs";
import {
  mkdir,
  open,
  readdir,
  readFile,
  rename,
  stat,
  unlink,
  writeFile,
} from "node:fs/promises";
import { join } from "node:path";
import { assertOnPersistentMount } from "@/common/s3";
import { PROCESS_BOOT_ID } from "@/web/telemetry/boot_id";

export const DEFAULT_SPOOL_DIR = "/morcus/logs/telemetry-spool";
export const DEFAULT_SPOOL_MAX_MB = 1024;
export const SEGMENT_INTERVAL_MS = 60 * 60 * 1000;
export const MAX_SEGMENT_BYTES = 16 * 1024 * 1024;
export const HEALTH_RESERVE_BYTES = 16 * 1024 * 1024;
export const WRITE_BUFFER_CAP_BYTES = 4 * 1024 * 1024;
export const LEASE_REFRESH_INTERVAL_MS = 10_000;
export const LEASE_STALE_AGE_MS = 30_000;
export const FULL_SPOOL_BACKOFF_MS = 5_000;
export const QUARANTINE_DIR_NAME = "quarantine";

const WRITE_PROBE_NAME = ".write-probe";
const SOURCE_PATTERN = /^[A-Za-z0-9._-]+$/;
const SEGMENT_FILE_PATTERN =
  /^(open|closed)--(ApiCalls|ServerHealth)--(\d{4}-\d{2}-\d{2})--([A-Za-z0-9]+)-(\d+)\.jsonl$/;
const LEASE_FILE_PATTERN = /^\.lease--([A-Za-z0-9]+)$/;
const RATE_LIMIT_LOG_MS = 60_000;

export type TelemetryCollection = "ApiCalls" | "ServerHealth";

export interface ParsedSegmentFilename {
  readonly state: "open" | "closed";
  readonly collection: TelemetryCollection;
  readonly dt: string;
  readonly bootId: string;
  readonly seq: string;
}

export interface ClosedSegmentFile {
  readonly fileName: string;
  readonly filePath: string;
  readonly parsed: ParsedSegmentFilename;
  readonly size: number;
  readonly mtimeMs: number;
}

export interface SpoolHealthGauges {
  readonly spoolBytes: number;
  readonly spoolSegments: number;
  readonly oldestPendingAgeSec: number;
}

export interface TelemetrySpoolOptions {
  readonly spoolRoot?: string;
  readonly source: string;
  readonly bootId?: string;
  readonly maxSpoolBytes?: number;
  readonly healthReserveBytes?: number;
  readonly maxSegmentBytes?: number;
  readonly segmentIntervalMs?: number;
  readonly writeBufferCapBytes?: number;
  readonly leaseRefreshIntervalMs?: number;
  readonly leaseStaleAgeMs?: number;
  readonly fullSpoolBackoffMs?: number;
  readonly requireMount?: boolean;
  readonly mountInfoPath?: string;
  readonly now?: () => number;
  readonly onSegmentClosed?: () => void;
}

function errorCode(err: unknown): string | undefined {
  return typeof err === "object" && err !== null && "code" in err
    ? String(err.code)
    : undefined;
}

function isTelemetryCollection(value: string): value is TelemetryCollection {
  return value === "ApiCalls" || value === "ServerHealth";
}

/**
 * Validates `DB_SOURCE` so it cannot escape `<spoolRoot>/<source>/`.
 */
export function validateTelemetrySource(source: string): string {
  const trimmed = source.trim();
  if (
    !SOURCE_PATTERN.test(trimmed) ||
    trimmed === "." ||
    trimmed === ".." ||
    trimmed === QUARANTINE_DIR_NAME
  ) {
    throw new Error(
      `Invalid DB_SOURCE '${source}': use only letters, digits, '.', '_' and '-'.`
    );
  }
  return trimmed;
}

export function parseSegmentFilename(
  fileName: string
): ParsedSegmentFilename | null {
  const match = SEGMENT_FILE_PATTERN.exec(fileName);
  if (!match) {
    return null;
  }
  const state = match[1] === "open" ? "open" : "closed";
  const rawCollection = match[2];
  if (!isTelemetryCollection(rawCollection)) {
    return null;
  }
  return {
    state,
    collection: rawCollection,
    dt: match[3],
    bootId: match[4],
    seq: match[5],
  };
}

export function formatSegmentFilename(params: {
  readonly state: "open" | "closed";
  readonly collection: TelemetryCollection;
  readonly dt: string;
  readonly bootId: string;
  readonly seq: number;
}): string {
  const seqStr = String(params.seq).padStart(6, "0");
  return `${params.state}--${params.collection}--${params.dt}--${params.bootId}-${seqStr}.jsonl`;
}

export function leaseFilename(bootId: string): string {
  return `.lease--${bootId}`;
}

export function utcDateString(epochMs: number): string {
  return new Date(epochMs).toISOString().slice(0, 10);
}

export function nextSegmentBoundaryMs(
  epochMs: number,
  intervalMs: number
): number {
  return Math.floor(epochMs / intervalMs) * intervalMs + intervalMs;
}

async function fsyncDir(dirPath: string): Promise<void> {
  const handle = await open(dirPath, "r");
  try {
    await handle.sync();
  } finally {
    await handle.close();
  }
}

async function countLinesInFile(filePath: string): Promise<number> {
  let count = 0;
  try {
    for await (const chunk of createReadStream(filePath)) {
      if (Buffer.isBuffer(chunk)) {
        for (let i = 0; i < chunk.length; i++) {
          if (chunk[i] === 10) {
            count++;
          }
        }
      }
    }
  } catch (err) {
    if (errorCode(err) !== "ENOENT") {
      throw err;
    }
  }
  return count;
}

function endStream(stream: WriteStream): Promise<void> {
  return new Promise<void>((resolve, reject) => {
    let settled = false;
    const onError = (err: unknown) => {
      if (settled) return;
      settled = true;
      stream.removeListener("finish", onFinish);
      reject(err);
    };
    const onFinish = () => {
      if (settled) return;
      settled = true;
      stream.removeListener("error", onError);
      resolve();
    };
    stream.once("error", onError);
    stream.once("finish", onFinish);
    stream.end();
  });
}

async function isLeaseStale(
  leasePath: string,
  nowMs: number,
  staleAgeMs: number
): Promise<boolean> {
  try {
    const raw = await readFile(leasePath, "utf8");
    const parsed: unknown = JSON.parse(raw);
    if (
      typeof parsed !== "object" ||
      parsed === null ||
      !("updatedAtMs" in parsed) ||
      typeof parsed.updatedAtMs !== "number" ||
      !Number.isFinite(parsed.updatedAtMs)
    ) {
      return true;
    }
    return nowMs - parsed.updatedAtMs > staleAgeMs;
  } catch {
    return true;
  }
}

/**
 * Recovers orphaned `open--*` segment files whose boot lease is missing or
 * older than `leaseStaleAgeMs` (or all `open--*` files when `forceAll` is
 * true). Also removes stale lease files.
 */
export async function recoverOrphanedSegments(params: {
  readonly sourceDir: string;
  readonly ownBootId?: string;
  readonly nowMs?: number;
  readonly leaseStaleAgeMs?: number;
  readonly forceAll?: boolean;
}): Promise<{ recoveredFiles: number; removedLeases: number }> {
  const nowMs = params.nowMs ?? Date.now();
  const staleAgeMs = params.leaseStaleAgeMs ?? LEASE_STALE_AGE_MS;
  const forceAll = params.forceAll ?? false;

  let entries: string[];
  try {
    entries = await readdir(params.sourceDir);
  } catch (err) {
    if (errorCode(err) === "ENOENT") {
      return { recoveredFiles: 0, removedLeases: 0 };
    }
    throw err;
  }

  const openByBoot = new Map<
    string,
    Array<{ fileName: string; parsed: ParsedSegmentFilename }>
  >();
  const leaseBoots = new Set<string>();

  for (const name of entries) {
    const leaseMatch = LEASE_FILE_PATTERN.exec(name);
    if (leaseMatch) {
      leaseBoots.add(leaseMatch[1]);
      continue;
    }
    const parsed = parseSegmentFilename(name);
    if (parsed !== null && parsed.state === "open") {
      const list = openByBoot.get(parsed.bootId) ?? [];
      list.push({ fileName: name, parsed });
      openByBoot.set(parsed.bootId, list);
    }
  }

  const allBoots = new Set([...openByBoot.keys(), ...leaseBoots]);
  let recoveredFiles = 0;
  let removedLeases = 0;

  for (const bootId of allBoots) {
    if (
      !forceAll &&
      params.ownBootId !== undefined &&
      bootId === params.ownBootId
    ) {
      continue;
    }
    const leaseName = leaseFilename(bootId);
    const leasePath = join(params.sourceDir, leaseName);
    const stale =
      forceAll ||
      !leaseBoots.has(bootId) ||
      (await isLeaseStale(leasePath, nowMs, staleAgeMs));
    if (!stale) {
      continue;
    }
    const openFiles = openByBoot.get(bootId) ?? [];
    for (const item of openFiles) {
      const closedName = item.fileName.replace(/^open--/, "closed--");
      try {
        await rename(
          join(params.sourceDir, item.fileName),
          join(params.sourceDir, closedName)
        );
        recoveredFiles++;
      } catch (err) {
        if (errorCode(err) !== "ENOENT") {
          console.error(
            `[TelemetrySpool] Failed to recover orphan ${item.fileName}:`,
            err
          );
        }
      }
    }
    if (leaseBoots.has(bootId)) {
      try {
        await unlink(leasePath);
        removedLeases++;
      } catch (err) {
        if (errorCode(err) !== "ENOENT") {
          console.error(
            `[TelemetrySpool] Failed to remove stale lease ${leaseName}:`,
            err
          );
        }
      }
    }
  }

  if (recoveredFiles > 0) {
    await fsyncDir(params.sourceDir).catch(() => {});
  }
  return { recoveredFiles, removedLeases };
}

/**
 * Lists all `closed--*` segment files in `sourceDir`, sorted oldest first.
 */
export async function listClosedSegments(
  sourceDir: string
): Promise<ClosedSegmentFile[]> {
  let entries: string[];
  try {
    entries = await readdir(sourceDir);
  } catch (err) {
    if (errorCode(err) === "ENOENT") {
      return [];
    }
    throw err;
  }

  const closed: ClosedSegmentFile[] = [];
  for (const fileName of entries) {
    const parsed = parseSegmentFilename(fileName);
    if (parsed === null || parsed.state !== "closed") {
      continue;
    }
    const filePath = join(sourceDir, fileName);
    try {
      const info = await stat(filePath);
      if (!info.isFile()) continue;
      closed.push({
        fileName,
        filePath,
        parsed,
        size: info.size,
        mtimeMs: info.mtimeMs,
      });
    } catch (err) {
      if (errorCode(err) !== "ENOENT") {
        throw err;
      }
    }
  }

  closed.sort((a, b) => {
    if (a.parsed.dt !== b.parsed.dt) {
      return a.parsed.dt < b.parsed.dt ? -1 : 1;
    }
    if (a.mtimeMs !== b.mtimeMs) {
      return a.mtimeMs - b.mtimeMs;
    }
    return a.fileName < b.fileName ? -1 : a.fileName > b.fileName ? 1 : 0;
  });
  return closed;
}

interface ActiveSegment {
  readonly collection: TelemetryCollection;
  readonly openPath: string;
  readonly closedPath: string;
  readonly dt: string;
  readonly rotateAtMs: number;
  readonly stream: WriteStream;
  bytes: number;
  errored: boolean;
}

interface ScannedFile {
  readonly filePath: string;
  readonly fileName: string;
  readonly collection: TelemetryCollection | "other";
  readonly state: "open" | "closed" | "quarantine";
  readonly dt: string;
  readonly size: number;
  readonly mtimeMs: number;
}

/**
 * Per-source local JSONL spool with UTC-hour aligned segment rotation,
 * per-boot leases, orphan recovery, budget eviction, and non-throwing writes.
 */
export class TelemetrySpool {
  readonly spoolRoot: string;
  readonly source: string;
  readonly sourceDir: string;
  readonly quarantineDir: string;
  readonly bootId: string;

  private readonly maxSpoolBytes: number;
  private readonly healthReserveBytes: number;
  private readonly maxSegmentBytes: number;
  private readonly segmentIntervalMs: number;
  private readonly writeBufferCapBytes: number;
  private readonly leaseRefreshIntervalMs: number;
  private readonly leaseStaleAgeMs: number;
  private readonly fullSpoolBackoffMs: number;
  private readonly requireMount: boolean;
  private readonly mountInfoPath?: string;
  private readonly now: () => number;
  private readonly onSegmentClosed?: () => void;

  private initialized = false;
  private closed = false;
  private nextSeq = 1;
  private droppedRows = 0;
  private estimatedTotalBytes = 0;
  private estimatedApiCallsBytes = 0;
  private estimatedHealthBytes = 0;
  private fullUntilMs = 0;
  private lastErrorLogMs = 0;
  private leaseTimer: ReturnType<typeof setInterval> | null = null;
  private budgetQueue: Promise<void> = Promise.resolve();
  private readonly pendingCloses = new Set<Promise<void>>();
  private readonly active: Record<TelemetryCollection, ActiveSegment | null> = {
    ApiCalls: null,
    ServerHealth: null,
  };

  constructor(options: TelemetrySpoolOptions) {
    this.spoolRoot = options.spoolRoot ?? DEFAULT_SPOOL_DIR;
    this.source = validateTelemetrySource(options.source);
    this.sourceDir = join(this.spoolRoot, this.source);
    this.quarantineDir = join(this.sourceDir, QUARANTINE_DIR_NAME);
    this.bootId = options.bootId ?? PROCESS_BOOT_ID;
    this.maxSpoolBytes =
      options.maxSpoolBytes ?? DEFAULT_SPOOL_MAX_MB * 1024 * 1024;
    this.healthReserveBytes = Math.min(
      options.healthReserveBytes ?? HEALTH_RESERVE_BYTES,
      this.maxSpoolBytes
    );
    this.maxSegmentBytes = options.maxSegmentBytes ?? MAX_SEGMENT_BYTES;
    this.segmentIntervalMs = options.segmentIntervalMs ?? SEGMENT_INTERVAL_MS;
    this.writeBufferCapBytes =
      options.writeBufferCapBytes ?? WRITE_BUFFER_CAP_BYTES;
    this.leaseRefreshIntervalMs =
      options.leaseRefreshIntervalMs ?? LEASE_REFRESH_INTERVAL_MS;
    this.leaseStaleAgeMs = options.leaseStaleAgeMs ?? LEASE_STALE_AGE_MS;
    this.fullSpoolBackoffMs =
      options.fullSpoolBackoffMs ?? FULL_SPOOL_BACKOFF_MS;
    this.requireMount = options.requireMount ?? existsSync("/.dockerenv");
    this.mountInfoPath = options.mountInfoPath;
    this.now = options.now ?? (() => Date.now());
    this.onSegmentClosed = options.onSegmentClosed;
  }

  async init(): Promise<void> {
    if (this.requireMount) {
      await assertOnPersistentMount(this.sourceDir, {
        mountInfoPath: this.mountInfoPath,
        errorMessagePrefix: `Telemetry spool directory ${this.sourceDir}`,
        examplePath: DEFAULT_SPOOL_DIR,
      });
    }
    await mkdir(this.sourceDir, { recursive: true });
    const probePath = join(this.sourceDir, WRITE_PROBE_NAME);
    await writeFile(probePath, "ok", { flush: true });
    await unlink(probePath);

    await this.writeOwnLease();
    this.leaseTimer = setInterval(() => {
      void this.writeOwnLease().catch((err: unknown) =>
        this.logRateLimited("Failed to refresh spool lease", err)
      );
    }, this.leaseRefreshIntervalMs);
    this.leaseTimer.unref();

    await this.reconcileEstimatedBytes();
    this.initialized = true;
  }

  private logRateLimited(context: string, err?: unknown): void {
    const nowMs = this.now();
    if (
      this.lastErrorLogMs === 0 ||
      nowMs - this.lastErrorLogMs >= RATE_LIMIT_LOG_MS
    ) {
      this.lastErrorLogMs = nowMs;
      if (err !== undefined) {
        console.error(`[TelemetrySpool:${this.source}] ${context}:`, err);
      } else {
        console.error(`[TelemetrySpool:${this.source}] ${context}`);
      }
    }
  }

  private async writeOwnLease(): Promise<void> {
    const leasePath = join(this.sourceDir, leaseFilename(this.bootId));
    const tmpPath = `${leasePath}.tmp-${process.pid}`;
    const payload = JSON.stringify({ updatedAtMs: this.now() });
    await writeFile(tmpPath, payload);
    await rename(tmpPath, leasePath);
  }

  private async scanSpoolFiles(): Promise<ScannedFile[]> {
    const files: ScannedFile[] = [];
    const scanDir = async (dir: string, inQuarantine: boolean) => {
      let entries: string[];
      try {
        entries = await readdir(dir);
      } catch (err) {
        if (errorCode(err) === "ENOENT") return;
        throw err;
      }
      for (const name of entries) {
        if (name.startsWith(".")) continue;
        if (!inQuarantine && name === QUARANTINE_DIR_NAME) continue;
        const parsed = parseSegmentFilename(name);
        if (parsed === null && !inQuarantine) continue;
        const fullPath = join(dir, name);
        try {
          const info = await stat(fullPath);
          if (!info.isFile()) continue;
          files.push({
            filePath: fullPath,
            fileName: name,
            collection: parsed ? parsed.collection : "other",
            state: inQuarantine
              ? "quarantine"
              : parsed!.state === "open"
              ? "open"
              : "closed",
            dt: parsed ? parsed.dt : "",
            size: info.size,
            mtimeMs: info.mtimeMs,
          });
        } catch (err) {
          if (errorCode(err) !== "ENOENT") {
            throw err;
          }
        }
      }
    };
    await scanDir(this.sourceDir, false);
    await scanDir(this.quarantineDir, true);
    return files;
  }

  private async reconcileEstimatedBytes(): Promise<ScannedFile[]> {
    const files = await this.scanSpoolFiles();
    let total = 0;
    let apiCalls = 0;
    let health = 0;
    const seenOpenPaths = new Set<string>();
    for (const f of files) {
      let size = f.size;
      if (
        f.state === "open" &&
        (f.collection === "ApiCalls" || f.collection === "ServerHealth")
      ) {
        const activeSeg = this.active[f.collection];
        if (activeSeg && activeSeg.openPath === f.filePath) {
          size = Math.max(size, activeSeg.bytes);
          seenOpenPaths.add(f.filePath);
        }
      }
      total += size;
      if (f.collection === "ApiCalls") apiCalls += size;
      else if (f.collection === "ServerHealth") health += size;
    }
    for (const col of ["ApiCalls", "ServerHealth"] as const) {
      const seg = this.active[col];
      if (seg !== null && !seenOpenPaths.has(seg.openPath)) {
        total += seg.bytes;
        if (col === "ApiCalls") apiCalls += seg.bytes;
        else health += seg.bytes;
      }
    }
    this.estimatedTotalBytes = total;
    this.estimatedApiCallsBytes = apiCalls;
    this.estimatedHealthBytes = health;
    return files;
  }

  private openSegment(
    collection: TelemetryCollection,
    nowMs: number
  ): ActiveSegment {
    const seq = this.nextSeq++;
    const dt = utcDateString(nowMs);
    const openName = formatSegmentFilename({
      state: "open",
      collection,
      dt,
      bootId: this.bootId,
      seq,
    });
    const closedName = openName.replace(/^open--/, "closed--");
    const openPath = join(this.sourceDir, openName);
    const closedPath = join(this.sourceDir, closedName);
    const stream = createWriteStream(openPath, { flags: "a" });
    const seg: ActiveSegment = {
      collection,
      openPath,
      closedPath,
      dt,
      rotateAtMs: nextSegmentBoundaryMs(nowMs, this.segmentIntervalMs),
      stream,
      bytes: 0,
      errored: false,
    };
    stream.on("error", (err) => {
      seg.errored = true;
      this.logRateLimited(`WriteStream error on ${openName}`, err);
      if (this.active[collection] === seg) {
        this.active[collection] = null;
      }
      stream.destroy();
    });
    this.active[collection] = seg;
    return seg;
  }

  private rotateSegment(collection: TelemetryCollection): Promise<void> {
    const seg = this.active[collection];
    if (seg === null) {
      return Promise.resolve();
    }
    this.active[collection] = null;
    const closePromise = (async () => {
      try {
        if (!seg.errored) {
          await endStream(seg.stream);
          const handle = await open(seg.openPath, "r");
          try {
            await handle.sync();
          } finally {
            await handle.close();
          }
          await rename(seg.openPath, seg.closedPath);
          await fsyncDir(this.sourceDir).catch(() => {});
          this.onSegmentClosed?.();
        }
      } catch (err) {
        this.logRateLimited(`Failed to close segment ${seg.openPath}`, err);
      }
    })();
    this.pendingCloses.add(closePromise);
    void closePromise.finally(() => {
      this.pendingCloses.delete(closePromise);
    });
    return closePromise;
  }

  private isOverBudgetFor(
    collection: TelemetryCollection,
    incomingBytes: number
  ): boolean {
    if (this.estimatedTotalBytes + incomingBytes > this.maxSpoolBytes) {
      return true;
    }
    if (collection === "ApiCalls") {
      const apiCallsLimit =
        this.maxSpoolBytes -
        Math.max(this.healthReserveBytes, this.estimatedHealthBytes);
      return this.estimatedApiCallsBytes + incomingBytes > apiCallsLimit;
    }
    return false;
  }

  private enforceBudget(
    collection: TelemetryCollection,
    incomingBytes: number
  ): Promise<boolean> {
    const run = this.budgetQueue.then(() =>
      this.enforceBudgetImpl(collection, incomingBytes)
    );
    this.budgetQueue = run.then(
      () => undefined,
      () => undefined
    );
    return run;
  }

  private async enforceBudgetImpl(
    collection: TelemetryCollection,
    incomingBytes: number
  ): Promise<boolean> {
    const files = await this.reconcileEstimatedBytes();
    const sortOldest = (a: ScannedFile, b: ScannedFile) => {
      if (a.dt !== b.dt) return a.dt < b.dt ? -1 : 1;
      if (a.mtimeMs !== b.mtimeMs) return a.mtimeMs - b.mtimeMs;
      return a.fileName < b.fileName ? -1 : a.fileName > b.fileName ? 1 : 0;
    };

    const evictableApi = files
      .filter((f) => f.collection === "ApiCalls" && f.state !== "open")
      .sort((a, b) => {
        if (a.state !== b.state) return a.state === "closed" ? -1 : 1;
        return sortOldest(a, b);
      });
    const evictableOther = files
      .filter((f) => f.collection === "other" && f.state === "quarantine")
      .sort(sortOldest);
    const evictableHealth = files
      .filter((f) => f.collection === "ServerHealth" && f.state !== "open")
      .sort((a, b) => {
        if (a.state !== b.state) return a.state === "closed" ? -1 : 1;
        return sortOldest(a, b);
      });

    const evictFile = async (f: ScannedFile) => {
      const lines = await countLinesInFile(f.filePath);
      try {
        await unlink(f.filePath);
      } catch (err) {
        if (errorCode(err) !== "ENOENT") throw err;
      }
      this.droppedRows += lines;
      this.estimatedTotalBytes = Math.max(0, this.estimatedTotalBytes - f.size);
      if (f.collection === "ApiCalls") {
        this.estimatedApiCallsBytes = Math.max(
          0,
          this.estimatedApiCallsBytes - f.size
        );
      } else if (f.collection === "ServerHealth") {
        this.estimatedHealthBytes = Math.max(
          0,
          this.estimatedHealthBytes - f.size
        );
      }
      this.logRateLimited(
        `Spool over budget; evicted ${f.fileName} (${lines} rows, ${f.size} B)`
      );
    };

    for (const f of [...evictableApi, ...evictableOther]) {
      if (!this.isOverBudgetFor(collection, incomingBytes)) {
        return true;
      }
      await evictFile(f);
    }

    if (collection === "ServerHealth") {
      for (const f of evictableHealth) {
        if (!this.isOverBudgetFor(collection, incomingBytes)) {
          return true;
        }
        await evictFile(f);
      }
    }

    return !this.isOverBudgetFor(collection, incomingBytes);
  }

  /**
   * Appends `row` as one JSON line to `collection`'s spool segment.
   * Never throws into the caller. Returns `true` if queued to the WriteStream,
   * or `false` if dropped / rejected.
   */
  async writeRow(
    collection: TelemetryCollection,
    row: object,
    nowMs: number = this.now()
  ): Promise<boolean> {
    if (!this.initialized || this.closed) {
      return false;
    }
    try {
      const line = `${JSON.stringify(row)}\n`;
      const byteLen = Buffer.byteLength(line, "utf8");

      const current = this.active[collection];
      if (
        current !== null &&
        (nowMs >= current.rotateAtMs ||
          (current.bytes > 0 && current.bytes + byteLen > this.maxSegmentBytes))
      ) {
        void this.rotateSegment(collection);
      }

      if (this.isOverBudgetFor(collection, byteLen)) {
        if (collection === "ApiCalls" && nowMs < this.fullUntilMs) {
          this.droppedRows++;
          this.logRateLimited("Spool full; dropping ApiCalls row");
          return false;
        }
        const hasRoom = await this.enforceBudget(collection, byteLen);
        if (!hasRoom && collection === "ApiCalls") {
          this.fullUntilMs = nowMs + this.fullSpoolBackoffMs;
          this.droppedRows++;
          this.logRateLimited(
            "Spool full after eviction; dropping ApiCalls row"
          );
          return false;
        }
        if (hasRoom) {
          this.fullUntilMs = 0;
        }
      }

      if (!this.initialized || this.closed) {
        return false;
      }

      let seg = this.active[collection];
      if (seg === null || seg.errored) {
        seg = this.openSegment(collection, nowMs);
      }

      if (seg.stream.writableLength >= this.writeBufferCapBytes) {
        if (collection === "ApiCalls") {
          this.droppedRows++;
        }
        this.logRateLimited(
          `WriteStream buffer exceeded ${this.writeBufferCapBytes} B; dropping ${collection} row`
        );
        return false;
      }

      seg.stream.write(line);
      seg.bytes += byteLen;
      this.estimatedTotalBytes += byteLen;
      if (collection === "ApiCalls") {
        this.estimatedApiCallsBytes += byteLen;
      } else {
        this.estimatedHealthBytes += byteLen;
      }
      return true;
    } catch (err) {
      if (collection === "ApiCalls") {
        this.droppedRows++;
      }
      this.logRateLimited(`Failed to spool ${collection} row`, err);
      return false;
    }
  }

  /** Closes any active segments whose UTC-hour interval has elapsed. */
  async rotateExpired(nowMs: number = this.now()): Promise<void> {
    const rotations: Promise<void>[] = [];
    for (const col of ["ApiCalls", "ServerHealth"] as const) {
      const seg = this.active[col];
      if (seg !== null && nowMs >= seg.rotateAtMs) {
        rotations.push(this.rotateSegment(col));
      }
    }
    if (rotations.length > 0) {
      await Promise.allSettled(rotations);
    }
  }

  /** Recovers orphaned `open--*` segments from dead boots. */
  async recoverOrphans(nowMs: number = this.now()): Promise<void> {
    await recoverOrphanedSegments({
      sourceDir: this.sourceDir,
      ownBootId: this.bootId,
      nowMs,
      leaseStaleAgeMs: this.leaseStaleAgeMs,
    });
  }

  /** Returns current spool gauges (and reconciles estimated bytes). */
  async getHealthGauges(
    nowMs: number = this.now()
  ): Promise<SpoolHealthGauges> {
    try {
      const files = await this.reconcileEstimatedBytes();
      if (!this.isOverBudgetFor("ApiCalls", 1)) {
        this.fullUntilMs = 0;
      }
      let spoolSegments = 0;
      let oldestMtime = Infinity;
      for (const f of files) {
        if (f.state === "closed") {
          spoolSegments++;
          if (f.mtimeMs < oldestMtime) {
            oldestMtime = f.mtimeMs;
          }
        }
      }
      const oldestPendingAgeSec =
        spoolSegments === 0 || !Number.isFinite(oldestMtime)
          ? 0
          : Math.max(0, Math.floor((nowMs - oldestMtime) / 1000));
      return {
        spoolBytes: this.estimatedTotalBytes,
        spoolSegments,
        oldestPendingAgeSec,
      };
    } catch {
      return {
        spoolBytes: this.estimatedTotalBytes,
        spoolSegments: 0,
        oldestPendingAgeSec: 0,
      };
    }
  }

  takeDroppedRows(): number {
    const count = this.droppedRows;
    this.droppedRows = 0;
    return count;
  }

  restoreDroppedRows(count: number): void {
    this.droppedRows += count;
  }

  /** Closes and fsyncs all active segments, leaving `closed--*` files. */
  async closeAllActive(): Promise<void> {
    this.closed = true;
    await Promise.allSettled([
      this.rotateSegment("ApiCalls"),
      this.rotateSegment("ServerHealth"),
      ...this.pendingCloses,
    ]);
  }

  /** Stops the lease refresh timer and removes this boot's lease file. */
  async removeOwnLease(): Promise<void> {
    if (this.leaseTimer !== null) {
      clearInterval(this.leaseTimer);
      this.leaseTimer = null;
    }
    const leasePath = join(this.sourceDir, leaseFilename(this.bootId));
    await unlink(leasePath).catch(() => {});
  }
}
