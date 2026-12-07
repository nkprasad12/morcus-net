import type http from "node:http";
import { parseTelemetryStorageUri, sanitizeUriCredentials } from "@/common/s3";
import { getFormattedMemoryUsage } from "@/common/misc_utils";
import { S3TelemetrySink } from "@/web/telemetry/s3_sink";
import { DEFAULT_SPOOL_MAX_MB } from "@/web/telemetry/spool";
import { TelemetryLogger } from "@/web/telemetry/telemetry";

const S3_TEARDOWN_TIMEOUT_MS = 22_000;

export interface ServerTelemetryConfig {
  readonly source: string;
  readonly consoleTelemetry?: boolean;
  readonly storageUri?: string;
  readonly spoolMaxMbRaw?: string;
  readonly spoolRoot?: string;
  readonly requireMount?: boolean;
  readonly mountInfoPath?: string;
  readonly log?: (msg: string) => void;
}

/** Telemetry is best-effort: a failed write is logged, never fatal. */
export function logTelemetryError(err: unknown): void {
  const raw = err instanceof Error ? err.message : String(err);
  console.error("[start_server] Telemetry error:", sanitizeUriCredentials(raw));
}

function runWithTimeout(
  promise: Promise<void>,
  timeoutMs: number,
  label: string
): Promise<void> {
  let timer: ReturnType<typeof setTimeout> | undefined = undefined;
  const timeoutPromise = new Promise<void>((_, reject) => {
    timer = setTimeout(() => {
      reject(new Error(`${label} timed out after ${timeoutMs}ms`));
    }, timeoutMs);
    timer.unref();
  });
  return Promise.race([promise, timeoutPromise]).finally(() => {
    if (timer !== undefined) {
      clearTimeout(timer);
    }
  });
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
 * - `CONSOLE_TELEMETRY=yes` logs to console and disables S3 uploads.
 * - Otherwise initializes `S3TelemetrySink` when `TELEMETRY_STORAGE_URI` is set.
 * - Configuration, mount, or startup errors are logged loudly (with URI
 *   credentials redacted) and disable telemetry without crashing HTTP serving.
 */
export async function createServerTelemetryLogger(
  config: ServerTelemetryConfig
): Promise<TelemetryLogger> {
  const log =
    config.log ?? ((msg: string) => console.log(`[start_server] ${msg}`));
  const consoleTelemetry = config.consoleTelemetry ?? false;
  const storageUri = config.storageUri?.trim() ?? "";

  if (consoleTelemetry) {
    if (storageUri.length === 0) {
      log("No telemetry URI set. Logging to console.");
    } else {
      log("Logging telemetry to console due to `CONSOLE_TELEMETRY`.");
    }
    return TelemetryLogger.ConsoleLogger;
  }

  if (storageUri.length === 0) {
    log("`TELEMETRY_STORAGE_URI` not set. Telemetry disabled.");
    return TelemetryLogger.NoOp;
  }

  try {
    const s3Config = parseTelemetryStorageUri(storageUri);
    if (s3Config === null) {
      return TelemetryLogger.NoOp;
    }
    const maxSpoolMb = parseSpoolMaxMb(config.spoolMaxMbRaw, log);
    return await S3TelemetrySink.create({
      s3Config,
      source: config.source,
      maxSpoolMb,
      spoolRoot: config.spoolRoot,
      requireMount: config.requireMount,
      mountInfoPath: config.mountInfoPath,
    });
  } catch (err) {
    logTelemetryError(err);
    return TelemetryLogger.NoOp;
  }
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
  telemetryPromise: Promise<TelemetryLogger>,
  teardownTimeoutMs: number = S3_TEARDOWN_TIMEOUT_MS
): Promise<void> {
  await new Promise<void>((resolve) => setImmediate(resolve));
  const logger = await telemetryPromise;
  await logger
    .logServerHealth(getFormattedMemoryUsage())
    .catch(logTelemetryError);
  await runWithTimeout(
    logger.teardown(),
    teardownTimeoutMs,
    "telemetry teardown"
  ).catch(logTelemetryError);
}
