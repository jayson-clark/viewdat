import type { CatalogJson, JsonSchema } from "@viewdat/catalog";
import { tokenRefGroup } from "@viewdat/catalog/internal";
import type { GenOptions } from "./index.js";
import { slimCatalog } from "./slim.js";

/**
 * Generates typed Rust builders for `catalog` (see sdks/rust): one module
 * file with a struct per component (`Text::new(text).variant(TextStyle::Title)`),
 * an enum per token group (`Space::Md`), and a struct per app action
 * (`ToastShow::new("Saved")`). Every prop setter takes `impl Into<Prop<T>>`,
 * so a state reference or literal works wherever a value does.
 *
 * The output is deterministic, and tells rustfmt and clippy to skip it.
 */
export function generateRust(catalog: CatalogJson, options: GenOptions): string {
  return new RustGen(catalog, options.sdk ?? "viewdat").run();
}

const KEYWORDS = new Set(
  (
    "as break const continue crate else enum extern false fn for if impl in let loop match mod move mut pub ref return self Self " +
    "static struct super trait true type unsafe use where while async await dyn abstract become box do final macro override priv " +
    "typeof unsized virtual yield try gen"
  ).split(" "),
);
/** Keywords that can't be raw identifiers. */
const NOT_RAW = new Set(["crate", "self", "super", "Self", "_"]);
/** Type names the generated code relies on, so catalog names must not shadow them. */
const RESERVED_TYPES = new Set([
  "Self",
  "Into",
  "From",
  "Option",
  "Some",
  "None",
  "Default",
  "Vec",
  "String",
  "Box",
  "Result",
  "Ok",
  "Err",
  "Copy",
  "Clone",
  "Debug",
  "PartialEq",
  "Eq",
  "Hash",
  "Send",
  "Sync",
  "Sized",
  "Fn",
  "FnMut",
  "FnOnce",
  "IntoIterator",
  "Iterator",
  "ToString",
]);

function words(name: string): string[] {
  return name
    .replace(/([a-z0-9])([A-Z])/g, "$1 $2")
    .replace(/([A-Z]+)([A-Z][a-z])/g, "$1 $2")
    .split(/[^A-Za-z0-9]+/)
    .filter(Boolean);
}

function snake(name: string): string {
  const s =
    words(name)
      .map((w) => w.toLowerCase())
      .join("_") || "value";
  return /^[0-9]/.test(s) ? `p_${s}` : s;
}

function pascal(name: string): string {
  const s =
    words(name)
      .map((w) => w[0]!.toUpperCase() + w.slice(1))
      .join("") || "Value";
  return /^[0-9]/.test(s) ? `V${s}` : s;
}

/** A safe identifier: raw (`r#type`) for keywords, or with `_` appended when it can't be raw. */
function ident(name: string): string {
  if (NOT_RAW.has(name)) return `${name}_`;
  return KEYWORDS.has(name) ? `r#${name}` : name;
}

function rustStr(s: string): string {
  let out = '"';
  for (const ch of s) {
    const c = ch.codePointAt(0)!;
    if (ch === '"') out += '\\"';
    else if (ch === "\\") out += "\\\\";
    else if (ch === "\n") out += "\\n";
    else if (ch === "\r") out += "\\r";
    else if (ch === "\t") out += "\\t";
    else if (c < 0x20 || c === 0x7f) out += `\\u{${c.toString(16)}}`;
    else out += ch;
  }
  return `${out}"`;
}

/** Labels of a code block that rustdoc reads as Rust: `cargo test` compiles such a block, and runs it. */
const RUST_LABEL = /^(rust|ignore(-.*)?|should_panic|no_run|compile_fail|test_harness|standalone_crate|allow_fail|edition\d+|E\d{4})?$/;

/**
 * The lines of a description as markdown that holds no doctest. A fence without a label, or with a Rust one, is
 * labelled `text`, and another keeps its label. A block that a description could open some other way (inside a quote,
 * a list item or a footnote, or by indenting it) is made plain text. Every line comes trimmed.
 */
function noDoctests(lines: string[]): string[] {
  let open: string | undefined; // the fence of the block we're in
  const out = lines.map((line) => {
    if (open) {
      if (line.startsWith(open) && line === (open[0] as string).repeat(line.length)) open = undefined;
      return line;
    }
    const fence = line.match(/^(`{3,}(?=[^`]*$)|~{3,})(.*)$/);
    if (fence) {
      open = fence[1]!;
      const label = fence[2]!.trim().split(/[\s,{]/)[0]!;
      return `${open}${!RUST_LABEL.test(label) && /^[\w+#.-]+$/.test(label) ? label : "text"}`;
    }
    const prefix = line.match(/^(?:(?:>|(?:[-+*]|\d{1,9}[.)])(?=\s)|\[\^[^\]]*\]:|\[[ xX]\](?=\s))\s*)*/)![0];
    // `<` would open an HTML block, which hides the fences after it from rustdoc but not from us.
    return prefix.replace(/\s+/g, " ") + line.slice(prefix.length).replace(/^(?=```|~~~|<)/, "\\");
  });
  return open ? [...out, open] : out;
}

function doc(text: string | undefined, indent: string): string[] {
  if (!text) return [];
  const lines = text
    .trim()
    .split(/\r\n?|\n/)
    .map((l) => l.trim());
  return noDoctests(lines).map((l) => (l ? `${indent}/// ${l}` : `${indent}///`));
}

/** A catalog's name or value as inline code. Its own backticks would let it start a code block. */
const code = (name: string) => `\`${name.replaceAll("`", "'")}\``;

interface EnumDef {
  name: string;
  /** Token group name, or `Owner.prop` for an inline enum. */
  group: string;
  values: { variant: string; value: string; since?: number }[];
  doc: string;
}

/** A prop of a component, or a param of an app action. */
interface Field {
  name: string;
  /** The `T` in its `Prop<T>`. */
  type: string;
  doc: string | undefined;
  since: number | undefined;
  /** Its setter. A required field has none: `new` takes it. */
  method: string | undefined;
}

/** Gives out names that don't clash; `suffix` tells a name apart from one that is taken. */
type UniqueNames = (base: string, suffix: string) => string;

function uniqueNames(fixed: string[]): UniqueNames {
  const taken = new Set(fixed);
  return (base, suffix) => {
    let m = ident(base);
    if (taken.has(m)) m = ident(`${base}_${suffix}`);
    for (let i = 2; taken.has(m); i++) m = ident(`${base}_${suffix}${i}`);
    taken.add(m);
    return m;
  };
}

class RustGen {
  private readonly lines: string[] = [];
  private readonly taken = new Set<string>(RESERVED_TYPES);
  private readonly tokenEnums = new Map<string, EnumDef>();
  private readonly inlineEnums: EnumDef[] = [];
  private readonly componentNames = new Map<string, string>();

  constructor(
    private readonly catalog: CatalogJson,
    private readonly sdkPath: string,
  ) {}

  private claim(base: string, suffix: string): string {
    let name = base;
    if (this.taken.has(name)) name = `${base}${suffix}`;
    for (let i = 2; this.taken.has(name); i++) name = `${base}${suffix}${i}`;
    this.taken.add(name);
    return name;
  }

  private emit(...l: string[]) {
    // A name or value with a line break must not leave its doc comment.
    this.lines.push(...l.map((s) => (/^\s*\/\/[/!]/.test(s) ? s.replace(/[\r\n]+/g, " ") : s)));
  }

  private fnHead(indent: string, head: string, params: string[], ret: string) {
    this.emit(`${indent}${head}(${params.join(", ")}) -> ${ret} {`);
  }

  run(): string {
    const c = this.catalog;
    const components = Object.keys(c.components).sort();
    const groups = Object.keys(c.tokens ?? {}).sort();
    const actions = Object.keys(c.actions ?? {}).sort();

    // Names: components keep theirs; token enums, inline enums, and actions yield on conflict.
    for (const name of components) this.componentNames.set(name, this.claim(pascal(name), "Component"));
    for (const g of groups) {
      const values = Object.entries(c.tokens![g]!);
      this.tokenEnums.set(g, {
        name: this.claim(pascal(g), "Token"),
        group: g,
        values: this.variants(values.map(([v, since]) => ({ value: v, since }))),
        doc: `Token group \`${g}\`.`,
      });
    }

    this.emit(
      `//! Typed Viewdat builders for the \`${c.name}\` catalog (version ${c.version}).`,
      "//!",
      `//! Generated by \`viewdat gen --lang rust\`. Do not edit: regenerate when catalog.json changes.`,
      "",
      "#![allow(dead_code, clippy::all, clippy::pedantic)]",
      "#![cfg_attr(rustfmt, rustfmt_skip)]",
    );
    // Generated code always says "viewdat::".
    if (this.sdkPath !== "viewdat") this.emit("", `use ${this.sdkPath} as viewdat;`);
    this.catalogFn();

    // Components (collect inline enums along the way, emitted after tokens).
    const componentBlocks: string[][] = [];
    for (const name of components) {
      const start = this.lines.length;
      this.component(name);
      componentBlocks.push(this.lines.splice(start));
    }
    const actionBlocks: string[][] = [];
    for (const name of actions) {
      const start = this.lines.length;
      this.action(name);
      actionBlocks.push(this.lines.splice(start));
    }

    if (groups.length) this.emit("", "// ── Tokens ─────────────────────────────────────────────────────────────────");
    for (const g of groups) this.enumDef(this.tokenEnums.get(g)!);
    if (this.inlineEnums.length) this.emit("", "// ── Enum props and params ──────────────────────────────────────────────────");
    for (const e of this.inlineEnums) this.enumDef(e);
    if (componentBlocks.length) this.emit("", "// ── Components ─────────────────────────────────────────────────────────────");
    for (const b of componentBlocks) this.emit(...b);
    if (actionBlocks.length) this.emit("", "// ── App actions ────────────────────────────────────────────────────────────");
    for (const b of actionBlocks) this.emit(...b);

    return `${this.lines.join("\n")}\n`;
  }

  /** `catalog()`: the catalog's version tables (documentation omitted), parsed once from an embedded literal. */
  private catalogFn() {
    // Keys sorted, so the output doesn't depend on the order catalog.json lists them in.
    const sorted = (_: string, v: unknown) =>
      v && typeof v === "object" && !Array.isArray(v) ? Object.fromEntries(Object.entries(v).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))) : v;
    const json = JSON.stringify(slimCatalog(this.catalog), sorted);
    let hashes = "#";
    while (json.includes(`"${hashes}`)) hashes += "#";
    this.emit(
      "",
      "// ── Catalog ────────────────────────────────────────────────────────────────",
      "",
      `/// The \`${this.catalog.name}\` catalog (version ${this.catalog.version}), parsed once from an embedded copy:`,
      "/// `App::new(catalog())`. Descriptions and editor metadata are omitted.",
      "pub fn catalog() -> viewdat::Catalog {",
      "    static CATALOG: std::sync::LazyLock<viewdat::Catalog> = std::sync::LazyLock::new(|| {",
      `        viewdat::Catalog::from_json(r${hashes}"${json}"${hashes})`,
      '            .expect("the embedded catalog is valid")',
      "    });",
      "    CATALOG.clone()",
      "}",
    );
  }

  private variants(values: { value: string; since?: number }[]): EnumDef["values"] {
    const used = new Set<string>(["Self"]);
    return values.map(({ value, since }) => {
      let variant = pascal(value);
      if (used.has(variant)) {
        let i = 2;
        while (used.has(`${variant}${i}`)) i++;
        variant = `${variant}${i}`;
      }
      used.add(variant);
      return since === undefined ? { variant, value } : { variant, value, since };
    });
  }

  private enumDef(e: EnumDef) {
    this.emit("", `/// ${e.doc}`, "#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]");
    if (!e.values.length) {
      this.emit(`pub enum ${e.name} {}`);
    } else {
      this.emit(`pub enum ${e.name} {`);
      for (const v of e.values) {
        if (v.since !== undefined && v.since > 1) this.emit(`    /// ${code(v.value)}, since catalog version ${v.since}.`);
        else if (v.variant.toLowerCase() !== v.value.toLowerCase()) this.emit(`    /// ${code(v.value)}`);
        this.emit(`    ${v.variant},`);
      }
      this.emit("}");
    }
    this.emit("", `impl viewdat::Token for ${e.name} {`, `    const GROUP: &'static str = ${rustStr(e.group)};`, "", "    fn as_str(self) -> &'static str {");
    if (!e.values.length) this.emit("        match self {}");
    else {
      this.emit("        match self {");
      for (const v of e.values) this.emit(`            Self::${v.variant} => ${rustStr(v.value)},`);
      this.emit("        }");
    }
    this.emit("    }", "}", "");
    this.emit(`impl From<${e.name}> for viewdat::Value {`, `    fn from(value: ${e.name}) -> Self {`);
    this.emit("        viewdat::Value::from(viewdat::Token::as_str(value))", "    }", "}");
  }

  /** The `T` of `Prop<T>` for a prop or param schema; registers inline enums as needed. */
  private propType(schema: JsonSchema | undefined, owner: string, prop: string): string {
    if (!schema) return "viewdat::Value";
    const breakpoint = this.tokenEnums.get("breakpoint");
    if (schema["x-viewdat-breakpoints"] === true && breakpoint) {
      const plain = this.propType((schema.anyOf as JsonSchema[])[0], owner, prop);
      return `viewdat::Responsive<${plain}, ${breakpoint.name}>`;
    }
    const tokens = this.tokenEnums.get(tokenRefGroup(schema) ?? "");
    if (tokens) return tokens.name;
    const en = schema.enum;
    if (Array.isArray(en) && en.length && en.every((v) => typeof v === "string")) {
      const name = this.claim(`${pascal(owner)}${pascal(prop)}`, "Enum");
      this.inlineEnums.push({
        name,
        group: `${owner}.${prop}`,
        values: this.variants((en as string[]).map((value) => ({ value }))),
        doc: `Values of \`${owner}.${prop}\`.`,
      });
      return name;
    }
    switch (schema.type) {
      case "string":
        return "String";
      case "integer":
        return "i64";
      case "number":
        return "f64";
      case "boolean":
        return "bool";
      default:
        return "viewdat::Value";
    }
  }

  /** The props or params of `schema`. `method` names the setters of the optional ones, and `suffix` tells one apart from a name that is taken. */
  private fields(schema: JsonSchema | undefined, owner: string, method: UniqueNames, suffix: string): Field[] {
    const required = new Set((schema?.required as string[] | undefined) ?? []);
    return Object.entries((schema?.properties ?? {}) as Record<string, JsonSchema>).map(([name, s]) => {
      const since = s["x-viewdat-since"];
      return {
        name,
        type: this.propType(s, owner, name),
        doc: s.description as string | undefined,
        since: typeof since === "number" ? since : undefined,
        method: required.has(name) ? undefined : method(snake(name), suffix),
      };
    });
  }

  /** The struct of a component or an app action, a newtype of `inner`, up to the start of its `impl`. `what` starts its last doc line. */
  private struct(rust: string, inner: string, what: string, def: { description?: string; since: number; deprecated?: { since: number; use?: string } }) {
    this.emit("");
    const lines = doc(def.description, "");
    if (lines.length) this.emit(...lines, "///");
    this.emit(`/// ${what}, since catalog version ${def.since}.`);
    if (def.deprecated) this.emit("///", `/// Deprecated since version ${def.deprecated.since}${def.deprecated.use ? `: use \`${def.deprecated.use}\`` : ""}.`);
    this.emit("#[derive(Debug, Clone, PartialEq)]", "#[must_use]", `pub struct ${rust}(${inner});`, "", `impl ${rust} {`);
  }

  /** `new(...)` with the required fields: `make` creates the inner value, whose method `set` sets each. */
  private newFn(fields: Field[], make: string, set: string) {
    const name = uniqueNames(["this"]);
    const params = fields.filter((f) => f.method === undefined).map((f) => ({ ...f, param: name(snake(f.name), "arg") }));
    this.fnHead(
      "    ",
      "pub fn new",
      params.map((p) => `${p.param}: impl Into<viewdat::Prop<${p.type}>>`),
      "Self",
    );
    if (!params.length) this.emit(`        Self(${make})`);
    else {
      this.emit(`        let mut this = Self(${make});`);
      for (const p of params) this.emit(`        this.0.${set}(${rustStr(p.name)}, ${p.param}.into().into_value());`);
      this.emit("        this");
    }
    this.emit("    }");
  }

  /** The setters of the optional fields; `notes` are said of a field in its doc. */
  private setters(fields: Field[], set: string, notes: (f: Field) => string[] = () => []) {
    for (const f of fields) {
      if (f.method === undefined) continue;
      this.emit("");
      const d = doc(f.doc, "    ");
      const all = [...(f.since !== undefined ? [`since catalog version ${f.since}`] : []), ...notes(f)];
      this.emit(...d);
      if (d.length && all.length) this.emit("    ///");
      if (all.length) this.emit(`    /// ${code(f.name)}: ${all.join("; ")}.`);
      this.fnHead("    ", `pub fn ${f.method}`, ["mut self", `value: impl Into<viewdat::Prop<${f.type}>>`], "Self");
      this.emit(`        self.0.${set}(${rustStr(f.name)}, value.into().into_value());`, "        self", "    }");
    }
  }

  /** `Default`, for a struct whose `new` takes nothing. */
  private defaultImpl(rust: string, fields: Field[]) {
    if (fields.some((f) => f.method === undefined)) return;
    this.emit("", `impl Default for ${rust} {`, "    fn default() -> Self {", "        Self::new()", "    }", "}");
  }

  private fromImpl(rust: string, target: string, value: string) {
    this.emit("", `impl From<${rust}> for ${target} {`, `    fn from(value: ${rust}) -> Self {`, `        ${value}`, "    }", "}");
  }

  private component(name: string) {
    const def = this.catalog.components[name]!;
    const rust = this.componentNames.get(name)!;
    const bindable = new Set(def.bindable ?? []);
    const events = Object.entries(def.events ?? {});
    const slots = Object.entries(def.slots ?? {});
    const children = def.children !== undefined && def.children !== false;

    // Method names: fixed ones first, then props, events, slots.
    const method = uniqueNames(["new", "id", "visible", "fallback", "into_element", ...(children ? ["child", "children"] : [])]);
    const props = this.fields(def.props, name, method, "prop");
    const eventMethods = events.map(([e, v]) => ({ name: e, since: v.since, method: method(`on_${snake(e)}`, "event") }));
    const slotMethods = slots.map(([s, v]) => ({ name: s, since: v.since, one: method(snake(s), "slot"), many: method(`${snake(s)}_nodes`, "slot") }));

    this.struct(rust, "viewdat::Element", `Component \`${name}\``, def);
    this.emit(`    pub const TYPE: &'static str = ${rustStr(name)};`, `    pub const SINCE: u32 = ${def.since};`, "");
    this.newFn(props, "viewdat::Element::new(Self::TYPE)", "set_prop");

    // Common node fields.
    this.emit(
      "",
      "    pub fn id(mut self, id: impl Into<String>) -> Self {",
      "        self.0.set_id(id);",
      "        self",
      "    }",
      "",
      "    /// `true`, `false`, or a state reference (protocol §3).",
    );
    this.fnHead("    ", "pub fn visible", ["mut self", "visible: impl Into<viewdat::Prop<bool>>"], "Self");
    this.emit(
      "        self.0.set_visible(visible.into().into_value());",
      "        self",
      "    }",
      "",
      "    /// Rendered by clients that don't know this component (protocol §3.1).",
    );
    this.fnHead("    ", "pub fn fallback", ["mut self", "node: impl Into<viewdat::Node>"], "Self");
    this.emit("        self.0.set_fallback(node);", "        self", "    }");

    this.setters(props, "set_prop", (p) => (bindable.has(p.name) ? ["bindable: pass `state(key)` for two-way binding"] : []));

    // Children.
    if (children) {
      const types = typeof def.children === "object" && def.children ? def.children.types : undefined;
      this.emit("");
      if (types) this.emit(`    /// Appends a child (allowed types: ${types.map((t) => `\`${t}\``).join(", ")}).`);
      else this.emit("    /// Appends a child.");
      this.fnHead("    ", "pub fn child", ["mut self", "node: impl Into<viewdat::Node>"], "Self");
      this.emit("        self.0.push_child(node);", "        self", "    }", "", "    /// Appends children.");
      this.fnHead("    ", "pub fn children<N: Into<viewdat::Node>>", ["mut self", "nodes: impl IntoIterator<Item = N>"], "Self");
      this.emit("        for node in nodes {", "            self.0.push_child(node);", "        }", "        self", "    }");
    }

    // Slots.
    for (const s of slotMethods) {
      const key = rustStr(s.name);
      this.emit("", `    /// Appends a node to slot \`${s.name}\` (since catalog version ${s.since}).`);
      this.fnHead("    ", `pub fn ${s.one}`, ["mut self", "node: impl Into<viewdat::Node>"], "Self");
      this.emit(`        self.0.push_slot(${key}, node);`);
      this.emit("        self", "    }", "", `    /// Appends nodes to slot \`${s.name}\`.`);
      this.fnHead("    ", `pub fn ${s.many}<N: Into<viewdat::Node>>`, ["mut self", "nodes: impl IntoIterator<Item = N>"], "Self");
      this.emit("        for node in nodes {");
      this.emit(`            self.0.push_slot(${key}, node);`);
      this.emit("        }", "        self", "    }");
    }

    // Events.
    for (const e of eventMethods) {
      this.emit("", `    /// Event \`${e.name}\` (since catalog version ${e.since}).`);
      this.fnHead("    ", `pub fn ${e.method}`, ["mut self", "action: impl Into<viewdat::Action>"], "Self");
      this.emit(`        self.0.set_on(${rustStr(e.name)}, action);`);
      this.emit("        self", "    }");
    }

    this.emit("", "    pub fn into_element(self) -> viewdat::Element {", "        self.0", "    }", "}");
    this.defaultImpl(rust, props);
    this.fromImpl(rust, "viewdat::Element", "value.0");
    this.fromImpl(rust, "viewdat::Node", "viewdat::Node::Element(value.0)");
  }

  private action(name: string) {
    const def = this.catalog.actions![name]!;
    const rust = this.claim(pascal(name), "Action");
    const params = this.fields(def.params, name, uniqueNames(["new", "once", "into_action"]), "param");
    this.struct(rust, "viewdat::AppAction", `App action \`${name}\``, def);
    this.emit(`    pub const NAME: &'static str = ${rustStr(name)};`, `    pub const SINCE: u32 = ${def.since};`, "");
    this.newFn(params, "viewdat::action(Self::NAME)", "set_param");
    this.setters(params, "set_param");
    this.emit(
      "",
      "    /// Fire at most once per node instance (protocol §7).",
      "    pub fn once(self) -> Self {",
      "        Self(self.0.once())",
      "    }",
      "",
      "    pub fn into_action(self) -> viewdat::Action {",
      "        self.0.into()",
      "    }",
      "}",
    );
    this.defaultImpl(rust, params);
    this.fromImpl(rust, "viewdat::Action", "value.0.into()");
  }
}
