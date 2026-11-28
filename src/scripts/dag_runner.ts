import fs from "fs";
import os from "os";

const CGROUP_V2_MEMORY_MAX = "/sys/fs/cgroup/memory.max";
const CGROUP_V1_MEMORY_LIMIT = "/sys/fs/cgroup/memory/memory.limit_in_bytes";
const GIB = 1024 ** 3;

export interface DagStep {
  /** Unique identifier referenced by `dependsOn`. */
  id: string;
  /** Human-readable label for logging. */
  label: string;
  /** Step IDs that must succeed before this step can start. */
  dependsOn?: readonly string[];
  /**
   * Shared resource IDs that must be acquired before this step runs and kept
   * alive until all consumer steps finish.
   */
  sharedResources?: readonly string[];
  /**
   * Executes the step; returns `true` on success, `false` (or throws) on
   * failure. Receives an `AbortSignal` that aborts if another step or shared
   * resource fails.
   */
  run: (signal: AbortSignal) => Promise<boolean>;
}

export interface SharedResource {
  /** Unique identifier referenced by `DagStep.sharedResources`. */
  id: string;
  /** Acquires the resource once; returns `true` on success. */
  acquire: () => Promise<boolean>;
  /** Cleans up the resource once all consumer steps finish. */
  release: () => Promise<void>;
}

export interface DagRunOptions {
  /** Maximum number of concurrent steps. */
  concurrency: number;
  /** Shared resources acquired eagerly for referenced consumers and released after all consumers finish. */
  sharedResources?: readonly SharedResource[];
  /** Optional logger for failure/cleanup diagnostics. */
  onError?: (message: string, error?: unknown) => void;
}

function parsePositiveIntegerBytes(raw: string): number | undefined {
  const trimmed = raw.trim();
  if (!/^\d+$/.test(trimmed)) {
    return undefined;
  }
  const parsed = Number(trimmed);
  if (!Number.isSafeInteger(parsed) || parsed <= 0) {
    return undefined;
  }
  return parsed;
}

/**
 * Detects available memory in bytes, respecting Linux cgroup v2/v1 limits when
 * present and falling back to `totalMemBytes` (`os.totalmem()`).
 */
export function detectMemoryBytes(
  readFile: (path: string) => string = (p) => fs.readFileSync(p, "utf8"),
  totalMemBytes: number = os.totalmem()
): number {
  try {
    const v2Limit = parsePositiveIntegerBytes(readFile(CGROUP_V2_MEMORY_MAX));
    if (v2Limit !== undefined) {
      return Math.min(totalMemBytes, v2Limit);
    }
  } catch {
    // Not on Linux or cgroup v2 unavailable.
  }

  try {
    const v1Limit = parsePositiveIntegerBytes(readFile(CGROUP_V1_MEMORY_LIMIT));
    if (v1Limit !== undefined && v1Limit < totalMemBytes) {
      return v1Limit;
    }
  } catch {
    // cgroup v1 unavailable.
  }

  return totalMemBytes;
}

/**
 * Resolves bounded worker concurrency from an optional `BUILD_CONCURRENCY`
 * override, CPU count, and available memory.
 *
 * When unset, reserves 2 GiB for the OS/parent and budgets 2 GiB per concurrent
 * worker, capped at `min(4, cpuCount, memCap)` (at least 1).
 */
export function resolveConcurrency(
  envValue: string | undefined,
  cpuCount: number,
  memoryBytes?: number
): number {
  if (envValue !== undefined && envValue.trim() !== "") {
    const trimmed = envValue.trim();
    if (!/^\d+$/.test(trimmed)) {
      throw new Error(
        `Invalid BUILD_CONCURRENCY="${envValue}": expected a positive integer.`
      );
    }
    const parsed = Number.parseInt(trimmed, 10);
    if (parsed < 1) {
      throw new Error(
        `Invalid BUILD_CONCURRENCY="${envValue}": expected a positive integer.`
      );
    }
    return parsed;
  }
  const memGiB = (memoryBytes ?? detectMemoryBytes()) / GIB;
  const memCap = Math.max(1, Math.floor((memGiB - 2) / 2));
  return Math.max(1, Math.min(4, cpuCount, memCap));
}

function validateDag(
  steps: readonly DagStep[],
  resources: readonly SharedResource[],
  concurrency: number
): void {
  if (!Number.isInteger(concurrency) || concurrency < 1) {
    throw new Error(
      `Invalid concurrency ${concurrency}: expected a positive integer.`
    );
  }

  const stepIds = new Set<string>();
  for (const step of steps) {
    if (stepIds.has(step.id)) {
      throw new Error(`Duplicate DAG step id: "${step.id}".`);
    }
    stepIds.add(step.id);
  }

  const resourceIds = new Set<string>();
  for (const res of resources) {
    if (resourceIds.has(res.id)) {
      throw new Error(`Duplicate shared resource id: "${res.id}".`);
    }
    resourceIds.add(res.id);
  }

  for (const step of steps) {
    for (const dep of step.dependsOn ?? []) {
      if (!stepIds.has(dep)) {
        throw new Error(`Step "${step.id}" depends on unknown step "${dep}".`);
      }
    }
    for (const resId of step.sharedResources ?? []) {
      if (!resourceIds.has(resId)) {
        throw new Error(
          `Step "${step.id}" references unknown shared resource "${resId}".`
        );
      }
    }
  }

  // Kahn's algorithm for cycle detection.
  const inDegree = new Map<string, number>();
  const dependents = new Map<string, string[]>();
  for (const step of steps) {
    const uniqueDeps = new Set(step.dependsOn ?? []);
    inDegree.set(step.id, uniqueDeps.size);
    for (const dep of uniqueDeps) {
      const list = dependents.get(dep) ?? [];
      list.push(step.id);
      dependents.set(dep, list);
    }
  }

  const queue: string[] = [];
  for (const [id, deg] of inDegree) {
    if (deg === 0) {
      queue.push(id);
    }
  }

  let visited = 0;
  while (queue.length > 0) {
    const current = queue.shift()!;
    visited++;
    for (const next of dependents.get(current) ?? []) {
      const nextDeg = inDegree.get(next)! - 1;
      inDegree.set(next, nextDeg);
      if (nextDeg === 0) {
        queue.push(next);
      }
    }
  }

  if (visited !== steps.length) {
    const stuck = steps
      .filter((s) => (inDegree.get(s.id) ?? 0) > 0)
      .map((s) => s.id);
    throw new Error(
      `Cycle detected in DAG involving steps: ${stuck.join(", ")}.`
    );
  }
}

type StepState = "pending" | "running" | "done" | "failed";
type ResourceState = "idle" | "acquiring" | "ready" | "failed" | "released";

interface ResourceTracker {
  resource: SharedResource;
  state: ResourceState;
  remainingConsumers: number;
}

/**
 * Runs a dependency-respecting DAG of steps with bounded concurrency and
 * ref-counted shared resources.
 *
 * - Referenced shared resources start acquiring eagerly at t=0 without
 *   consuming step concurrency slots, so critical-path steps are not stalled
 *   behind unrelated steps.
 * - Steps start in declaration order as soon as all `dependsOn` succeed and all
 *   `sharedResources` are ready, up to `options.concurrency` active steps.
 * - Shared resources are released as soon as all consumer steps complete (or
 *   after all in-flight steps and acquisitions settle on abort).
 * - On any step or resource acquisition failure, `AbortSignal` is triggered for
 *   in-flight steps, no new steps are scheduled, and in-flight work is awaited
 *   before releasing resources and returning `false`.
 */
export async function runDag(
  steps: readonly DagStep[],
  options: DagRunOptions
): Promise<boolean> {
  const resources = options.sharedResources ?? [];
  validateDag(steps, resources, options.concurrency);

  if (steps.length === 0) {
    return true;
  }

  const rawLogError =
    options.onError ??
    ((message: string, err?: unknown) => {
      console.error(message);
      if (err !== undefined) {
        console.error(err);
      }
    });
  const safeLogError = (message: string, err?: unknown): void => {
    try {
      rawLogError(message, err);
    } catch {
      // Never let a faulty error logger cause an unhandled rejection.
    }
  };

  const stepStates = new Map<string, StepState>();
  for (const step of steps) {
    stepStates.set(step.id, "pending");
  }

  const resourceTrackers = new Map<string, ResourceTracker>();
  for (const resource of resources) {
    resourceTrackers.set(resource.id, {
      resource,
      state: "idle",
      remainingConsumers: 0,
    });
  }
  for (const step of steps) {
    const uniqueRes = new Set(step.sharedResources ?? []);
    for (const resId of uniqueRes) {
      resourceTrackers.get(resId)!.remainingConsumers++;
    }
  }

  const abortController = new AbortController();
  let activeSteps = 0;
  let activeAcquisitions = 0;
  let completedCount = 0;
  let aborted = false;
  const releasePromises: Promise<void>[] = [];

  const triggerAbort = (): void => {
    if (!aborted) {
      aborted = true;
      abortController.abort();
    }
  };

  const releaseResource = (tracker: ResourceTracker): void => {
    if (tracker.state !== "ready") {
      return;
    }
    tracker.state = "released";
    const p = tracker.resource.release().catch((err) => {
      safeLogError(
        `Failed to release shared resource "${tracker.resource.id}".`,
        err
      );
    });
    releasePromises.push(p);
  };

  await new Promise<void>((resolve) => {
    let settled = false;
    const maybeFinish = (): void => {
      if (settled) {
        return;
      }
      if (
        activeSteps === 0 &&
        activeAcquisitions === 0 &&
        (aborted || completedCount === steps.length)
      ) {
        settled = true;
        resolve();
      }
    };

    const startResourceAcquire = (tracker: ResourceTracker): void => {
      tracker.state = "acquiring";
      activeAcquisitions++;
      void (async () => {
        let ok = false;
        try {
          ok = await tracker.resource.acquire();
        } catch (err) {
          safeLogError(
            `Shared resource "${tracker.resource.id}" acquisition threw an error.`,
            err
          );
          ok = false;
        }
        tracker.state = ok ? "ready" : "failed";
        if (!ok) {
          triggerAbort();
        }
        activeAcquisitions--;
        pump();
      })();
    };

    const startStep = (step: DagStep): void => {
      stepStates.set(step.id, "running");
      activeSteps++;
      void (async () => {
        let ok = false;
        try {
          ok = await step.run(abortController.signal);
        } catch (err) {
          safeLogError(
            `Step "${step.label}" (${step.id}) threw an error.`,
            err
          );
          ok = false;
        }
        if (ok) {
          stepStates.set(step.id, "done");
          completedCount++;
        } else {
          stepStates.set(step.id, "failed");
          triggerAbort();
        }
        const uniqueRes = new Set(step.sharedResources ?? []);
        for (const resId of uniqueRes) {
          const tracker = resourceTrackers.get(resId)!;
          tracker.remainingConsumers--;
          if (tracker.remainingConsumers === 0 && tracker.state === "ready") {
            releaseResource(tracker);
          }
        }
        activeSteps--;
        pump();
      })();
    };

    const pump = (): void => {
      if (!aborted) {
        for (const step of steps) {
          if (activeSteps >= options.concurrency) {
            break;
          }
          if (stepStates.get(step.id) !== "pending") {
            continue;
          }
          const depsDone = (step.dependsOn ?? []).every(
            (dep) => stepStates.get(dep) === "done"
          );
          if (!depsDone) {
            continue;
          }
          const resourcesReady = (step.sharedResources ?? []).every(
            (resId) => resourceTrackers.get(resId)!.state === "ready"
          );
          if (!resourcesReady) {
            continue;
          }
          startStep(step);
        }
      }
      maybeFinish();
    };

    // Eagerly acquire all referenced shared resources at t=0 without consuming
    // step concurrency slots.
    for (const tracker of resourceTrackers.values()) {
      if (tracker.remainingConsumers > 0) {
        startResourceAcquire(tracker);
      }
    }

    pump();
  });

  // Release any acquired shared resources whose remaining consumers were skipped
  // due to early abort.
  for (const tracker of resourceTrackers.values()) {
    if (tracker.state === "ready") {
      releaseResource(tracker);
    }
  }
  await Promise.all(releasePromises);

  return !aborted && completedCount === steps.length;
}
