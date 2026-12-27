//! Registered definitions: views (with their events), sections, channel
//! patterns, and the dedupe store.

use super::handlers::{
    EventEntry, EventHandler, IntoVersion, RenderEntry, RenderFn, SectionRender, VersionFn, ViewFn,
    ViewHandler,
};
use super::{AuthorizeFn, Dimension};
use crate::ctx::Ctx;
use futures::FutureExt;
use futures::future::BoxFuture;
use http::HeaderValue;
use serde_json::Value;
use std::future::Future;

/// A view with options and the events posted to it:
/// `Route::new(cart).version(cart_version).varies([..]).cache("..").event("cart.remove", remove)`.
///
/// (Named `Route`, like [`SectionDef`], because a catalog may well have a `View`
/// component, and the generated component builders would then clash with this type.)
#[must_use]
pub struct Route {
    pub(crate) render: ViewFn,
    pub(crate) version: Option<VersionFn>,
    pub(crate) varies: Option<Vec<Dimension>>,
    pub(crate) cache: Option<String>,
    pub(crate) events: Vec<(String, EventEntry)>,
    /// `Vary` and `Cache-Control`, computed once when the view is registered.
    pub(crate) headers: Option<ViewHeaders>,
}

/// The response headers every response of a view carries (http.md §7).
#[derive(Clone)]
pub(crate) struct ViewHeaders {
    pub(crate) vary: HeaderValue,
    /// `None` for a `304` that can't say: a cache then keeps the one it has.
    pub(crate) cache_control: Option<HeaderValue>,
}

impl std::fmt::Debug for Route {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("Route")
            .field("version", &self.version.is_some())
            .field("varies", &self.varies)
            .field("cache", &self.cache)
            .field(
                "events",
                &self.events.iter().map(|(n, _)| n).collect::<Vec<_>>(),
            )
            .finish_non_exhaustive()
    }
}

impl Route {
    /// A view rendered by `handler`.
    pub fn new<M>(handler: impl ViewHandler<M>) -> Self {
        Route {
            render: handler.into_view_fn(),
            version: None,
            varies: None,
            cache: None,
            events: Vec::new(),
            headers: None,
        }
    }

    /// A cheap version of the view's data (`updatedAt`); a match answers
    /// 304 before rendering (http.md §3.1).
    pub fn version<F, Fut, V>(mut self, version: F) -> Self
    where
        F: Fn(Ctx) -> Fut + Send + Sync + 'static,
        Fut: Future<Output = V> + Send + 'static,
        V: IntoVersion + 'static,
    {
        self.version = Some(Box::new(move |ctx| {
            version(ctx).map(IntoVersion::into_version).boxed()
        }));
        self
    }

    /// What the output depends on (http.md §7). Default: everything, including the user.
    pub fn varies(mut self, varies: impl IntoIterator<Item = Dimension>) -> Self {
        self.varies = Some(varies.into_iter().collect());
        self
    }

    /// `Cache-Control`; forced `private` when `varies` includes `User`.
    /// Default `private, no-cache` (or `no-cache` with `varies`).
    pub fn cache(mut self, cache: impl Into<String>) -> Self {
        self.cache = Some(cache.into());
        self
    }

    /// An event posted to this view's path (http.md §4): `.event("cart.remove", remove)`. The
    /// handler is `async fn(Ctx)` or `async fn(Ctx, A)` with `A: Deserialize`, and returns ops.
    /// Events no view claims are registered with [`App::event`](crate::App::event).
    ///
    /// # Panics
    /// If the view already has an event of this name, or a sealed handler comes before
    /// [`App::seal_keys`](crate::App::seal_keys) (checked when the view is registered).
    pub fn event<M>(mut self, name: impl Into<String>, handler: impl EventHandler<M>) -> Self {
        let name = name.into();
        assert!(
            !self.events.iter().any(|(n, _)| *n == name),
            "viewdat: event \"{name}\" is registered twice on one view"
        );
        self.events.push((name, handler.into_event()));
        self
    }
}

/// `.view(path, handler)` takes a handler or a [`Route`].
pub trait IntoRoute<M> {
    /// The route.
    fn into_route(self) -> Route;
}
impl IntoRoute<()> for Route {
    fn into_route(self) -> Route {
        self
    }
}
impl<M, H: ViewHandler<M>> IntoRoute<(M,)> for H {
    fn into_route(self) -> Route {
        Route::new(self)
    }
}

/// A registered section: `SectionDef::new(render).varies([..]).meta(json!(..))`.
#[must_use]
pub struct SectionDef {
    pub(crate) render: RenderFn,
    pub(crate) schema: Option<Value>,
    pub(crate) varies: Option<Vec<Dimension>>,
    pub(crate) meta: Option<Value>,
}

impl std::fmt::Debug for SectionDef {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("SectionDef")
            .field("varies", &self.varies)
            .field("meta", &self.meta)
            .finish_non_exhaustive()
    }
}

impl SectionDef {
    /// A section rendered by `render`.
    pub fn new<M>(render: impl SectionRender<M>) -> Self {
        let RenderEntry { render, schema } = render.into_render();
        SectionDef {
            render,
            schema,
            varies: None,
            meta: None,
        }
    }
    /// What the output depends on (sections §2). Default: everything.
    pub fn varies(mut self, varies: impl IntoIterator<Item = Dimension>) -> Self {
        self.varies = Some(varies.into_iter().collect());
        self
    }
    /// For editors: label, category, icon (sections §6).
    pub fn meta(mut self, meta: Value) -> Self {
        self.meta = Some(meta);
        self
    }
}

/// The params a channel pattern captured: `:name` segments, and `*` for a trailing wildcard.
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct ChannelParams(pub(crate) Vec<(String, String)>);

impl ChannelParams {
    /// A param's value (`"*"` for the trailing wildcard).
    pub fn get(&self, name: &str) -> Option<&str> {
        self.0
            .iter()
            .find(|(k, _)| k == name)
            .map(|(_, v)| v.as_str())
    }
    /// Every param, in pattern order.
    pub fn iter(&self) -> impl Iterator<Item = (&str, &str)> {
        self.0.iter().map(|(k, v)| (k.as_str(), v.as_str()))
    }
}

impl std::ops::Index<&str> for ChannelParams {
    type Output = str;
    /// # Panics
    /// If the pattern has no such param.
    fn index(&self, name: &str) -> &str {
        self.get(name)
            .unwrap_or_else(|| panic!("viewdat: the channel pattern has no param \"{name}\""))
    }
}

pub(crate) enum ChanSeg {
    Lit(String),
    Param(String),
    Rest,
}

pub(crate) struct ChannelRoute {
    pub(crate) pattern: String,
    segs: Vec<ChanSeg>,
    pub(crate) authorize: AuthorizeFn,
}

impl ChannelRoute {
    /// A route for `pattern`: literal segments, `:param` segments, and a last `*` segment for the rest.
    pub(crate) fn new(pattern: &str, authorize: AuthorizeFn) -> Self {
        let parts: Vec<&str> = pattern.split('/').collect();
        let segs = parts
            .iter()
            .enumerate()
            .map(|(i, seg)| match seg.strip_prefix(':') {
                Some(name) if !name.is_empty() => ChanSeg::Param(name.to_owned()),
                _ if *seg == "*" && i + 1 == parts.len() => ChanSeg::Rest,
                _ => ChanSeg::Lit((*seg).to_owned()),
            })
            .collect();
        ChannelRoute {
            pattern: pattern.to_owned(),
            segs,
            authorize,
        }
    }

    pub(crate) fn matches(&self, channel: &str) -> Option<ChannelParams> {
        let mut params = Vec::new();
        let mut rest = Some(channel);
        for (i, seg) in self.segs.iter().enumerate() {
            let r = rest?;
            if let ChanSeg::Rest = seg {
                if r.is_empty() {
                    return None;
                }
                params.push(("*".to_owned(), r.to_owned()));
                rest = None;
                debug_assert_eq!(i + 1, self.segs.len());
                break;
            }
            let (part, tail) = match r.split_once('/') {
                Some((p, t)) => (p, Some(t)),
                None => (r, None),
            };
            match seg {
                ChanSeg::Lit(l) if l == part => {}
                ChanSeg::Param(name) if !part.is_empty() => {
                    params.push((name.clone(), part.to_owned()))
                }
                _ => return None,
            }
            rest = tail;
        }
        rest.is_none().then_some(ChannelParams(params))
    }
}

/// Remembers event responses by `Viewdat-Idempotency-Key` so retried requests aren't
/// applied twice (http.md §5). Scope keys by user: idempotency keys come from clients.
pub trait DedupeStore: Send + Sync + 'static {
    /// The response body stored for `idempotency_key`, if any.
    fn get<'a>(&'a self, idempotency_key: &'a str, ctx: &'a Ctx) -> BoxFuture<'a, Option<String>>;
    /// Stores the response body for `idempotency_key`.
    fn set<'a>(
        &'a self,
        idempotency_key: &'a str,
        ctx: &'a Ctx,
        body: &'a str,
    ) -> BoxFuture<'a, ()>;
}
