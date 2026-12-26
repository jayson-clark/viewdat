//! Rewriting a platform's output into its remote's namespace (sections §8.2), the limits on it, and platform paths.

use super::failed;
use crate::error::{Error, Result};
use crate::util::quoted;
use crate::value::Object;
use serde_json::{Map, Value};
use std::collections::HashSet;

/// How far a document or an op may nest (its objects and lists): deeper ones would overflow a stack somewhere down
/// the line.
const MAX_DEPTH: usize = 120;

// What a platform's output may come to (sections §8.2). A client refuses a whole document or batch past its own limits
// (protocol §11), so these leave the host room for its part of the page. Those of nodes, bytes, and channels hold for
// all the remote sections of a response together.
const MAX_NODES: usize = 7500;
const MAX_BYTES: usize = 768 * 1024;
/// The least a member of an object takes: its quotes, colon, value, and a comma.
const MEMBER: usize = 5;
const MAX_TREE_DEPTH: usize = 32;
pub(super) const MAX_OPS: usize = 1000;
/// Channels, and their length percent-encoded: a page has one stream, whose URL names the host's too.
const MAX_CHANNELS: usize = 50;
const MAX_CHANNEL_BYTES: usize = 4096;
/// In UTF-8 bytes. A platform path is copied into every action of its view.
const MAX_PATH: usize = 2048;

/// What a platform's output comes to.
#[derive(Debug, Clone, Copy, Default, PartialEq)]
pub(super) struct Size {
    pub(super) nodes: usize,
    pub(super) bytes: usize,
}

impl Size {
    pub(super) fn check(self) -> Result<()> {
        if self.nodes > MAX_NODES {
            return Err(too_large(format_args!("{MAX_NODES} nodes")));
        }
        if self.bytes > MAX_BYTES {
            return Err(too_large(format_args!("{MAX_BYTES} bytes")));
        }
        Ok(())
    }
}

fn too_large(limit: std::fmt::Arguments<'_>) -> Error {
    failed(format!("the platform's output has more than {limit}"))
}

/// Refuses more channels than remote sections may add to a page's stream. `channels` are distinct.
pub(super) fn check_channels<'a>(channels: impl Iterator<Item = &'a str>) -> Result<()> {
    let (mut count, mut bytes) = (0, 0);
    for c in channels {
        count += 1;
        // Percent-encoded as a client puts it in the stream's URL (`encodeURIComponent`).
        bytes += c
            .bytes()
            .map(|b| match b {
                b if b.is_ascii_alphanumeric() || b"-_.!~*'()".contains(&b) => 1,
                _ => 3,
            })
            .sum::<usize>();
    }
    if count > MAX_CHANNELS {
        return Err(too_large(format_args!("{MAX_CHANNELS} channels")));
    }
    if bytes > MAX_CHANNEL_BYTES {
        return Err(too_large(format_args!(
            "{MAX_CHANNEL_BYTES} bytes of channel names"
        )));
    }
    Ok(())
}

/// How long `v` is as JSON.
fn json_len(v: &impl serde::Serialize) -> usize {
    struct Count(usize);
    impl std::io::Write for Count {
        fn write(&mut self, b: &[u8]) -> std::io::Result<usize> {
            self.0 += b.len();
            Ok(b.len())
        }
        fn flush(&mut self) -> std::io::Result<()> {
            Ok(())
        }
    }
    let mut n = Count(0);
    // Counting can't fail, and a JSON value has string keys only.
    let _ = serde_json::to_writer(&mut n, v);
    n.0
}

/// The ops an `optimistic` preview may hold (protocol §7.3.2).
const OPTIMISTIC: [&str; 7] = [
    "replace", "update", "insert", "remove", "move", "root", "setState",
];

/// Rewrites platform output (JSON) into namespace `ns`, for actions that post to platform path `path`
/// (sections §8.2). Output that isn't shaped as the protocol says is refused with `502 remote_failed`, never kept
/// as it came.
#[derive(Debug)]
pub struct Rewriter {
    ns: String,
    path: String,
    /// The least the output so far comes to, so that the walk stops soon after a limit: a huge answer mustn't hold up
    /// a worker, nor a small one be made into a huge one (every action gets the path).
    spent: std::sync::atomic::AtomicUsize,
}

/// The parts of a platform document the host keeps (sections §8.1): its root, state, and channels, rewritten.
#[derive(Debug, Clone, PartialEq)]
pub struct RewrittenDocument {
    /// The root: `None` for an empty view, or a root that isn't a node.
    pub root: Option<Value>,
    /// The state, its keys in the namespace.
    pub state: Object,
    /// The channels, in the namespace.
    pub channels: Vec<String>,
    pub(super) size: Size,
}

impl Rewriter {
    /// A rewriter for namespace `ns` and platform path `path`.
    pub fn new(ns: impl Into<String>, path: impl Into<String>) -> Self {
        Rewriter {
            ns: ns.into(),
            path: path.into(),
            spent: Default::default(),
        }
    }

    /// Counts `bytes` more of output, and fails past the limit.
    pub(super) fn spend(&self, bytes: usize) -> Result<()> {
        let before = self
            .spent
            .fetch_add(bytes, std::sync::atomic::Ordering::Relaxed);
        if before + bytes > MAX_BYTES {
            return Err(too_large(format_args!("{MAX_BYTES} bytes")));
        }
        Ok(())
    }

    fn key(&self, k: &str) -> String {
        format!("{}/{k}", self.ns)
    }

    /// The platform's name for something of its own (an id, a key, an event, a channel), in the namespace.
    fn name(&self, v: Value, what: &str) -> Result<Value> {
        match v {
            Value::String(s) => Ok(Value::String(self.key(&s))),
            other => Err(malformed(what, &other)),
        }
    }

    fn keys(&self, v: Value, what: &str) -> Result<Value> {
        self.each(v, what, |k| self.name(k, what))
    }

    /// A list, each of its items through `f`. Anything else is refused.
    fn each(&self, v: Value, what: &str, f: impl Fn(Value) -> Result<Value>) -> Result<Value> {
        match v {
            Value::Array(a) => {
                self.spend(2 * a.len())?; // an item is a character and a comma at least
                a.into_iter()
                    .map(f)
                    .collect::<Result<_>>()
                    .map(Value::Array)
            }
            other => Err(malformed(what, &other)),
        }
    }

    /// The members of an object that are named (props, handlers, slots, an action), each through `f`: a `$` key would
    /// make it a reference.
    fn fields(
        &self,
        v: Value,
        what: &str,
        f: impl Fn(&str, Value) -> Result<Value>,
    ) -> Result<Value> {
        match v {
            Value::Object(mut m) if !m.keys().any(|k| k.starts_with('$')) => {
                self.spend(MEMBER * m.len())?;
                for (k, x) in m.iter_mut() {
                    *x = f(k, x.take())?;
                }
                Ok(Value::Object(m))
            }
            other => Err(malformed(what, &other)),
        }
    }

    /// A Value. Every `$state` in it is put in the namespace, and everything a component could dispatch (an object
    /// with a `do`) is rewritten as the action it is. Both inside `$literal` too: a client resolves an action held in
    /// a prop when it renders and again when it is dispatched, so a literal's content may still be read as a
    /// reference.
    pub fn value(&self, v: Value) -> Result<Value> {
        self.walk(v, false, true)
    }

    /// `literal`: inside a `$literal`, where other `$` keys are data. `actions`: whether an object with a `do` is an
    /// action.
    fn walk(&self, v: Value, literal: bool, actions: bool) -> Result<Value> {
        let mut m = match v {
            Value::Array(_) => return self.each(v, "", |x| self.walk(x, literal, actions)),
            Value::Object(m) => m,
            other => return Ok(other),
        };
        self.spend(1 + MEMBER * m.len())?;
        let reference = !literal && m.keys().any(|k| k.starts_with('$'));
        if reference {
            if !is_reference(&m) {
                return Err(malformed("a reference", &Value::Object(m)));
            }
            if let Some(l) = m.get_mut("$literal") {
                *l = self.walk(l.take(), true, actions)?;
                return Ok(Value::Object(m));
            }
        }
        if actions {
            match m.get("do") {
                Some(Value::String(_)) => return self.action(Value::Object(m)),
                // It could resolve to a string, and make this an action nobody rewrote.
                Some(Value::Object(_) | Value::Array(_)) => {
                    return Err(malformed("an action", &Value::Object(m)));
                }
                _ => {}
            }
        }
        for (k, x) in m.iter_mut() {
            *x = match k.as_str() {
                "$state" => self.name(x.take(), k)?,
                // Compared with, never resolved.
                "eq" if reference => continue,
                _ => self.walk(x.take(), literal, actions)?,
            };
        }
        Ok(Value::Object(m))
    }

    /// A state map: each key in the namespace, each value rewritten as a Value.
    fn values(&self, v: Value) -> Result<Object> {
        match v {
            Value::Object(m) => {
                self.spend(MEMBER * m.len())?;
                m.into_iter()
                    .map(|(k, x)| Ok((self.key(&k), self.value(x)?)))
                    .collect()
            }
            other => Err(malformed("values", &other)),
        }
    }

    /// A list of nodes, without what isn't one.
    fn nodes(&self, v: Value) -> Result<Value> {
        match v {
            Value::Array(a) => a
                .into_iter()
                .filter_map(|n| self.node(n).transpose())
                .collect::<Result<_>>()
                .map(Value::Array),
            other => Err(malformed("a list of nodes", &other)),
        }
    }

    fn props(&self, v: Value) -> Result<Value> {
        self.fields(v, "props", |_, x| self.value(x))
    }

    /// A node: its id, props, `visible`, handlers, children, slots, and fallback; only these fields are kept. `None`
    /// for anything that isn't a node (no string `type`): the platform's output is wire output, so a section
    /// reference (or a defer) in it would have the host render its own sections with the visitor's context.
    pub fn node(&self, n: Value) -> Result<Option<Value>> {
        let Value::Object(mut m) = n else {
            return Ok(None);
        };
        if !m.get("type").is_some_and(Value::is_string) {
            return Ok(None);
        }
        self.spend(r#"{"type":""}"#.len())?;
        let mut out = Map::new();
        for k in [
            "type", "id", "props", "visible", "on", "children", "slots", "fallback",
        ] {
            let Some(v) = m.remove(k) else { continue };
            let v = match k {
                "type" => v,
                "id" => self.name(v, k)?,
                "props" => self.props(v)?,
                "visible" => self.value(v)?,
                "on" => self.handlers(v, false)?,
                "children" => self.nodes(v)?,
                "slots" => self.fields(v, k, |_, list| self.nodes(list))?,
                _ => match self.node(v)? {
                    Some(f) => f,
                    None => continue,
                },
            };
            out.insert(k.into(), v);
        }
        Ok(Some(Value::Object(out)))
    }

    /// `cleared`: whether `null` is allowed, which removes a handler in an `update`.
    fn handlers(&self, on: Value, cleared: bool) -> Result<Value> {
        self.fields(on, "on", |_, a| {
            if cleared && a.is_null() {
                Ok(a)
            } else {
                self.action(a)
            }
        })
    }

    /// An action: a `server` action's event, keys, and `sectionId` (the platform path, then `#` and its own
    /// `sectionId`), state keys, nested ops and actions, and Values.
    pub fn action(&self, mut a: Value) -> Result<Value> {
        let Some(kind) = a.get("do").and_then(Value::as_str).map(str::to_owned) else {
            return Err(malformed("an action", &a));
        };
        if let Some(k) = required(&kind).filter(|k| a.get(k).is_none()) {
            return Err(malformed(&format!("a {kind} action without {k}"), &a));
        }
        if kind == "server"
            && let Value::Object(m) = &mut a
        {
            // `seal` asks the server that writes an action to seal it: on the wire it means nothing, and here it
            // would be the host's key.
            m.remove("seal");
        }
        let mut out = self.fields(a, "an action", |k, v| self.action_field(&kind, k, v))?;
        if kind == "server" {
            let sid = match &out["sectionId"] {
                Value::String(s) => format!("{}#{s}", self.path),
                _ => self.path.clone(),
            };
            out["sectionId"] = Value::String(sid);
            self.spend(self.path.len())?;
        }
        Ok(out)
    }

    /// One field of an action of kind `kind`: names it holds are namespaced, ops and actions rewritten, the rest are
    /// Values. What is kept as it is must have its plain type: a reference there would be resolved with the props
    /// around it.
    fn action_field(&self, kind: &str, k: &str, v: Value) -> Result<Value> {
        match (kind, k) {
            (_, "do") => Ok(v),
            (_, "once") => typed(v, Value::is_boolean, k),
            ("server", "event" | "pending") | ("toggleState", "key") => self.name(v, k),
            ("server", "send") if v.is_string() => Ok(v),
            ("server", "send") | ("refresh", "keep") => self.keys(v, k),
            // They go back to the platform as they are: data, never dispatched.
            ("server", "args") => self.walk(v, false, false),
            ("server", "optimistic") => {
                let allowed = |o: &Value| {
                    o.get("op")
                        .and_then(Value::as_str)
                        .is_some_and(|op| OPTIMISTIC.contains(&op))
                };
                if let Some(o) = v.as_array().into_iter().flatten().find(|o| !allowed(o)) {
                    return Err(malformed("an optimistic op", o));
                }
                self.op_list(v, k)
            }
            ("server", "onError") => self.action(v),
            ("server", "sealed" | "concurrency" | "concurrencyKey" | "sectionId") => {
                typed(v, Value::is_string, k)
            }
            ("server", "debounce") | ("refresh", "within") => typed(v, Value::is_number, k),
            ("setState", "values") => self.values(v).map(Value::Object),
            ("apply", "ops") => self.op_list(v, k),
            ("sequence", "actions") => self.each(v, k, |x| self.action(x)),
            _ => self.value(v),
        }
    }

    fn at(&self, at: Value) -> Result<Value> {
        if matches!(at.as_str(), Some("start" | "end")) {
            return Ok(at);
        }
        for side in ["before", "after"] {
            if let Some(Value::String(id)) = at.get(side) {
                let mut out = Map::new();
                out.insert(side.into(), Value::String(self.key(id)));
                return Ok(Value::Object(out));
            }
        }
        Err(malformed("at", &at))
    }

    /// One op; `None` for the ops the host owns (`meta`, `theme`, `root`) and for a `replace` whose node isn't one.
    /// Only the op's own fields are kept: anything else in it (a `do`, say) was never rewritten.
    pub fn op(&self, o: Value) -> Result<Option<Value>> {
        check_depth(&o, "an op", MAX_DEPTH)?;
        let own: &[&str] = match o.get("op").and_then(Value::as_str) {
            Some("meta" | "theme" | "root") => return Ok(None),
            Some("replace") => &["id", "node", "ifExists", "animate"],
            Some("update") => &["id", "props", "visible", "on", "ifExists", "animate"],
            Some("insert") => &["parent", "nodes", "slot", "at", "ifExists", "animate"],
            Some("remove") => &["id", "ifExists", "animate"],
            Some("move") => &["id", "parent", "slot", "at", "ifExists", "animate"],
            Some("setState") => &["values"],
            Some("run") => &["action"],
            Some("subscribe" | "unsubscribe") => &["channel"],
            _ => return Err(malformed("an op", &o)),
        };
        let Value::Object(mut m) = o else {
            return Ok(None); // it has an `op`, so it is an object
        };
        self.spend(r#"{"op":""}"#.len())?;
        let mut out = Map::new();
        for &k in own {
            let v = match (k, m.remove(k)) {
                // The fields an op can't do without: a missing one is refused as `null` is.
                ("id" | "parent" | "channel" | "node" | "nodes" | "values" | "action", v) => {
                    v.unwrap_or_default()
                }
                (_, Some(v)) => v,
                (_, None) => continue,
            };
            let v = match k {
                "id" | "parent" => self.name(v, k)?,
                "channel" => Value::String(self.channel(v)?),
                "node" => match self.node(v)? {
                    Some(n) => n,
                    None => return Ok(None),
                },
                "nodes" => self.nodes(v)?,
                "props" => self.props(v)?,
                "on" => self.handlers(v, true)?,
                "values" => Value::Object(self.values(v)?),
                "action" => {
                    let a = self.action(v)?;
                    if sends_event(&a) {
                        return Err(malformed("a run op with a server action", &a));
                    }
                    a
                }
                "slot" => typed(v, Value::is_string, k)?,
                "at" => self.at(v)?,
                "ifExists" => typed(v, Value::is_boolean, k)?,
                _ => self.value(v)?,
            };
            out.insert(k.into(), v);
        }
        out.insert("op".into(), m["op"].take());
        Ok(Some(Value::Object(out)))
    }

    /// A list of ops, without the ones the host owns.
    pub fn ops(&self, list: Vec<Value>) -> Result<Vec<Value>> {
        list.into_iter()
            .filter_map(|o| self.op(o).transpose())
            .collect()
    }

    /// The ops of an answer or a batch, within the limits of one.
    pub fn batch(&self, list: Vec<Value>) -> Result<Vec<Value>> {
        if list.len() > MAX_OPS {
            return Err(too_large(format_args!("{MAX_OPS} ops")));
        }
        let ops = self.ops(list)?;
        check_batch(&ops)?;
        Ok(ops)
    }

    /// A channel's name: one the page's stream can't ask for would stop the host's channels too.
    fn channel(&self, v: Value) -> Result<String> {
        match v.as_str() {
            Some(s) if !s.is_empty() => {
                let c = self.key(s);
                if crate::stream::valid_channel(&c) {
                    return Ok(c);
                }
            }
            _ => {}
        }
        Err(malformed("a channel", &v))
    }

    fn op_list(&self, v: Value, what: &str) -> Result<Value> {
        match v {
            Value::Array(list) => self.ops(list).map(Value::Array),
            other => Err(malformed(what, &other)),
        }
    }

    /// A document's parts the host keeps: its root, and its state and channels. What a client would refuse the whole
    /// page for is refused here: a duplicate id, a reference in `state`, or too much of anything.
    pub fn document(&self, mut doc: Value) -> Result<RewrittenDocument> {
        check_depth(&doc, "a document", MAX_DEPTH)?;
        let mut take = |k: &str| doc.get_mut(k).map(Value::take).unwrap_or_default();
        let state = match take("state") {
            Value::Object(m) => {
                m.values().try_for_each(check_plain)?;
                let state = self.values(Value::Object(m))?;
                // Also as the client will read it: putting a key in the namespace can make a literal an ordinary object.
                state.values().try_for_each(check_plain)?;
                state
            }
            _ => Object::new(),
        };
        let root = self.node(take("root"))?;
        let mut channels = Vec::new();
        match doc.get_mut("channels").map(Value::take) {
            Some(Value::Array(a)) => {
                let mut seen = HashSet::new();
                for c in a {
                    let c = self.channel(c)?;
                    if seen.insert(c.clone()) {
                        channels.push(c);
                        if channels.len() > MAX_CHANNELS {
                            break; // refused below
                        }
                    }
                }
            }
            Some(other) => return Err(malformed("channels", &other)),
            None => {}
        }
        check_channels(channels.iter().map(String::as_str))?;
        let mut size = Size::default();
        if let Some(root) = &root {
            measure(root, &mut size, Some(&mut HashSet::new()), 1)?;
        }
        // As the other SDKs count it: `{"root":...,"state":...,"channels":...}`.
        size.bytes = r#"{"root":,"state":,"channels":}"#.len()
            + json_len(&root)
            + json_len(&state)
            + json_len(&channels);
        size.check()?;
        Ok(RewrittenDocument {
            root,
            state,
            channels,
            size,
        })
    }
}

/// The field an action of each built-in kind can't do without.
fn required(kind: &str) -> Option<&'static str> {
    Some(match kind {
        "server" => "event",
        "setState" => "values",
        "toggleState" => "key",
        "navigate" => "to",
        "openUrl" => "url",
        "apply" => "ops",
        "sequence" => "actions",
        _ => return None,
    })
}

/// Whether `m`, an object with a `$` key, is a reference or a literal as protocol §4 defines them.
fn is_reference(m: &Object) -> bool {
    let (kind, others): (&str, &[&str]) = if m.contains_key("$literal") {
        ("$literal", &[])
    } else if m.contains_key("$state") {
        ("$state", &["eq", "not"])
    } else {
        ("$env", &["eq", "not", "min"])
    };
    (kind == "$literal" || m.get(kind).is_some_and(Value::is_string))
        && m.keys().all(|k| k == kind || others.contains(&k.as_str()))
}

fn typed(v: Value, is: fn(&Value) -> bool, what: &str) -> Result<Value> {
    if is(&v) {
        Ok(v)
    } else {
        Err(malformed(what, &v))
    }
}

/// Whether running `a` sends an event: a `server` action, or a sequence with one in it (protocol §6.9).
fn sends_event(a: &Value) -> bool {
    match a.get("do").and_then(Value::as_str) {
        Some("server") => true,
        Some("sequence") => a["actions"]
            .as_array()
            .is_some_and(|l| l.iter().any(sends_event)),
        _ => false,
    }
}

fn check_depth(v: &Value, what: &str, left: usize) -> Result<()> {
    let mut items: Box<dyn Iterator<Item = &Value>> = match v {
        Value::Array(a) => Box::new(a.iter()),
        Value::Object(m) => Box::new(m.values()),
        _ => return Ok(()),
    };
    if left == 0 {
        return Err(failed(format!(
            "the platform's output is malformed ({what} nested more than {MAX_DEPTH} deep)"
        )));
    }
    items.try_for_each(|x| check_depth(x, what, left - 1))
}

/// Refuses a reference in a document's `state`, which is plain JSON (protocol §5).
fn check_plain(v: &Value) -> Result<()> {
    match v {
        Value::Array(a) => a.iter().try_for_each(check_plain),
        Value::Object(m) if m.contains_key("$literal") => Ok(()),
        Value::Object(m) if m.contains_key("$state") || m.contains_key("$env") => {
            Err(malformed("a reference in state", v))
        }
        Value::Object(m) => m.values().try_for_each(check_plain),
        _ => Ok(()),
    }
}

/// Counts the nodes of `n` into `size`. With `ids`, one used twice is refused (protocol §3.2).
fn measure<'a>(
    n: &'a Value,
    size: &mut Size,
    mut ids: Option<&mut HashSet<&'a str>>,
    depth: usize,
) -> Result<()> {
    if depth > MAX_TREE_DEPTH {
        return Err(too_large(format_args!("{MAX_TREE_DEPTH} levels of nodes")));
    }
    size.nodes += 1;
    if let (Some(ids), Some(id)) = (ids.as_deref_mut(), n["id"].as_str())
        && !ids.insert(id)
    {
        return Err(malformed("a duplicate id", &n["id"]));
    }
    let slots = n["slots"].as_object().into_iter().flat_map(Object::values);
    for list in std::iter::once(&n["children"]).chain(slots) {
        for c in list.as_array().into_iter().flatten() {
            measure(c, size, ids.as_deref_mut(), depth + 1)?;
        }
    }
    if n["fallback"].is_object() {
        measure(&n["fallback"], size, ids, depth + 1)?;
    }
    Ok(())
}

/// Refuses rewritten ops past the limits of an answer or a batch.
pub(super) fn check_batch(ops: &[Value]) -> Result<()> {
    let mut size = Size {
        nodes: 0,
        bytes: json_len(&ops),
    };
    let mut channels = HashSet::new();
    for o in ops {
        if o["op"] == "subscribe" {
            channels.extend(o["channel"].as_str());
        }
        let nodes = o["nodes"].as_array().into_iter().flatten();
        for n in nodes.chain(o.get("node")) {
            measure(n, &mut size, None, 1)?;
        }
    }
    check_channels(channels.into_iter())?;
    size.check()
}

fn malformed(what: &str, got: &Value) -> Error {
    let got: String = got.to_string().chars().take(200).collect();
    failed(format!(
        "the platform's output is malformed ({what}): {got}"
    ))
}

// ── Platform paths (sections §8) ────────────────────────────────────────────

/// Whether `path` is a platform path (sections §8): it has at most 2,048 bytes, starts with a single `/`, holds no
/// `#`, `\`, or control character, and no segment of it (before any `?`, percent-decoded) is `.` or `..`, so the
/// host's requests never leave the platform's base URL. A path with an invalid percent escape isn't one.
pub fn is_platform_path(path: &str) -> bool {
    if path.len() > MAX_PATH
        || !path.starts_with('/')
        || path.starts_with("//")
        || path
            .chars()
            .any(|c| c == '\\' || c == '#' || c <= '\u{1f}' || c == '\u{7f}')
    {
        return false;
    }
    let before = path.split_once('?').map_or(path, |(p, _)| p);
    let Some(decoded) = crate::util::percent_decode_strict(before) else {
        return false;
    };
    !decoded.split(['/', '\\']).any(|s| s == "." || s == "..")
}

/// A forwarded event's `sectionId`, split (sections §8.3): the platform path, and the platform's own sectionId.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Envelope {
    /// The platform path the event is posted to.
    pub path: String,
    /// The platform's own `sectionId`, after `#`.
    pub section_id: Option<String>,
}

/// Splits the `sectionId` of a forwarded event into the platform path and the platform's own sectionId
/// (sections §8.3); `400 invalid_request` without one, or when the path isn't a platform path.
pub fn split_section_id(section_id: Option<&str>) -> Result<Envelope> {
    let Some(sid) = section_id else {
        return Err(invalid(
            "a remote event carries its platform path in sectionId, and this one has none",
        ));
    };
    let (path, own) = match sid.split_once('#') {
        Some((p, s)) => (p, Some(s.to_owned())),
        None => (sid, None),
    };
    if !is_platform_path(path) {
        return Err(not_a_platform_path(path));
    }
    Ok(Envelope {
        path: path.to_owned(),
        section_id: own,
    })
}

pub(super) fn not_a_platform_path(path: &str) -> Error {
    invalid(&format!(
        "{} isn't a platform path (sections §8)",
        quoted(path)
    ))
}

pub(super) fn invalid(message: &str) -> Error {
    Error::bad_request("invalid_request", message)
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn tells_platform_paths() {
        for ok in ["/", "/menu/5", "/a?b=../c", "/a/...", "/a/.b", "/a%20b"] {
            assert!(is_platform_path(ok), "{ok}");
        }
        for bad in [
            "",
            "menu",
            "//x",
            "/a\\b",
            "/a#b",
            "/a\u{7f}",
            "/..",
            "/a/./b",
            "/a/%2e%2E/b",
            "/a/%2F..%2Fb",
            "/a/.%2e",
            "/%zz",
            "/%ff",
            "/a/..?x",
        ] {
            assert!(!is_platform_path(bad), "{bad}");
        }
    }

    #[test]
    fn stops_soon_after_a_limit_in_a_huge_output() {
        let many = |item: Value| Value::Array(vec![item; 300_000]);
        for root in [
            json!({ "type": "A", "props": { "x": many(json!({})) } }),
            json!({ "type": "A", "children": many(json!({ "type": "A", "visible": true })) }),
            json!({ "type": "A", "on": { "x": {
                "do": "sequence", "actions": many(json!({ "do": "back" }))
            } } }),
        ] {
            let rw = Rewriter::new("acme", "/p");
            let e = rw.document(json!({ "root": root })).unwrap_err();
            assert!(e.message().ends_with("more than 786432 bytes"), "{e}");
            let spent = rw.spent.into_inner();
            assert!(spent < MAX_BYTES + 100, "{spent}");
        }
    }

    #[test]
    fn drops_what_isnt_a_node() {
        let rw = Rewriter::new("acme", "/m");
        assert_eq!(rw.node(json!({ "section": "host.secret" })).unwrap(), None);
        assert_eq!(
            rw.node(json!({
                "type": "A", "$src": {}, "fallback": { "defer": "d" },
                "children": [{ "section": "s" }, { "type": "B", "id": "b" }],
                "slots": { "x": [{ "defer": "d" }] }
            }))
            .unwrap(),
            Some(json!({
                "type": "A", "children": [{ "type": "B", "id": "acme/b" }], "slots": { "x": [] }
            }))
        );
        assert_eq!(
            rw.op(json!({ "op": "replace", "id": "x", "node": { "section": "s" } }))
                .unwrap(),
            None
        );
    }
}
