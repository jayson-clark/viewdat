//! catalog.json (spec/catalog-format.md): loading, the precompiled `since`
//! lookup tables used by version checks, and a small JSON Schema validator for
//! development-mode output validation.

use serde_json::{Map, Value};
use std::fmt;
use std::hash::{BuildHasherDefault, Hasher};
use std::path::Path;

/// The catalog's lookup tables, hashed with FxHash rather than SipHash: the
/// keys come from the catalog and the server's own output (component, prop,
/// and token names), never from clients, and the encoder does several lookups
/// per node.
pub(crate) type HashMap<K, V> = std::collections::HashMap<K, V, BuildHasherDefault<FxHasher>>;
pub(crate) type HashSet<K> = std::collections::HashSet<K, BuildHasherDefault<FxHasher>>;

/// FxHash (as in rustc and Firefox): fast for short string keys.
#[derive(Default, Clone, Copy)]
pub(crate) struct FxHasher {
    hash: u64,
}

impl FxHasher {
    #[inline]
    fn add(&mut self, word: u64) {
        const K: u64 = 0x517c_c1b7_2722_0a95;
        self.hash = (self.hash.rotate_left(5) ^ word).wrapping_mul(K);
    }
}

impl Hasher for FxHasher {
    #[inline]
    fn write(&mut self, mut bytes: &[u8]) {
        while let Some((chunk, rest)) = bytes.split_first_chunk::<8>() {
            self.add(u64::from_le_bytes(*chunk));
            bytes = rest;
        }
        if let Some((chunk, rest)) = bytes.split_first_chunk::<4>() {
            self.add(u32::from_le_bytes(*chunk) as u64);
            bytes = rest;
        }
        for &b in bytes {
            self.add(b as u64);
        }
    }
    #[inline]
    fn write_u8(&mut self, i: u8) {
        self.add(i as u64);
    }
    #[inline]
    fn write_usize(&mut self, i: usize) {
        self.add(i as u64);
    }
    #[inline]
    fn finish(&self) -> u64 {
        self.hash
    }
}

/// A catalog loaded from catalog.json, with every `since` precompiled into
/// hash tables so the encoder checks a tree in one pass of lookups.
#[derive(Debug, Clone)]
pub struct Catalog {
    name: String,
    version: u32,
    viewdat: String,
    json: Value,
    components: HashMap<String, ComponentInfo>,
    actions: HashMap<String, ActionInfo>,
    tokens: HashMap<String, HashMap<String, u32>>,
    breakpoints: Vec<String>,
}

#[derive(Debug, Clone)]
struct PropInfo {
    since: u32,
    /// The token group of the value (for a breakpoint map prop: of each value in the map).
    token: Option<String>,
    /// Marked `x-viewdat-breakpoints: true`: takes a plain value or a breakpoint map
    /// (catalog-format §2).
    breakpoints: bool,
}

/// What the encoder needs about a prop or param, in one lookup.
#[derive(Debug, Clone, Copy)]
pub(crate) struct PropCheck<'a> {
    pub since: u32,
    pub token: Option<&'a str>,
    pub breakpoints: bool,
}

#[derive(Debug, Clone)]
struct ComponentInfo {
    since: u32,
    props: HashMap<String, PropInfo>,
    events: HashMap<String, u32>,
    slots: HashMap<String, u32>,
    children: bool,
    /// Allowed child types per slot ("children" included), when restricted.
    types: HashMap<String, HashSet<String>>,
    bindable: Vec<String>,
}

#[derive(Debug, Clone)]
struct ActionInfo {
    since: u32,
    params: HashMap<String, PropInfo>,
}

/// catalog.json couldn't be read or isn't a catalog.
#[derive(Debug)]
pub struct CatalogError(String);

impl fmt::Display for CatalogError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        write!(f, "invalid catalog: {}", self.0)
    }
}
impl std::error::Error for CatalogError {}

fn err(m: impl Into<String>) -> CatalogError {
    CatalogError(m.into())
}

fn since_of(v: &Value, what: &str) -> Result<u32, CatalogError> {
    v.get("since")
        .and_then(Value::as_u64)
        .map(|n| n as u32)
        .ok_or_else(|| err(format!("{what}: missing integer `since`")))
}

fn token_of(schema: &Value) -> Option<String> {
    let r = schema
        .get("$ref")
        .or_else(|| schema.get("items").and_then(|i| i.get("$ref")))?
        .as_str()?;
    r.strip_prefix("#/$defs/tokens.").map(str::to_owned)
}

fn props_of(schema: Option<&Value>, since: u32) -> HashMap<String, PropInfo> {
    let mut out = HashMap::default();
    if let Some(Value::Object(props)) = schema.and_then(|s| s.get("properties")) {
        for (name, s) in props {
            let ps = s
                .get("x-viewdat-since")
                .and_then(Value::as_u64)
                .map(|n| n as u32)
                .unwrap_or(since);
            let breakpoints = s.get("x-viewdat-breakpoints") == Some(&Value::Bool(true));
            // A breakpoint map prop is `anyOf: [S, { map of S }]`: the token group is S's.
            let token = if breakpoints {
                s.get("anyOf").and_then(|a| a.get(0)).and_then(token_of)
            } else {
                token_of(s)
            };
            out.insert(
                name.clone(),
                PropInfo {
                    since: ps,
                    token,
                    breakpoints,
                },
            );
        }
    }
    out
}

/// The catalog's `breakpoints`: the `breakpoint` group's values, each exactly once, narrowest
/// first. Required with a `breakpoint` group, and not allowed without one.
fn breakpoints_of(
    json: &Value,
    group: Option<&HashMap<String, u32>>,
) -> Result<Vec<String>, CatalogError> {
    let listed = match json.get("breakpoints") {
        None => None,
        Some(Value::Array(a)) => Some(
            a.iter()
                .map(|v| {
                    v.as_str()
                        .map(str::to_owned)
                        .ok_or_else(|| err("`breakpoints` must be an array of strings"))
                })
                .collect::<Result<Vec<_>, _>>()?,
        ),
        Some(_) => return Err(err("`breakpoints` must be an array of strings")),
    };
    match (group, listed) {
        (None, None) => Ok(Vec::new()),
        (None, Some(_)) => Err(err("`breakpoints` without a `breakpoint` token group")),
        (Some(_), None) => Err(err(
            "a catalog with a `breakpoint` token group needs `breakpoints` (its order, narrowest first)",
        )),
        (Some(g), Some(list)) => {
            let unique: HashSet<&str> = list.iter().map(String::as_str).collect();
            if unique.len() != list.len()
                || list.len() != g.len()
                || !list.iter().all(|b| g.contains_key(b))
            {
                return Err(err(
                    "`breakpoints` must list exactly the values of the `breakpoint` token group",
                ));
            }
            Ok(list)
        }
    }
}

fn types_of(v: &Value) -> Option<HashSet<String>> {
    v.get("types")?.as_array().map(|a| {
        a.iter()
            .filter_map(Value::as_str)
            .map(str::to_owned)
            .collect()
    })
}

impl Catalog {
    /// Loads catalog.json from a file.
    pub fn from_file(path: impl AsRef<Path>) -> Result<Catalog, CatalogError> {
        let path = path.as_ref();
        let text =
            std::fs::read_to_string(path).map_err(|e| err(format!("{}: {e}", path.display())))?;
        Catalog::from_json(&text)
    }

    /// Parses catalog.json text.
    pub fn from_json(text: &str) -> Result<Catalog, CatalogError> {
        Catalog::from_value(serde_json::from_str(text).map_err(|e| err(e.to_string()))?)
    }

    /// Builds the lookup tables from a parsed catalog.json.
    pub fn from_value(json: Value) -> Result<Catalog, CatalogError> {
        if json.get("client") == Some(&Value::Bool(true)) {
            return Err(err(
                "this is a client catalog (viewdat export --client), which has no schemas: pass the full catalog.json",
            ));
        }
        let name = json
            .get("name")
            .and_then(Value::as_str)
            .ok_or_else(|| err("missing `name`"))?
            .to_owned();
        let version = json
            .get("version")
            .and_then(Value::as_u64)
            .ok_or_else(|| err("missing integer `version`"))? as u32;
        let viewdat = json
            .get("minProtocol")
            .and_then(Value::as_str)
            .unwrap_or("1.0")
            .to_owned();

        let mut components = HashMap::default();
        let comps = json
            .get("components")
            .and_then(Value::as_object)
            .ok_or_else(|| err("missing `components`"))?;
        for (cname, c) in comps {
            let since = since_of(c, cname)?;
            let mut events = HashMap::default();
            if let Some(Value::Object(es)) = c.get("events") {
                for (e, v) in es {
                    events.insert(e.clone(), since_of(v, &format!("{cname}.{e}"))?);
                }
            }
            let mut slots = HashMap::default();
            let mut types = HashMap::default();
            if let Some(Value::Object(ss)) = c.get("slots") {
                for (s, v) in ss {
                    slots.insert(s.clone(), since_of(v, &format!("{cname}.{s}"))?);
                    if let Some(t) = types_of(v) {
                        types.insert(s.clone(), t);
                    }
                }
            }
            let children = match c.get("children") {
                None | Some(Value::Bool(false)) | Some(Value::Null) => false,
                Some(v) => {
                    if let Some(t) = types_of(v) {
                        types.insert("children".to_owned(), t);
                    }
                    true
                }
            };
            let bindable = c
                .get("bindable")
                .and_then(Value::as_array)
                .map(|a| {
                    a.iter()
                        .filter_map(Value::as_str)
                        .map(str::to_owned)
                        .collect()
                })
                .unwrap_or_default();
            components.insert(
                cname.clone(),
                ComponentInfo {
                    since,
                    props: props_of(c.get("props"), since),
                    events,
                    slots,
                    children,
                    types,
                    bindable,
                },
            );
        }

        let mut actions = HashMap::default();
        if let Some(Value::Object(acts)) = json.get("actions") {
            for (aname, a) in acts {
                let since = since_of(a, aname)?;
                actions.insert(
                    aname.clone(),
                    ActionInfo {
                        since,
                        params: props_of(a.get("params"), since),
                    },
                );
            }
        }

        let mut tokens = HashMap::default();
        if let Some(Value::Object(groups)) = json.get("tokens") {
            for (g, values) in groups {
                let mut m = HashMap::default();
                if let Value::Object(vs) = values {
                    for (v, since) in vs {
                        m.insert(
                            v.clone(),
                            since.as_u64().ok_or_else(|| {
                                err(format!("token {g}.{v}: since must be an integer"))
                            })? as u32,
                        );
                    }
                }
                tokens.insert(g.clone(), m);
            }
        }

        let breakpoints = breakpoints_of(&json, tokens.get("breakpoint"))?;

        Ok(Catalog {
            name,
            version,
            viewdat,
            json,
            components,
            actions,
            tokens,
            breakpoints,
        })
    }

    /// The catalog name.
    pub fn name(&self) -> &str {
        &self.name
    }
    /// The catalog's own (newest) version.
    pub fn version(&self) -> u32 {
        self.version
    }
    /// The protocol version the catalog targets.
    pub fn protocol(&self) -> &str {
        &self.viewdat
    }
    /// The catalog.json this was built from.
    pub fn json(&self) -> &Value {
        &self.json
    }

    /// The version of included catalog `part` this catalog contains at `version` (default: its own): the newest
    /// part version adopted at or before it, or `None` (catalog-format §4).
    pub fn part_version(&self, part: &str, version: Option<u32>) -> Option<u32> {
        let at = u64::from(version.unwrap_or_else(|| self.version()));
        self.json()["parts"][part]
            .as_object()?
            .iter()
            .filter(|(_, v)| v.as_u64().is_some_and(|v| v <= at))
            .filter_map(|(k, _)| k.parse().ok())
            .max()
    }

    /// Whether the catalog has the component.
    pub fn has(&self, type_: &str) -> bool {
        self.components.contains_key(type_)
    }
    /// Whether `type_` accepts `slot` ("children" included). Unknown types accept any slot.
    pub fn has_slot(&self, type_: &str, slot: &str) -> bool {
        match self.components.get(type_) {
            None => true,
            Some(c) if slot == "children" => c.children,
            Some(c) => c.slots.contains_key(slot),
        }
    }
    /// The component's props that can be bound to state.
    pub fn bindable(&self, type_: &str) -> &[String] {
        self.components
            .get(type_)
            .map(|c| c.bindable.as_slice())
            .unwrap_or(&[])
    }
    /// The catalog version that added the component.
    pub fn component_since(&self, type_: &str) -> Option<u32> {
        self.components.get(type_).map(|c| c.since)
    }
    /// `x-viewdat-since` of a prop, or the component's since.
    pub fn prop_since(&self, type_: &str, prop: &str) -> Option<u32> {
        self.components.get(type_)?.props.get(prop).map(|p| p.since)
    }
    /// The catalog version that added the component's event.
    pub fn event_since(&self, type_: &str, event: &str) -> Option<u32> {
        self.components.get(type_)?.events.get(event).copied()
    }
    /// The catalog version that added the component's slot.
    pub fn slot_since(&self, type_: &str, slot: &str) -> Option<u32> {
        let c = self.components.get(type_)?;
        if slot == "children" {
            Some(c.since)
        } else {
            c.slots.get(slot).copied()
        }
    }
    /// The catalog version that added the app action.
    pub fn action_since(&self, name: &str) -> Option<u32> {
        self.actions.get(name).map(|a| a.since)
    }
    /// The catalog version that added the app action's param.
    pub fn param_since(&self, action: &str, param: &str) -> Option<u32> {
        self.actions.get(action)?.params.get(param).map(|p| p.since)
    }
    /// The catalog version that added the token value.
    pub fn token_since(&self, group: &str, value: &str) -> Option<u32> {
        self.tokens.get(group)?.get(value).copied()
    }
    /// The values of the `breakpoint` token group in order, narrowest first: the catalog's
    /// `breakpoints` (empty without a `breakpoint` group).
    pub fn breakpoints(&self) -> &[String] {
        &self.breakpoints
    }
    /// Whether the catalog defines the token group.
    pub fn has_token_group(&self, group: &str) -> bool {
        self.tokens.contains_key(group)
    }
    /// Token group of a top-level prop (or of its array items), if token-typed.
    pub fn prop_token_group(&self, type_: &str, prop: &str) -> Option<&str> {
        self.components
            .get(type_)?
            .props
            .get(prop)?
            .token
            .as_deref()
    }
    /// A prop's `since`, token group, and breakpoint-map mark, in one lookup (the encoder's hot path).
    pub(crate) fn prop_info(&self, type_: &str, prop: &str) -> Option<PropCheck<'_>> {
        let p = self.components.get(type_)?.props.get(prop)?;
        Some(PropCheck {
            since: p.since,
            token: p.token.as_deref(),
            breakpoints: p.breakpoints,
        })
    }
    /// An app-action param's `since` and token group, in one lookup.
    pub(crate) fn param_info(&self, action: &str, param: &str) -> Option<(u32, Option<&str>)> {
        let p = self.actions.get(action)?.params.get(param)?;
        Some((p.since, p.token.as_deref()))
    }
    /// The token group an app action param takes, if any.
    pub fn param_token_group(&self, action: &str, param: &str) -> Option<&str> {
        self.actions
            .get(action)?
            .params
            .get(param)?
            .token
            .as_deref()
    }
    /// Child types allowed in a slot, when the catalog restricts them.
    pub(crate) fn allowed_types(&self, type_: &str, slot: &str) -> Option<&HashSet<String>> {
        self.components.get(type_)?.types.get(slot)
    }

    // ── Validation (development and tests) ───────────────────────────────────

    pub(crate) fn validate_props(
        &self,
        type_: &str,
        props: &[(&str, &Value)],
        report: &mut dyn FnMut(String),
    ) {
        let Some(schema) = self
            .json
            .get("components")
            .and_then(|c| c.get(type_))
            .and_then(|c| c.get("props"))
        else {
            return;
        };
        self.validate_shape(schema, props, type_, report);
    }

    pub(crate) fn validate_params(
        &self,
        action: &str,
        params: &[(&str, &Value)],
        report: &mut dyn FnMut(String),
    ) {
        let Some(schema) = self
            .json
            .get("actions")
            .and_then(|c| c.get(action))
            .and_then(|c| c.get("params"))
        else {
            return;
        };
        self.validate_shape(schema, params, action, report);
    }

    fn validate_shape(
        &self,
        schema: &Value,
        values: &[(&str, &Value)],
        subject: &str,
        report: &mut dyn FnMut(String),
    ) {
        let empty = Map::new();
        let props = schema
            .get("properties")
            .and_then(Value::as_object)
            .unwrap_or(&empty);
        let required: HashSet<&str> = schema
            .get("required")
            .and_then(Value::as_array)
            .map(|a| a.iter().filter_map(Value::as_str).collect())
            .unwrap_or_default();
        for (key, s) in props {
            match values.iter().find(|(k, _)| k == key) {
                None => {
                    if required.contains(key.as_str()) {
                        report(format!("{subject}.{key} is required"));
                    }
                }
                Some((_, v)) => {
                    // References are the client's to resolve: they are not validated.
                    let Some(p) = plain(v) else { continue };
                    let mut issues = Vec::new();
                    check(&self.json, s, &p, "", &mut issues, 0);
                    if !issues.is_empty() {
                        report(format!("{subject}.{key}: {}", issues.join("; ")));
                    }
                }
            }
        }
    }
}

fn type_ok(t: &str, v: &Value) -> bool {
    match t {
        "string" => v.is_string(),
        "number" => v.is_number(),
        "integer" => {
            v.as_i64().is_some()
                || v.as_u64().is_some()
                || v.as_f64().is_some_and(|f| f.fract() == 0.0)
        }
        "boolean" => v.is_boolean(),
        "array" => v.is_array(),
        "object" => v.is_object(),
        "null" => v.is_null(),
        _ => true,
    }
}

fn type_name(t: &Value) -> String {
    match t {
        Value::String(s) => s.clone(),
        other => other.to_string(),
    }
}

fn json_type(v: &Value) -> &'static str {
    match v {
        Value::Null => "null",
        Value::Bool(_) => "boolean",
        Value::Number(n) if n.is_f64() => "number",
        Value::Number(_) => "integer",
        Value::String(_) => "string",
        Value::Array(_) => "array",
        Value::Object(_) => "object",
    }
}

/// JSON deep equality with numbers compared by value.
pub(crate) fn json_eq(a: &Value, b: &Value) -> bool {
    match (a, b) {
        (Value::Number(x), Value::Number(y)) => x.as_f64() == y.as_f64(),
        (Value::Array(x), Value::Array(y)) => {
            x.len() == y.len() && x.iter().zip(y).all(|(a, b)| json_eq(a, b))
        }
        (Value::Object(x), Value::Object(y)) => {
            x.len() == y.len()
                && x.iter()
                    .all(|(k, v)| y.get(k).is_some_and(|w| json_eq(v, w)))
        }
        _ => a == b,
    }
}

/// The value as the client would see it after resolution, or None if it holds a state reference.
fn plain(v: &Value) -> Option<Value> {
    match v {
        Value::Object(m) => {
            if m.contains_key("$state") || m.contains_key("$env") {
                return None;
            }
            if let Some(l) = m.get("$literal") {
                return Some(l.clone());
            }
            let mut out = Map::new();
            for (k, x) in m {
                out.insert(k.clone(), plain(x)?);
            }
            Some(Value::Object(out))
        }
        Value::Array(a) => a
            .iter()
            .map(plain)
            .collect::<Option<Vec<_>>>()
            .map(Value::Array),
        other => Some(other.clone()),
    }
}

/// A JSON Schema 2020-12 subset: $ref, type, enum, const, properties,
/// required, additionalProperties, propertyNames, items, numeric and length bounds,
/// anyOf/oneOf/allOf, `pattern`, and `format`. Other keywords are ignored.
pub(crate) fn check(
    root: &Value,
    s: &Value,
    v: &Value,
    at: &str,
    out: &mut Vec<String>,
    depth: u32,
) {
    let Value::Object(s) = s else { return };
    if depth > 32 {
        return;
    }
    let here = |m: String| {
        if at.is_empty() {
            m
        } else {
            format!("{at}: {m}")
        }
    };
    if let Some(r) = s.get("$ref").and_then(Value::as_str) {
        match r.strip_prefix('#').and_then(|p| root.pointer(p)) {
            Some(target) => check(root, target, v, at, out, depth + 1),
            None => out.push(here(format!("unresolvable $ref {r}"))),
        }
    }
    if let Some(t) = s.get("type") {
        let ok = match t {
            Value::String(t) => type_ok(t, v),
            Value::Array(ts) => ts.iter().filter_map(Value::as_str).any(|t| type_ok(t, v)),
            _ => true,
        };
        if !ok {
            out.push(here(format!(
                "expected {}, got {}",
                type_name(t),
                json_type(v)
            )));
            return;
        }
    }
    if let Some(Value::Array(e)) = s.get("enum")
        && !e.iter().any(|x| json_eq(x, v))
    {
        out.push(here(format!("expected one of {}", Value::Array(e.clone()))));
    }
    if let Some(c) = s.get("const")
        && !json_eq(c, v)
    {
        out.push(here(format!("expected {c}")));
    }
    if let Some(n) = v.as_f64() {
        let num = |k: &str| s.get(k).and_then(Value::as_f64);
        if let Some(m) = num("minimum").filter(|m| n < *m) {
            out.push(here(format!("expected >= {m}")));
        }
        if let Some(m) = num("maximum").filter(|m| n > *m) {
            out.push(here(format!("expected <= {m}")));
        }
        if let Some(m) = num("exclusiveMinimum").filter(|m| n <= *m) {
            out.push(here(format!("expected > {m}")));
        }
        if let Some(m) = num("exclusiveMaximum").filter(|m| n >= *m) {
            out.push(here(format!("expected < {m}")));
        }
    }
    if let Value::String(st) = v {
        let len = st.encode_utf16().count() as u64;
        if let Some(m) = s
            .get("minLength")
            .and_then(Value::as_u64)
            .filter(|m| len < *m)
        {
            out.push(here(format!("expected at least {m} characters")));
        }
        if let Some(m) = s
            .get("maxLength")
            .and_then(Value::as_u64)
            .filter(|m| len > *m)
        {
            out.push(here(format!("expected at most {m} characters")));
        }
        if let Some(Value::String(p)) = s.get("pattern")
            && !crate::schema::pattern_ok(p, st)
        {
            out.push(here(format!("doesn't match pattern {p}")));
        }
        if let Some(Value::String(f)) = s.get("format")
            && !crate::schema::format_ok(f, st)
        {
            out.push(here(format!("expected a valid {f}")));
        }
    }
    if let Value::Array(items) = v {
        if let Some(is) = s.get("items") {
            for (i, x) in items.iter().enumerate() {
                check(root, is, x, &format!("{at}[{i}]"), out, depth + 1);
            }
        }
        if let Some(m) = s
            .get("minItems")
            .and_then(Value::as_u64)
            .filter(|m| (items.len() as u64) < *m)
        {
            out.push(here(format!("expected at least {m} items")));
        }
        if let Some(m) = s
            .get("maxItems")
            .and_then(Value::as_u64)
            .filter(|m| (items.len() as u64) > *m)
        {
            out.push(here(format!("expected at most {m} items")));
        }
    }
    if let Value::Object(obj) = v {
        let props = s.get("properties").and_then(Value::as_object);
        if let Some(Value::Array(req)) = s.get("required") {
            for k in req.iter().filter_map(Value::as_str) {
                if !obj.contains_key(k) {
                    out.push(here(format!("missing {k}")));
                }
            }
        }
        for (k, x) in obj {
            if let Some(pn) = s.get("propertyNames") {
                let mut tmp = Vec::new();
                check(root, pn, &Value::String(k.clone()), at, &mut tmp, depth + 1);
                if !tmp.is_empty() {
                    out.push(here(format!("unexpected key {k}")));
                }
            }
            let sub = if at.is_empty() {
                k.clone()
            } else {
                format!("{at}.{k}")
            };
            if let Some(ps) = props.and_then(|p| p.get(k)) {
                check(root, ps, x, &sub, out, depth + 1);
            } else {
                match s.get("additionalProperties") {
                    Some(Value::Bool(false)) => out.push(here(format!("unexpected key {k}"))),
                    Some(ap @ Value::Object(_)) => check(root, ap, x, &sub, out, depth + 1),
                    _ => {}
                }
            }
        }
    }
    if let Some(Value::Array(all)) = s.get("allOf") {
        for sub in all {
            check(root, sub, v, at, out, depth + 1);
        }
    }
    for key in ["anyOf", "oneOf"] {
        if let Some(Value::Array(any)) = s.get(key) {
            let matches = any
                .iter()
                .filter(|sub| {
                    let mut tmp = Vec::new();
                    check(root, sub, v, at, &mut tmp, depth + 1);
                    tmp.is_empty()
                })
                .count();
            let ok = if key == "anyOf" {
                matches > 0
            } else {
                matches == 1
            };
            if !ok {
                out.push(here(format!("doesn't match {key}")));
            }
        }
    }
}
