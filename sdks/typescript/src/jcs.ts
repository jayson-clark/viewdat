/**
 * RFC 8785 JSON Canonicalization Scheme. ECMAScript's JSON.stringify already
 * produces JCS strings and numbers; JCS adds object keys sorted by UTF-16
 * code units (JavaScript's default string order). `undefined` members are
 * omitted, as JSON.stringify does.
 */
export function jcs(value: unknown): string {
  if (value === null || typeof value !== "object") {
    if (typeof value === "number" && !Number.isFinite(value)) throw new TypeError(`JCS: ${value} is not valid JSON`);
    const s = JSON.stringify(value);
    if (s === undefined) throw new TypeError(`JCS: ${typeof value} is not valid JSON`);
    return s;
  }
  if (Array.isArray(value)) return `[${value.map((v) => (v === undefined ? "null" : jcs(v))).join(",")}]`;
  const obj = value as Record<string, unknown>;
  const parts: string[] = [];
  for (const k of Object.keys(obj).sort()) {
    const v = obj[k];
    if (v === undefined || typeof v === "function") continue;
    parts.push(`${JSON.stringify(k)}:${jcs(v)}`);
  }
  return `{${parts.join(",")}}`;
}
