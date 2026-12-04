/**
 * Niral server — object storage, signed by hand.
 *
 *   await storage.put("avatars/1.png", bytes, { type: "image/png" })
 *   const url = storage.signedUrl("avatars/1.png", 300)
 *
 * S3's signing algorithm is published and about eighty lines of HMAC, so
 * talking to S3, R2, Spaces or MinIO needs no SDK — which is the difference
 * between a framework with no dependencies and one with four hundred.
 *
 * Credentials come from the environment and are never written anywhere. The
 * signature is computed per request and expires, so a URL that leaks stops
 * working rather than granting a permanent key.
 */

import { createHash, createHmac } from "node:crypto";

const DEFAULT_REGION = "auto";
const MAX_SIGNED_SECONDS = 7 * 24 * 60 * 60; // what SigV4 itself permits

function config(env = process.env) {
  const bucket = env.NIRAL_STORAGE_BUCKET;
  const endpoint = env.NIRAL_STORAGE_ENDPOINT;
  const accessKey = env.NIRAL_STORAGE_KEY;
  const secretKey = env.NIRAL_STORAGE_SECRET;
  if (!bucket || !endpoint || !accessKey || !secretKey) {
    throw new Error(
      "storage: set NIRAL_STORAGE_BUCKET, NIRAL_STORAGE_ENDPOINT, NIRAL_STORAGE_KEY and NIRAL_STORAGE_SECRET",
    );
  }
  return { bucket, endpoint: endpoint.replace(/\/+$/, ""), accessKey, secretKey, region: env.NIRAL_STORAGE_REGION || DEFAULT_REGION };
}

const sha256 = value => createHash("sha256").update(value).digest("hex");
const hmac = (key, value) => createHmac("sha256", key).update(value).digest();

/** Each path segment is encoded; the separators are not. */
function encodeKey(key) {
  const clean = String(key ?? "").replace(/^\/+/, "");
  if (!clean || clean.includes("..")) throw new Error("storage: invalid object key");
  return clean.split("/").map(encodeURIComponent).join("/");
}

function stamps(now = new Date()) {
  const iso = now.toISOString().replace(/[:-]|\.\d{3}/g, "");
  return { amzDate: iso, dateStamp: iso.slice(0, 8) };
}

/** The signing key, derived per day and per region as SigV4 requires. */
function signingKey(secretKey, dateStamp, region) {
  const date = hmac(`AWS4${secretKey}`, dateStamp);
  const regional = hmac(date, region);
  const service = hmac(regional, "s3");
  return hmac(service, "aws4_request");
}

/**
 * Sign one request.
 *
 * `UNSIGNED-PAYLOAD` is used for uploads so a large body does not have to be
 * held in memory and hashed before the first byte can be sent.
 */
function signRequest({ method, key, query = "", payloadHash, headers = {}, env }) {
  const { bucket, endpoint, accessKey, secretKey, region } = config(env);
  const host = new URL(endpoint).host;
  const { amzDate, dateStamp } = stamps();
  const path = `/${bucket}/${encodeKey(key)}`;

  const signed = { host, "x-amz-content-sha256": payloadHash, "x-amz-date": amzDate, ...headers };
  const names = Object.keys(signed).map(name => name.toLowerCase()).sort();
  const canonicalHeaders = names.map(name => {
    const [, value] = Object.entries(signed).find(([key_]) => key_.toLowerCase() === name);
    return `${name}:${String(value).trim()}\n`;
  }).join("");
  const signedHeaders = names.join(";");

  const canonical = [method, path, query, canonicalHeaders, signedHeaders, payloadHash].join("\n");
  const scope = `${dateStamp}/${region}/s3/aws4_request`;
  const toSign = ["AWS4-HMAC-SHA256", amzDate, scope, sha256(canonical)].join("\n");
  const signature = createHmac("sha256", signingKey(secretKey, dateStamp, region)).update(toSign).digest("hex");

  return {
    url: `${endpoint}/${bucket}/${encodeKey(key)}${query ? `?${query}` : ""}`,
    headers: {
      ...signed,
      authorization: `AWS4-HMAC-SHA256 Credential=${accessKey}/${scope}, SignedHeaders=${signedHeaders}, Signature=${signature}`,
    },
  };
}

/** Upload an object. */
export async function put(key, body, { type = "application/octet-stream", env = process.env, fetchImpl = globalThis.fetch } = {}) {
  const { url, headers } = signRequest({
    method: "PUT", key, payloadHash: "UNSIGNED-PAYLOAD",
    headers: { "content-type": type }, env,
  });
  const response = await fetchImpl(url, { method: "PUT", headers, body });
  if (!response.ok) {
    await response.body?.cancel().catch(() => {});
    throw new Error(`storage: upload failed with HTTP ${response.status}`);
  }
  return { key: String(key).replace(/^\/+/, ""), size: body?.length ?? body?.byteLength ?? null };
}

/** Download an object as bytes. */
export async function get(key, { env = process.env, fetchImpl = globalThis.fetch } = {}) {
  const { url, headers } = signRequest({ method: "GET", key, payloadHash: sha256(""), env });
  const response = await fetchImpl(url, { headers });
  if (!response.ok) {
    await response.body?.cancel().catch(() => {});
    if (response.status === 404) return null;
    throw new Error(`storage: download failed with HTTP ${response.status}`);
  }
  return Buffer.from(await response.arrayBuffer());
}

/** Delete an object. Missing is not an error: the end state is the same. */
export async function remove(key, { env = process.env, fetchImpl = globalThis.fetch } = {}) {
  const { url, headers } = signRequest({ method: "DELETE", key, payloadHash: sha256(""), env });
  const response = await fetchImpl(url, { method: "DELETE", headers });
  await response.body?.cancel().catch(() => {});
  if (!response.ok && response.status !== 404) throw new Error(`storage: delete failed with HTTP ${response.status}`);
  return { key: String(key).replace(/^\/+/, ""), deleted: true };
}

/**
 * A URL that works for a while and then does not.
 *
 * This is how a private object reaches a browser without the browser ever
 * holding a credential, and without the application proxying every byte.
 */
export function signedUrl(key, seconds = 300, { env = process.env } = {}) {
  const expires = Math.min(Math.max(1, Math.floor(seconds)), MAX_SIGNED_SECONDS);
  const { bucket, endpoint, accessKey, secretKey, region } = config(env);
  const host = new URL(endpoint).host;
  const { amzDate, dateStamp } = stamps();
  const scope = `${dateStamp}/${region}/s3/aws4_request`;

  const query = [
    `X-Amz-Algorithm=AWS4-HMAC-SHA256`,
    `X-Amz-Credential=${encodeURIComponent(`${accessKey}/${scope}`)}`,
    `X-Amz-Date=${amzDate}`,
    `X-Amz-Expires=${expires}`,
    `X-Amz-SignedHeaders=host`,
  ].join("&");

  const path = `/${bucket}/${encodeKey(key)}`;
  const canonical = ["GET", path, query, `host:${host}\n`, "host", "UNSIGNED-PAYLOAD"].join("\n");
  const toSign = ["AWS4-HMAC-SHA256", amzDate, scope, sha256(canonical)].join("\n");
  const signature = createHmac("sha256", signingKey(secretKey, dateStamp, region)).update(toSign).digest("hex");

  return `${endpoint}${path}?${query}&X-Amz-Signature=${signature}`;
}

/** Is storage configured? For doctor, and for a clear error early. */
export function storageConfigured(env = process.env) {
  try { config(env); return true; } catch { return false; }
}

export const storage = { put, get, remove, signedUrl, configured: storageConfigured };
