#!/usr/bin/env node
// Regenerates spec/conformance/fixtures/http/sealed.json: the sealed-args fixtures (protocol §7.3.1).
// The `sealed` strings in requests come from scripts/seal.mjs. In expected bodies a `sealed` is written in its
// opened form, { kid, e, a, p }, because SDKs serialize the payload differently (the runners open each genuine
// `sealed` in the actual body before comparing). `pnpm spec:check` verifies the result independently.
// Usage: node scripts/gen-sealed-fixtures.mjs

import { writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { routedPath, seal } from "./seal.mjs";

const out = fileURLToPath(new URL("../spec/conformance/fixtures/http/sealed.json", import.meta.url));

const A = { kid: "k1", secret: "viewdat-test-secret-0123456789abcdef0123456789" };
const B = { kid: "k2", secret: "viewdat-test-secret-rotated-fedcba9876543210" };
const RM = { sku: "A", qty: 2 };

/** The sealed string of a request, for the routed path of `docPath`. */
const sealAt = (key, event, args, docPath) => seal(key, event, args, routedPath(docPath));
/** The opened form an expected body uses. */
const opened = (key, event, args, docPath) => ({ kid: key.kid, e: event, a: args ?? {}, p: routedPath(docPath) });

// ── Documents ───────────────────────────────────────────────────────────────

const button = (id, on) => ({ type: "Button", id, props: { label: id }, on: { press: on } });
const server = (event, args, extra = {}) => ({ do: "server", event, ...(args === undefined ? {} : { args }), ...extra });

/** `mode` "source" gives `seal: true` actions; a key gives wire actions sealed with it. */
function act(mode, docPath, event, args, sealed = true) {
  if (!sealed) return server(event, args);
  if (mode === "source") return server(event, args, { seal: true });
  return { do: "server", event, sealed: opened(mode, event, args, docPath) };
}

function cart(docPath, mode) {
  return {
    viewdat: "1.0",
    path: docPath,
    root: {
      type: "Stack",
      children: [
        button("remove", act(mode, docPath, "cart.remove", RM)),
        button("clear", act(mode, docPath, "cart.clear", undefined)),
        button("note", act(mode, docPath, "cart.note", { text: "hi" }, false)),
      ],
    },
  };
}

/** The ops an event returns: a node whose actions sit in a `sequence` and an `onError`. */
function showOps(mode, p) {
  const err = act(mode, p, "cart.recover", { reason: "x" });
  const step = (event, args, extra) => ({ ...act(mode, p, event, args), ...extra });
  return [
    {
      op: "replace",
      id: "remove",
      node: button("remove", { do: "sequence", actions: [step("cart.remove", RM), step("cart.clear", undefined, { onError: err })] }),
    },
  ];
}

const events = (paths) =>
  paths.flatMap((path) => [
    { path, name: "cart.remove", sealed: true, result: { ops: [] } },
    { path, name: "cart.clear", sealed: true, result: { ops: [] } },
    { path, name: "cart.note", result: { ops: [] } },
  ]);
const itemAdd = { path: "/cart", name: "item.add", args: "Item", sealed: true, result: { ops: [] } };
const show = { path: "/cart", name: "cart.show", result: { ops: showOps("source", "/cart") } };

const V = { "Viewdat-Protocol": "1.0" };
const get = (description, path, headers, expect) => ({ description, method: "GET", path, ...(headers ? { headers } : {}), expect });
const post = (description, body, expect, headers = V, path = "/cart") => ({ description, method: "POST", path, headers, body, expect });
const ok = { status: 200, body: { ops: [] } };
const bad = { status: 400, headers: { "Cache-Control": "no-store" }, body: { error: { code: "invalid_seal" } } };
const internal = { status: 500, body: { error: { code: "internal", message: false } } };
const doc = (headers, body) => ({ status: 200, headers: { "Viewdat-Protocol": "1.0", ...headers }, body });
const stub = (document) => ({ render: { document } });

// ── Fixtures ────────────────────────────────────────────────────────────────

const base = { kind: "http", catalog: "fx", sealKeys: [A] };

const documents = {
  ...base,
  description: "Sealed args: documents and event responses are sealed (protocol §7.3.1)",
  views: {
    "/cart": stub(cart("/cart", "source")),
    "/other": stub(cart("/other", "source")),
    "/any": stub({
      viewdat: "1.0",
      path: "/any",
      root: button(
        "any",
        server("cart.remove", { sku: { $state: "sku" }, price: 1.5, é: [null, true, { $literal: "x" }], s: 'a\u0001"\\ 😀' }, { seal: true }),
      ),
    }),
    "/badutf8": stub({ viewdat: "1.0", path: "/caf%E9", root: button("bad", server("cart.remove", RM, { seal: true })) }),
  },
  events: [],
  requests: [
    get("a document has sealed in place of args on the actions that asked for it", "/cart", V, doc({}, cart("/cart", A))),
    get("the path is part of the seal: the same actions on /other are sealed for /other", "/other", V, doc({}, cart("/other", A))),
    get("a client of a later minor is sealed for too", "/cart", { "Viewdat-Protocol": "1.7" }, doc({}, cart("/cart", A))),
    get("a view load without Viewdat-Protocol is sealed for", "/cart", { "Viewdat-Protocol": null }, doc({}, cart("/cart", A))),
    get(
      "any JSON is sealed as is, with no restriction: references, floats, non-ASCII keys, escapes",
      "/any",
      V,
      doc(
        {},
        {
          viewdat: "1.0",
          path: "/any",
          root: button("any", {
            do: "server",
            event: "cart.remove",
            sealed: opened(A, "cart.remove", { sku: { $state: "sku" }, price: 1.5, é: [null, true, { $literal: "x" }], s: 'a\u0001"\\ 😀' }, "/any"),
          }),
        },
      ),
    ),
    get("a document path that doesn't decode (invalid UTF-8) can't be sealed: the encoding fails", "/badutf8", V, internal),
  ],
};

const s1 = sealAt(A, "cart.remove", RM, "/cart");
const s2 = sealAt(A, "cart.clear", undefined, "/cart");
const allEvents = [...events(["/cart", "/other"]), itemAdd, show];
const views2 = { "/cart": stub(cart("/cart", "source")), "/other": stub(cart("/other", "source")) };

/** `sealed` with one character of its payload (or mac) changed. */
const tamper = (s, part) => {
  const p = s.split(".");
  p[part] = p[part].slice(0, -2) + (p[part].endsWith("A") ? "B" : "A") + p[part].slice(-1);
  return p.join(".");
};
const forgedPayload = (key, event, args, docPath) => {
  // A payload edited by hand under the original mac: the mac no longer matches.
  const [kid, , mac] = sealAt(key, event, args, docPath).split(".");
  const payload = Buffer.from(JSON.stringify({ e: event, a: { sku: "B", qty: 1 }, p: routedPath(docPath) })).toString("base64url");
  return `${kid}.${payload}.${mac}`;
};

const verification = {
  ...base,
  description: "Sealed args: a sealed handler opens the seal and checks event and path (protocol §7.3.1)",
  views: views2,
  events: allEvents,
  requests: [
    post("a genuine seal: the handler runs", { event: "cart.remove", sealed: s1 }, ok),
    post("the request's own args are ignored when sealed is present", { event: "cart.remove", args: { sku: "Z" }, sealed: s1 }, ok),
    post("the query string isn't part of the sealed path", { event: "cart.remove", sealed: s1 }, ok, V, "/cart?ref=1"),
    post("an action without args is sealed over {}", { event: "cart.clear", sealed: s2 }, ok),
    post("a changed payload under the original mac", { event: "cart.remove", sealed: forgedPayload(A, "cart.remove", RM, "/cart") }, bad),
    post("a changed mac", { event: "cart.remove", sealed: tamper(s1, 2) }, bad),
    post("a changed payload", { event: "cart.remove", sealed: tamper(s1, 1) }, bad),
    post("plain args on a sealed handler", { event: "cart.remove", args: RM }, bad),
    post("no seal and no args", { event: "cart.remove" }, bad),
    post("an empty sealed", { event: "cart.remove", sealed: "" }, bad),
    post("a malformed sealed", { event: "cart.remove", sealed: "garbage" }, bad),
    post("a sealed with two parts", { event: "cart.remove", sealed: s1.split(".").slice(0, 2).join(".") }, bad),
    post("a mac of the wrong length", { event: "cart.remove", sealed: s1.slice(0, -1) }, bad),
    post("a right mac under an unknown kid", { event: "cart.remove", sealed: `k9.${s1.split(".").slice(1).join(".")}` }, bad),
    post("a seal made for another event", { event: "cart.clear", sealed: s1 }, bad),
    post("a seal made for another path", { event: "cart.remove", sealed: s1 }, bad, V, "/other"),
    post("the same event sealed for its own path", { event: "cart.remove", sealed: sealAt(A, "cart.remove", RM, "/other") }, ok, V, "/other"),
    post(
      "a bad seal is reported before the args are validated",
      { event: "item.add", sealed: tamper(sealAt(A, "item.add", { sku: "AB", qty: "3" }, "/cart"), 2) },
      bad,
    ),
    post(
      "a genuine seal on args that fail the schema is invalid_args",
      { event: "item.add", sealed: sealAt(A, "item.add", { sku: "AB", qty: "3" }, "/cart") },
      { status: 400, body: { error: { code: "invalid_args" } } },
    ),
    post("a genuine seal on valid args", { event: "item.add", sealed: sealAt(A, "item.add", { sku: "AB", qty: 3 }, "/cart") }, ok),
    post(
      "a sealed sent to a handler that isn't registered sealed is refused, even a malformed one",
      { event: "cart.note", args: { text: "hi" }, sealed: "garbage" },
      bad,
    ),
    post(
      "a request without Viewdat-Protocol is refused first (CSRF defense)",
      { event: "cart.remove", sealed: s1 },
      { status: 400, body: { error: { code: "missing_protocol" } } },
      { "Viewdat-Protocol": null },
    ),
    post(
      "a sealed that isn't a string is a malformed request",
      { event: "cart.remove", sealed: 5 },
      { status: 400, body: { error: { code: "invalid_request" } } },
    ),
    post(
      "the ops of an event response are sealed with the request's path: in a node, a sequence, and an onError",
      { event: "cart.show" },
      { status: 200, body: { ops: showOps(A, "/cart") } },
    ),
    post("and with the path of that request, query removed", { event: "cart.show" }, { status: 200, body: { ops: showOps(A, "/cart") } }, V, "/cart?ref=1"),
  ],
};

const paths = {
  ...base,
  description: "Sealed args: the path is the routed path, percent-decoded as UTF-8, whatever the document spells (protocol §7.3.1)",
  views: {
    "/café": stub(cart("/café", "source")),
    "/cafés": stub({ ...cart("/caf%C3%A9s", "source") }),
  },
  events: events(["/café", "/cafés"]),
  requests: [
    get("a document spelling its path decoded is sealed over the decoded path", "/caf%C3%A9", V, doc({}, cart("/café", A))),
    get(
      "a document spelling its path percent-encoded is sealed over the same decoded path",
      "/caf%C3%A9s",
      V,
      doc({}, { ...cart("/caf%C3%A9s", A), root: cart("/cafés", A).root }),
    ),
    post(
      "an event posted to the escaped path verifies against the decoded one",
      { event: "cart.remove", sealed: sealAt(A, "cart.remove", RM, "/café") },
      ok,
      V,
      "/caf%C3%A9",
    ),
    post("with a query string too", { event: "cart.remove", sealed: sealAt(A, "cart.remove", RM, "/café") }, ok, V, "/caf%C3%A9?x=1"),
    post("the other view", { event: "cart.remove", sealed: sealAt(A, "cart.remove", RM, "/cafés") }, ok, V, "/caf%C3%A9s"),
    post("a seal over the escaped text doesn't verify", { event: "cart.remove", sealed: seal(A, "cart.remove", RM, "/caf%C3%A9") }, bad, V, "/caf%C3%A9"),
  ],
};

const mounted = {
  ...base,
  description: "Sealed args: a mounted app seals the path relative to its mount (protocol §7.3.1)",
  basePath: "/api",
  views: { "/cart": stub(cart("/cart", "source")) },
  events: events(["/cart"]),
  requests: [
    get("the document's path and its seals are relative to the mount", "/api/cart", V, doc({}, cart("/cart", A))),
    post("an event verifies against the path without the mount", { event: "cart.remove", sealed: sealAt(A, "cart.remove", RM, "/cart") }, ok, V, "/api/cart"),
    post("a seal over the full request path doesn't", { event: "cart.remove", sealed: sealAt(A, "cart.remove", RM, "/api/cart") }, bad, V, "/api/cart"),
    get("a path outside the mount isn't the app's", "/cart", V, { status: 404, body: { error: { code: "not_found" } } }),
  ],
};

const rotation = {
  ...base,
  sealKeys: [B, A],
  description: "Sealed args: the first key seals and every key opens, so keys can be rotated",
  views: views2,
  events: allEvents,
  requests: [
    get("documents are sealed with the first key, k2", "/cart", V, doc({}, cart("/cart", B))),
    post("a seal of the first key verifies", { event: "cart.remove", sealed: sealAt(B, "cart.remove", RM, "/cart") }, ok),
    post("a seal made earlier with the old key k1 still verifies", { event: "cart.remove", sealed: s1 }, ok),
    post(
      "a key that was removed (k3) doesn't",
      { event: "cart.remove", sealed: sealAt({ kid: "k3", secret: "viewdat-test-secret-removed-00000000000000000" }, "cart.remove", RM, "/cart") },
      bad,
    ),
    post("a kid with another key's secret doesn't", { event: "cart.remove", sealed: sealAt({ kid: "k1", secret: B.secret }, "cart.remove", RM, "/cart") }, bad),
  ],
};

writeFileSync(out, JSON.stringify([documents, verification, paths, mounted, rotation], null, 2) + "\n");
console.log(`wrote ${out}`);
