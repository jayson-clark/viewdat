import type { CatalogJson, JsonSchema } from "@viewdat/catalog";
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
/** Builder methods every component has. */
const COMPONENT_METHODS = ["new", "id", "visible", "fallback", "into_element"];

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

function doc(text: string | undefined, indent: string): string[] {
  if (!text) return [];
  return text
    .trim()
    .split(/\r?\n/)
    .map((l) => (l.trim() ? `${indent}/// ${l.trim()}` : `${indent}///`));
}

interface EnumDef {
  name: string;
  /** Token group name, or `Owner.prop` for an inline enum. */
  group: string;
  values: { variant: string; value: string; since?: number }[];
  doc: string;
}

interface PropType {
  /** The `T` in `Prop<T>`. */
  rust: string;
}

class RustGen {
  private readonly lines: string[] = [];
  private readonly taken = new Set<string>(RESERVED_TYPES);
  private readonly tokenEnums = new Map<string, EnumDef>();
  private readonly inlineEnums: EnumDef[] = [];
  private readonly componentNames = new Map<string, string>();
  private readonly actionNames = new Map<string, string>();

  /** Generated code always says `viewdat::`; another SDK path is aliased to that name. */
  private readonly sdk = "viewdat";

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
    this.lines.push(...l.map((s) => (/^\s*\/\/\//.test(s) ? s.replace(/[\r\n]+/g, " ") : s)));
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
    const sdk = this.sdk;
    this.emit("", `/// ${e.doc}`, "#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]");
    if (!e.values.length) {
      this.emit(`pub enum ${e.name} {}`);
    } else {
      this.emit(`pub enum ${e.name} {`);
      for (const v of e.values) {
        if (v.since !== undefined && v.since > 1) this.emit(`    /// \`${v.value}\`, since catalog version ${v.since}.`);
        else if (v.variant.toLowerCase() !== v.value.toLowerCase()) this.emit(`    /// \`${v.value}\``);
        this.emit(`    ${v.variant},`);
      }
      this.emit("}");
    }
    this.emit("", `impl ${sdk}::Token for ${e.name} {`, `    const GROUP: &'static str = ${rustStr(e.group)};`, "", "    fn as_str(self) -> &'static str {");
    if (!e.values.length) this.emit("        match self {}");
    else {
      this.emit("        match self {");
      for (const v of e.values) this.emit(`            Self::${v.variant} => ${rustStr(v.value)},`);
      this.emit("        }");
    }
    this.emit("    }", "}", "");
    this.emit(`impl From<${e.name}> for ${sdk}::Value {`, `    fn from(value: ${e.name}) -> Self {`);
    this.emit(`        ${sdk}::Value::from(${sdk}::Token::as_str(value))`, "    }", "}");
  }

  /** The `T` of `Prop<T>` for a prop or param schema; registers inline enums as needed. */
  private propType(schema: JsonSchema | undefined, owner: string, prop: string): PropType {
    const sdk = this.sdk;
    if (!schema) return { rust: `${sdk}::Value` };
    const breakpoint = this.tokenEnums.get("breakpoint");
    if (schema["x-viewdat-breakpoints"] === true && breakpoint) {
      const plain = this.propType((schema.anyOf as JsonSchema[])[0], owner, prop);
      return { rust: `${sdk}::Responsive<${plain.rust}, ${breakpoint.name}>` };
    }
    const ref = schema.$ref;
    if (typeof ref === "string" && ref.startsWith("#/$defs/tokens.")) {
      const e = this.tokenEnums.get(ref.slice("#/$defs/tokens.".length));
      if (e) return { rust: e.name };
    }
    const en = schema.enum;
    if (Array.isArray(en) && en.length && en.every((v) => typeof v === "string")) {
      const name = this.claim(`${pascal(owner)}${pascal(prop)}`, "Enum");
      this.inlineEnums.push({
        name,
        group: `${owner}.${prop}`,
        values: this.variants((en as string[]).map((value) => ({ value }))),
        doc: `Values of \`${owner}.${prop}\`.`,
      });
      return { rust: name };
    }
    switch (schema.type) {
      case "string":
        return { rust: "String" };
      case "integer":
        return { rust: "i64" };
      case "number":
        return { rust: "f64" };
      case "boolean":
        return { rust: "bool" };
      default:
        return { rust: `${sdk}::Value` };
    }
  }

  private component(name: string) {
    const sdk = this.sdk;
    const def = this.catalog.components[name]!;
    const rust = this.componentNames.get(name)!;
    const properties = (def.props?.properties ?? {}) as Record<string, JsonSchema>;
    const required = new Set((def.props?.required as string[] | undefined) ?? []);
    const bindable = new Set(def.bindable ?? []);
    const events = Object.entries(def.events ?? {});
    const slots = Object.entries(def.slots ?? {});
    const children = def.children !== undefined && def.children !== false;

    // Method names: fixed ones first, then props, events, slots.
    const methods = new Set<string>(COMPONENT_METHODS);
    if (children) methods.add("child").add("children");
    const method = (base: string, suffix: string) => {
      let m = ident(base);
      if (methods.has(m)) m = ident(`${base}_${suffix}`);
      for (let i = 2; methods.has(m); i++) m = ident(`${base}_${suffix}${i}`);
      methods.add(m);
      return m;
    };
    const props = Object.entries(properties).map(([p, s]) => ({
      name: p,
      schema: s,
      type: this.propType(s, name, p),
      required: required.has(p),
      since: typeof s["x-viewdat-since"] === "number" ? (s["x-viewdat-since"] as number) : undefined,
      method: required.has(p) ? "" : method(snake(p), "prop"),
    }));
    const eventMethods = events.map(([e, v]) => ({ name: e, since: v.since, method: method(`on_${snake(e)}`, "event") }));
    const slotMethods = slots.map(([s, v]) => ({ name: s, since: v.since, one: method(snake(s), "slot"), many: method(`${snake(s)}_nodes`, "slot") }));

    // Docs.
    this.emit("");
    const lines = doc(def.description, "");
    if (lines.length) this.emit(...lines, "///");
    this.emit(`/// Component \`${name}\`, since catalog version ${def.since}.`);
    if (def.deprecated) this.emit("///", `/// Deprecated since version ${def.deprecated.since}${def.deprecated.use ? `: use \`${def.deprecated.use}\`` : ""}.`);
    this.emit("#[derive(Debug, Clone, PartialEq)]", "#[must_use]", `pub struct ${rust}(${sdk}::Element);`, "", `impl ${rust} {`);
    this.emit(`    pub const TYPE: &'static str = ${rustStr(name)};`, `    pub const SINCE: u32 = ${def.since};`, "");

    // new(required props)
    const req = props.filter((p) => p.required);
    const params = req.map((p) => {
      let pn = ident(snake(p.name));
      if (pn === "this") pn = "this_";
      return { p, param: pn };
    });
    this.fnHead(
      "    ",
      "pub fn new",
      params.map(({ p, param }) => `${param}: impl Into<${sdk}::Prop<${p.type.rust}>>`),
      "Self",
    );
    if (!params.length) this.emit(`        Self(${sdk}::Element::new(Self::TYPE))`);
    else {
      this.emit(`        let mut this = Self(${sdk}::Element::new(Self::TYPE));`);
      for (const { p, param } of params) this.emit(`        this.0.set_prop(${rustStr(p.name)}, ${param}.into().into_value());`);
      this.emit("        this");
    }
    this.emit("    }");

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
    this.fnHead("    ", "pub fn visible", ["mut self", `visible: impl Into<${sdk}::Prop<bool>>`], "Self");
    this.emit(
      "        self.0.set_visible(visible.into().into_value());",
      "        self",
      "    }",
      "",
      "    /// Rendered by clients that don't know this component (protocol §3.1).",
    );
    this.fnHead("    ", "pub fn fallback", ["mut self", `node: impl Into<${sdk}::Node>`], "Self");
    this.emit("        self.0.set_fallback(node);", "        self", "    }");

    // Optional props.
    for (const p of props.filter((x) => !x.required)) {
      this.emit("");
      const d = doc(p.schema.description as string | undefined, "    ");
      const notes: string[] = [];
      if (p.since !== undefined) notes.push(`since catalog version ${p.since}`);
      if (bindable.has(p.name)) notes.push("bindable: pass `state(key)` for two-way binding");
      if (d.length) this.emit(...d);
      if (notes.length) {
        if (d.length) this.emit("    ///");
        this.emit(`    /// \`${p.name}\`: ${notes.join("; ")}.`);
      }
      this.fnHead("    ", `pub fn ${p.method}`, ["mut self", `value: impl Into<${sdk}::Prop<${p.type.rust}>>`], "Self");
      this.emit(`        self.0.set_prop(${rustStr(p.name)}, value.into().into_value());`);
      this.emit("        self", "    }");
    }
    // Required props can be changed after new() too, but they're set there; bindable notes go on new's params.

    // Children.
    if (children) {
      const types = typeof def.children === "object" && def.children ? def.children.types : undefined;
      this.emit("");
      if (types) this.emit(`    /// Appends a child (allowed types: ${types.map((t) => `\`${t}\``).join(", ")}).`);
      else this.emit("    /// Appends a child.");
      this.fnHead("    ", "pub fn child", ["mut self", `node: impl Into<${sdk}::Node>`], "Self");
      this.emit("        self.0.push_child(node);", "        self", "    }", "", "    /// Appends children.");
      this.fnHead("    ", `pub fn children<N: Into<${sdk}::Node>>`, ["mut self", "nodes: impl IntoIterator<Item = N>"], "Self");
      this.emit("        for node in nodes {", "            self.0.push_child(node);", "        }", "        self", "    }");
    }

    // Slots.
    for (const s of slotMethods) {
      const key = rustStr(s.name);
      this.emit("", `    /// Appends a node to slot \`${s.name}\` (since catalog version ${s.since}).`);
      this.fnHead("    ", `pub fn ${s.one}`, ["mut self", `node: impl Into<${sdk}::Node>`], "Self");
      this.emit(`        self.0.push_slot(${key}, node);`);
      this.emit("        self", "    }", "", `    /// Appends nodes to slot \`${s.name}\`.`);
      this.fnHead("    ", `pub fn ${s.many}<N: Into<${sdk}::Node>>`, ["mut self", "nodes: impl IntoIterator<Item = N>"], "Self");
      this.emit("        for node in nodes {");
      this.emit(`            self.0.push_slot(${key}, node);`);
      this.emit("        }", "        self", "    }");
    }

    // Events.
    for (const e of eventMethods) {
      this.emit("", `    /// Event \`${e.name}\` (since catalog version ${e.since}).`);
      this.fnHead("    ", `pub fn ${e.method}`, ["mut self", `action: impl Into<${sdk}::Action>`], "Self");
      this.emit(`        self.0.set_on(${rustStr(e.name)}, action);`);
      this.emit("        self", "    }");
    }

    this.emit("", `    pub fn into_element(self) -> ${sdk}::Element {`, "        self.0", "    }", "}");
    if (!params.length) this.emit("", `impl Default for ${rust} {`, "    fn default() -> Self {", "        Self::new()", "    }", "}");
    this.emit(
      "",
      `impl From<${rust}> for ${sdk}::Element {`,
      `    fn from(value: ${rust}) -> Self {`,
      "        value.0",
      "    }",
      "}",
      "",
      `impl From<${rust}> for ${sdk}::Node {`,
      `    fn from(value: ${rust}) -> Self {`,
      `        ${sdk}::Node::Element(value.0)`,
      "    }",
      "}",
    );
  }

  private action(name: string) {
    const sdk = this.sdk;
    const def = this.catalog.actions![name]!;
    const rust = this.claim(pascal(name), "Action");
    this.actionNames.set(name, rust);
    const properties = (def.params?.properties ?? {}) as Record<string, JsonSchema>;
    const required = new Set((def.params?.required as string[] | undefined) ?? []);
    const methods = new Set<string>(["new", "once", "into_action"]);
    const params = Object.entries(properties).map(([p, s]) => {
      let m = "";
      if (!required.has(p)) {
        m = ident(snake(p));
        if (methods.has(m)) m = ident(`${snake(p)}_param`);
        methods.add(m);
      }
      return {
        name: p,
        schema: s,
        type: this.propType(s, name, p),
        required: required.has(p),
        since: typeof s["x-viewdat-since"] === "number" ? (s["x-viewdat-since"] as number) : undefined,
        method: m,
      };
    });

    this.emit("");
    const lines = doc(def.description, "");
    if (lines.length) this.emit(...lines, "///");
    this.emit(`/// App action \`${name}\`, since catalog version ${def.since}.`);
    if (def.deprecated) this.emit("///", `/// Deprecated since version ${def.deprecated.since}${def.deprecated.use ? `: use \`${def.deprecated.use}\`` : ""}.`);
    this.emit("#[derive(Debug, Clone, PartialEq)]", "#[must_use]", `pub struct ${rust}(${sdk}::AppAction);`, "", `impl ${rust} {`);
    this.emit(`    pub const NAME: &'static str = ${rustStr(name)};`, `    pub const SINCE: u32 = ${def.since};`, "");
    const req = params
      .filter((p) => p.required)
      .map((p) => {
        let pn = ident(snake(p.name));
        if (pn === "this") pn = "this_";
        return { p, param: pn };
      });
    this.fnHead(
      "    ",
      "pub fn new",
      req.map(({ p, param }) => `${param}: impl Into<${sdk}::Prop<${p.type.rust}>>`),
      "Self",
    );
    if (!req.length) this.emit(`        Self(${sdk}::action(Self::NAME))`);
    else {
      this.emit(`        let mut this = Self(${sdk}::action(Self::NAME));`);
      for (const { p, param } of req) this.emit(`        this.0.set_param(${rustStr(p.name)}, ${param}.into().into_value());`);
      this.emit("        this");
    }
    this.emit("    }");
    for (const p of params.filter((x) => !x.required)) {
      this.emit("");
      const d = doc(p.schema.description as string | undefined, "    ");
      if (d.length) this.emit(...d);
      if (p.since !== undefined) {
        if (d.length) this.emit("    ///");
        this.emit(`    /// \`${p.name}\`: since catalog version ${p.since}.`);
      }
      this.fnHead("    ", `pub fn ${p.method}`, ["mut self", `value: impl Into<${sdk}::Prop<${p.type.rust}>>`], "Self");
      this.emit(`        self.0.set_param(${rustStr(p.name)}, value.into().into_value());`);
      this.emit("        self", "    }");
    }
    this.emit(
      "",
      "    /// Fire at most once per node instance (protocol §7).",
      "    pub fn once(self) -> Self {",
      "        Self(self.0.once())",
      "    }",
      "",
      `    pub fn into_action(self) -> ${sdk}::Action {`,
      "        self.0.into()",
      "    }",
      "}",
    );
    if (!req.length) this.emit("", `impl Default for ${rust} {`, "    fn default() -> Self {", "        Self::new()", "    }", "}");
    this.emit("", `impl From<${rust}> for ${sdk}::Action {`, `    fn from(value: ${rust}) -> Self {`, "        value.0.into()", "    }", "}");
  }
}
