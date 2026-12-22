/** The rule for an app's HMAC keys: those that seal args (protocol §7.3.1) and those that sign batches (sections §8.4). */
import { isObject } from "./util.js";

const KID = /^[A-Za-z0-9_-]{1,32}$/;

/** Throws on a malformed or duplicate `kid`, or a secret under 32 bytes (UTF-8). `what` names the keys in the errors. */
export function checkKeys(what: "seal key" | "publish key", keys: readonly { kid: string; secret: string }[]): void {
  const seen = new Set<string>();
  for (const k of keys) {
    // The message leaves the id out: it may be the secret, in the wrong place.
    if (!isObject(k) || typeof k.kid !== "string" || !KID.test(k.kid)) throw new Error(`a ${what} id must be 1 to 32 characters from A-Za-z0-9_-`);
    if (typeof k.secret !== "string" || Buffer.byteLength(k.secret) < 32)
      throw new Error(`${what} "${k.kid}": the secret must be at least 32 bytes (for example the base64 of 32 random bytes)`);
    if (seen.has(k.kid)) throw new Error(`${what} id "${k.kid}" is listed twice`);
    seen.add(k.kid);
  }
}
