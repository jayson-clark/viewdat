//! The request context passed to views, events, sections, and the auth hook.

use crate::app::{AppHandle, Dimension, Inner, PathParams};
use crate::client::{ClientInfo, ParsedClient};
use crate::encode::Mode;
use crate::error::{Error, Result};
use crate::expand::dimension_bit;
use crate::node::{Element, Node, SectionRef, section};
use crate::user::ViewdatUser;
use serde::Serialize;
use serde::de::DeserializeOwned;
use serde_json::Value;
use std::future::{Future, IntoFuture};
use std::pin::Pin;
use std::sync::atomic::{AtomicU8, Ordering};
use std::sync::{Arc, OnceLock};

/// The request context: request parts, user, client info, path params, and
/// (in events) args, sent state, and the section id. Cheap to clone.
#[derive(Clone)]
pub struct Ctx {
    pub(crate) inner: Arc<CtxInner>,
    pub(crate) section_id: Option<Arc<str>>,
    /// How many section references enclose this render.
    pub(crate) depth: u32,
    /// How expansion treats defers and failures here (progressive documents, channel renders).
    pub(crate) env: Option<Arc<crate::expand::Env>>,
    /// Development only: the dimensions the render holding this context reads (http.md §7).
    pub(crate) reads: Option<Arc<AtomicU8>>,
    /// What this request's remote sections add to its response (sections §8.1), shared by every
    /// context made from the request's. Only apps with remotes have one.
    pub(crate) remote: RemoteSink,
}

/// A request's remote-section sink: `None` in an app without remotes, and nothing without the `remote` feature.
#[cfg(feature = "remote")]
pub(crate) type RemoteSink = Option<crate::remote::SinkRef>;
#[cfg(not(feature = "remote"))]
pub(crate) type RemoteSink = NoSink;

/// The remote-section sink of a build without the `remote` feature: nothing.
#[cfg(not(feature = "remote"))]
#[derive(Clone, Default)]
pub(crate) struct NoSink;

pub(crate) struct CtxInner {
    pub(crate) app: Arc<Inner>,
    pub(crate) parts: http::request::Parts,
    /// The view path relative to the base path, without the query string.
    pub(crate) rel: String,
    /// `rel` with the query string, built on first use (only when there is a query).
    pub(crate) path: OnceLock<String>,
    /// The decoded query parameters, parsed on first use.
    pub(crate) query: OnceLock<Vec<(String, String)>>,
    pub(crate) params: PathParams,
    pub(crate) client: ParsedClient,
    pub(crate) user: OnceLock<Arc<dyn crate::user::ErasedUser>>,
    /// The user's identity, resolved on first use: `""` when anonymous.
    pub(crate) identity: OnceLock<Box<str>>,
    /// Set once, after authentication, by an event request (the auth hook sees no event).
    pub(crate) event: OnceLock<EventInfo>,
}

pub(crate) struct EventInfo {
    pub(crate) name: String,
    pub(crate) args: Value,
    pub(crate) state: Value,
    pub(crate) idempotency_key: Option<String>,
}

impl std::fmt::Debug for Ctx {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("Ctx")
            .field("method", &self.inner.parts.method)
            .field("path", &self.path())
            .field("params", &self.inner.params)
            .field("client", &self.inner.client)
            .field("section_id", &self.section_id)
            .field("event", &self.event())
            .finish_non_exhaustive()
    }
}

impl Ctx {
    // ── Request ─────────────────────────────────────────────────────────────

    /// The request (method, URI, headers, extensions), without the body.
    pub fn request(&self) -> &http::request::Parts {
        &self.inner.parts
    }
    /// The request method.
    pub fn method(&self) -> &http::Method {
        &self.inner.parts.method
    }
    /// The request URI.
    pub fn uri(&self) -> &http::Uri {
        &self.inner.parts.uri
    }
    /// The request headers.
    pub fn headers(&self) -> &http::HeaderMap {
        &self.inner.parts.headers
    }
    /// A request header as a string, if present and valid.
    pub fn header(&self, name: &str) -> Option<&str> {
        self.inner
            .parts
            .headers
            .get(name)
            .and_then(|v| v.to_str().ok())
    }
    /// A request extension (e.g. something an axum middleware inserted).
    pub fn extension<T: Send + Sync + 'static>(&self) -> Option<&T> {
        self.inner.parts.extensions.get::<T>()
    }

    /// The view path relative to the base path, with its query string (`/search?q=shoes`).
    pub fn path(&self) -> &str {
        match self.inner.parts.uri.query() {
            Some(q) => self
                .inner
                .path
                .get_or_init(|| format!("{}?{q}", self.inner.rel)),
            None => &self.inner.rel,
        }
    }
    /// A decoded query parameter (the first, if repeated).
    pub fn query(&self, name: &str) -> Option<&str> {
        self.query_pairs()
            .iter()
            .find(|(k, _)| k == name)
            .map(|(_, v)| v.as_str())
    }
    /// All decoded query parameters, in order.
    pub fn query_pairs(&self) -> &[(String, String)] {
        self.inner.query.get_or_init(|| {
            self.inner
                .parts
                .uri
                .query()
                .map(crate::http::parse_query)
                .unwrap_or_default()
        })
    }
    /// A path param (`slug` for `/p/:slug`).
    pub fn param(&self, name: &str) -> Option<&str> {
        self.inner
            .params
            .iter()
            .find(|(k, _)| **k == *name)
            .map(|(_, v)| v.as_str())
    }
    /// Every path param, in pattern order.
    pub fn params(&self) -> impl Iterator<Item = (&str, &str)> {
        self.inner.params.iter().map(|(k, v)| (&**k, v.as_str()))
    }

    // ── User and client ─────────────────────────────────────────────────────

    /// The user from the auth hook, as the concrete type it returned.
    /// Fails with 401 `unauthorized` when there is none, and with 500
    /// `internal` (naming both types) when there is one that isn't a `T`:
    /// that is a bug in the handler, not a missing login.
    pub fn user<T: ViewdatUser>(&self) -> Result<&T> {
        self.read(Dimension::User);
        let user = self.inner.user.get().ok_or_else(Error::unauthorized)?;
        user.as_any().downcast_ref::<T>().ok_or_else(|| {
            Error::internal(format!(
                "ctx.user::<{}>(): the auth hook returned a {}",
                std::any::type_name::<T>(),
                user.type_name()
            ))
        })
    }
    /// The user from the auth hook as a `T`, if there is one and it is a `T`.
    pub fn user_opt<T: ViewdatUser>(&self) -> Option<&T> {
        self.read(Dimension::User);
        self.inner
            .user
            .get()
            .and_then(|u| u.as_any().downcast_ref::<T>())
    }
    /// The user's stable id: [`App::identity`](crate::App::identity), else
    /// [`ViewdatUser::id`]; `""` for an anonymous request (no auth hook, or one that returned `None`). Fails with
    /// `500 internal` (a configuration error) when the user has no identity, so an
    /// app whose users have none works until something asks for it.
    ///
    /// This is the one way to get the user id for a lookup: `carts.get(ctx.identity()?)`.
    pub fn identity(&self) -> Result<&str> {
        self.read(Dimension::User);
        self.resolve_identity()
    }
    /// [`identity`](Ctx::identity) for the SDK's own uses (no development read tracking).
    pub(crate) fn resolve_identity(&self) -> Result<&str> {
        if let Some(id) = self.inner.identity.get() {
            return Ok(id);
        }
        let id: Box<str> = match self.inner.user.get() {
            None => "".into(),
            Some(u) => identity_of(&self.inner.app, &**u)?.into(),
        };
        Ok(self.inner.identity.get_or_init(|| id))
    }
    /// What the client sent about itself (protocol, catalog version, locale, ...).
    pub fn client(&self) -> ClientInfo<'_> {
        ClientInfo::new(&self.inner.client, self.reads.as_deref())
    }
    /// The client info without development read tracking, for the SDK's own uses.
    pub(crate) fn client_info(&self) -> &ParsedClient {
        &self.inner.client
    }
    /// The app's mode.
    pub fn mode(&self) -> Mode {
        self.inner.app.mode
    }
    /// The app serving this request: `ctx.app().publish(channel, ops).await?` from a handler.
    pub fn app(&self) -> AppHandle {
        AppHandle {
            inner: self.inner.app.clone(),
        }
    }

    /// Records a read of a dimension (development only: `reads` is `None` in production).
    pub(crate) fn read(&self, v: Dimension) {
        if let Some(r) = &self.reads {
            r.fetch_or(dimension_bit(v), Ordering::Relaxed);
        }
    }
    /// This context for one render in development: a fresh set of reads, returned too. In
    /// production, the context itself and no tracking.
    pub(crate) fn tracked(
        &self,
        sid: &Option<Arc<str>>,
        depth: u32,
    ) -> (Ctx, Option<Arc<AtomicU8>>) {
        let reads = (self.inner.app.mode == Mode::Development).then(Arc::<AtomicU8>::default);
        let ctx = Ctx {
            inner: self.inner.clone(),
            section_id: sid.clone(),
            depth,
            env: self.env.clone(),
            reads: reads.clone(),
            remote: self.remote.clone(),
        };
        (ctx, reads)
    }

    // ── Sections and events ─────────────────────────────────────────────────

    /// In a section's render: the innermost enclosing reference id. In an
    /// event: the request's `sectionId` field (untrusted, like args).
    pub fn section_id(&self) -> Option<&str> {
        self.section_id.as_deref()
    }
    /// The same context with another expansion env.
    pub(crate) fn with_env(&self, env: Option<Arc<crate::expand::Env>>) -> Ctx {
        Ctx {
            inner: self.inner.clone(),
            section_id: self.section_id.clone(),
            depth: self.depth,
            env,
            reads: self.reads.clone(),
            remote: self.remote.clone(),
        }
    }

    /// The same context without development read tracking: what a remote section reads for its platform
    /// isn't the section's own read (the platform's `Vary` is added instead, sections §8.1).
    #[cfg(feature = "remote")]
    pub(crate) fn untracked(&self) -> Ctx {
        let mut c = self.clone();
        c.reads = None;
        c
    }

    /// The same context with its own remote-section sink, when the app has remotes: one channel render's
    /// (sections §8.1).
    pub(crate) fn with_fresh_sink(self) -> Ctx {
        #[cfg(feature = "remote")]
        if self.remote.is_some() {
            return Ctx {
                remote: Some(crate::remote::SinkRef::default()),
                ..self
            };
        }
        self
    }

    /// Appends what this request's remote sections add after the ops of an event answer, a channel render, or a
    /// deferred part (sections §8.1): their state, then their channels. Nothing in an app without remotes.
    pub(crate) fn push_remote_ops(&self, ops: &mut Vec<crate::ops::Op>) {
        #[cfg(feature = "remote")]
        if let Some(sink) = &self.remote {
            sink.push_ops(ops);
        }
        #[cfg(not(feature = "remote"))]
        let _ = ops;
    }

    /// Merges what this request's remote sections add into a document (the document's own keys win).
    pub(crate) fn merge_remote(&self, doc: &mut crate::Document) {
        #[cfg(feature = "remote")]
        if let Some(sink) = &self.remote {
            sink.merge_into(doc);
        }
        #[cfg(not(feature = "remote"))]
        let _ = doc;
    }

    /// A view's `Vary` and `Cache-Control` once its remote sections have rendered: no more shareable than what
    /// they loaded. `None` when none loaded anything.
    pub(crate) fn remote_headers(
        &self,
        varies: Option<&[Dimension]>,
        cache: Option<&str>,
    ) -> Option<crate::app::ViewHeaders> {
        #[cfg(feature = "remote")]
        if let Some(sink) = &self.remote {
            return sink.headers(varies, cache);
        }
        #[cfg(not(feature = "remote"))]
        let _ = (varies, cache);
        None
    }

    /// What the platform answers this render loaded vary on, as dimension bits (sections §8.1).
    pub(crate) fn remote_varies(&self) -> u8 {
        #[cfg(feature = "remote")]
        if let Some(sink) = &self.remote {
            return sink.varies_bits();
        }
        0
    }

    /// The event name, in an event handler.
    pub fn event(&self) -> Option<&str> {
        self.inner.event.get().map(|e| e.name.as_str())
    }
    /// `Viewdat-Idempotency-Key` (http.md §5).
    pub fn idempotency_key(&self) -> Option<&str> {
        self.inner.event.get()?.idempotency_key.as_deref()
    }
    /// The event's raw args (`{}` outside events).
    pub fn args_value(&self) -> &Value {
        static EMPTY: OnceLock<Value> = OnceLock::new();
        self.inner
            .event
            .get()
            .map(|e| &e.args)
            .unwrap_or_else(|| EMPTY.get_or_init(|| Value::Object(Default::default())))
    }
    /// The state keys the action sent, raw (`{}` outside events).
    pub fn state_value(&self) -> &Value {
        static EMPTY: OnceLock<Value> = OnceLock::new();
        self.inner
            .event
            .get()
            .map(|e| &e.state)
            .unwrap_or_else(|| EMPTY.get_or_init(|| Value::Object(Default::default())))
    }
    /// The sent state, deserialized; 400 `invalid_state` if it doesn't fit `T`.
    pub fn state<T: DeserializeOwned>(&self) -> Result<T> {
        deserialize(self.state_value(), "invalid_state", "state")
    }
    /// [`state`](Ctx::state), also checked against the JSON Schema derived for `T`
    /// (`#[derive(Deserialize, JsonSchema)]`): ranges, patterns, lengths, formats.
    #[cfg(feature = "schema")]
    pub fn state_validated<T: DeserializeOwned + schemars::JsonSchema + 'static>(
        &self,
    ) -> Result<T> {
        let schema = crate::app::cached_schema_of::<T>();
        crate::app::check_schema(&schema, self.state_value(), "invalid_state", "state")?;
        self.state()
    }
    /// The args, deserialized; 400 `invalid_args` if they don't fit `T`.
    pub fn args<T: DeserializeOwned>(&self) -> Result<T> {
        deserialize(self.args_value(), "invalid_args", "args")
    }

    /// Renders a registered section now and returns its node (sections §4):
    /// `ctx.section("row", json!({ "sku": "A" })).with_id("r-A").await?` (params are any
    /// `Serialize` JSON object, or `()` for none).
    ///
    /// If the section fails (unknown, invalid params, its render errors, too
    /// deep) and has no fallback, the call fails, in every mode; with a
    /// fallback it yields the fallback. It yields `Ok(None)` (TypeScript:
    /// `null`) only in production, when the section rendered fine but its
    /// output's root was itself a section reference (or defer) that failed
    /// without a fallback and was removed.
    pub fn section(&self, name: impl Into<String>, params: impl Serialize) -> SectionCall {
        SectionCall {
            ctx: self.clone(),
            r: section(name, params),
        }
    }
}

/// Numbers with a zero fractional part (`2.0`) as integers: JSON compares
/// numbers by value (protocol §1), and serde won't read `2.0` as a `u32`.
fn integral(v: &Value) -> std::borrow::Cow<'_, Value> {
    fn needs(v: &Value) -> bool {
        match v {
            Value::Number(n) => {
                n.is_f64()
                    && n.as_f64()
                        .is_some_and(|f| f.fract() == 0.0 && f.abs() < 9.007_199_254_740_992e15)
            }
            Value::Array(a) => a.iter().any(needs),
            Value::Object(m) => m.values().any(needs),
            _ => false,
        }
    }
    fn fix(v: &mut Value) {
        match v {
            Value::Number(n) => {
                if let Some(f) = n.as_f64().filter(|f| {
                    n.is_f64() && f.fract() == 0.0 && f.abs() < 9.007_199_254_740_992e15
                }) {
                    *v = Value::from(f as i64);
                }
            }
            Value::Array(a) => a.iter_mut().for_each(fix),
            Value::Object(m) => m.values_mut().for_each(fix),
            _ => {}
        }
    }
    if !needs(v) {
        return std::borrow::Cow::Borrowed(v);
    }
    let mut v = v.clone();
    fix(&mut v);
    std::borrow::Cow::Owned(v)
}

/// `v` as a `T` (numbers by value, see [`integral`]), or where and why it doesn't fit (`items[0].qty: invalid type: ..`).
pub(crate) fn from_json<T: DeserializeOwned>(v: &Value) -> std::result::Result<T, String> {
    serde_path_to_error::deserialize(&*integral(v)).map_err(|e| {
        let path = e.path().to_string();
        if path == "." {
            e.inner().to_string()
        } else {
            format!("{path}: {}", e.inner())
        }
    })
}

/// [`from_json`] for the args and state of an event: what doesn't fit is a 400 `code`.
pub(crate) fn deserialize<T: DeserializeOwned>(v: &Value, code: &str, what: &str) -> Result<T> {
    from_json(v).map_err(|detail| Error::bad_request(code, format!("invalid {what}: {detail}")))
}

/// A pending [`Ctx::section`] call; `.await` it.
#[must_use]
pub struct SectionCall {
    ctx: Ctx,
    r: SectionRef,
}

impl std::fmt::Debug for SectionCall {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("SectionCall")
            .field("section", &self.r)
            .finish_non_exhaustive()
    }
}

impl SectionCall {
    /// The reference id: the output gets it, and its server actions are stamped with it.
    pub fn with_id(mut self, id: impl Into<String>) -> Self {
        self.r = self.r.with_id(id);
        self
    }
    /// Used in its place if the section fails.
    pub fn with_fallback(mut self, node: impl Into<Element>) -> Self {
        self.r = self.r.with_fallback(node);
        self
    }
}

impl IntoFuture for SectionCall {
    type Output = Result<Option<Node>>;
    type IntoFuture = Pin<Box<dyn Future<Output = Result<Option<Node>>> + Send>>;
    fn into_future(self) -> Self::IntoFuture {
        Box::pin(async move {
            let sid = self.ctx.section_id.clone();
            Ok(
                crate::expand::expand_ref(self.r, self.ctx.depth + 1, sid, self.ctx, true, None)
                    .await?
                    .map(Node::Element),
            )
        })
    }
}

/// The user's identity: the `identity` option, else `ViewdatUser::id`. Neither is a
/// configuration error: `500 internal`, in every mode.
fn identity_of(app: &Inner, u: &dyn crate::user::ErasedUser) -> Result<String> {
    let found = match &app.identity {
        Some(f) => f(u).ok_or_else(|| {
            format!(
                "App::identity takes a different user type than the auth hook returned (`{}`)",
                u.type_name()
            )
        }),
        None => u.id().map(|id| id.into_owned()).ok_or_else(|| {
            format!(
                "the user from `auth` (`{}`) has no identity: its ViewdatUser::id returned None",
                u.type_name()
            )
        }),
    }
    // An empty id is not an identity: `""` means anonymous.
    .and_then(|id| {
        if id.is_empty() {
            Err(format!(
                "the user from `auth` (`{}`) has an empty identity",
                u.type_name()
            ))
        } else {
            Ok(id)
        }
    });
    found.map_err(|what| {
        Error::internal(format!(
            "configuration error: {what}. Set App::identity(|user: &U| -> String) to say which stable key identifies a user (the stream's per-user limit and `user` variant, and version ETags use it)"
        ))
    })
}
