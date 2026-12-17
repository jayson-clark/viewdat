/**
 * Sealed args (protocol §7.3.1): `sealed = "<kid>.<payload>.<mac>"`, where `payload` is the base64url of the JSON
 * `{"e": event, "a": args, "p": path}` and `mac` is the base64url of HMAC-SHA256 over `"<kid>.<payload>"`.
 * A seal proves the server chose these args for this event on this path, nothing more. It is not encrypted.
 */
import { createHmac, timingSafeEqual } from "node:crypto";
import type { Json } from "@viewdat/protocol";

/** A key for sealed args (protocol §7.3.1): its id, sent in the seal, and its HMAC secret. */
export interface SealKey {
  /** 1 to 32 characters from `A-Za-z0-9_-`. */
  kid: string;
  /** At least 32 bytes (UTF-8) of high-entropy text (for example the base64 of 32 random bytes). */
  secret: string;
}

const KID = /^[A-Za-z0-9_-]{1,32}$/;
const SEALED = /^([A-Za-z0-9_-]{1,32})\.([A-Za-z0-9_-]+)\.([A-Za-z0-9_-]{43})$/;

const isObject = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);

/**
 * The routed path of a document path or a request path (protocol §7.3.1): the query removed and percent-decoded
 * once, as UTF-8. Null when it doesn't start with `/` or doesn't decode.
 */
export function routedPath(path: string): string | null {
  const q = path.indexOf("?");
  const p = q < 0 ? path : path.slice(0, q);
  if (p.charCodeAt(0) !== 47) return null;
  try {
    return p.includes("%") ? decodeURIComponent(p) : p;
  } catch {
    return null;
  }
}

/** Something a seal can't cover: args that aren't JSON (a non-finite number, an `undefined` in an array). */
export class Unsealable extends Error {}

/** One walk: `JSON.stringify` would turn NaN, Infinity and an array's `undefined` into `null` without a word. */
function checkJson(v: unknown, at: string): void {
  if (typeof v === "number") {
    if (!Number.isFinite(v)) throw new Unsealable(`the arg ${at} is ${v}, which isn't JSON`);
  } else if (Array.isArray(v)) {
    v.forEach((x, i) => (x === undefined ? fail(`${at}[${i}]`) : checkJson(x, `${at}[${i}]`)));
  } else if (typeof v === "object" && v !== null) {
    for (const [k, x] of Object.entries(v)) if (x !== undefined) checkJson(x, `${at}.${k}`);
  }
}
const fail = (at: string): never => {
  throw new Unsealable(`the arg ${at} is undefined, which isn't JSON`);
};

const mac = (secret: string, data: string) => createHmac("sha256", secret).update(data, "ascii").digest("base64url");

/** The app's seal keys: the first seals, every key opens. */
export class Sealer {
  private readonly keys = new Map<string, string>();
  private readonly first: SealKey;

  /** Throws on a malformed `kid`, a duplicate `kid`, a secret under 32 bytes (UTF-8), or an empty list. */
  constructor(keys: readonly SealKey[]) {
    if (!Array.isArray(keys) || keys.length === 0) throw new Error("sealKeys must be a non-empty array of { kid, secret }");
    for (const k of keys) {
      if (!isObject(k) || typeof k.kid !== "string" || !KID.test(k.kid))
        throw new Error(`seal key id ${JSON.stringify((k as { kid?: unknown })?.kid)} must be 1 to 32 characters from A-Za-z0-9_-`);
      if (typeof k.secret !== "string" || Buffer.byteLength(k.secret) < 32)
        throw new Error(`seal key "${k.kid}": the secret must be at least 32 bytes (for example the base64 of 32 random bytes)`);
      if (this.keys.has(k.kid)) throw new Error(`seal key id "${k.kid}" is listed twice`);
      this.keys.set(k.kid, k.secret);
    }
    this.first = keys[0]!;
  }

  /** The `sealed` string for an action: `args` absent is `{}`. Throws `Unsealable` for args that aren't JSON. */
  seal(event: string, args: unknown, path: string): string {
    checkJson(args, "args");
    const head = `${this.first.kid}.${Buffer.from(JSON.stringify({ e: event, a: args ?? {}, p: path }), "utf8").toString("base64url")}`;
    return `${head}.${mac(this.first.secret, head)}`;
  }

  /** The args inside `sealed` when it is genuine and made for this `event` and `path`, else undefined. */
  open(sealed: unknown, event: string, path: string): Record<string, Json> | undefined {
    if (typeof sealed !== "string") return undefined;
    const m = SEALED.exec(sealed);
    const secret = m && this.keys.get(m[1]!);
    if (!secret) return undefined;
    if (!timingSafeEqual(Buffer.from(mac(secret, `${m[1]}.${m[2]}`)), Buffer.from(m[3]!))) return undefined;
    let p: unknown;
    try {
      p = JSON.parse(Buffer.from(m[2]!, "base64url").toString("utf8"));
    } catch {
      return undefined;
    }
    return isObject(p) && p.e === event && p.p === path && isObject(p.a) ? (p.a as Record<string, Json>) : undefined;
  }
}
