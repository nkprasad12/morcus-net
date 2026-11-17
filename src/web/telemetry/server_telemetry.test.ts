import http from "node:http";
import { mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  createGracefulShutdown,
  createServerTelemetryLogger,
  flushAndTeardownTelemetry,
  logTelemetryError,
} from "@/web/telemetry/server_telemetry";
import { TeeLogger } from "@/web/telemetry/tee_logger";
import { TelemetryLogger } from "@/web/telemetry/telemetry";

describe("server_telemetry wiring & shutdown", () => {
  let tmpDir: string;

  beforeEach(async () => {
    tmpDir = await realpath(
      await mkdtemp(join(tmpdir(), "morcus-server-telemetry-"))
    );
  });

  afterEach(async () => {
    await rm(tmpDir, { recursive: true, force: true });
  });

  it("returns NoOp when URIs are unset and ConsoleLogger when CONSOLE_TELEMETRY is set", async () => {
    const logSpy = jest.fn();
    expect(
      await createServerTelemetryLogger({
        source: "prod",
        log: logSpy,
      })
    ).toBe(TelemetryLogger.NoOp);

    expect(
      await createServerTelemetryLogger({
        source: "prod",
        consoleTelemetry: true,
        storageUri: "https://k:s@acct.r2.cloudflarestorage.com/bucket",
        log: logSpy,
      })
    ).toBe(TelemetryLogger.ConsoleLogger);
  });

  it("disables S3 sink on mount failure without crashing or leaking credentials", async () => {
    const mountInfoPath = join(tmpDir, "mountinfo");
    await writeFile(mountInfoPath, "1 0 0:1 / / rw - overlay overlay rw\n");
    const errSpy = jest.spyOn(console, "error").mockImplementation(() => {});
    const logSpy = jest.fn();
    try {
      const logger = await createServerTelemetryLogger({
        source: "prod",
        storageUri:
          "https://key1:topSecretPass@acct.r2.cloudflarestorage.com/bucket",
        spoolRoot: tmpDir,
        requireMount: true,
        mountInfoPath,
        log: logSpy,
      });
      expect(logger).toBe(TelemetryLogger.NoOp);
      expect(errSpy).toHaveBeenCalled();
      expect(errSpy.mock.calls.flat().join(" ")).not.toContain("topSecretPass");
    } finally {
      errSpy.mockRestore();
    }
  });

  it("creates TeeLogger when both Mongo and S3 are configured", async () => {
    const logSpy = jest.spyOn(console, "log").mockImplementation(() => {});
    const fakeMongo: TelemetryLogger = {
      logApiCall: async () => {},
      logServerHealth: async () => {},
      teardown: async () => {},
    };
    try {
      const logger = await createServerTelemetryLogger({
        source: "prod",
        mongodbUri: "mongodb://localhost:27017/test",
        storageUri: "http://k:s@127.0.0.1:9999/bucket",
        spoolRoot: tmpDir,
        requireMount: false,
        createMongo: async () => fakeMongo,
        log: () => {},
      });
      expect(logger).toBeInstanceOf(TeeLogger);
      await logger.teardown();

      // S3-only is also wrapped in TeeLogger so teardown timeout applies.
      const s3Only = await createServerTelemetryLogger({
        source: "prod",
        storageUri: "http://k:s@127.0.0.1:9999/bucket",
        spoolRoot: tmpDir,
        requireMount: false,
        log: () => {},
      });
      expect(s3Only).toBeInstanceOf(TeeLogger);
      await s3Only.teardown();
    } finally {
      logSpy.mockRestore();
    }
  });

  it("bounds teardown for single Mongo backend and sanitizes non-Error values in logTelemetryError", async () => {
    const errSpy = jest.spyOn(console, "error").mockImplementation(() => {});
    jest.useFakeTimers();
    try {
      logTelemetryError(
        "failed on https://user:secretToken@acct.r2.cloudflarestorage.com/bucket"
      );
      const errOut = errSpy.mock.calls.flat().join(" ");
      expect(errOut).not.toContain("secretToken");
      expect(errOut).toContain(
        "https://<redacted>@acct.r2.cloudflarestorage.com"
      );

      const hangingMongo: TelemetryLogger = {
        logApiCall: async () => {},
        logServerHealth: async () => {},
        teardown: () => new Promise<void>(() => {}),
      };
      const logger = await createServerTelemetryLogger({
        source: "prod",
        mongodbUri: "mongodb://localhost:27017/test",
        createMongo: async () => hangingMongo,
        log: () => {},
      });
      expect(logger).toBeInstanceOf(TeeLogger);

      let settled = false;
      const teardownPromise = logger.teardown().then(() => {
        settled = true;
      });
      jest.advanceTimersByTime(4_999);
      for (let i = 0; i < 10; i++) {
        await Promise.resolve();
      }
      expect(settled).toBe(false);
      jest.advanceTimersByTime(1);
      await teardownPromise;
      expect(settled).toBe(true);
    } finally {
      jest.useRealTimers();
      errSpy.mockRestore();
    }
  });

  it("cleanup handler is idempotent and flushAndTeardownTelemetry logs final ServerHealth before teardown", async () => {
    const closeFn = jest.fn((cb?: () => void) => cb?.());
    const fakeServer = {
      close: closeFn,
      getConnections: jest.fn(),
      closeAllConnections: jest.fn(),
    } as unknown as http.Server;

    const logs: string[] = [];
    const cleanup = createGracefulShutdown(fakeServer, (m) => logs.push(m));
    cleanup("SIGTERM");
    cleanup("SIGINT");
    cleanup("SIGTERM");
    expect(closeFn).toHaveBeenCalledTimes(1);

    const events: string[] = [];
    const mockLogger: TelemetryLogger = {
      logApiCall: async () => {
        events.push("api");
      },
      logServerHealth: async () => {
        events.push("health");
      },
      teardown: async () => {
        events.push("teardown");
      },
    };
    setImmediate(() => {
      void mockLogger.logApiCall({ name: "/last", status: 200, latencyMs: 1 });
    });
    await flushAndTeardownTelemetry(Promise.resolve(mockLogger));
    expect(events).toEqual(["api", "health", "teardown"]);
  });
});
