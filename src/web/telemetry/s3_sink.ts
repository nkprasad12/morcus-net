import { getCommitId } from "@/common/commit_id";
import { sanitizeUriCredentials, S3Client, type S3Config } from "@/common/s3";
import { PROCESS_BOOT_ID } from "@/web/telemetry/boot_id";
import {
  DEFAULT_SPOOL_DIR,
  DEFAULT_SPOOL_MAX_MB,
  TelemetrySpool,
  type TelemetrySpoolOptions,
} from "@/web/telemetry/spool";
import type {
  ApiCallData,
  ApiCallEvent,
  TelemetryLogger,
  TelemetryWriteOptions,
} from "@/web/telemetry/telemetry";
import { TrafficCounterAccumulator } from "@/web/telemetry/traffic_counters";
import {
  TelemetryUploader,
  type TelemetryUploaderOptions,
} from "@/web/telemetry/uploader";

export const DEFAULT_TEARDOWN_UPLOAD_TIMEOUT_MS = 20_000;
const ORPHAN_STARTUP_DELAY_MS = 35_000;
const PERIODIC_MAINTENANCE_MS = 30_000;

export interface S3TelemetrySinkOptions {
  readonly s3Config: S3Config;
  readonly source: string;
  readonly bootId?: string;
  readonly spoolRoot?: string;
  readonly maxSpoolMb?: number;
  readonly requireMount?: boolean;
  readonly mountInfoPath?: string;
  readonly teardownUploadTimeoutMs?: number;
  readonly startupOrphanDelayMs?: number;
  readonly maintenanceIntervalMs?: number;
  readonly disableBackgroundTimers?: boolean;
  readonly spoolOptions?: Partial<TelemetrySpoolOptions>;
  readonly uploaderOptions?: Partial<TelemetryUploaderOptions>;
}

/**
 * `TelemetryLogger` backed by a local per-source JSONL spool and a background
 * S3/R2 uploader.
 */
export class S3TelemetrySink implements TelemetryLogger {
  static async create(
    options: S3TelemetrySinkOptions
  ): Promise<S3TelemetrySink> {
    const sink = new S3TelemetrySink(options);
    await sink.init();
    return sink;
  }

  readonly source: string;
  readonly bootId: string;
  private readonly spool: TelemetrySpool;
  private readonly uploader: TelemetryUploader;
  private readonly traffic = new TrafficCounterAccumulator();
  private readonly teardownUploadTimeoutMs: number;
  private readonly startupOrphanDelayMs: number;
  private readonly maintenanceIntervalMs: number;
  private readonly disableBackgroundTimers: boolean;

  private startupOrphanTimer: ReturnType<typeof setTimeout> | null = null;
  private maintenanceTimer: ReturnType<typeof setInterval> | null = null;
  private tornDown = false;

  private constructor(options: S3TelemetrySinkOptions) {
    this.source = options.source;
    this.bootId = options.bootId ?? PROCESS_BOOT_ID;
    this.teardownUploadTimeoutMs =
      options.teardownUploadTimeoutMs ?? DEFAULT_TEARDOWN_UPLOAD_TIMEOUT_MS;
    this.startupOrphanDelayMs =
      options.startupOrphanDelayMs ?? ORPHAN_STARTUP_DELAY_MS;
    this.maintenanceIntervalMs =
      options.maintenanceIntervalMs ?? PERIODIC_MAINTENANCE_MS;
    this.disableBackgroundTimers = options.disableBackgroundTimers ?? false;

    const maxSpoolBytes =
      (options.maxSpoolMb ?? DEFAULT_SPOOL_MAX_MB) * 1024 * 1024;
    this.spool = new TelemetrySpool({
      spoolRoot: options.spoolRoot ?? DEFAULT_SPOOL_DIR,
      source: this.source,
      bootId: this.bootId,
      maxSpoolBytes,
      requireMount: options.requireMount,
      mountInfoPath: options.mountInfoPath,
      onSegmentClosed: () => {
        if (!this.tornDown) {
          void this.uploader
            .runPass()
            .catch(this.logBackgroundError("Segment-close upload failed"));
        }
      },
      ...options.spoolOptions,
    });
    const s3 = new S3Client(options.s3Config);
    this.uploader = new TelemetryUploader({
      s3,
      source: this.spool.source,
      sourceDir: this.spool.sourceDir,
      quarantineDir: this.spool.quarantineDir,
      recoverOrphans: () => this.spool.recoverOrphans(),
      ...options.uploaderOptions,
    });
  }

  private logBackgroundError(context: string): (err: unknown) => void {
    return (err: unknown) => {
      const msg = sanitizeUriCredentials(
        err instanceof Error ? err.message : String(err)
      );
      console.error(`[S3TelemetrySink:${this.source}] ${context}: ${msg}`);
    };
  }

  private async init(): Promise<void> {
    await this.spool.init();
    if (!this.disableBackgroundTimers) {
      // Kick off an initial pass to recover already-stale orphans and upload
      // any closed segments left by a previous boot.
      setImmediate(() => {
        if (!this.tornDown) {
          void this.uploader
            .runPass()
            .catch(this.logBackgroundError("Initial upload pass failed"));
        }
      });
      // Fast restarts after OOM / SIGKILL can leave a dead boot's lease
      // briefly younger than 30s at t=0; check again at ~35s.
      this.startupOrphanTimer = setTimeout(() => {
        if (!this.tornDown) {
          void this.uploader
            .runPass()
            .catch(this.logBackgroundError("Startup orphan pass failed"));
        }
      }, this.startupOrphanDelayMs);
      this.startupOrphanTimer.unref();

      this.maintenanceTimer = setInterval(() => {
        if (!this.tornDown) {
          void this.runMaintenanceTick().catch(
            this.logBackgroundError("Maintenance tick failed")
          );
        }
      }, this.maintenanceIntervalMs);
      this.maintenanceTimer.unref();
    }
    console.log(
      `Initialized S3TelemetrySink (source=${this.spool.source}, spool=${this.spool.sourceDir})`
    );
  }

  private async runMaintenanceTick(): Promise<void> {
    await this.spool.rotateExpired();
    await this.uploader.runPass();
  }

  async logApiCall(
    data: Readonly<ApiCallData>,
    options?: TelemetryWriteOptions
  ): Promise<void> {
    // Intentionally drop late calls after teardown(): flushAndTeardownTelemetry
    // already wrote the final ServerHealth row before calling teardown().
    if (this.tornDown) return;
    if (!this.traffic.record(data)) {
      return;
    }
    const build = getCommitId();
    const event: ApiCallEvent = {
      ...data,
      timestamp: options?.timestamp ?? Date.now(),
      source: this.spool.source,
      ...(build !== undefined ? { build } : {}),
    };
    await this.spool.writeRow("ApiCalls", event, event.timestamp);
  }

  async logServerHealth(
    data: NodeJS.MemoryUsage,
    options?: TelemetryWriteOptions
  ): Promise<void> {
    // Intentionally drop late calls after teardown(): see logApiCall above.
    if (this.tornDown) return;
    const nowMs = options?.timestamp ?? Date.now();
    const { snapshot, raw } = this.traffic.takeWindow();
    const uploaderDelta = this.uploader.takeCounters();
    const droppedRows = this.spool.takeDroppedRows();
    const gauges = await this.spool.getHealthGauges(nowMs);
    const build = getCommitId();
    const row = {
      ...data,
      ...snapshot,
      bootId: this.bootId,
      ...(build !== undefined ? { build } : {}),
      ...gauges,
      uploadFailures: uploaderDelta.uploadFailures,
      droppedRows,
      corruptLines: uploaderDelta.corruptLines,
      timestamp: nowMs,
      source: this.spool.source,
    };
    const written = await this.spool.writeRow("ServerHealth", row, nowMs);
    if (!written) {
      this.traffic.restore(raw);
      this.uploader.restoreCounters(uploaderDelta);
      this.spool.restoreDroppedRows(droppedRows);
    }
    await this.spool.rotateExpired(nowMs);
  }

  /** Exposed for unit tests to trigger an upload pass deterministically. */
  async flushUploadsForTest(): Promise<void> {
    await this.spool.rotateExpired();
    await this.uploader.runPass({ ignoreBackoff: true });
  }

  async teardown(): Promise<void> {
    if (this.tornDown) return;
    this.tornDown = true;
    if (this.startupOrphanTimer !== null) {
      clearTimeout(this.startupOrphanTimer);
      this.startupOrphanTimer = null;
    }
    if (this.maintenanceTimer !== null) {
      clearInterval(this.maintenanceTimer);
      this.maintenanceTimer = null;
    }
    try {
      await this.spool.closeAllActive();
      await this.uploader.runPassWithTimeout(this.teardownUploadTimeoutMs);
    } finally {
      await this.spool.removeOwnLease();
      console.log("Closed S3TelemetrySink");
    }
  }
}
