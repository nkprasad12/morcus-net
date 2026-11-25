/**
 * The commit this server was built from, or `undefined` for a build without
 * git metadata.
 *
 * `start_server.ts` sets `COMMIT_ID` (trimmed) at startup. Read it through
 * this function rather than `process.env` directly, so every caller treats an
 * unset or empty value the same way. `override` is for tests.
 */
export function getCommitId(override?: string): string | undefined {
  return (override ?? process.env.COMMIT_ID) || undefined;
}
