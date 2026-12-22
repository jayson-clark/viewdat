/** Preparing a published batch (streaming §2.1.1): shape checks, inline defers, and development warnings. */
import type { CatalogInfo } from "@viewdat/catalog";
import { ViewdatError, type Logger } from "./errors.js";
import { opHoldsSeal, renderDefer } from "./expand.js";
import { isDeferRef, isNode, isSectionRef, toOps, type DeferRef, type OpList, type Source, type SourceOp, type SourceNode } from "./types.js";
import { mapChildrenAsync, walk } from "./walk.js";

export interface PublishHost {
  dev: boolean;
  logger: Logger;
  info: CatalogInfo;
  deferTimeout: number;
}

const isObject = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);
const isSource = (v: unknown) => isObject(v) && (typeof v.type === "string" || typeof v.section === "string" || typeof v.defer === "string");

/**
 * The ops of `list` ready for the backend: falsy entries dropped, development shapes checked, defers rendered now
 * (section references stay for the subscribers' expansion). Throws for a batch that can't be published.
 */
export async function prepareBatch(host: PublishHost, channel: string, list: OpList): Promise<SourceOp[]> {
  if (!Array.isArray(list)) throw new TypeError(`publish("${channel}"): expected an array of ops`);
  const given = toOps(list);
  if (host.dev) given.forEach((o, i) => checkOpShape(o, `publish("${channel}"): ops[${i}]`));
  const ops = await resolveDefers(host, given);
  // A published batch has no view path, so an action that asks to be sealed can't be encoded (protocol §7.3.1).
  if (ops.some(opHoldsSeal)) {
    throw new ViewdatError("internal", {
      status: 500,
      message: `publish("${channel}"): an action asks to be sealed (\`seal: true\`), but a published batch has no view path to bind`,
    });
  }
  if (host.dev) warnInline(host, channel, ops);
  return ops;
}

async function resolveDefers(host: PublishHost, ops: SourceOp[]): Promise<SourceOp[]> {
  const tree = async (s: Source): Promise<Source | null> => {
    if (isSectionRef(s)) return s;
    if (isDeferRef(s)) return publishedDefer(host, s, tree);
    return mapChildrenAsync(s as SourceNode, tree);
  };
  const out = await Promise.all(
    ops.map(async (o): Promise<SourceOp | null> => {
      if (o.op === "replace" || (o.op === "root" && o.node !== null)) {
        const node = await tree(o.node!);
        // A defer's own id gives way to the one of the node it replaces.
        if (node !== null && o.op === "replace" && isDeferRef(o.node)) return { ...o, node: { ...node, id: o.id } as Source };
        return node === null ? null : node === o.node ? o : { ...o, node };
      }
      if (o.op === "insert") {
        const nodes = (await Promise.all(o.nodes.map(tree))).filter((x): x is Source => x !== null);
        return nodes.length === 0 ? null : { ...o, nodes };
      }
      return o;
    }),
  );
  return out.filter((o): o is SourceOp => o !== null);
}

/** A defer in a published batch: rendered now, keeping section references for the subscribers' expansion. */
async function publishedDefer(host: PublishHost, d: DeferRef, tree: (s: Source) => Promise<Source | null>): Promise<Source | null> {
  const withId = (s: Source): Source => (isNode(s) || isSectionRef(s) ? (s.id === undefined || s.id !== d.defer ? { ...s, id: d.defer } : s) : s);
  try {
    const out = await renderDefer(d, host.deferTimeout);
    const r = await tree(out);
    if (r) return withId(r);
    throw new ViewdatError("render_failed", { status: 500, message: `defer "${d.defer}" rendered nothing` });
  } catch (e) {
    if (d.fallback !== undefined) {
      host.logger.error(`publish: ${(e as Error).message}; using its fallback`, e);
      return tree(withId(d.fallback));
    }
    if (host.dev) throw e;
    host.logger.error(`publish: ${(e as Error).message}; removed`, e);
    return null;
  }
}

/** Development warning: inline nodes in a published batch go to every subscriber unchanged (streaming §2.1.1). */
function warnInline(host: PublishHost, channel: string, ops: SourceOp[]) {
  const found = new Set<string>();
  const visit = (root: Source) =>
    walk<SourceNode>(root, (n) => {
      for (const k in n.props) {
        if (typeof n.props[k] === "string" && host.info.propTokenGroup(n.type, k) === undefined) found.add(`${n.type}.${k}`);
      }
    });
  for (const o of ops) {
    if (o.op === "replace" || (o.op === "root" && o.node !== null)) visit(o.node!);
    else if (o.op === "insert") o.nodes.forEach(visit);
  }
  if (found.size) {
    host.logger.warn(
      `publish("${channel}"): inline nodes go to every subscriber unchanged, but these carry string props (localized text?): ${[...found].join(", ")}. Publish a section reference instead (streaming §2.1.1).`,
    );
  }
}

/** Development: a published op's shape, checked at `publish` rather than failing later once per subscriber. */
function checkOpShape(o: SourceOp, where: string): void {
  const v = o as unknown as Record<string, unknown>;
  const bad = (what: string) => new TypeError(`${where}: ${what}`);
  if (!isObject(v) || typeof v.op !== "string") throw bad(`not an op: ${JSON.stringify(o)}`);
  const str = (k: string) => {
    if (typeof v[k] !== "string") throw bad(`${v.op} needs a string "${k}"`);
  };
  switch (v.op) {
    case "replace":
      str("id");
      if (!isSource(v.node)) throw bad(`replace needs a node, section reference, or defer`);
      return;
    case "root":
      if (v.node !== null && !isSource(v.node)) throw bad(`root needs a node, section reference, defer, or null`);
      return;
    case "theme":
      if (v.theme !== null && typeof v.theme !== "string") throw bad(`theme needs a theme id or null`);
      return;
    case "insert":
      str("parent");
      if (!Array.isArray(v.nodes) || !v.nodes.every(isSource)) throw bad(`insert needs a nodes array`);
      return;
    case "update":
    case "remove":
      str("id");
      return;
    case "move":
      str("id");
      str("parent");
      return;
    case "setState":
    case "meta":
      if (!isObject(v.values)) throw bad(`${v.op} needs a values object`);
      return;
    case "subscribe":
    case "unsubscribe":
      str("channel");
      return;
    case "run":
      if (!isObject(v.action)) throw bad(`run needs an action`);
      return;
    default:
      throw bad(`unknown op "${v.op}"`);
  }
}
