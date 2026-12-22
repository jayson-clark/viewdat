/** Runners for the `encode` and `http` conformance kinds (spec/conformance/README.md). */
import { createHmac } from "node:crypto";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { brotliDecompressSync, gunzipSync } from "node:zlib";
import { describe, expect, it } from "vitest";
import { exportCatalog } from "@viewdat/catalog";
import { jcs } from "../src/jcs.js";
import { createApp } from "@viewdat/server";
import { quiet } from "./helpers.js";
import { build, canon, catalogs, fx, load, responsive, spec, themed } from "./http-fixtures.js";

for (const [name, catalog] of Object.entries({ fx, themed, responsive })) {
  it(`the Zod ${name} catalog matches catalogs/${name}.json`, () => {
    const file = JSON.parse(readFileSync(join(spec, `catalogs/${name}.json`), "utf8"));
    expect(canon(exportCatalog(catalog))).toEqual(canon(file));
  });
}

// ── encode ──────────────────────────────────────────────────────────────────

describe("encode conformance fixtures", () => {
  for (const { file, fx: f } of load("encode")) {
    it(`${file}: ${f.description}`, async () => {
      const catalog = catalogs[f.catalog as keyof typeof catalogs];
      const app = createApp({ catalog, mode: f.mode ?? "production", logger: quiet });
      const headers: Record<string, string> = { Accept: "application/vnd.viewdat+json", "Viewdat-Protocol": "1.0" };
      if (f.client !== undefined) headers["Viewdat-Catalog"] = `${f.catalog}@${f.client}`;
      const asDoc = (f.as ?? "Document") === "Document";
      let res: Response;
      if (asDoc) {
        app.view(f.input.path, () => f.input);
        res = await app.fetch(new Request(`http://viewdat.test${f.input.path}`, { headers }));
      } else {
        app.event("fx.encode", () => f.input.ops);
        res = await app.fetch(
          new Request("http://viewdat.test/", { method: "POST", headers: { ...headers, "Content-Type": "application/json" }, body: `{"event":"fx.encode"}` }),
        );
      }
      const body = await res.json();
      if (res.status === 200) expect(canon(body)).toEqual(canon(asDoc ? f.expect.document : f.expect.batch));
      else {
        expect(res.status).toBe(f.expect.status);
        expect(body.error.code).toBe(f.expect.error);
      }
    });
  }
});

const SET_HEADERS = new Set([
  "vary",
  "cache-control",
  "allow",
  "access-control-allow-methods",
  "access-control-allow-headers",
  "access-control-expose-headers",
]);
const asSet = (v: string) =>
  new Set(
    v
      .split(",")
      .map((x) => x.trim().toLowerCase())
      .filter(Boolean),
  );

/** An expected body against the actual one: exact canonical JSON, except `error` (code, and whether a message is present). */
/** `bodyContains`: every member given is present with a value that contains the given one; arrays and scalars must be equal. */
function contains(want: any, got: any): boolean {
  if (want && typeof want === "object" && !Array.isArray(want)) {
    return !!got && typeof got === "object" && !Array.isArray(got) && Object.entries(want).every(([k, v]) => k in got && contains(v, got[k]));
  }
  return jcs(want) === jcs(got);
}

/** Whether `text` is compact JSON whose objects have their keys sorted by UTF-16 code unit. */
function compactSorted(text: string): boolean {
  const sort = (v: any): any =>
    Array.isArray(v)
      ? v.map(sort)
      : v && typeof v === "object"
        ? Object.fromEntries(
            Object.keys(v)
              .sort()
              .map((k) => [k, sort(v[k])]),
          )
        : v;
  return JSON.stringify(sort(JSON.parse(text))) === text;
}

/** Each genuine `sealed` string in a body becomes its opened form { kid, e, a, p } (SDKs serialize the payload differently). */
function openSeals(v: any, keys: { kid: string; secret: string }[]): any {
  if (Array.isArray(v)) return v.map((x) => openSeals(x, keys));
  if (!v || typeof v !== "object") return v;
  const out: any = {};
  for (const [k, x] of Object.entries<any>(v)) {
    const m = k === "sealed" && typeof x === "string" ? /^([^.]+)\.([^.]+)\.([^.]+)$/.exec(x) : null;
    const key = m && keys.find((y) => y.kid === m[1]);
    const mac = key && createHmac("sha256", key.secret).update(`${m[1]}.${m[2]}`).digest("base64url");
    out[k] = key && mac === m[3] ? { kid: m[1], ...JSON.parse(Buffer.from(m[2]!, "base64url").toString()) } : openSeals(x, keys);
  }
  return out;
}

function checkBody(expected: any, actual: any, where: string) {
  if (expected && typeof expected === "object" && expected.error) {
    const { error, ...rest } = expected;
    const { error: got, ...gotRest } = actual;
    expect(got?.code, where).toBe(error.code);
    if (typeof error.message === "boolean") expect(typeof got?.message === "string", `${where}: error.message present`).toBe(error.message);
    expect(canon(gotRest), where).toEqual(canon(rest));
  } else expect(canon(actual), where).toEqual(canon(expected));
}

describe("http conformance fixtures", () => {
  for (const { file, fx: f } of load("http")) {
    it(`${file}: ${f.description}`, async () => {
      const app = build(f);
      const captures: Record<string, string | null> = {};
      for (const r of f.requests) {
        const where = `${r.method} ${r.path}${r.description ? ` (${r.description})` : ""}`;
        const headers: Record<string, string> = { Accept: "application/vnd.viewdat+json", "Viewdat-Protocol": "1.0" };
        if (r.method === "POST") headers["Content-Type"] = "application/json";
        for (const [k, v] of Object.entries<string | null>(r.headers ?? {})) {
          for (const d of Object.keys(headers)) if (d.toLowerCase() === k.toLowerCase()) delete headers[d];
          if (v !== null) headers[k] = v.replace(/\{\{(\w+)\}\}/g, (_, n: string) => captures[n] ?? "");
        }
        const body = r.body === undefined ? undefined : typeof r.body === "string" ? r.body : JSON.stringify(r.body);
        const res = await app.fetch(new Request(`http://viewdat.test${r.path}`, { method: r.method, headers, ...(body !== undefined ? { body } : {}) }));
        // The expected `viewdat` of a server's documents is the server's version, whatever the client sent.
        if (res.status === 200 && r.expect.body?.viewdat !== undefined)
          expect(res.headers.get("viewdat-protocol"), `${where}: Viewdat-Protocol`).toBe(r.expect.body.viewdat);
        expect(res.status, where).toBe(r.expect.status);
        for (const [name, want] of Object.entries<any>(r.expect.headers ?? {})) {
          const got = res.headers.get(name);
          const w = `${where}: ${name}`;
          if (want === null) expect(got, w).toBeNull();
          else if (typeof want === "string") {
            if (SET_HEADERS.has(name.toLowerCase())) expect(got === null ? null : asSet(got), w).toEqual(asSet(want));
            else expect(got, w).toBe(want);
          } else if (want.capture) {
            expect(got, w).not.toBeNull();
            captures[want.capture] = got;
          } else if (want.equals) expect(got, w).toBe(captures[want.equals]);
          else if (want.differs) expect(got === null || got !== captures[want.differs], w).toBe(true);
        }
        let bytes = new Uint8Array(await res.arrayBuffer());
        const enc = res.headers.get("content-encoding");
        if (enc === "br") bytes = brotliDecompressSync(bytes);
        else if (enc === "gzip") bytes = gunzipSync(bytes);
        const text = new TextDecoder().decode(bytes);
        if (r.expect.bodySorted) expect(compactSorted(text), `${where}: compact JSON with sorted keys`).toBe(true);
        if (r.expect.bodyContains !== undefined) expect(contains(r.expect.bodyContains, JSON.parse(text)), `${where}: body contains`).toBe(true);
        if (r.expect.body === undefined) continue;
        if (r.expect.body === null) expect(text, `${where}: empty body`).toBe("");
        else checkBody(r.expect.body, openSeals(JSON.parse(text), f.sealKeys ?? []), where);
      }
    });
  }
});
