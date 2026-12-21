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

/// Rewrites platform output (JSON) into namespace `ns`, for actions that post to platform path `path`
/// (sections §8.2). It rewrites the values it is given in place: the platform's answer is read once. What isn't
/// shaped like the protocol's output is kept as it is, for `Node::from_json` and `Op::from_json` to refuse.
#[derive(Debug, Clone)]
pub struct Rewriter {
    ns: String,
    path: String,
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
}

impl Rewriter {
    /// A rewriter for namespace `ns` and platform path `path`.
    pub fn new(ns: impl Into<String>, path: impl Into<String>) -> Self {
        Rewriter {
            ns: ns.into(),
            path: path.into(),
        }
    }

    fn key(&self, k: &str) -> String {
        format!("{}/{k}", self.ns)
    }

    /// A string in the namespace; anything else kept.
    fn key_in_place(&self, v: &mut Value) {
        if let Value::String(s) = v {
            *s = self.key(s);
        }
    }

    /// A list of keys: each string in the namespace, anything else kept.
    fn keys(&self, v: &mut Value) {
        if let Value::Array(a) = v {
            a.iter_mut().for_each(|k| self.key_in_place(k));
        }
    }

    /// A Value: `$state` keys, recursively; `$literal` and `$env` untouched.
    pub fn value(&self, v: &mut Value) {
        match v {
            Value::Array(a) => a.iter_mut().for_each(|x| self.value(x)),
            Value::Object(m) => {
                if m.contains_key("$literal") || m.contains_key("$env") {
                    return;
                }
                if let Some(k @ Value::String(_)) = m.get_mut("$state") {
                    self.key_in_place(k);
                    return;
                }
                m.values_mut().for_each(|x| self.value(x));
            }
            _ => {}
        }
    }

    /// A state map: each key in the namespace, each value rewritten as a Value.
    fn values(&self, v: &mut Value) {
        if let Value::Object(m) = v {
            *m = std::mem::take(m)
                .into_iter()
                .map(|(k, mut x)| {
                    self.value(&mut x);
                    (self.key(&k), x)
                })
                .collect();
        }
    }

    /// A list of nodes, without what isn't one.
    fn nodes(&self, v: &mut Value) {
        if let Value::Array(a) = v {
            *a = std::mem::take(a)
                .into_iter()
                .filter_map(|n| self.node(n))
                .collect();
        }
    }

    /// A node: its id, props, `visible`, handlers, children, slots, and fallback; `$src` removed. `None` for
    /// anything that isn't a node (no string `type`): the platform's output is wire output, so a section
    /// reference (or a defer) in it would have the host render its own sections with the visitor's context.
    pub fn node(&self, mut n: Value) -> Option<Value> {
        let Value::Object(m) = &mut n else {
            return None;
        };
        if !m.get("type").is_some_and(Value::is_string) {
            return None;
        }
        m.remove("$src");
        let mut drop_fallback = false;
        for (k, v) in m.iter_mut() {
            match k.as_str() {
                "id" => self.key_in_place(v),
                "props" | "visible" => self.value(v),
                "on" => self.handlers(v),
                "children" => self.nodes(v),
                "slots" => {
                    if let Value::Object(slots) = v {
                        slots.values_mut().for_each(|l| self.nodes(l));
                    }
                }
                "fallback" => match self.node(v.take()) {
                    Some(f) => *v = f,
                    None => drop_fallback = true,
                },
                _ => {}
            }
        }
        if drop_fallback {
            m.remove("fallback");
        }
        Some(n)
    }

    fn handlers(&self, on: &mut Value) {
        if let Value::Object(m) = on {
            m.values_mut()
                .filter(|a| !a.is_null())
                .for_each(|a| self.action(a));
        }
    }

    /// An action: a `server` action's event, keys, and `sectionId` (the platform path, then `#` and its own
    /// `sectionId`), state keys, nested ops and actions, and Values.
    pub fn action(&self, a: &mut Value) {
        let Value::Object(m) = a else {
            return;
        };
        let kind = m.get("do").and_then(Value::as_str).map(str::to_owned);
        for (k, v) in m.iter_mut() {
            self.action_field(kind.as_deref(), k, v);
        }
        if kind.as_deref() == Some("server") {
            // `seal` asks the server that writes an action to seal it: on the wire it means nothing, and here it
            // would be the host's key.
            m.remove("seal");
            let sid = match m.get("sectionId") {
                Some(Value::String(s)) => format!("{}#{s}", self.path),
                _ => self.path.clone(),
            };
            m.insert("sectionId".into(), Value::String(sid));
        }
    }

    /// One field of an action of kind `kind`: names it holds are namespaced, ops and actions rewritten, the
    /// rest are Values.
    fn action_field(&self, kind: Option<&str>, k: &str, v: &mut Value) {
        match (kind, k) {
            (_, "do" | "once")
            | (
                Some("server"),
                "sealed" | "concurrency" | "concurrencyKey" | "debounce" | "sectionId",
            )
            | (Some("refresh"), "within") => {}
            (Some("server"), "event" | "pending") | (Some("toggleState"), "key") => {
                self.key_in_place(v)
            }
            (Some("server"), "send") | (Some("refresh"), "keep") => self.keys(v),
            (Some("server"), "optimistic") | (Some("apply"), "ops") => self.ops_in_place(v),
            (Some("server"), "onError") => self.action(v),
            (Some("setState"), "values") => self.values(v),
            (Some("sequence"), "actions") => {
                if let Value::Array(list) = v {
                    list.iter_mut().for_each(|x| self.action(x));
                }
            }
            _ => self.value(v),
        }
    }

    fn at(&self, at: &mut Value) {
        let Value::Object(m) = at else {
            return;
        };
        for side in ["before", "after"] {
            if let Some(Value::String(id)) = m.get(side) {
                let mut out = Map::new();
                out.insert(side.into(), Value::String(self.key(id)));
                *m = out;
                return;
            }
        }
    }

    /// One op; `None` for the ops the host owns (`meta`, `theme`, `root`) and for a `replace` whose node isn't
    /// one.
    pub fn op(&self, mut o: Value) -> Option<Value> {
        let Value::Object(m) = &mut o else {
            return Some(o);
        };
        let field = |m: &mut Map<String, Value>, k: &str, f: &dyn Fn(&mut Value)| {
            if let Some(v) = m.get_mut(k) {
                f(v);
            }
        };
        let key = |v: &mut Value| self.key_in_place(v);
        let kind = m.get("op").and_then(Value::as_str).map(str::to_owned);
        match kind.as_deref() {
            Some("meta" | "theme" | "root") => return None,
            Some("replace") => {
                field(m, "id", &key);
                let node = self.node(m.get_mut("node").map(Value::take)?)?;
                m.insert("node".into(), node);
            }
            Some("update") => {
                field(m, "id", &key);
                field(m, "props", &|v| self.value(v));
                field(m, "visible", &|v| self.value(v));
                field(m, "on", &|v| self.handlers(v));
            }
            Some("insert") => {
                field(m, "parent", &key);
                field(m, "at", &|v| self.at(v));
                if let Some(nodes @ Value::Array(_)) = m.get_mut("nodes") {
                    self.nodes(nodes);
                }
            }
            Some("remove") => field(m, "id", &key),
            Some("move") => {
                field(m, "id", &key);
                field(m, "parent", &key);
                field(m, "at", &|v| self.at(v));
            }
            Some("setState") => field(m, "values", &|v| self.values(v)),
            Some("run") => field(m, "action", &|v| self.action(v)),
            Some("subscribe" | "unsubscribe") => field(m, "channel", &key),
            _ => {}
        }
        Some(o)
    }

    /// A list of ops, without the ones the host owns.
    pub fn ops(&self, list: Vec<Value>) -> Vec<Value> {
        list.into_iter().filter_map(|o| self.op(o)).collect()
    }

    /// `ops` in a list, rewritten (anything but a list kept).
    fn ops_in_place(&self, v: &mut Value) {
        if let Value::Array(list) = v {
            *list = self.ops(std::mem::take(list));
        }
    }

    /// A document's parts the host keeps: its root, and its state and channels.
    pub fn document(&self, mut doc: Value) -> RewrittenDocument {
        let mut state = doc["state"].take();
        self.values(&mut state);
        let state = match state {
            Value::Object(m) => m,
            _ => Object::new(),
        };
        let channels = match &doc["channels"] {
            Value::Array(a) => a
                .iter()
                .filter_map(Value::as_str)
                .map(|c| self.key(c))
                .collect(),
            _ => Vec::new(),
        };
        RewrittenDocument {
            root: self.node(doc["root"].take()),
            state,
            channels,
        }
    }
}

// ── Platform paths (sections §8) ────────────────────────────────────────────

/// Whether `path` is a platform path (sections §8): it starts with a single `/`, holds no `#`, `\`, or control
/// character, and no segment of it (before any `?`, percent-decoded) is `.` or `..`, so the host's requests
/// never leave the platform's base URL. A path with an invalid percent escape isn't one.
pub fn is_platform_path(path: &str) -> bool {
    if !path.starts_with('/')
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

    /// What the platform answers loaded so far vary on, as dimension bits: their `Vary` and `private`, and
    /// `user` for a `no-store` answer, which is rendered per subscriber (sections §8.1).
    pub(crate) fn varies_bits(&self) -> u8 {
        let s = self.lock();
        let bits = s
            .varies
            .iter()
            .fold(0, |b, d| b | crate::expand::dimension_bit(*d));
        if s.no_store {
            bits | crate::expand::dimension_bit(Dimension::User)
        } else {
            bits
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
        if s.max_age.is_none() && !s.no_store {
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
        let cache = merged_cache(cache, s.no_store, s.max_age.unwrap_or(0));
        Some(crate::http::view_headers(
            varies.as_deref(),
            cache.as_deref(),
        ))
    }

    fn add(&self, state: Object, channels: Vec<String>) {
        let mut s = self.lock();
        for (k, v) in state {
            s.state.entry(k).or_insert(v);
        }
        for c in channels {
            if !s.channels.contains(&c) {
                s.channels.push(c);
            }
        }
    }

    /// Folds a platform answer's caching in: no more shareable than the platform's answer to the
    /// headers `sent`.
    fn note_caching(&self, headers: &HeaderMap, sent: &HeaderMap) {
        let cc = headers
            .get(CACHE_CONTROL)
            .and_then(|v| v.to_str().ok())
            .unwrap_or_default()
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
            for h in v.to_str().unwrap_or_default().split(',') {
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

/// The host's `Cache-Control` after its remote sections (sections §8.1): `no-store` if a platform answer was,
/// the view's own default when one must be revalidated every time, else each `max-age` and `s-maxage` capped.
fn merged_cache(cache: Option<&str>, no_store: bool, limit: u64) -> Option<String> {
    static AGE: std::sync::LazyLock<fancy_regex::Regex> = std::sync::LazyLock::new(|| {
        fancy_regex::Regex::new(r"(?i)\b(s-maxage|max-age)=(\d+)").expect("a valid regex")
    });
    if no_store {
        return Some("no-store".into());
    }
    let cache = cache?;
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
        let d = Rewriter::new(&*self.ns, at).document(doc);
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
        sink.note_caching(res.headers(), &sent);
        sink.add(d.state, d.channels);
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
    /// (sections §8.3). Errors are returned as the platform answered them, their ops rewritten, except a `401`:
    /// the platform refused the host's credentials, which is the host's failure (`502 remote_failed`), not the
    /// visitor's session.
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
        if status.is_redirection() {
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
        let ops = match answer["ops"].take() {
            Value::Array(list) => Some(rw.ops(list)),
            _ => None,
        };
        if status.is_success() {
            let ops = ops.ok_or_else(|| failed(format!("POST {path} answered without ops")))?;
            return ops
                .iter()
                .map(Op::from_json)
                .collect::<std::result::Result<_, _>>()
                .map_err(|e| failed(format!("POST {path} answered ops that don't parse: {e}")));
        }
        // The platform's error is answered as it is: ops of it that don't parse are left out.
        let ops: Vec<Op> = ops
            .iter()
            .flatten()
            .filter_map(|o| Op::from_json(o).ok())
            .collect();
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
            .with_status(status.as_u16())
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
        let (Value::String(channel), Value::Array(ops)) =
            (batch["channel"].take(), batch["ops"].take())
        else {
            return Err(invalid("a batch is { channel, ops, path? }"));
        };
        let channel = format!("{}/{channel}", self.ns);
        if !crate::stream::valid_channel(&channel) {
            return Err(invalid(&format!(
                "the channel {channel:?} is longer than 256 characters"
            )));
        }
        let path = batch["path"].as_str().unwrap_or("/");
        if !is_platform_path(path) {
            return Err(not_a_platform_path(path));
        }
        let ops = Rewriter::new(&*self.ns, path)
            .ops(ops)
            .iter()
            .map(Op::from_json)
            .collect::<std::result::Result<_, _>>()
            .map_err(|e| invalid(&format!("the batch's ops: {e}")))?;
        Ok((channel, ops))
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
    /// expanded once with a context that has no user, encoded for this app's own catalog version. Failures
    /// (here or at a host) are logged; the publish itself has already happened.
    pub(crate) fn forward_batch(&self, channel: String, ops: Vec<Op>, targets: Vec<ForwardTarget>) {
        let app = self.clone();
        tokio::spawn(async move { app.post_batch(&channel, ops, targets).await });
    }

    async fn post_batch(&self, channel: &str, ops: Vec<Op>, targets: Vec<ForwardTarget>) {
        let logger = self.inner.logger.clone();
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
                    label: Some(format!("forwarding a batch of \"{channel}\"").into()),
                    ..Default::default()
                })));
            let ops = crate::expand::expand_ops(ops, &ctx).await?;
            self.encoder(ctx.client_info(), false)
                .mode(crate::Mode::Production)
                .ops(&ops)
        }
        .await;
        let encoded = match encoded {
            Ok(e) => e,
            Err(e) => {
                logger.error(&format!("forwarding a batch of \"{channel}\" failed: {e}"));
                return;
            }
        };
        let posts = targets.into_iter().map(|t| {
            let path = t
                .path
                .as_ref()
                .map_or_else(|| "/".to_owned(), |p| p(channel));
            let body = format!(
                "{{\"channel\":{},\"ops\":{encoded},\"path\":{}}}",
                Value::from(channel),
                Value::from(path)
            );
            let logger = logger.clone();
            async move {
                let sig = sign_batch(body.as_bytes(), &t.kid, &t.secret, SystemTime::now());
                let req = http::Request::builder()
                    .method(Method::POST)
                    .uri(&*t.url)
                    .header(CONTENT_TYPE, "application/json")
                    .header("viewdat-signature", sig)
                    .body(Bytes::from(body));
                let res = match req {
                    Ok(req) => send(t.transport.as_ref(), t.timeout, req).await,
                    Err(e) => Err(failed(format!("{} isn't a URL: {e}", t.url))),
                };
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
        });
        futures::future::join_all(posts).await;
    }
}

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
            merged_cache(Some("public, max-age=300, s-maxage=600"), false, 60).as_deref(),
            Some("public, max-age=60, s-maxage=60")
        );
        assert_eq!(
            merged_cache(Some("max-age=30"), false, 60).as_deref(),
            Some("max-age=30")
        );
        assert_eq!(merged_cache(Some("max-age=300"), false, 0), None);
        assert_eq!(merged_cache(None, true, 60).as_deref(), Some("no-store"));
        assert_eq!(merged_cache(None, false, 60), None);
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
        // A directive with a value is still that directive; a no-store answer makes a channel render per user.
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
            crate::expand::dimension_bit(Dimension::User)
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
        assert_eq!(rw.node(json!({ "section": "host.secret" })), None);
        assert_eq!(
            rw.node(json!({
                "type": "A", "$src": {}, "fallback": { "defer": "d" },
                "children": [{ "section": "s" }, { "type": "B", "id": "b" }],
                "slots": { "x": [{ "defer": "d" }] }
            })),
            Some(json!({
                "type": "A", "children": [{ "type": "B", "id": "acme/b" }], "slots": { "x": [] }
            }))
        );
        assert_eq!(
            rw.op(json!({ "op": "replace", "id": "x", "node": { "section": "s" } })),
            None
        );
    }
}
