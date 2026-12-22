import type { CatalogJson, ComponentJson, JsonSchema } from "@viewdat/catalog";
import type { GenOptions } from "./index.js";
import { slimCatalog } from "./slim.js";

/**
 * Generates typed Python builders for `catalog` (see sdks/python): one function per component
 * (keyword arguments for props, `id`, `visible`, `fallback`, `slots`, `children`, and
 * `on_<event>`), one per app action (`toast_show(text=...)`), a `Literal` alias per token
 * group, and `CATALOG`, the catalog's version tables, so `App(catalog=CATALOG)` works without
 * catalog.json.
 *
 * The output is deterministic, and tells formatters and linters to skip it.
 */
export function generatePython(catalog: CatalogJson, options: GenOptions): string {
  return new PyGen(catalog, options.sdk ?? "viewdat").run();
}

/** Marks a `Literal[...]` union member while members are collected (the name may be aliased). */
const LIT = "\u0000L[";

/** Splits `a, "b, c", d` at the top-level commas (outside string literals). */
function splitTop(s: string): string[] {
  const out: string[] = [];
  let cur = "";
  let quote = "";
  for (let i = 0; i < s.length; i++) {
    const ch = s[i]!;
    if (quote) {
      cur += ch;
      if (ch === "\\") cur += s[++i] ?? "";
      else if (ch === quote) quote = "";
    } else if (ch === '"' || ch === "'") {
      quote = ch;
      cur += ch;
    } else if (ch === ",") {
      out.push(cur.trim());
      cur = "";
    } else cur += ch;
  }
  if (cur.trim()) out.push(cur.trim());
  return out;
}

const KEYWORDS = new Set(
  "False None True and as assert async await break class continue def del elif else except finally for from global if import in is lambda nonlocal not or pass raise return try while with yield".split(
    " ",
  ),
);
const NODE_FIELDS = new Set(["id", "visible", "fallback", "slots", "children"]);

/** `a11yLabel` → `a11y_label`, `URLPath` → `url_path`, `end-reached` → `end_reached`. */
export function snakeCase(name: string): string {
  let s = name
    .replace(/([A-Z]+)([A-Z][a-z])/g, "$1_$2")
    .replace(/([a-z0-9])([A-Z])/g, "$1_$2")
    .replace(/[^A-Za-z0-9_]+/g, "_")
    .toLowerCase();
  if (/^[0-9]/.test(s)) s = `_${s}`;
  return KEYWORDS.has(s) ? `${s}_` : s;
}

function pascalCase(name: string): string {
  const s = name.replace(/[^A-Za-z0-9]+(.)?/g, (_, c: string | undefined) => (c ? c.toUpperCase() : ""));
  return /^[0-9]/.test(s) ? `_${s}` : s.charAt(0).toUpperCase() + s.slice(1);
}

/** A Python string literal (a JSON string is one). */
const pyStr = (s: string): string => JSON.stringify(s);

/** A JSON value of an `enum` or `const` as a Python literal. */
function pyValue(v: unknown): string {
  if (v === null) return "None";
  if (typeof v === "boolean") return v ? "True" : "False";
  return JSON.stringify(v);
}

const dict = (entries: [string, string][]): string => `{${entries.map(([k, v]) => `${pyStr(k)}: ${v}`).join(", ")}}`;

function docstring(lines: string[], indent: string): string {
  const text = lines.join("\n").trim().replace(/\\/g, "\\\\").replace(/"/g, '\\"');
  return `${indent}"""${text.replace(/\n(?=.)/g, `\n${indent}`)}"""`;
}

interface Param {
  py: string;
  wire: string;
  type: string;
  required: boolean;
}

class PyGen {
  private readonly used = new Set<string>();
  private readonly tokenNames = new Map<string, string>();
  private readonly names: Map<string, string>;
  private readonly componentNames: string[];
  private readonly actionNames: string[];

  constructor(
    private readonly catalog: CatalogJson,
    private readonly sdk: string,
  ) {
    this.componentNames = Object.keys(catalog.components).sort();
    this.actionNames = Object.keys(catalog.actions ?? {}).sort();
    const taken = new Set<string>([...this.componentNames, ...this.actionNames.map(snakeCase), "CATALOG"]);
    const actions = new Map<string, string>();
    for (const a of this.actionNames) {
      const py = snakeCase(a);
      if (actions.has(py)) throw new Error(`actions "${actions.get(py)}" and "${a}" both map to "${py}"`);
      actions.set(py, a);
    }
    // A builder's parameter hides an import of the same name inside it (`action(...)` in one with an `action` param).
    const params = new Set(
      [...Object.values(catalog.components).map((c) => c.props), ...Object.values(catalog.actions ?? {}).map((a) => a.params)].flatMap((s) =>
        Object.keys((s?.properties ?? {}) as object).map(snakeCase),
      ),
    );
    // Imported names are aliased with a leading underscore if the catalog uses them.
    const imports = [
      "Any",
      "Final",
      "Literal",
      "TypedDict",
      "Mapping",
      "Sequence",
      "Action",
      "Child",
      "Node",
      "Ref",
      "Source",
      "action",
      "build_node",
      "loads",
    ];
    this.names = new Map(imports.map((n) => [n, taken.has(n) || params.has(n) ? `_${n}` : n]));
    for (const n of this.names.values()) taken.add(n);
    for (const group of Object.keys(catalog.tokens ?? {}).sort()) {
      let name = pascalCase(group);
      if (taken.has(name)) name = `${name}Token`;
      taken.add(name);
      this.tokenNames.set(group, name);
    }
    for (const c of this.componentNames) {
      if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(c) || KEYWORDS.has(c)) throw new Error(`component "${c}" is not a valid Python name`);
    }
  }

  /** The (possibly aliased) local name of an import, recording that it's used. */
  private n(name: string): string {
    this.used.add(name);
    return this.names.get(name)!;
  }

  run(): string {
    const c = this.catalog;
    const body: string[] = [];

    // Components and actions first: they decide which aliases are needed.
    const defs: string[] = ["# ── Components ──"];
    for (const name of this.componentNames) defs.push("", "", this.component(name, c.components[name]!));
    if (this.actionNames.length) {
      defs.push("", "", "# ── App actions ──");
      for (const name of this.actionNames) defs.push("", "", this.appAction(name));
    }

    if (this.tokenNames.size) {
      body.push("# ── Tokens ──", "");
      for (const [g, name] of this.tokenNames) body.push(`${name} = ${this.n("Literal")}[${Object.keys(c.tokens![g]!).map(pyStr).join(", ")}]`);
      if (this.usesLevels) body.push("#: The keys of a breakpoint map.", `_Level = ${this.n("Literal")}["base"] | ${this.tokenNames.get("breakpoint")}`);
      body.push("", "");
    }
    body.push(...defs);

    // The catalog's version tables
    body.push("", "", "# ── Catalog ──", "");
    body.push(`#: ${c.name}@${c.version} for \`App(catalog=CATALOG)\` (descriptions and editor metadata omitted).`);
    // A raw string: JSON's own escapes stay as they are, and quotes become one.
    const json = JSON.stringify(slimCatalog(this.catalog)).replace(/'/g, "\\u0027");
    body.push(`CATALOG: ${this.n("Final")}[dict[str, ${this.n("Any")}]] = ${this.n("loads")}(r'${json}')`);

    const exported = [...this.tokenNames.values(), ...this.componentNames, ...this.actionNames.map(snakeCase), "CATALOG"].sort();
    const head: string[] = [
      `# Generated by \`viewdat gen --lang python\` from the ${c.name}@${c.version} catalog. Do not edit.`,
      "# ruff: noqa",
      "# fmt: off",
      docstring([`Typed builders for the ${c.name}@${c.version} catalog.`], ""),
      "",
      "from __future__ import annotations",
      "",
      ...this.importLines(),
      "",
      `__all__ = [${exported.map(pyStr).join(", ")}]`,
      "",
    ];
    return `${[...head, ...body].join("\n")}\n`;
  }

  private importLines(): string[] {
    const groups: [string, string[]][] = [
      ["collections.abc", ["Mapping", "Sequence"]],
      ["json", ["loads"]],
      ["typing", ["Any", "Final", "Literal", "TypedDict"]],
      [this.sdk, ["Action", "Child", "Node", "Ref", "Source", "action"]],
      [`${this.sdk}.codegen`, ["build_node"]],
    ];
    const lines: string[] = [];
    for (const [mod, names] of groups) {
      const used = names.filter((x) => this.used.has(x));
      if (!used.length) continue;
      const items = used.map((x) => (this.names.get(x) === x ? x : `${x} as ${this.names.get(x)}`));
      if (mod === this.sdk && lines.length) lines.push("");
      lines.push(`from ${mod} import ${items.join(", ")}`);
    }
    return lines;
  }

  /** The Python type of a JSON Schema, without references. */
  private type(s: JsonSchema | undefined): string {
    return this.dedupe(this.members(s)).join(" | ");
  }

  /**
   * The union members of a schema's type, flattened (nested unions, a `type` array, `enum`s,
   * and `const`s all contribute) and deduplicated. `Literal` members merge into one
   * `Literal[...]` placed where the first one was; `Any` absorbs the whole union.
   */
  private members(s: JsonSchema | undefined): string[] {
    const any = this.n("Any");
    if (!s) return [any];
    if (s["x-viewdat-breakpoints"] === true && this.tokenNames.has("breakpoint")) {
      const plain = (s.anyOf as JsonSchema[])[0];
      this.usesLevels = true;
      return [...this.members(plain), `${this.n("Mapping")}[_Level, ${this.type(plain)}]`];
    }
    const ref = s.$ref;
    if (typeof ref === "string" && ref.startsWith("#/$defs/tokens.")) {
      const name = this.tokenNames.get(ref.slice("#/$defs/tokens.".length));
      if (name) return [name];
    }
    if (Array.isArray(s.enum)) return [`${LIT}${(s.enum as unknown[]).map((v) => pyValue(v)).join(", ")}]`];
    if ("const" in s) return [`${LIT}${pyValue(s.const)}]`];
    const union = (s.anyOf ?? s.oneOf) as JsonSchema[] | undefined;
    if (Array.isArray(union)) return union.flatMap((x) => this.members(x));
    const t = s.type;
    if (Array.isArray(t)) return t.flatMap((x) => this.members({ ...s, type: x }));
    switch (t) {
      case "string":
        return ["str"];
      case "integer":
        return ["int"];
      case "number":
        return ["float"];
      case "boolean":
        return ["bool"];
      case "null":
        return ["None"];
      case "array":
        return [`${this.n("Sequence")}[${this.type(s.items as JsonSchema | undefined)}]`];
      case "object":
        return [`${this.n("Mapping")}[str, ${any}]`];
      default:
        return [any];
    }
  }

  private dedupe(members: string[]): string[] {
    const any = this.n("Any");
    if (members.includes(any)) return [any];
    const out: string[] = [];
    const lits: string[] = [];
    let at = -1;
    for (const m of members) {
      if (m.startsWith(LIT)) {
        if (at < 0) at = out.push("") - 1;
        for (const v of splitTop(m.slice(LIT.length, -1))) if (!lits.includes(v)) lits.push(v);
      } else if (!out.includes(m)) out.push(m);
    }
    if (at >= 0) out[at] = `${this.n("Literal")}[${lits.join(", ")}]`;
    return out;
  }

  private usesLevels = false;

  /** `X | Ref` (any prop or param can be a reference), plus `| None = None` when optional. */
  private paramType(s: JsonSchema | undefined, required: boolean): string {
    const t = this.type(s);
    const any = this.names.get("Any")!;
    const base = t === any ? any : `${t} | ${this.n("Ref")}`;
    return required ? base : `${base}${t === any ? "" : " | None"} = None`;
  }

  private params(schema: JsonSchema | undefined, owner: string, reserved: Set<string>): Param[] {
    const props = (schema?.properties ?? {}) as Record<string, JsonSchema>;
    const required = new Set((schema?.required ?? []) as string[]);
    const seen = new Map<string, string>();
    return Object.entries(props).map(([wire, s]) => {
      const py = snakeCase(wire);
      if (reserved.has(py)) throw new Error(`${owner}.${wire}: the Python name "${py}" is reserved for a node field or event`);
      if (seen.has(py)) throw new Error(`${owner}: props "${seen.get(py)}" and "${wire}" both map to "${py}"`);
      seen.set(py, wire);
      return { py, wire, type: this.paramType(s, required.has(wire)), required: required.has(wire) };
    });
  }

  private component(name: string, def: ComponentJson): string {
    const cat = this.catalog.name;
    const events = Object.keys(def.events ?? {}).map((e) => ({ wire: e, py: `on_${snakeCase(e).replace(/_$/, "")}` }));
    const reserved = new Set([...NODE_FIELDS, ...events.map((e) => e.py)]);
    const props = this.params(def.props, name, reserved);
    const slots = Object.keys(def.slots ?? {});
    const acceptsChildren = def.children !== undefined && def.children !== false;
    const out: string[] = [];

    if (slots.length) {
      const typedDict = this.n("TypedDict");
      if (slots.every((s) => /^[A-Za-z_][A-Za-z0-9_]*$/.test(s) && !KEYWORDS.has(s))) {
        out.push(`class ${name}Slots(${typedDict}, total=False):`, ...slots.map((s) => `    ${s}: ${this.n("Child")}`), "", "");
      } else {
        // Slot names that aren't Python identifiers need the functional form.
        out.push(`${name}Slots = ${typedDict}(${pyStr(`${name}Slots`)}, ${dict(slots.map((s) => [s, this.n("Child")]))}, total=False)`, "", "");
      }
    }

    const sig: string[] = ["*", ...props.map((p) => `${p.py}: ${p.type}`)];
    if (acceptsChildren) sig.push(`children: ${this.n("Child")} = None`);
    if (slots.length) sig.push(`slots: ${name}Slots | None = None`);
    sig.push("id: str | None = None", `visible: bool | ${this.n("Ref")} | None = None`, `fallback: ${this.n("Source")} | None = None`);
    for (const e of events) sig.push(`${e.py}: ${this.n("Action")} | None = None`);
    out.push(`def ${name}(\n${sig.map((p) => `    ${p},`).join("\n")}\n) -> ${this.n("Node")}:`);

    // Docstring: only what isn't obvious from the signature (description, availability past version 1, what came later).
    const doc: string[] = [];
    if (def.description) doc.push(def.description, "");
    if (def.since > 1) doc.push(`Since ${cat}@${def.since}.`);
    const details = doc.length;
    if (def.deprecated) doc.push(`Deprecated since ${cat}@${def.deprecated.since}${def.deprecated.use ? `: use ${def.deprecated.use}` : ""}.`);
    const later: string[] = [];
    const propSchemas = (def.props?.properties ?? {}) as Record<string, JsonSchema>;
    for (const p of props) {
      const since = propSchemas[p.wire]?.["x-viewdat-since"];
      if (typeof since === "number" && since > def.since) later.push(`\`${p.py}\` (${cat}@${since})`);
    }
    for (const e of events) {
      const since = def.events![e.wire]!.since;
      if (since > def.since) later.push(`\`${e.py}\` (${cat}@${since})`);
    }
    for (const s of slots) {
      const since = def.slots![s]!.since;
      if (since > def.since) later.push(`slot \`${s}\` (${cat}@${since})`);
    }
    if (later.length) doc.push(`Added later: ${later.join(", ")}.`);
    if (def.bindable?.length) doc.push(`Bindable: ${def.bindable.map((b) => `\`${snakeCase(b)}\``).join(", ")}.`);
    const childTypes = typeof def.children === "object" && def.children ? def.children.types : undefined;
    if (childTypes) doc.push(`Children: ${childTypes.join(", ")}.`);
    if (doc.length > details && details > 0 && doc[details - 1] !== "") doc.splice(details, 0, "");
    if (doc.length) out.push(docstring(doc, "    "));

    const args = [
      `type=${pyStr(name)}`,
      `props=${dict(props.map((p) => [p.wire, p.py]))}`,
      events.length ? `on=${dict(events.map((e) => [e.wire, e.py]))}` : "on=None",
      "id=id",
      "visible=visible",
      "fallback=fallback",
    ];
    if (slots.length) args.push("slots=slots");
    if (acceptsChildren) args.push("children=children");
    out.push(`    return ${this.n("build_node")}(\n${args.map((a) => `        ${a},`).join("\n")}\n    )`);
    return out.join("\n");
  }

  private appAction(name: string): string {
    const def = this.catalog.actions![name]!;
    const fn = snakeCase(name);
    const params = this.params(def.params, name, new Set(["once"]));
    const sig = ["*", ...params.map((p) => `${p.py}: ${p.type}`), "once: bool | None = None"];
    const doc: string[] = [];
    if (def.description) doc.push(def.description, "");
    doc.push(`The \`${name}\` app action.${def.since > 1 ? ` Since ${this.catalog.name}@${def.since}.` : ""}`);
    if (def.deprecated) doc.push(`Deprecated since ${this.catalog.name}@${def.deprecated.since}${def.deprecated.use ? `: use ${def.deprecated.use}` : ""}.`);
    const args = [pyStr(name), dict(params.map((p) => [p.wire, p.py])), "once=once"];
    return [
      `def ${fn}(\n${sig.map((p) => `    ${p},`).join("\n")}\n) -> ${this.n("Action")}:`,
      docstring(doc, "    "),
      `    return ${this.n("action")}(\n${args.map((a) => `        ${a},`).join("\n")}\n    )`,
    ].join("\n");
  }
}
