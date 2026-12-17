//! Remote sections (sections §8): a view of another Viewdat server (the platform), loaded server to server and
//! shown as a section of this one (the host). The platform's ids, state keys, events, and channels are put in the
//! remote's namespace on the way out, and its events and channel batches are forwarded back.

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
const SIGNATURE_WINDOW_S: i64 = 300;

/// Whether `ns` is a remote's namespace: `^[a-z][a-z0-9-]*$`.
fn valid_namespace(ns: &str) -> bool {
    let mut b = ns.bytes();
    b.next().is_some_and(|c| c.is_ascii_lowercase())
        && b.all(|c| c.is_ascii_lowercase() || c.is_ascii_digit() || c == b'-')
}

// ── Rewriting (sections §8.2) ───────────────────────────────────────────────

/// Rewrites platform output (JSON) into namespace `ns`, for actions that post to platform path `path`
/// (sections §8.2).
#[derive(Debug, Clone)]
pub struct Rewriter {
    ns: String,
    path: String,
}

/// The parts of a platform document the host keeps (sections §8.1): its root, state, and channels, rewritten.
#[derive(Debug, Clone, PartialEq)]
pub struct RewrittenDocument {
    /// The root, `None` for an empty view.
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

    /// A list of keys: each string in the namespace, anything else kept.
    fn keys(&self, v: &Value) -> Value {
        match v {
            Value::Array(a) => Value::Array(
                a.iter()
                    .map(|k| match k {
                        Value::String(s) => Value::String(self.key(s)),
                        other => other.clone(),
                    })
                    .collect(),
            ),
            other => other.clone(),
        }
    }

    /// A Value: `$state` keys, recursively; `$literal` and `$env` untouched.
    pub fn value(&self, v: &Value) -> Value {
        match v {
            Value::Array(a) => Value::Array(a.iter().map(|x| self.value(x)).collect()),
            Value::Object(m) => {
                if m.contains_key("$literal") || m.contains_key("$env") {
                    return v.clone();
                }
                if let Some(Value::String(k)) = m.get("$state") {
                    let mut out = m.clone();
                    out.insert("$state".into(), Value::String(self.key(k)));
                    return Value::Object(out);
                }
                Value::Object(m.iter().map(|(k, x)| (k.clone(), self.value(x))).collect())
            }
            other => other.clone(),
        }
    }

    /// A state map: each key in the namespace, each value rewritten as a Value.
    fn values(&self, v: &Value) -> Value {
        match v {
            Value::Object(m) => Value::Object(
                m.iter()
                    .map(|(k, x)| (self.key(k), self.value(x)))
                    .collect(),
            ),
            other => other.clone(),
        }
    }

    fn list(&self, v: &Value) -> Value {
        match v {
            Value::Array(a) => Value::Array(a.iter().map(|n| self.node(n)).collect()),
            other => other.clone(),
        }
    }

    /// A node: its id, props, `visible`, handlers, children, slots, and fallback; `$src` removed.
    pub fn node(&self, n: &Value) -> Value {
        let Value::Object(m) = n else {
            return n.clone();
        };
        let mut out = Map::new();
        for (k, v) in m {
            let x = match (k.as_str(), v) {
                ("$src", _) => continue,
                ("id", Value::String(id)) => Value::String(self.key(id)),
                ("props" | "visible", _) => self.value(v),
                ("on", _) => self.handlers(v),
                ("children", _) => self.list(v),
                ("slots", Value::Object(slots)) => Value::Object(
                    slots
                        .iter()
                        .map(|(name, l)| (name.clone(), self.list(l)))
                        .collect(),
                ),
                ("fallback", _) => self.node(v),
                _ => v.clone(),
            };
            out.insert(k.clone(), x);
        }
        Value::Object(out)
    }

    fn handlers(&self, on: &Value) -> Value {
        match on {
            Value::Object(m) => Value::Object(
                m.iter()
                    .map(|(e, a)| {
                        let a = if a.is_null() {
                            Value::Null
                        } else {
                            self.action(a)
                        };
                        (e.clone(), a)
                    })
                    .collect(),
            ),
            other => other.clone(),
        }
    }

    /// An action: a `server` action's event, keys, and `sectionId` (the platform path, then `#` and its own
    /// `sectionId`), state keys, nested ops and actions, and Values.
    pub fn action(&self, a: &Value) -> Value {
        let Value::Object(m) = a else {
            return a.clone();
        };
        let mut out: Map<String, Value> = m
            .iter()
            .map(|(k, v)| {
                let v = if k == "do" { v.clone() } else { self.value(v) };
                (k.clone(), v)
            })
            .collect();
        let raw = |out: &mut Map<String, Value>, k: &str| {
            if let Some(v) = m.get(k) {
                out.insert(k.to_owned(), v.clone());
            }
        };
        match m.get("do").and_then(Value::as_str) {
            Some("server") => {
                if let Some(Value::String(e)) = m.get("event") {
                    out.insert("event".into(), Value::String(self.key(e)));
                }
                if let Some(send) = m.get("send") {
                    out.insert("send".into(), self.keys(send));
                }
                if let Some(Value::String(p)) = m.get("pending") {
                    out.insert("pending".into(), Value::String(self.key(p)));
                }
                let sid = match m.get("sectionId") {
                    Some(Value::String(s)) => format!("{}#{s}", self.path),
                    _ => self.path.clone(),
                };
                out.insert("sectionId".into(), Value::String(sid));
                if let Some(Value::Array(o)) = m.get("optimistic") {
                    out.insert("optimistic".into(), Value::Array(self.ops(o)));
                }
                if let Some(e) = m.get("onError") {
                    out.insert("onError".into(), self.action(e));
                }
                for k in [
                    "sealed",
                    "concurrency",
                    "concurrencyKey",
                    "debounce",
                    "once",
                ] {
                    raw(&mut out, k);
                }
            }
            Some("setState") => {
                if let Some(v) = m.get("values") {
                    out.insert("values".into(), self.values(v));
                }
            }
            Some("toggleState") => {
                if let Some(Value::String(k)) = m.get("key") {
                    out.insert("key".into(), Value::String(self.key(k)));
                }
            }
            Some("refresh") => {
                if let Some(keep @ Value::Array(_)) = m.get("keep") {
                    out.insert("keep".into(), self.keys(keep));
                }
                raw(&mut out, "within");
            }
            Some("apply") => {
                if let Some(Value::Array(o)) = m.get("ops") {
                    out.insert("ops".into(), Value::Array(self.ops(o)));
                }
            }
            Some("sequence") => {
                if let Some(Value::Array(list)) = m.get("actions") {
                    out.insert(
                        "actions".into(),
                        Value::Array(list.iter().map(|x| self.action(x)).collect()),
                    );
                }
            }
            _ => {}
        }
        raw(&mut out, "once");
        Value::Object(out)
    }

    fn at(&self, at: &Value) -> Value {
        let Value::Object(m) = at else {
            return at.clone();
        };
        for side in ["before", "after"] {
            if let Some(Value::String(id)) = m.get(side) {
                let mut out = Map::new();
                out.insert(side.into(), Value::String(self.key(id)));
                return Value::Object(out);
            }
        }
        at.clone()
    }

    /// One op; `None` for the ops the host owns (`meta`, `theme`, `root`).
    pub fn op(&self, o: &Value) -> Option<Value> {
        let Value::Object(m) = o else {
            return Some(o.clone());
        };
        let mut out = m.clone();
        let id = |out: &mut Map<String, Value>, k: &str| {
            if let Some(Value::String(s)) = m.get(k) {
                out.insert(k.to_owned(), Value::String(self.key(s)));
            }
        };
        match m.get("op").and_then(Value::as_str) {
            Some("meta" | "theme" | "root") => return None,
            Some("replace") => {
                id(&mut out, "id");
                if let Some(n) = m.get("node") {
                    out.insert("node".into(), self.node(n));
                }
            }
            Some("update") => {
                id(&mut out, "id");
                for k in ["props", "visible"] {
                    if let Some(v) = m.get(k) {
                        out.insert(k.into(), self.value(v));
                    }
                }
                if let Some(on) = m.get("on") {
                    out.insert("on".into(), self.handlers(on));
                }
            }
            Some("insert") => {
                id(&mut out, "parent");
                if let Some(at) = m.get("at") {
                    out.insert("at".into(), self.at(at));
                }
                if let Some(Value::Array(nodes)) = m.get("nodes") {
                    out.insert(
                        "nodes".into(),
                        Value::Array(nodes.iter().map(|n| self.node(n)).collect()),
                    );
                }
            }
            Some("remove") => id(&mut out, "id"),
            Some("move") => {
                id(&mut out, "id");
                id(&mut out, "parent");
                if let Some(at) = m.get("at") {
                    out.insert("at".into(), self.at(at));
                }
            }
            Some("setState") => {
                if let Some(v) = m.get("values") {
                    out.insert("values".into(), self.values(v));
                }
            }
            Some("run") => {
                if let Some(a) = m.get("action") {
                    out.insert("action".into(), self.action(a));
                }
            }
            Some("subscribe" | "unsubscribe") => id(&mut out, "channel"),
            _ => {}
        }
        Some(Value::Object(out))
    }

    /// A list of ops, without the ones the host owns.
    pub fn ops(&self, list: &[Value]) -> Vec<Value> {
        list.iter().filter_map(|o| self.op(o)).collect()
    }

    /// A document's parts the host keeps: its root, and its state and channels.
    pub fn document(&self, doc: &Value) -> RewrittenDocument {
        let state = match self.values(&doc["state"]) {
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
        let root = match &doc["root"] {
            Value::Null => None,
            r => Some(self.node(r)),
        };
        RewrittenDocument {
            root,
            state,
            channels,
        }
    }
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
/// (sections §8.3); `400 invalid_request` without one, or when the path doesn't start with a single `/` or holds
/// `\` or a control character.
pub fn parse_envelope(section_id: Option<&str>) -> Result<Envelope> {
    let Some(sid) = section_id else {
        return Err(invalid(
            "a remote event carries its platform path in sectionId, and this one has none",
        ));
    };
    let (path, own) = match sid.split_once('#') {
        Some((p, s)) => (p, Some(s.to_owned())),
        None => (sid, None),
    };
    if !path.starts_with('/')
        || path.starts_with("//")
        || path
            .chars()
            .any(|c| c == '\\' || c == '#' || c <= '\u{1f}' || c == '\u{7f}')
    {
        return Err(invalid(
            "a remote event's platform path must start with a single \"/\" and hold no \"#\", \"\\\", or control characters",
        ));
    }
    Ok(Envelope {
        path: path.to_owned(),
        section_id: own,
    })
}

fn invalid(message: &str) -> Error {
    Error::bad_request("invalid_request", message)
}

fn failed(message: impl Into<String>) -> Error {
    Error::new("remote_failed")
        .with_status(502)
        .with_message(message)
}

fn parse_ops(list: Vec<Value>) -> std::result::Result<Vec<Op>, crate::ParseError> {
    list.iter().map(Op::from_json).collect()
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
    /// The state keys and channels already in the response (`s:key`, `c:channel`), so each is sent once.
    sent: HashSet<String>,
}

/// A request's sink, shared by every context made from the request's (cheap to clone).
#[derive(Clone, Default)]
pub(crate) struct SinkRef(Arc<Mutex<Sink>>);

impl SinkRef {
    fn lock(&self) -> MutexGuard<'_, Sink> {
        crate::util::lock(&self.0)
    }

    /// The state and channels not yet in the response, marked as sent.
    fn drain(&self) -> (Object, Vec<String>) {
        let mut s = self.lock();
        let s = &mut *s;
        let mut state = Object::new();
        for (k, v) in &s.state {
            if s.sent.insert(format!("s:{k}")) {
                state.insert(k.clone(), v.clone());
            }
        }
        let channels: Vec<String> = s
            .channels
            .iter()
            .filter(|c| !s.sent.contains(&format!("c:{c}")))
            .cloned()
            .collect();
        for c in &channels {
            s.sent.insert(format!("c:{c}"));
        }
        (state, channels)
    }

    /// The ops the sink adds after an event answer, a channel render, or a deferred part: state, then channels.
    pub(crate) fn ops(&self) -> Vec<Op> {
        let (state, channels) = self.drain();
        let mut out = Vec::with_capacity(channels.len() + 1);
        if !state.is_empty() {
            out.push(Op::SetState { values: state });
        }
        out.extend(
            channels
                .into_iter()
                .map(|channel| Op::Subscribe { channel }),
        );
        out
    }

    /// Merges the sink's state and channels into a document (the document's own keys win).
    pub(crate) fn merge_into(&self, doc: &mut Document) {
        let (mut state, channels) = self.drain();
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

    /// Folds a platform answer's caching in: no more shareable than the platform's answer.
    fn note_caching(&self, headers: &HeaderMap) {
        let cc = headers
            .get(CACHE_CONTROL)
            .and_then(|v| v.to_str().ok())
            .unwrap_or_default()
            .to_ascii_lowercase();
        let directives: Vec<&str> = cc.split(',').map(str::trim).collect();
        let mut s = self.lock();
        if directives.contains(&"no-store") {
            s.no_store = true;
        }
        let mut dims = Vec::new();
        if directives.contains(&"private") {
            dims.push(Dimension::User);
        }
        let max_age = directives.iter().find_map(|d| {
            let n = d.strip_prefix("max-age=")?;
            let digits = &n[..n.bytes().take_while(u8::is_ascii_digit).count()];
            (!digits.is_empty()).then(|| digits.parse::<u64>().unwrap_or(u64::MAX))
        });
        let age = match max_age {
            Some(n) if !directives.contains(&"no-cache") => n,
            _ => 0,
        };
        s.max_age = Some(s.max_age.map_or(age, |m| m.min(age)));
        for v in headers.get_all(VARY) {
            for h in v.to_str().unwrap_or_default().split(',') {
                let d = match h.trim().to_ascii_lowercase().as_str() {
                    "viewdat-locale" => Dimension::Locale,
                    "viewdat-timezone" => Dimension::Timezone,
                    "viewdat-platform" => Dimension::Platform,
                    "viewdat-catalog" => Dimension::Catalog,
                    "authorization" | "cookie" => Dimension::User,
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
/// the same process. The default is a shared `reqwest` client (rustls).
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

/// The default transport: one `reqwest` client for the process.
struct Reqwest(reqwest::Client);

impl RemoteTransport for Reqwest {
    fn send(
        &self,
        request: http::Request<Bytes>,
    ) -> BoxFuture<'static, std::result::Result<http::Response<Bytes>, String>> {
        let client = self.0.clone();
        async move {
            let request = reqwest::Request::try_from(request).map_err(|e| e.to_string())?;
            let res = client.execute(request).await.map_err(|e| e.to_string())?;
            let (status, headers) = (res.status(), res.headers().clone());
            let body = res.bytes().await.map_err(|e| e.to_string())?;
            let mut out = http::Response::new(body);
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
        .get_or_init(|| Arc::new(Reqwest(reqwest::Client::new())))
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

    /// Loads the platform view at `path` and returns it as the section's output (sections §8.1), or `None` when
    /// there is nothing to show: the platform view is empty, or the visitor's app doesn't have the platform's
    /// catalog part. Its state and channels join the response, and its caching limits the response's. Fails
    /// with `502 remote_failed` when the platform doesn't answer with a document (the reference's `fallback`
    /// then applies).
    pub async fn view(&self, ctx: &Ctx, path: &str) -> Result<Option<Node>> {
        if !path.starts_with('/') || path.starts_with("//") {
            return Err(Error::internal(format!(
                "remote \"{}\": a path starts with a single \"/\"",
                self.ns
            )));
        }
        let Some(mut headers) = self.request_headers(ctx).await? else {
            return Ok(None);
        };
        headers.insert(ACCEPT, HeaderValue::from_static("application/json"));
        let res = self
            .request(Method::GET, path, headers, Bytes::new())
            .await?;
        // A failed answer (its fallback is used) leaves the host's caching alone.
        let status = res.status().as_u16();
        if status != 200 && status != 204 {
            return Err(failed(format!("GET {path} answered {status}")));
        }
        ctx.remote.note_caching(res.headers());
        if status == 204 {
            return Ok(None);
        }
        let doc: Value = serde_json::from_slice(res.body())
            .map_err(|_| failed(format!("GET {path} answered something that isn't JSON")))?;
        if !doc.as_object().is_some_and(|m| m.contains_key("root")) {
            return Err(failed(format!(
                "GET {path} answered something that isn't a document"
            )));
        }
        let rw = Rewriter::new(&*self.ns, doc["path"].as_str().unwrap_or(path));
        let d = rw.document(&doc);
        ctx.remote.add(d.state, d.channels);
        d.root
            .map(|r| {
                Node::from_json(&r).map_err(|e| {
                    failed(format!(
                        "GET {path} answered a document whose root doesn't parse: {e}"
                    ))
                })
            })
            .transpose()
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
    /// (sections §8.3). Errors are returned as the platform answered them, their ops rewritten.
    pub(crate) async fn forward(
        &self,
        ctx: &Ctx,
        req: &EventRequest,
        idempotency_key: Option<&str>,
    ) -> Result<Vec<Op>> {
        let at = parse_envelope(req.section_id.as_deref())?;
        let Some(mut headers) = self.request_headers(ctx).await? else {
            return Err(Error::bad_request(
                "unknown_event",
                format!("this app version doesn't have {}", self.part),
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
        headers.insert(CONTENT_TYPE, HeaderValue::from_static("application/json"));
        if let Some(k) = idempotency_key {
            headers.insert("viewdat-idempotency-key", header_value(k)?);
        }
        let body = Bytes::from(Value::Object(body).to_string());
        let res = self.request(Method::POST, &at.path, headers, body).await?;
        let status = res.status();
        let answer: Value = serde_json::from_slice(res.body()).map_err(|_| {
            failed(format!(
                "POST {} answered {} with something that isn't JSON",
                at.path,
                status.as_u16()
            ))
        })?;
        let rw = Rewriter::new(&*self.ns, &at.path);
        let ops = match &answer["ops"] {
            Value::Array(list) => Some(parse_ops(rw.ops(list)).map_err(|e| {
                failed(format!(
                    "POST {} answered ops that don't parse: {e}",
                    at.path
                ))
            })?),
            _ => None,
        };
        if status.is_success() {
            return ops.ok_or_else(|| failed(format!("POST {} answered without ops", at.path)));
        }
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
            .with_ops(ops.unwrap_or_default()))
    }

    /// Checks a forwarded batch's signature and rewrites it (sections §8.4): the host's channel and ops to publish.
    pub(crate) fn received(&self, headers: &HeaderMap, body: &[u8]) -> Result<(String, Vec<Op>)> {
        let signature = headers
            .get("viewdat-signature")
            .and_then(|v| v.to_str().ok());
        if !verify_signature(signature, body, &self.publish_keys, SystemTime::now()) {
            return Err(Error::new("invalid_signature")
                .with_status(401)
                .with_message(
                    "the batch isn't signed with a key of this remote, or the signature is too old",
                ));
        }
        let batch: Value =
            serde_json::from_slice(body).map_err(|_| invalid("the batch isn't JSON"))?;
        let (Some(channel), Some(ops)) = (batch["channel"].as_str(), batch["ops"].as_array())
        else {
            return Err(invalid("a batch is { channel, ops, path? }"));
        };
        let path = batch["path"].as_str().unwrap_or("/");
        // The same rules as an event's platform path.
        parse_envelope(Some(path))?;
        let ops = parse_ops(Rewriter::new(&*self.ns, path).ops(ops))
            .map_err(|e| Error::bad_request("invalid_request", format!("the batch's ops: {e}")))?;
        Ok((format!("{}/{channel}", self.ns), ops))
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
    if (unix_seconds(now) - t).abs() > SIGNATURE_WINDOW_S {
        return false;
    }
    let want = hmac_b64(secret.as_ref(), t, body);
    crate::seal::constant_time_eq(want.as_bytes(), v1.as_bytes())
}

// ── Forwarding a platform's batches (sections §8.4) ─────────────────────────

/// A forward target's platform path for a channel.
type PathFn = Arc<dyn Fn(&str) -> String + Send + Sync>;

/// A host that shows this app's views as remote sections: [`App::forward_publishes`](crate::App::forward_publishes)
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
    /// §8.4): expanded once with a context that has no user, encoded for this app's own catalog version. A host
    /// that fails is logged; the publish itself has already happened.
    pub(crate) async fn forward_batch(
        &self,
        channel: &str,
        ops: Vec<Op>,
        targets: Vec<ForwardTarget>,
    ) {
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
        sink.note_caching(&h);
        let s = sink.lock();
        assert_eq!(s.max_age, Some(60));
        assert_eq!(s.varies, vec![Dimension::User, Dimension::Locale]);
    }
}
