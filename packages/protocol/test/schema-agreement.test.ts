/**
 * Keeps the hand-written wire types in @viewdat/protocol and
 * spec/schema/protocol.schema.json in agreement.
 *
 * Each entry below lists a type's required and optional fields. The compiler
 * checks the lists are exactly the type's keys (`pnpm typecheck:tests`), and
 * the test checks they're exactly the schema's properties and `required`.
 */
import { describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import type * as P from "@viewdat/protocol";

type RequiredKeys<T> = { [K in keyof T]-?: {} extends Pick<T, K> ? never : K }[keyof T] & string;
type OptionalKeys<T> = Exclude<keyof T & string, RequiredKeys<T>>;
type Exhaustive<U extends string, L extends readonly string[]> = [U] extends [L[number]] ? L : { missing: Exclude<U, L[number]> };

/** `fields<T>()(required, optional)`: both lists must name exactly T's keys (minus `omit`). */
const fields =
  <T, Omit extends string = never>() =>
  <const R extends readonly Exclude<RequiredKeys<T>, Omit>[], const O extends readonly Exclude<OptionalKeys<T>, Omit>[]>(
    required: R & Exhaustive<Exclude<RequiredKeys<T>, Omit>, R>,
    optional: O & Exhaustive<Exclude<OptionalKeys<T>, Omit>, O>,
  ) => ({ required: [...(required as unknown as string[])], optional: [...(optional as unknown as string[])] });

const shapes = {
  defs: {
    Document: fields<P.Document>()(["viewdat", "path", "root"], ["state", "channels", "deferred", "meta", "options", "theme"]),
    Node: fields<P.Node>()(["type"], ["id", "props", "children", "slots", "on", "visible", "fallback", "$src"]),
    StateRef: fields<P.StateRef>()(["$state"], ["eq", "not"]),
    EnvRef: fields<P.EnvRef>()(["$env"], ["eq", "not", "min"]),
    Batch: fields<P.Batch>()(["ops"], []),
    EventRequest: fields<P.EventRequest>()(["event"], ["args", "state", "sectionId", "sealed"]),
    ErrorResponse: fields<P.ErrorResponse>()(["error"], ["ops"]),
    ChannelMessage: fields<P.ChannelMessage>()(["channel"], ["seq", "ops", "error", "age"]),
    StreamHello: fields<P.StreamHello>()([], ["recoveryWindow"]),
  },
  ops: {
    replace: fields<P.ReplaceOp, "op">()(["id", "node"], ["animate", "ifExists"]),
    update: fields<P.UpdateOp, "op">()(["id"], ["props", "on", "visible", "ifExists"]),
    insert: fields<P.InsertOp, "op">()(["parent", "nodes"], ["slot", "at", "animate"]),
    remove: fields<P.RemoveOp, "op">()(["id"], ["animate", "ifExists"]),
    move: fields<P.MoveOp, "op">()(["id", "parent"], ["slot", "at", "animate", "ifExists"]),
    setState: fields<P.SetStateOp, "op">()(["values"], []),
    meta: fields<P.MetaOp, "op">()(["values"], []),
    theme: fields<P.ThemeOp, "op">()(["theme"], []),
    root: fields<P.RootOp, "op">()(["node"], ["animate"]),
    run: fields<P.RunOp, "op">()(["action"], []),
    subscribe: fields<P.SubscribeOp, "op">()(["channel"], []),
  },
  actions: {
    navigate: fields<P.NavigateAction, "do" | "once">()(["to"], ["replace", "presentation"]),
    back: fields<P.BackAction, "do" | "once">()([], []),
    openUrl: fields<P.OpenUrlAction, "do" | "once">()(["url"], []),
    setState: fields<P.SetStateAction, "do" | "once">()(["values"], []),
    toggleState: fields<P.ToggleStateAction, "do" | "once">()(["key"], []),
    apply: fields<P.ApplyAction, "do" | "once">()(["ops"], []),
    sequence: fields<P.SequenceAction, "do" | "once">()(["actions"], []),
    refresh: fields<P.RefreshAction, "do" | "once">()([], ["keep", "within"]),
    server: fields<P.ServerAction, "do" | "once">()(
      ["event"],
      ["args", "send", "pending", "concurrency", "concurrencyKey", "debounce", "sectionId", "sealed", "optimistic", "onError"],
    ),
  },
};

const schema = JSON.parse(readFileSync(join(import.meta.dirname, "../../../spec/schema/protocol.schema.json"), "utf8"));
const sorted = (xs: string[]) => [...xs].sort();

function fromSchema(def: { properties?: Record<string, unknown>; required?: string[] }, omit: string[] = []) {
  const props = Object.keys(def.properties ?? {}).filter((k) => !omit.includes(k));
  const required = (def.required ?? []).filter((k) => !omit.includes(k));
  return { required: sorted(required), optional: sorted(props.filter((k) => !required.includes(k))) };
}
const norm = (s: { required: string[]; optional: string[] }) => ({ required: sorted(s.required), optional: sorted(s.optional) });

describe("protocol types agree with protocol.schema.json", () => {
  for (const [name, shape] of Object.entries(shapes.defs)) {
    it(`$defs/${name}`, () => {
      expect(norm(shape)).toEqual(fromSchema(schema.$defs[name]));
    });
  }

  const opBranches = schema.$defs.Op.oneOf as { properties: { op: { const?: string; enum?: string[] } }; required?: string[] }[];
  it("every schema op has a type, and every type a schema op", () => {
    const schemaOps = opBranches.flatMap((b) => b.properties.op.enum ?? [b.properties.op.const!]);
    expect(sorted(schemaOps)).toEqual(sorted([...Object.keys(shapes.ops), "unsubscribe"]));
  });
  for (const [name, shape] of Object.entries(shapes.ops)) {
    it(`op ${name}`, () => {
      const branch = opBranches.find((b) => b.properties.op.const === name || b.properties.op.enum?.includes(name))!;
      expect(norm(shape)).toEqual(fromSchema(branch, ["op"]));
    });
  }

  type Branch = { if: { properties: { do: { const?: string; not?: unknown } } }; then: { $ref?: string; properties?: { do?: { enum?: string[] } } } };
  const actionBranches = schema.$defs.Action.allOf as Branch[];
  it("every built-in action has a schema, and every schema a built-in", () => {
    const perAction = actionBranches.flatMap((b) => (b.if.properties.do.const ? [b.if.properties.do.const] : []));
    expect(sorted(perAction)).toEqual(sorted(Object.keys(shapes.actions)));
    // Names without a "." must be one of the built-ins.
    const builtinEnum = actionBranches.find((b) => b.if.properties.do.not)!.then.properties!.do!.enum!;
    expect(sorted(builtinEnum)).toEqual(sorted(Object.keys(shapes.actions)));
  });
  it("BUILTIN_ACTIONS lists every built-in", async () => {
    const { BUILTIN_ACTIONS } = await import("@viewdat/protocol");
    expect(sorted([...BUILTIN_ACTIONS])).toEqual(sorted(Object.keys(shapes.actions)));
  });
  for (const [name, shape] of Object.entries(shapes.actions)) {
    it(`action ${name}`, () => {
      const branch = actionBranches.find((b) => b.if.properties.do.const === name)!;
      const def = schema.$defs.actions[branch.then.$ref!.split("/").pop()!];
      expect(norm(shape)).toEqual(fromSchema(def, ["do", "once"]));
    });
  }
});
