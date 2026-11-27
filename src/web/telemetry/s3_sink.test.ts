import http from "node:http";
import { unlinkSync } from "node:fs";
import {
  chmod,
  mkdir,
  mkdtemp,
  readdir,
  realpath,
  rm,
  stat,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { gunzipSync } from "node:zlib";
import { parseTelemetryStorageUri, sha256Hex } from "@/common/s3";
import { S3TelemetrySink } from "@/web/telemetry/s3_sink";
import {
  formatSegmentFilename,
  leaseFilename,
  recoverOrphanedSegments,
  TelemetrySpool,
  validateTelemetrySource,
} from "@/web/telemetry/spool";
import { TeeLogger } from "@/web/telemetry/tee_logger";
import type { TelemetryLogger } from "@/web/telemetry/telemetry";
import { drainTelemetrySpool } from "@/web/telemetry/telemetry_drain";
import { TelemetryUploader } from "@/web/telemetry/uploader";
import { S3Client } from "@/common/s3";

function makeMemUsage(): NodeJS.MemoryUsage {
  return {
    rss: 100,
    heapTotal: 50,
    heapUsed: 30,
    external: 5,
    arrayBuffers: 2,
  };
}

describe("Telemetry v2 S3 sink, spool, uploader, tee, drain", () => {
  let tmpDir: string;
  let server: http.Server;
  let storageUri: string;
  const objects = new Map<
    string,
    { body: Buffer; headers: Record<string, string> }
  >();
  let putOverride:
    | ((
        key: string,
        req: http.IncomingMessage,
        body: Buffer
      ) => { status: number; text?: string } | null)
    | null = null;
  const putRequests: Array<{ key: string; headers: http.IncomingHttpHeaders }> =
    [];

  beforeEach(async () => {
    tmpDir = await realpath(await mkdtemp(join(tmpdir(), "morcus-s3-sink-")));
    objects.clear();
    putRequests.length = 0;
    putOverride = null;

    server = http.createServer((req, res) => {
      const auth = req.headers.authorization ?? "";
      if (!auth.startsWith("AWS4-HMAC-SHA256 ")) {
        res.statusCode = 403;
        res.end("Missing SigV4");
        return;
      }
      const parsedUrl = new URL(req.url ?? "/", "http://127.0.0.1");
      const cleanPath = decodeURIComponent(parsedUrl.pathname).replace(
        /^\/+/,
        ""
      );
      const slashIdx = cleanPath.indexOf("/");
      const bucket = slashIdx === -1 ? cleanPath : cleanPath.slice(0, slashIdx);
      const key = slashIdx === -1 ? "" : cleanPath.slice(slashIdx + 1);
      const objId = `${bucket}/${key}`;

      if (req.method === "HEAD") {
        const found = objects.get(objId);
        if (!found) {
          res.statusCode = 404;
          res.end();
          return;
        }
        for (const [k, v] of Object.entries(found.headers)) {
          res.setHeader(k, v);
        }
        res.setHeader("Content-Length", String(found.body.length));
        res.statusCode = 200;
        res.end();
        return;
      }

      if (req.method === "PUT") {
        const chunks: Buffer[] = [];
        req.on("data", (c: Buffer) => chunks.push(c));
        req.on("end", () => {
          const body = Buffer.concat(chunks);
          putRequests.push({ key, headers: req.headers });
          if (putOverride) {
            const override = putOverride(key, req, body);
            if (override) {
              res.statusCode = override.status;
              res.end(override.text ?? "");
              return;
            }
          }
          if (req.headers["if-none-match"] === "*" && objects.has(objId)) {
            res.statusCode = 412;
            res.end("PreconditionFailed");
            return;
          }
          const storedHeaders: Record<string, string> = {};
          for (const [k, v] of Object.entries(req.headers)) {
            if (k.startsWith("x-amz-meta-") && typeof v === "string") {
              storedHeaders[k] = v;
            }
          }
          objects.set(objId, { body, headers: storedHeaders });
          res.statusCode = 200;
          res.end();
        });
        return;
      }

      res.statusCode = 405;
      res.end();
    });

    await new Promise<void>((resolve) =>
      server.listen(0, "127.0.0.1", () => resolve())
    );
    const addr = server.address();
    const port = typeof addr === "object" && addr ? addr.port : 0;
    storageUri = `http://testKey:testSecret@127.0.0.1:${port}/morcus-telemetry`;
  });

  afterEach(async () => {
    await new Promise<void>((resolve) => server.close(() => resolve()));
    await rm(tmpDir, { recursive: true, force: true });
  });

  describe("TelemetrySpool", () => {
    it("validates DB_SOURCE against traversal and reserved names", () => {
      expect(validateTelemetrySource("prod-1.0_a")).toBe("prod-1.0_a");
      for (const bad of ["", ".", "..", "a/b", "quarantine", "bad space"]) {
        expect(() => validateTelemetrySource(bad)).toThrow(/Invalid DB_SOURCE/);
      }
    });

    it("enforces persistent mount check when requireMount is true", async () => {
      const mountInfoPath = join(tmpDir, "mountinfo");
      await writeFile(mountInfoPath, "1 0 0:1 / / rw - overlay overlay rw\n");
      const spool = new TelemetrySpool({
        spoolRoot: tmpDir,
        source: "prod",
        requireMount: true,
        mountInfoPath,
      });
      await expect(spool.init()).rejects.toThrow(
        /not on a persistent mounted volume/
      );
    });

    it("rotates segments on UTC hour boundary and max segment size", async () => {
      let currentMs = Date.UTC(2026, 10, 17, 4, 50, 0);
      let closedCount = 0;
      const spool = new TelemetrySpool({
        spoolRoot: tmpDir,
        source: "prod",
        bootId: "boot1",
        maxSegmentBytes: 120,
        requireMount: false,
        now: () => currentMs,
        onSegmentClosed: () => closedCount++,
      });
      await spool.init();

      // Write 1 row in hour 04:xx
      await spool.writeRow("ApiCalls", { name: "/a", n: 1 }, currentMs);
      // Advance to next UTC hour (05:05) -> triggers hour-boundary rotation
      currentMs = Date.UTC(2026, 10, 17, 5, 5, 0);
      await spool.writeRow("ApiCalls", { name: "/b", n: 2 }, currentMs);
      // Write a large row exceeding 120 bytes total -> rotates segment 2
      await spool.writeRow(
        "ApiCalls",
        { name: "/c", pad: "x".repeat(120) },
        currentMs
      );
      await spool.closeAllActive();
      await spool.removeOwnLease();

      const files = (await readdir(join(tmpDir, "prod"))).sort();
      expect(files).toEqual([
        "closed--ApiCalls--2026-11-17--boot1-000001.jsonl",
        "closed--ApiCalls--2026-11-17--boot1-000002.jsonl",
        "closed--ApiCalls--2026-11-17--boot1-000003.jsonl",
      ]);
      expect(closedCount).toBe(3);
    });

    it("recovers orphaned segments when lease is missing or stale, leaving fresh leases alone", async () => {
      const sourceDir = join(tmpDir, "prod");
      await mkdir(sourceDir, { recursive: true });
      const nowMs = 1_000_000;

      const missingLeaseOpen = formatSegmentFilename({
        state: "open",
        collection: "ApiCalls",
        dt: "2026-11-17",
        bootId: "deadNoLease",
        seq: 1,
      });
      const staleLeaseOpen = formatSegmentFilename({
        state: "open",
        collection: "ServerHealth",
        dt: "2026-11-17",
        bootId: "deadStale",
        seq: 1,
      });
      const freshLeaseOpen = formatSegmentFilename({
        state: "open",
        collection: "ApiCalls",
        dt: "2026-11-17",
        bootId: "aliveOther",
        seq: 1,
      });
      const ownOpen = formatSegmentFilename({
        state: "open",
        collection: "ApiCalls",
        dt: "2026-11-17",
        bootId: "ownBoot",
        seq: 1,
      });

      for (const f of [
        missingLeaseOpen,
        staleLeaseOpen,
        freshLeaseOpen,
        ownOpen,
      ]) {
        await writeFile(join(sourceDir, f), '{"ok":1}\n');
      }
      await writeFile(
        join(sourceDir, leaseFilename("deadStale")),
        JSON.stringify({ updatedAtMs: nowMs - 40_000 })
      );
      await writeFile(
        join(sourceDir, leaseFilename("aliveOther")),
        JSON.stringify({ updatedAtMs: nowMs - 5_000 })
      );
      await writeFile(
        join(sourceDir, leaseFilename("ownBoot")),
        JSON.stringify({ updatedAtMs: nowMs - 40_000 })
      );

      const res = await recoverOrphanedSegments({
        sourceDir,
        ownBootId: "ownBoot",
        nowMs,
        leaseStaleAgeMs: 30_000,
      });
      expect(res).toEqual({ recoveredFiles: 2, removedLeases: 1 });

      const entries = (await readdir(sourceDir)).sort();
      expect(entries).toEqual([
        ".lease--aliveOther",
        ".lease--ownBoot",
        "closed--ApiCalls--2026-11-17--deadNoLease-000001.jsonl",
        "closed--ServerHealth--2026-11-17--deadStale-000001.jsonl",
        freshLeaseOpen,
        ownOpen,
      ]);
    });

    it("evicts oldest ApiCalls before ServerHealth and counts dropped rows", async () => {
      const sourceDir = join(tmpDir, "prod");
      await mkdir(sourceDir, { recursive: true });
      // Pre-populate two closed ApiCalls segments and one closed ServerHealth segment.
      const row = `${JSON.stringify({ a: "x".repeat(40) })}\n`;
      const rowBytes = Buffer.byteLength(row);
      await writeFile(
        join(sourceDir, "closed--ApiCalls--2026-11-16--old-000001.jsonl"),
        row.repeat(3)
      );
      await writeFile(
        join(sourceDir, "closed--ApiCalls--2026-11-17--old-000002.jsonl"),
        row.repeat(3)
      );
      await writeFile(
        join(sourceDir, "closed--ServerHealth--2026-11-16--old-000001.jsonl"),
        row.repeat(2)
      );

      const spool = new TelemetrySpool({
        spoolRoot: tmpDir,
        source: "prod",
        bootId: "b1",
        maxSpoolBytes: rowBytes * 6,
        healthReserveBytes: rowBytes * 3,
        requireMount: false,
      });
      await spool.init();
      const logSpy = jest.spyOn(console, "error").mockImplementation(() => {});
      try {
        // Writing a ServerHealth row pushes total over 6*rowBytes -> evicts oldest ApiCalls first.
        const ok = await spool.writeRow("ServerHealth", { a: "x".repeat(40) });
        expect(ok).toBe(true);
        expect(spool.takeDroppedRows()).toBe(3);

        const entries = await readdir(sourceDir);
        expect(entries).not.toContain(
          "closed--ApiCalls--2026-11-16--old-000001.jsonl"
        );
        expect(entries).toContain(
          "closed--ServerHealth--2026-11-16--old-000001.jsonl"
        );
      } finally {
        logSpy.mockRestore();
        await spool.closeAllActive();
        await spool.removeOwnLease();
      }
    });

    it("recreates WriteStream on error and enforces writableLength cap without throwing", async () => {
      const logSpy = jest.spyOn(console, "error").mockImplementation(() => {});
      const spool = new TelemetrySpool({
        spoolRoot: tmpDir,
        source: "prod",
        bootId: "b1",
        writeBufferCapBytes: 10,
        requireMount: false,
      });
      await spool.init();
      try {
        // First row creates the stream (writableLength starts 0 < 10)
        expect(await spool.writeRow("ApiCalls", { k: "1" })).toBe(true);
        // Immediately writing again while buffered > 10 B triggers cap
        const wroteSecond = await spool.writeRow("ApiCalls", { k: "2" });
        if (!wroteSecond) {
          expect(spool.takeDroppedRows()).toBeGreaterThanOrEqual(1);
        }

        // WriteStream error when directory is read-only recovers on next write.
        if (process.getuid?.() !== 0) {
          const roSpool = new TelemetrySpool({
            spoolRoot: tmpDir,
            source: "rotest",
            bootId: "b2",
            requireMount: false,
          });
          await roSpool.init();
          const roDir = join(tmpDir, "rotest");
          await chmod(roDir, 0o555);
          await expect(
            roSpool.writeRow("ApiCalls", { k: "fail" })
          ).resolves.toBe(true);
          // Let async WriteStream 'error' event fire.
          await new Promise((r) => setTimeout(r, 30));
          await chmod(roDir, 0o755);
          await expect(
            roSpool.writeRow("ApiCalls", { k: "recovered" })
          ).resolves.toBe(true);
          await roSpool.closeAllActive();
          await roSpool.removeOwnLease();
          const roFiles = await readdir(roDir);
          expect(roFiles.some((f) => f.startsWith("closed--ApiCalls--"))).toBe(
            true
          );
        }
      } finally {
        logSpy.mockRestore();
        await spool.closeAllActive();
        await spool.removeOwnLease();
      }
    });
  });

  describe("TelemetryUploader", () => {
    it("drops corrupt/unterminated lines, skips 0-row files, handles 412 match and 412 hash collision", async () => {
      const sourceDir = join(tmpDir, "prod");
      await mkdir(sourceDir, { recursive: true });
      const s3 = new S3Client(parseTelemetryStorageUri(storageUri)!);
      const uploader = new TelemetryUploader({
        s3,
        source: "prod",
        sourceDir,
        baseRetryDelayMs: 10,
        maxRetryDelayMs: 50,
      });

      // 1. 0-row / corrupt-only file -> deleted without uploading
      const emptyFile = join(
        sourceDir,
        "closed--ApiCalls--2026-11-17--b1-000001.jsonl"
      );
      await writeFile(emptyFile, "{bad json\ncut-off-no-newline");

      // 2. Mixed valid + NUL + invalid + cut-off trailing fragment
      const valid1 =
        '{"name":"/dicts","status":200,"latencyMs":5,"timestamp":1,"source":"prod"}';
      const valid2 =
        '{"name":"/library","status":200,"latencyMs":3,"timestamp":2,"source":"prod"}';
      const mixedFile = join(
        sourceDir,
        "closed--ApiCalls--2026-11-17--b1-000002.jsonl"
      );
      await writeFile(
        mixedFile,
        `${valid1}\n{"bad":\u0000}\n{not-json\n${valid2}\n{"cut":true`
      );

      const warnSpy = jest.spyOn(console, "warn").mockImplementation(() => {});
      const logSpy = jest.spyOn(console, "log").mockImplementation(() => {});
      try {
        await uploader.runPass();

        const counters = uploader.takeCounters();
        expect(counters.corruptLines).toBe(5);
        expect(counters.uploadFailures).toBe(0);

        // Only b1-000002 was uploaded
        const expectedKey =
          "raw/source=prod/ApiCalls/dt=2026-11-17/b1-000002.jsonl.gz";
        const uploaded = objects.get(`morcus-telemetry/${expectedKey}`);
        expect(uploaded).toBeDefined();
        const cleanedText = `${valid1}\n${valid2}\n`;
        const expectedSha = sha256Hex(cleanedText);
        expect(uploaded!.headers["x-amz-meta-raw-sha256"]).toBe(expectedSha);
        expect(gunzipSync(uploaded!.body).toString("utf8")).toBe(cleanedText);
        expect(await readdir(sourceDir)).toEqual([]);
        expect(logSpy).toHaveBeenCalledWith(
          `[TelemetryUploader:prod] Uploaded ${expectedKey} (2 rows, ${
            uploaded!.body.byteLength
          } B)`
        );

        // 3. Re-delivering identical file -> 412 + HEAD hash match -> deleted locally without new key
        logSpy.mockClear();
        await writeFile(mixedFile, `${valid1}\n${valid2}\n`);
        const putsBefore = putRequests.length;
        await uploader.runPass();
        expect(putRequests.length).toBe(putsBefore + 1);
        expect(await readdir(sourceDir)).toEqual([]);
        expect(logSpy).toHaveBeenCalledWith(
          `[TelemetryUploader:prod] Uploaded ${expectedKey} (2 rows, ${
            uploaded!.body.byteLength
          } B) (412 identical skip)`
        );

        // 4. Same name with DIFFERENT content -> 412 + hash mismatch -> uploaded with -<hash8>
        logSpy.mockClear();
        const altLine =
          '{"name":"/corpus","status":200,"latencyMs":9,"timestamp":3,"source":"prod"}\n';
        const altSha = sha256Hex(altLine);
        await writeFile(mixedFile, altLine);
        await uploader.runPass();
        const altKey = `raw/source=prod/ApiCalls/dt=2026-11-17/b1-000002-${altSha.slice(
          0,
          8
        )}.jsonl.gz`;
        const altUploaded = objects.get(`morcus-telemetry/${altKey}`);
        expect(altUploaded).toBeDefined();
        expect(await readdir(sourceDir)).toEqual([]);
        expect(logSpy).toHaveBeenCalledWith(
          `[TelemetryUploader:prod] Uploaded ${altKey} (1 rows, ${
            altUploaded!.body.byteLength
          } B)`
        );
      } finally {
        logSpy.mockRestore();
        warnSpy.mockRestore();
      }
    });

    it("quarantines permanent 4xx and continues queue, while stopping on retryable 5xx and 401/403", async () => {
      const sourceDir = join(tmpDir, "prod");
      await mkdir(sourceDir, { recursive: true });
      let nowMs = 100_000;
      const s3 = new S3Client(parseTelemetryStorageUri(storageUri)!);
      const uploader = new TelemetryUploader({
        s3,
        source: "prod",
        sourceDir,
        baseRetryDelayMs: 1_000,
        maxRetryDelayMs: 10_000,
        random: () => 0.5, // zero jitter
        now: () => nowMs,
      });

      const f1 = "closed--ApiCalls--2026-11-17--b1-000001.jsonl";
      const f2 = "closed--ApiCalls--2026-11-17--b1-000002.jsonl";
      const f3 = "closed--ApiCalls--2026-11-17--b1-000003.jsonl";
      for (const f of [f1, f2, f3]) {
        await writeFile(join(sourceDir, f), '{"ok":1}\n');
      }

      const errorSpy = jest
        .spyOn(console, "error")
        .mockImplementation(() => {});
      try {
        // f1 -> 400 (quarantine & continue); f2 -> 503 (stop queue, backoff 1000ms); f3 untouched!
        putOverride = (key) => {
          if (key.includes("b1-000001"))
            return { status: 400, text: "BadRequest" };
          if (key.includes("b1-000002"))
            return { status: 503, text: "SlowDown" };
          return null;
        };
        await uploader.runPass();
        expect(await readdir(join(sourceDir, "quarantine"))).toEqual([f1]);
        expect(objects.size).toBe(0);
        expect(uploader.takeCounters().uploadFailures).toBe(2);

        // Within backoff (nowMs + 500 < 1000), runPass is a no-op
        nowMs += 500;
        const callsBefore = putRequests.length;
        await uploader.runPass();
        expect(putRequests.length).toBe(callsBefore);

        // After backoff expires, 403 stops at maxDelay (10_000ms)
        nowMs += 1_000;
        putOverride = () => ({ status: 403, text: "Forbidden" });
        await uploader.runPass();
        expect(uploader.takeCounters().uploadFailures).toBe(1);

        // At +5000ms still backed off (max delay is 10_000ms)
        nowMs += 5_000;
        const callsAt5s = putRequests.length;
        await uploader.runPass();
        expect(putRequests.length).toBe(callsAt5s);

        // At +5000ms more (total +10_000ms), succeeds on f2 and f3!
        nowMs += 5_000;
        putOverride = null;
        await uploader.runPass();
        expect(objects.size).toBe(2);
      } finally {
        errorSpy.mockRestore();
      }
    });

    it("backs off at max delay and retries instead of quarantining on HTTP 404 (NoSuchBucket)", async () => {
      const sourceDir = join(tmpDir, "prod");
      await mkdir(sourceDir, { recursive: true });
      let nowMs = 100_000;
      const s3 = new S3Client(parseTelemetryStorageUri(storageUri)!);
      const uploader = new TelemetryUploader({
        s3,
        source: "prod",
        sourceDir,
        baseRetryDelayMs: 1_000,
        maxRetryDelayMs: 10_000,
        random: () => 0.5,
        now: () => nowMs,
      });

      const f1 = "closed--ApiCalls--2026-11-17--b1-000001.jsonl";
      const f2 = "closed--ApiCalls--2026-11-17--b1-000002.jsonl";
      await writeFile(join(sourceDir, f1), '{"ok":1}\n');
      await writeFile(join(sourceDir, f2), '{"ok":2}\n');

      const errorSpy = jest
        .spyOn(console, "error")
        .mockImplementation(() => {});
      try {
        putOverride = () => ({ status: 404, text: "NoSuchBucket" });
        await uploader.runPass();
        expect(uploader.takeCounters().uploadFailures).toBe(1);
        expect((await readdir(sourceDir)).sort()).toEqual([f1, f2]);
        await expect(readdir(join(sourceDir, "quarantine"))).rejects.toThrow();

        // Within max backoff (5s < 10s), runPass is skipped.
        nowMs += 5_000;
        const putsBefore = putRequests.length;
        await uploader.runPass();
        expect(putRequests.length).toBe(putsBefore);

        // Once 10s max delay elapses and bucket exists, both segments upload.
        nowMs += 5_000;
        putOverride = null;
        await uploader.runPass();
        expect(objects.size).toBe(2);
        expect(await readdir(sourceDir)).toEqual([]);
      } finally {
        errorSpy.mockRestore();
      }
    });
  });

  describe("S3TelemetrySink & TeeLogger & telemetry-drain", () => {
    const savedCommit = process.env.COMMIT_ID;
    afterEach(() => {
      if (savedCommit === undefined) delete process.env.COMMIT_ID;
      else process.env.COMMIT_ID = savedCommit;
    });

    it("stamps build, bootId, spool gauges, traffic counters, and matches Mongo via TeeLogger", async () => {
      process.env.COMMIT_ID = "commit123";
      const s3Sink = await S3TelemetrySink.create({
        s3Config: parseTelemetryStorageUri(storageUri)!,
        source: "prod",
        bootId: "bootXYZ",
        spoolRoot: tmpDir,
        requireMount: false,
        disableBackgroundTimers: true,
      });

      const mongoCalls: unknown[] = [];
      const mongoHealths: unknown[] = [];
      const fakeMongo: TelemetryLogger = {
        logApiCall: async (d, opts) => {
          mongoCalls.push({ ...d, timestamp: opts?.timestamp });
        },
        logServerHealth: async (d, opts) => {
          mongoHealths.push({ ...d, timestamp: opts?.timestamp });
        },
        teardown: async () => {},
      };

      const tee = new TeeLogger([
        { name: "mongo", logger: fakeMongo, teardownTimeoutMs: 100 },
        { name: "s3", logger: s3Sink, teardownTimeoutMs: 5_000 },
      ]);

      await tee.logApiCall({
        name: "/dicts",
        status: 200,
        latencyMs: 12,
        userAgent: "Mozilla/5.0 Chrome/128.0.0.0",
      });
      await tee.logApiCall({
        name: "POST /macronizer",
        status: 200,
        latencyMs: 40,
        userAgent: "Googlebot/2.1",
      });
      await tee.logServerHealth(makeMemUsage());
      await tee.teardown();

      // Both human and bot calls passed to mongo with the exact same timestamp
      expect(mongoCalls).toHaveLength(2);
      expect(mongoHealths).toHaveLength(1);
      const mongoHealthTs = (mongoHealths[0] as { timestamp: number })
        .timestamp;

      // Verify uploaded S3 objects
      const keys = [...objects.keys()];
      expect(keys).toHaveLength(2);
      const apiKey = keys.find((k) => k.includes("/ApiCalls/"))!;
      const healthKey = keys.find((k) => k.includes("/ServerHealth/"))!;

      const apiRow = JSON.parse(
        gunzipSync(objects.get(apiKey)!.body).toString("utf8").trim()
      );
      expect(apiRow).toMatchObject({
        name: "/dicts",
        status: 200,
        latencyMs: 12,
        source: "prod",
        build: "commit123",
        timestamp: (mongoCalls[0] as { timestamp: number }).timestamp,
      });

      const healthRow = JSON.parse(
        gunzipSync(objects.get(healthKey)!.body).toString("utf8").trim()
      );
      expect(healthRow).toMatchObject({
        rss: 100,
        bootId: "bootXYZ",
        build: "commit123",
        source: "prod",
        timestamp: mongoHealthTs,
        humanRequests: 1,
        humanLatencyMs: 12,
        botRequests: 1,
        botLatencyMs: 40,
        botHeavyRequests: 1,
        botHeavyLatencyMs: 40,
        spoolBytes: expect.any(Number),
        spoolSegments: 0,
        oldestPendingAgeSec: 0,
        uploadFailures: 0,
        droppedRows: 0,
        corruptLines: 0,
      });
    });

    it("teardown bounds slow backends independently", async () => {
      let s3Closed = false;
      const slowMongo: TelemetryLogger = {
        logApiCall: async () => {},
        logServerHealth: async () => {},
        teardown: () => new Promise(() => {}), // hangs forever
      };
      const fastS3: TelemetryLogger = {
        logApiCall: async () => {},
        logServerHealth: async () => {},
        teardown: async () => {
          s3Closed = true;
        },
      };
      const tee = new TeeLogger([
        { name: "mongo", logger: slowMongo, teardownTimeoutMs: 50 },
        { name: "s3", logger: fastS3, teardownTimeoutMs: 500 },
      ]);
      const errorSpy = jest
        .spyOn(console, "error")
        .mockImplementation(() => {});
      try {
        await tee.teardown();
        expect(s3Closed).toBe(true);
        expect(errorSpy).toHaveBeenCalledWith(
          "[TeeLogger:mongo] teardown error:",
          expect.any(Error)
        );
      } finally {
        errorSpy.mockRestore();
      }
    });

    it("drainTelemetrySpool uploads closed and stale-lease files across sources and respects --force", async () => {
      const prodDir = join(tmpDir, "prod");
      const devDir = join(tmpDir, "dev-morcus");
      await mkdir(prodDir, { recursive: true });
      await mkdir(devDir, { recursive: true });

      const closedFile = "closed--ApiCalls--2026-11-17--b1-000001.jsonl";
      const activeOpenFile = "open--ApiCalls--2026-11-17--live1-000001.jsonl";
      await writeFile(join(prodDir, closedFile), '{"name":"/a"}\n');
      await writeFile(join(devDir, activeOpenFile), '{"name":"/b"}\n');
      await writeFile(
        join(devDir, leaseFilename("live1")),
        JSON.stringify({ updatedAtMs: Date.now() })
      );

      const logSpy = jest.spyOn(console, "log").mockImplementation(() => {});
      const errSpy = jest.spyOn(console, "error").mockImplementation(() => {});
      try {
        // Without --force: closedFile uploads, activeOpenFile remains -> remainingFiles non-empty
        const first = await drainTelemetrySpool({
          spoolRoot: tmpDir,
          storageUri,
          force: false,
        });
        expect(first.sourcesProcessed).toBe(2);
        expect(first.remainingFiles).toEqual([join(devDir, activeOpenFile)]);
        expect(
          objects.has(
            "morcus-telemetry/raw/source=prod/ApiCalls/dt=2026-11-17/b1-000001.jsonl.gz"
          )
        ).toBe(true);

        // With --force: activeOpenFile is closed and uploaded -> remainingFiles empty
        const second = await drainTelemetrySpool({
          spoolRoot: tmpDir,
          storageUri,
          force: true,
        });
        expect(second.remainingFiles).toEqual([]);
        expect(
          objects.has(
            "morcus-telemetry/raw/source=dev-morcus/ApiCalls/dt=2026-11-17/live1-000001.jsonl.gz"
          )
        ).toBe(true);
        const devStat = await stat(devDir);
        expect(devStat.isDirectory()).toBe(true);
      } finally {
        logSpy.mockRestore();
        errSpy.mockRestore();
      }
    });

    it("drainTelemetrySpool skips lost+found and invalid source directories with a warning", async () => {
      const prodDir = join(tmpDir, "prod");
      await mkdir(prodDir, { recursive: true });
      await mkdir(join(tmpDir, "lost+found"), { recursive: true });
      await mkdir(join(tmpDir, "quarantine"), { recursive: true });
      await writeFile(
        join(prodDir, "closed--ApiCalls--2026-11-17--b1-000001.jsonl"),
        '{"name":"/ok"}\n'
      );

      const logSpy = jest.spyOn(console, "log").mockImplementation(() => {});
      const warnSpy = jest.spyOn(console, "warn").mockImplementation(() => {});
      try {
        const result = await drainTelemetrySpool({
          spoolRoot: tmpDir,
          storageUri,
          force: false,
        });
        expect(result.sourcesProcessed).toBe(1);
        expect(result.remainingFiles).toEqual([]);
        expect(
          objects.has(
            "morcus-telemetry/raw/source=prod/ApiCalls/dt=2026-11-17/b1-000001.jsonl.gz"
          )
        ).toBe(true);
        const warned = warnSpy.mock.calls.flat().join(" ");
        expect(warned).toContain("lost+found");
      } finally {
        logSpy.mockRestore();
        warnSpy.mockRestore();
      }
    });

    it("handles concurrent file deletion (ENOENT) and readdir EACCES without unhandled rejections", async () => {
      const sourceDir = join(tmpDir, "prod");
      await mkdir(sourceDir, { recursive: true });
      const s3 = new S3Client(parseTelemetryStorageUri(storageUri)!);
      const uploader = new TelemetryUploader({
        s3,
        source: "prod",
        sourceDir,
        baseRetryDelayMs: 10,
        maxRetryDelayMs: 50,
      });

      const unhandled: unknown[] = [];
      const onUnhandled = (reason: unknown) => unhandled.push(reason);
      process.on("unhandledRejection", onUnhandled);
      const errSpy = jest.spyOn(console, "error").mockImplementation(() => {});
      try {
        const f1 = "closed--ApiCalls--2026-11-17--b1-000001.jsonl";
        const f2 = "closed--ApiCalls--2026-11-17--b1-000002.jsonl";
        const f3 = "closed--ApiCalls--2026-11-17--b1-000003.jsonl";
        for (const f of [f1, f2, f3]) {
          await writeFile(join(sourceDir, f), '{"ok":1}\n');
        }

        // Delete f2 mid-pass while f1 is uploading -> ENOENT on f2 must continue to f3.
        putOverride = (key) => {
          if (key.includes("b1-000001")) {
            unlinkSync(join(sourceDir, f2));
          }
          return null;
        };
        await uploader.runPass();
        expect(objects.size).toBe(2);
        expect(uploader.takeCounters().uploadFailures).toBe(0);

        // EACCES on readdir must not reject or crash the process.
        if (process.getuid?.() !== 0) {
          await chmod(sourceDir, 0o000);
          await expect(uploader.runPass()).resolves.toBeUndefined();
          await chmod(sourceDir, 0o755);
          expect(uploader.takeCounters().uploadFailures).toBe(1);
        }

        await new Promise((r) => setTimeout(r, 20));
        expect(unhandled).toEqual([]);
      } finally {
        process.off("unhandledRejection", onUnhandled);
        await chmod(sourceDir, 0o755).catch(() => {});
        errSpy.mockRestore();
      }
    });

    it("treats 412 followed by HEAD 404 as retryable rather than quarantining", async () => {
      const sourceDir = join(tmpDir, "prod");
      await mkdir(sourceDir, { recursive: true });
      let nowMs = 100_000;
      const s3 = new S3Client(parseTelemetryStorageUri(storageUri)!);
      const uploader = new TelemetryUploader({
        s3,
        source: "prod",
        sourceDir,
        baseRetryDelayMs: 500,
        maxRetryDelayMs: 2_000,
        random: () => 0.5,
        now: () => nowMs,
      });
      const f1 = "closed--ApiCalls--2026-11-17--b1-000001.jsonl";
      await writeFile(join(sourceDir, f1), '{"ok":1}\n');

      const errSpy = jest.spyOn(console, "error").mockImplementation(() => {});
      try {
        // Return 412 even though object does not exist in objects (so HEAD returns 404).
        putOverride = () => ({ status: 412, text: "PreconditionFailed" });
        await uploader.runPass();
        expect(uploader.takeCounters().uploadFailures).toBe(1);
        expect(await readdir(sourceDir)).toEqual([f1]);

        nowMs += 600;
        putOverride = null;
        await uploader.runPass();
        expect(objects.size).toBe(1);
        expect(await readdir(sourceDir)).toEqual([]);
      } finally {
        errSpy.mockRestore();
      }
    });

    it("teardown waits for an in-flight upload pass and still uploads newly closed final segments", async () => {
      const sourceDir = join(tmpDir, "prod");
      await mkdir(sourceDir, { recursive: true });
      const preSeeded = "closed--ApiCalls--2026-11-17--prev-000001.jsonl";
      await writeFile(join(sourceDir, preSeeded), '{"name":"/pre"}\n');

      let releasePut!: () => void;
      const putStarted = new Promise<void>((resolve) => {
        server.removeAllListeners("request");
        server.on("request", (req, res) => {
          const parsedUrl = new URL(req.url ?? "/", "http://127.0.0.1");
          const cleanPath = decodeURIComponent(parsedUrl.pathname).replace(
            /^\/+/,
            ""
          );
          const slashIdx = cleanPath.indexOf("/");
          const bucket =
            slashIdx === -1 ? cleanPath : cleanPath.slice(0, slashIdx);
          const key = slashIdx === -1 ? "" : cleanPath.slice(slashIdx + 1);
          const objId = `${bucket}/${key}`;
          if (req.method === "PUT") {
            const chunks: Buffer[] = [];
            req.on("data", (c: Buffer) => chunks.push(c));
            req.on("end", () => {
              const finishPut = () => {
                objects.set(objId, {
                  body: Buffer.concat(chunks),
                  headers: {},
                });
                res.statusCode = 200;
                res.end();
              };
              if (key.includes("prev-000001")) {
                releasePut = finishPut;
                resolve();
              } else {
                finishPut();
              }
            });
            return;
          }
          res.statusCode = 404;
          res.end();
        });
      });

      const logSpy = jest.spyOn(console, "log").mockImplementation(() => {});
      try {
        const sink = await S3TelemetrySink.create({
          s3Config: parseTelemetryStorageUri(storageUri)!,
          source: "prod",
          bootId: "finalBoot",
          spoolRoot: tmpDir,
          requireMount: false,
          startupOrphanDelayMs: 60_000,
          maintenanceIntervalMs: 60_000,
          teardownUploadTimeoutMs: 5_000,
        });

        await putStarted;
        // Write final rows while the pre-seeded pass is still in flight.
        await sink.logApiCall({ name: "/final", status: 200, latencyMs: 3 });
        const teardownPromise = sink.teardown();
        await new Promise((r) => setTimeout(r, 20));
        releasePut();
        await teardownPromise;

        const keys = [...objects.keys()];
        expect(keys.some((k) => k.includes("prev-000001"))).toBe(true);
        expect(keys.some((k) => k.includes("finalBoot-"))).toBe(true);
      } finally {
        logSpy.mockRestore();
      }
    });

    it("caches full-spool state to skip repeated directory scans on ApiCalls", async () => {
      let nowMs = 100_000;
      const errSpy = jest.spyOn(console, "error").mockImplementation(() => {});
      const enforceSpy = jest.spyOn(
        TelemetrySpool.prototype as unknown as {
          enforceBudgetImpl: () => Promise<boolean>;
        },
        "enforceBudgetImpl"
      );
      const spool = new TelemetrySpool({
        spoolRoot: tmpDir,
        source: "prod",
        bootId: "b1",
        maxSpoolBytes: 250,
        healthReserveBytes: 100,
        fullSpoolBackoffMs: 5_000,
        requireMount: false,
        now: () => nowMs,
      });
      await spool.init();
      try {
        // Fill open ApiCalls segment close to 150B limit so nothing is evictable.
        expect(
          await spool.writeRow("ApiCalls", { pad: "x".repeat(100) }, nowMs)
        ).toBe(true);
        enforceSpy.mockClear();

        // First over-budget write triggers a scan; subsequent ones within 5s do not.
        expect(
          await spool.writeRow("ApiCalls", { pad: "y".repeat(60) }, nowMs)
        ).toBe(false);
        expect(enforceSpy).toHaveBeenCalledTimes(1);

        expect(
          await spool.writeRow("ApiCalls", { pad: "z".repeat(60) }, nowMs)
        ).toBe(false);
        expect(
          await spool.writeRow("ApiCalls", { pad: "w".repeat(60) }, nowMs)
        ).toBe(false);
        expect(enforceSpy).toHaveBeenCalledTimes(1);
        expect(spool.takeDroppedRows()).toBe(3);

        // Once the 5s full-spool backoff elapses, it scans again.
        nowMs += 5_001;
        expect(
          await spool.writeRow("ApiCalls", { pad: "v".repeat(60) }, nowMs)
        ).toBe(false);
        expect(enforceSpy).toHaveBeenCalledTimes(2);
        expect(spool.takeDroppedRows()).toBe(1);

        // ServerHealth still forces a scan/write and reserves its 100B budget.
        expect(await spool.writeRow("ServerHealth", { ok: 1 }, nowMs)).toBe(
          true
        );
      } finally {
        enforceSpy.mockRestore();
        errSpy.mockRestore();
        await spool.closeAllActive();
        await spool.removeOwnLease();
      }
    });
  });
});
