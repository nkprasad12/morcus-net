import { createHash, createHmac } from "node:crypto";

export interface SignedS3Request {
  readonly url: string;
  readonly headers: Record<string, string>;
}

/** Returns the lowercase hex SHA-256 digest of `data`. */
export function sha256Hex(data: Buffer | string): string {
  return createHash("sha256").update(data).digest("hex");
}

function hmacSha256(key: Buffer | string, data: string): Buffer {
  return createHmac("sha256", key).update(data, "utf8").digest();
}

function formatAmzDate(date: Date): { amzDate: string; dateStamp: string } {
  const iso = date.toISOString().replace(/[:-]|\.\d{3}/g, "");
  return {
    amzDate: iso,
    dateStamp: iso.slice(0, 8),
  };
}

/** Percent-encodes a string per RFC 3986 (used by AWS SigV4). */
export function encodeRfc3986(value: string): string {
  return encodeURIComponent(value).replace(
    /[!'()*]/g,
    (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`
  );
}

function encodeUriPath(path: string): string {
  return path.split("/").map(encodeRfc3986).join("/");
}

/**
 * Builds an AWS SigV4 canonical query string with RFC 3986 encoding, sorted
 * lexicographically by encoded parameter name (and value on ties).
 */
export function buildCanonicalQueryString(
  query?: Readonly<Record<string, string | undefined>>
): string {
  if (!query) {
    return "";
  }
  const pairs: Array<[string, string]> = [];
  for (const [key, value] of Object.entries(query)) {
    if (value !== undefined) {
      pairs.push([encodeRfc3986(key), encodeRfc3986(value)]);
    }
  }
  pairs.sort((a, b) => {
    if (a[0] !== b[0]) {
      return a[0] < b[0] ? -1 : 1;
    }
    if (a[1] !== b[1]) {
      return a[1] < b[1] ? -1 : 1;
    }
    return 0;
  });
  return pairs.map(([k, v]) => `${k}=${v}`).join("&");
}

/**
 * Generates AWS Signature Version 4 headers for an S3 / Cloudflare R2 HTTP
 * request using Node's built-in `crypto` module.
 */
export function signS3Request(params: {
  method: "GET" | "HEAD" | "PUT";
  endpoint: string;
  path: string;
  query?: Readonly<Record<string, string | undefined>>;
  accessKeyId: string;
  secretAccessKey: string;
  region?: string;
  body?: Buffer;
  extraHeaders?: Readonly<Record<string, string>>;
  now?: Date;
}): SignedS3Request {
  const region = params.region ?? "auto";
  const now = params.now ?? new Date();
  const { amzDate, dateStamp } = formatAmzDate(now);
  const payloadHash = sha256Hex(params.body ?? "");

  const baseUrl = new URL(params.endpoint);
  const canonicalUri = encodeUriPath(
    params.path.startsWith("/") ? params.path : `/${params.path}`
  );
  const canonicalQuery = buildCanonicalQueryString(params.query);
  const requestUrl = canonicalQuery
    ? `${baseUrl.origin}${canonicalUri}?${canonicalQuery}`
    : `${baseUrl.origin}${canonicalUri}`;

  const rawHeaders: Record<string, string> = {
    host: baseUrl.host,
    "x-amz-content-sha256": payloadHash,
    "x-amz-date": amzDate,
  };
  if (params.extraHeaders) {
    for (const [k, v] of Object.entries(params.extraHeaders)) {
      rawHeaders[k.toLowerCase()] = v.trim();
    }
  }

  const sortedHeaderKeys = Object.keys(rawHeaders).sort();
  const canonicalHeaders = sortedHeaderKeys
    .map((k) => `${k}:${rawHeaders[k]}\n`)
    .join("");
  const signedHeaders = sortedHeaderKeys.join(";");

  const canonicalRequest = [
    params.method,
    canonicalUri,
    canonicalQuery,
    canonicalHeaders,
    signedHeaders,
    payloadHash,
  ].join("\n");

  const credentialScope = `${dateStamp}/${region}/s3/aws4_request`;
  const stringToSign = [
    "AWS4-HMAC-SHA256",
    amzDate,
    credentialScope,
    sha256Hex(canonicalRequest),
  ].join("\n");

  const kDate = hmacSha256(`AWS4${params.secretAccessKey}`, dateStamp);
  const kRegion = hmacSha256(kDate, region);
  const kService = hmacSha256(kRegion, "s3");
  const kSigning = hmacSha256(kService, "aws4_request");
  const signature = createHmac("sha256", kSigning)
    .update(stringToSign, "utf8")
    .digest("hex");

  const headers: Record<string, string> = {
    ...rawHeaders,
    Authorization: `AWS4-HMAC-SHA256 Credential=${params.accessKeyId}/${credentialScope}, SignedHeaders=${signedHeaders}, Signature=${signature}`,
  };
  // `fetch` sets the `Host` header automatically from the URL.
  delete headers.host;

  return { url: requestUrl, headers };
}
