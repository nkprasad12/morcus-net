import XMLParser from "fast-xml-parser/src/xmlparser/XMLParser";
import { signS3Request } from "@/common/s3/sigv4";
import { sanitizeUriCredentials, type S3Config } from "@/common/s3/uri";

export interface S3ObjectInfo {
  readonly key: string;
  readonly size: number;
  readonly etag?: string;
  readonly lastModified?: string;
}

export interface S3HeadResult {
  readonly contentLength: number;
  readonly etag?: string;
  readonly metadata: Readonly<Record<string, string>>;
}

export interface S3PutOptions {
  readonly contentType?: string;
  readonly ifNoneMatch?: string;
  readonly metadata?: Readonly<Record<string, string>>;
  readonly timeoutMs?: number;
}

export class S3HttpError extends Error {
  readonly status: number;
  readonly body: string;

  constructor(status: number, body: string, message: string) {
    super(sanitizeUriCredentials(message));
    this.name = "S3HttpError";
    this.status = status;
    this.body = body;
  }
}

const LIST_XML_PARSER = new XMLParser({
  ignoreAttributes: true,
  parseTagValue: false,
  trimValues: false,
  // S3 ListObjectsV2 returns up to 1,000 objects per page, each with
  // `&quot;...&quot;` around `<ETag>` (2,000+ entity expansions per page),
  // which exceeds fast-xml-parser's default limit of 1,000.
  processEntities: { enabled: true, maxTotalExpansions: 10_000 },
  isArray: (tagName) => tagName === "Contents",
});

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? Object.fromEntries(Object.entries(value))
    : undefined;
}

function asString(value: unknown): string | undefined {
  return typeof value === "string" ? value : undefined;
}

function normalizeEtag(raw: string | null | undefined): string | undefined {
  const trimmed = raw?.trim();
  if (!trimmed) return undefined;
  const unquoted = trimmed.replace(/^"+|"+$/g, "");
  return unquoted.length > 0 ? unquoted : undefined;
}

function parseListObjectsXml(xml: string): {
  objects: S3ObjectInfo[];
  isTruncated: boolean;
  nextContinuationToken?: string;
} {
  const parsed: unknown = LIST_XML_PARSER.parse(xml);
  const root = asRecord(parsed);
  const result = asRecord(root?.ListBucketResult);
  if (!result) {
    throw new Error("Unexpected S3 ListObjectsV2 XML response");
  }

  const isTruncated = asString(result.IsTruncated)?.trim() === "true";
  const rawToken = asString(result.NextContinuationToken);
  const nextContinuationToken =
    rawToken !== undefined && rawToken.length > 0 ? rawToken : undefined;

  const objects: S3ObjectInfo[] = [];
  const rawContents = result.Contents;
  if (Array.isArray(rawContents)) {
    for (const entry of rawContents) {
      const item = asRecord(entry);
      if (!item) continue;
      const key = asString(item.Key);
      if (key === undefined) continue;
      const sizeStr = asString(item.Size) ?? "0";
      const size = Number(sizeStr);
      const etag = normalizeEtag(asString(item.ETag));
      const lastModified = asString(item.LastModified)?.trim();
      objects.push({
        key,
        size: Number.isFinite(size) ? size : 0,
        ...(etag ? { etag } : {}),
        ...(lastModified ? { lastModified } : {}),
      });
    }
  }
  return { objects, isTruncated, nextContinuationToken };
}

function cleanObjectKey(key: string): string {
  return key.replace(/^\/+/, "");
}

function wrapFetchError(err: unknown): Error {
  if (err instanceof Error) {
    const sanitized = sanitizeUriCredentials(err.message);
    if (sanitized === err.message) {
      return err;
    }
    return new Error(sanitized);
  }
  return new Error(sanitizeUriCredentials(String(err)));
}

/**
 * Path-style S3 / Cloudflare R2 client supporting `GET`, `HEAD`, `PUT`, and
 * paginated `listObjectsV2`.
 */
export class S3Client {
  readonly endpoint: string;
  readonly bucket: string;
  readonly region: string;
  private readonly accessKeyId: string;
  private readonly secretAccessKey: string;

  constructor(config: S3Config) {
    this.endpoint = config.endpoint.replace(/\/+$/, "");
    this.bucket = config.bucket;
    this.accessKeyId = config.accessKeyId;
    this.secretAccessKey = config.secretAccessKey;
    this.region = config.region;
  }

  async headObject(
    key: string,
    timeoutMs: number = 15_000
  ): Promise<S3HeadResult | null> {
    const cleanKey = cleanObjectKey(key);
    const signed = signS3Request({
      method: "HEAD",
      endpoint: this.endpoint,
      path: `/${this.bucket}/${cleanKey}`,
      accessKeyId: this.accessKeyId,
      secretAccessKey: this.secretAccessKey,
      region: this.region,
    });
    let res: Response;
    try {
      res = await fetch(signed.url, {
        method: "HEAD",
        headers: signed.headers,
        signal: AbortSignal.timeout(timeoutMs),
      });
    } catch (err) {
      throw wrapFetchError(err);
    }
    if (res.status === 404) {
      return null;
    }
    if (!res.ok) {
      throw new S3HttpError(
        res.status,
        "",
        `S3 HEAD '${cleanKey}' failed with HTTP ${res.status}`
      );
    }
    const contentLength = Number(res.headers.get("content-length") ?? "0");
    const etag = normalizeEtag(res.headers.get("etag"));
    const metadata: Record<string, string> = {};
    res.headers.forEach((value, headerKey) => {
      const lower = headerKey.toLowerCase();
      if (lower.startsWith("x-amz-meta-")) {
        metadata[lower.slice("x-amz-meta-".length)] = value;
      }
    });
    return {
      contentLength: Number.isFinite(contentLength) ? contentLength : 0,
      ...(etag ? { etag } : {}),
      metadata,
    };
  }

  async getObject(
    key: string,
    timeoutMs: number = 30_000
  ): Promise<Buffer | null> {
    const cleanKey = cleanObjectKey(key);
    const signed = signS3Request({
      method: "GET",
      endpoint: this.endpoint,
      path: `/${this.bucket}/${cleanKey}`,
      accessKeyId: this.accessKeyId,
      secretAccessKey: this.secretAccessKey,
      region: this.region,
    });
    let res: Response;
    try {
      res = await fetch(signed.url, {
        method: "GET",
        headers: signed.headers,
        signal: AbortSignal.timeout(timeoutMs),
      });
    } catch (err) {
      throw wrapFetchError(err);
    }
    if (res.status === 404) {
      return null;
    }
    if (!res.ok) {
      const errText = await res.text().catch(() => "");
      throw new S3HttpError(
        res.status,
        errText,
        `S3 GET '${cleanKey}' failed with HTTP ${res.status}: ${errText}`
      );
    }
    return Buffer.from(await res.arrayBuffer());
  }

  async putObject(
    key: string,
    body: Buffer,
    options: S3PutOptions = {}
  ): Promise<void> {
    const cleanKey = cleanObjectKey(key);
    const extraHeaders: Record<string, string> = {};
    if (options.contentType !== undefined) {
      extraHeaders["content-type"] = options.contentType;
    }
    if (options.ifNoneMatch !== undefined) {
      extraHeaders["if-none-match"] = options.ifNoneMatch;
    }
    if (options.metadata) {
      for (const [k, v] of Object.entries(options.metadata)) {
        extraHeaders[`x-amz-meta-${k.toLowerCase()}`] = v;
      }
    }
    const signed = signS3Request({
      method: "PUT",
      endpoint: this.endpoint,
      path: `/${this.bucket}/${cleanKey}`,
      accessKeyId: this.accessKeyId,
      secretAccessKey: this.secretAccessKey,
      region: this.region,
      body,
      extraHeaders,
    });
    let res: Response;
    try {
      res = await fetch(signed.url, {
        method: "PUT",
        headers: signed.headers,
        body: new Uint8Array(body),
        signal: AbortSignal.timeout(options.timeoutMs ?? 60_000),
      });
    } catch (err) {
      throw wrapFetchError(err);
    }
    if (!res.ok) {
      const errText = await res.text().catch(() => "");
      throw new S3HttpError(
        res.status,
        errText,
        `S3 PUT '${cleanKey}' failed with HTTP ${res.status}: ${errText}`
      );
    }
  }

  async listObjectsV2(
    prefix?: string,
    timeoutMs: number = 30_000
  ): Promise<S3ObjectInfo[]> {
    const all: S3ObjectInfo[] = [];
    let continuationToken: string | undefined = undefined;
    for (;;) {
      const signed = signS3Request({
        method: "GET",
        endpoint: this.endpoint,
        path: `/${this.bucket}`,
        query: {
          "list-type": "2",
          ...(prefix !== undefined && prefix.length > 0 ? { prefix } : {}),
          ...(continuationToken !== undefined
            ? { "continuation-token": continuationToken }
            : {}),
        },
        accessKeyId: this.accessKeyId,
        secretAccessKey: this.secretAccessKey,
        region: this.region,
      });
      let res: Response;
      try {
        res = await fetch(signed.url, {
          method: "GET",
          headers: signed.headers,
          signal: AbortSignal.timeout(timeoutMs),
        });
      } catch (err) {
        throw wrapFetchError(err);
      }
      if (!res.ok) {
        const errText = await res.text().catch(() => "");
        throw new S3HttpError(
          res.status,
          errText,
          `S3 ListObjectsV2 '${this.bucket}' failed with HTTP ${res.status}: ${errText}`
        );
      }
      const xml = await res.text();
      const page = parseListObjectsXml(xml);
      all.push(...page.objects);
      if (!page.isTruncated || !page.nextContinuationToken) {
        break;
      }
      continuationToken = page.nextContinuationToken;
    }
    return all;
  }
}
