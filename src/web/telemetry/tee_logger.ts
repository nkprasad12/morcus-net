import type {
  ApiCallData,
  TelemetryLogger,
  TelemetryWriteOptions,
} from "@/web/telemetry/telemetry";

export interface TeeBackend {
  readonly name: string;
  readonly logger: TelemetryLogger;
  readonly teardownTimeoutMs?: number;
}

function runWithTimeout(
  promise: Promise<void>,
  timeoutMs: number,
  label: string
): Promise<void> {
  let timer: ReturnType<typeof setTimeout> | undefined = undefined;
  const timeoutPromise = new Promise<void>((_, reject) => {
    timer = setTimeout(() => {
      reject(new Error(`${label} timed out after ${timeoutMs}ms`));
    }, timeoutMs);
    timer.unref();
  });
  return Promise.race([promise, timeoutPromise]).finally(() => {
    if (timer !== undefined) {
      clearTimeout(timer);
    }
  });
}

/**
 * Dual-write `TelemetryLogger` that stamps `timestamp` once per call and
 * forwards to each configured backend, isolating failures and bounding each
 * backend's teardown independently.
 */
export class TeeLogger implements TelemetryLogger {
  constructor(private readonly backends: readonly TeeBackend[]) {}

  async logApiCall(
    data: ApiCallData,
    options?: TelemetryWriteOptions
  ): Promise<void> {
    const timestamp = options?.timestamp ?? Date.now();
    await Promise.allSettled(
      this.backends.map((b) =>
        b.logger.logApiCall(data, { timestamp }).catch((err: unknown) => {
          console.error(`[TeeLogger:${b.name}] logApiCall error:`, err);
        })
      )
    );
  }

  async logServerHealth(
    data: NodeJS.MemoryUsage,
    options?: TelemetryWriteOptions
  ): Promise<void> {
    const timestamp = options?.timestamp ?? Date.now();
    await Promise.allSettled(
      this.backends.map((b) =>
        b.logger.logServerHealth(data, { timestamp }).catch((err: unknown) => {
          console.error(`[TeeLogger:${b.name}] logServerHealth error:`, err);
        })
      )
    );
  }

  async teardown(): Promise<void> {
    const results = await Promise.allSettled(
      this.backends.map((b) => {
        const p = b.logger.teardown();
        return b.teardownTimeoutMs !== undefined
          ? runWithTimeout(p, b.teardownTimeoutMs, `${b.name} teardown`)
          : p;
      })
    );
    for (let i = 0; i < results.length; i++) {
      const res = results[i];
      if (res.status === "rejected") {
        console.error(
          `[TeeLogger:${this.backends[i].name}] teardown error:`,
          res.reason
        );
      }
    }
  }
}
