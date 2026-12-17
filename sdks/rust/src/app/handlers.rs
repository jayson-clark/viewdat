//! Handler traits: what a view, event, section, version, or authorize
//! function may return, and how a function becomes a registered handler.

use crate::ctx::{Ctx, deserialize};
use crate::document::Document;
#[cfg(feature = "schema")]
#[cfg(feature = "schema")]
use crate::error::Error;
use crate::error::Result;
use crate::node::Node;
use crate::ops::Op;
use futures::FutureExt;
use futures::future::BoxFuture;
use serde::de::DeserializeOwned;
use serde_json::Value;
use std::future::Future;

// ── Handler traits ──────────────────────────────────────────────────────────

pub(crate) type ViewFn =
    Box<dyn Fn(Ctx) -> BoxFuture<'static, Result<Option<Document>>> + Send + Sync>;
pub(crate) type VersionFn =
    Box<dyn Fn(Ctx) -> BoxFuture<'static, Result<Option<String>>> + Send + Sync>;
/// Validates the args (synchronously, by reference) and returns the handler's future. An `async fn`
/// does nothing until polled, so the event pipeline can look up the dedupe store between the two.
pub(crate) type EventFn = Box<dyn Fn(Ctx, &Value) -> Result<EventFuture> + Send + Sync>;
pub(crate) type EventFuture = BoxFuture<'static, Result<Vec<Op>>>;

/// A registered event handler, and whether it needs a genuine `sealed` ([`sealed`]).
#[doc(hidden)]
pub struct EventEntry {
    pub(crate) call: EventFn,
    #[cfg_attr(not(feature = "sealing"), allow(dead_code))]
    pub(crate) sealed: bool,
}

impl From<EventFn> for EventEntry {
    fn from(call: EventFn) -> Self {
        EventEntry {
            call,
            sealed: false,
        }
    }
}
/// A section render's future: its node, or `None` to show nothing (sections §2).
pub(crate) type RenderFn = Box<
    dyn Fn(Ctx, Value) -> std::result::Result<BoxFuture<'static, Result<Option<Node>>>, String>
        + Send
        + Sync,
>;

/// What a view handler may return: a `Document` ([`Document::empty`] for nothing to show, `204`),
/// `Option<Document>` (`None` answers 404), or a `Result` of either.
pub trait IntoView: Send {
    /// The document, `None` for a 404, or an error.
    fn into_view(self) -> Result<Option<Document>>;
}
impl IntoView for Document {
    fn into_view(self) -> Result<Option<Document>> {
        Ok(Some(self))
    }
}
impl IntoView for Option<Document> {
    fn into_view(self) -> Result<Option<Document>> {
        Ok(self)
    }
}
impl IntoView for Result<Document> {
    fn into_view(self) -> Result<Option<Document>> {
        self.map(Some)
    }
}
impl IntoView for Result<Option<Document>> {
    fn into_view(self) -> Result<Option<Document>> {
        self
    }
}

/// What an event handler may return: `()` (no ops), a `Vec` of ops (or of any one op builder), or a
/// `viewdat::Result` of either.
pub trait IntoOps: Send {
    /// The ops, or an error.
    fn into_ops(self) -> Result<Vec<Op>>;
}
impl<O: Into<Op> + Send> IntoOps for Vec<O> {
    fn into_ops(self) -> Result<Vec<Op>> {
        Ok(self.into_iter().map(Into::into).collect())
    }
}
impl IntoOps for () {
    fn into_ops(self) -> Result<Vec<Op>> {
        Ok(Vec::new())
    }
}
impl<O: Into<Op> + Send> IntoOps for Result<Vec<O>> {
    fn into_ops(self) -> Result<Vec<Op>> {
        Ok(self?.into_iter().map(Into::into).collect())
    }
}
impl IntoOps for Result<()> {
    fn into_ops(self) -> Result<Vec<Op>> {
        self.map(|()| Vec::new())
    }
}

/// What a version function may return (`None` means "no version": render normally).
pub trait IntoVersion: Send {
    /// The version, `None` for none, or an error.
    fn into_version(self) -> Result<Option<String>>;
}
impl IntoVersion for String {
    fn into_version(self) -> Result<Option<String>> {
        Ok(Some(self))
    }
}
impl IntoVersion for &'static str {
    fn into_version(self) -> Result<Option<String>> {
        Ok(Some(self.to_owned()))
    }
}
macro_rules! int_version {
    ($($t:ty),*) => {$(
        impl IntoVersion for $t {
            fn into_version(self) -> Result<Option<String>> {
                Ok(Some(self.to_string()))
            }
        }
    )*};
}
int_version!(u32, u64, i32, i64, usize);
impl<T: IntoVersion> IntoVersion for Option<T> {
    fn into_version(self) -> Result<Option<String>> {
        match self {
            Some(v) => v.into_version(),
            None => Ok(None),
        }
    }
}
impl<T: IntoVersion> IntoVersion for Result<T> {
    fn into_version(self) -> Result<Option<String>> {
        self?.into_version()
    }
}

/// A view handler: `async fn(Ctx) -> impl IntoView`.
pub trait ViewHandler<M>: Send + Sync + 'static {
    #[doc(hidden)]
    fn into_view_fn(self) -> ViewFn;
}
impl<F, Fut, R> ViewHandler<(Fut, R)> for F
where
    F: Fn(Ctx) -> Fut + Send + Sync + 'static,
    Fut: Future<Output = R> + Send + 'static,
    R: IntoView + 'static,
{
    fn into_view_fn(self) -> ViewFn {
        Box::new(move |ctx| self(ctx).map(IntoView::into_view).boxed())
    }
}

/// An event handler: `async fn(Ctx) -> impl IntoOps` or
/// `async fn(Ctx, A) -> impl IntoOps` with typed args `A: Deserialize`
/// (args that don't fit `A` are answered with 400 `invalid_args`).
pub trait EventHandler<M>: Send + Sync + 'static {
    #[doc(hidden)]
    fn into_event(self) -> EventEntry;
}

/// An event handler that accepts only events whose `sealed` is genuine (protocol §7.3.1):
/// `Route::new(cart).event("cart.remove", sealed(remove))`. It answers a missing (plain `args`
/// included), malformed, or wrong seal with `400 invalid_seal`, and only then validates the sealed args.
/// Register it after [`App::seal_keys`](crate::App::seal_keys).
#[cfg(feature = "sealing")]
pub struct Sealed<H>(H);

/// Registers `handler` as sealed. See [`Sealed`].
#[cfg(feature = "sealing")]
pub fn sealed<M, H: EventHandler<M>>(handler: H) -> Sealed<H> {
    Sealed(handler)
}

#[cfg(feature = "sealing")]
impl<M, H: EventHandler<M>> EventHandler<(Sealed<()>, M)> for Sealed<H> {
    fn into_event(self) -> EventEntry {
        EventEntry {
            sealed: true,
            ..self.0.into_event()
        }
    }
}
impl<F, Fut, R> EventHandler<(Fut, R)> for F
where
    F: Fn(Ctx) -> Fut + Send + Sync + 'static,
    Fut: Future<Output = R> + Send + 'static,
    R: IntoOps + 'static,
{
    fn into_event(self) -> EventEntry {
        let f: EventFn = Box::new(move |ctx, _args| Ok(self(ctx).map(IntoOps::into_ops).boxed()));
        f.into()
    }
}
impl<F, Fut, R, A> EventHandler<(Fut, R, A)> for F
where
    F: Fn(Ctx, A) -> Fut + Send + Sync + 'static,
    Fut: Future<Output = R> + Send + 'static,
    R: IntoOps + 'static,
    A: DeserializeOwned + Send + 'static,
{
    fn into_event(self) -> EventEntry {
        let f: EventFn = Box::new(move |ctx, args| {
            let a: A = deserialize(args, "invalid_args", "args")?;
            Ok(self(ctx, a).map(IntoOps::into_ops).boxed())
        });
        f.into()
    }
}

/// Typed event args that carry a JSON Schema: `async fn add(ctx: Ctx, Args(item): Args<Item>)`
/// with `#[derive(Deserialize, JsonSchema)] struct Item { .. }`.
///
/// The args are validated against the schema `schemars`
/// derives for `A` (ranges, patterns, lengths, formats, which serde can't
/// express) before serde deserializes them; a failure is the usual 400
/// `invalid_args`. The schema is derived once, at registration.
#[cfg(feature = "schema")]
#[derive(Debug, Clone, PartialEq)]
pub struct Args<A>(pub A);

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
pub(crate) fn cached_schema_of<A: schemars::JsonSchema + 'static>() -> std::sync::Arc<Value> {
    use std::any::TypeId;
    use std::collections::HashMap;
    use std::sync::{Arc, Mutex, OnceLock};
    static SCHEMAS: OnceLock<Mutex<HashMap<TypeId, Arc<Value>>>> = OnceLock::new();
    let mut map = SCHEMAS
        .get_or_init(Default::default)
        .lock()
        .unwrap_or_else(|e| e.into_inner());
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
pub(crate) fn check_schema(schema: &Value, value: &Value, code: &str, what: &str) -> Result<()> {
    crate::schema::validate_schema(schema, value).map_err(|issues| {
        Error::bad_request(code, format!("invalid {what}: {}", issues.join("; ")))
    })
}

#[cfg(feature = "schema")]
impl<F, Fut, R, A> EventHandler<(Fut, R, A, Args<A>)> for F
where
    F: Fn(Ctx, Args<A>) -> Fut + Send + Sync + 'static,
    Fut: Future<Output = R> + Send + 'static,
    R: IntoOps + 'static,
    A: DeserializeOwned + schemars::JsonSchema + Send + 'static,
{
    fn into_event(self) -> EventEntry {
        let schema = schema_of::<A>();
        let f: EventFn = Box::new(move |ctx, args| {
            check_schema(&schema, args, "invalid_args", "args")?;
            let a: A = deserialize(args, "invalid_args", "args")?;
            Ok(self(ctx, Args(a)).map(IntoOps::into_ops).boxed())
        });
        f.into()
    }
}

/// What a section render returns: `viewdat::Result<impl Into<Node>>`, or
/// `viewdat::Result<Option<impl Into<Node>>>` where `None` shows nothing (sections §2: not a failure, so no
/// fallback applies; a remote section's `Remote::view` returns one).
pub trait IntoSection: Send {
    /// The node, `None` for nothing to show, or an error.
    fn into_section(self) -> Result<Option<Node>>;
}
impl<N: Into<Node> + Send> IntoSection for Result<N> {
    fn into_section(self) -> Result<Option<Node>> {
        self.map(|n| Some(n.into()))
    }
}
impl<N: Into<Node> + Send> IntoSection for Result<Option<N>> {
    fn into_section(self) -> Result<Option<Node>> {
        self.map(|n| n.map(Into::into))
    }
}

/// A section render: `async fn(Ctx) -> Result<Node>` or
/// `async fn(Ctx, P) -> Result<Node>` (or `Result<Option<Node>>`, see [`IntoSection`]) with typed params `P: Deserialize`
/// (params that don't fit are an `invalid_params` expansion error).
pub trait SectionRender<M>: Send + Sync + 'static {
    #[doc(hidden)]
    fn into_render(self) -> RenderEntry;
}

/// A section's render function, and the JSON Schema of its params when it declares one ([`SectionParams`]).
#[doc(hidden)]
pub struct RenderEntry {
    pub(crate) render: RenderFn,
    pub(crate) schema: Option<Value>,
}

/// Typed section params that carry a JSON Schema: `async fn recs(ctx: Ctx, SectionParams(p): SectionParams<RecParams>)`
/// with `#[derive(Deserialize, JsonSchema)] struct RecParams { .. }`.
///
/// The schema is the section's `params` in the manifest ([`AppHandle::sections_manifest`](crate::AppHandle::sections_manifest)), and the
/// params are checked against it before serde runs (ranges, patterns, lengths),
/// like [`Args`]. A failure is an `invalid_params` expansion error.
#[cfg(feature = "schema")]
#[derive(Debug, Clone, PartialEq)]
pub struct SectionParams<P>(pub P);
impl<F, Fut, R> SectionRender<(Fut, R)> for F
where
    F: Fn(Ctx) -> Fut + Send + Sync + 'static,
    Fut: Future<Output = R> + Send + 'static,
    R: IntoSection + 'static,
{
    fn into_render(self) -> RenderEntry {
        RenderEntry {
            render: Box::new(move |ctx, _| Ok(self(ctx).map(IntoSection::into_section).boxed())),
            schema: None,
        }
    }
}
impl<F, Fut, R, P> SectionRender<(Fut, R, P)> for F
where
    F: Fn(Ctx, P) -> Fut + Send + Sync + 'static,
    Fut: Future<Output = R> + Send + 'static,
    R: IntoSection + 'static,
    P: DeserializeOwned + Send + 'static,
{
    fn into_render(self) -> RenderEntry {
        RenderEntry {
            render: Box::new(move |ctx, params| {
                let p: P = params_of(&params)?;
                Ok(self(ctx, p).map(IntoSection::into_section).boxed())
            }),
            schema: None,
        }
    }
}

fn params_of<P: DeserializeOwned>(params: &Value) -> std::result::Result<P, String> {
    serde_path_to_error::deserialize(params).map_err(|e| {
        let path = e.path().to_string();
        if path == "." {
            e.inner().to_string()
        } else {
            format!("{path}: {}", e.inner())
        }
    })
}

#[cfg(feature = "schema")]
impl<F, Fut, R, P> SectionRender<(Fut, R, P, SectionParams<P>)> for F
where
    F: Fn(Ctx, SectionParams<P>) -> Fut + Send + Sync + 'static,
    Fut: Future<Output = R> + Send + 'static,
    R: IntoSection + 'static,
    P: DeserializeOwned + schemars::JsonSchema + Send + 'static,
{
    fn into_render(self) -> RenderEntry {
        let schema = schema_of::<P>();
        let checked = schema.clone();
        RenderEntry {
            render: Box::new(move |ctx, params| {
                crate::schema::validate_schema(&checked, &params).map_err(|i| i.join("; "))?;
                let p: P = params_of(&params)?;
                Ok(self(ctx, SectionParams(p))
                    .map(IntoSection::into_section)
                    .boxed())
            }),
            schema: Some(schema),
        }
    }
}

// ── Channels (streaming §2) ─────────────────────────────────────────────────

/// What a channel's authorize function may return: `bool` or `viewdat::Result<bool>`.
pub trait IntoAuthorized: Send {
    /// Whether the subscription is allowed, or an error (treated as forbidden and logged).
    fn into_authorized(self) -> Result<bool>;
}
impl IntoAuthorized for bool {
    fn into_authorized(self) -> Result<bool> {
        Ok(self)
    }
}
impl IntoAuthorized for Result<bool> {
    fn into_authorized(self) -> Result<bool> {
        self
    }
}

/// What a theme resolver may return: the theme resource (protocol §15.2) as JSON, `None` for an
/// unknown id (`404 unknown_theme`), or a `viewdat::Result` of either (an `Err` is `500 internal`).
pub trait IntoTheme: Send {
    /// The resource, `None` for an unknown id, or an error.
    fn into_theme(self) -> Result<Option<Value>>;
}
impl IntoTheme for Option<Value> {
    fn into_theme(self) -> Result<Option<Value>> {
        Ok(self)
    }
}
impl IntoTheme for Value {
    fn into_theme(self) -> Result<Option<Value>> {
        Ok(Some(self))
    }
}
impl IntoTheme for Result<Option<Value>> {
    fn into_theme(self) -> Result<Option<Value>> {
        self
    }
}
impl IntoTheme for Result<Value> {
    fn into_theme(self) -> Result<Option<Value>> {
        self.map(Some)
    }
}
