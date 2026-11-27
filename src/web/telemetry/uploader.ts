import { createHash } from "node:crypto";
import { createReadStream } from "node:fs";
import { mkdir, rename, unlink } from "node:fs/promises";
import { join } from "node:path";
import { createGzip } from "node:zlib";
import { sanitizeUriCredentials, S3Client, S3HttpError } from "@/common/s3";
import {
  listClosedSegments,
  QUARANTINE_DIR_NAME,
  type ClosedSegmentFile,
} from "@/web/telemetry/spool";

export const DEFAULT_BASE_RETRY_DELAY_MS = 30_000;
export const DEFAULT_MAX_RETRY_DELAY_MS = 30 * 60 * 1000;
export const RETRY_JITTER_FRACTION = 0.2;

export interface UploaderCounters {
  readonly uploadFailures: number;
  readonly corruptLines: number;
}

export interface CleanedSegment {
  readonly validRows: number;
  readonly corruptLines: number;
  readonly rawSha256: string;
  readonly gzBuffer: Buffer;
}

export interface TelemetryUploaderOptions {
  readonly s3: S3Client;
  readonly source: string;
  readonly sourceDir: string;
  readonly quarantineDir?: string;
  readonly recoverOrphans?: () => Promise<void>;
  readonly baseRetryDelayMs?: number;
  readonly maxRetryDelayMs?: number;
  readonly random?: () => number;
  readonly now?: () => number;
}

function errorCode(err: unknown): string | undefined {
  return typeof err === "object" && err !== null && "code" in err
    ? String(err.code)
    : undefined;
}

function errorMessage(err: unknown): string {
  const raw = err instanceof Error ? err.message : String(err);
  return sanitizeUriCredentials(raw);
}

/**
 * Streams a closed JSONL segment, drops any trailing unterminated fragment
 * after the final `\n` and any line containing NUL bytes or failing
 * `JSON.parse`, computes SHA-256 over the cleaned uncompressed JSONL, and
 * compresses at gzip level 6.
 */
export async function cleanAndGzipSegment(
  filePath: string
): Promise<CleanedSegment> {
  const sha256 = createHash("sha256");
  const gzip = createGzip({ level: 6 });
  const gzChunks: Buffer[] = [];
  gzip.on("data", (chunk: Buffer) => gzChunks.push(chunk));
  const gzFinished = new Promise<Buffer>((resolve, reject) => {
    gzip.on("end", () => resolve(Buffer.concat(gzChunks)));
    gzip.on("error", reject);
  });
  const waitDrain = () =>
    Promise.race([
      new Promise<void>((resolve) => gzip.once("drain", resolve)),
      gzFinished.then(() => undefined),
    ]);

  let validRows = 0;
  let corruptLines = 0;
  let pending: Buffer = Buffer.alloc(0);

  const processLine = async (lineBuf: Buffer) => {
    if (lineBuf.includes(0)) {
      corruptLines++;
      return;
    }
    const lineStr = lineBuf.toString("utf8");
    try {
      JSON.parse(lineStr);
    } catch {
      corruptLines++;
      return;
    }
    validRows++;
    const outBuf = Buffer.from(`${lineStr}\n`, "utf8");
    sha256.update(outBuf);
    if (!gzip.write(outBuf)) {
      await waitDrain();
    }
  };

  for await (const rawChunk of createReadStream(filePath)) {
    const chunk = Buffer.isBuffer(rawChunk) ? rawChunk : Buffer.from(rawChunk);
    let start = 0;
    for (;;) {
      const nlIdx = chunk.indexOf(10, start);
      if (nlIdx === -1) {
        pending = Buffer.concat([pending, chunk.subarray(start)]);
        break;
      }
      const lineBuf =
        pending.length > 0
          ? Buffer.concat([pending, chunk.subarray(start, nlIdx)])
          : chunk.subarray(start, nlIdx);
      pending = Buffer.alloc(0);
      await processLine(lineBuf);
      start = nlIdx + 1;
    }
  }

  // Drop anything after the final `\n` (cut-off line from a crash).
  if (pending.length > 0) {
    corruptLines++;
  }

  gzip.end();
  const gzBuffer = await gzFinished;
  return {
    validRows,
    corruptLines,
    rawSha256: sha256.digest("hex"),
    gzBuffer,
  };
}

export function segmentObjectKey(
  source: string,
  file: ClosedSegmentFile,
  hashSuffix?: string
): string {
  const { collection, dt, bootId, seq } = file.parsed;
  const suffix = hashSuffix ? `-${hashSuffix}` : "";
  return `raw/source=${source}/${collection}/dt=${dt}/${bootId}-${seq}${suffix}.jsonl.gz`;
}

/**
 * Uploads closed spool segments to S3/R2 oldest-first, handling validation,
 * `if-none-match: *` 412 deduplication/disambiguation, exponential backoff on
 * retryable errors, and quarantining on permanent 4xx errors.
 */
export class TelemetryUploader {
  private readonly s3: S3Client;
  private readonly source: string;
  private readonly sourceDir: string;
  private readonly quarantineDir: string;
  private readonly recoverOrphans?: () => Promise<void>;
  private readonly baseRetryDelayMs: number;
  private readonly maxRetryDelayMs: number;
  private readonly random: () => number;
  private readonly now: () => number;

  private consecutiveFailures = 0;
  private nextRetryAtMs = 0;
  private uploadFailures = 0;
  private corruptLines = 0;
  private inFlight: Promise<void> | null = null;
  private rerunRequested = false;
  private suppressRerun = false;

  constructor(options: TelemetryUploaderOptions) {
    this.s3 = options.s3;
    this.source = options.source;
    this.sourceDir = options.sourceDir;
    this.quarantineDir =
      options.quarantineDir ?? join(options.sourceDir, QUARANTINE_DIR_NAME);
    this.recoverOrphans = options.recoverOrphans;
    this.baseRetryDelayMs =
      options.baseRetryDelayMs ?? DEFAULT_BASE_RETRY_DELAY_MS;
    this.maxRetryDelayMs =
      options.maxRetryDelayMs ?? DEFAULT_MAX_RETRY_DELAY_MS;
    this.random = options.random ?? (() => Math.random());
    this.now = options.now ?? (() => Date.now());
  }

  takeCounters(): UploaderCounters {
    const out: UploaderCounters = {
      uploadFailures: this.uploadFailures,
      corruptLines: this.corruptLines,
    };
    this.uploadFailures = 0;
    this.corruptLines = 0;
    return out;
  }

  restoreCounters(counters: UploaderCounters): void {
    this.uploadFailures += counters.uploadFailures;
    this.corruptLines += counters.corruptLines;
  }

  private jitteredDelay(baseMs: number): number {
    const factor = 1 + (this.random() * 2 - 1) * RETRY_JITTER_FRACTION;
    return Math.max(0, Math.round(baseMs * factor));
  }

  private scheduleRetry(atMax: boolean): void {
    this.consecutiveFailures++;
    const rawDelay = atMax
      ? this.maxRetryDelayMs
      : Math.min(
          this.maxRetryDelayMs,
          this.baseRetryDelayMs * Math.pow(2, this.consecutiveFailures - 1)
        );
    this.nextRetryAtMs = this.now() + this.jitteredDelay(rawDelay);
  }

  private async putWith412Handling(
    file: ClosedSegmentFile,
    cleaned: CleanedSegment,
    timeoutMs?: number
  ): Promise<{ key: string; deduplicated: boolean }> {
    const baseKey = segmentObjectKey(this.source, file);
    const putOpts = {
      contentType: "application/gzip",
      ifNoneMatch: "*",
      metadata: { "raw-sha256": cleaned.rawSha256 },
      ...(timeoutMs !== undefined ? { timeoutMs } : {}),
    };
    try {
      await this.s3.putObject(baseKey, cleaned.gzBuffer, putOpts);
      return { key: baseKey, deduplicated: false };
    } catch (err) {
      if (!(err instanceof S3HttpError) || err.status !== 412) {
        throw err;
      }
      const head = await this.s3.headObject(baseKey, timeoutMs);
      if (head === null) {
        throw new Error(
          `S3 HEAD after 412 returned 404 for ${baseKey}; treating as retryable`
        );
      }
      if (head.metadata["raw-sha256"] === cleaned.rawSha256) {
        return { key: baseKey, deduplicated: true };
      }
      const altKey = segmentObjectKey(
        this.source,
        file,
        cleaned.rawSha256.slice(0, 8)
      );
      try {
        await this.s3.putObject(altKey, cleaned.gzBuffer, putOpts);
        return { key: altKey, deduplicated: false };
      } catch (altErr) {
        if (altErr instanceof S3HttpError && altErr.status === 412) {
          const altHead = await this.s3.headObject(altKey, timeoutMs);
          if (altHead?.metadata["raw-sha256"] === cleaned.rawSha256) {
            return { key: altKey, deduplicated: true };
          }
        }
        throw altErr;
      }
    }
  }

  private async uploadFile(
    file: ClosedSegmentFile,
    timeoutMs?: number
  ): Promise<"continue" | "stop"> {
    let cleaned: CleanedSegment;
    try {
      cleaned = await cleanAndGzipSegment(file.filePath);
    } catch (err) {
      if (errorCode(err) === "ENOENT") {
        // Segment was concurrently evicted or drained before streaming began.
        return "continue";
      }
      this.uploadFailures++;
      console.error(
        `[TelemetryUploader:${this.source}] Failed to read segment ${
          file.fileName
        }: ${errorMessage(err)}`
      );
      this.scheduleRetry(false);
      return "stop";
    }
    this.corruptLines += cleaned.corruptLines;
    if (cleaned.corruptLines > 0) {
      console.warn(
        `[TelemetryUploader:${this.source}] Dropped ${cleaned.corruptLines} corrupt line(s) from ${file.fileName}`
      );
    }
    if (cleaned.validRows === 0) {
      await unlink(file.filePath).catch(() => {});
      this.consecutiveFailures = 0;
      this.nextRetryAtMs = 0;
      return "continue";
    }

    try {
      const result = await this.putWith412Handling(file, cleaned, timeoutMs);
      await unlink(file.filePath).catch(() => {});
      const suffix = result.deduplicated ? " (412 identical skip)" : "";
      console.log(
        `[TelemetryUploader:${this.source}] Uploaded ${result.key} (${cleaned.validRows} rows, ${cleaned.gzBuffer.byteLength} B)${suffix}`
      );
      this.consecutiveFailures = 0;
      this.nextRetryAtMs = 0;
      return "continue";
    } catch (err) {
      this.uploadFailures++;
      if (err instanceof S3HttpError) {
        if (err.status === 401 || err.status === 403 || err.status === 404) {
          const reason =
            err.status === 404
              ? "Missing bucket/resource (404)"
              : `Auth error (${err.status})`;
          console.error(
            `[TelemetryUploader:${this.source}] ${reason} uploading ${
              file.fileName
            }; retrying at max delay: ${errorMessage(err)}`
          );
          this.scheduleRetry(true);
          return "stop";
        }
        if (err.status === 408 || err.status === 429 || err.status >= 500) {
          console.error(
            `[TelemetryUploader:${this.source}] Retryable HTTP ${
              err.status
            } uploading ${file.fileName}: ${errorMessage(err)}`
          );
          this.scheduleRetry(false);
          return "stop";
        }
        if (err.status >= 400 && err.status < 500) {
          console.error(
            `[TelemetryUploader:${this.source}] Permanent HTTP ${
              err.status
            } uploading ${file.fileName}; moving to quarantine: ${errorMessage(
              err
            )}`
          );
          try {
            await mkdir(this.quarantineDir, { recursive: true });
            await rename(
              file.filePath,
              join(this.quarantineDir, file.fileName)
            );
          } catch (mvErr) {
            if (errorCode(mvErr) !== "ENOENT") {
              console.error(
                `[TelemetryUploader:${this.source}] Failed to quarantine ${file.fileName}:`,
                mvErr
              );
            }
          }
          return "continue";
        }
      }
      console.error(
        `[TelemetryUploader:${this.source}] Network/upload error for ${
          file.fileName
        }: ${errorMessage(err)}`
      );
      this.scheduleRetry(false);
      return "stop";
    }
  }

  /**
   * Runs one upload pass (recovering orphans first if configured). Serialized
   * so only one file is uploaded at a time.
   */
  runPass(
    options: {
      readonly ignoreBackoff?: boolean;
      readonly deadlineMs?: number;
    } = {}
  ): Promise<void> {
    if (this.inFlight !== null) {
      if (!this.suppressRerun) {
        this.rerunRequested = true;
      }
      return this.inFlight;
    }
    this.inFlight = this.executePass(options).finally(() => {
      this.inFlight = null;
      if (
        this.rerunRequested &&
        !this.suppressRerun &&
        options.deadlineMs === undefined
      ) {
        this.rerunRequested = false;
        void this.runPass().catch((err: unknown) => {
          console.error(
            `[TelemetryUploader:${
              this.source
            }] Rerun pass failed: ${errorMessage(err)}`
          );
        });
      } else {
        this.rerunRequested = false;
      }
    });
    return this.inFlight;
  }

  private async executePass(options: {
    readonly ignoreBackoff?: boolean;
    readonly deadlineMs?: number;
  }): Promise<void> {
    try {
      if (this.recoverOrphans) {
        await this.recoverOrphans().catch((err: unknown) => {
          console.error(
            `[TelemetryUploader:${
              this.source
            }] Orphan recovery failed: ${errorMessage(err)}`
          );
        });
      }
      if (!options.ignoreBackoff && this.now() < this.nextRetryAtMs) {
        return;
      }
      let files: ClosedSegmentFile[];
      try {
        files = await listClosedSegments(this.sourceDir);
      } catch (err) {
        this.uploadFailures++;
        console.error(
          `[TelemetryUploader:${
            this.source
          }] Failed to list spool segments: ${errorMessage(err)}`
        );
        this.scheduleRetry(false);
        return;
      }
      for (const file of files) {
        let timeoutMs: number | undefined = undefined;
        if (options.deadlineMs !== undefined) {
          const remaining = options.deadlineMs - this.now();
          if (remaining <= 0) {
            break;
          }
          timeoutMs = remaining;
        }
        const action = await this.uploadFile(file, timeoutMs);
        if (action === "stop") {
          break;
        }
      }
    } catch (err) {
      console.error(
        `[TelemetryUploader:${this.source}] Upload pass failed: ${errorMessage(
          err
        )}`
      );
    }
  }

  /** Runs an upload pass bounded by `timeoutMs` (used during shutdown). */
  async runPassWithTimeout(timeoutMs: number): Promise<void> {
    const deadlineMs = this.now() + timeoutMs;
    let timer: ReturnType<typeof setTimeout> | undefined = undefined;
    const timeout = new Promise<void>((resolve) => {
      timer = setTimeout(resolve, timeoutMs);
      timer.unref();
    });
    const runFinal = async () => {
      this.suppressRerun = true;
      this.rerunRequested = false;
      while (this.inFlight !== null && this.now() < deadlineMs) {
        await this.inFlight.catch(() => {});
      }
      if (this.now() >= deadlineMs) {
        return;
      }
      await this.runPass({ ignoreBackoff: true, deadlineMs });
    };
    try {
      await Promise.race([runFinal(), timeout]);
    } finally {
      this.suppressRerun = false;
      if (timer !== undefined) {
        clearTimeout(timer);
      }
    }
  }
}
