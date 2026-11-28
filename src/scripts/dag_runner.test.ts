import {
  DagStep,
  SharedResource,
  detectMemoryBytes,
  resolveConcurrency,
  runDag,
} from "@/scripts/dag_runner";
import {
  BUILD_STEP_IDS,
  DICTIONARY_STEP_IDS,
  wireBuildDagSteps,
} from "@/scripts/build_dag_steps";

const GIB = 1024 ** 3;

function deferred<T = void>(): {
  promise: Promise<T>;
  resolve: (value: T) => void;
  reject: (err: unknown) => void;
} {
  let resolve!: (value: T) => void;
  let reject!: (err: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function flushMicrotasks(): Promise<void> {
  return new Promise((resolve) => setImmediate(resolve));
}

describe("detectMemoryBytes", () => {
  const HOST_16G = 16 * GIB;

  it("uses cgroup v2 numeric limit when smaller than host RAM", () => {
    const readFile = (p: string): string => {
      if (p === "/sys/fs/cgroup/memory.max") return `${8 * GIB}\n`;
      throw new Error("ENOENT");
    };
    expect(detectMemoryBytes(readFile, HOST_16G)).toBe(8 * GIB);
  });

  it("caps cgroup v2 numeric limit at host RAM", () => {
    const readFile = (p: string): string => {
      if (p === "/sys/fs/cgroup/memory.max") return `${64 * GIB}\n`;
      throw new Error("ENOENT");
    };
    expect(detectMemoryBytes(readFile, HOST_16G)).toBe(HOST_16G);
  });

  it("ignores cgroup v2 'max' and falls back to cgroup v1 or host RAM", () => {
    const readFileV1 = (p: string): string => {
      if (p === "/sys/fs/cgroup/memory.max") return "max\n";
      if (p === "/sys/fs/cgroup/memory/memory.limit_in_bytes") {
        return `${6 * GIB}\n`;
      }
      throw new Error("ENOENT");
    };
    expect(detectMemoryBytes(readFileV1, HOST_16G)).toBe(6 * GIB);

    const readFileNoV1 = (p: string): string => {
      if (p === "/sys/fs/cgroup/memory.max") return "max\n";
      throw new Error("ENOENT");
    };
    expect(detectMemoryBytes(readFileNoV1, HOST_16G)).toBe(HOST_16G);
  });

  it("ignores cgroup v1 unlimited sentinels (>= host RAM)", () => {
    for (const raw of [
      "9223372036854771712\n",
      `${HOST_16G}\n`,
      `${32 * GIB}`,
    ]) {
      const readFile = (p: string): string => {
        if (p === "/sys/fs/cgroup/memory/memory.limit_in_bytes") return raw;
        throw new Error("ENOENT");
      };
      expect(detectMemoryBytes(readFile, HOST_16G)).toBe(HOST_16G);
    }
  });

  it("falls back to host RAM when cgroup files are unreadable", () => {
    const readFile = (): string => {
      throw new Error("ENOENT");
    };
    expect(detectMemoryBytes(readFile, HOST_16G)).toBe(HOST_16G);
  });
});

describe("resolveConcurrency", () => {
  it("defaults to min(4, cpuCount, memCap) with a floor of 1", () => {
    expect(resolveConcurrency(undefined, 1, 16 * GIB)).toBe(1);
    expect(resolveConcurrency(undefined, 2, 16 * GIB)).toBe(2);
    expect(resolveConcurrency(undefined, 4, 16 * GIB)).toBe(4);
    expect(resolveConcurrency(undefined, 16, 64 * GIB)).toBe(4);
    expect(resolveConcurrency("", 8, 16 * GIB)).toBe(4);
    expect(resolveConcurrency("   ", 8, 16 * GIB)).toBe(4);
    expect(resolveConcurrency(undefined, 0, 16 * GIB)).toBe(1);
  });

  it("applies RAM-aware caps at memory tier boundaries", () => {
    expect(resolveConcurrency(undefined, 8, 2 * GIB)).toBe(1);
    expect(resolveConcurrency(undefined, 8, 4 * GIB)).toBe(1);
    expect(resolveConcurrency(undefined, 8, 6 * GIB)).toBe(2);
    expect(resolveConcurrency(undefined, 8, 8 * GIB)).toBe(3);
    expect(resolveConcurrency(undefined, 8, 10 * GIB)).toBe(4);
    expect(resolveConcurrency(undefined, 8, 16 * GIB)).toBe(4);
    expect(resolveConcurrency(undefined, 8, 64 * GIB)).toBe(4);
    // CPU count still caps below memCap when fewer CPUs are available.
    expect(resolveConcurrency(undefined, 2, 16 * GIB)).toBe(2);
  });

  it("honors valid positive integer BUILD_CONCURRENCY overrides", () => {
    expect(resolveConcurrency("1", 8, 64 * GIB)).toBe(1);
    expect(resolveConcurrency("6", 4, 4 * GIB)).toBe(6);
    expect(resolveConcurrency(" 3 ", 8, 2 * GIB)).toBe(3);
  });

  it("rejects invalid overrides", () => {
    for (const bad of ["0", "-1", "abc", "2.5", "4x"]) {
      expect(() => resolveConcurrency(bad, 4, 16 * GIB)).toThrow(
        /Invalid BUILD_CONCURRENCY/
      );
    }
  });
});

describe("wireBuildDagSteps", () => {
  const noop = async () => true;

  it("wires canonical dependencies and critical-path order for all prod steps", () => {
    const allIds = Object.values(BUILD_STEP_IDS);
    const wired = wireBuildDagSteps(
      [...allIds].reverse().map((id) => ({ id, label: id, run: noop }))
    );

    expect(wired[0].id).toBe(BUILD_STEP_IDS.SAVE_TABLES);
    expect(wired[1].id).toBe(BUILD_STEP_IDS.PROCESS_LAT_LIB);
    expect(wired[wired.length - 1].id).toBe(
      BUILD_STEP_IDS.PRERENDER_STATIC_PAGES
    );

    const byId = new Map(wired.map((s) => [s.id, s]));
    expect(byId.get(BUILD_STEP_IDS.PROCESS_LAT_LIB)?.dependsOn).toEqual([
      BUILD_STEP_IDS.SAVE_TABLES,
    ]);
    expect(byId.get(BUILD_STEP_IDS.MAKE_COMPLETIONS_DB)?.dependsOn).toEqual([
      ...DICTIONARY_STEP_IDS,
    ]);
    expect(byId.get(BUILD_STEP_IDS.MAKE_V2_BUNDLE)?.dependsOn).toBeUndefined();
    expect(byId.get(BUILD_STEP_IDS.PRERENDER_STATIC_PAGES)?.dependsOn).toEqual([
      BUILD_STEP_IDS.MAKE_V2_BUNDLE,
      BUILD_STEP_IDS.SAVE_TABLES,
      BUILD_STEP_IDS.MAKE_COMPLETIONS_DB,
      BUILD_STEP_IDS.PROCESS_LAT_LIB,
      BUILD_STEP_IDS.BUILD_EXPERIMENTAL_TEXTS_CATALOG,
    ]);
  });

  it("filters canonical dependencies to the subset of steps present", () => {
    const wired = wireBuildDagSteps([
      { id: BUILD_STEP_IDS.MAKE_COMPLETIONS_DB, label: "Comp", run: noop },
      { id: BUILD_STEP_IDS.MAKE_V2_BUNDLE, label: "V2", run: noop },
      { id: BUILD_STEP_IDS.MAKE_POZO, label: "Pozo", run: noop },
      { id: BUILD_STEP_IDS.MAKE_RA, label: "RA", run: noop },
      { id: BUILD_STEP_IDS.PROCESS_LAT_LIB, label: "Lib", run: noop },
    ]);

    const byId = new Map(wired.map((s) => [s.id, s]));
    expect(byId.get(BUILD_STEP_IDS.MAKE_COMPLETIONS_DB)?.dependsOn).toEqual([
      BUILD_STEP_IDS.MAKE_RA,
      BUILD_STEP_IDS.MAKE_POZO,
    ]);
    expect(byId.get(BUILD_STEP_IDS.MAKE_V2_BUNDLE)?.dependsOn).toBeUndefined();
    // `save_tables` is not in the subset, so `process_lat_lib` has no pending dep.
    expect(byId.get(BUILD_STEP_IDS.PROCESS_LAT_LIB)?.dependsOn).toBeUndefined();
  });
});

describe("runDag validation", () => {
  it("returns true immediately for an empty step list", async () => {
    expect(await runDag([], { concurrency: 4 })).toBe(true);
  });

  it("rejects invalid concurrency", async () => {
    const step: DagStep = { id: "a", label: "A", run: async () => true };
    await expect(runDag([step], { concurrency: 0 })).rejects.toThrow(
      /Invalid concurrency/
    );
    await expect(runDag([step], { concurrency: -2 })).rejects.toThrow(
      /Invalid concurrency/
    );
    await expect(runDag([step], { concurrency: 1.5 })).rejects.toThrow(
      /Invalid concurrency/
    );
  });

  it("rejects duplicate step ids", async () => {
    const steps: DagStep[] = [
      { id: "dup", label: "A", run: async () => true },
      { id: "dup", label: "B", run: async () => true },
    ];
    await expect(runDag(steps, { concurrency: 2 })).rejects.toThrow(
      /Duplicate DAG step id/
    );
  });

  it("rejects duplicate shared resource ids", async () => {
    const res: SharedResource = {
      id: "r1",
      acquire: async () => true,
      release: async () => {},
    };
    await expect(
      runDag([], { concurrency: 2, sharedResources: [res, { ...res }] })
    ).rejects.toThrow(/Duplicate shared resource id/);
  });

  it("rejects unknown dependsOn and sharedResources", async () => {
    await expect(
      runDag(
        [
          {
            id: "a",
            label: "A",
            dependsOn: ["missing"],
            run: async () => true,
          },
        ],
        { concurrency: 2 }
      )
    ).rejects.toThrow(/unknown step "missing"/);

    await expect(
      runDag(
        [
          {
            id: "a",
            label: "A",
            sharedResources: ["nope"],
            run: async () => true,
          },
        ],
        { concurrency: 2 }
      )
    ).rejects.toThrow(/unknown shared resource "nope"/);
  });

  it("detects cycles in dependencies", async () => {
    const steps: DagStep[] = [
      { id: "a", label: "A", dependsOn: ["b"], run: async () => true },
      { id: "b", label: "B", dependsOn: ["a"], run: async () => true },
    ];
    await expect(runDag(steps, { concurrency: 2 })).rejects.toThrow(
      /Cycle detected/
    );
  });
});

describe("runDag execution", () => {
  it("enforces dependency ordering and lets independent branches overlap", async () => {
    const events: string[] = [];
    const dictGate = deferred<boolean>();
    const saveTablesGate = deferred<boolean>();
    const latLibStarted = deferred<void>();

    const steps: DagStep[] = [
      {
        id: "save_tables",
        label: "Save tables",
        run: async () => {
          events.push("start:save_tables");
          const ok = await saveTablesGate.promise;
          events.push("end:save_tables");
          return ok;
        },
      },
      {
        id: "process_lat_lib",
        label: "Process Latin library",
        dependsOn: ["save_tables"],
        run: async () => {
          events.push("start:process_lat_lib");
          latLibStarted.resolve();
          events.push("end:process_lat_lib");
          return true;
        },
      },
      {
        id: "dict_a",
        label: "Dict A",
        run: async () => {
          events.push("start:dict_a");
          const ok = await dictGate.promise;
          events.push("end:dict_a");
          return ok;
        },
      },
      {
        id: "dict_b",
        label: "Dict B",
        run: async () => {
          events.push("start:dict_b");
          events.push("end:dict_b");
          return true;
        },
      },
      {
        id: "completions",
        label: "Completions DB",
        dependsOn: ["dict_a", "dict_b"],
        run: async () => {
          events.push("start:completions");
          events.push("end:completions");
          return true;
        },
      },
      {
        id: "prerender",
        label: "Prerender",
        dependsOn: ["save_tables", "process_lat_lib", "completions"],
        run: async () => {
          events.push("start:prerender");
          events.push("end:prerender");
          return true;
        },
      },
    ];

    const dagPromise = runDag(steps, { concurrency: 4 });
    await flushMicrotasks();

    // `process_lat_lib` must not start before `save_tables` finishes.
    expect(events).not.toContain("start:process_lat_lib");

    // Finish `save_tables` while `dict_a` is still blocked: `process_lat_lib`
    // must start immediately without waiting for dictionaries.
    saveTablesGate.resolve(true);
    await latLibStarted.promise;
    expect(events).toContain("start:process_lat_lib");
    expect(events).not.toContain("start:completions");
    expect(events).not.toContain("start:prerender");

    // Unblock `dict_a`; now `completions` and finally `prerender` run.
    dictGate.resolve(true);
    expect(await dagPromise).toBe(true);

    expect(events.indexOf("end:save_tables")).toBeLessThan(
      events.indexOf("start:process_lat_lib")
    );
    expect(events.indexOf("end:dict_a")).toBeLessThan(
      events.indexOf("start:completions")
    );
    expect(events.indexOf("end:dict_b")).toBeLessThan(
      events.indexOf("start:completions")
    );
    expect(events.indexOf("end:completions")).toBeLessThan(
      events.indexOf("start:prerender")
    );
    expect(events.indexOf("end:process_lat_lib")).toBeLessThan(
      events.indexOf("start:prerender")
    );
  });

  it("enforces bounded concurrency cap", async () => {
    let active = 0;
    let maxActive = 0;
    const steps: DagStep[] = Array.from({ length: 10 }, (_, i) => ({
      id: `step_${i}`,
      label: `Step ${i}`,
      run: async () => {
        active++;
        maxActive = Math.max(maxActive, active);
        await new Promise((r) => setTimeout(r, 10));
        active--;
        return true;
      },
    }));

    expect(await runDag(steps, { concurrency: 3 })).toBe(true);
    expect(maxActive).toBe(3);
  });

  it("short-circuits on step failure and awaits in-flight steps", async () => {
    const failingGate = deferred<boolean>();
    const inflightGate = deferred<boolean>();
    const started: string[] = [];
    const finished: string[] = [];

    const steps: DagStep[] = [
      {
        id: "fail",
        label: "Failing step",
        run: async () => {
          started.push("fail");
          const ok = await failingGate.promise;
          finished.push("fail");
          return ok;
        },
      },
      {
        id: "inflight",
        label: "In-flight step",
        run: async () => {
          started.push("inflight");
          const ok = await inflightGate.promise;
          finished.push("inflight");
          return ok;
        },
      },
      {
        id: "never_queued",
        label: "Queued step",
        run: async () => {
          started.push("never_queued");
          return true;
        },
      },
      {
        id: "dependent",
        label: "Dependent step",
        dependsOn: ["inflight"],
        run: async () => {
          started.push("dependent");
          return true;
        },
      },
    ];

    const dagPromise = runDag(steps, { concurrency: 2 });
    await flushMicrotasks();
    expect(started).toEqual(["fail", "inflight"]);

    failingGate.resolve(false);
    await flushMicrotasks();
    // No new steps start after failure.
    expect(started).toEqual(["fail", "inflight"]);

    // `runDag` waits for `inflight` to complete before returning `false`.
    let settled = false;
    void dagPromise.then(() => {
      settled = true;
    });
    await flushMicrotasks();
    expect(settled).toBe(false);

    inflightGate.resolve(true);
    expect(await dagPromise).toBe(false);
    expect(started).toEqual(["fail", "inflight"]);
    expect(finished).toEqual(["fail", "inflight"]);
  });

  it("treats thrown step errors as failures and reports them via onError", async () => {
    const errors: string[] = [];
    const steps: DagStep[] = [
      {
        id: "boom",
        label: "Boom",
        run: async () => {
          throw new Error("kaboom");
        },
      },
      {
        id: "after",
        label: "After",
        dependsOn: ["boom"],
        run: async () => true,
      },
    ];

    const ok = await runDag(steps, {
      concurrency: 2,
      onError: (msg) => errors.push(msg),
    });
    expect(ok).toBe(false);
    expect(errors.length).toBe(1);
    expect(errors[0]).toContain("Boom");
  });
});

describe("runDag shared resource lifecycle", () => {
  it("acquires a shared resource once and releases it only after all consumers finish", async () => {
    let acquireCalls = 0;
    let releaseCalls = 0;
    const events: string[] = [];
    const consumer1Gate = deferred<boolean>();
    const consumer2Gate = deferred<boolean>();
    const unrelatedGate = deferred<boolean>();

    const sharedRepo: SharedResource = {
      id: "thelatinlibrary",
      acquire: async () => {
        acquireCalls++;
        events.push("acquire:thelatinlibrary");
        return true;
      },
      release: async () => {
        releaseCalls++;
        events.push("release:thelatinlibrary");
      },
    };
    const unusedResource: SharedResource = {
      id: "unused",
      acquire: async () => {
        events.push("acquire:unused");
        return true;
      },
      release: async () => {
        events.push("release:unused");
      },
    };

    const steps: DagStep[] = [
      {
        id: "consumer1",
        label: "Consumer 1",
        sharedResources: ["thelatinlibrary"],
        run: async () => {
          events.push("start:consumer1");
          const ok = await consumer1Gate.promise;
          events.push("end:consumer1");
          return ok;
        },
      },
      {
        id: "consumer2",
        label: "Consumer 2",
        sharedResources: ["thelatinlibrary"],
        run: async () => {
          events.push("start:consumer2");
          const ok = await consumer2Gate.promise;
          events.push("end:consumer2");
          return ok;
        },
      },
      {
        id: "unrelated",
        label: "Unrelated slow step",
        run: async () => {
          events.push("start:unrelated");
          const ok = await unrelatedGate.promise;
          events.push("end:unrelated");
          return ok;
        },
      },
    ];

    const dagPromise = runDag(steps, {
      concurrency: 4,
      sharedResources: [sharedRepo, unusedResource],
    });
    await flushMicrotasks();

    expect(acquireCalls).toBe(1);
    expect(releaseCalls).toBe(0);

    // Finish consumer1: resource must stay alive for consumer2.
    consumer1Gate.resolve(true);
    await flushMicrotasks();
    expect(releaseCalls).toBe(0);

    // Finish consumer2: resource must be released immediately even while
    // `unrelated` is still running.
    consumer2Gate.resolve(true);
    await flushMicrotasks();
    expect(releaseCalls).toBe(1);

    unrelatedGate.resolve(true);
    expect(await dagPromise).toBe(true);
    expect(acquireCalls).toBe(1);
    expect(releaseCalls).toBe(1);
    expect(events).not.toContain("acquire:unused");
    expect(events).not.toContain("release:unused");
  });

  it("keeps shared resource alive for in-flight consumers on abort and releases after they settle", async () => {
    let releaseCalls = 0;
    const events: string[] = [];
    const consumerGate = deferred<boolean>();
    const failingStepGate = deferred<boolean>();

    const sharedRepo: SharedResource = {
      id: "thelatinlibrary",
      acquire: async () => {
        events.push("acquire");
        return true;
      },
      release: async () => {
        releaseCalls++;
        events.push("release");
      },
    };

    const steps: DagStep[] = [
      {
        id: "consumer_inflight",
        label: "Consumer in-flight",
        sharedResources: ["thelatinlibrary"],
        run: async () => {
          events.push("start:consumer_inflight");
          const ok = await consumerGate.promise;
          events.push("end:consumer_inflight");
          return ok;
        },
      },
      {
        id: "failing_other",
        label: "Failing other step",
        run: async () => {
          events.push("start:failing_other");
          return failingStepGate.promise;
        },
      },
      {
        id: "consumer_never_started",
        label: "Consumer never started",
        dependsOn: ["failing_other"],
        sharedResources: ["thelatinlibrary"],
        run: async () => {
          events.push("start:consumer_never_started");
          return true;
        },
      },
    ];

    const dagPromise = runDag(steps, {
      concurrency: 4,
      sharedResources: [sharedRepo],
    });
    await flushMicrotasks();

    // Fail the other step while consumer_inflight is still running.
    failingStepGate.resolve(false);
    await flushMicrotasks();
    expect(releaseCalls).toBe(0);

    // Finish consumer_inflight: now the DAG settles and releases the resource.
    consumerGate.resolve(true);
    expect(await dagPromise).toBe(false);
    expect(releaseCalls).toBe(1);
    expect(events.indexOf("end:consumer_inflight")).toBeLessThan(
      events.indexOf("release")
    );
    expect(events).not.toContain("start:consumer_never_started");
  });

  it("aborts cleanly without calling release if resource acquisition fails", async () => {
    let releaseCalls = 0;
    let consumerRan = false;
    const errors: string[] = [];

    const brokenRepo: SharedResource = {
      id: "broken",
      acquire: async () => false,
      release: async () => {
        releaseCalls++;
      },
    };

    const ok = await runDag(
      [
        {
          id: "c1",
          label: "Consumer",
          sharedResources: ["broken"],
          run: async () => {
            consumerRan = true;
            return true;
          },
        },
      ],
      {
        concurrency: 2,
        sharedResources: [brokenRepo],
        onError: (msg) => errors.push(msg),
      }
    );

    expect(ok).toBe(false);
    expect(consumerRan).toBe(false);
    expect(releaseCalls).toBe(0);
  });

  it("logs release errors without throwing", async () => {
    const errors: string[] = [];
    const flakyRelease: SharedResource = {
      id: "flaky",
      acquire: async () => true,
      release: async () => {
        throw new Error("cleanup failed");
      },
    };

    const ok = await runDag(
      [
        {
          id: "c1",
          label: "Consumer",
          sharedResources: ["flaky"],
          run: async () => true,
        },
      ],
      {
        concurrency: 2,
        sharedResources: [flakyRelease],
        onError: (msg) => errors.push(msg),
      }
    );

    expect(ok).toBe(true);
    expect(errors.length).toBe(1);
    expect(errors[0]).toContain("flaky");
  });

  it("acquires shared resources eagerly without consuming step concurrency slots and respects step order", async () => {
    const repoGate = deferred<boolean>();
    const saveTablesGate = deferred<boolean>();
    const dictGate = deferred<boolean>();
    const started: string[] = [];

    const sharedRepo: SharedResource = {
      id: "thelatinlibrary",
      acquire: async () => {
        started.push("acquire:tll");
        return repoGate.promise;
      },
      release: async () => {},
    };

    const steps: DagStep[] = [
      {
        id: "save_tables",
        label: "Save tables",
        run: async () => {
          started.push("save_tables");
          return saveTablesGate.promise;
        },
      },
      {
        id: "process_lat_lib",
        label: "Process Latin library",
        dependsOn: ["save_tables"],
        sharedResources: ["thelatinlibrary"],
        run: async () => {
          started.push("process_lat_lib");
          return true;
        },
      },
      {
        id: "catalog",
        label: "Catalog",
        sharedResources: ["thelatinlibrary"],
        run: async () => {
          started.push("catalog");
          return true;
        },
      },
      {
        id: "dict",
        label: "Dict",
        run: async () => {
          started.push("dict");
          return dictGate.promise;
        },
      },
    ];

    const dagPromise = runDag(steps, {
      concurrency: 2,
      sharedResources: [sharedRepo],
    });
    await flushMicrotasks();

    // Eager acquisition runs alongside 2 full step slots (save_tables + dict).
    expect(started).toEqual(["acquire:tll", "save_tables", "dict"]);

    // Finish repo clone and save_tables; process_lat_lib is listed before
    // catalog so it takes the freed slot first.
    repoGate.resolve(true);
    saveTablesGate.resolve(true);
    await flushMicrotasks();
    expect(started.indexOf("process_lat_lib")).toBeGreaterThan(-1);
    expect(started.indexOf("process_lat_lib")).toBeLessThan(
      started.indexOf("catalog")
    );

    dictGate.resolve(true);
    expect(await dagPromise).toBe(true);
  });

  it("aborts in-flight steps via AbortSignal on failure and swallows throwing onError", async () => {
    let sawAbort = false;
    const inflightGate = deferred<void>();

    const steps: DagStep[] = [
      {
        id: "boom",
        label: "Boom",
        run: async () => {
          throw new Error("boom");
        },
      },
      {
        id: "inflight",
        label: "In-flight",
        run: async (signal) => {
          signal.addEventListener("abort", () => {
            sawAbort = true;
            inflightGate.resolve();
          });
          await inflightGate.promise;
          return false;
        },
      },
    ];

    const ok = await runDag(steps, {
      concurrency: 2,
      onError: () => {
        throw new Error("logger exploded");
      },
    });
    expect(ok).toBe(false);
    expect(sawAbort).toBe(true);
  });
});
