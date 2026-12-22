/** Signatures of forwarded channel batches (sections §8.4). */

/** A key for publish signatures (sections §8.4): `kid` names it in `Viewdat-Signature`. */
export interface RemoteKey {
  kid: string;
  secret: string;
}

const SIGNATURE_WINDOW_S = 300;
const enc = new TextEncoder();
/** Each key's imported HMAC key, imported once. */
const imported = new WeakMap<RemoteKey, Promise<CryptoKey>>();

function cryptoKey(key: RemoteKey): Promise<CryptoKey> {
  let k = imported.get(key);
  if (!k) imported.set(key, (k = crypto.subtle.importKey("raw", enc.encode(key.secret), { name: "HMAC", hash: "SHA-256" }, false, ["sign", "verify"])));
  return k;
}

const base64url = (bytes: Uint8Array): string =>
  btoa(String.fromCharCode(...bytes))
    .replace(/\+/g, "-")
    .replace(/\//g, "_")
    .replace(/=+$/, "");

function fromBase64url(s: string): Uint8Array<ArrayBuffer> | null {
  if (!/^[A-Za-z0-9_-]+$/.test(s)) return null;
  try {
    return Uint8Array.from(atob(s.replace(/-/g, "+").replace(/_/g, "/")), (ch) => ch.charCodeAt(0));
  } catch {
    return null; // not a base64 length
  }
}

/** `Viewdat-Signature` for a forwarded batch: `t=<unix seconds>,k=<kid>,v1=<base64url HMAC-SHA256 of "t.body">`. */
export async function signBatch(body: string, key: RemoteKey, now = Date.now()): Promise<string> {
  const t = Math.floor(now / 1000);
  const sig = new Uint8Array(await crypto.subtle.sign("HMAC", await cryptoKey(key), enc.encode(`${t}.${body}`)));
  return `t=${t},k=${key.kid},v1=${base64url(sig)}`;
}

/** Whether `header` signs `body` with one of `keys`, within 300 seconds of now (compared in constant time). */
export async function verifySignature(header: string | null, body: string, keys: readonly RemoteKey[], now = Date.now()): Promise<boolean> {
  if (!header) return false;
  const parts = Object.fromEntries(header.split(",").map((p) => p.trim().split("=", 2) as [string, string]));
  const t = /^\d{1,15}$/.test(parts.t ?? "") ? Number(parts.t) : Number.NaN;
  const key = keys.find((k) => k.kid === parts.k);
  if (!key || !(Math.abs(now / 1000 - t) <= SIGNATURE_WINDOW_S) || typeof parts.v1 !== "string") return false;
  const sig = fromBase64url(parts.v1);
  return sig !== null && crypto.subtle.verify("HMAC", await cryptoKey(key), sig, enc.encode(`${t}.${body}`));
}
