import type { Logger } from "../errors.js";
import { isNode, type Source, type SourceNode, type SourceOp } from "../types.js";
import { mapChildren } from "../walk.js";
import { failed } from "./rewrite.js";
import { quoted } from "../util.js";

/**
 * The remote ids (`ns/...`) one response shows (sections §8.2): a client refuses a whole page, or an answer's ops, that
 * has one twice.
 */
export class RemoteIds {
  /** For a deferred part: the ids of the placeholder it replaces, which it may use too. */
  private readonly placeholderIds = new Set<string>();
  /** The ids this document, answer, or part has taken. */
  private readonly taken = new Set<string>();

  constructor(
    private readonly remotes: { has(ns: string): boolean },
    private readonly logger: Logger,
    private readonly shown = new Set<string>(),
    private placeholder?: Promise<readonly string[]>,
  ) {}

  /** For the part of a progressive response that replaces a placeholder with the ids `placeholder`: it may use those too. */
  forPart(placeholder: Promise<readonly string[]>): RemoteIds {
    return new RemoteIds(this.remotes, this.logger, this.shown, placeholder);
  }

  /** Before a part takes ids: the document has taken its own, so what it shows never depends on how fast the part is. */
  async ready(): Promise<void> {
    const ids = await this.placeholder;
    if (!this.placeholder) return;
    this.placeholder = undefined;
    for (const id of ids!) this.placeholderIds.add(id);
  }

  /** The part is sent: what only its placeholder showed is gone. */
  replaced(): void {
    for (const id of this.placeholderIds) if (!this.taken.has(id)) this.shown.delete(id);
    this.placeholderIds.clear();
  }

  /** What the part rendered isn't shown after all: its placeholder still is, or its fallback comes next. */
  dropped(): void {
    this.release(this.taken);
  }

  private isTaken = (id: string): boolean => this.shown.has(id) && (this.taken.has(id) || !this.placeholderIds.has(id));

  private take(id: string): void {
    this.shown.add(id);
    this.taken.add(id);
  }

  private release(ids: Iterable<string>): void {
    for (const id of ids) {
      this.taken.delete(id);
      if (!this.placeholderIds.has(id)) this.shown.delete(id);
    }
  }

  isRemote(id: unknown): id is string {
    const slash = typeof id === "string" ? id.indexOf("/") : -1;
    return slash > 0 && this.remotes.has((id as string).slice(0, slash));
  }

  /** The remote ids in `out`. What a section reference or a defer in it shows isn't there yet. */
  remoteIdsIn(out: Source | undefined, ids: string[] = []): string[] {
    if (!isNode(out)) return ids;
    if (this.isRemote(out.id)) ids.push(out.id);
    for (const c of out.children ?? []) this.remoteIdsIn(c, ids);
    for (const s in out.slots) for (const c of out.slots[s]!) this.remoteIdsIn(c, ids);
    return this.remoteIdsIn(out.fallback, ids);
  }

  /**
   * Takes the ids in the output of a section or a deferred part, which fails when one of them is shown already. Returns
   * how to give them back, for output that isn't shown after all.
   */
  claim(out: Source): () => void {
    const ids = new Set<string>();
    for (const id of this.remoteIdsIn(out)) {
      if (this.isTaken(id) || ids.has(id)) throw failed(`another remote section of this response already has the id "${id}"`);
      ids.add(id);
    }
    for (const id of ids) this.take(id);
    return () => this.release(ids);
  }

  /**
   * Takes the ids in nodes the host wrote itself, with what `ctx.section()` or `remote.view()` returned among them. There
   * is no fallback to show in place of an id that comes again, so that node goes without one. `as`: the id a `replace` is
   * for, which its node has to have.
   */
  own<T extends Source>(out: T, as?: string): T {
    if (!isNode(out)) return out;
    let n: SourceNode = out;
    if (as !== undefined && n.id !== as && this.isRemote(n.id ?? as)) n = { ...n, id: as };
    if (this.isRemote(n.id)) {
      if (this.isTaken(n.id)) {
        this.logger.error(`two nodes of one response have the remote id ${quoted(String(n.id))}: the second is sent without it`);
        n = { ...n };
        delete n.id;
      } else this.take(n.id);
    }
    return mapChildren(n, (c) => this.own(c)) as T;
  }

  /** `own` for the ops of a batch, in their order: an id is free again once an op took away the node that had it. */
  ownOps(ops: SourceOp[]): SourceOp[] {
    // Of each id the batch puts in the page, the id around it, and the other way round.
    const around = new Map<string, string | undefined>();
    const inside = new Map<string | undefined, string[]>();
    const put = (id: string, parent: string | undefined): void => {
      around.set(id, parent);
      const list = inside.get(parent);
      if (list) list.push(id);
      else inside.set(parent, [id]);
    };
    const place = (n: Source | undefined, parent: string | undefined): void => {
      if (!isNode(n)) return;
      if (n.id !== undefined) put(n.id, parent);
      const p = n.id ?? parent;
      for (const c of n.children ?? []) place(c, p);
      for (const s in n.slots) for (const c of n.slots[s]!) place(c, p);
      place(n.fallback, p);
    };
    const gone = (ids: string[]): void => {
      for (let id = ids.pop(); id !== undefined; id = ids.pop()) {
        const list = inside.get(id);
        inside.delete(id);
        around.delete(id);
        this.release([id]);
        for (const c of list ?? []) if (around.get(c) === id) ids.push(c);
      }
    };
    return ops.map((o) => {
      switch (o.op) {
        case "insert": {
          const nodes = o.nodes.map((n) => this.own(n));
          for (const n of nodes) place(n, o.parent);
          return { ...o, nodes };
        }
        case "replace": {
          const parent = o.id === undefined ? undefined : around.get(o.id);
          if (o.id !== undefined) gone([o.id]);
          const node = this.own(o.node, o.id);
          place(o.id !== undefined && isNode(node) ? { ...node, id: o.id } : node, parent);
          return { ...o, node };
        }
        case "root": {
          gone([...around.keys()]);
          if (o.node === null) return o;
          const node = this.own(o.node);
          place(node, undefined);
          return { ...o, node };
        }
        case "remove":
          gone([o.id]);
          return o;
        case "move":
          if (around.has(o.id)) put(o.id, o.parent);
          return o;
        default:
          return o;
      }
    });
  }
}
