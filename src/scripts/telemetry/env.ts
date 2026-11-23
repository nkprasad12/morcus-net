import { readFileSync } from "node:fs";
import {
  parseTelemetryStorageUri,
  sanitizeUriCredentials,
  type S3Config,
} from "@/common/s3";

export const DEFAULT_ENV_TELEMETRY_PATH = ".env.telemetry";

/**
 * Parses a simple `.env` file (`KEY=VALUE` lines, ignoring comments and blanks).
 */
export function parseDotenvContent(content: string): Record<string, string> {
  const out: Record<string, string> = {};
  for (const rawLine of content.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (line.length === 0 || line.startsWith("#")) {
      continue;
    }
    const eqIdx = line.indexOf("=");
    if (eqIdx <= 0) {
      continue;
    }
    const key = line.slice(0, eqIdx).trim();
    let val = line.slice(eqIdx + 1).trim();
    if (
      (val.startsWith('"') && val.endsWith('"') && val.length >= 2) ||
      (val.startsWith("'") && val.endsWith("'") && val.length >= 2)
    ) {
      val = val.slice(1, -1);
    }
    out[key] = val;
  }
  return out;
}

/**
 * Reads a telemetry credential variable (`TELEMETRY_READ_URI` or
 * `TELEMETRY_WRITE_URI`) from `.env.telemetry` (never from root `.env`).
 */
export function loadTelemetryUriVar(
  varName: "TELEMETRY_READ_URI" | "TELEMETRY_WRITE_URI",
  options: {
    readonly envTelemetryPath?: string;
    readonly fallbackEnv?: Readonly<Record<string, string | undefined>>;
  } = {}
): S3Config {
  const envPath = options.envTelemetryPath ?? DEFAULT_ENV_TELEMETRY_PATH;
  let fromFile: Record<string, string> = {};
  try {
    fromFile = parseDotenvContent(readFileSync(envPath, "utf8"));
  } catch (err) {
    const code =
      typeof err === "object" && err !== null && "code" in err
        ? String(err.code)
        : undefined;
    if (code !== "ENOENT") {
      throw err;
    }
  }

  const raw =
    fromFile[varName]?.trim() || options.fallbackEnv?.[varName]?.trim() || "";
  if (raw.length === 0) {
    throw new Error(
      `${varName} is not set. Add it to ${envPath} (see src/devops/.env.telemetry.template).`
    );
  }
  try {
    const config = parseTelemetryStorageUri(raw);
    if (config === null) {
      throw new Error(`${varName} is empty.`);
    }
    return config;
  } catch (err) {
    const msg = sanitizeUriCredentials(
      err instanceof Error ? err.message : String(err)
    );
    throw new Error(`Failed to parse ${varName} from ${envPath}: ${msg}`);
  }
}
