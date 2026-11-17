import type http from "node:http";
import { parseTelemetryStorageUri, sanitizeUriCredentials } from "@/common/s3";
import { getFormattedMemoryUsage } from "@/common/misc_utils";
import { MongoLogger } from "@/web/telemetry/mongo_logger";
import { S3TelemetrySink } from "@/web/telemetry/s3_sink";
import { DEFAULT_SPOOL_MAX_MB } from "@/web/telemetry/spool";
import { TeeLogger, type TeeBackend } from "@/web/telemetry/tee_logger";
import { TelemetryLogger } from "@/web/telemetry/telemetry";

const MONGO_TEARDOWN_TIMEOUT_MS = 5_000;
const S3_TEARDOWN_TIMEOUT_MS = 22_000;

export interface ServerTelemetryConfig {
  readonly source: string;
  readonly consoleTelemetry?: boolean;
  readonly mongodbUri?: string;
  readonly storageUri?: string;
  readonly spoolMaxMbRaw?: string;
  readonly spoolRoot?: string;
  readonly requireMount?: boolean;
  readonly mountInfoPath?: string;
  readonly log?: (msg: string) => void;
  readonly createMongo?: (
    uri: string,
    source: string
  ) => Promise<TelemetryLogger>;
}

/** Telemetry is best-effort: a failed write is logged, never fatal. */
export function logTelemetryError(err: unknown): void {
  const raw = err instanceof Error ? err.message : String(err);
  console.error("[start_server] Telemetry error:", sanitizeUriCredentials(raw));
}

function parseSpoolMaxMb(
  raw: string | undefined,
  log: (msg: string) => void
): number {
  const trimmed = raw?.trim() ?? "";
  if (trimmed.length === 0) {
    return DEFAULT_SPOOL_MAX_MB;
  }
  const parsed = Number(trimmed);
  if (!Number.isInteger(parsed) || parsed < 16) {
    log(
      `Invalid TELEMETRY_SPOOL_MAX_MB='${trimmed}' (expected integer >= 16); falling back to ${DEFAULT_SPOOL_MAX_MB} MB.`
    );
    return DEFAULT_SPOOL_MAX_MB;
  }
  return parsed;
}

/**
 * Builds the active `TelemetryLogger` from server configuration.
 *
 * - `CONSOLE_TELEMETRY=yes` logs to console and disables both Mongo and S3.
 * - Otherwise initializes `MongoLogger` (if `MONGODB_URI` is set) and
 *   `S3TelemetrySink` (if `TELEMETRY_STORAGE_URI` is set), wrapping both in
 *   `TeeLogger` when both are active.
 * - Configuration, mount, or startup errors are logged loudly (with URI
 *   credentials redacted) and disable that sink without crashing HTTP serving.
 */
export async function createServerTelemetryLogger(
  config: ServerTelemetryConfig
): Promise<TelemetryLogger> {
  const log =
    config.log ?? ((msg: string) => console.log(`[start_server] ${msg}`));
  const consoleTelemetry = config.consoleTelemetry ?? false;
  const mongodbUri = config.mongodbUri?.trim() ?? "";
  const storageUri = config.storageUri?.trim() ?? "";

  if (consoleTelemetry) {
    if (mongodbUri.length === 0 && storageUri.length === 0) {
      log("No telemetry URI set. Logging to console.");
    } else {
      log("Logging telemetry to console due to `CONSOLE_TELEMETRY`.");
    }
    return TelemetryLogger.ConsoleLogger;
  }

  if (mongodbUri.length === 0 && storageUri.length === 0) {
    log(
      "Neither `MONGODB_URI` nor `TELEMETRY_STORAGE_URI` set. Telemetry disabled."
    );
    return TelemetryLogger.NoOp;
  }

  const backends: TeeBackend[] = [];

  if (mongodbUri.length > 0) {
    try {
      const mongo = await (
        config.createMongo ?? ((u, s) => MongoLogger.create(u, s))
      )(mongodbUri, config.source);
      backends.push({
        name: "mongo",
        logger: mongo,
        teardownTimeoutMs: MONGO_TEARDOWN_TIMEOUT_MS,
      });
    } catch (err) {
      logTelemetryError(err);
    }
  }

  if (storageUri.length > 0) {
    try {
      const s3Config = parseTelemetryStorageUri(storageUri);
      if (s3Config !== null) {
        const maxSpoolMb = parseSpoolMaxMb(config.spoolMaxMbRaw, log);
        const s3Sink = await S3TelemetrySink.create({
          s3Config,
          source: config.source,
          maxSpoolMb,
          spoolRoot: config.spoolRoot,
          requireMount: config.requireMount,
          mountInfoPath: config.mountInfoPath,
        });
        backends.push({
          name: "s3",
          logger: s3Sink,
          teardownTimeoutMs: S3_TEARDOWN_TIMEOUT_MS,
        });
      }
    } catch (err) {
      logTelemetryError(err);
    }
  }

  if (backends.length === 0) {
    return TelemetryLogger.NoOp;
  }
  // Always wrap in TeeLogger so teardownTimeoutMs bounds shutdown even for one backend.
  return new TeeLogger(backends);
}

/**
 * Creates an idempotent signal handler that closes `server` once (with the
 * existing 500 ms + 1500 ms open-connection force-close fallback).
 */
export function createGracefulShutdown(
  server: Pick<http.Server, "close" | "getConnections" | "closeAllConnections">,
  log: (msg: string) => void = (m) => console.log(`[start_server] ${m}`)
): (signal: string) => void {
  let shuttingDown = false;
  return (signal: string) => {
    if (shuttingDown) {
      log(
        `${signal} received while shutdown is already in progress; ignoring.`
      );
      return;
    }
    shuttingDown = true;
    log(`${signal} received, closing server.`);
    const forceCloseId = setTimeout(() => {
      server.getConnections((_, numConnections) => {
        log(`${numConnections} open connection(s) after 500 ms.`);
        if (numConnections > 0) {
          log("Forcibly closing open connections in 1500 ms.");
          setTimeout(() => server.closeAllConnections(), 1500).unref();
        }
      });
    }, 500);
    forceCloseId.unref();
    server.close(() => clearTimeout(forceCloseId));
  };
}

/**
 * Waits one event-loop turn for in-flight response `finish` telemetry to land,
 * emits one final `ServerHealth` row, and tears down the telemetry logger.
 */
export async function flushAndTeardownTelemetry(
  telemetryPromise: Promise<TelemetryLogger>
): Promise<void> {
  await new Promise<void>((resolve) => setImmediate(resolve));
  const logger = await telemetryPromise;
  await logger
    .logServerHealth(getFormattedMemoryUsage())
    .catch(logTelemetryError);
  await logger.teardown().catch(logTelemetryError);
}
