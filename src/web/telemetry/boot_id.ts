import { randomBytes } from "node:crypto";

/**
 * Generates an alphanumeric boot identifier (without `-` or `--` so filenames
 * like `open--<collection>--<dt>--<bootId>-<seq>.jsonl` parse unambiguously).
 */
export function generateBootId(): string {
  return `${Date.now().toString(36)}${randomBytes(4).toString("hex")}`;
}

/** Unique identifier for the current server process lifetime. */
export const PROCESS_BOOT_ID = generateBootId();
