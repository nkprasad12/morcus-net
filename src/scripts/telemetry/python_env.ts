import { createHash } from "node:crypto";
import { execFileSync, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";

export const DEFAULT_TELEMETRY_REQUIREMENTS = resolve(
  __dirname,
  "../../devops/telemetry/requirements.txt"
);

function hasExecutable(cmd: string): boolean {
  const probe = spawnSync("which", [cmd], { stdio: "ignore" });
  return probe.status === 0;
}

function runCommand(cmd: string, args: readonly string[]): void {
  execFileSync(cmd, args, { stdio: "inherit" });
}

/**
 * Ensures a Python virtual environment exists at `venvDir` with the pinned,
 * hashed dependencies from `requirementsFile` installed (via `uv` when
 * available, falling back to `python3 -m venv` + `pip install --require-hashes`).
 * Returns the path to the venv's `python` binary.
 */
export function ensureTelemetryPythonEnv(options: {
  readonly venvDir: string;
  readonly requirementsFile?: string;
}): string {
  const requirementsFile =
    options.requirementsFile ?? DEFAULT_TELEMETRY_REQUIREMENTS;
  const pythonPath = join(options.venvDir, "bin", "python");
  const stampPath = join(options.venvDir, ".deps-sha256");

  const reqBytes = readFileSync(requirementsFile);
  const reqHash = createHash("sha256").update(reqBytes).digest("hex");

  if (existsSync(pythonPath) && existsSync(stampPath)) {
    const installedHash = readFileSync(stampPath, "utf8").trim();
    if (installedHash === reqHash) {
      return pythonPath;
    }
  }

  mkdirSync(dirname(options.venvDir), { recursive: true });
  const useUv = hasExecutable("uv");
  if (!existsSync(pythonPath)) {
    console.log(
      `[telemetry] Creating Python environment at ${options.venvDir}...`
    );
    if (useUv) {
      runCommand("uv", ["venv", options.venvDir]);
    } else {
      runCommand("python3", ["-m", "venv", options.venvDir]);
    }
  }

  console.log(
    `[telemetry] Installing Python telemetry dependencies from ${requirementsFile}...`
  );
  if (useUv) {
    runCommand("uv", [
      "pip",
      "sync",
      "--require-hashes",
      "--python",
      pythonPath,
      requirementsFile,
    ]);
  } else {
    const pipPath = join(options.venvDir, "bin", "pip");
    runCommand(pipPath, [
      "install",
      "--require-hashes",
      "-r",
      requirementsFile,
    ]);
  }

  writeFileSync(stampPath, `${reqHash}\n`);
  return pythonPath;
}
