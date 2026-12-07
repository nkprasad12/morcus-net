import http from "node:http";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import {
  chmod,
  mkdir,
  mkdtemp,
  readFile,
  realpath,
  rm,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { gzipSync } from "node:zlib";
import { parseTelemetryStorageUri, S3Client } from "@/common/s3";
import {
  loadTelemetryUriVar,
  parseDotenvContent,
} from "@/scripts/telemetry/env";
import {
  checkSourceStaleness,
  diffMirrorObjects,
  diffParquetPartitions,
  parseRawObjectKey,
  partitionKey,
  STALE_HEALTH_THRESHOLD_MS,
} from "@/scripts/telemetry/manifest";
import {
  checkTelemetry,
  launchTelemetryDashboard,
  listTelemetrySources,
  queryTelemetry,
  syncTelemetry,
} from "@/scripts/telemetry/telemetry_cli";

function escapeXml(text: string): string {
  return text
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/'/g, "&apos;")
    .replace(/"/g, "&quot;");
}

describe("PR 2 telemetry CLI (env, manifest, sync, query, sources)", () => {
  let tmpDir: string;

  beforeEach(async () => {
    tmpDir = await realpath(await mkdtemp(join(tmpdir(), "morcus-telem-cli-")));
  });

  afterEach(async () => {
    await rm(tmpDir, { recursive: true, force: true });
  });

  describe("env loader", () => {
    it("parses .env.telemetry and refuses missing or malformed URIs without leaking secrets", async () => {
      const envPath = join(tmpDir, ".env.telemetry");
      await writeFile(
        envPath,
        [
          "# comment",
          'TELEMETRY_READ_URI="https://readKey:super%2Fsecret@acct.r2.cloudflarestorage.com/telem?region=auto"',
          "TELEMETRY_WRITE_URI=https://writeKey:wSecret@acct.r2.cloudflarestorage.com/telem",
        ].join("\n")
      );

      expect(parseDotenvContent('A="1"\n# c\nB=2\n')).toEqual({
        A: "1",
        B: "2",
      });
      expect(
        loadTelemetryUriVar("TELEMETRY_READ_URI", {
          envTelemetryPath: envPath,
          fallbackEnv: {},
        })
      ).toEqual({
        endpoint: "https://acct.r2.cloudflarestorage.com",
        bucket: "telem",
        accessKeyId: "readKey",
        secretAccessKey: "super/secret",
        region: "auto",
      });

      const badEnvPath = join(tmpDir, ".env.bad");
      await writeFile(
        badEnvPath,
        "TELEMETRY_READ_URI=https://k:leakedSecret@acct.r2.cloudflarestorage.com/\n"
      );
      try {
        loadTelemetryUriVar("TELEMETRY_READ_URI", {
          envTelemetryPath: badEnvPath,
          fallbackEnv: {},
        });
        throw new Error("Expected loadTelemetryUriVar to throw");
      } catch (err) {
        expect(String(err)).not.toContain("leakedSecret");
        expect(String(err)).toMatch(/Failed to parse TELEMETRY_READ_URI/);
      }

      expect(() =>
        loadTelemetryUriVar("TELEMETRY_READ_URI", {
          envTelemetryPath: join(tmpDir, ".missing"),
          fallbackEnv: {},
        })
      ).toThrow(/\.env\.telemetry/);
    });
  });

  describe("manifest diffing & staleness", () => {
    it("parses raw object keys and marks ClientEvents as non-Parquet", () => {
      expect(
        parseRawObjectKey(
          "raw/source=prod/ApiCalls/dt=2026-11-17/b1-000001.jsonl.gz"
        )
      ).toEqual({
        key: "raw/source=prod/ApiCalls/dt=2026-11-17/b1-000001.jsonl.gz",
        relPath: "source=prod/ApiCalls/dt=2026-11-17/b1-000001.jsonl.gz",
        source: "prod",
        collection: "ApiCalls",
        dt: "2026-11-17",
        fileName: "b1-000001.jsonl.gz",
        isParquetEligible: true,
      });
      expect(
        parseRawObjectKey(
          "raw/source=prod/ClientEvents/dt=2026-11-17/backfill-abc.jsonl.gz"
        )?.isParquetEligible
      ).toBe(false);
    });

    it("diffs mirror objects and only rebuilds changed or missing Parquet partitions", () => {
      const k1 = "raw/source=prod/ApiCalls/dt=2026-11-17/b1-000001.jsonl.gz";
      const k2 = "raw/source=prod/ApiCalls/dt=2026-11-17/b1-000002.jsonl.gz";
      const kClient =
        "raw/source=prod/ClientEvents/dt=2026-11-17/backfill-123.jsonl.gz";

      const mirror = diffMirrorObjects(
        [
          { key: k1, size: 100, etag: "e1" },
          { key: k2, size: 200, etag: "e2" },
          { key: kClient, size: 50, etag: "e3" },
        ],
        { objects: { [k1]: { size: 100, etag: "e1" } } },
        new Map([[k1, 100]])
      );
      expect(mirror.unchangedCount).toBe(1);
      expect(mirror.toDownload.map((o) => o.key)).toEqual([k2, kClient]);

      const parquetPath = join(
        tmpDir,
        "parquet/source=prod/ApiCalls/dt=2026-11-17/data.parquet"
      );
      const partDiff1 = diffParquetPartitions({
        objects: mirror.nextManifest.objects,
        rawDir: join(tmpDir, "raw"),
        parquetDir: join(tmpDir, "parquet"),
        manifestsDir: join(tmpDir, "manifests"),
        prevManifests: new Map(),
        existingParquetPaths: new Set(),
      });
      // ClientEvents excluded; only ApiCalls partition queued.
      expect(partDiff1.toRebuild).toHaveLength(1);
      expect(partDiff1.toRebuild[0].rawFiles).toHaveLength(2);

      // When manifest matches and parquet file exists, partition is skipped.
      const prevMap = new Map([
        [
          partitionKey("prod", "ApiCalls", "2026-11-17"),
          partDiff1.toRebuild[0].manifest,
        ],
      ]);
      const partDiff2 = diffParquetPartitions({
        objects: mirror.nextManifest.objects,
        rawDir: join(tmpDir, "raw"),
        parquetDir: join(tmpDir, "parquet"),
        manifestsDir: join(tmpDir, "manifests"),
        prevManifests: prevMap,
        existingParquetPaths: new Set([parquetPath]),
      });
      expect(partDiff2.toRebuild).toHaveLength(0);
      expect(partDiff2.unchangedCount).toBe(1);
    });

    it("detects stale ServerHealth (> 2h) and missing ServerHealth", () => {
      const now = 10_000_000_000;
      expect(
        checkSourceStaleness(
          "prod",
          now - STALE_HEALTH_THRESHOLD_MS + 1000,
          now
        ).stale
      ).toBe(false);
      expect(
        checkSourceStaleness(
          "prod",
          now - STALE_HEALTH_THRESHOLD_MS - 1000,
          now
        )
      ).toMatchObject({
        stale: true,
        message: expect.stringMatching(/2\.0h old/),
      });
      expect(checkSourceStaleness("prod", null, now)).toMatchObject({
        stale: true,
        message: expect.stringMatching(/no ServerHealth rows/),
      });
    });
  });

  describe("syncTelemetry, listTelemetrySources, queryTelemetry (fake S3)", () => {
    let server: http.Server;
    let s3Client: S3Client;
    const objects = new Map<string, { body: Buffer; etag: string }>();
    const missingOnGet = new Set<string>();
    let getCount = 0;

    beforeEach(async () => {
      objects.clear();
      missingOnGet.clear();
      getCount = 0;
      server = http.createServer((req, res) => {
        const parsedUrl = new URL(req.url ?? "/", "http://127.0.0.1");
        const cleanPath = decodeURIComponent(parsedUrl.pathname).replace(
          /^\/+/,
          ""
        );
        const slashIdx = cleanPath.indexOf("/");
        const bucket =
          slashIdx === -1 ? cleanPath : cleanPath.slice(0, slashIdx);
        const key = slashIdx === -1 ? "" : cleanPath.slice(slashIdx + 1);

        if (
          req.method === "GET" &&
          key === "" &&
          parsedUrl.searchParams.get("list-type") === "2"
        ) {
          const prefix = parsedUrl.searchParams.get("prefix") ?? "";
          const matching = [...objects.entries()]
            .filter(([k]) => k.startsWith(`${bucket}/${prefix}`))
            .map(([k, v]) => ({
              key: k.slice(bucket.length + 1),
              size: v.body.length,
              etag: v.etag,
            }))
            .sort((a, b) => (a.key < b.key ? -1 : a.key > b.key ? 1 : 0));
          const xml =
            `<ListBucketResult><IsTruncated>false</IsTruncated>` +
            matching
              .map(
                (o) =>
                  `<Contents><Key>${escapeXml(o.key)}</Key><Size>${
                    o.size
                  }</Size><ETag>&quot;${o.etag}&quot;</ETag></Contents>`
              )
              .join("") +
            `</ListBucketResult>`;
          res.statusCode = 200;
          res.end(xml);
          return;
        }

        if (req.method === "GET") {
          const fullKey = `${bucket}/${key}`;
          const found = missingOnGet.has(fullKey)
            ? undefined
            : objects.get(fullKey);
          if (!found) {
            res.statusCode = 404;
            res.end();
            return;
          }
          getCount++;
          res.statusCode = 200;
          res.end(found.body);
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
      s3Client = new S3Client(
        parseTelemetryStorageUri(
          `http://k:s@127.0.0.1:${port}/morcus-telemetry`
        )!
      );
    });

    afterEach(async () => {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    });

    it("mirrors incrementally, rebuilds changed Parquet only, warns when stale, and lists sources", async () => {
      const cacheDir = join(tmpDir, "cache");
      const nowMs = 1_794_880_000_000;
      const staleHealthTs = nowMs - 3 * 60 * 60 * 1000; // 3h old

      objects.set(
        "morcus-telemetry/raw/source=prod/ApiCalls/dt=2026-11-17/b1-000001.jsonl.gz",
        {
          body: gzipSync(
            '{"timestamp":1794870000000,"source":"prod","name":"/dicts","status":200,"latencyMs":5}\n'
          ),
          etag: "e-api-1",
        }
      );
      objects.set(
        "morcus-telemetry/raw/source=prod/ServerHealth/dt=2026-11-17/b1-000001.jsonl.gz",
        {
          body: gzipSync(
            `{"timestamp":${staleHealthTs},"source":"prod","rss":100}\n`
          ),
          etag: "e-health-1",
        }
      );
      objects.set(
        "morcus-telemetry/raw/source=prod/ClientEvents/dt=2026-11-17/backfill-1.jsonl.gz",
        {
          body: gzipSync('{"timestamp":1700000000000,"event":"legacy"}\n'),
          etag: "e-client-1",
        }
      );

      const rebuildPlans: unknown[] = [];
      const mockRunPython = jest.fn((_py: string, args: readonly string[]) => {
        if (args[0] === "rebuild") {
          const planIdx = args.indexOf("--plan") + 1;
          const planRaw = readFileSync(args[planIdx], "utf8");
          const plan = JSON.parse(planRaw) as {
            partitions: Array<{ outPath: string }>;
          };
          rebuildPlans.push(plan);
          for (const p of plan.partitions) {
            mkdirSync(dirname(p.outPath), { recursive: true });
            writeFileSync(p.outPath, "PAR1");
          }
          return { status: 0, stdout: "Rebuilt" };
        }
        if (args[0] === "sources") {
          return {
            status: 0,
            stdout: JSON.stringify([
              {
                source: "prod",
                newestHealthMs: staleHealthTs,
                healthRows: 1,
                newestApiMs: 1794870000000,
                apiRows: 1,
              },
            ]),
          };
        }
        if (args[0] === "query") {
          return { status: 0, stdout: "ok" };
        }
        return { status: 1, stdout: "" };
      });

      const logSpy = jest.spyOn(console, "log").mockImplementation(() => {});
      const warnSpy = jest.spyOn(console, "warn").mockImplementation(() => {});
      try {
        const first = await syncTelemetry({
          cacheDir,
          s3Client,
          now: () => nowMs,
          ensurePython: () => "python3",
          runPython: mockRunPython,
        });
        expect(first.downloaded).toBe(3);
        expect(first.rebuiltPartitions).toBe(2); // ApiCalls + ServerHealth (ClientEvents skipped)
        expect(first.staleWarnings).toHaveLength(1);
        expect(first.staleWarnings[0]).toMatch(/3\.0h old/);
        expect(getCount).toBe(3);
        expect(
          existsSync(
            join(
              cacheDir,
              "raw/source=prod/ClientEvents/dt=2026-11-17/backfill-1.jsonl.gz"
            )
          )
        ).toBe(true);

        // Second sync with nothing changed: 0 downloads, 0 rebuilds.
        const second = await syncTelemetry({
          cacheDir,
          s3Client,
          now: () => nowMs,
          ensurePython: () => "python3",
          runPython: mockRunPython,
        });
        expect(second.downloaded).toBe(0);
        expect(second.unchangedRemote).toBe(3);
        expect(second.rebuiltPartitions).toBe(0);
        expect(second.unchangedPartitions).toBe(2);
        expect(getCount).toBe(3);

        // `sources` lists the source and emits the staleness warning.
        const srcRes = await listTelemetrySources({
          cacheDir,
          now: () => nowMs,
          ensurePython: () => "python3",
          runPython: mockRunPython,
        });
        expect(srcRes.sources).toHaveLength(1);
        expect(srcRes.staleWarnings).toHaveLength(1);

        // `query` passes --sql through in inherit mode.
        expect(
          await queryTelemetry({
            cacheDir,
            sql: "SELECT COUNT(*) FROM api_calls",
            ensurePython: () => "python3",
            runPython: mockRunPython,
          })
        ).toBe(0);
        expect(mockRunPython).toHaveBeenCalledWith(
          "python3",
          [
            "query",
            "--parquet-dir",
            join(cacheDir, "parquet"),
            "--sql",
            "SELECT COUNT(*) FROM api_calls",
          ],
          true
        );

        // Also check mirror_manifest.json was written cleanly.
        const mirrorJson = JSON.parse(
          await readFile(join(cacheDir, "mirror_manifest.json"), "utf8")
        );
        expect(Object.keys(mirrorJson.objects)).toHaveLength(3);
      } finally {
        logSpy.mockRestore();
        warnSpy.mockRestore();
      }
    });

    it("runs real DuckDB query/sources when local .cache/telemetry/venv exists", async () => {
      const localVenvPy = ".cache/telemetry/venv/bin/python";
      if (!existsSync(localVenvPy)) {
        return;
      }
      const cacheDir = join(tmpDir, "real-cache");
      const nowMs = 1_794_880_000_000;
      objects.set(
        "morcus-telemetry/raw/source=prod/ApiCalls/dt=2026-11-17/b1-000001.jsonl.gz",
        {
          body: gzipSync(
            '{"timestamp":1794873600000,"source":"prod","build":"c1","name":"/dicts","status":200,"latencyMs":5,"extras":{"ui":"v2","mode":"page"}}\n'
          ),
          etag: "e1",
        }
      );
      objects.set(
        "morcus-telemetry/raw/source=prod/ServerHealth/dt=2026-11-17/b1-000001.jsonl.gz",
        {
          body: gzipSync(
            `{"timestamp":${
              nowMs - 60_000
            },"source":"prod","build":"c1","bootId":"b1","rss":100}\n`
          ),
          etag: "e2",
        }
      );
      const logSpy = jest.spyOn(console, "log").mockImplementation(() => {});
      const warnSpy = jest.spyOn(console, "warn").mockImplementation(() => {});
      try {
        await mkdir(cacheDir, { recursive: true });
        const syncRes = await syncTelemetry({
          cacheDir,
          s3Client,
          now: () => nowMs,
          ensurePython: () => localVenvPy,
        });
        expect(syncRes.rebuiltPartitions).toBe(2);
        expect(syncRes.staleWarnings).toEqual([]);
        const srcRes = await listTelemetrySources({
          cacheDir,
          now: () => nowMs,
          ensurePython: () => localVenvPy,
        });
        expect(srcRes.sources[0]).toMatchObject({
          source: "prod",
          healthRows: 1,
          apiRows: 1,
        });
      } finally {
        logSpy.mockRestore();
        warnSpy.mockRestore();
      }
    });

    it("omits objects whose GET returns 404 from mirror_manifest and retries next sync", async () => {
      const cacheDir = join(tmpDir, "missing-get-cache");
      const presentKey =
        "morcus-telemetry/raw/source=prod/ApiCalls/dt=2026-11-17/seg1.jsonl.gz";
      const missingKey =
        "morcus-telemetry/raw/source=prod/ApiCalls/dt=2026-11-18/seg2.jsonl.gz";
      objects.set(presentKey, {
        body: gzipSync(
          '{"timestamp":1794873600000,"source":"prod","build":"c1","name":"/a","status":200,"latencyMs":1}\n'
        ),
        etag: "e1",
      });
      objects.set(missingKey, {
        body: gzipSync(
          '{"timestamp":1794960000000,"source":"prod","build":"c1","name":"/b","status":200,"latencyMs":2}\n'
        ),
        etag: "e2",
      });
      missingOnGet.add(missingKey);

      const rebuildInputs: string[][] = [];
      const mockRunPython = (
        _py: string,
        args: readonly string[]
      ): { status: number; stdout: string } => {
        if (args[0] === "rebuild") {
          const planIdx = args.indexOf("--plan") + 1;
          const plan = JSON.parse(readFileSync(args[planIdx], "utf8")) as {
            partitions: Array<{ files: string[]; outPath: string }>;
          };
          rebuildInputs.push(plan.partitions.flatMap((p) => p.files));
          for (const p of plan.partitions) {
            mkdirSync(dirname(p.outPath), { recursive: true });
            writeFileSync(p.outPath, "PAR1");
          }
          return {
            status: 0,
            stdout: JSON.stringify({ rebuilt: plan.partitions.length }),
          };
        }
        if (args[0] === "sources") {
          return { status: 0, stdout: JSON.stringify([]) };
        }
        return { status: 0, stdout: "" };
      };

      const logSpy = jest.spyOn(console, "log").mockImplementation(() => {});
      const warnSpy = jest.spyOn(console, "warn").mockImplementation(() => {});
      try {
        const res1 = await syncTelemetry({
          cacheDir,
          s3Client,
          ensurePython: () => "/usr/bin/python3",
          runPython: mockRunPython,
        });
        expect(res1.downloaded).toBe(1);
        expect(res1.rebuiltPartitions).toBe(1);
        expect(rebuildInputs[0]).toHaveLength(1);
        expect(rebuildInputs[0][0]).toContain("dt=2026-11-17");

        const manifest1 = JSON.parse(
          await readFile(join(cacheDir, "mirror_manifest.json"), "utf8")
        );
        expect(Object.keys(manifest1.objects)).toEqual([
          "raw/source=prod/ApiCalls/dt=2026-11-17/seg1.jsonl.gz",
        ]);

        // Once the object becomes readable, the next sync retries and downloads it.
        missingOnGet.delete(missingKey);
        const res2 = await syncTelemetry({
          cacheDir,
          s3Client,
          ensurePython: () => "/usr/bin/python3",
          runPython: mockRunPython,
        });
        expect(res2.downloaded).toBe(1);
        expect(res2.rebuiltPartitions).toBe(1);
        expect(rebuildInputs[1]).toHaveLength(1);
        expect(rebuildInputs[1][0]).toContain("dt=2026-11-18");

        const manifest2 = JSON.parse(
          await readFile(join(cacheDir, "mirror_manifest.json"), "utf8")
        );
        expect(Object.keys(manifest2.objects).sort()).toEqual([
          "raw/source=prod/ApiCalls/dt=2026-11-17/seg1.jsonl.gz",
          "raw/source=prod/ApiCalls/dt=2026-11-18/seg2.jsonl.gz",
        ]);
      } finally {
        logSpy.mockRestore();
        warnSpy.mockRestore();
      }
    });

    it("runs one-shot query with inherit stdio and returns child exit code on SQL error", async () => {
      const cacheDir = join(tmpDir, "query-cache");
      const fakePy = join(tmpDir, "fake-duckdb-py.sh");
      await writeFile(
        fakePy,
        [
          "#!/bin/sh",
          'case "$*" in',
          '  *"BAD SQL"*) exit 2 ;;',
          "  *) exit 0 ;;",
          "esac",
          "",
        ].join("\n")
      );
      await chmod(fakePy, 0o755);

      const runPySpy = jest.fn(() => ({ status: 0, stdout: "" }));
      expect(
        await queryTelemetry({
          cacheDir,
          sql: "SELECT 42 AS total",
          ensurePython: () => fakePy,
          runPython: runPySpy,
        })
      ).toBe(0);
      expect(runPySpy).toHaveBeenCalledWith(
        fakePy,
        [
          "query",
          "--parquet-dir",
          join(cacheDir, "parquet"),
          "--sql",
          "SELECT 42 AS total",
        ],
        true
      );

      // With defaultRunPython (inherit stdio), exit status propagates cleanly without throwing.
      const okCode = await queryTelemetry({
        cacheDir,
        sql: "SELECT 42 AS total",
        ensurePython: () => fakePy,
      });
      expect(okCode).toBe(0);

      const errCode = await queryTelemetry({
        cacheDir,
        sql: "BAD SQL",
        ensurePython: () => fakePy,
      });
      expect(errCode).toBe(2);
    });

    it("sync --source prunes remote-deleted keys for that source while keeping other sources", async () => {
      const cacheDir = join(tmpDir, "source-prune-cache");
      const prodKeep =
        "morcus-telemetry/raw/source=prod/ApiCalls/dt=2026-11-17/a.jsonl.gz";
      const prodDrop =
        "morcus-telemetry/raw/source=prod/ApiCalls/dt=2026-11-18/b.jsonl.gz";
      const stagingKeep =
        "morcus-telemetry/raw/source=staging/ApiCalls/dt=2026-11-17/s.jsonl.gz";
      for (const k of [prodKeep, prodDrop, stagingKeep]) {
        objects.set(k, {
          body: gzipSync(
            '{"timestamp":1794873600000,"source":"prod","name":"/a","status":200,"latencyMs":1}\n'
          ),
          etag: "e1",
        });
      }

      const mockRunPython = (
        _py: string,
        args: readonly string[]
      ): { status: number; stdout: string } => {
        if (args[0] === "rebuild") {
          const planIdx = args.indexOf("--plan") + 1;
          const plan = JSON.parse(readFileSync(args[planIdx], "utf8")) as {
            partitions: Array<{ outPath: string }>;
          };
          for (const p of plan.partitions) {
            mkdirSync(dirname(p.outPath), { recursive: true });
            writeFileSync(p.outPath, "PAR1");
          }
          return { status: 0, stdout: "ok" };
        }
        if (args[0] === "sources") {
          return { status: 0, stdout: "[]" };
        }
        return { status: 0, stdout: "" };
      };

      const logSpy = jest.spyOn(console, "log").mockImplementation(() => {});
      const warnSpy = jest.spyOn(console, "warn").mockImplementation(() => {});
      try {
        await syncTelemetry({
          cacheDir,
          s3Client,
          ensurePython: () => "python3",
          runPython: mockRunPython,
        });
        objects.delete(prodDrop);
        await syncTelemetry({
          cacheDir,
          source: "prod",
          s3Client,
          ensurePython: () => "python3",
          runPython: mockRunPython,
        });

        const manifest = JSON.parse(
          await readFile(join(cacheDir, "mirror_manifest.json"), "utf8")
        );
        expect(Object.keys(manifest.objects).sort()).toEqual([
          "raw/source=prod/ApiCalls/dt=2026-11-17/a.jsonl.gz",
          "raw/source=staging/ApiCalls/dt=2026-11-17/s.jsonl.gz",
        ]);
      } finally {
        logSpy.mockRestore();
        warnSpy.mockRestore();
      }
    });

    it("logs sync progress during listing, downloads, and rebuild", async () => {
      const cacheDir = join(tmpDir, "progress-cache");
      const total = 30;
      for (let i = 0; i < total; i++) {
        objects.set(
          `morcus-telemetry/raw/source=prod/ApiCalls/dt=2026-11-17/seg-${String(
            i
          ).padStart(3, "0")}.jsonl.gz`,
          {
            body: gzipSync(
              `{"timestamp":${
                1794873600000 + i
              },"source":"prod","name":"/a","status":200,"latencyMs":1}\n`
            ),
            etag: `e-${i}`,
          }
        );
      }

      const mockRunPython = jest.fn((_py: string, args: readonly string[]) => {
        if (args[0] === "rebuild") {
          const planIdx = args.indexOf("--plan") + 1;
          const plan = JSON.parse(readFileSync(args[planIdx], "utf8")) as {
            partitions: Array<{ outPath: string }>;
          };
          for (const p of plan.partitions) {
            mkdirSync(dirname(p.outPath), { recursive: true });
            writeFileSync(p.outPath, "PAR1");
          }
          return { status: 0, stdout: "ok" };
        }
        return { status: 0, stdout: JSON.stringify([]) };
      });

      const logs: string[] = [];
      const logSpy = jest
        .spyOn(console, "log")
        .mockImplementation((msg: unknown) => {
          logs.push(String(msg));
        });
      const warnSpy = jest.spyOn(console, "warn").mockImplementation(() => {});
      let inFlight = 0;
      let maxInFlight = 0;
      const origGetObject = s3Client.getObject.bind(s3Client);
      const getSpy = jest
        .spyOn(s3Client, "getObject")
        .mockImplementation(async (key: string) => {
          inFlight++;
          maxInFlight = Math.max(maxInFlight, inFlight);
          try {
            return await origGetObject(key);
          } finally {
            inFlight--;
          }
        });
      try {
        const res = await syncTelemetry({
          cacheDir,
          s3Client,
          ensurePython: () => "python3",
          runPython: mockRunPython,
        });
        expect(res.downloaded).toBe(total);
        expect(res.rebuiltPartitions).toBe(1);
        expect(maxInFlight).toBeGreaterThan(1);
        expect(maxInFlight).toBeLessThanOrEqual(8);
        expect(logs).toEqual(
          expect.arrayContaining([
            "[telemetry sync] Listing objects under raw/...",
            "[telemetry sync] Found 30 remote object(s) (30 to download, 0 unchanged).",
            "[telemetry sync] Downloaded 25/30 object(s)...",
            "[telemetry sync] Rebuilding 1 Parquet partition(s)...",
          ])
        );
      } finally {
        getSpy.mockRestore();
        logSpy.mockRestore();
        warnSpy.mockRestore();
      }
    });

    it("syncs before marimo run on dashboard, and skips sync on edit", async () => {
      const cacheDir = join(tmpDir, "dash-cache");
      objects.set(
        "morcus-telemetry/raw/source=prod/ApiCalls/dt=2026-11-17/seg1.jsonl.gz",
        {
          body: gzipSync(
            '{"timestamp":1794873600000,"source":"prod","build":"c1","name":"/a","status":200,"latencyMs":1}\n'
          ),
          etag: "e1",
        }
      );

      const events: string[] = [];
      const mockRunPython = jest.fn((_py: string, args: readonly string[]) => {
        events.push(`py:${args[0]}`);
        if (args[0] === "rebuild") {
          const planIdx = args.indexOf("--plan") + 1;
          const plan = JSON.parse(readFileSync(args[planIdx], "utf8")) as {
            partitions: Array<{ outPath: string }>;
          };
          for (const p of plan.partitions) {
            mkdirSync(dirname(p.outPath), { recursive: true });
            writeFileSync(p.outPath, "PAR1");
          }
          return { status: 0, stdout: "ok" };
        }
        if (args[0] === "sources") {
          return { status: 0, stdout: JSON.stringify([]) };
        }
        return { status: 0, stdout: "" };
      });
      const mockRunMarimo = jest.fn(
        (
          _py: string,
          args: readonly string[],
          env: Readonly<Record<string, string>>
        ) => {
          events.push(`marimo:${args[2]}:${env.TELEMETRY_PARQUET_DIR}`);
          return 0;
        }
      );

      const logSpy = jest.spyOn(console, "log").mockImplementation(() => {});
      const warnSpy = jest.spyOn(console, "warn").mockImplementation(() => {});
      try {
        const runCode = await launchTelemetryDashboard({
          mode: "run",
          cacheDir,
          s3Client,
          ensurePython: () => "python-dash",
          runPython: mockRunPython,
          runMarimo: mockRunMarimo,
        });
        expect(runCode).toBe(0);
        expect(getCount).toBe(1);
        expect(events).toEqual([
          "py:rebuild",
          "py:sources",
          `marimo:run:${join(cacheDir, "parquet")}`,
        ]);
        expect(mockRunMarimo).toHaveBeenCalledWith(
          "python-dash",
          [
            "-m",
            "marimo",
            "run",
            expect.stringMatching(/src\/devops\/telemetry\/dashboard\.py$/),
          ],
          { TELEMETRY_PARQUET_DIR: join(cacheDir, "parquet") }
        );

        events.length = 0;
        const editCode = await launchTelemetryDashboard({
          mode: "edit",
          cacheDir,
          ensurePython: () => "python-dash",
          runMarimo: mockRunMarimo,
        });
        expect(editCode).toBe(0);
        expect(getCount).toBe(1); // edit did not trigger sync
        expect(events).toEqual([`marimo:edit:${join(cacheDir, "parquet")}`]);
      } finally {
        logSpy.mockRestore();
        warnSpy.mockRestore();
      }
    });

    it("falls back to cached Parquet data with a warning when dashboard sync throws", async () => {
      const cacheDir = join(tmpDir, "offline-dash-cache");
      await mkdir(join(cacheDir, "parquet"), { recursive: true });
      await writeFile(
        join(cacheDir, "mirror_manifest.json"),
        JSON.stringify({ version: 1, objects: {} })
      );

      const throwingS3 = {
        listObjectsV2: jest.fn(async () => {
          throw new Error("Network offline");
        }),
      } as unknown as S3Client;
      const mockRunMarimo = jest.fn(() => 0);

      const warnSpy = jest.spyOn(console, "warn").mockImplementation(() => {});
      try {
        const code = await launchTelemetryDashboard({
          mode: "run",
          cacheDir,
          s3Client: throwingS3,
          ensurePython: () => "python-dash",
          runMarimo: mockRunMarimo,
        });
        expect(code).toBe(0);
        expect(mockRunMarimo).toHaveBeenCalledTimes(1);
        expect(warnSpy).toHaveBeenCalledWith(
          expect.stringMatching(
            /sync failed \(Network offline\); showing cached data as of \d{4}-\d{2}-\d{2}T/
          )
        );
      } finally {
        warnSpy.mockRestore();
      }
    });

    it("checkTelemetry runs pyright, marimo check, and both smoke tests and fails on non-zero exit", async () => {
      const ran: Array<{ cmd: string; args: readonly string[] }> = [];
      const logSpy = jest.spyOn(console, "log").mockImplementation(() => {});
      const errSpy = jest.spyOn(console, "error").mockImplementation(() => {});
      try {
        const ok = await checkTelemetry({
          cacheDir: join(tmpDir, "check-cache"),
          ensurePython: () => "/fake/venv/bin/python",
          runCheckCommand: (cmd, args) => {
            ran.push({ cmd, args });
            return 0;
          },
        });
        expect(ok).toBe(true);
        expect(ran.map((r) => r.args.join(" "))).toEqual([
          expect.stringContaining("pyrightconfig.json"),
          expect.stringContaining("marimo check"),
          expect.stringContaining("telemetry_views_smoke.py"),
          expect.stringContaining("telemetry_dashboard_smoke.py"),
        ]);

        const failed = await checkTelemetry({
          cacheDir: join(tmpDir, "check-cache"),
          ensurePython: () => "/fake/venv/bin/python",
          runCheckCommand: (cmd) => (cmd === "npx" ? 1 : 0),
        });
        expect(failed).toBe(false);
      } finally {
        logSpy.mockRestore();
        errSpy.mockRestore();
      }
    });

    it("suppresses stale warnings for archived sources in sync and groups them under [archived] in sources", async () => {
      const cacheDir = join(tmpDir, "archived-cache");
      const nowMs = 1_794_880_000_000;
      const staleHealthMs = nowMs - 48 * 60 * 60 * 1000; // 48h old
      const freshHealthMs = nowMs - 10 * 60 * 1000; // 10m old

      await mkdir(join(cacheDir, "parquet"), { recursive: true });
      await writeFile(
        join(cacheDir, "source_prefs.json"),
        JSON.stringify({ archived: ["old-vm"] })
      );

      objects.set(
        "morcus-telemetry/raw/source=prod/ServerHealth/dt=2026-11-17/b1-000001.jsonl.gz",
        { body: gzipSync('{"timestamp":1}\n'), etag: "e1" }
      );
      objects.set(
        "morcus-telemetry/raw/source=old-vm/ServerHealth/dt=2026-11-17/b1-000001.jsonl.gz",
        { body: gzipSync('{"timestamp":1}\n'), etag: "e2" }
      );

      const mockRunPython = jest.fn((_py: string, args: readonly string[]) => {
        if (args[0] === "rebuild") {
          return { status: 0, stdout: "" };
        }
        if (args[0] === "sources") {
          return {
            status: 0,
            stdout: JSON.stringify([
              {
                source: "old-vm",
                newestHealthMs: staleHealthMs,
                healthRows: 5,
                newestApiMs: staleHealthMs,
                apiRows: 10,
              },
              {
                source: "prod",
                newestHealthMs: freshHealthMs,
                healthRows: 20,
                newestApiMs: freshHealthMs,
                apiRows: 100,
              },
            ]),
          };
        }
        return { status: 1, stdout: "" };
      });

      const logSpy = jest.spyOn(console, "log").mockImplementation(() => {});
      const warnSpy = jest.spyOn(console, "warn").mockImplementation(() => {});
      try {
        // Unfiltered sync skips stale warning for archived old-vm.
        const syncAll = await syncTelemetry({
          cacheDir,
          s3Client,
          now: () => nowMs,
          ensurePython: () => "python3",
          runPython: mockRunPython,
        });
        expect(syncAll.staleWarnings).toEqual([]);

        // Explicitly targeting --source old-vm still surfaces its stale warning.
        const syncExplicit = await syncTelemetry({
          cacheDir,
          source: "old-vm",
          s3Client,
          now: () => nowMs,
          ensurePython: () => "python3",
          runPython: mockRunPython,
        });
        expect(syncExplicit.staleWarnings).toHaveLength(1);
        expect(syncExplicit.staleWarnings[0]).toMatch(/old-vm/);

        // `sources` prints active first, then [archived] section with no stale warning.
        logSpy.mockClear();
        warnSpy.mockClear();
        const srcRes = await listTelemetrySources({
          cacheDir,
          now: () => nowMs,
          ensurePython: () => "python3",
          runPython: mockRunPython,
        });
        expect(srcRes.sources).toHaveLength(2);
        expect(srcRes.staleWarnings).toEqual([]);
        const logged = logSpy.mock.calls.map((c) => String(c[0]));
        const prodIdx = logged.findIndex((line) => line.startsWith("prod"));
        const headerIdx = logged.findIndex((line) =>
          line.includes("[archived]")
        );
        const oldIdx = logged.findIndex((line) => line.startsWith("old-vm"));
        expect(prodIdx).toBeGreaterThanOrEqual(0);
        expect(headerIdx).toBeGreaterThan(prodIdx);
        expect(oldIdx).toBeGreaterThan(headerIdx);
      } finally {
        logSpy.mockRestore();
        warnSpy.mockRestore();
      }
    });

    it("stops scheduling downloads on error, cleans up, warns on malformed prefs, and omits [archived] when empty", async () => {
      const cacheDir = join(tmpDir, "err-prefs-cache");
      const nowMs = 1_794_880_000_000;
      await mkdir(join(cacheDir, "parquet"), { recursive: true });

      // Malformed source_prefs.json logs a warning and omits [archived] header.
      await writeFile(join(cacheDir, "source_prefs.json"), "{broken json");
      const mockRunPython = jest.fn((_py: string, args: readonly string[]) => {
        if (args[0] === "sources") {
          return {
            status: 0,
            stdout: JSON.stringify([
              {
                source: "prod",
                newestHealthMs: nowMs - 60_000,
                healthRows: 10,
                newestApiMs: nowMs - 60_000,
                apiRows: 50,
              },
            ]),
          };
        }
        return { status: 0, stdout: "" };
      });
      const logSpy = jest.spyOn(console, "log").mockImplementation(() => {});
      const warnSpy = jest.spyOn(console, "warn").mockImplementation(() => {});
      try {
        const srcRes = await listTelemetrySources({
          cacheDir,
          now: () => nowMs,
          ensurePython: () => "python3",
          runPython: mockRunPython,
        });
        expect(srcRes.sources).toHaveLength(1);
        expect(warnSpy).toHaveBeenCalledWith(
          expect.stringMatching(/Could not read source prefs/)
        );
        expect(
          logSpy.mock.calls.some((c) => String(c[0]).includes("[archived]"))
        ).toBe(false);

        // Concurrent failure: 20 keys, key #2 rejects -> workers stop pulling remaining items.
        const remoteObjs = Array.from({ length: 20 }, (_, i) => ({
          key: `raw/source=prod/ApiCalls/dt=2026-11-17/b-${String(i).padStart(
            3,
            "0"
          )}.jsonl.gz`,
          size: 10,
          etag: `e-${i}`,
        }));
        let started = 0;
        const failingS3 = {
          listObjectsV2: jest.fn(async () => remoteObjs),
          getObject: jest.fn(async (key: string) => {
            started++;
            await new Promise((r) => setImmediate(r));
            if (key.endsWith("b-002.jsonl.gz")) {
              throw new Error("Simulated R2 503");
            }
            return gzipSync('{"timestamp":1}\n');
          }),
        } as unknown as S3Client;

        await expect(
          syncTelemetry({
            cacheDir,
            s3Client: failingS3,
            now: () => nowMs,
            ensurePython: () => "python3",
            runPython: mockRunPython,
          })
        ).rejects.toThrow("Simulated R2 503");

        // At most 8 initial workers should have started before aborting the loop.
        expect(started).toBeLessThanOrEqual(9);
        expect(existsSync(join(cacheDir, "mirror_manifest.json"))).toBe(false);
      } finally {
        logSpy.mockRestore();
        warnSpy.mockRestore();
      }
    });
  });
});
