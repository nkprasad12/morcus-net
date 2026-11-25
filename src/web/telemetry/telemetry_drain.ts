/* istanbul ignore file */

import { readdir } from "node:fs/promises";
import { join } from "node:path";
import {
  parseTelemetryStorageUri,
  sanitizeUriCredentials,
  S3Client,
  type S3Config,
} from "@/common/s3";
import {
  DEFAULT_SPOOL_DIR,
  parseSegmentFilename,
  QUARANTINE_DIR_NAME,
  recoverOrphanedSegments,
  validateTelemetrySource,
} from "@/web/telemetry/spool";
import { TelemetryUploader } from "@/web/telemetry/uploader";

export interface DrainOptions {
  readonly spoolRoot: string;
  readonly storageUri?: string;
  readonly force: boolean;
}

export interface DrainResult {
  readonly sourcesProcessed: number;
  readonly remainingFiles: string[];
}

function errorCode(err: unknown): string | undefined {
  return typeof err === "object" && err !== null && "code" in err
    ? String(err.code)
    : undefined;
}

async function readDirOrEmpty(dir: string): Promise<string[]> {
  try {
    return await readdir(dir);
  } catch (err) {
    if (errorCode(err) === "ENOENT") {
      return [];
    }
    throw err;
  }
}

async function listRemainingTelemetryFiles(
  sourceDir: string
): Promise<string[]> {
  const remaining: string[] = [];
  const entries = await readDirOrEmpty(sourceDir);
  for (const name of entries) {
    if (name === QUARANTINE_DIR_NAME) {
      const qEntries = await readDirOrEmpty(
        join(sourceDir, QUARANTINE_DIR_NAME)
      ).catch(() => []);
      for (const qName of qEntries) {
        if (!qName.startsWith(".")) {
          remaining.push(join(sourceDir, QUARANTINE_DIR_NAME, qName));
        }
      }
      continue;
    }
    if (parseSegmentFilename(name) !== null) {
      remaining.push(join(sourceDir, name));
    }
  }
  return remaining;
}

/**
 * Drains all pending telemetry segments across every source subdirectory in
 * `options.spoolRoot`. Returns any remaining segment or quarantined files so
 * the CLI can exit non-zero if anything was left behind.
 */
export async function drainTelemetrySpool(
  options: DrainOptions
): Promise<DrainResult> {
  let rootEntries;
  try {
    rootEntries = await readdir(options.spoolRoot, { withFileTypes: true });
  } catch (err) {
    if (errorCode(err) === "ENOENT") {
      console.log(
        `[telemetry-drain] Spool directory ${options.spoolRoot} does not exist; nothing to drain.`
      );
      return { sourcesProcessed: 0, remainingFiles: [] };
    }
    throw err;
  }

  const sourceDirs: string[] = [];
  for (const entry of rootEntries) {
    if (!entry.isDirectory() || entry.name.startsWith(".")) {
      continue;
    }
    try {
      sourceDirs.push(validateTelemetrySource(entry.name));
    } catch (err) {
      console.warn(
        `[telemetry-drain] Skipping unrecognized spool subdirectory '${
          entry.name
        }': ${err instanceof Error ? err.message : String(err)}`
      );
    }
  }
  sourceDirs.sort();

  const s3Config: S3Config | null = parseTelemetryStorageUri(
    options.storageUri
  );
  if (s3Config === null) {
    const remaining: string[] = [];
    for (const source of sourceDirs) {
      remaining.push(
        ...(await listRemainingTelemetryFiles(join(options.spoolRoot, source)))
      );
    }
    if (remaining.length > 0) {
      throw new Error(
        `TELEMETRY_STORAGE_URI is unset, but ${remaining.length} pending spool file(s) remain.`
      );
    }
    console.log(
      "[telemetry-drain] TELEMETRY_STORAGE_URI is unset and spool is empty."
    );
    return { sourcesProcessed: sourceDirs.length, remainingFiles: [] };
  }

  const s3 = new S3Client(s3Config);
  const remainingFiles: string[] = [];

  for (const source of sourceDirs) {
    const sourceDir = join(options.spoolRoot, source);
    const uploader = new TelemetryUploader({
      s3,
      source,
      sourceDir,
      recoverOrphans: async () => {
        await recoverOrphanedSegments({
          sourceDir,
          forceAll: options.force,
        });
      },
    });
    await uploader.runPass({ ignoreBackoff: true });
    const left = await listRemainingTelemetryFiles(sourceDir);
    if (left.length > 0) {
      console.error(
        `[telemetry-drain] ${
          left.length
        } file(s) still remaining for source '${source}': ${left.join(", ")}`
      );
      remainingFiles.push(...left);
    } else {
      console.log(`[telemetry-drain] Drained source '${source}'.`);
    }
  }

  return {
    sourcesProcessed: sourceDirs.length,
    remainingFiles,
  };
}

function parseDrainArgs(argv: readonly string[]): DrainOptions {
  let spoolRoot = process.env.TELEMETRY_SPOOL_DIR || DEFAULT_SPOOL_DIR;
  let force = false;
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === "--force") {
      force = true;
    } else if (arg === "--spool-dir" && i + 1 < argv.length) {
      spoolRoot = argv[i + 1];
      i++;
    }
  }
  return {
    spoolRoot,
    storageUri: process.env.TELEMETRY_STORAGE_URI,
    force,
  };
}

if (require.main === module) {
  drainTelemetrySpool(parseDrainArgs(process.argv.slice(2)))
    .then((result) => {
      if (result.remainingFiles.length > 0) {
        console.error(
          `[telemetry-drain] Exiting with error: ${result.remainingFiles.length} file(s) left un-uploaded.`
        );
        process.exitCode = 1;
        return;
      }
      console.log(
        `[telemetry-drain] Complete (${result.sourcesProcessed} source(s) checked).`
      );
      process.exitCode = 0;
    })
    .catch((err: unknown) => {
      const msg = sanitizeUriCredentials(
        err instanceof Error ? err.message : String(err)
      );
      console.error(`[telemetry-drain] Fatal error: ${msg}`);
      process.exitCode = 1;
    });
}
