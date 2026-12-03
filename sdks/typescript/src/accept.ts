/**
 * The q-values of an `Accept` or `Accept-Encoding` header, by lower-cased name (RFC 9110 §12.4.2): `q` defaults to
 * 1 and an unparsable one counts as 0 (not acceptable). Media-type parameters other than `q` are ignored.
 */
export function qValues(header: string | null): Map<string, number> {
  const out = new Map<string, number>();
  if (!header) return out;
  for (const part of header.toLowerCase().split(",")) {
    const [name, ...params] = part.split(";");
    const key = name!.trim();
    if (!key) continue;
    let q = 1;
    for (const p of params) {
      const t = p.trim();
      if (t.startsWith("q=")) q = Number(t.slice(2)) || 0;
    }
    out.set(key, q);
  }
  return out;
}

/** Whether `Accept-Encoding` accepts gzip (`x-gzip` too), by its own entry, else by `*`. */
export function acceptsGzip(acceptEncoding: string | null): boolean {
  const q = qValues(acceptEncoding);
  return (q.get("gzip") ?? q.get("x-gzip") ?? q.get("*") ?? 0) > 0;
}

/** Whether an `Accept` header takes `type` (q > 0). */
export function acceptsType(accept: string | null, type: string): boolean {
  return (qValues(accept).get(type) ?? 0) > 0;
}
