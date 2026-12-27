#!/usr/bin/env node
// Validates the spec's machine-readable parts against each other:
//  - every conformance fixture against spec/conformance/fixture.schema.json
//  - every protocol payload embedded in a fixture against spec/schema/protocol.schema.json
//  - every catalog embedded in a fixture against spec/schema/catalog.schema.json
//  - `validate` fixtures: the schema verdict must equal `valid`
//  - SDK oracles (`serialize`, `expand`, `progressive`, `stream`) must be in canonical encoding (protocol §1)
//  - `progressive`: defer markers are well-formed, line 1's `deferred` names nodes in it, and
//    every later line resolves a deferred id; `stream`: messages are ChannelMessages
//  - every catalog in spec/conformance/catalogs/ against catalog.schema.json, and `$defs` agreeing with `tokens`
//  - `diff`: applying `expect` to `before` (with a minimal op applier) gives `after`
//  - `encode`: the catalog exists, `input` and the expected output are protocol payloads (the output canonical)
//  - `$src` (protocol §3.3): only in development expand fixtures and in whole-document previews (and development
//    document responses); every top-level `path` points at a reference of the fixture's source naming the same section
//  - `breakpoint`: widths are distinct; `http`: theme stubs and theme resources are themes, previews are canonical
//  - `http`: stub documents and ops are protocol payloads (source `seal: true` aside), expected documents and
//    batches are canonical, error bodies are well-formed, captured header names are captured before use, args
//    shapes exist, request bodies are EventRequests, and the sealed-args rules hold: the protocol's worked example
//    matches a hard-coded vector, every expected `sealed` (written in its opened form { kid, e, a, p }) names a
//    fixture key and the routed path, and each request to a sealed handler expects the verdict the algorithm
//    gives (200-ish, 400 invalid_seal). Server documents say the protocol version, 1.0.
// Usage: node scripts/check-spec.mjs   (exit 1 on any failure)

import { readFileSync, readdirSync, statSync } from "node:fs";
import { join, relative } from "node:path";
import { fileURLToPath } from "node:url";
import Ajv2020 from "ajv/dist/2020.js";
import { createHmac } from "node:crypto";
import { routedPath, seal, verify } from "./seal.mjs";

const root = fileURLToPath(new URL("..", import.meta.url));
const read = (p) => JSON.parse(readFileSync(join(root, p), "utf8"));

const protocolSchema = read("spec/schema/protocol.schema.json");
const catalogSchema = read("spec/schema/catalog.schema.json");
const fixtureSchema = read("spec/conformance/fixture.schema.json");

const ajv = new Ajv2020({ allErrors: true, strict: false });
ajv.addSchema(protocolSchema);
ajv.addSchema(catalogSchema);
ajv.addSchema(fixtureSchema);

const P = protocolSchema.$id;
const compiled = new Map();
function validator(ref) {
  let v = compiled.get(ref);
  if (!v) compiled.set(ref, (v = ajv.getSchema(ref)));
  if (!v) throw new Error(`no schema ${ref}`);
  return v;
}
const def = (name) => `${P}#/$defs/${name}`;

const failures = [];
let checks = 0;

function check(file, where, ref, value) {
  checks++;
  const v = validator(ref);
  if (!v(value)) {
    failures.push(`${file} ${where}: not a valid ${ref.split("/").pop()}\n    ${ajv.errorsText(v.errors, { separator: "\n    " })}`);
  }
}

// ── Fixture catalogs (spec/conformance/catalogs) ────────────────────────────

const catalogDir = join(root, "spec/conformance/catalogs");
const catalogs = new Map();
for (const name of readdirSync(catalogDir).sort()) {
  if (!name.endsWith(".json")) continue;
  const file = `spec/conformance/catalogs/${name}`;
  const c = read(file);
  catalogs.set(name.slice(0, -5), c);
  check(file, "(catalog)", catalogSchema.$id, c);
  checks++;
  if (c.name !== name.slice(0, -5)) failures.push(`${file}: names catalog "${c.name}"; the file must be named after it`);
  for (const [group, values] of Object.entries(c.tokens ?? {})) {
    const e = c.$defs?.[`tokens.${group}`]?.enum;
    if (!e || JSON.stringify([...e].sort()) !== JSON.stringify(Object.keys(values).sort()))
      failures.push(`${file}: $defs.tokens.${group} disagrees with tokens.${group}`);
  }
  // catalog-format §2: `breakpoints` lists exactly the values of the breakpoint group.
  const bp = c.tokens?.breakpoint;
  if (bp && JSON.stringify([...(c.breakpoints ?? [])].sort()) !== JSON.stringify(Object.keys(bp).sort()))
    failures.push(`${file}: breakpoints doesn't list exactly the values of tokens.breakpoint`);
}

function catalogOf(file, ref) {
  checks++;
  if (typeof ref !== "string") {
    check(file, "catalog", catalogSchema.$id, ref);
    return ref;
  }
  const c = catalogs.get(ref);
  if (!c) failures.push(`${file}: no catalog "${ref}" in spec/conformance/catalogs/`);
  return c;
}

/** Args shapes defined in prose in the conformance README. */
const ARGS_SHAPES = new Set(["Item", "Filter", "Limit"]);

/** The protocol version this spec describes (protocol §8): what a server's documents say. */
const SERVER_VERSION = "1.0";

// The worked example of protocol §7.3.1, hard-coded here and recomputed with node:crypto alone (not scripts/seal.mjs),
// so a change to either the spec text or the reference implementation is caught.
{
  const secret = "viewdat-test-secret-0123456789abcdef0123456789";
  const payload = "eyJlIjoiY2FydC5yZW1vdmUiLCJhIjp7InNrdSI6IkEiLCJxdHkiOjJ9LCJwIjoiL2NhcnQifQ";
  const json = '{"e":"cart.remove","a":{"sku":"A","qty":2},"p":"/cart"}';
  const mac = createHmac("sha256", secret).update(`k1.${payload}`).digest("base64url");
  const sealed = `k1.${payload}.${mac}`;
  if (Buffer.from(payload, "base64url").toString() !== json) failures.push("the worked example's payload isn't the base64url of its JSON");
  const text = readFileSync(join(root, "spec/protocol.md"), "utf8");
  for (const needle of [secret, json, payload, sealed])
    if (!text.includes(needle)) failures.push(`spec/protocol.md §7.3.1 doesn't contain the worked example (${needle})`);
  checks += 2;
}

/** Removes the source-only `seal` field from `server` actions, so a stub source validates as a wire payload. */
function stripSeal(n) {
  if (Array.isArray(n)) return n.map(stripSeal);
  if (n === null || typeof n !== "object") return n;
  const out = {};
  for (const [k, v] of Object.entries(n)) {
    if (k === "seal" && n.do === "server") continue;
    out[k] = stripSeal(v);
  }
  return out;
}
const hasSeal = (n) => JSON.stringify(n).includes('"seal":true');

/** Every `server` action of a value that carries a `sealed` in its opened form { kid, e, a, p } (what expected bodies use). */
function* seals(n) {
  if (Array.isArray(n)) for (const v of n) yield* seals(v);
  else if (n && typeof n === "object") {
    if (n.do === "server" && n.sealed !== undefined) yield n;
    for (const v of Object.values(n)) yield* seals(v);
  }
}

/** The value with each opened `sealed` replaced by a genuine sealed string, so it validates as a wire payload. */
function closeSeals(n, keys) {
  if (Array.isArray(n)) return n.map((v) => closeSeals(v, keys));
  if (n === null || typeof n !== "object") return n;
  const out = {};
  for (const [k, v] of Object.entries(n)) {
    const o = k === "sealed" && n.do === "server" && v && typeof v === "object" ? v : undefined;
    const key = o && keys.find((x) => x.kid === o.kid);
    out[k] = key ? seal(key, o.e, o.a, o.p) : closeSeals(v, keys);
  }
  return out;
}

// ── Source mapping (protocol §3.3, sections §3.1) ───────────────────────────

/** Every node of a value that carries `$src`. */
function* srcNodes(n) {
  if (Array.isArray(n)) for (const v of n) yield* srcNodes(v);
  else if (n && typeof n === "object") {
    if (typeof n.type === "string" && n.$src !== undefined) yield n;
    for (const v of Object.values(n)) yield* srcNodes(v);
  }
}

const PATH_STEP = "(?:children\\.\\d+|slots\\.[^.]+\\.\\d+|fallback)";
const TOP_PATH = new RegExp(`^root(?:\\.${PATH_STEP})*$`);
const NESTED_PATH = new RegExp(`^(?:${PATH_STEP}(?:\\.${PATH_STEP})*)?$`);

/** `$src` is development-only: `allowed` says whether this value may have it; `source` (optional) is the document its top-level paths point into. */
function checkSrc(file, where, value, allowed, source) {
  for (const n of srcNodes(value)) {
    checks++;
    const { section, ref, path } = n.$src;
    if (!allowed) {
      failures.push(`${file} ${where}: node has $src, which only development output and previews carry`);
      continue;
    }
    const top = path.startsWith("root");
    if (!(top ? TOP_PATH : NESTED_PATH).test(path)) failures.push(`${file} ${where}: $src.path "${path}" isn't a dotted path of children/slots/fallback steps`);
    if (top && source) {
      let at = source;
      for (const k of path.split(".")) at = at?.[k];
      if (!at || at.section !== section) failures.push(`${file} ${where}: $src.path "${path}" doesn't point at a reference to "${section}" in the source`);
      else if (at.id !== ref) failures.push(`${file} ${where}: $src.ref ${JSON.stringify(ref)} isn't the id of the reference at "${path}"`);
    }
  }
}

// ── Canonical encoding (protocol §1) ────────────────────────────────────────

const ACTION_DEFAULTS = { send: "none", concurrency: "queue", once: false };
const NAV_DEFAULTS = { presentation: "push", replace: false };
const OP_DEFAULTS = { slot: "children", at: "end", ifExists: false, animate: false };

function canonicalIssues(value, kind, path = "$", out = []) {
  const isEmpty = (v) => v != null && typeof v === "object" && Object.keys(v).length === 0;
  if (kind === "Node") {
    if (value.section !== undefined) return out; // section refs only appear in sources
    for (const k of ["props", "children", "slots", "on"]) if (isEmpty(value[k])) out.push(`${path}.${k} is empty`);
    if (value.visible === true) out.push(`${path}.visible is the default (true)`);
    for (const [i, c] of (value.children ?? []).entries()) canonicalIssues(c, "Node", `${path}.children[${i}]`, out);
    for (const [s, list] of Object.entries(value.slots ?? {})) {
      for (const [i, c] of list.entries()) canonicalIssues(c, "Node", `${path}.slots.${s}[${i}]`, out);
    }
    if (value.fallback) canonicalIssues(value.fallback, "Node", `${path}.fallback`, out);
    for (const [e, a] of Object.entries(value.on ?? {})) canonicalIssues(a, "Action", `${path}.on.${e}`, out);
  } else if (kind === "Action") {
    const defaults = value.do === "navigate" ? { ...ACTION_DEFAULTS, ...NAV_DEFAULTS } : ACTION_DEFAULTS;
    for (const [k, d] of Object.entries(defaults)) if (value[k] === d) out.push(`${path}.${k} is the default (${JSON.stringify(d)})`);
    // An empty `args: {}` is kept as written (protocol §1).
    if (value.do === "server" && value.concurrencyKey !== undefined && value.concurrencyKey === value.event)
      out.push(`${path}.concurrencyKey is the default (the event name)`);
    if (value.do === "refresh" && Array.isArray(value.keep) && value.keep.length === 0) out.push(`${path}.keep is empty`);
    if (value.onError) canonicalIssues(value.onError, "Action", `${path}.onError`, out);
    for (const [i, a] of (value.actions ?? []).entries()) canonicalIssues(a, "Action", `${path}.actions[${i}]`, out);
    for (const [i, o] of (value.do === "apply" ? value.ops : []).entries()) canonicalIssues(o, "Op", `${path}.ops[${i}]`, out);
  } else if (kind === "Op") {
    const defaults = value.op === "navigate" ? { ...OP_DEFAULTS, ...NAV_DEFAULTS } : OP_DEFAULTS;
    for (const [k, d] of Object.entries(defaults)) if (value[k] === d) out.push(`${path}.${k} is the default (${JSON.stringify(d)})`);
    if (value.op === "refresh" && Array.isArray(value.keep) && value.keep.length === 0) out.push(`${path}.keep is empty`);
    if (value.node) canonicalIssues(value.node, "Node", `${path}.node`, out);
    for (const [i, n] of (value.nodes ?? []).entries()) canonicalIssues(n, "Node", `${path}.nodes[${i}]`, out);
    if (value.action) canonicalIssues(value.action, "Action", `${path}.action`, out);
  } else if (kind === "Document") {
    if (value.viewdat !== SERVER_VERSION) out.push(`${path}.viewdat is ${value.viewdat}: a server document says ${SERVER_VERSION}`);
    for (const k of ["state", "meta"]) if (isEmpty(value[k])) out.push(`${path}.${k} is empty`);
    if (Array.isArray(value.channels) && value.channels.length === 0) out.push(`${path}.channels is empty`);
    if (value.options) {
      for (const [k, v] of Object.entries(value.options)) if (v === false) out.push(`${path}.options.${k} is the default (false)`);
      if (isEmpty(value.options)) out.push(`${path}.options is empty`);
    }
    if (value.root !== null) canonicalIssues(value.root, "Node", `${path}.root`, out);
  } else if (kind === "Batch") {
    for (const [i, o] of value.ops.entries()) canonicalIssues(o, "Op", `${path}.ops[${i}]`, out);
  }
  return out;
}

function checkCanonical(file, where, kind, value) {
  checks++;
  for (const issue of canonicalIssues(value, kind)) failures.push(`${file} ${where}: not canonical: ${issue}`);
}

/** The request's path relative to the app's mount. */
function requestPath(f, r) {
  const p = r.path;
  const base = f.basePath;
  return base && (p === base || p.startsWith(`${base}/`) || p.startsWith(`${base}?`)) ? p.slice(base.length) || "/" : p;
}

/** The request body as the server receives it: the raw text of a string body, the JSON of any other. */
const bodyText = (r) => (typeof r.body === "string" ? r.body : JSON.stringify(r.body));

/** A request body that is meant to be an event request validates as one (protocol §7.3.1: `sealed` is any string there). */
function eventRequestBody(file, where, r) {
  if (r.method !== "POST" || r.body === undefined) return;
  const code = r.expect.body?.error?.code;
  if (["invalid_request", "unsupported_media_type", "payload_too_large"].includes(code)) return;
  let b;
  try {
    b = JSON.parse(bodyText(r));
  } catch {
    return;
  }
  if (!b || typeof b !== "object" || typeof b.event !== "string") return;
  check(file, `${where} request body`, def("EventRequest"), b);
}

/** Every `sealed` in an expected body names a fixture key and the routed path. */
function verifySeals(file, where, keys, body, path) {
  for (const a of seals(body)) {
    checks++;
    const o = a.sealed;
    if (!o || typeof o !== "object" || !keys.some((k) => k.kid === o.kid) || o.e !== a.event || o.p !== path) {
      failures.push(
        `${file} ${where}: the sealed of ${a.event} isn't { kid of a fixture key, e: its event, a, p: ${path} } (run scripts/gen-sealed-fixtures.mjs)`,
      );
    }
  }
}

/** A request to a sealed handler must expect the verdict the sealing algorithm gives (protocol §7.3.1). */
function sealedVerdict(file, where, f, keys, r) {
  if (r.method !== "POST" || r.body === undefined) return;
  let b;
  try {
    b = JSON.parse(bodyText(r));
  } catch {
    return;
  }
  if (!b || typeof b !== "object" || typeof b.event !== "string") return;
  const path = routedPath(requestPath(f, r)) ?? "";
  const handler =
    (f.events ?? []).find((e) => e.name === b.event && e.path === path) ?? (f.events ?? []).find((e) => e.name === b.event && e.path === undefined);
  if (!handler?.sealed) return;
  checks++;
  const { status, body } = r.expect;
  const code = body?.error?.code;
  if (b.sealed !== undefined && typeof b.sealed !== "string") {
    if (status !== 400 || code !== "invalid_request") failures.push(`${file} ${where}: a sealed that isn't a string is 400 invalid_request`);
  } else if (r.headers?.["Viewdat-Protocol"] === null) {
    if (status !== 400 || code !== "missing_protocol") failures.push(`${file} ${where}: an event without Viewdat-Protocol is 400 missing_protocol`);
  } else if (verify(keys, b.sealed, b.event, path) !== undefined) {
    if (code === "invalid_seal") failures.push(`${file} ${where}: the seal verifies, but ${status} invalid_seal is expected`);
  } else if (status !== 400 || code !== "invalid_seal") {
    failures.push(`${file} ${where}: the seal doesn't verify, so 400 invalid_seal is expected`);
  }
}

// ── diff: a minimal op applier, to prove each expected diff turns `before` into `after` ──

const canon = (v) =>
  Array.isArray(v)
    ? `[${v.map(canon).join(",")}]`
    : v && typeof v === "object"
      ? `{${Object.keys(v)
          .sort()
          .map((k) => `${JSON.stringify(k)}:${canon(v[k])}`)
          .join(",")}}`
      : JSON.stringify(v);

function applyToTree(root, ops) {
  const tree = structuredClone(root);
  const find = (id, n = tree, parent = null, slot = null) => {
    if (n.id === id) return { node: n, parent, slot };
    for (const [s, list] of [["children", n.children ?? []], ...Object.entries(n.slots ?? {})]) {
      for (const c of list) {
        const hit = find(id, c, n, s);
        if (hit) return hit;
      }
    }
    return null;
  };
  const list = (n, slot) => (slot === "children" ? (n.children ??= []) : ((n.slots ??= {})[slot] ??= []));
  const must = (id) =>
    find(id) ??
    (() => {
      throw new Error(`op targets missing id "${id}"`);
    })();
  const detach = (id) => {
    const { node, parent, slot } = must(id);
    if (!parent) throw new Error(`op detaches the root "${id}"`);
    const l = list(parent, slot);
    l.splice(l.indexOf(node), 1);
    return node;
  };
  const place = (op, nodes) => {
    const l = list(must(op.parent).node, op.slot ?? "children");
    const at = op.at ?? "end";
    let i = at === "start" ? 0 : at === "end" ? l.length : l.findIndex((c) => c.id === (at.before ?? at.after));
    if (i < 0) throw new Error(`op names a sibling that isn't there: ${JSON.stringify(at)}`);
    if (at.after) i++;
    l.splice(i, 0, ...nodes);
  };
  const merge = (obj, patch) => {
    const out = { ...obj };
    for (const [k, v] of Object.entries(patch)) v === null ? delete out[k] : (out[k] = v);
    return out;
  };
  for (const op of ops) {
    if (op.op === "replace") {
      const { node, parent, slot } = must(op.id);
      if (!parent) return applyToTree(op.node, []);
      const l = list(parent, slot);
      l[l.indexOf(node)] = structuredClone(op.node);
    } else if (op.op === "update") {
      const { node } = must(op.id);
      if (op.props) node.props = merge(node.props ?? {}, op.props);
      if (op.on) node.on = merge(node.on ?? {}, op.on);
      if (op.visible !== undefined) node.visible = op.visible;
    } else if (op.op === "remove") detach(op.id);
    else if (op.op === "insert") place(op, structuredClone(op.nodes));
    else if (op.op === "move") place(op, [detach(op.id)]);
    else throw new Error(`a diff doesn't produce "${op.op}"`);
  }
  (function tidy(n) {
    for (const k of ["props", "on", "children", "slots"]) {
      if (n[k] && Object.keys(n[k]).length === 0) delete n[k];
    }
    for (const [s, l] of Object.entries(n.slots ?? {})) if (l.length === 0) delete n.slots[s];
    if (n.slots && Object.keys(n.slots).length === 0) delete n.slots;
    if (n.visible === true) delete n.visible;
    (n.children ?? []).forEach(tidy);
    Object.values(n.slots ?? {}).forEach((l) => l.forEach(tidy));
  })(tree);
  return tree;
}

// ── Per-kind checks ─────────────────────────────────────────────────────────

const kinds = {
  remote(f, file) {
    // The rewritten output is ordinary protocol: the nodes, ops, and actions a host sends its client. The platform's
    // may hold what isn't a node (a section reference, a defer) or isn't the op's own (a `do`), which rewriting drops
    // (sections §8.2).
    const nodesOnly = ({ do: _do, actions: _actions, ...o }) => ({
      ...o,
      ...(o.node && { node: stripRefs(o.node) }),
      ...(o.nodes && { nodes: o.nodes.map(stripRefs) }),
    });
    if (f.document) {
      if (f.expect.root !== null) check(file, "expect.root", def("Node"), f.expect.root);
      check(file, "document.root", def("Node"), stripRefs(f.document.root));
    }
    (f.ops ?? []).forEach((o, i) => check(file, `ops[${i}]`, def("Op"), nodesOnly(o)));
    if (f.ops) f.expect.forEach((o, i) => check(file, `expect[${i}]`, def("Op"), o));
    (f.actions ?? []).forEach((a, i) => check(file, `actions[${i}]`, def("Action"), a));
    if (f.actions) f.expect.forEach((a, i) => check(file, `expect[${i}]`, def("Action"), a));
  },
  diff(f, file) {
    // `after` may be a source tree (spelled-out defaults) when the fixture gives its canonical form in `afterCanonical`.
    for (const k of ["before", "after", ...(f.afterCanonical ? ["afterCanonical"] : [])]) {
      check(file, k, def("Node"), stripRefs(f[k]));
      if (!(k === "after" && f.afterCanonical)) checkCanonical(file, k, "Node", f[k]);
    }
    if (f.error) return;
    f.expect.forEach((op, i) => {
      const stub = { ...op, ...(op.node && { node: stripRefs(op.node) }), ...(op.nodes && { nodes: op.nodes.map(stripRefs) }) };
      check(file, `expect[${i}]`, def("Op"), stub);
      checkCanonical(file, `expect[${i}]`, "Op", op);
    });
    checks++;
    const target = f.afterCanonical ?? f.after;
    const after = { ...target, id: target.id ?? f.before.id };
    const got = applyToTree(f.before, f.expect);
    if (canon(got) !== canon(after))
      failures.push(`${file} "${f.description}": applying expect to before gives\n    ${canon(got)}\n  not after\n    ${canon(after)}`);
  },
  apply(f, file) {
    check(file, "before", def("Document"), f.before);
    if (f.expect.error !== "invalid_op") f.ops.forEach((op, i) => check(file, `ops[${i}]`, def("Op"), op));
    if (f.expect.document) check(file, "expect.document", def("Document"), f.expect.document);
    (f.expect.effects ?? []).forEach((op, i) => check(file, `expect.effects[${i}]`, def("Op"), op));
  },
  refresh(f, file) {
    check(file, "before", def("Document"), f.before);
    check(file, "after", def("Document"), f.after);
    (f.outstanding ?? []).forEach((a, i) => check(file, `outstanding[${i}]`, def("Action"), a));
  },
  resolve(f, file) {
    if (!f.invalid) check(file, "value", def("Value"), f.value);
    else {
      checks++;
      if (validator(def("Value"))(f.value)) failures.push(`${file}: invalid: true, but the value is schema-valid`);
    }
  },
  breakpoint(f, file) {
    checks++;
    const w = Object.values(f.widths);
    if (new Set(w).size !== w.length) failures.push(`${file}: breakpoint widths must be distinct`);
  },
  validate(f, file) {
    checks++;
    const base = f.schema === "protocol" ? P : catalogSchema.$id;
    const ref = f.def ? `${base}#/$defs/${f.def}` : base;
    const ok = validator(ref)(f.input);
    if (ok !== f.valid) failures.push(`${file} "${f.description}": schema says ${ok ? "valid" : "invalid"}, fixture expects ${f.valid ? "valid" : "invalid"}`);
  },
  serialize(f, file) {
    const as = f.as ?? "Node";
    check(file, "expect", def(as), f.expect);
    checkCanonical(file, "expect", as, f.expect);
  },
  expand(f, file) {
    for (const [name, s] of Object.entries(f.sections)) {
      if (s.output)
        check(file, `sections.${name}.output`, s.output.section ? def("SectionRef") : def("Node"), s.output.section ? s.output : stripRefs(s.output));
    }
    if (f.expect.document) {
      check(file, "expect.document", def("Document"), f.expect.document);
      checkCanonical(file, "expect.document", "Document", f.expect.document);
      checkSrc(file, "expect.document", f.expect.document, f.mode === "development", f.source);
    }
  },
  progressive(f, file) {
    const markers = [];
    const source = stripDefers(f.source, markers);
    for (const s of Object.values(f.sections ?? {})) if (s.output) stripDefers(s.output, markers);
    markers.forEach((m, i) => check(file, `defer marker ${i} ("${m.defer}")`, `${fixtureSchema.$id}#/$defs/DeferMarker`, m));
    check(file, "source", def("Document"), { ...source, root: stripRefs(source.root) });
    const p = f.expect.progressive;
    if (p.lines) {
      const [first, ...rest] = p.lines;
      check(file, "expect.progressive.lines[0]", def("Document"), first);
      checkCanonical(file, "expect.progressive.lines[0]", "Document", first);
      const ids = new Set();
      (function walk(n) {
        if (n.id !== undefined) ids.add(n.id);
        (n.children ?? []).forEach(walk);
        Object.values(n.slots ?? {}).forEach((l) => l.forEach(walk));
        if (n.fallback) walk(n.fallback);
      })(first.root);
      checks++;
      if (!first.deferred?.length) failures.push(`${file}: expect.progressive.lines[0] has no deferred ids (a response without any is plain JSON)`);
      for (const id of first.deferred ?? []) if (!ids.has(id)) failures.push(`${file}: deferred id "${id}" is not a node of lines[0]`);
      const open = new Set(first.deferred ?? []);
      rest.forEach((line, i) => {
        check(file, `expect.progressive.lines[${i + 1}]`, def("Batch"), line);
        checkCanonical(file, `expect.progressive.lines[${i + 1}]`, "Batch", line);
        checks++;
        const op = line.ops?.[0];
        if (line.ops?.length !== 1 || op.op !== "replace" || !open.has(op.id) || op.node?.id !== op.id) {
          failures.push(`${file}: expect.progressive.lines[${i + 1}] must be one replace of a deferred id, with the node carrying that id`);
        } else open.delete(op.id);
      });
    }
    if (f.expect.plain.document) {
      check(file, "expect.plain.document", def("Document"), f.expect.plain.document);
      checkCanonical(file, "expect.plain.document", "Document", f.expect.plain.document);
      checks++;
      if (f.expect.plain.document.deferred) failures.push(`${file}: a plain JSON document can't have deferred`);
    }
  },
  stream(f, file) {
    const sourceOps = (where, ops) =>
      ops.forEach((op, i) => {
        const o = { ...op };
        if (o.node) o.node = stripRefs(o.node);
        if (o.nodes) o.nodes = o.nodes.map(stripRefs);
        check(file, `${where}[${i}]`, def("Op"), o);
      });
    const messages = (where, list) =>
      list.forEach((m, i) => {
        check(file, `${where}[${i}]`, def("ChannelMessage"), m);
        if (m.ops) checkCanonical(file, `${where}[${i}]`, "Batch", m);
        checks++;
        if (m.error ? m.seq !== undefined || m.ops !== undefined : m.seq === undefined || m.ops === undefined) {
          failures.push(`${file} ${where}[${i}]: a message carries either { seq, ops } or { error }`);
        }
      });
    (f.history ?? []).forEach((h, i) => sourceOps(`history[${i}].ops`, h.ops));
    messages("expect", f.expect);
    (f.others ?? []).forEach((o, i) => {
      if (Array.isArray(o.expect)) messages(`others[${i}].expect`, o.expect);
      else {
        checks++;
        const { status, error, retryAfter } = o.expect;
        if ((status === 429) !== (error === "too_many_connections") || (status === 503) !== (error === "overloaded"))
          failures.push(`${file} others[${i}]: status ${status} doesn't go with error ${error}`);
        if ((status === 503) !== (retryAfter === "5")) failures.push(`${file} others[${i}]: 503 overloaded carries Retry-After: 5, and 429 none`);
      }
    });
    checks++;
    for (const [i, st] of (f.steps ?? []).entries()) {
      if (st.from !== undefined && st.from > (f.others ?? []).length) failures.push(`${file} steps[${i}]: from ${st.from} names no connection`);
    }
    (f.steps ?? []).forEach((s, i) => {
      if (s.publish) sourceOps(`steps[${i}].publish.ops`, s.publish.ops);
      if (s.messages) messages(`steps[${i}].messages`, s.messages);
    });
  },
  args(f, file) {
    checks++;
    if (!ARGS_SHAPES.has(f.shape)) failures.push(`${file}: unknown args shape "${f.shape}" (define it in the conformance README and in ARGS_SHAPES)`);
    const names = f.cases.map((c) => c.name);
    if (new Set(names).size !== names.length) failures.push(`${file}: duplicate case names`);
  },
  encode(f, file) {
    const c = catalogOf(file, f.catalog);
    checks++;
    if (c && f.client !== undefined && f.client > c.version)
      failures.push(`${file} "${f.description}": client ${f.client} is newer than the catalog (${c.version})`);
    const batch = f.as === "Batch";
    check(file, "input", def(batch ? "Batch" : "Document"), f.input);
    if (f.expect.document) {
      check(file, "expect.document", def("Document"), f.expect.document);
      checkCanonical(file, "expect.document", "Document", f.expect.document);
    }
    if (f.expect.batch) {
      check(file, "expect.batch", def("Batch"), f.expect.batch);
      checkCanonical(file, "expect.batch", "Batch", f.expect.batch);
    }
  },
  http(f, file) {
    catalogOf(file, f.catalog);
    const keys = f.sealKeys ?? [];
    checks++;
    if (new Set(keys.map((k) => k.kid)).size !== keys.length) failures.push(`${file}: duplicate seal key ids`);
    if (!keys.length && (hasSeal(f.views ?? {}) || hasSeal(f.events ?? []) || hasSeal(f.sections ?? {}))) failures.push(`${file}: seal: true without sealKeys`);
    if (!keys.length && (f.events ?? []).some((e) => e.sealed)) failures.push(`${file}: a sealed event without sealKeys`);
    for (const [name, s] of Object.entries(f.sections ?? {})) {
      if (s.output) check(file, `sections.${name}.output`, s.output.section ? def("SectionRef") : def("Node"), stripRefs(stripSeal(s.output)));
      checks++;
      if (s.params !== undefined && !ARGS_SHAPES.has(s.params)) failures.push(`${file}: section ${name} uses unknown params shape "${s.params}"`);
    }
    // In development a stub may be a theme the SDK must refuse (invalid_output): a request for it says so.
    const refused = new Set(
      f.requests
        .filter((r) => r.expect.body?.error?.code === "invalid_output" && r.path.startsWith("/_viewdat/themes/"))
        .map((r) => decodeURIComponent(r.path.slice("/_viewdat/themes/".length))),
    );
    for (const [id, t] of Object.entries(f.themes ?? {})) if (t.theme && !refused.has(id)) check(file, `themes.${id}`, def("Theme"), t.theme);
    for (const [path, s] of Object.entries(f.views ?? {})) {
      checks++;
      if (s.render.ops) failures.push(`${file}: view ${path} returns ops`);
      if (s.render.document) {
        const d = stripSeal(s.render.document);
        check(file, `views.${path}.render.document`, def("Document"), { ...d, root: stripRefs(d.root) });
      }
    }
    const seen = new Set();
    for (const [i, e] of (f.events ?? []).entries()) {
      checks++;
      const key = `${e.path ?? "(global)"} ${e.name}`;
      if (seen.has(key)) failures.push(`${file}: event ${key} is registered twice`);
      seen.add(key);
      if (e.path === undefined && !e.name.includes(".")) failures.push(`${file}: global event "${e.name}" must be namespaced`);
      if (e.args !== undefined && !ARGS_SHAPES.has(e.args)) failures.push(`${file}: events[${i}] uses unknown args shape "${e.args}"`);
      if (e.result.document) failures.push(`${file}: events[${i}] returns a document`);
      (e.result.ops ?? e.result.error?.ops ?? []).forEach((op, j) => check(file, `events[${i}] ops[${j}]`, def("Op"), stripSeal(op)));
    }
    const captured = new Set();
    f.requests.forEach((r, i) => {
      const where = `requests[${i}]${r.description ? ` (${r.description})` : ""}`;
      checks++;
      for (const v of Object.values(r.headers ?? {})) {
        for (const m of String(v ?? "").matchAll(/\{\{([^}]+)\}\}/g))
          if (!captured.has(m[1])) failures.push(`${file} ${where}: {{${m[1]}}} is used before it is captured`);
      }
      for (const [h, e] of Object.entries(r.expect.headers ?? {})) {
        if (e && typeof e === "object") {
          if (e.capture) captured.add(e.capture);
          const ref = e.equals ?? e.differs;
          if (ref !== undefined && !captured.has(ref)) failures.push(`${file} ${where}: header ${h} compares with "${ref}" before it is captured`);
        }
      }
      checks++;
      if (r.expect.body !== undefined && r.expect.bodyContains !== undefined) failures.push(`${file} ${where}: body and bodyContains are exclusive`);
      if (r.expect.bodySorted && r.expect.status !== 200) failures.push(`${file} ${where}: bodySorted on a ${r.expect.status}`);
      eventRequestBody(file, where, r);
      sealedVerdict(file, where, f, keys, r);
      const open = r.expect.body;
      if (open === undefined) return;
      const b = closeSeals(open, keys);
      checks++;
      const preview = r.path === "/_viewdat/preview";
      if (r.path.startsWith("/_viewdat/themes/") && r.expect.status === 200 && b) {
        check(file, `${where} expect.body`, def("Theme"), b);
        for (const g of ["tokens", "dark", "fonts"])
          if (b[g] && Object.keys(b[g]).length === 0) failures.push(`${file} ${where}: not canonical: ${g} is empty`);
        return;
      }
      if (preview && r.expect.status === 200 && b?.document) {
        check(file, `${where} expect.body.document`, def("Document"), b.document);
        checkCanonical(file, `${where} expect.body.document`, "Document", b.document);
        checkSrc(file, `${where} expect.body`, b, true, r.body?.document);
        checks++;
        if (Object.keys(b).length !== 1) failures.push(`${file} ${where}: a preview response is { document }`);
        return;
      }
      checkSrc(file, `${where} expect.body`, b, (f.mode ?? "production") === "development" && b.viewdat !== undefined, undefined);
      if (b === null) {
        if (r.expect.status === 200 && r.method !== "HEAD") failures.push(`${file} ${where}: a 200 GET/POST has a body`);
        return;
      }
      if (b.error) {
        const extra = Object.keys(b.error).filter((k) => k !== "code" && k !== "message");
        if (typeof b.error.code !== "string" || extra.length || (b.error.message !== undefined && typeof b.error.message !== "boolean")) {
          failures.push(`${file} ${where}: an expected error is { code, message?: boolean }`);
        }
        if (r.expect.status < 400) failures.push(`${file} ${where}: an error body with status ${r.expect.status}`);
        if (b.error.message === true && r.expect.status >= 500 && (f.mode ?? "production") === "production")
          failures.push(`${file} ${where}: production 5xx responses carry no message`);
        if (b.ops) {
          check(file, `${where} expect.body`, def("Batch"), { ops: b.ops });
          checkCanonical(file, `${where} expect.body`, "Batch", { ops: b.ops });
        }
      } else if (b.viewdat !== undefined) {
        check(file, `${where} expect.body`, def("Document"), b);
        checkCanonical(file, `${where} expect.body`, "Document", b);
        verifySeals(file, where, keys, open, routedPath(b.path));
      } else if (b.node !== undefined) {
        check(file, `${where} expect.body.node`, def("Node"), stripRefs(b.node));
        checkCanonical(file, `${where} expect.body.node`, "Node", b.node);
      } else {
        check(file, `${where} expect.body`, def("Batch"), b);
        checkCanonical(file, `${where} expect.body`, "Batch", b);
        verifySeals(file, where, keys, open, routedPath(requestPath(f, r)));
      }
    });
  },
  "catalog-compat"(f, file) {
    check(file, "old", catalogSchema.$id, f.old);
    check(file, "new", catalogSchema.$id, f.new);
  },
  dispatch(f, file) {
    check(file, "document", def("Document"), f.document);
    f.steps.forEach((s, i) => {
      // A fixture expecting `invalid_action` or `invalid_optimistic` dispatches an action the schema rejects, on purpose.
      const invalid = f.expect?.diagnostics?.some((d) => d === "invalid_action" || d === "invalid_optimistic");
      if (s.dispatch && !invalid) check(file, `steps[${i}].dispatch`, def("Action"), s.dispatch);
      if (s.ops) s.ops.forEach((op, j) => check(file, `steps[${i}].ops[${j}]`, def("Op"), op));
      if (s.channel) s.channel.forEach((op, j) => check(file, `steps[${i}].channel[${j}]`, def("Op"), op));
      if (s.body) check(file, `steps[${i}].body`, def("ErrorResponse"), s.body);
      if (s.check?.requests) s.check.requests.forEach((r, j) => check(file, `steps[${i}].check.requests[${j}]`, def("EventRequest"), r));
    });
    (f.expect?.requests ?? []).forEach((r, j) => check(file, `expect.requests[${j}]`, def("EventRequest"), r));
  },
};

/** Replaces defer markers with their placeholders (carrying the defer id), collecting the markers. */
function stripDefers(n, found) {
  if (n === null || typeof n !== "object") return n;
  if (typeof n.defer === "string" && n.type === undefined) {
    found.push(n);
    if (n.render?.node) stripDefers(n.render.node, found);
    if (n.fallback) stripDefers(n.fallback, found);
    const p = stripDefers(n.placeholder ?? {}, found);
    return p.id === undefined ? { ...p, id: n.defer } : p;
  }
  if (n.section !== undefined) return n;
  const out = { ...n };
  if (n.root) out.root = stripDefers(n.root, found);
  if (n.children) out.children = n.children.map((c) => stripDefers(c, found));
  if (n.slots) out.slots = Object.fromEntries(Object.entries(n.slots).map(([k, v]) => [k, v.map((c) => stripDefers(c, found))]));
  if (n.fallback) out.fallback = stripDefers(n.fallback, found);
  return out;
}

/** Section outputs may nest references; validate the Node shape with references replaced by a stub. */
function stripRefs(n) {
  if (n === null) return null;
  if (n.section !== undefined || n.defer !== undefined) return { type: "SectionRefStub" };
  const out = { ...n };
  if (n.children) out.children = n.children.map(stripRefs);
  if (n.slots) out.slots = Object.fromEntries(Object.entries(n.slots).map(([k, v]) => [k, v.map(stripRefs)]));
  if (n.fallback) out.fallback = stripRefs(n.fallback);
  return out;
}

// ── Walk fixtures ───────────────────────────────────────────────────────────

function* walk(dir) {
  for (const name of readdirSync(dir).sort()) {
    const p = join(dir, name);
    if (statSync(p).isDirectory()) yield* walk(p);
    else if (name.endsWith(".json")) yield p;
  }
}

const fixtureDir = join(root, "spec/conformance/fixtures");
const counts = {};
let files = 0;
for (const abs of walk(fixtureDir)) {
  const file = relative(root, abs);
  files++;
  let data;
  try {
    data = JSON.parse(readFileSync(abs, "utf8"));
  } catch (e) {
    failures.push(`${file}: invalid JSON: ${e.message}`);
    continue;
  }
  check(file, "(fixture)", fixtureSchema.$id, data);
  const dirKind = relative(fixtureDir, abs).split("/")[0];
  for (const f of Array.isArray(data) ? data : [data]) {
    if (f.kind !== dirKind) failures.push(`${file}: kind "${f.kind}" is in the ${dirKind}/ directory`);
    counts[f.kind] = (counts[f.kind] ?? 0) + 1;
    try {
      kinds[f.kind]?.(f, file);
    } catch (e) {
      failures.push(`${file}: ${e.message}`);
    }
  }
}

const summary = Object.entries(counts)
  .map(([k, n]) => `${k} ${n}`)
  .join(", ");
if (failures.length) {
  console.error(failures.map((f) => `✗ ${f}`).join("\n"));
  console.error(`\n${failures.length} failure(s) in ${files} files (${checks} checks; ${summary})`);
  process.exit(1);
}
console.log(`✓ spec check passed: ${files} fixture files, ${checks} checks (${summary})`);
