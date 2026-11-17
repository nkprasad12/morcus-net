import { readFile, realpath } from "node:fs/promises";
import { basename, dirname, join } from "node:path";

/**
 * Filesystem types that live in RAM, so files on them are lost on reboot
 * even when bind-mounted from the host (e.g. a tmpfs `/tmp`).
 */
const RAM_FS_TYPES = new Set(["tmpfs", "ramfs"]);

export interface MountEntry {
  readonly mountPoint: string;
  readonly fsType: string;
}

function unescapeMountPath(raw: string): string {
  return raw.replace(/\\([0-7]{3})/g, (_, oct: string) =>
    String.fromCharCode(parseInt(oct, 8))
  );
}

function errorCode(err: unknown): string | undefined {
  return typeof err === "object" && err !== null && "code" in err
    ? String(err.code)
    : undefined;
}

/**
 * Parses `/proc/self/mountinfo` and returns the mount that `path` lives on
 * (the longest mount point that is a path-prefix of `path`), or `null`.
 */
export function findMountForPath(
  mountInfo: string,
  path: string
): MountEntry | null {
  let best: MountEntry | null = null;
  for (const line of mountInfo.split("\n")) {
    const fields = line.trim().split(" ");
    const sepIdx = fields.indexOf("-");
    if (fields.length < 5 || sepIdx === -1 || sepIdx + 1 >= fields.length) {
      continue;
    }
    const mountPoint = unescapeMountPath(fields[4]);
    const fsType = fields[sepIdx + 1];
    const prefix = mountPoint.endsWith("/") ? mountPoint : `${mountPoint}/`;
    const contains = path === mountPoint || path.startsWith(prefix);
    if (!contains) {
      continue;
    }
    // Later entries with the same mount point shadow earlier ones.
    if (best === null || mountPoint.length >= best.mountPoint.length) {
      best = { mountPoint, fsType };
    }
  }
  return best;
}

async function nearestExistingRealPath(path: string): Promise<string> {
  let current = path;
  const missing: string[] = [];
  for (;;) {
    try {
      const real = await realpath(current);
      return missing.length === 0 ? real : join(real, ...missing.reverse());
    } catch (err) {
      const parent = dirname(current);
      if (errorCode(err) !== "ENOENT" || parent === current) {
        throw err;
      }
      missing.push(basename(current));
      current = parent;
    }
  }
}

/**
 * Verifies that `dirPath` resides on a persistent mounted volume (not the
 * container root `/` and not a RAM-backed filesystem such as `tmpfs`).
 */
export async function assertOnPersistentMount(
  dirPath: string,
  options: {
    readonly mountInfoPath?: string;
    readonly errorMessagePrefix?: string;
    readonly examplePath?: string;
  } = {}
): Promise<void> {
  const realDir = await nearestExistingRealPath(dirPath);
  const mountInfo = await readFile(
    options.mountInfoPath ?? "/proc/self/mountinfo",
    "utf8"
  );
  const mount = findMountForPath(mountInfo, realDir);
  // The container's own root filesystem (mounted at `/`) is discarded when
  // the container is recreated. Other mounts are bind mounts or volumes;
  // their reported type is the source filesystem's, so an `overlay` there
  // (e.g. Docker-in-Docker) is as persistent as its host, but RAM-backed
  // filesystems never survive a reboot.
  if (
    mount === null ||
    mount.mountPoint === "/" ||
    RAM_FS_TYPES.has(mount.fsType)
  ) {
    const prefix = options.errorMessagePrefix ?? `Path ${dirPath}`;
    const example = options.examplePath ?? "/morcus/logs";
    throw new Error(
      `${prefix} is not on a persistent mounted volume ` +
        `(found ${
          mount === null ? "no mount" : `${mount.fsType} at ${mount.mountPoint}`
        }). ` +
        `Data written there would be lost when the container is recreated. ` +
        `Use a path under a mounted volume, e.g. ${example}.`
    );
  }
}
