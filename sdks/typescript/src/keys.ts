/** The rule for an app's HMAC keys: those that seal args (protocol §7.3.1) and those that sign batches (sections §8.4). */
import { isObject } from "./util.js";

interface Key {
  kid: string;
  secret: string;
}

const KID = /^[A-Za-z0-9_-]{1,32}$/;

/**
 * Throws on a malformed `kid`, or a secret under 32 bytes (UTF-8). The error is about `name` and has neither of the two:
 * with both in the wrong place, the `kid` is the secret.
 */
export function checkKey(name: string, key: Key): void {
  if (!isObject(key)) throw new Error(`${name} isn't a { kid, secret }`);
  if (typeof key.kid !== "string" || !KID.test(key.kid)) throw new Error(`${name}: its kid must be 1 to 32 characters from A-Za-z0-9_-`);
  if (typeof key.secret !== "string" || Buffer.byteLength(key.secret) < 32)
    throw new Error(`${name}: its secret must be at least 32 bytes (for example the base64 of 32 random bytes)`);
}

/** `checkKey` for each of `keys`, whose `kid`s must differ. An error names a key by its place: `seal key 2`. */
export function checkKeys(kind: "seal key" | "publish key", keys: readonly Key[]): void {
  const seen = new Set<string>();
  keys.forEach((k, i) => {
    checkKey(`${kind} ${i + 1}`, k);
    if (seen.has(k.kid)) throw new Error(`${kind} ${i + 1}: its kid "${k.kid}" is used twice`);
    seen.add(k.kid);
  });
}
