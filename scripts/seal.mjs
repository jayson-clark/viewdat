#!/usr/bin/env node
// Sealed args (protocol §7.3.1): the reference implementation used to build and check the sealed
// strings in the conformance fixtures. Library and CLI.
//
//   node scripts/seal.mjs <kid>:<secret> <event> '<args JSON>' <path>
//     prints the sealed string. Use '-' for absent args (sealed as {}).
//
// sealed = "<kid>.<payload>.<mac>": payload = base64url(JSON {"e","a","p"}), mac = base64url(HMAC-SHA256(secret,
// "<kid>.<payload>")), both without padding. `path` is the routed path: relative to the mount, no query
// string, percent-decoded as UTF-8.

import { createHmac, timingSafeEqual } from "node:crypto";
import { fileURLToPath } from "node:url";

/** A document or request path to the routed path: query stripped, percent-decoded as UTF-8. Null when it doesn't decode. */
export function routedPath(path) {
  let p;
  try {
    p = decodeURIComponent(path.split("?")[0]);
  } catch {
    return null; // an invalid percent sequence, or not valid UTF-8
  }
  return p.startsWith("/") ? p : null;
}

const mac = (secret, data) => createHmac("sha256", secret).update(data, "ascii").digest("base64url");

export function seal(key, event, args, path) {
  if (path === null || path === undefined) throw new Error(`can't seal ${event}: the path doesn't decode`);
  const head = `${key.kid}.${Buffer.from(JSON.stringify({ e: event, a: args ?? {}, p: path })).toString("base64url")}`;
  return `${head}.${mac(key.secret, head)}`;
}

/** `{ kid, e, a, p }` of a genuine sealed string under one of `keys` (an ordered list of { kid, secret }), else undefined. */
export function open(keys, sealed) {
  const m = typeof sealed === "string" && /^([A-Za-z0-9_-]{1,32})\.([A-Za-z0-9_-]+)\.([A-Za-z0-9_-]{43})$/.exec(sealed);
  const key = m && keys.find((k) => k.kid === m[1]);
  if (!key || !timingSafeEqual(Buffer.from(mac(key.secret, `${m[1]}.${m[2]}`)), Buffer.from(m[3]))) return undefined;
  try {
    const p = JSON.parse(Buffer.from(m[2], "base64url").toString("utf8"));
    return p !== null && typeof p === "object" && !Array.isArray(p) ? { kid: m[1], ...p } : undefined;
  } catch {
    return undefined; // a valid MAC over a payload that isn't JSON (or isn't an object)
  }
}

/** The args inside `sealed` when it is genuine and made for this event and path. */
export function verify(keys, sealed, event, path) {
  const o = open(keys, sealed);
  return o && o.e === event && o.p === path && o.a !== null && typeof o.a === "object" && !Array.isArray(o.a) ? o.a : undefined;
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const [ks, event, argsText, path] = process.argv.slice(2);
  if (!ks || !event || !argsText || !path) {
    console.error("usage: node scripts/seal.mjs <kid>:<secret> <event> '<args JSON>|-' <path>");
    process.exit(2);
  }
  const i = ks.indexOf(":");
  console.log(seal({ kid: ks.slice(0, i), secret: ks.slice(i + 1) }, event, argsText === "-" ? undefined : JSON.parse(argsText), routedPath(path)));
}
