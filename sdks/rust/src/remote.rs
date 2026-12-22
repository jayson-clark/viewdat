//! Remote sections (sections §8): a view of another Viewdat server (the platform), loaded server to server and
//! shown as a section of this one (the host). The platform's ids, state keys, events, and channels are put in the
//! remote's namespace on the way out, and its events and channel batches are forwarded back.
//!
//! Requests go through a [`RemoteTransport`]. The default one is a `reqwest` client with the bundled webpki
//! roots, which don't include private CAs: to reach a server whose certificate a private CA issued, set
//! [`Remote::transport`] / [`ForwardTarget::transport`] to a client that trusts it.

use crate::app::{AppHandle, Dimension, ViewHeaders};
use crate::ctx::Ctx;
use crate::document::Document;
use crate::error::{Error, Result};
use crate::http::EventRequest;
use crate::node::Node;
use crate::ops::Op;
use crate::value::Object;
use bytes::Bytes;
use futures::FutureExt;
use futures::future::BoxFuture;
use http::header::{ACCEPT, CACHE_CONTROL, CONTENT_TYPE, VARY};
use http::{HeaderMap, HeaderName, HeaderValue, Method};
use serde_json::{Map, Value};
use std::collections::HashSet;
use std::future::Future;
use std::sync::{Arc, Mutex, MutexGuard};
use std::time::{Duration, SystemTime, UNIX_EPOCH};

/// A request to a platform or host takes at most this long by default.
const DEFAULT_TIMEOUT: Duration = Duration::from_secs(10);
/// A forwarded batch's signature is accepted within this many seconds of the host's clock (sections §8.4).
const SIGNATURE_WINDOW_S: u64 = 300;

/// Whether `ns` is a remote's namespace: `^[a-z][a-z0-9-]*$`.
fn valid_namespace(ns: &str) -> bool {
    let mut b = ns.bytes();
    b.next().is_some_and(|c| c.is_ascii_lowercase())
        && b.all(|c| c.is_ascii_lowercase() || c.is_ascii_digit() || c == b'-')
}

// ── Rewriting (sections §8.2) ───────────────────────────────────────────────

/// How far a document or an op may nest (its objects and lists): deeper ones would overflow a stack somewhere down
/// the line.
const MAX_DEPTH: usize = 120;

// What a platform's output may come to (sections §8.2). A client refuses a whole document or batch past its own limits
// (protocol §11), so these leave the host room for its part of the page. Those of nodes, bytes, and channels hold for
// all the remote sections of a response together.
const MAX_NODES: usize = 7500;
const MAX_BYTES: usize = 768 * 1024;
const MAX_TREE_DEPTH: usize = 48;
const MAX_OPS: usize = 1000;
/// Channels, and their length percent-encoded: a page has one stream, whose URL names the host's too.
const MAX_CHANNELS: usize = 50;
const MAX_CHANNEL_BYTES: usize = 4096;
/// In UTF-8 bytes. A platform path is copied into every action of its view.
const MAX_PATH: usize = 2048;

/// What a platform's output comes to.
#[derive(Debug, Clone, Copy, Default, PartialEq)]
struct Size {
    nodes: usize,
    bytes: usize,
}

impl Size {
    fn check(self) -> Result<()> {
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
fn check_channels<'a>(channels: impl Iterator<Item = &'a str>) -> Result<()> {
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
    /// What the path has added so far, so that a small answer can't be made into a huge one.
    added: std::sync::atomic::AtomicUsize,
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
    size: Size,
}

impl Rewriter {
    /// A rewriter for namespace `ns` and platform path `path`.
    pub fn new(ns: impl Into<String>, path: impl Into<String>) -> Self {
        Rewriter {
            ns: ns.into(),
            path: path.into(),
            added: Default::default(),
        }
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
            Value::Array(a) => a
                .into_iter()
                .map(f)
                .collect::<Result<_>>()
                .map(Value::Array),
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
            Value::Object(m) => m
                .into_iter()
                .map(|(k, x)| Ok((self.key(&k), self.value(x)?)))
                .collect(),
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
        fields(v, "props", |_, x| self.value(x))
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
                "slots" => fields(v, k, |_, list| self.nodes(list))?,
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
        fields(on, "on", |_, a| {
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
        let mut out = fields(a, "an action", |k, v| self.action_field(&kind, k, v))?;
        if kind == "server" {
            let sid = match &out["sectionId"] {
                Value::String(s) => format!("{}#{s}", self.path),
                _ => self.path.clone(),
            };
            out["sectionId"] = Value::String(sid);
            let added = self
                .added
                .fetch_add(self.path.len(), std::sync::atomic::Ordering::Relaxed);
            if added + self.path.len() > MAX_BYTES {
                return Err(too_large(format_args!("{MAX_BYTES} bytes")));
            }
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
                self.values(Value::Object(m))?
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

/// The members of an object that are named (props, handlers, slots, an action), each through `f`: a `$` key would make
/// it a reference.
fn fields(v: Value, what: &str, f: impl Fn(&str, Value) -> Result<Value>) -> Result<Value> {
    match v {
        Value::Object(mut m) if !m.keys().any(|k| k.starts_with('$')) => {
            for (k, x) in m.iter_mut() {
                *x = f(k, x.take())?;
            }
            Ok(Value::Object(m))
        }
        other => Err(malformed(what, &other)),
    }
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
fn check_batch(ops: &[Value]) -> Result<()> {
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

/// Whether `path` is a platform path (sections §8): it has at most 2,048 bytes, starts with a single `/`, holds no `#`, `\`, or control
/// character, and no segment of it (before any `?`, percent-decoded) is `.` or `..`, so the host's requests
/// never leave the platform's base URL. A path with an invalid percent escape isn't one.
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

fn not_a_platform_path(path: &str) -> Error {
    invalid(&format!("{path:?} isn't a platform path (sections §8)"))
}

fn invalid(message: &str) -> Error {
    Error::bad_request("invalid_request", message)
}

fn failed(message: impl Into<String>) -> Error {
    Error::new("remote_failed")
        .with_status(502)
        .with_message(message)
}

// ── What a request's remote sections add (sections §8.1) ────────────────────

/// Collected while sections render; merged into the response once they have.
#[derive(Default)]
pub(crate) struct Sink {
    state: Object,
    channels: Vec<String>,
    no_store: bool,
    /// The smallest `max-age` of the platform answers; 0 for `no-cache` or none. `None` until one was loaded.
    max_age: Option<u64>,
    varies: Vec<Dimension>,
    /// What the platform answers loaded so far come to.
    size: Size,
    /// The remote ids that sections of this response show, so one platform view can't collide with another.
    ids: HashSet<String>,
}

/// A request's sink, shared by every context made from the request's (cheap to clone). Only apps with remotes
/// make one.
#[derive(Clone, Default)]
pub(crate) struct SinkRef(Arc<Mutex<Sink>>);

impl SinkRef {
    fn lock(&self) -> MutexGuard<'_, Sink> {
        crate::util::lock(&self.0)
    }

    /// Takes the state and channels the sink holds, so each goes into the response once.
    fn take(&self) -> (Object, Vec<String>) {
        let mut s = self.lock();
        (
            std::mem::take(&mut s.state),
            std::mem::take(&mut s.channels),
        )
    }

    /// Appends what the sink holds to the ops of an event answer, a channel render, or a deferred part: its
    /// state, then its channels.
    pub(crate) fn push_ops(&self, ops: &mut Vec<Op>) {
        let (state, channels) = self.take();
        if !state.is_empty() {
            ops.push(Op::SetState { values: state });
        }
        ops.extend(
            channels
                .into_iter()
                .map(|channel| Op::Subscribe { channel }),
        );
    }

    /// What the platform answers loaded so far vary on, as dimension bits: their `Vary` and `private`. An answer for
    /// one visitor (`private` or `no-store`) is rendered per subscriber (sections §8.1), guests too: the platform may
    /// tell visitors apart that have no user here.
    pub(crate) fn varies_bits(&self) -> u8 {
        let s = self.lock();
        let bits = s
            .varies
            .iter()
            .fold(0, |b, d| b | crate::expand::dimension_bit(*d));
        let user = crate::expand::dimension_bit(Dimension::User);
        if s.no_store || bits & user != 0 {
            bits | user | crate::expand::GUEST_BIT
        } else {
            bits
        }
    }

    /// Takes `ids`, the remote ids one output shows, and returns the ones it took, to give back with
    /// [`release_ids`](SinkRef::release_ids) when it isn't shown after all. `check`, for a section: fails when the
    /// response shows one already.
    pub(crate) fn claim_ids(&self, ids: Vec<&str>, check: bool) -> Result<Vec<String>> {
        let mut own = HashSet::with_capacity(ids.len());
        let mut s = self.lock();
        for id in ids {
            let taken = s.ids.contains(id);
            if check && (taken || own.contains(id)) {
                return Err(failed(format!(
                    "another remote section of this response already has the id {id:?}"
                )));
            }
            if !taken {
                own.insert(id);
            }
        }
        let own: Vec<String> = own.into_iter().map(str::to_owned).collect();
        s.ids.extend(own.iter().cloned());
        Ok(own)
    }

    pub(crate) fn release_ids(&self, ids: Vec<String>) {
        let mut s = self.lock();
        for id in ids {
            s.ids.remove(&id);
        }
    }

    /// The response varies on `d`.
    fn vary(&self, d: Dimension) {
        let mut s = self.lock();
        if !s.varies.contains(&d) {
            s.varies.push(d);
        }
    }

    /// Merges the sink's state and channels into a document (the document's own keys win).
    pub(crate) fn merge_into(&self, doc: &mut Document) {
        let (mut state, channels) = self.take();
        if !state.is_empty() {
            state.extend(std::mem::take(&mut doc.state));
            doc.state = state;
        }
        for c in channels {
            if !doc.channels.contains(&c) {
                doc.channels.push(c);
            }
        }
    }

    /// A view's `Vary` and `Cache-Control` once its remote sections have rendered: no more shareable than what
    /// they loaded. `None` when no remote section loaded anything.
    pub(crate) fn headers(
        &self,
        varies: Option<&[Dimension]>,
        cache: Option<&str>,
    ) -> Option<ViewHeaders> {
        let s = self.lock();
        if s.max_age.is_none() && !s.no_store && s.varies.is_empty() {
            return None;
        }
        let varies = varies.map(|v| {
            let mut all = v.to_vec();
            for d in &s.varies {
                if !all.contains(d) {
                    all.push(*d);
                }
            }
            all
        });
        let cache = merged_cache(cache, s.no_store, s.max_age);
        Some(crate::http::view_headers(
            varies.as_deref(),
            cache.as_deref(),
        ))
    }

    /// Adds a view's state and channels. One that is too much for the response is refused before anything of it is
    /// kept, which leaves the page's other sections their room.
    fn add(&self, state: Object, channels: Vec<String>, size: Size) -> Result<()> {
        let mut s = self.lock();
        let size = Size {
            nodes: s.size.nodes + size.nodes,
            bytes: s.size.bytes + size.bytes,
        };
        size.check()?;
        let channels: Vec<String> = {
            // At most `MAX_CHANNELS` each.
            let new = channels.into_iter().filter(|c| !s.channels.contains(c));
            s.channels.iter().cloned().chain(new).collect()
        };
        check_channels(channels.iter().map(String::as_str))?;
        s.size = size;
        s.channels = channels;
        for (k, v) in state {
            s.state.entry(k).or_insert(v);
        }
        Ok(())
    }

    /// Folds a platform answer's caching in: no more shareable than the platform's answer to the
    /// headers `sent`.
    fn note_caching(&self, headers: &HeaderMap, sent: &HeaderMap) {
        // Repeated headers are one list (RFC 9110 §5.3).
        let cc = headers
            .get_all(CACHE_CONTROL)
            .iter()
            .map(|v| lossy(v))
            .collect::<Vec<_>>()
            .join(",")
            .to_ascii_lowercase();
        let directives: Vec<&str> = cc.split(',').map(str::trim).collect();
        // A directive's name, before any `=` (`private="set-cookie"` is `private`).
        let has = |name: &str| {
            directives
                .iter()
                .any(|d| d.split('=').next().is_some_and(|n| n.trim() == name))
        };
        let mut s = self.lock();
        if has("no-store") {
            s.no_store = true;
        }
        let mut dims = Vec::new();
        if has("private") {
            dims.push(Dimension::User);
        }
        let max_age = directives.iter().find_map(|d| {
            let n = d.strip_prefix("max-age=")?;
            let digits = &n[..n.bytes().take_while(u8::is_ascii_digit).count()];
            (!digits.is_empty()).then(|| digits.parse::<u64>().unwrap_or(u64::MAX))
        });
        let age = match max_age {
            Some(n) if !has("no-cache") => n,
            _ => 0,
        };
        s.max_age = Some(s.max_age.map_or(age, |m| m.min(age)));
        for v in headers.get_all(VARY) {
            for h in lossy(v).split(',') {
                let h = h.trim().to_ascii_lowercase();
                let d = match h.as_str() {
                    "viewdat-locale" => Dimension::Locale,
                    "viewdat-timezone" => Dimension::Timezone,
                    "viewdat-platform" => Dimension::Platform,
                    "viewdat-catalog" => Dimension::Catalog,
                    "authorization" | "cookie" => Dimension::User,
                    // Nothing the host could name covers it.
                    "*" => {
                        s.no_store = true;
                        continue;
                    }
                    // Every response of the host's varies on the protocol itself.
                    "viewdat-protocol" => continue,
                    name if sent.contains_key(name) => Dimension::User,
                    _ => continue,
                };
                dims.push(d);
            }
        }
        for d in dims {
            if !s.varies.contains(&d) {
                s.varies.push(d);
            }
        }
    }
}

/// A header's text. `HeaderValue::to_str` refuses one with a character outside ASCII, and with it what the rest says.
fn lossy(v: &HeaderValue) -> std::borrow::Cow<'_, str> {
    String::from_utf8_lossy(v.as_bytes())
}

/// The host's `Cache-Control` after its remote sections (sections §8.1): `no-store` if a platform answer was,
/// the view's own default when one must be revalidated every time, else each `max-age` and `s-maxage` capped.
fn merged_cache(cache: Option<&str>, no_store: bool, limit: Option<u64>) -> Option<String> {
    static AGE: std::sync::LazyLock<fancy_regex::Regex> = std::sync::LazyLock::new(|| {
        fancy_regex::Regex::new(r"(?i)\b(s-maxage|max-age)=(\d+)").expect("a valid regex")
    });
    if no_store {
        return Some("no-store".into());
    }
    let cache = cache?;
    // Without an answer (the visitor's app doesn't have the part), there is nothing to cap it by.
    let Some(limit) = limit else {
        return Some(cache.to_owned());
    };
    if limit == 0 {
        // The platform's answer is revalidated every time: so is the host's.
        return None;
    }
    Some(
        AGE.replace_all(cache, |c: &fancy_regex::Captures<'_, str>| {
            let n = c[2].parse::<u64>().unwrap_or(u64::MAX);
            format!("{}={}", &c[1], n.min(limit))
        })
        .into_owned(),
    )
}

// ── Transport ───────────────────────────────────────────────────────────────

/// How a [`Remote`] or a [`ForwardTarget`] sends its requests: an `http::Request<Bytes>` with an absolute URI,
/// answered with the complete response. Any `Fn(http::Request<Bytes>) -> impl Future<Output =
/// Result<http::Response<Bytes>, E>>` with `E: Display` is one, so tests can route requests to another app in
/// the same process. The default is a shared `reqwest` client (rustls) that follows no redirects and reads at
/// most 16 MiB of an answer. Its trust roots are the bundled webpki roots (the public CAs): a platform or host
/// whose certificate is issued by a private CA needs a transport of your own (a `reqwest::Client` with that root
/// added, for example).
pub trait RemoteTransport: Send + Sync + 'static {
    /// Sends the request; an `Err` is a failed request (no answer).
    fn send(
        &self,
        request: http::Request<Bytes>,
    ) -> BoxFuture<'static, std::result::Result<http::Response<Bytes>, String>>;
}

impl<F, Fut, E> RemoteTransport for F
where
    F: Fn(http::Request<Bytes>) -> Fut + Send + Sync + 'static,
    Fut: Future<Output = std::result::Result<http::Response<Bytes>, E>> + Send + 'static,
    E: std::fmt::Display,
{
    fn send(
        &self,
        request: http::Request<Bytes>,
    ) -> BoxFuture<'static, std::result::Result<http::Response<Bytes>, String>> {
        self(request).map(|r| r.map_err(|e| e.to_string())).boxed()
    }
}

/// The most a platform's (or host's) answer may hold: a longer one is `502 remote_failed`.
const MAX_ANSWER_BYTES: usize = 16 * 1024 * 1024;

/// The default transport: one `reqwest` client for the process. It follows no redirects (a `3xx` is answered
/// as it is, and is `502 remote_failed`: the visitor's token stays with the platform), and reads at most
/// 16 MiB of an answer.
struct Reqwest(reqwest::Client);

impl RemoteTransport for Reqwest {
    fn send(
        &self,
        request: http::Request<Bytes>,
    ) -> BoxFuture<'static, std::result::Result<http::Response<Bytes>, String>> {
        let client = self.0.clone();
        async move {
            let request = reqwest::Request::try_from(request).map_err(|e| e.to_string())?;
            let mut res = client.execute(request).await.map_err(|e| e.to_string())?;
            let too_long = || format!("the answer is longer than {MAX_ANSWER_BYTES} bytes");
            if res
                .content_length()
                .is_some_and(|n| n > MAX_ANSWER_BYTES as u64)
            {
                return Err(too_long());
            }
            let (status, headers) = (res.status(), std::mem::take(res.headers_mut()));
            let mut body = bytes::BytesMut::new();
            while let Some(chunk) = res.chunk().await.map_err(|e| e.to_string())? {
                if body.len() + chunk.len() > MAX_ANSWER_BYTES {
                    return Err(too_long());
                }
                body.extend_from_slice(&chunk);
            }
            let mut out = http::Response::new(body.freeze());
            *out.status_mut() = status;
            *out.headers_mut() = headers;
            Ok(out)
        }
        .boxed()
    }
}

fn default_transport() -> Arc<dyn RemoteTransport> {
    static CLIENT: std::sync::OnceLock<Arc<dyn RemoteTransport>> = std::sync::OnceLock::new();
    CLIENT
        .get_or_init(|| {
            let client = reqwest::Client::builder()
                .redirect(reqwest::redirect::Policy::none())
                .build()
                .expect("viewdat: the default remote transport's client");
            Arc::new(Reqwest(client))
        })
        .clone()
}

/// Sends `request` with `transport` (or the default) within `timeout`; a failure is `502 remote_failed`.
async fn send(
    transport: Option<&Arc<dyn RemoteTransport>>,
    timeout: Duration,
    request: http::Request<Bytes>,
) -> Result<http::Response<Bytes>> {
    let what = format!("{} {}", request.method(), request.uri());
    let transport = transport.cloned().unwrap_or_else(default_transport);
    match tokio::time::timeout(timeout, transport.send(request)).await {
        Err(_) => Err(failed(format!(
            "{what} failed: no answer within {} ms",
            timeout.as_millis()
        ))),
        Ok(Err(e)) => Err(failed(format!("{what} failed: {e}"))),
        Ok(Ok(res)) => Ok(res),
    }
}

fn header_name(name: &str) -> Result<HeaderName> {
    HeaderName::from_bytes(name.as_bytes())
        .map_err(|_| Error::internal(format!("remote: invalid header name {name:?}")))
}

fn header_value(value: &str) -> Result<HeaderValue> {
    HeaderValue::from_str(value)
        .map_err(|_| Error::internal("remote: a header value holds a character HTTP doesn't allow"))
}

// ── The remote ──────────────────────────────────────────────────────────────

type HeadersFn =
    Arc<dyn Fn(Ctx) -> BoxFuture<'static, Result<Vec<(String, String)>>> + Send + Sync>;

/// A platform: another Viewdat server whose views this app (the host) shows as remote sections (sections §8).
/// Register it with [`App::remote`](crate::App::remote), and show one of its views from a section's render with
/// [`view`](Remote::view). Its ids, state keys, events, and channels go under `ns/`; events named `ns/...` are
/// forwarded to it, and batches it signs are published on `ns/{channel}`. Cheap to clone.
///
/// ```no_run
/// # use viewdat::{App, Catalog, Ctx, Remote, SectionDef};
/// # fn f(catalog: Catalog) {
/// let acme = Remote::new("acme", "https://menu.acme.com/ui", "acme-menu")
///     .headers(|ctx: Ctx| async move { Ok(vec![("Authorization", "Bearer visitor-token")]) })
///     .publish_keys([("k1", "the-secret-the-platform-signs-with-0123456789")]);
/// let menu = acme.clone();
/// let app = App::new(catalog)
///     .remote(acme)
///     .section("menu", SectionDef::new(move |ctx: Ctx| {
///         let menu = menu.clone();
///         async move { menu.view(&ctx, "/menu/store-5").await }
///     }))
///     .build();
/// # let _ = app; }
/// ```
#[derive(Clone)]
#[must_use]
pub struct Remote {
    pub(crate) ns: Arc<str>,
    base_url: Arc<str>,
    part: Arc<str>,
    headers: Option<HeadersFn>,
    publish_keys: Arc<[(String, String)]>,
    timeout: Duration,
    transport: Option<Arc<dyn RemoteTransport>>,
}

impl std::fmt::Debug for Remote {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("Remote")
            .field("ns", &self.ns)
            .field("base_url", &self.base_url)
            .field("part", &self.part)
            .field("timeout", &self.timeout)
            .finish_non_exhaustive()
    }
}

impl Remote {
    /// A platform under namespace `ns` (`^[a-z][a-z0-9-]*$`, e.g. `acme`), at `base_url` (an http(s) URL, e.g.
    /// `https://menu.acme.com/ui`), whose catalog is part `part` of this app's catalog (catalog-format §4): the
    /// host sends the visitor's version of it.
    ///
    /// # Panics
    /// If the namespace or the URL is malformed.
    pub fn new(ns: &str, base_url: &str, part: &str) -> Self {
        assert!(
            valid_namespace(ns),
            "viewdat: remote \"{ns}\": a namespace is a lowercase name (a-z, 0-9, -)"
        );
        assert!(
            base_url.starts_with("http://") || base_url.starts_with("https://"),
            "viewdat: remote \"{ns}\": the base URL must be an http(s) URL"
        );
        Remote {
            ns: ns.into(),
            base_url: base_url.trim_end_matches('/').into(),
            part: part.into(),
            headers: None,
            publish_keys: Arc::new([]),
            timeout: DEFAULT_TIMEOUT,
            transport: None,
        }
    }

    /// Headers for every request to the platform, typically a short-lived token for the visitor, with the
    /// platform as its audience (sections §8.5). An error fails the request (a section's render, or the event).
    pub fn headers<F, Fut, I, K, V>(mut self, headers: F) -> Self
    where
        F: Fn(Ctx) -> Fut + Send + Sync + 'static,
        Fut: Future<Output = Result<I>> + Send + 'static,
        I: IntoIterator<Item = (K, V)>,
        K: Into<String>,
        V: Into<String>,
    {
        self.headers = Some(Arc::new(move |ctx| {
            headers(ctx)
                .map(|r| r.map(|i| i.into_iter().map(|(k, v)| (k.into(), v.into())).collect()))
                .boxed()
        }));
        self
    }

    /// The keys the platform signs forwarded channel batches with (sections §8.4), as `(kid, secret)` pairs: any
    /// of them is accepted. Without them, the publish endpoint refuses everything.
    pub fn publish_keys<K: Into<String>, S: Into<String>>(
        mut self,
        keys: impl IntoIterator<Item = (K, S)>,
    ) -> Self {
        self.publish_keys = keys
            .into_iter()
            .map(|(k, s)| (k.into(), s.into()))
            .collect();
        self
    }

    /// How long a request to the platform may take. Default 10 s.
    pub fn timeout(mut self, timeout: Duration) -> Self {
        self.timeout = timeout;
        self
    }

    /// The transport of requests to the platform (a proxy, another client, tests). Default: a `reqwest` client.
    pub fn transport(mut self, transport: impl RemoteTransport) -> Self {
        self.transport = Some(Arc::new(transport));
        self
    }

    /// Loads the platform view at `path` (a platform path: a single leading `/`, no `.` or `..` segment) and
    /// returns it as the section's output (sections §8.1), or `None` when there is nothing to show: the
    /// platform view is empty, or the visitor's app doesn't have the platform's catalog part. Its state and
    /// channels join the response, and its caching limits the response's. Fails with `502 remote_failed` when
    /// the platform doesn't answer with a document (the reference's `fallback` then applies), and with
    /// `500 internal` when the remote isn't registered with the context's app ([`App::remote`](crate::App::remote))
    /// or `path` isn't a platform path.
    pub async fn view(&self, ctx: &Ctx, path: &str) -> Result<Option<Node>> {
        let registered = ctx
            .inner
            .app
            .remotes
            .get(&*self.ns)
            .is_some_and(|r| Arc::ptr_eq(&r.ns, &self.ns));
        let (true, Some(sink)) = (registered, &ctx.remote) else {
            return Err(Error::internal(format!(
                "remote \"{}\" isn't registered with this app: pass it to App::remote",
                self.ns
            )));
        };
        if !is_platform_path(path) {
            return Err(Error::internal(format!(
                "remote \"{}\": {path:?} isn't a platform path (sections §8)",
                self.ns
            )));
        }
        let Some(mut headers) = self.request_headers(ctx).await? else {
            // Another version of the app may have the part.
            sink.vary(Dimension::Catalog);
            return Ok(None);
        };
        let sent = headers.clone();
        headers.insert(ACCEPT, HeaderValue::from_static(crate::http::CONTENT_TYPE));
        let res = self
            .request(Method::GET, path, headers, Bytes::new())
            .await?;
        // A failed answer (its fallback is used) leaves the host's caching alone.
        let status = res.status().as_u16();
        if status != 200 && status != 204 {
            return Err(failed(format!("GET {path} answered {status}")));
        }
        if status == 204 {
            sink.note_caching(res.headers(), &sent);
            return Ok(None);
        }
        let mut doc: Value = serde_json::from_slice(res.body())
            .map_err(|_| failed(format!("GET {path} answered something that isn't JSON")))?;
        let Some(fields) = doc.as_object_mut().filter(|m| m.contains_key("root")) else {
            return Err(failed(format!(
                "GET {path} answered something that isn't a document"
            )));
        };
        // Events post to the path the platform says the view is at, which must be a platform path too.
        let at = match fields.remove("path") {
            Some(Value::String(p)) => p,
            _ => path.to_owned(),
        };
        if !is_platform_path(&at) {
            return Err(failed(format!(
                "GET {path} answered a document whose path {at:?} isn't a platform path"
            )));
        }
        let empty = doc["root"].is_null();
        let d = Rewriter::new(&*self.ns, at).document(doc)?;
        let root = match d.root {
            Some(r) => Some(Node::from_json(&r).map_err(|e| {
                failed(format!(
                    "GET {path} answered a document whose root doesn't parse: {e}"
                ))
            })?),
            None if empty => None,
            None => {
                return Err(failed(format!(
                    "GET {path} answered a document whose root isn't a node"
                )));
            }
        };
        sink.add(d.state, d.channels, d.size)?;
        sink.note_caching(res.headers(), &sent);
        Ok(root)
    }

    /// The headers of every request to the platform, or `None` when the visitor's app doesn't have its part.
    async fn request_headers(&self, ctx: &Ctx) -> Result<Option<HeaderMap>> {
        let client = ctx.client_info();
        let Some(version) = ctx
            .inner
            .app
            .catalog
            .part_version(&self.part, Some(client.catalog_version))
        else {
            return Ok(None);
        };
        let mut h = HeaderMap::new();
        h.insert("viewdat-protocol", header_value(&client.protocol)?);
        h.insert(
            "viewdat-catalog",
            header_value(&format!("{}@{version}", self.part))?,
        );
        for (name, v) in [
            ("viewdat-platform", &client.platform),
            ("viewdat-app-version", &client.app_version),
            ("viewdat-locale", &client.locale),
            ("viewdat-timezone", &client.timezone),
        ] {
            if let Some(v) = v {
                h.insert(name, header_value(v)?);
            }
        }
        if let Some(hook) = &self.headers {
            // Unguarded: what the platform's answer varies on is added to the host's (sections §8.1).
            for (k, v) in hook(ctx.untracked()).await? {
                h.insert(header_name(&k)?, header_value(&v)?);
            }
        }
        Ok(Some(h))
    }

    async fn request(
        &self,
        method: Method,
        path: &str,
        headers: HeaderMap,
        body: Bytes,
    ) -> Result<http::Response<Bytes>> {
        let mut req = http::Request::builder()
            .method(method)
            .uri(format!("{}{path}", self.base_url))
            .body(body)
            .map_err(|e| failed(format!("{}{path} isn't a URL: {e}", self.base_url)))?;
        *req.headers_mut() = headers;
        send(self.transport.as_ref(), self.timeout, req).await
    }

    /// Forwards an event of this remote (`ns/event`) to the platform and answers with its ops, rewritten
    /// (sections §8.3). Errors are returned as the platform answered them, their ops rewritten, with a status that says
    /// nothing about the host itself ([`error_status`]). A `401` refuses the host's credentials, which is the host's
    /// failure (`502 remote_failed`).
    pub(crate) async fn forward(
        &self,
        ctx: &Ctx,
        req: &EventRequest,
        idempotency_key: Option<&str>,
    ) -> Result<Vec<Op>> {
        let at = split_section_id(req.section_id.as_deref())?;
        let Some(mut headers) = self.request_headers(ctx).await? else {
            return Err(Error::bad_request(
                "unknown_event",
                format!(
                    "event \"{}\": this app version doesn't have the catalog part \"{}\"",
                    req.event, self.part
                ),
            ));
        };
        let prefix = format!("{}/", self.ns);
        let state: Object = req
            .state
            .as_object()
            .into_iter()
            .flatten()
            .filter_map(|(k, v)| Some((k.strip_prefix(&prefix)?.to_owned(), v.clone())))
            .collect();
        let mut body = Map::new();
        body.insert(
            "event".into(),
            Value::from(req.event.strip_prefix(&prefix).unwrap_or(&req.event)),
        );
        body.insert("state".into(), Value::Object(state));
        match &req.sealed {
            Some(sealed) => {
                body.insert("sealed".into(), Value::from(sealed.as_str()));
            }
            // A request without args reads as `{}` here: the platform reads no args as `{}` too.
            None if req.args.as_object().is_some_and(|a| !a.is_empty()) => {
                body.insert("args".into(), req.args.clone());
            }
            None => {}
        }
        if let Some(sid) = &at.section_id {
            body.insert("sectionId".into(), Value::from(sid.as_str()));
        }
        headers.insert(ACCEPT, HeaderValue::from_static(crate::http::CONTENT_TYPE));
        headers.insert(CONTENT_TYPE, HeaderValue::from_static("application/json"));
        if let Some(k) = idempotency_key {
            headers.insert("viewdat-idempotency-key", header_value(k)?);
        }
        let body = Bytes::from(Value::Object(body).to_string());
        let res = self.request(Method::POST, &at.path, headers, body).await?;
        let status = res.status();
        let path = &at.path;
        if status.is_redirection() || status.is_informational() {
            return Err(failed(format!(
                "POST {path} answered a redirect ({}), which isn't followed",
                status.as_u16()
            )));
        }
        if status == http::StatusCode::UNAUTHORIZED {
            return Err(failed(format!(
                "POST {path}: the platform refused the host's credentials (401)"
            )));
        }
        let mut answer: Value = serde_json::from_slice(res.body()).map_err(|_| {
            failed(format!(
                "POST {path} ({}) answered something that isn't JSON",
                status.as_u16()
            ))
        })?;
        let rw = Rewriter::new(&*self.ns, path.as_str());
        let ops = match answer.get_mut("ops").map(Value::take) {
            Some(Value::Array(list)) => Some(list),
            _ => None,
        };
        if status.is_success() {
            let ops = ops.ok_or_else(|| failed(format!("POST {path} answered without ops")))?;
            return rw
                .batch(ops)?
                .iter()
                .map(Op::from_json)
                .collect::<std::result::Result<_, _>>()
                .map_err(|e| failed(format!("POST {path} answered ops that don't parse: {e}")));
        }
        // The platform's error is answered as it is: malformed ops of it are left out.
        let ops: Vec<Value> = ops
            .into_iter()
            .flatten()
            .take(MAX_OPS)
            .filter_map(|o| rw.op(o).ok()?)
            .collect();
        let ops: Vec<Op> = match check_batch(&ops) {
            Ok(()) => ops.iter().filter_map(|o| Op::from_json(o).ok()).collect(),
            Err(_) => Vec::new(),
        };
        let error = &answer["error"];
        let code = match &error["code"] {
            Value::String(c) => c.clone(),
            _ => format!("http_{}", status.as_u16()),
        };
        let message = match &error["message"] {
            Value::String(m) => m.clone(),
            _ => format!("the platform answered {}", status.as_u16()),
        };
        Err(Error::new(code)
            .with_status(error_status(status.as_u16()))
            .with_message(message)
            .with_ops(ops))
    }

    /// Checks a forwarded batch's signature and rewrites it (sections §8.4): the host's channel and ops to
    /// publish. `body` was read within the app's body limit.
    pub(crate) fn receive_batch(
        &self,
        signature: Option<&str>,
        body: &[u8],
    ) -> Result<(String, Vec<Op>)> {
        if !verify_signature(signature, body, &self.publish_keys, SystemTime::now()) {
            return Err(Error::new("invalid_signature")
                .with_status(401)
                .with_message(
                    "the batch isn't signed with a key of this remote, or the signature is too old",
                ));
        }
        let mut batch: Value =
            serde_json::from_slice(body).map_err(|_| invalid("the batch isn't JSON"))?;
        let mut take = |k: &str| batch.get_mut(k).map(Value::take).unwrap_or_default();
        let (Value::String(channel), Value::Array(ops)) = (take("channel"), take("ops")) else {
            return Err(invalid("a batch is { channel, ops, path? }"));
        };
        let channel = format!("{}/{channel}", self.ns);
        if !crate::stream::valid_channel(&channel) {
            return Err(invalid(&format!(
                "the channel {channel:?} is longer than 256 characters"
            )));
        }
        let path = match batch.get("path") {
            None => "/",
            Some(Value::String(p)) if is_platform_path(p) => p,
            Some(Value::String(p)) => return Err(not_a_platform_path(p)),
            Some(_) => return Err(invalid("a batch's path is a string")),
        };
        let ops = Rewriter::new(&*self.ns, path)
            .batch(ops)
            .map_err(|e| invalid(&format!("the batch's ops: {}", e.message())))?
            .iter()
            .map(Op::from_json)
            .collect::<std::result::Result<_, _>>()
            .map_err(|e| invalid(&format!("the batch's ops: {e}")))?;
        Ok((channel, ops))
    }
}

/// The status an event's error is answered with. Those about the event itself are the platform's; any other `4xx` is
/// `422`, since a client takes some of them to be about the host (`403` its session, `426` the app's version); the rest
/// is `502`.
fn error_status(status: u16) -> u16 {
    match status {
        400 | 404 | 409 | 422 | 429 | 503 => status,
        402..500 => 422,
        _ => 502,
    }
}

// ── Signatures (sections §8.4) ──────────────────────────────────────────────

fn unix_seconds(t: SystemTime) -> i64 {
    match t.duration_since(UNIX_EPOCH) {
        Ok(d) => d.as_secs() as i64,
        Err(e) => -(e.duration().as_secs() as i64),
    }
}

fn hmac_b64(secret: &str, t: i64, body: &[u8]) -> String {
    let mut input = format!("{t}.").into_bytes();
    input.extend_from_slice(body);
    let mut out = String::with_capacity(43);
    crate::util::b64_encode_into(&mut out, &crate::seal::mac(secret.as_bytes(), &input));
    out
}

/// `Viewdat-Signature` for a forwarded batch (sections §8.4): `t=<unix seconds>,k=<kid>,v1=<base64url
/// HMAC-SHA256 of "t.body">`, made at time `at`.
pub fn sign_batch(body: &[u8], kid: &str, secret: &str, at: SystemTime) -> String {
    let t = unix_seconds(at);
    format!("t={t},k={kid},v1={}", hmac_b64(secret, t, body))
}

/// Whether `header` (a `Viewdat-Signature`) signs `body` with one of `keys` (`(kid, secret)` pairs), made within
/// 300 seconds of `now` (sections §8.4).
pub fn verify_signature<K: AsRef<str>, S: AsRef<str>>(
    header: Option<&str>,
    body: &[u8],
    keys: &[(K, S)],
    now: SystemTime,
) -> bool {
    let Some(header) = header else {
        return false;
    };
    let (mut t, mut kid, mut v1) = (None, None, None);
    for part in header.split(',') {
        if let Some((k, v)) = part.trim().split_once('=') {
            match k {
                "t" => t = Some(v),
                "k" => kid = Some(v),
                "v1" => v1 = Some(v),
                _ => {}
            }
        }
    }
    let (Some(t), Some(kid), Some(v1)) = (t, kid, v1) else {
        return false;
    };
    let Ok(t) = t.parse::<i64>() else {
        return false;
    };
    let Some((_, secret)) = keys.iter().find(|(k, _)| k.as_ref() == kid) else {
        return false;
    };
    if unix_seconds(now).abs_diff(t) > SIGNATURE_WINDOW_S {
        return false;
    }
    let want = hmac_b64(secret.as_ref(), t, body);
    crate::seal::constant_time_eq(want.as_bytes(), v1.as_bytes())
}

// ── Forwarding a platform's batches (sections §8.4) ─────────────────────────

/// A forward target's platform path for a channel.
type PathFn = Arc<dyn Fn(&str) -> String + Send + Sync>;

/// A host that shows this app's views as remote sections: [`App::forward_publishes_to`](crate::App::forward_publishes_to)
/// posts each batch published on a channel it takes there, signed (sections §8.4).
///
/// ```
/// # use viewdat::ForwardTarget;
/// let shop = ForwardTarget::new("https://shop.example.com/ui/_viewdat/remote/acme/publish", "k1", "the-secret-0123456789abcdef0123456789")
///     .channels(["menu:*"])
///     .path(|channel: &str| format!("/menu/{}", &channel[5..]));
/// # let _ = shop;
/// ```
#[derive(Clone)]
#[must_use]
pub struct ForwardTarget {
    url: Arc<str>,
    kid: Arc<str>,
    secret: Arc<str>,
    channels: Option<Arc<[String]>>,
    path: Option<PathFn>,
    timeout: Duration,
    transport: Option<Arc<dyn RemoteTransport>>,
}

impl std::fmt::Debug for ForwardTarget {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("ForwardTarget")
            .field("url", &self.url)
            .field("kid", &self.kid)
            .field("channels", &self.channels)
            .finish_non_exhaustive()
    }
}

impl ForwardTarget {
    /// The host's publish endpoint (`{host base URL}/_viewdat/remote/{ns}/publish`), and the key to sign with
    /// (the host lists it in the remote's `publish_keys`).
    pub fn new(url: impl Into<String>, kid: impl Into<String>, secret: impl Into<String>) -> Self {
        ForwardTarget {
            url: url.into().into(),
            kid: kid.into().into(),
            secret: secret.into().into(),
            channels: None,
            path: None,
            timeout: DEFAULT_TIMEOUT,
            transport: None,
        }
    }

    /// Which channels to forward: names, or prefixes ending in `*`. Default: every channel.
    pub fn channels<S: Into<String>>(mut self, channels: impl IntoIterator<Item = S>) -> Self {
        self.channels = Some(channels.into_iter().map(Into::into).collect());
        self
    }

    /// The platform path actions in a forwarded batch of `channel` post to. Default: `/`.
    pub fn path(mut self, path: impl Fn(&str) -> String + Send + Sync + 'static) -> Self {
        self.path = Some(Arc::new(path));
        self
    }

    /// How long a post to the host may take. Default 10 s.
    pub fn timeout(mut self, timeout: Duration) -> Self {
        self.timeout = timeout;
        self
    }

    /// The transport of posts to the host (a proxy, another client, tests). Default: a `reqwest` client.
    pub fn transport(mut self, transport: impl RemoteTransport) -> Self {
        self.transport = Some(Arc::new(transport));
        self
    }

    /// Whether the target takes `channel`: listed by name, or by a prefix ending in `*`.
    pub(crate) fn takes(&self, channel: &str) -> bool {
        let Some(list) = &self.channels else {
            return true;
        };
        list.iter().any(|p| match p.strip_suffix('*') {
            Some(prefix) => channel.starts_with(prefix),
            None => p == channel,
        })
    }
}

impl AppHandle {
    /// The registered remote an event belongs to (`ns/event`).
    pub(crate) fn remote_of(&self, event: &str) -> Option<&Remote> {
        if self.inner.remotes.is_empty() {
            return None;
        }
        let (ns, _) = event.split_once('/')?;
        self.inner.remotes.get(ns)
    }

    /// The remote whose publish endpoint `path` is (`{base}/_viewdat/remote/{ns}/publish`).
    pub(crate) fn remote_publish_route(&self, path: &str) -> Option<&Remote> {
        if self.inner.remotes.is_empty() {
            return None;
        }
        let rel = self.rel_path(path).ok()?;
        let ns = rel
            .strip_prefix("/_viewdat/remote/")?
            .strip_suffix("/publish")?;
        self.inner.remotes.get(ns)
    }

    /// The targets of a batch published on `channel`.
    pub(crate) fn forward_targets(&self, channel: &str) -> Vec<ForwardTarget> {
        self.inner
            .forward_publishes
            .iter()
            .filter(|t| t.takes(channel))
            .cloned()
            .collect()
    }

    /// Posts a published batch, signed, to each host that shows this app's views as remote sections (sections
    /// §8.4), in a task of its own: hosts that are slow to answer mustn't hold up `publish`. The batch is
    /// expanded once with a context that has no user, encoded for this app's own catalog version. A host gets a
    /// channel's batches one at a time, in the order they were published; the time a batch waits counts toward its
    /// timeout. Failures (here or at a host) are logged; the publish itself has already happened.
    pub(crate) fn forward_batch(&self, channel: String, ops: Vec<Op>, targets: Vec<ForwardTarget>) {
        let published = tokio::time::Instant::now();
        let (app, channel): (_, Arc<str>) = (self.clone(), channel.into());
        let encoded = {
            let (app, channel) = (app.clone(), channel.clone());
            async move { app.encode_forward(&channel, ops).await }
                .boxed()
                .shared()
        };
        for t in targets {
            let key = (t.url.to_string(), channel.to_string());
            // Closed (by dropping `done`) once this batch was posted: the next one waits for it.
            let (done, posted) = tokio::sync::watch::channel(());
            let before = crate::util::lock(&app.inner.forwards).insert(key.clone(), posted);
            let (app, channel, encoded) = (app.clone(), channel.clone(), encoded.clone());
            tokio::spawn(async move {
                if let Some(mut before) = before {
                    while before.changed().await.is_ok() {}
                }
                if let Some(ops) = encoded.await {
                    let left = t.timeout.saturating_sub(published.elapsed());
                    app.post_batch(&channel, &ops, &t, left).await;
                }
                let mut forwards = crate::util::lock(&app.inner.forwards);
                if forwards
                    .get(&key)
                    .is_some_and(|last| last.same_channel(&done.subscribe()))
                {
                    forwards.remove(&key);
                }
            });
        }
    }

    /// A batch's ops as every host gets them; `None` (logged) when they don't render.
    async fn encode_forward(&self, channel: &str, ops: Vec<Op>) -> Option<Arc<str>> {
        let encoded = async {
            let base = &self.inner.base_path;
            let parts = http::Request::builder()
                .uri(format!("{base}/"))
                .body(())
                .map_err(|e| Error::internal(e.to_string()))?
                .into_parts()
                .0;
            let client =
                crate::client::ParsedClient::from_headers(&HeaderMap::new(), &self.inner.catalog)?;
            let ctx = self
                .ctx_of(parts, "/".into(), Vec::new(), client, None)
                .with_env(Some(Arc::new(crate::expand::Env {
                    lenient: true,
                    no_sealing: true,
                    unclaimed: false,
                    label: Some(format!("forwarding a batch of \"{channel}\"").into()),
                    ..Default::default()
                })));
            let ops = crate::expand::expand_ops(ops, &ctx).await?;
            self.encoder(ctx.client_info(), false)
                .mode(crate::Mode::Production)
                .ops(&ops)
        }
        .await;
        match encoded {
            Ok(e) => Some(e.into()),
            Err(e) => {
                self.inner
                    .logger
                    .error(&format!("forwarding a batch of \"{channel}\" failed: {e}"));
                None
            }
        }
    }

    /// Posts an encoded batch to one host within `left`.
    async fn post_batch(&self, channel: &str, ops: &str, t: &ForwardTarget, left: Duration) {
        let path = t
            .path
            .as_ref()
            .map_or_else(|| "/".to_owned(), |p| p(channel));
        let body = format!(
            "{{\"channel\":{},\"ops\":{ops},\"path\":{}}}",
            Value::from(channel),
            Value::from(path)
        );
        let sig = sign_batch(body.as_bytes(), &t.kid, &t.secret, SystemTime::now());
        let req = http::Request::builder()
            .method(Method::POST)
            .uri(&*t.url)
            .header(CONTENT_TYPE, "application/json")
            .header("viewdat-signature", sig)
            .body(Bytes::from(body));
        let res = match req {
            _ if left.is_zero() => Err(failed(
                "it waited too long behind the channel's earlier batches",
            )),
            Ok(req) => send(t.transport.as_ref(), left, req).await,
            Err(e) => Err(failed(format!("{} isn't a URL: {e}", t.url))),
        };
        let logger = &self.inner.logger;
        match res {
            Ok(r) if r.status().is_success() => {}
            Ok(r) => logger.error(&format!(
                "forwarding a batch of \"{channel}\" to {}: {}",
                t.url,
                r.status().as_u16()
            )),
            Err(e) => logger.error(&format!(
                "forwarding a batch of \"{channel}\" to {} failed: {}",
                t.url,
                e.message()
            )),
        }
    }
}

/// The last forward of each host and channel, while it runs.
pub(crate) type Forwards =
    std::collections::HashMap<(String, String), tokio::sync::watch::Receiver<()>>;

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn signs_and_verifies_batches() {
        let key = [("k1", "remote-test-secret-0123456789abcdef0123456789")];
        let at = UNIX_EPOCH + Duration::from_secs(1_766_000_000);
        let later = at + Duration::from_secs(100);
        let sig = sign_batch(b"{}", key[0].0, key[0].1, at);
        assert!(sig.starts_with("t=1766000000,k=k1,v1="));
        assert!(verify_signature(Some(&sig), b"{}", &key, later));
        assert!(!verify_signature(Some(&sig), b"{ }", &key, later));
        assert!(!verify_signature(
            Some(&sig),
            b"{}",
            &[("k2", key[0].1)],
            later
        ));
        assert!(!verify_signature(
            Some(&sig),
            b"{}",
            &key,
            at + Duration::from_secs(301)
        ));
        assert!(!verify_signature(None, b"{}", &key, later));
        // A time as far from now as an i64 goes is refused, not an overflow.
        for t in [i64::MIN, i64::MAX] {
            let header = format!("t={t},k=k1,v1=AAAA");
            assert!(!verify_signature(Some(&header), b"{}", &key, later));
        }
    }

    #[test]
    fn caps_the_cache_by_the_platforms() {
        assert_eq!(
            merged_cache(Some("public, max-age=300, s-maxage=600"), false, Some(60)).as_deref(),
            Some("public, max-age=60, s-maxage=60")
        );
        assert_eq!(
            merged_cache(Some("max-age=30"), false, Some(60)).as_deref(),
            Some("max-age=30")
        );
        assert_eq!(merged_cache(Some("max-age=300"), false, Some(0)), None);
        assert_eq!(
            merged_cache(None, true, Some(60)).as_deref(),
            Some("no-store")
        );
        assert_eq!(merged_cache(None, false, Some(60)), None);
    }

    #[test]
    fn notes_the_platforms_caching() {
        let sink = SinkRef::default();
        let mut h = HeaderMap::new();
        h.insert(
            CACHE_CONTROL,
            HeaderValue::from_static("private, max-age=60"),
        );
        h.insert(
            VARY,
            HeaderValue::from_static("Viewdat-Locale, Authorization, Accept"),
        );
        sink.note_caching(&h, &HeaderMap::new());
        {
            let s = sink.lock();
            assert_eq!(s.max_age, Some(60));
            assert_eq!(s.varies, vec![Dimension::User, Dimension::Locale]);
        }
        // A directive with a value is still that directive; a no-store answer makes a channel render per subscriber.
        let sink = SinkRef::default();
        let mut h = HeaderMap::new();
        h.insert(
            CACHE_CONTROL,
            HeaderValue::from_static("private=\"set-cookie\", max-age=60"),
        );
        sink.note_caching(&h, &HeaderMap::new());
        assert_eq!(sink.lock().varies, vec![Dimension::User]);
        let sink = SinkRef::default();
        h.insert(CACHE_CONTROL, HeaderValue::from_static("no-store"));
        sink.note_caching(&h, &HeaderMap::new());
        assert_eq!(
            sink.varies_bits(),
            crate::expand::dimension_bit(Dimension::User) | crate::expand::GUEST_BIT
        );
    }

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
