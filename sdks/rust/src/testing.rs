//! Test helpers: render views and invoke events without HTTP, with full
//! output validation (even when the app runs in production mode).
//!
//! ```no_run
//! # async fn t(app: viewdat::AppHandle) -> viewdat::Result<()> {
//! use serde_json::json;
//! let res = app.test().view("/cart").catalog(12).platform("ios").await?;
//! assert_eq!(res.find("cart-total").unwrap()["props"]["text"], "$24.00");
//! let ops = app.test().event("/cart", "cart.remove").args(json!({ "sku": "A" })).await?;
//! assert!(ops.contains(&json!({ "op": "remove", "id": "item-A", "ifExists": true })));
//! # Ok(()) }
//! ```

use crate::app::AppHandle;
use crate::document::Document;
use crate::error::Result;
use crate::expand::expand_document;
use crate::http::{EventRequest, User};
use crate::node::to_object;
use serde::Serialize;
use serde_json::Value;
use std::future::{Future, IntoFuture};
use std::pin::Pin;
use std::sync::Arc;

/// `app.test()`.
pub struct TestClient {
    app: AppHandle,
}

#[derive(Default, Clone)]
struct Options {
    catalog: Option<String>,
    protocol: Option<String>,
    platform: Option<String>,
    app_version: Option<String>,
    locale: Option<String>,
    timezone: Option<String>,
    headers: Vec<(String, String)>,
    user: User,
}

impl AppHandle {
    /// Test helpers: `app.test().view("/cart").await?`, `app.test().event("/cart", "cart.remove").args(..).await?`.
    pub fn test(&self) -> TestClient {
        TestClient { app: self.clone() }
    }

    /// Expands the section references in a source document without encoding
    /// it (e.g. to preview stored content), in the context of a synthetic GET
    /// of the document's path.
    pub async fn expand(&self, doc: Document) -> Result<Document> {
        let path = doc.path.clone().unwrap_or_else(|| "/".into());
        let parts = request_parts(self, "GET", &path, &Options::default());
        let rel = parts.uri.path().to_owned();
        let rel = rel
            .strip_prefix(self.inner.base_path.as_str())
            .filter(|r| r.starts_with('/'))
            .map(str::to_owned)
            .unwrap_or(rel);
        let ctx = self
            .context(parts, rel, Default::default(), None, None)
            .await?;
        let stamp = self.inner.mode == crate::Mode::Development;
        expand_document(doc, &ctx, stamp).await
    }
}

/// A header value as text (`""` for none).
fn hv(v: Option<&http::HeaderValue>) -> String {
    v.and_then(|v| v.to_str().ok())
        .unwrap_or_default()
        .to_owned()
}

fn request_parts(app: &AppHandle, method: &str, path: &str, o: &Options) -> http::request::Parts {
    let mut b = http::Request::builder()
        .method(method)
        .uri(format!("{}{path}", app.inner.base_path))
        .header("Accept", crate::http::CONTENT_TYPE);
    if let Some(p) = &o.protocol {
        b = b.header("Viewdat-Protocol", p);
    }
    if let Some(c) = &o.catalog {
        b = b.header("Viewdat-Catalog", c);
    }
    if let Some(p) = &o.platform {
        b = b.header("Viewdat-Platform", p);
    }
    if let Some(v) = &o.app_version {
        b = b.header("Viewdat-App-Version", v);
    }
    if let Some(l) = &o.locale {
        b = b.header("Viewdat-Locale", l);
    }
    if let Some(t) = &o.timezone {
        b = b.header("Viewdat-Timezone", t);
    }
    for (k, v) in &o.headers {
        b = b.header(k.as_str(), v.as_str());
    }
    b.body(()).expect("a valid test request").into_parts().0
}

macro_rules! client_options {
    ($t:ty) => {
        impl $t {
            /// The user, instead of running the auth hook.
            pub fn user<U: crate::user::ViewdatUser>(mut self, user: U) -> Self {
                self.o.user = Some(Arc::new(user));
                self
            }
            /// The client's catalog version (`Viewdat-Catalog: <name>@N`).
            pub fn catalog(mut self, version: u32) -> Self {
                self.o.catalog = Some(format!("{}@{version}", self.app.catalog().name()));
                self
            }
            /// A raw `Viewdat-Catalog` header.
            pub fn catalog_header(mut self, value: impl Into<String>) -> Self {
                self.o.catalog = Some(value.into());
                self
            }
            /// `Viewdat-Protocol`.
            pub fn protocol(mut self, v: impl Into<String>) -> Self {
                self.o.protocol = Some(v.into());
                self
            }
            /// `Viewdat-Platform`.
            pub fn platform(mut self, v: impl Into<String>) -> Self {
                self.o.platform = Some(v.into());
                self
            }
            /// `Viewdat-App-Version`.
            pub fn app_version(mut self, v: impl Into<String>) -> Self {
                self.o.app_version = Some(v.into());
                self
            }
            /// `Viewdat-Locale`.
            pub fn locale(mut self, v: impl Into<String>) -> Self {
                self.o.locale = Some(v.into());
                self
            }
            /// `Viewdat-Timezone`.
            pub fn timezone(mut self, v: impl Into<String>) -> Self {
                self.o.timezone = Some(v.into());
                self
            }
            /// Any other request header.
            pub fn header(mut self, name: impl Into<String>, value: impl Into<String>) -> Self {
                self.o.headers.push((name.into(), value.into()));
                self
            }
        }
    };
}

impl TestClient {
    /// Renders a view.
    pub fn view(&self, path: impl Into<String>) -> TestViewRequest {
        TestViewRequest {
            app: self.app.clone(),
            path: path.into(),
            o: Options::default(),
        }
    }

    /// Loads a view as a client that accepts NDJSON (streaming §1) and
    /// returns every line once the response ends (deferred parts in
    /// completion order).
    pub fn progressive(&self, path: impl Into<String>) -> TestProgressiveRequest {
        TestProgressiveRequest {
            app: self.app.clone(),
            path: path.into(),
            o: Options::default(),
        }
    }

    /// Opens a stream connection (streaming §2.2): `.channels([..])`,
    /// `.last_event_id(..)`, and the client options, then `.await`.
    pub fn stream(&self) -> TestStreamRequest {
        TestStreamRequest {
            app: self.app.clone(),
            channels: Vec::new(),
            last_event_id: None,
            o: Options::default(),
        }
    }

    /// Invokes an event.
    pub fn event(&self, path: impl Into<String>, event: impl Into<String>) -> TestEventRequest {
        TestEventRequest {
            app: self.app.clone(),
            path: path.into(),
            event: event.into(),
            args: None,
            state: None,
            section_id: None,
            idempotency_key: None,
            sealed: None,
            o: Options::default(),
        }
    }
}

/// A pending view render; `.await` it.
#[must_use]
pub struct TestViewRequest {
    app: AppHandle,
    path: String,
    o: Options,
}
client_options!(TestViewRequest);

/// A rendered view.
#[derive(Debug, Clone)]
#[non_exhaustive]
pub struct TestView {
    /// 200, or 304 when `If-None-Match` matched.
    pub status: u16,
    /// The ETag (empty if none).
    pub etag: String,
    /// `Vary` and `Cache-Control`.
    pub headers: Vec<(String, String)>,
    /// The encoded document (`None` for a 304).
    pub document: Option<Value>,
}

impl TestView {
    /// The document; panics on a 304.
    pub fn doc(&self) -> &Value {
        self.document.as_ref().expect("no document (304)")
    }
    /// Finds a node by id anywhere in the tree (children, slots, fallbacks).
    pub fn find(&self, id: &str) -> Option<&Value> {
        find_node(self.document.as_ref()?.get("root")?, id)
    }
    /// A response header, by case-insensitive name.
    pub fn header(&self, name: &str) -> Option<&str> {
        self.headers
            .iter()
            .find(|(k, _)| k.eq_ignore_ascii_case(name))
            .map(|(_, v)| v.as_str())
    }
}

/// Finds a node by id in an encoded tree.
pub fn find_node<'a>(n: &'a Value, id: &str) -> Option<&'a Value> {
    if n.get("id").and_then(Value::as_str) == Some(id) {
        return Some(n);
    }
    if let Some(Value::Array(children)) = n.get("children") {
        for c in children {
            if let Some(f) = find_node(c, id) {
                return Some(f);
            }
        }
    }
    if let Some(Value::Object(slots)) = n.get("slots") {
        for list in slots.values() {
            for c in list.as_array().into_iter().flatten() {
                if let Some(f) = find_node(c, id) {
                    return Some(f);
                }
            }
        }
    }
    n.get("fallback").and_then(|f| find_node(f, id))
}

impl IntoFuture for TestViewRequest {
    type Output = Result<TestView>;
    type IntoFuture = Pin<Box<dyn Future<Output = Result<TestView>> + Send>>;
    fn into_future(self) -> Self::IntoFuture {
        Box::pin(async move {
            let parts = request_parts(&self.app, "GET", &self.path, &self.o);
            let out = self
                .app
                .run_view(parts, self.o.user.clone(), true, false)
                .await?;
            let document = out
                .body
                .map(|b| serde_json::from_str(&b).expect("the encoder writes valid JSON"));
            Ok(TestView {
                status: out.status,
                etag: hv(out.etag.as_ref()),
                headers: vec![
                    ("Vary".into(), hv(Some(&out.headers.vary))),
                    ("Cache-Control".into(), hv(Some(&out.headers.cache_control))),
                ],
                document,
            })
        })
    }
}

/// A pending event; `.await` it for the encoded ops.
#[must_use]
pub struct TestEventRequest {
    app: AppHandle,
    path: String,
    event: String,
    args: Option<Value>,
    state: Option<Value>,
    section_id: Option<String>,
    idempotency_key: Option<String>,
    sealed: Option<String>,
    o: Options,
}
client_options!(TestEventRequest);

impl TestEventRequest {
    /// The event args (any `Serialize`).
    pub fn args(mut self, args: impl Serialize) -> Self {
        self.args = Some(Value::Object(to_object(args, "args")));
        self
    }
    /// The sent state keys.
    pub fn state(mut self, state: impl Serialize) -> Self {
        self.state = Some(Value::Object(to_object(state, "state")));
        self
    }
    /// The `sectionId` field of the request (`ctx.section_id()`).
    pub fn section_id(mut self, id: impl Into<String>) -> Self {
        self.section_id = Some(id.into());
        self
    }
    /// `Viewdat-Idempotency-Key`.
    pub fn idempotency_key(mut self, id: impl Into<String>) -> Self {
        self.idempotency_key = Some(id.into());
        self
    }
    /// The `sealed` of the request (from a sealed action of a document or response; protocol §7.3.1),
    /// sent in place of `args`.
    pub fn sealed(mut self, sealed: impl Into<String>) -> Self {
        self.sealed = Some(sealed.into());
        self
    }
}

impl IntoFuture for TestEventRequest {
    type Output = Result<Vec<Value>>;
    type IntoFuture = Pin<Box<dyn Future<Output = Result<Vec<Value>>> + Send>>;
    fn into_future(self) -> Self::IntoFuture {
        Box::pin(async move {
            let parts = request_parts(&self.app, "POST", &self.path, &self.o);
            let empty = || Value::Object(Default::default());
            let args = self.args.unwrap_or_else(empty);
            let req = EventRequest {
                event: self.event,
                args,
                state: self.state.unwrap_or_else(empty),
                section_id: self.section_id,
                sealed: self.sealed,
            };
            let body = self
                .app
                .run_event(parts, req, self.o.user.clone(), self.idempotency_key, true)
                .await?;
            let v: Value = serde_json::from_str(&body).expect("the encoder writes valid JSON");
            Ok(match v {
                Value::Object(mut m) => match m.remove("ops") {
                    Some(Value::Array(a)) => a,
                    _ => Vec::new(),
                },
                _ => Vec::new(),
            })
        })
    }
}

// ── Progressive documents ───────────────────────────────────────────────────

/// A pending progressive load; `.await` it.
#[must_use]
pub struct TestProgressiveRequest {
    app: AppHandle,
    path: String,
    o: Options,
}
client_options!(TestProgressiveRequest);

/// A progressive load's result.
#[derive(Debug, Clone)]
#[non_exhaustive]
pub struct TestProgressive {
    /// 200, or 304 when `If-None-Match` matched.
    pub status: u16,
    /// `Vary`, `Cache-Control`, and `ETag` (present only with a version function or for plain JSON).
    pub headers: Vec<(String, String)>,
    /// `application/vnd.viewdat+ndjson`, or the plain JSON type when nothing was pending.
    pub content_type: String,
    /// The document (with `pending`), then one batch per part. A plain JSON response is one line.
    pub lines: Vec<Value>,
}

impl IntoFuture for TestProgressiveRequest {
    type Output = Result<TestProgressive>;
    type IntoFuture = Pin<Box<dyn Future<Output = Result<TestProgressive>> + Send>>;
    fn into_future(self) -> Self::IntoFuture {
        Box::pin(async move {
            let mut o = self.o;
            o.headers.insert(
                0,
                (
                    "Accept".into(),
                    format!(
                        "{}, {};q=0.9",
                        crate::http::NDJSON_CONTENT_TYPE,
                        crate::http::CONTENT_TYPE
                    ),
                ),
            );
            let parts = request_parts(&self.app, "GET", &self.path, &o);
            let out = self.app.run_view(parts, o.user.clone(), true, true).await?;
            let mut headers = vec![
                ("Vary".into(), hv(Some(&out.headers.vary))),
                ("Cache-Control".into(), hv(Some(&out.headers.cache_control))),
            ];
            if let Some(etag) = &out.etag {
                headers.push(("ETag".into(), hv(Some(etag))));
            }
            let parse =
                |l: &str| serde_json::from_str::<Value>(l).expect("the encoder writes valid JSON");
            let (content_type, lines) = match (out.body, out.parts) {
                (None, _) => (crate::http::CONTENT_TYPE, Vec::new()),
                (Some(body), None) => (crate::http::CONTENT_TYPE, vec![parse(&body)]),
                (Some(first), Some(p)) => {
                    use futures::StreamExt;
                    let mut text = String::new();
                    let mut body = p.into_stream(first, None);
                    while let Some(chunk) = body.next().await {
                        text.push_str(std::str::from_utf8(&chunk).expect("UTF-8 lines"));
                    }
                    (
                        crate::http::NDJSON_CONTENT_TYPE,
                        text.lines().filter(|l| !l.is_empty()).map(parse).collect(),
                    )
                }
            };
            Ok(TestProgressive {
                status: if lines.is_empty() { 304 } else { 200 },
                headers,
                content_type: content_type.to_owned(),
                lines,
            })
        })
    }
}

// ── Stream connections ──────────────────────────────────────────────────────

/// A pending stream connection; `.await` it.
#[must_use]
pub struct TestStreamRequest {
    app: AppHandle,
    channels: Vec<String>,
    last_event_id: Option<String>,
    o: Options,
}
client_options!(TestStreamRequest);

impl TestStreamRequest {
    /// The channels to subscribe to (each percent-encoded into `?channels=`).
    pub fn channels<S: Into<String>>(mut self, channels: impl IntoIterator<Item = S>) -> Self {
        self.channels = channels.into_iter().map(Into::into).collect();
        self
    }
    /// A raw `Last-Event-ID` header (`order%2F1:3,chat:9`).
    pub fn last_event_id(mut self, header: impl Into<String>) -> Self {
        self.last_event_id = Some(header.into());
        self
    }
}

#[derive(Default)]
struct StreamState {
    raw: String,
    messages: std::collections::VecDeque<Value>,
    ended: bool,
}

/// An open stream connection from `app.test().stream()`. Dropping it disconnects.
pub struct TestStream {
    /// The hello message.
    pub hello: Value,
    state: Arc<std::sync::Mutex<StreamState>>,
    notify: Arc<tokio::sync::Notify>,
    reader: tokio::task::JoinHandle<()>,
}

impl IntoFuture for TestStreamRequest {
    type Output = Result<TestStream>;
    type IntoFuture = Pin<Box<dyn Future<Output = Result<TestStream>> + Send>>;
    fn into_future(self) -> Self::IntoFuture {
        Box::pin(async move {
            let mut o = self.o;
            o.headers
                .insert(0, ("Accept".into(), "text/event-stream".into()));
            if let Some(l) = &self.last_event_id {
                o.headers.push(("Last-Event-ID".into(), l.clone()));
            }
            let q = if self.channels.is_empty() {
                String::new()
            } else {
                let list: Vec<String> = self
                    .channels
                    .iter()
                    .map(|c| crate::util::encode_uri_component(c))
                    .collect();
                format!("?channels={}", list.join(","))
            };
            let parts = request_parts(&self.app, "GET", &format!("/_viewdat/stream{q}"), &o);
            let res = self.app.open_stream(parts, o.user.clone()).await?;
            let state = Arc::new(std::sync::Mutex::new(StreamState::default()));
            let notify = Arc::new(tokio::sync::Notify::new());
            let (st, n) = (state.clone(), notify.clone());
            let mut body = res.into_body();
            let reader = tokio::spawn(async move {
                use futures::StreamExt;
                let mut buf = String::new();
                while let Some(chunk) = body.next().await {
                    let text = String::from_utf8_lossy(&chunk).into_owned();
                    let mut s = st.lock().unwrap();
                    s.raw.push_str(&text);
                    buf.push_str(&text);
                    while let Some(at) = buf.find("\n\n") {
                        for line in buf[..at].lines() {
                            if let Some(json) = line.strip_prefix("data: ") {
                                s.messages.push_back(
                                    serde_json::from_str(json).expect("SSE data is JSON"),
                                );
                            }
                        }
                        buf.drain(..at + 2);
                    }
                    drop(s);
                    n.notify_waiters();
                }
                st.lock().unwrap().ended = true;
                n.notify_waiters();
            });
            let mut stream = TestStream {
                hello: Value::Null,
                state,
                notify,
                reader,
            };
            stream.hello = stream.next().await;
            Ok(stream)
        })
    }
}

impl TestStream {
    /// The next message, or `None` if none arrives within `timeout` (or the stream ended).
    pub async fn next_within(&self, timeout: std::time::Duration) -> Option<Value> {
        let deadline = tokio::time::Instant::now() + timeout;
        loop {
            let notified = self.notify.notified();
            {
                let mut s = self.state.lock().unwrap();
                if let Some(m) = s.messages.pop_front() {
                    return Some(m);
                }
                if s.ended {
                    return None;
                }
            }
            if tokio::time::timeout_at(deadline, notified).await.is_err() {
                return None;
            }
        }
    }

    /// The next message.
    ///
    /// # Panics
    /// If none arrives within a second.
    pub async fn next(&self) -> Value {
        self.next_within(std::time::Duration::from_secs(1))
            .await
            .expect("no stream message within 1 s")
    }

    /// The next `n` messages.
    ///
    /// # Panics
    /// If one doesn't arrive within a second.
    pub async fn take(&self, n: usize) -> Vec<Value> {
        let mut out = Vec::with_capacity(n);
        for _ in 0..n {
            out.push(self.next().await);
        }
        out
    }

    /// Messages already received and not yet taken.
    pub fn drain(&self) -> Vec<Value> {
        self.state.lock().unwrap().messages.drain(..).collect()
    }

    /// Every byte received so far (for framing assertions).
    pub fn raw(&self) -> String {
        self.state.lock().unwrap().raw.clone()
    }

    /// Whether the server ended the stream.
    pub fn ended(&self) -> bool {
        self.state.lock().unwrap().ended
    }

    /// Disconnects (drops the response body, as a server does when the client goes away).
    pub fn close(&self) {
        self.reader.abort();
    }
}

impl Drop for TestStream {
    fn drop(&mut self) {
        self.reader.abort();
    }
}
