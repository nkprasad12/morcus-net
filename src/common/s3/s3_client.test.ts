import http from "node:http";
import { mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  assertOnPersistentMount,
  buildCanonicalQueryString,
  encodeRfc3986,
  findMountForPath,
  parseTelemetryStorageUri,
  S3Client,
  S3HttpError,
  sanitizeUriCredentials,
  signS3Request,
} from "@/common/s3";

function escapeXml(text: string): string {
  return text
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/'/g, "&apos;")
    .replace(/"/g, "&quot;");
}

describe("common s3", () => {
  describe("sanitizeUriCredentials", () => {
    it("redacts user:pass@ from http/https URIs without corrupting query strings", () => {
      expect(
        sanitizeUriCredentials(
          "failed on https://myKey:mySecret%2F@acct.r2.cloudflarestorage.com/bucket/k"
        )
      ).toBe(
        "failed on https://<redacted>@acct.r2.cloudflarestorage.com/bucket/k"
      );
      expect(
        sanitizeUriCredentials("https://example.com/path?email=a@b.com")
      ).toBe("https://example.com/path?email=a@b.com");
    });
  });

  describe("parseTelemetryStorageUri", () => {
    it("returns null when unset or blank", () => {
      expect(parseTelemetryStorageUri(undefined)).toBeNull();
      expect(parseTelemetryStorageUri("")).toBeNull();
      expect(parseTelemetryStorageUri("   ")).toBeNull();
    });

    it("parses valid https/http S3 URIs with explicit bucket and optional region", () => {
      expect(
        parseTelemetryStorageUri(
          "https://key1:sec%2Fret@acct.r2.cloudflarestorage.com/morcus-v2"
        )
      ).toEqual({
        endpoint: "https://acct.r2.cloudflarestorage.com",
        bucket: "morcus-v2",
        accessKeyId: "key1",
        secretAccessKey: "sec/ret",
        region: "auto",
      });

      expect(
        parseTelemetryStorageUri(
          "http://k:s@127.0.0.1:9000/my-bucket?region=us-east-1"
        )
      ).toEqual({
        endpoint: "http://127.0.0.1:9000",
        bucket: "my-bucket",
        accessKeyId: "k",
        secretAccessKey: "s",
        region: "us-east-1",
      });
    });

    it("rejects local paths, none, missing bucket, nested bucket, missing creds, and never leaks secrets", () => {
      for (const bad of [
        "none",
        "/morcus/logs/telemetry",
        "file:///morcus/logs/telemetry",
        "s3://key:secret@bucket",
        "https://acct.r2.cloudflarestorage.com/bucket",
        "https://key:supersecret@acct.r2.cloudflarestorage.com",
        "https://key:supersecret@acct.r2.cloudflarestorage.com/",
        "https://key:supersecret@acct.r2.cloudflarestorage.com/a/b",
        "https://key:%E0%A4%A@host/bucket",
      ]) {
        try {
          parseTelemetryStorageUri(bad);
          throw new Error(`Expected parseTelemetryStorageUri to reject ${bad}`);
        } catch (err) {
          expect(String(err)).not.toContain("supersecret");
          expect(String(err)).toMatch(/Invalid TELEMETRY_STORAGE_URI/);
        }
      }
    });
  });

  describe("RFC 3986 canonical query string & SigV4 signing", () => {
    it("encodes reserved characters per RFC 3986", () => {
      expect(encodeRfc3986("a b!*'()~_.-")).toBe("a%20b%21%2A%27%28%29~_.-");
    });

    it("sorts and encodes query parameters in SigV4 requests", () => {
      expect(
        buildCanonicalQueryString({
          prefix: "raw/source=morcus/a b!",
          "list-type": "2",
          "continuation-token": "tok+1/2=",
          ignored: undefined,
        })
      ).toBe(
        "continuation-token=tok%2B1%2F2%3D&list-type=2&prefix=raw%2Fsource%3Dmorcus%2Fa%20b%21"
      );

      const signed = signS3Request({
        method: "GET",
        endpoint: "https://acct.r2.cloudflarestorage.com",
        path: "/morcus-v2",
        query: {
          prefix: "raw/source=morcus/",
          "list-type": "2",
        },
        accessKeyId: "AKIAIOSFODNN7EXAMPLE",
        secretAccessKey: "wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY",
        region: "auto",
        now: new Date("2026-11-17T00:00:00.000Z"),
      });

      expect(signed.url).toBe(
        "https://acct.r2.cloudflarestorage.com/morcus-v2?list-type=2&prefix=raw%2Fsource%3Dmorcus%2F"
      );
      expect(signed.headers.Authorization).toMatch(
        /^AWS4-HMAC-SHA256 Credential=AKIAIOSFODNN7EXAMPLE\/20261117\/auto\/s3\/aws4_request, SignedHeaders=host;x-amz-content-sha256;x-amz-date, Signature=[0-9a-f]{64}$/
      );
    });
  });

  describe("mount_check", () => {
    it("findMountForPath picks longest mount and assertOnPersistentMount rejects / and tmpfs", async () => {
      const mountInfo = [
        "100 90 0:50 / / rw - overlay overlay rw",
        "102 100 8:1 /var/log/morcus /morcus/logs rw - ext4 /dev/sda1 rw",
        "104 100 0:52 / /dev/shm rw - tmpfs shm rw",
      ].join("\n");
      expect(
        findMountForPath(mountInfo, "/morcus/logs/telemetry-spool")
      ).toEqual({
        mountPoint: "/morcus/logs",
        fsType: "ext4",
      });

      const tmpDir = await realpath(
        await mkdtemp(join(tmpdir(), "morcus-mount-"))
      );
      try {
        const miPath = join(tmpDir, "mountinfo");
        await writeFile(miPath, "1 0 0:1 / / rw - overlay overlay rw\n");
        await expect(
          assertOnPersistentMount(join(tmpDir, "spool"), {
            mountInfoPath: miPath,
          })
        ).rejects.toThrow(/not on a persistent mounted volume/);

        await writeFile(
          miPath,
          `1 0 0:1 / / rw - overlay overlay rw\n2 1 8:1 /x ${tmpDir} rw - ext4 /dev/sda1 rw\n`
        );
        await expect(
          assertOnPersistentMount(join(tmpDir, "spool"), {
            mountInfoPath: miPath,
          })
        ).resolves.toBeUndefined();
      } finally {
        await rm(tmpDir, { recursive: true, force: true });
      }
    });
  });

  describe("S3Client (against in-process HTTP S3 stub)", () => {
    let server: http.Server;
    let baseUri: string;
    const objects = new Map<
      string,
      { body: Buffer; headers: Record<string, string> }
    >();
    const listRequests: Array<{ prefix?: string; token?: string }> = [];

    beforeEach(async () => {
      objects.clear();
      listRequests.length = 0;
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
        const bucket =
          slashIdx === -1 ? cleanPath : cleanPath.slice(0, slashIdx);
        const key = slashIdx === -1 ? "" : cleanPath.slice(slashIdx + 1);

        if (
          req.method === "GET" &&
          key === "" &&
          parsedUrl.searchParams.get("list-type") === "2"
        ) {
          const prefix = parsedUrl.searchParams.get("prefix") ?? undefined;
          const token =
            parsedUrl.searchParams.get("continuation-token") ?? undefined;
          listRequests.push({ prefix, token });

          const matching = [...objects.entries()]
            .filter(([fullKey]) => fullKey.startsWith(`${bucket}/`))
            .map(([fullKey, val]) => ({
              key: fullKey.slice(bucket.length + 1),
              size: val.body.length,
            }))
            .filter((o) => !prefix || o.key.startsWith(prefix))
            .sort((a, b) => (a.key < b.key ? -1 : a.key > b.key ? 1 : 0));

          const startIdx = token ? Number(token) : 0;
          const pageSize = 2;
          const page = matching.slice(startIdx, startIdx + pageSize);
          const isTruncated = startIdx + pageSize < matching.length;
          const nextToken = isTruncated ? String(startIdx + pageSize) : "";

          const itemsXml = page
            .map(
              (o) =>
                `<Contents><Key>${escapeXml(o.key)}</Key><Size>${
                  o.size
                }</Size><ETag>&quot;etag-${
                  o.size
                }&quot;</ETag><LastModified>2026-11-17T00:00:00.000Z</LastModified></Contents>`
            )
            .join("");
          const xml =
            `<?xml version="1.0" encoding="UTF-8"?>` +
            `<ListBucketResult>` +
            `<IsTruncated>${isTruncated ? "true" : "false"}</IsTruncated>` +
            (nextToken
              ? `<NextContinuationToken>${nextToken}</NextContinuationToken>`
              : "") +
            itemsXml +
            `</ListBucketResult>`;
          res.setHeader("Content-Type", "application/xml");
          res.statusCode = 200;
          res.end(xml);
          return;
        }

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

        if (req.method === "GET") {
          const found = objects.get(objId);
          if (!found) {
            res.statusCode = 404;
            res.end();
            return;
          }
          res.setHeader("Content-Length", String(found.body.length));
          res.statusCode = 200;
          res.end(found.body);
          return;
        }

        if (req.method === "PUT") {
          if (req.headers["if-none-match"] === "*" && objects.has(objId)) {
            res.statusCode = 412;
            res.end("PreconditionFailed");
            return;
          }
          const chunks: Buffer[] = [];
          req.on("data", (c: Buffer) => chunks.push(c));
          req.on("end", () => {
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
      baseUri = `http://testKey:testSecret@127.0.0.1:${port}/telemetry-bucket`;
    });

    afterEach(async () => {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    });

    it("supports PUT, HEAD, GET, and 412 error status", async () => {
      const client = new S3Client(parseTelemetryStorageUri(baseUri)!);
      expect(await client.headObject("missing.gz")).toBeNull();
      expect(await client.getObject("missing.gz")).toBeNull();

      const payload = Buffer.from("gzipped-data");
      await client.putObject("raw/source=morcus/a.gz", payload, {
        contentType: "application/gzip",
        ifNoneMatch: "*",
        metadata: { "raw-sha256": "deadbeef" },
      });

      const head = await client.headObject("raw/source=morcus/a.gz");
      expect(head).toEqual({
        contentLength: payload.length,
        metadata: { "raw-sha256": "deadbeef" },
      });

      objects.set("telemetry-bucket/quoted.gz", {
        body: payload,
        headers: { etag: ' "abc123def" ' },
      });
      const quotedHead = await client.headObject("quoted.gz");
      expect(quotedHead?.etag).toBe("abc123def");

      expect(await client.getObject("raw/source=morcus/a.gz")).toEqual(payload);

      await expect(
        client.putObject("raw/source=morcus/a.gz", Buffer.from("other"), {
          ifNoneMatch: "*",
        })
      ).rejects.toMatchObject({
        name: "S3HttpError",
        status: 412,
      });

      // Verify S3HttpError exposes status cleanly.
      try {
        await client.putObject("raw/source=morcus/a.gz", Buffer.from("other"), {
          ifNoneMatch: "*",
        });
      } catch (err) {
        expect(err).toBeInstanceOf(S3HttpError);
      }
    });

    it("paginates listObjectsV2 and unescapes XML entities in keys", async () => {
      const client = new S3Client(parseTelemetryStorageUri(baseUri)!);
      const keys = [
        "raw/source=morcus/ApiCalls/dt=2026-11-17/a&b.jsonl.gz",
        "raw/source=morcus/ApiCalls/dt=2026-11-17/c<d>'e\"f.jsonl.gz",
        "raw/source=morcus/ApiCalls/dt=2026-11-17/g>h.jsonl.gz",
        "raw/source=morcus/ApiCalls/dt=2026-11-17/z.jsonl.gz",
        "raw/source=dev-morcus/ApiCalls/dt=2026-11-17/other.jsonl.gz",
      ];
      for (const k of keys) {
        objects.set(`telemetry-bucket/${k}`, {
          body: Buffer.from(k),
          headers: {},
        });
      }

      const listed = await client.listObjectsV2("raw/source=morcus/");
      expect(listed.map((o) => o.key)).toEqual(keys.slice(0, 4).sort());
      expect(listRequests).toEqual([
        { prefix: "raw/source=morcus/", token: undefined },
        { prefix: "raw/source=morcus/", token: "2" },
      ]);
    });

    it("parses a full 1,000-object listObjectsV2 page with quoted ETags", async () => {
      const entries = Array.from(
        { length: 1000 },
        (_, i) =>
          `<Contents><Key>raw/k${i}.jsonl.gz</Key><Size>${i}</Size>` +
          `<ETag>&quot;etag${i}&quot;</ETag></Contents>`
      ).join("");
      const xml =
        `<?xml version="1.0" encoding="UTF-8"?>` +
        `<ListBucketResult><IsTruncated>false</IsTruncated>${entries}</ListBucketResult>`;
      const bigServer = http.createServer((_req, res) => {
        res.statusCode = 200;
        res.setHeader("content-type", "application/xml");
        res.end(xml);
      });
      await new Promise<void>((resolve) =>
        bigServer.listen(0, "127.0.0.1", () => resolve())
      );
      try {
        const addr = bigServer.address();
        const port = typeof addr === "object" && addr ? addr.port : 0;
        const client = new S3Client(
          parseTelemetryStorageUri(
            `http://testKey:testSecret@127.0.0.1:${port}/telemetry-bucket`
          )!
        );
        const listed = await client.listObjectsV2("raw/");
        expect(listed).toHaveLength(1000);
        expect(listed[0]).toEqual({
          key: "raw/k0.jsonl.gz",
          size: 0,
          etag: "etag0",
        });
        expect(listed[999]).toEqual({
          key: "raw/k999.jsonl.gz",
          size: 999,
          etag: "etag999",
        });
      } finally {
        await new Promise<void>((resolve) => bigServer.close(() => resolve()));
      }
    });
  });
});
