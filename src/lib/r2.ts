import { AwsClient } from "aws4fetch";

/**
 * Cloudflare R2 storage for dish images and tiles.
 *
 * Env:
 *   R2_ACCOUNT_ID         – Cloudflare account id
 *   R2_ACCESS_KEY_ID      – R2 API token access key
 *   R2_SECRET_ACCESS_KEY  – R2 API token secret
 *   R2_BUCKET             – bucket name (e.g. "f4t-images")
 *   NEXT_PUBLIC_R2_PUBLIC_URL – public base URL, e.g. https://pub-xxxx.r2.dev or https://img.f4t.xyz
 */

function env(name: string): string {
  const v = process.env[name];
  if (!v) throw new Error(`Missing env var ${name}`);
  return v;
}

let client: AwsClient | null = null;
function getClient(): AwsClient {
  if (!client) {
    client = new AwsClient({
      accessKeyId: env("R2_ACCESS_KEY_ID"),
      secretAccessKey: env("R2_SECRET_ACCESS_KEY"),
      service: "s3",
      region: "auto",
    });
  }
  return client;
}

function objectEndpoint(key: string): string {
  const encoded = key.split("/").map(encodeURIComponent).join("/");
  return `https://${env("R2_ACCOUNT_ID")}.r2.cloudflarestorage.com/${env(
    "R2_BUCKET"
  )}/${encoded}`;
}

export function r2PublicUrl(key: string): string {
  const base = env("NEXT_PUBLIC_R2_PUBLIC_URL").replace(/\/+$/, "");
  return `${base}/${key}`;
}

/** Upload (or overwrite) an object. Throws on any non-2xx response. */
export async function r2Put(
  key: string,
  body: Buffer | Uint8Array,
  contentType: string,
  cacheControl = "public, max-age=31536000, immutable"
): Promise<string> {
  const res = await getClient().fetch(objectEndpoint(key), {
    method: "PUT",
    body: body as unknown as BodyInit,
    headers: { "Content-Type": contentType, "Cache-Control": cacheControl },
  });
  if (!res.ok) {
    throw new Error(
      `R2 upload failed for ${key}: ${res.status} ${await res.text()}`
    );
  }
  return r2PublicUrl(key);
}

/** True if the object exists in the bucket. */
export async function r2Exists(key: string): Promise<boolean> {
  const res = await getClient().fetch(objectEndpoint(key), { method: "HEAD" });
  return res.ok;
}

/** Fetch an object via its public URL. Returns null if missing. */
export async function r2GetPublic(key: string): Promise<Buffer | null> {
  const res = await fetch(r2PublicUrl(key));
  if (!res.ok) return null;
  return Buffer.from(await res.arrayBuffer());
}

export const tileKey = (dishId: number | string, tileIndex: number | string, blurred: boolean) =>
  `tiles/${dishId}/${blurred ? "blurred" : "regular"}-${tileIndex}.jpg`;
