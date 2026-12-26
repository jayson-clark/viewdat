//! A small JSON Schema validator: what development mode checks output with, and
//! what validates any value, such as event args, against a schema, including the
//! ones `schemars` derives from types (feature `schema`).
//!
//! `pattern` uses the `fancy-regex` crate, whose syntax is close to but not the
//! same as ECMA-262 (what catalogs and the other SDKs use): a pattern it can't
//! compile matches nothing, `\d`, `\w` and `\s` are Unicode-aware here and ASCII in ECMA-262 without
//! the `u` flag, and `$` matches only at the end of the text. The usual
//! `^[A-Z]+$` / `^\d{3}-\d{4}$` shapes behave identically.
//!
//! `format` checks `date-time`, `date`, `email`, `uri`, and `uuid`; unknown
//! formats are ignored, as JSON Schema says.

use crate::json::json_eq;
use crate::util::{cut, lock};
use fancy_regex::Regex;
use serde_json::Value;
use std::cell::RefCell;
use std::collections::HashMap;
use std::sync::{Arc, Mutex, OnceLock};

/// Validates `value` against `schema` (a JSON Schema 2020-12 subset: `$ref`
/// into `schema` itself, `type`, `enum`, `const`, `properties`, `required`,
/// `additionalProperties`, `items`, numeric/length/item bounds,
/// `anyOf`/`oneOf`/`allOf`, `pattern`, `format`). Returns every problem found,
/// each prefixed with its path. Validation is strict: no type coercion.
///
/// This is what the SDK runs in development mode for props and app-action
/// params; use it for event args that need more than serde's types
/// (ranges, patterns, formats):
///
/// ```
/// use viewdat::{json, validate_schema};
/// let schema = json!({ "type": "object", "required": ["sku"],
///     "properties": { "sku": { "type": "string", "pattern": "^[A-Z]+$" } } });
/// assert!(validate_schema(&schema, &json!({ "sku": "AB" })).is_ok());
/// assert!(validate_schema(&schema, &json!({ "sku": "ab" })).is_err());
/// ```
pub fn validate_schema(schema: &Value, value: &Value) -> Result<(), Vec<String>> {
    let issues = issues(schema, schema, value, usize::MAX);
    if issues.count == 0 {
        Ok(())
    } else {
        Err(issues.list)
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

/// How far a value may nest: past any request body (128) or document (256), and short of the end of a stack.
const MAX_DEPTH: u32 = 256;

/// The most an error message says about what failed a schema: a small request can have an issue per item it sends.
pub(crate) const MAX_ISSUES: usize = 20;
pub(crate) const MAX_ISSUES_CHARS: usize = 4096;

/// What is wrong with a value.
pub(crate) struct Issues {
    list: Vec<String>,
    pub(crate) count: usize,
    /// How many of them to write down.
    most: usize,
}

impl Issues {
    fn new(most: usize) -> Issues {
        Issues {
            list: Vec::new(),
            count: 0,
            most,
        }
    }

    /// For an error message: `items[0].qty: expected >= 1; missing sku; and 3 more`.
    pub(crate) fn text(&self) -> String {
        let text = cut(&self.list.join("; "), MAX_ISSUES_CHARS).into_owned();
        match self.count - self.list.len() {
            0 => text,
            more => format!("{text}; and {more} more"),
        }
    }

    fn add(&mut self, at: Option<&Path<'_>>, what: std::fmt::Arguments<'_>) {
        self.count += 1;
        if self.list.len() < self.most {
            self.list.push(match at {
                Some(at) => format!("{at}: {what}"),
                None => what.to_string(),
            });
        }
    }
}

/// Everything wrong with `value` by `schema`, whose `$ref`s point into `root`; the first `most` written down.
pub(crate) fn issues(root: &Value, schema: &Value, value: &Value, most: usize) -> Issues {
    let mut out = Issues::new(most);
    let here = At {
        root,
        tried: &RefCell::default(),
        path: None,
        depth: 0,
        refs: None,
    };
    check(here, schema, value, &mut out);
    out
}

/// Whether an array or object matches a branch of an `anyOf` or `oneOf`, by their addresses.
type Tried = RefCell<HashMap<(*const Value, *const Value), bool>>;

/// Where a check is.
#[derive(Clone, Copy)]
struct At<'a> {
    /// The schema `$ref`s point into.
    root: &'a Value,
    /// Branches of a recursive type each look at everything inside a value: without this, a deep one would take
    /// time exponential in its depth.
    tried: &'a Tried,
    path: Option<&'a Path<'a>>,
    /// How many arrays and objects enclose the value.
    depth: u32,
    /// The `$ref`s followed for this very value: one that comes again would do so forever.
    refs: Option<&'a Followed<'a>>,
}

/// Where a value is: `items[0].qty`. Written out only for an issue.
struct Path<'a> {
    before: Option<&'a Path<'a>>,
    last: Step<'a>,
}

enum Step<'a> {
    Key(&'a str),
    Item(usize),
}

impl std::fmt::Display for Path<'_> {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        if let Some(before) = self.before {
            before.fmt(f)?;
        }
        match self.last {
            Step::Item(i) => write!(f, "[{i}]"),
            Step::Key(k) if self.before.is_none() => f.write_str(k),
            Step::Key(k) => write!(f, ".{k}"),
        }
    }
}

struct Followed<'a> {
    target: &'a Value,
    before: Option<&'a Followed<'a>>,
}

impl<'a> At<'a> {
    /// Checks an item or a member of the value.
    fn inside(self, last: Step<'_>, s: &Value, v: &Value, out: &mut Issues) {
        let path = Path {
            before: self.path,
            last,
        };
        let here = At {
            path: Some(&path),
            depth: self.depth + 1,
            refs: None,
            ..self
        };
        check(here, s, v, out);
    }

    fn followed(self, target: &Value) -> bool {
        std::iter::successors(self.refs, |f| f.before).any(|f| std::ptr::eq(f.target, target))
    }

    /// Whether `v` matches `branch`.
    fn matches(self, branch: &Value, v: &Value) -> bool {
        let key = (std::ptr::from_ref(branch), std::ptr::from_ref(v));
        if let Some(ok) = self.tried.borrow().get(&key) {
            return *ok;
        }
        let mut found = Issues::new(0);
        check(self, branch, v, &mut found);
        let ok = found.count == 0;
        // Anything else is quick to check again, and the text of a property's name has no address of its own.
        if v.is_array() || v.is_object() {
            self.tried.borrow_mut().insert(key, ok);
        }
        ok
    }
}

/// A JSON Schema 2020-12 subset: $ref, type, enum, const, properties,
/// required, additionalProperties, propertyNames, items, numeric and length bounds,
/// anyOf/oneOf/allOf, `pattern`, and `format`. Other keywords are ignored.
fn check(here: At<'_>, s: &Value, v: &Value, out: &mut Issues) {
    let Value::Object(s) = s else { return };
    let at = here.path;
    if here.depth >= MAX_DEPTH && (v.is_array() || v.is_object()) {
        out.add(at, format_args!("nested too deeply"));
        return;
    }
    if let Some(r) = s.get("$ref").and_then(Value::as_str) {
        match r.strip_prefix('#').and_then(|p| here.root.pointer(p)) {
            Some(target) if here.followed(target) => out.add(at, format_args!("nested too deeply")),
            Some(target) => {
                let followed = Followed {
                    target,
                    before: here.refs,
                };
                let here = At {
                    refs: Some(&followed),
                    ..here
                };
                check(here, target, v, out);
            }
            None => out.add(at, format_args!("unresolvable $ref {r}")),
        }
    }
    if let Some(t) = s.get("type") {
        let ok = match t {
            Value::String(t) => type_ok(t, v),
            Value::Array(ts) => ts.iter().filter_map(Value::as_str).any(|t| type_ok(t, v)),
            _ => true,
        };
        if !ok {
            out.add(
                at,
                format_args!("expected {}, got {}", type_name(t), json_type(v)),
            );
            return;
        }
    }
    if let Some(list) = s.get("enum")
        && let Value::Array(e) = list
        && !e.iter().any(|x| json_eq(x, v))
    {
        out.add(at, format_args!("expected one of {}", list));
    }
    if let Some(c) = s.get("const")
        && !json_eq(c, v)
    {
        out.add(at, format_args!("expected {c}"));
    }
    if let Some(n) = v.as_f64() {
        let num = |k: &str| s.get(k).and_then(Value::as_f64);
        if let Some(m) = num("minimum").filter(|m| n < *m) {
            out.add(at, format_args!("expected >= {m}"));
        }
        if let Some(m) = num("maximum").filter(|m| n > *m) {
            out.add(at, format_args!("expected <= {m}"));
        }
        if let Some(m) = num("exclusiveMinimum").filter(|m| n <= *m) {
            out.add(at, format_args!("expected > {m}"));
        }
        if let Some(m) = num("exclusiveMaximum").filter(|m| n >= *m) {
            out.add(at, format_args!("expected < {m}"));
        }
    }
    if let Value::String(st) = v {
        let len = st.encode_utf16().count() as u64;
        if let Some(m) = s
            .get("minLength")
            .and_then(Value::as_u64)
            .filter(|m| len < *m)
        {
            out.add(at, format_args!("expected at least {m} characters"));
        }
        if let Some(m) = s
            .get("maxLength")
            .and_then(Value::as_u64)
            .filter(|m| len > *m)
        {
            out.add(at, format_args!("expected at most {m} characters"));
        }
        if let Some(Value::String(p)) = s.get("pattern")
            && !pattern_ok(p, st)
        {
            out.add(at, format_args!("doesn't match pattern {p}"));
        }
        if let Some(Value::String(f)) = s.get("format")
            && !format_ok(f, st)
        {
            out.add(at, format_args!("expected a valid {f}"));
        }
    }
    if let Value::Array(items) = v {
        if let Some(is) = s.get("items") {
            for (i, x) in items.iter().enumerate() {
                here.inside(Step::Item(i), is, x, out);
            }
        }
        if let Some(m) = s
            .get("minItems")
            .and_then(Value::as_u64)
            .filter(|m| (items.len() as u64) < *m)
        {
            out.add(at, format_args!("expected at least {m} items"));
        }
        if let Some(m) = s
            .get("maxItems")
            .and_then(Value::as_u64)
            .filter(|m| (items.len() as u64) > *m)
        {
            out.add(at, format_args!("expected at most {m} items"));
        }
    }
    if let Value::Object(obj) = v {
        let props = s.get("properties").and_then(Value::as_object);
        if let Some(Value::Array(req)) = s.get("required") {
            for k in req.iter().filter_map(Value::as_str) {
                if !obj.contains_key(k) {
                    out.add(at, format_args!("missing {k}"));
                }
            }
        }
        for (k, x) in obj {
            if let Some(pn) = s.get("propertyNames")
                && !here.matches(pn, &Value::String(k.clone()))
            {
                out.add(at, format_args!("unexpected key {k}"));
            }
            if let Some(ps) = props.and_then(|p| p.get(k)) {
                here.inside(Step::Key(k), ps, x, out);
            } else {
                match s.get("additionalProperties") {
                    Some(Value::Bool(false)) => out.add(at, format_args!("unexpected key {k}")),
                    Some(ap @ Value::Object(_)) => here.inside(Step::Key(k), ap, x, out),
                    _ => {}
                }
            }
        }
    }
    if let Some(Value::Array(all)) = s.get("allOf") {
        for sub in all {
            check(here, sub, v, out);
        }
    }
    for key in ["anyOf", "oneOf"] {
        if let Some(Value::Array(any)) = s.get(key) {
            let matches = any.iter().filter(|sub| here.matches(sub, v)).count();
            let ok = if key == "anyOf" {
                matches > 0
            } else {
                matches == 1
            };
            if !ok {
                out.add(at, format_args!("doesn't match {key}"));
            }
        }
    }
}

// ── String keywords ─────────────────────────────────────────────────────────

type Cache = Mutex<HashMap<String, Option<Arc<Regex>>>>;

/// Whether `text` matches the (unanchored) `pattern`. A pattern this crate
/// can't compile matches nothing: ignoring it would let any value through.
fn pattern_ok(pattern: &str, text: &str) -> bool {
    static CACHE: OnceLock<Cache> = OnceLock::new();
    let cache = CACHE.get_or_init(Default::default);
    let re = {
        let mut map = lock(cache);
        map.entry(pattern.to_owned())
            .or_insert_with(|| Regex::new(pattern).ok().map(Arc::new))
            .clone()
    };
    re.is_some_and(|re| re.is_match(text).unwrap_or(false))
}

/// Whether `text` is a valid `format`; unknown formats always are.
fn format_ok(format: &str, text: &str) -> bool {
    match format {
        "date-time" => date_time(text),
        "date" => date(text),
        "email" => email(text),
        "uri" => uri(text),
        "uuid" => uuid(text),
        _ => true,
    }
}

fn digits(s: &str, n: usize) -> Option<u32> {
    (s.len() == n && s.bytes().all(|b| b.is_ascii_digit())).then(|| s.parse().ok())?
}

fn date(s: &str) -> bool {
    let mut it = s.split('-');
    let (Some(y), Some(m), Some(d), None) = (it.next(), it.next(), it.next(), it.next()) else {
        return false;
    };
    let (Some(y), Some(m), Some(d)) = (digits(y, 4), digits(m, 2), digits(d, 2)) else {
        return false;
    };
    let leap = y % 4 == 0 && (y % 100 != 0 || y % 400 == 0);
    let days = match m {
        1 | 3 | 5 | 7 | 8 | 10 | 12 => 31,
        4 | 6 | 9 | 11 => 30,
        2 if leap => 29,
        2 => 28,
        _ => return false,
    };
    (1..=days).contains(&d)
}

/// RFC 3339 `date-time`: `2026-12-01T10:30:00Z`, `...:00.123+02:00`.
fn date_time(s: &str) -> bool {
    let Some((d, t)) = s.split_once(['T', 't']) else {
        return false;
    };
    if !date(d) {
        return false;
    }
    let (time, offset) = if let Some(t) = t.strip_suffix(['Z', 'z']) {
        (t, None)
    } else if let Some(i) = t.rfind(['+', '-']) {
        (&t[..i], Some(&t[i + 1..]))
    } else {
        return false;
    };
    if let Some(o) = offset {
        let Some((h, m)) = o.split_once(':') else {
            return false;
        };
        if !matches!((digits(h, 2), digits(m, 2)), (Some(h), Some(m)) if h <= 23 && m <= 59) {
            return false;
        }
    }
    let (hms, frac) = match time.split_once('.') {
        Some((a, f)) => (a, Some(f)),
        None => (time, None),
    };
    if frac.is_some_and(|f| f.is_empty() || !f.bytes().all(|b| b.is_ascii_digit())) {
        return false;
    }
    let mut it = hms.split(':');
    let (Some(h), Some(m), Some(sec), None) = (it.next(), it.next(), it.next(), it.next()) else {
        return false;
    };
    matches!((digits(h, 2), digits(m, 2), digits(sec, 2)),
        (Some(h), Some(m), Some(s)) if h <= 23 && m <= 59 && s <= 60)
}

/// `local@domain`: a non-empty local part without spaces or a second `@`, and
/// dot-separated domain labels of letters, digits and inner hyphens.
fn email(s: &str) -> bool {
    let Some((local, domain)) = s.split_once('@') else {
        return false;
    };
    let local_ok = !local.is_empty()
        && local.len() <= 64
        && !local.starts_with('.')
        && !local.ends_with('.')
        && !local.contains("..")
        && local
            .chars()
            .all(|c| c.is_alphanumeric() || "!#$%&'*+/=?^_`{|}~.-".contains(c));
    local_ok
        && !domain.is_empty()
        && domain.split('.').all(|l| {
            !l.is_empty()
                && !l.starts_with('-')
                && !l.ends_with('-')
                && l.chars().all(|c| c.is_alphanumeric() || c == '-')
        })
}

/// An absolute URI (RFC 3986): `scheme:` then characters from the URI set,
/// with well-formed percent escapes.
fn uri(s: &str) -> bool {
    let Some((scheme, rest)) = s.split_once(':') else {
        return false;
    };
    let mut sc = scheme.chars();
    if !sc.next().is_some_and(|c| c.is_ascii_alphabetic())
        || !sc.all(|c| c.is_ascii_alphanumeric() || "+-.".contains(c))
    {
        return false;
    }
    let b = rest.as_bytes();
    let mut i = 0;
    while i < b.len() {
        match b[i] {
            b'%' => {
                if !(i + 2 < b.len()
                    && b[i + 1].is_ascii_hexdigit()
                    && b[i + 2].is_ascii_hexdigit())
                {
                    return false;
                }
                i += 3;
                continue;
            }
            c if c.is_ascii_alphanumeric() || b"-._~:/?#[]@!$&'()*+,;=".contains(&c) => {}
            _ => return false,
        }
        i += 1;
    }
    true
}

fn uuid(s: &str) -> bool {
    let b = s.as_bytes();
    b.len() == 36
        && b.iter().enumerate().all(|(i, c)| match i {
            8 | 13 | 18 | 23 => *c == b'-',
            _ => c.is_ascii_hexdigit(),
        })
}

// ── Schemas derived from types ──────────────────────────────────────────────

/// The JSON Schema of `A` as args validation reads it: an `Option` field is
/// optional (absent or its type), and `null` is invalid (args conformance),
/// so `Option<T>` doesn't add `null` to the type.
#[cfg(feature = "schema")]
pub(crate) fn schema_of<A: schemars::JsonSchema>() -> Value {
    let mut schema = serde_json::to_value(schemars::schema_for!(A)).expect("a schema is JSON");
    optional_not_null(&mut schema);
    schema
}

/// [`schema_of`], derived once per type.
#[cfg(feature = "schema")]
pub(crate) fn cached_schema_of<A: schemars::JsonSchema + 'static>() -> Arc<Value> {
    use std::any::TypeId;
    static SCHEMAS: OnceLock<Mutex<HashMap<TypeId, Arc<Value>>>> = OnceLock::new();
    let mut map = lock(SCHEMAS.get_or_init(Default::default));
    map.entry(TypeId::of::<A>())
        .or_insert_with(|| Arc::new(schema_of::<A>()))
        .clone()
}

/// Removes `null` from the schema of every property an object doesn't require.
#[cfg(feature = "schema")]
fn optional_not_null(v: &mut Value) {
    fn strip(p: &mut Value) {
        let Value::Object(m) = p else { return };
        if let Some(Value::Array(types)) = m.get_mut("type") {
            types.retain(|t| t != "null");
            if types.len() == 1 {
                let t = types.remove(0);
                m.insert("type".into(), t);
            }
        }
        if let Some(Value::Array(any)) = m.get_mut("anyOf") {
            any.retain(|s| s.get("type").is_none_or(|t| t != "null"));
            if any.len() == 1 {
                let only = any.remove(0);
                m.remove("anyOf");
                if let Value::Object(o) = only {
                    m.extend(o);
                }
            }
        }
    }
    match v {
        Value::Object(m) => {
            let required: Vec<String> = m
                .get("required")
                .and_then(Value::as_array)
                .map(|r| {
                    r.iter()
                        .filter_map(|x| x.as_str().map(str::to_owned))
                        .collect()
                })
                .unwrap_or_default();
            if let Some(Value::Object(props)) = m.get_mut("properties") {
                for (k, p) in props.iter_mut() {
                    if !required.contains(k) {
                        strip(p);
                    }
                }
            }
            m.values_mut().for_each(optional_not_null);
        }
        Value::Array(a) => a.iter_mut().for_each(optional_not_null),
        _ => {}
    }
}

/// Checks `value` against `schema`; the same error serde failures use.
#[cfg(feature = "schema")]
pub(crate) fn check_schema(
    schema: &Value,
    value: &Value,
    code: &str,
    what: &str,
) -> crate::Result<()> {
    let issues = issues(schema, schema, value, MAX_ISSUES);
    if issues.count == 0 {
        return Ok(());
    }
    let text = issues.text();
    Err(crate::Error::bad_request(
        code,
        format!("invalid {what}: {text}"),
    ))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn formats() {
        for (f, ok, bad) in [
            ("date", "2024-02-29", "2023-02-29"),
            ("date", "2026-12-01", "2026-13-01"),
            ("date-time", "2026-12-01T10:30:00Z", "2026-12-01 10:30:00Z"),
            (
                "date-time",
                "2026-12-01T10:30:00.5+02:00",
                "2026-12-01T25:30:00Z",
            ),
            (
                "date-time",
                "2026-12-01t10:30:60-05:30",
                "2026-12-01T10:30:00",
            ),
            ("email", "a.b+c@example.com", "a@@example.com"),
            ("email", "user@localhost", "no-at-sign"),
            ("email", "x@good-1.com", "x@-bad.com"),
            ("email", "x@a.com", "x@bad..com"),
            (
                "uri",
                "https://example.com/a%20b?q=1#f",
                "https://example.com/a b",
            ),
            ("uri", "mailto:a@b.co", "/relative/path"),
            ("uri", "urn:isbn:0451450523", "http://x/%zz"),
            (
                "uuid",
                "123e4567-e89b-12d3-a456-426614174000",
                "123e4567e89b12d3a456426614174000",
            ),
        ] {
            assert!(format_ok(f, ok), "{f} {ok}");
            assert!(!format_ok(f, bad), "{f} {bad}");
        }
        assert!(
            format_ok("ipv4", "not an ip"),
            "unknown formats are ignored"
        );
        assert!(format_ok("uri", "http://x/%41"));
    }

    #[test]
    fn nesting_is_never_accepted_unchecked() {
        // Three schemas per level: the `$ref`, the `anyOf`, and the `items`.
        let schema = serde_json::json!({
            "$ref": "#/$defs/node",
            "$defs": { "node": {
                "type": "object",
                "required": ["n"],
                "properties": {
                    "n": { "type": "integer", "minimum": 1 },
                    "in": { "type": "array", "items": {
                        "anyOf": [{ "$ref": "#/$defs/node" }, { "type": "null" }]
                    } }
                }
            } }
        });
        let nested = |n: i64, levels: usize| {
            (0..levels).fold(
                serde_json::json!({ "n": n }),
                |v, _| serde_json::json!({ "n": 1, "in": [v] }),
            )
        };
        for levels in [0, 11, 60, 127] {
            assert_eq!(validate_schema(&schema, &nested(1, levels)), Ok(()));
            assert!(validate_schema(&schema, &nested(0, levels)).is_err());
        }
        assert!(validate_schema(&schema, &nested(1, 128)).is_err());

        let items = (0..256).fold(serde_json::json!(1), |v, _| serde_json::json!([v]));
        let schema = serde_json::json!({ "items": { "$ref": "#" } });
        assert_eq!(validate_schema(&schema, &items), Ok(()));
        let issues = validate_schema(&schema, &serde_json::json!([items])).unwrap_err();
        assert!(issues.len() == 1 && issues[0].ends_with("[0]: nested too deeply"));
    }

    #[test]
    fn a_deep_value_of_a_type_with_variants_takes_no_time() {
        let variant = |kind: &str| {
            serde_json::json!({
                "type": "object",
                "properties": {
                    "all": { "type": "array", "items": { "$ref": "#" } },
                    "kind": { "const": kind }
                }
            })
        };
        let schema = serde_json::json!({ "oneOf": [variant("and"), variant("or")] });
        let nested = |kind: &str| {
            (0..60).fold(
                serde_json::json!({ "kind": kind }),
                |v, _| serde_json::json!({ "kind": "or", "all": [v] }),
            )
        };
        assert_eq!(validate_schema(&schema, &nested("and")), Ok(()));
        assert!(validate_schema(&schema, &nested("not")).is_err());
    }

    #[test]
    fn a_schema_that_refers_to_itself_ends() {
        for schema in [
            serde_json::json!({ "$ref": "#" }),
            serde_json::json!({ "allOf": [{ "$ref": "#" }, { "$ref": "#" }] }),
        ] {
            let issues = validate_schema(&schema, &Value::Null).unwrap_err();
            assert!(issues.iter().all(|i| i == "nested too deeply"));
        }
        // Following one twice for the same value is fine when they aren't in each other.
        let schema = serde_json::json!({
            "allOf": [{ "$ref": "#/$defs/n" }, { "$ref": "#/$defs/n" }],
            "$defs": { "n": { "type": "null" } }
        });
        assert_eq!(validate_schema(&schema, &Value::Null), Ok(()));
    }

    #[test]
    fn patterns_are_unanchored_and_bad_patterns_match_nothing() {
        assert!(pattern_ok("^[A-Z]+$", "AB"));
        assert!(!pattern_ok("^[A-Z]+$", "ab"));
        assert!(pattern_ok("b", "abc"));
        assert!(pattern_ok("^(?!x)[a-z]+$", "abc") && !pattern_ok("^(?!x)[a-z]+$", "xyz"));
        assert!(!pattern_ok("(", "("));
    }
}
