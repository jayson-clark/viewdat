/** The `http` fixtures' app (spec/conformance/README.md). */
import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { z } from "zod";
import { action, breakpointMap, component, defineCatalog, token } from "@viewdat/catalog";
import { ViewdatError, createApp, type Context, type EventEntry, type Logger, type OpList, type ViewDef, type SourceDocument } from "@viewdat/server";
import { MemoryBackend } from "../src/memory-backend.js";
import { jcs } from "../src/jcs.js";

export const spec = join(import.meta.dirname, "../../../spec/conformance");
export const load = (kind: string) =>
  readdirSync(join(spec, "fixtures", kind))
    .filter((f) => f.endsWith(".json"))
    .flatMap((file) => {
      const data = JSON.parse(readFileSync(join(spec, "fixtures", kind, file), "utf8"));
      return (Array.isArray(data) ? data : [data]).map((fx: any) => ({ file, fx }));
    });
export const canon = (v: unknown) => JSON.parse(jcs(v));
export const quiet: Logger = { warn: () => {}, error: () => {} };

/**
 * The fixture catalog `fx` (catalogs/fx.json) in Zod. The SDK takes catalogs as Zod, so the runner
 * declares it here and checks that it exports exactly the catalog file.
 */
export const fx = defineCatalog({
  name: "fx",
  version: 10,
  minProtocol: "1.0", // the protocol version the catalog targets, not the server's (catalog-format §1)
  tokens: {
    space: { none: 1, sm: 1, md: 1, lg: 5 },
    tone: { neutral: 1, primary: 1, info: 6 },
    transition: { fade: 1, slide: 1, scale: 7 },
  },
  components: {
    Stack: component({ since: 1, props: z.object({ gap: token("space").optional() }), children: true }),
    Text: component({
      since: 1,
      props: z.object({ text: z.string(), tone: token("tone").optional(), lines: z.number().int().positive().optional().meta({ since: 4 }) }),
    }),
    Button: component({
      since: 1,
      props: z.object({ label: z.string(), tone: token("tone").optional(), busy: z.boolean().optional().meta({ since: 3 }) }),
      events: { press: 1, longPress: 5 },
    }),
    TextField: component({ since: 1, bindable: ["value"], props: z.object({ value: z.string() }), events: { change: 1, submit: 1 } }),
    List: component({
      since: 1,
      props: z.object({ gap: token("space").optional() }),
      children: true,
      slots: { header: 1, footer: 6 },
      events: { endReached: 2 },
    }),
    Badge: component({ since: 2, props: z.object({ count: z.number().int() }) }),
    Carousel: component({ since: 8, props: z.object({ title: z.string().optional() }), children: true }),
  },
  actions: {
    "toast.show": action({
      since: 1,
      params: z.object({ text: z.string(), tone: token("tone").optional(), seconds: z.number().positive().optional().meta({ since: 4 }) }),
    }),
    "haptics.impact": action({ since: 8, params: z.object({ style: z.enum(["light", "heavy"]) }) }),
  },
});

/** The fixture catalog `themed` (catalogs/themed.json): the token groups `$env` and themes check against. */
export const themed = defineCatalog({
  name: "themed",
  version: 1,
  minProtocol: "1.0",
  tokens: {
    space: ["none", "sm", "md", "lg"],
    tone: ["neutral", "primary", "info"],
    radius: ["none", "sm", "md", "lg"],
    breakpoint: ["sm", "md", "lg"],
  },
  components: {
    Stack: component({ since: 1, props: z.object({ gap: token("space").optional(), columns: z.number().int().min(1).optional() }), children: true }),
    Text: component({ since: 1, props: z.object({ text: z.string(), tone: token("tone").optional() }) }),
    Button: component({ since: 1, props: z.object({ label: z.string(), tone: token("tone").optional() }), events: { press: 1 } }),
  },
});

/** The fixture catalog `responsive` (catalogs/responsive.json): breakpoint map props, and a breakpoint added in version 2. */
export const responsive = defineCatalog({
  name: "responsive",
  version: 2,
  minProtocol: "1.0",
  tokens: {
    space: { none: 1, sm: 1, md: 1, lg: 1, xl: 2 },
    breakpoint: { sm: 1, md: 1, lg: 1, xl: 2 },
  },
  components: {
    Stack: component({
      since: 1,
      props: z.strictObject({ gap: breakpointMap(token("space")).optional(), direction: breakpointMap(z.enum(["row", "column"])).optional() }),
      children: true,
    }),
    Text: component({ since: 1, props: z.strictObject({ text: z.string() }) }),
  },
});

/** The catalog a fixture names. */
export const catalogs = { fx, themed, responsive } as const;

/** The `args` shapes (README, `args` kind). */
export const SHAPES: Record<string, z.ZodType> = {
  Limit: z.object({ limit: z.number().int().min(1).max(24) }),
  Item: z.object({ sku: z.string().regex(/^[A-Z]+$/), qty: z.number().int().min(1), note: z.string().max(10).optional() }),
  Filter: z.object({
    tags: z.array(z.string()).min(1).max(3),
    sort: z.enum(["name", "price"]).optional(),
    range: z.object({ min: z.number(), max: z.number() }).optional(),
    exact: z.boolean().optional(),
  }),
};

// ── http ────────────────────────────────────────────────────────────────────

type Stub = {
  document?: SourceDocument;
  empty?: true;
  ops?: OpList;
  throw?: string;
  error?: { code: string; status: number; message?: string; ops?: OpList };
};

function outcome(r: Stub): any {
  if (r.empty) return null;
  if (r.document) return r.document;
  if (r.ops) return r.ops;
  if (r.throw !== undefined) throw new Error(r.throw);
  const e = r.error!;
  throw new ViewdatError(e.code, { status: e.status, ...(e.message !== undefined ? { message: e.message } : {}), ...(e.ops ? { ops: e.ops as never } : {}) });
}

/** What a stub's `reads` do: touch the context members behind each dimension (HTTP §7). */
function reads(ctx: Context<any, any>, dims: string[] | undefined) {
  for (const d of dims ?? []) {
    if (d === "user") void ctx.user;
    else if (d === "catalog") ctx.client.supports("Text");
    else void ctx.client[d as "locale" | "timezone" | "platform"];
  }
}

export function build(f: any) {
  const app = createApp({
    catalog: catalogs[f.catalog as keyof typeof catalogs],
    mode: f.mode ?? "production",
    logger: quiet,
    ...(f.maxBodyBytes ? { maxBodyBytes: f.maxBodyBytes } : {}),
    ...(f.basePath ? { basePath: f.basePath } : {}),
    ...(f.sealKeys ? { sealKeys: f.sealKeys } : {}),
    ...(f.cors ? { cors: f.cors } : {}),
    ...(f.authorized || f.limits || f.retain || f.history
      ? { stream: { backend: new MemoryBackend({ replay: { batches: f.retain ?? 1000, ms: 0 } }), ...f.limits } }
      : {}),
    ...(f.sectionsEndpoint ? { authorizePreview: () => f.sectionsEndpoint.authorize === "allow" } : {}),
    ...(f.auth === "idless"
      ? { auth: (): any => ({ name: "x" }) }
      : f.auth
        ? {
            auth: (req: Request) => {
              const m = /^Bearer (.+)$/.exec(req.headers.get("authorization") ?? "");
              if (!m) throw new ViewdatError("unauthorized", { status: 401, message: "sign in" });
              return { id: m[1]! };
            },
          }
        : {}),
  });
  if (f.themes) {
    app.themes((_ctx, id) => {
      const t = f.themes[id];
      if (!t) return null;
      if (t.throw !== undefined) throw new Error(t.throw);
      return t.theme;
    });
  }
  for (const [name, s] of Object.entries<any>(f.sections ?? {})) {
    app.section(name, {
      ...(s.varies ? { varies: s.varies } : {}),
      ...(s.params ? { params: SHAPES[s.params]! } : {}),
      ...(s.meta ? { meta: s.meta } : {}),
      render: (ctx) => {
        reads(ctx, s.reads);
        if (s.error) throw new Error(`section ${name} failed`);
        return s.output;
      },
    });
  }
  // Events at a path belong to the view there; an event-only path gets a stub view to carry them.
  const eventsAt = new Map<string, Record<string, EventEntry<any, any, any>>>();
  for (const e of f.events ?? []) {
    const spec = { ...(e.args ? { args: SHAPES[e.args]! } : {}), ...(e.sealed ? { sealed: true } : {}), handler: () => outcome(e.result) };
    if (!e.path) app.event(e.name, spec);
    else eventsAt.set(e.path, { ...eventsAt.get(e.path), [e.name]: spec });
  }
  for (const [path, s] of Object.entries<any>(f.views ?? {})) {
    const def: ViewDef<any, any, any> = {
      render: (ctx) => {
        reads(ctx, s.reads);
        const out = outcome(s.render);
        if (!s.echoParams) return out;
        const text = Object.keys(ctx.params)
          .sort()
          .map((k) => `${k}=${ctx.params[k]}`)
          .join("&");
        return { ...out, root: { ...out.root, props: { ...out.root.props, text } } };
      },
    };
    if (s.varies) def.varies = s.varies;
    if (s.cache) def.cache = s.cache;
    if (s.version !== undefined) def.version = () => s.version;
    if (eventsAt.has(path)) def.events = eventsAt.get(path)!;
    app.view(path, def);
    eventsAt.delete(path);
  }
  for (const [path, events] of eventsAt) app.view(path, { render: () => ({ root: { type: "Text", props: { text: "" } } }), events });
  if (f.authorized) {
    const allowed = new Set<string>(f.authorized);
    app.channel("*", (_ctx, params) => allowed.has(params["*"]));
  }
  return app;
}
