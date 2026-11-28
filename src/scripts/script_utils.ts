/* istanbul ignore file */

import chalk from "chalk";
import { spawn } from "child_process";
import { assert, assertEqual } from "@/common/assert";
import { rm } from "fs/promises";

export const TS_NODE: ReadonlyArray<string> = [
  "node",
  "--max-old-space-size=4096",
  "--env-file=.env",
  "--",
  "node_modules/.bin/ts-node",
  "-P",
  "tsconfig.json",
  "-r",
  "tsconfig-paths/register",
  "--swc",
];

export interface DownloadConfig {
  url: string;
  path: string;
}

interface RepoConfig {
  /** Each repo is checked out at `commit`, not at its default branch HEAD. */
  repos: { repo: string; commit: string; sparsePaths?: readonly string[] }[];
}

export interface StepConfig {
  operation: () => Promise<void> | void;
  label?: string;
  dlInfo?: DownloadConfig | DownloadConfig[];
  repoInfo?: RepoConfig;
}

export function runCommand(
  command: string,
  env?: Record<string, string | undefined>,
  cwd?: string
): Promise<number | null> {
  return new Promise((resolve, reject) => {
    console.log(`Executing: '${chalk.yellow(command)}'`);
    const result = spawn(command, {
      shell: true,
      stdio: "inherit",
      env: { NODE_ENV: "production", ...(env ?? process.env) },
      cwd,
    });
    result.on("error", (err) => reject(err));
    result.on("close", (code) => resolve(code));
  });
}

export async function download(url: string, path: string): Promise<void> {
  let success = false;
  try {
    const result = await runCommand(`curl --compressed ${url} > ${path}`);
    success = result === 0;
  } catch (err) {
    console.log(err);
  }
  assert(success);
}

async function cleanupDownloads(files: DownloadConfig[]): Promise<void> {
  const removals: Promise<void>[] = [];
  for (const dlFile of files) {
    const path = dlFile.path;
    console.log(`Attempting to clean up ${path}`);
    removals.push(rm(path));
  }
  await Promise.allSettled(removals);
}

export async function shellStep(
  command: string,
  env?: Record<string, string | undefined>
): Promise<void> {
  const status = await runCommand(command, env);
  assertEqual(status, 0, "Command had nonzero status!");
}

export async function runSequentialSteps(
  steps: StepConfig[]
): Promise<boolean> {
  for (const step of steps) {
    const ok = await runStep(step);
    if (!ok) {
      return false;
    }
  }
  return true;
}

export function runChildArgvStep(
  label: string,
  argv: readonly string[],
  env?: Record<string, string | undefined>,
  signal?: AbortSignal
): Promise<boolean> {
  return new Promise((resolve) => {
    if (signal?.aborted) {
      resolve(false);
      return;
    }
    const start = performance.now();
    console.log(chalk.bgGreen(`Beginning ${label}`));
    console.log(`Executing: '${chalk.yellow(argv.join(" "))}'`);
    const child = spawn(argv[0], argv.slice(1), {
      stdio: "inherit",
      env: { NODE_ENV: "production", ...(env ?? process.env) },
    });
    const onAbort = (): void => {
      child.kill("SIGTERM");
    };
    signal?.addEventListener("abort", onAbort, { once: true });
    const cleanup = (): void => {
      signal?.removeEventListener("abort", onAbort);
    };
    child.on("error", (err) => {
      cleanup();
      console.error(chalk.red(`${label} failed to spawn!`));
      console.error(chalk.red(err));
      runtimeMessage(start, false, label);
      resolve(false);
    });
    child.on("close", (code, signalName) => {
      cleanup();
      const ok = code === 0;
      if (!ok && !signal?.aborted) {
        console.error(
          chalk.red(
            `${label} exited with ${
              signalName ? `signal ${signalName}` : `code ${code}`
            }.`
          )
        );
      }
      runtimeMessage(start, ok, label);
      resolve(ok);
    });
  });
}

function resolveDownloads(config: StepConfig): DownloadConfig[] {
  const info = config.dlInfo;
  if (info === undefined) {
    return [];
  }
  if (Array.isArray(info)) {
    return info;
  }
  return [info];
}

async function downloadAll(configs: DownloadConfig[]): Promise<boolean> {
  if (configs.length === 0) {
    return true;
  }
  console.log(chalk.blue("Downloading dependencies"));
  const start = performance.now();
  let success = true;
  for (const dlInfo of configs) {
    try {
      await download(dlInfo.url, dlInfo.path);
    } catch (err) {
      success = false;
      await cleanupDownloads(configs);
      break;
    }
  }
  runtimeMessage(start, success, "Downloading");
  return success;
}

function getRepoNameFromUrl(url: string): string {
  const nameWithExt = url.substring(url.lastIndexOf("/") + 1);
  if (nameWithExt.endsWith(".git")) {
    return nameWithExt.slice(0, -4);
  }
  return nameWithExt;
}

export async function cloneRepo(
  repoUrl: string,
  commit: string,
  sparsePaths?: readonly string[]
): Promise<string | undefined> {
  const cloneDir = getRepoNameFromUrl(repoUrl);
  try {
    // A shallow fetch of just the pinned commit, rather than a full clone.
    await shellStep(`git init -q ${cloneDir}`);
    const hasSparse = sparsePaths !== undefined && sparsePaths.length > 0;
    const filterFlag = hasSparse ? " --filter=blob:none" : "";
    await shellStep(
      `git -C ${cloneDir} fetch -q --depth 1${filterFlag} ${repoUrl} ${commit}`
    );
    if (hasSparse) {
      const quoted = sparsePaths
        .map((p) => `'${p.replace(/'/g, "'\\''")}'`)
        .join(" ");
      await shellStep(
        `git -C ${cloneDir} sparse-checkout set --no-cone ${quoted}`
      );
    }
    await shellStep(`git -C ${cloneDir} checkout -q FETCH_HEAD`);
    console.log(chalk.blue(`Cloned ${repoUrl}@${commit} into ${cloneDir}`));
    return cloneDir;
  } catch (error) {
    console.log(chalk.red(`Failed to clone ${repoUrl}@${commit}`));
    console.log(chalk.red(error));
    await rm(cloneDir, { recursive: true, force: true });
    return undefined;
  }
}

async function cloneAllRepos(
  config: RepoConfig
): Promise<(string | undefined)[]> {
  const promises = config.repos.map((r) =>
    cloneRepo(r.repo, r.commit, r.sparsePaths)
  );
  return Promise.all(promises);
}

export async function cleanupRepoDirs(
  dirs: (string | undefined)[]
): Promise<unknown> {
  return Promise.all(
    dirs
      .filter((d): d is string => d !== undefined)
      .map((dir) => rm(dir, { recursive: true, force: true }))
  );
}

export async function runStep(config: StepConfig): Promise<boolean> {
  const label = config.label || "operation";
  const dlInfos = resolveDownloads(config);
  const downloadResult = await downloadAll(dlInfos);
  if (!downloadResult) {
    return false;
  }
  let repoDirs: (string | undefined)[] = [];
  if (config.repoInfo !== undefined) {
    repoDirs = await cloneAllRepos(config.repoInfo);
    // The step needs every repo, so fail (and clean up) if any clone failed.
    if (repoDirs.some((r) => r === undefined)) {
      await cleanupRepoDirs(repoDirs);
      return false;
    }
  }

  let success = true;
  const start = performance.now();
  try {
    console.log(chalk.bgGreen(`Beginning ${label}`));
    await config.operation();
  } catch (error) {
    console.log(chalk.red(`${label} failed!`));
    console.log(chalk.red(error));
    success = false;
  }
  runtimeMessage(start, success, label);

  await cleanupDownloads(dlInfos);
  if (repoDirs.length > 0) {
    await cleanupRepoDirs(repoDirs);
  }

  return success;
}

export function runtimeMessage(
  start: number,
  success: boolean,
  label?: string
): void {
  const totalMs = performance.now() - start;
  const totalSecs = (totalMs / 1000).toFixed(2);
  const message =
    (success ? "Succeeded in" : "Failed after") + ` ${totalSecs} seconds.`;
  const prefix = label === undefined ? "" : `[${label}] `;
  console.log((success ? chalk.blue : chalk.red)(prefix + message + "\n"));
}
