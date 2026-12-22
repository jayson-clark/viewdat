/** Signatures of forwarded channel batches (sections §8.4). */
import { createHmac, timingSafeEqual } from "node:crypto";

/** A key for publish signatures (sections §8.4): `kid` names it in `Viewdat-Signature`. */
export interface RemoteKey {
  kid: string;
  secret: string;
}

/** How far a signature's time may be from now, in seconds. */
const WINDOW_S = 300;

function mac(key: RemoteKey, t: number, body: string): Buffer {
  // An empty secret (an environment variable that isn't set, say) is one that anybody can sign with.
  if (!key.secret) throw new Error(`the publish key "${key.kid}" has no secret`);
  return createHmac("sha256", key.secret).update(`${t}.${body}`).digest();
}

/** `Viewdat-Signature` for a forwarded batch: `t=<unix seconds>,k=<kid>,v1=<base64url HMAC-SHA256 of "t.body">`. */
export async function signBatch(body: string, key: RemoteKey, now = Date.now()): Promise<string> {
  const t = Math.floor(now / 1000);
  return `t=${t},k=${key.kid},v1=${mac(key, t, body).toString("base64url")}`;
}

/** Whether `header` signs `body` with one of `keys`, within 300 seconds of now (compared in constant time). */
export async function verifySignature(header: string | null, body: string, keys: readonly RemoteKey[], now = Date.now()): Promise<boolean> {
  if (!header) return false;
  const parts = Object.fromEntries(header.split(",").map((p) => p.trim().split("=", 2) as [string, string]));
  const t = /^\d{1,15}$/.test(parts.t ?? "") ? Number(parts.t) : Number.NaN;
  const key = keys.find((k) => k.kid === parts.k);
  // 43 characters: the unpadded base64url of 32 bytes.
  if (!key || !(Math.abs(now / 1000 - t) <= WINDOW_S) || !/^[A-Za-z0-9_-]{43}$/.test(parts.v1 ?? "")) return false;
  return timingSafeEqual(mac(key, t, body), Buffer.from(parts.v1!, "base64url"));
}
