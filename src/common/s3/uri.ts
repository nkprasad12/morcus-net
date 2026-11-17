export interface S3Config {
  readonly endpoint: string;
  readonly bucket: string;
  readonly accessKeyId: string;
  readonly secretAccessKey: string;
  readonly region: string;
}

/**
 * Strips embedded credentials (`user:pass@` or `user@`) from any URI in `text`
 * so secrets never appear in logs or error messages.
 */
export function sanitizeUriCredentials(text: string): string {
  return text.replace(/([a-z][a-z0-9+.-]*:\/\/)[^\s/?#]+@/gi, "$1<redacted>@");
}

/**
 * Parses `TELEMETRY_STORAGE_URI` (or `TELEMETRY_READ_URI` / `TELEMETRY_WRITE_URI`)
 * into an `S3Config`, or returns `null` when unset or blank.
 *
 * Expected format:
 *   `https://<accessKeyId>:<secretAccessKey>@<host>[:port]/<bucket>[?region=auto]`
 * (`http://` is also accepted for local S3 endpoints / tests.)
 *
 * Unlike the pruner's `parseBackupUri`, this rejects local paths, `none`, and
 * URIs without an explicit single-segment bucket name, and never echoes
 * credentials in thrown errors.
 */
export function parseTelemetryStorageUri(rawUri?: string): S3Config | null {
  const trimmed = rawUri?.trim() ?? "";
  if (trimmed.length === 0) {
    return null;
  }

  if (!trimmed.startsWith("http://") && !trimmed.startsWith("https://")) {
    throw new Error(
      "Invalid TELEMETRY_STORAGE_URI: expected https:// or http:// S3 URI with credentials and bucket."
    );
  }

  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw new Error("Invalid TELEMETRY_STORAGE_URI: malformed URL");
  }

  let accessKeyId: string;
  let secretAccessKey: string;
  try {
    accessKeyId = decodeURIComponent(parsed.username);
    secretAccessKey = decodeURIComponent(parsed.password);
  } catch {
    throw new Error(
      "Invalid TELEMETRY_STORAGE_URI: credentials are not valid percent-encoding"
    );
  }

  if (!accessKeyId || !secretAccessKey) {
    throw new Error(
      "Invalid TELEMETRY_STORAGE_URI: S3/R2 URL must include credentials (https://<access_key_id>:<secret_access_key>@<endpoint>/<bucket>)"
    );
  }

  const pathBucket = parsed.pathname.replace(/^\/+|\/+$/g, "");
  if (pathBucket.length === 0 || pathBucket.includes("/")) {
    throw new Error(
      `Invalid TELEMETRY_STORAGE_URI: bucket path '${pathBucket}' must be a single non-empty bucket name`
    );
  }

  const region = parsed.searchParams.get("region") || "auto";
  return {
    endpoint: parsed.origin,
    bucket: pathBucket,
    accessKeyId,
    secretAccessKey,
    region,
  };
}
