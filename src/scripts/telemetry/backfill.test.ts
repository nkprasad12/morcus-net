import http from "node:http";
import { execFileSync } from "node:child_process";
import { existsSync } from "node:fs";
import {
  chmod,
  mkdir,
  mkdtemp,
  realpath,
  rm,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { gunzipSync, gzipSync } from "node:zlib";
import { Decimal128, Long, ObjectId } from "mongodb";
import { parseTelemetryStorageUri, S3Client, sha256Hex } from "@/common/s3";
import {
  extractDocId,
  runTelemetryBackfill,
  type RawBackfillDoc,
} from "@/scripts/telemetry/backfill";

function escapeXml(text: string): string {
  return text
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/'/g, "&apos;")
    .replace(/"/g, "&quot;");
}

describe("PR 3 telemetry backfill", () => {
  let tmpDir: string;
  let server: http.Server;
  let writeUri: string;
  let s3Client: S3Client;
  const objects = new Map<
    string,
    { body: Buffer; headers: Record<string, string> }
  >();
  let putCount = 0;

  beforeEach(async () => {
    tmpDir = await realpath(
      await mkdtemp(join(tmpdir(), "morcus-telem-backfill-"))
    );
    objects.clear();
    putCount = 0;

    server = http.createServer((req, res) => {
      const parsedUrl = new URL(req.url ?? "/", "http://127.0.0.1");
      const cleanPath = decodeURIComponent(parsedUrl.pathname).replace(
        /^\/+/,
        ""
      );
      const slashIdx = cleanPath.indexOf("/");
      const bucket = slashIdx === -1 ? cleanPath : cleanPath.slice(0, slashIdx);
      const key = slashIdx === -1 ? "" : cleanPath.slice(slashIdx + 1);
      const objId = `${bucket}/${key}`;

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
          }))
          .sort((a, b) => (a.key < b.key ? -1 : a.key > b.key ? 1 : 0));
        const xml =
          `<ListBucketResult><IsTruncated>false</IsTruncated>` +
          matching
            .map(
              (o) =>
                `<Contents><Key>${escapeXml(o.key)}</Key><Size>${
                  o.size
                }</Size></Contents>`
            )
            .join("") +
          `</ListBucketResult>`;
        res.statusCode = 200;
        res.end(xml);
        return;
      }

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

      if (req.method === "GET") {
        const found = objects.get(objId);
        if (!found) {
          res.statusCode = 404;
          res.end();
          return;
        }
        res.statusCode = 200;
        res.end(found.body);
        return;
      }

      if (req.method === "PUT") {
        const chunks: Buffer[] = [];
        req.on("data", (c: Buffer) => chunks.push(c));
        req.on("end", () => {
          putCount++;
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
          objects.set(objId, {
            body: Buffer.concat(chunks),
            headers: storedHeaders,
          });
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
    writeUri = `http://wKey:wSecret@127.0.0.1:${port}/morcus-telemetry`;
    s3Client = new S3Client(parseTelemetryStorageUri(writeUri)!);
  });

  afterEach(async () => {
    await new Promise<void>((resolve) => server.close(() => resolve()));
    await rm(tmpDir, { recursive: true, force: true });
  });

  it("extracts normalized IDs and ObjectId timestamps", () => {
    const oid = new ObjectId("65b000000000000000000001");
    expect(extractDocId(oid)).toEqual({
      idKey: "65b000000000000000000001",
      objectIdTimeMs: oid.getTimestamp().getTime(),
    });
    expect(extractDocId({ $oid: "65b000000000000000000002" }).idKey).toBe(
      "65b000000000000000000002"
    );
    expect(extractDocId("custom-1")).toEqual({
      idKey: "custom-1",
      objectIdTimeMs: null,
    });
  });

  it("deduplicates archives ∪ Mongo by _id, applies strict per-(source, collection) cutoffs, strips _id, and writes deterministic keys", async () => {
    // Seed sink-written objects in R2:
    // prod/ApiCalls cutoff at 2026-11-17T00:00:00Z (1794873600000)
    // prod/ServerHealth cutoff at 2026-11-17T01:00:00Z (1794877200000)
    const apiCutoff = Date.UTC(2026, 10, 17, 0, 0, 0);
    const healthCutoff = Date.UTC(2026, 10, 17, 1, 0, 0);
    const sinkApiRow = {
      name: "/dicts",
      status: 200,
      latencyMs: 5,
      timestamp: apiCutoff,
      source: "prod",
    };
    objects.set(
      "morcus-telemetry/raw/source=prod/ApiCalls/dt=2026-11-17/boot1-000001.jsonl.gz",
      { body: gzipSync(`${JSON.stringify(sinkApiRow)}\n`), headers: {} }
    );
    objects.set(
      "morcus-telemetry/raw/source=prod/ServerHealth/dt=2026-11-17/boot1-000001.jsonl.gz",
      {
        body: gzipSync(
          `${JSON.stringify({
            rss: 100,
            timestamp: healthCutoff,
            source: "prod",
          })}\n`
        ),
        headers: {},
      }
    );

    // Archive files under <archivesDir>/ns/<collection>/2026/...
    const archivesDir = join(tmpDir, "archives");
    await mkdir(join(archivesDir, "ns/ApiCalls/2026"), { recursive: true });
    await mkdir(join(archivesDir, "ns/ClientEvents/2026"), { recursive: true });

    const preCutoffDay1 = Date.UTC(2026, 10, 15, 12, 0, 0);
    const preCutoffDay2 = Date.UTC(2026, 10, 16, 12, 0, 0);

    // Shared _id in BOTH archive and Mongo -> must appear only once!
    const sharedId = "65b0000000000000000000aa";
    await writeFile(
      join(archivesDir, "ns/ApiCalls/2026/ApiCalls-2026-W46.jsonl.gz"),
      gzipSync(
        [
          JSON.stringify({
            _id: sharedId,
            name: "/dicts",
            status: 200,
            latencyMs: 3,
            timestamp: preCutoffDay1,
            source: "prod",
          }),
          // Legacy ClientEvents row with _id only (no timestamp field)
        ].join("\n") + "\n"
      )
    );

    const legacyOid = new ObjectId(Math.floor(preCutoffDay2 / 1000));
    await writeFile(
      join(archivesDir, "ns/ClientEvents/2026/ClientEvents-2026-W46.jsonl.gz"),
      gzipSync(
        `${JSON.stringify({
          _id: { $oid: legacyOid.toHexString() },
          source: "prod",
          event: "legacyClick",
        })}\n`
      )
    );

    const fakeMongoDocs: RawBackfillDoc[] = [
      // Duplicate of archive row by _id
      {
        collection: "ApiCalls",
        doc: {
          _id: new ObjectId(sharedId),
          name: "/dicts",
          status: 200,
          latencyMs: 3,
          timestamp: preCutoffDay1,
          source: "prod",
        },
      },
      // Row strictly at sink cutoff (>= minTimestampMs) -> skipped
      {
        collection: "ApiCalls",
        doc: {
          _id: new ObjectId("65b0000000000000000000bb"),
          ...sinkApiRow,
        },
      },
      // Row strictly before sink cutoff (apiCutoff - 1) -> kept!
      {
        collection: "ApiCalls",
        doc: {
          _id: new ObjectId("65b0000000000000000000bc"),
          name: "/library",
          status: 200,
          latencyMs: 7,
          timestamp: apiCutoff - 1,
          source: "prod",
        },
      },
      // Post-cutoff ApiCalls -> skipped
      {
        collection: "ApiCalls",
        doc: {
          _id: new ObjectId("65b0000000000000000000bd"),
          name: "/future",
          status: 200,
          latencyMs: 1,
          timestamp: apiCutoff + 120_000,
          source: "prod",
        },
      },
      // Invalid source value is skipped and counted without aborting
      {
        collection: "ApiCalls",
        doc: {
          _id: new ObjectId("65b0000000000000000000c0"),
          name: "/bad",
          status: 200,
          latencyMs: 1,
          timestamp: preCutoffDay1,
          source: "../bad",
        },
      },
      // ServerHealth at apiCutoff + 120_000 (BEFORE healthCutoff!) -> kept because cutoffs are per (source, collection)!
      {
        collection: "ServerHealth",
        doc: {
          _id: new ObjectId("65b0000000000000000000be"),
          rss: 95,
          timestamp: apiCutoff + 120_000,
          source: "prod",
        },
      },
      // Different source (dev-morcus) has no sink cutoff -> kept!
      {
        collection: "ApiCalls",
        doc: {
          _id: new ObjectId("65b0000000000000000000bf"),
          name: "/dev",
          status: 200,
          latencyMs: 2,
          timestamp: apiCutoff + 120_000,
          source: "dev-morcus",
        },
      },
    ];

    async function* fakeReadMongo(): AsyncIterable<RawBackfillDoc> {
      for (const item of fakeMongoDocs) {
        yield item;
      }
    }

    // Read credentials from .env.telemetry TELEMETRY_WRITE_URI
    const envPath = join(tmpDir, ".env.telemetry");
    await writeFile(envPath, `TELEMETRY_WRITE_URI="${writeUri}"\n`);

    const logSpy = jest.spyOn(console, "log").mockImplementation(() => {});
    try {
      // Dry run uploads nothing
      const dryRes = await runTelemetryBackfill({
        archivesDir,
        mongoUri: "mongodb://unused-fake",
        envTelemetryPath: envPath,
        dryRun: true,
        readMongoDocs: fakeReadMongo,
      });
      expect(putCount).toBe(0);
      expect(dryRes.partitions.every((p) => p.status === "dry-run")).toBe(true);

      // Real run uploads deterministic backfill-<sha256_12>.jsonl.gz files
      const res = await runTelemetryBackfill({
        archivesDir,
        mongoUri: "mongodb://unused-fake",
        envTelemetryPath: envPath,
        readMongoDocs: fakeReadMongo,
      });
      expect(res.totalInputDocs).toBe(9);
      expect(res.uniqueDocsAfterDedup).toBe(8); // 1 _id dedup
      expect(res.skippedPostCutoff).toBe(2);
      expect(res.skippedBadSource).toBe(1);
      expect(res.partitions).toHaveLength(5);
      expect(putCount).toBe(5);

      const clientEvPart = res.partitions.find(
        (p) => p.collection === "ClientEvents"
      )!;
      expect(clientEvPart.dt).toBe("2026-11-16");
      const uploadedClientBody = gunzipSync(
        objects.get(`morcus-telemetry/${clientEvPart.key}`)!.body
      ).toString("utf8");
      expect(JSON.parse(uploadedClientBody.trim())).toEqual({
        source: "prod",
        event: "legacyClick",
        timestamp: preCutoffDay2,
      });
      expect(clientEvPart.key).toMatch(
        new RegExp(
          `backfill-${sha256Hex(uploadedClientBody).slice(0, 12)}\\.jsonl\\.gz$`
        )
      );

      // Re-running with identical data skips upload idempotently
      const putsBefore = putCount;
      const rerun = await runTelemetryBackfill({
        archivesDir,
        mongoUri: "mongodb://unused-fake",
        envTelemetryPath: envPath,
        readMongoDocs: fakeReadMongo,
      });
      expect(putCount).toBe(putsBefore);
      expect(
        rerun.partitions.every((p) => p.status === "skipped-identical")
      ).toBe(true);

      // If a DIFFERENT backfill-* exists in a partition, refuse unless --force
      const conflictKey =
        "raw/source=dev-morcus/ApiCalls/dt=2026-11-17/backfill-000000000000.jsonl.gz";
      objects.set(`morcus-telemetry/${conflictKey}`, {
        body: gzipSync('{"other":1}\n'),
        headers: {},
      });
      await expect(
        runTelemetryBackfill({
          archivesDir,
          mongoUri: "mongodb://unused-fake",
          s3Client,
          readMongoDocs: fakeReadMongo,
        })
      ).rejects.toThrow(/Refusing to backfill.*--force/);

      // With --force, skips identical existing key (or uploads if new)
      await expect(
        runTelemetryBackfill({
          archivesDir,
          mongoUri: "mongodb://unused-fake",
          s3Client,
          force: true,
          readMongoDocs: fakeReadMongo,
        })
      ).resolves.toBeDefined();
    } finally {
      logSpy.mockRestore();
    }
  });

  it("normalizes Date timestamps, ObjectIds, and BSON numeric types to plain JSON with numeric timestamp", async () => {
    const tsDate = new Date("2026-11-14T10:20:30.123Z");
    const nestedDate = new Date("2026-11-14T10:20:31.000Z");
    const nestedOid = new ObjectId("65b0000000000000000000cc");
    async function* fakeMongoBson(
      _uri: string,
      collections: readonly string[]
    ): AsyncIterable<RawBackfillDoc> {
      if (!collections.includes("ApiCalls")) {
        return;
      }
      yield {
        collection: "ApiCalls",
        doc: {
          _id: new ObjectId("65b0000000000000000000cd"),
          timestamp: tsDate,
          source: "prod",
          name: "/dicts",
          status: 200,
          latencyMs: Decimal128.fromString("14.5"),
          inputLength: Long.fromNumber(42),
          extras: {
            createdAt: nestedDate,
            refId: nestedOid,
          },
        },
      };
    }

    const res = await runTelemetryBackfill({
      mongoUri: "mongodb://unused-fake",
      s3Client,
      readMongoDocs: fakeMongoBson,
    });
    expect(res.partitions).toHaveLength(1);
    const body = gunzipSync(
      objects.get(`morcus-telemetry/${res.partitions[0].key}`)!.body
    ).toString("utf8");
    const parsed = JSON.parse(body.trim());
    expect(parsed).toEqual({
      timestamp: tsDate.getTime(),
      source: "prod",
      name: "/dicts",
      status: 200,
      latencyMs: 14.5,
      inputLength: 42,
      extras: {
        createdAt: nestedDate.toISOString(),
        refId: nestedOid.toHexString(),
      },
    });
  });

  it("writes source='unspecified' when missing/blank so DuckDB view keeps the row", async () => {
    const tsMs = Date.UTC(2026, 10, 14, 12, 0, 0);
    async function* fakeNoSourceMongo(
      _uri: string,
      collections: readonly string[]
    ): AsyncIterable<RawBackfillDoc> {
      if (!collections.includes("ApiCalls")) {
        return;
      }
      yield {
        collection: "ApiCalls",
        doc: {
          _id: new ObjectId("65b0000000000000000000ce"),
          timestamp: tsMs,
          source: "   ",
          name: "/no-source",
          status: 200,
          latencyMs: 9,
        },
      };
      yield {
        collection: "ApiCalls",
        doc: {
          _id: new ObjectId("65b0000000000000000000cf"),
          timestamp: tsMs + 1,
          name: "/missing-source",
          status: 200,
          latencyMs: 11,
        },
      };
    }

    const logSpy = jest.spyOn(console, "log").mockImplementation(() => {});
    try {
      const res = await runTelemetryBackfill({
        mongoUri: "mongodb://unused-fake",
        s3Client,
        readMongoDocs: fakeNoSourceMongo,
      });
      expect(res.partitions).toHaveLength(1);
      expect(res.partitions[0].source).toBe("unspecified");
      const rawGz = objects.get(
        `morcus-telemetry/${res.partitions[0].key}`
      )!.body;
      const parsedRows = gunzipSync(rawGz)
        .toString("utf8")
        .trim()
        .split("\n")
        .map((line) => JSON.parse(line));
      expect(parsedRows).toHaveLength(2);
      for (const row of parsedRows) {
        expect(row.source).toBe("unspecified");
      }

      const localVenvPy = ".cache/telemetry/venv/bin/python";
      if (existsSync(localVenvPy)) {
        const duckScript = resolve(
          __dirname,
          "../../devops/telemetry/telemetry_duckdb.py"
        );
        const rawLocal = join(
          tmpDir,
          "raw/source=unspecified/ApiCalls/dt=2026-11-14/part.jsonl.gz"
        );
        const parquetOut = join(
          tmpDir,
          "parquet/source=unspecified/ApiCalls/dt=2026-11-14/data.parquet"
        );
        await mkdir(
          join(tmpDir, "raw/source=unspecified/ApiCalls/dt=2026-11-14"),
          {
            recursive: true,
          }
        );
        await writeFile(rawLocal, rawGz);
        const planFile = join(tmpDir, "plan.json");
        await writeFile(
          planFile,
          JSON.stringify({
            partitions: [
              {
                collection: "ApiCalls",
                files: [rawLocal],
                outPath: parquetOut,
              },
            ],
          })
        );
        execFileSync(localVenvPy, [duckScript, "rebuild", "--plan", planFile]);
        const out = execFileSync(
          localVenvPy,
          [
            duckScript,
            "query",
            "--parquet-dir",
            join(tmpDir, "parquet"),
            "--sql",
            "SELECT source, name FROM api_calls WHERE source = 'unspecified'",
          ],
          { encoding: "utf8" }
        );
        expect(out).toContain("unspecified");
        expect(out).toContain("/no-source");
      }
    } finally {
      logSpy.mockRestore();
    }
  });

  it("propagates archive read-stream errors instead of swallowing them", async () => {
    if (process.getuid?.() === 0) {
      return;
    }
    const archivesDir = join(tmpDir, "bad-archives");
    await mkdir(join(archivesDir, "ns/ApiCalls/2026"), { recursive: true });
    const badPath = join(
      archivesDir,
      "ns/ApiCalls/2026/ApiCalls-2026-W46.jsonl.gz"
    );
    await writeFile(badPath, gzipSync('{"ok":1}\n'));
    await chmod(badPath, 0o000);
    try {
      await expect(
        runTelemetryBackfill({
          archivesDir,
          s3Client,
          dryRun: true,
        })
      ).rejects.toThrow();
    } finally {
      await chmod(badPath, 0o644).catch(() => {});
    }
  });
});
