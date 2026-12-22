//! The app: an [`App`] builder (views, events, sections, channels, options)
//! that [`build`](App::build)s a frozen, cheap-to-clone [`AppHandle`].

mod defs;
mod handlers;
mod route;

pub use defs::{ChannelParams, DedupeStore, IntoRoute, Route, SectionDef};
pub(crate) use defs::{ChannelRoute, ViewHeaders};
#[cfg(feature = "schema")]
pub use handlers::{Args, SectionParams};
pub(crate) use handlers::{EventEntry, EventFuture};
pub use handlers::{
    EventHandler, IntoAuthorized, IntoOps, IntoSection, IntoTheme, IntoVersion, IntoView,
    SectionRender, ViewHandler,
};
pub use handlers::{Sealed, sealed};
pub(crate) use route::{PathParams, RoutePattern, find};

use crate::catalog::Catalog;
use crate::ctx::Ctx;
use crate::encode::Mode;
use crate::error::{Logger, Result, StderrLogger};
use crate::stream::Hub;
use crate::user::{ErasedUser, IntoUser, ViewdatUser};
use futures::FutureExt;
use futures::future::BoxFuture;
use std::collections::HashMap;
use std::future::Future;
use std::sync::{Arc, Mutex};

/// Context dimensions a view's or section's output depends on (http.md §7, sections §2).
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
#[non_exhaustive]
pub enum Dimension {
    /// `Viewdat-Locale`.
    Locale,
    /// `Viewdat-Timezone`.
    Timezone,
    /// `Viewdat-Platform`.
    Platform,
    /// `Viewdat-Catalog` (the client's catalog version).
    Catalog,
    /// The user's identity.
    User,
}

impl Dimension {
    pub(crate) fn name(self) -> &'static str {
        match self {
            Dimension::Locale => "locale",
            Dimension::Timezone => "timezone",
            Dimension::Platform => "platform",
            Dimension::Catalog => "catalog",
            Dimension::User => "user",
        }
    }
}

pub(crate) const ALL_DIMENSIONS: [Dimension; 5] = [
    Dimension::Locale,
    Dimension::Timezone,
    Dimension::Platform,
    Dimension::Catalog,
    Dimension::User,
];

/// Full validation of output against the catalog's schemas.
#[derive(Debug, Clone, Copy, PartialEq)]
#[non_exhaustive]
pub enum Validate {
    /// On in development, off in production (the default).
    Default,
    /// Every response.
    Always,
    /// No response (development still checks catalog compatibility).
    Never,
    /// Validates this fraction of production responses (`Sample(0.01)`).
    Sample(f64),
}

pub(crate) type AuthFn =
    Box<dyn Fn(Ctx) -> BoxFuture<'static, Result<Option<Arc<dyn ErasedUser>>>> + Send + Sync>;
pub(crate) type IdentityFn = Box<dyn Fn(&dyn ErasedUser) -> Option<String> + Send + Sync>;
pub(crate) type AuthorizeFn =
    Box<dyn Fn(Ctx, ChannelParams) -> BoxFuture<'static, Result<bool>> + Send + Sync>;
/// `authorize` of the section manifest and preview endpoints.
pub(crate) type AuthorizePreviewFn =
    Box<dyn Fn(Ctx) -> BoxFuture<'static, Result<bool>> + Send + Sync>;

/// The theme resolver (http.md §10): the decoded id, and an anonymous context.
pub(crate) type ThemeFn =
    Box<dyn Fn(Ctx, String) -> BoxFuture<'static, Result<Option<serde_json::Value>>> + Send + Sync>;

fn valid_section_name(name: &str) -> bool {
    name.split('.').all(|part| {
        let mut b = part.bytes();
        b.next().is_some_and(|c| c.is_ascii_lowercase()) && b.all(|c| c.is_ascii_alphanumeric())
    })
}

/// Everything the builder sets and a built app only reads.
pub(crate) struct Config {
    pub(crate) catalog: Arc<Catalog>,
    pub(crate) mode: Mode,
    /// Where the mode came from, for the one startup line.
    mode_source: &'static str,
    pub(crate) identity: Option<IdentityFn>,
    pub(crate) base_path: String,
    pub(crate) logger: Arc<dyn Logger>,
    pub(crate) auth: Option<AuthFn>,
    pub(crate) validate_output: Validate,
    pub(crate) max_body: usize,
    pub(crate) compress: bool,
    pub(crate) dedupe: Option<Box<dyn DedupeStore>>,
    pub(crate) build_id: String,
    pub(crate) views: Vec<RoutePattern<Route>>,
    /// Global events, routed by name on any path.
    pub(crate) events: HashMap<String, EventEntry>,
    pub(crate) sections: HashMap<String, SectionDef>,
    pub(crate) defer_timeout: std::time::Duration,
    pub(crate) channels: Vec<ChannelRoute>,
    pub(crate) stream: crate::stream::StreamOptions,
    #[cfg(feature = "axum")]
    pub(crate) shutdown_timeout: std::time::Duration,
    pub(crate) sealing: Option<Arc<crate::seal::Keys>>,
    pub(crate) cors: Option<crate::cors::Cors>,
    /// `authorize` of the section manifest and preview endpoints; `None`: the endpoints are off.
    pub(crate) authorize_preview: Option<AuthorizePreviewFn>,
    /// The theme resolver; `None`: there is no theme endpoint.
    pub(crate) themes: Option<ThemeFn>,
    /// Platforms whose views this app shows as remote sections (sections §8), by namespace.
    pub(crate) remotes: HashMap<String, crate::remote::Remote>,
    /// Hosts this app's published batches are forwarded to (sections §8.4).
    #[cfg(feature = "remote")]
    pub(crate) forward_publishes: Vec<crate::remote::ForwardTarget>,
}

/// A running app's state: the configuration, the stream tier, and the in-flight events.
pub(crate) struct Inner {
    config: Config,
    pub(crate) backend: Arc<dyn crate::channels::ChannelBackend>,
    pub(crate) hub: Arc<Hub>,
    /// Event requests being handled, by (identity, `Viewdat-Idempotency-Key`), so a retry waits for the
    /// first attempt's result (http.md §5).
    pub(crate) in_flight: Mutex<crate::http::InFlight>,
    #[cfg(feature = "remote")]
    pub(crate) forwards: Mutex<crate::remote::Forwards>,
}

impl std::ops::Deref for Inner {
    type Target = Config;
    fn deref(&self) -> &Config {
        &self.config
    }
}

/// A Viewdat app under construction: views, events, and sections over one catalog. Register
/// everything, then [`build`](App::build) it (or [`serve`](App::serve) it) into an [`AppHandle`].
///
/// ```no_run
/// # use viewdat::{App, Catalog, Ctx, Document, Route, node};
/// async fn home(_ctx: Ctx) -> viewdat::Result<Document> {
///     Ok(Document::new(node("Text").with_prop("text", "Hi")))
/// }
/// # fn main() -> viewdat::Result<()> {
/// let app = App::new(Catalog::from_file("catalog.json")?)
///     .view("/", home)
///     .build();
/// # let _ = app; Ok(()) }
/// ```
#[must_use]
pub struct App {
    pub(crate) cfg: Config,
}

impl std::fmt::Debug for App {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        self.cfg.debug(f, "App")
    }
}

impl Config {
    fn debug(&self, f: &mut std::fmt::Formatter<'_>, name: &str) -> std::fmt::Result {
        f.debug_struct(name)
            .field("mode", &self.mode)
            .field("base_path", &self.base_path)
            .field(
                "views",
                &self.views.iter().map(|r| &r.pattern).collect::<Vec<_>>(),
            )
            .field("sections", &self.sections.keys().collect::<Vec<_>>())
            .field(
                "channels",
                &self.channels.iter().map(|r| &r.pattern).collect::<Vec<_>>(),
            )
            .finish_non_exhaustive()
    }
}

impl App {
    /// An app for `catalog`. Mode defaults to [`Mode::from_env`]: production
    /// unless `VIEWDAT_MODE=development`.
    ///
    /// # Panics
    /// If `VIEWDAT_MODE` is set to something other than `development` or `production`.
    pub fn new(catalog: Catalog) -> App {
        App {
            cfg: Config {
                catalog: Arc::new(catalog),
                mode: Mode::from_env(),
                mode_source: if Mode::env_value().is_some() {
                    "VIEWDAT_MODE"
                } else {
                    "the default; set VIEWDAT_MODE=development for development"
                },
                identity: None,
                base_path: String::new(),
                logger: Arc::new(StderrLogger),
                auth: None,
                validate_output: Validate::Default,
                max_body: 1024 * 1024,
                compress: true,
                dedupe: None,
                build_id: String::new(),
                views: Vec::new(),
                events: HashMap::new(),
                sections: HashMap::new(),
                defer_timeout: crate::expand::DEFAULT_DEFER_TIMEOUT,
                channels: Vec::new(),
                stream: crate::stream::StreamOptions::default(),
                #[cfg(feature = "axum")]
                shutdown_timeout: std::time::Duration::from_secs(10),
                sealing: None,
                cors: None,
                authorize_preview: None,
                themes: None,
                remotes: HashMap::new(),
                #[cfg(feature = "remote")]
                forward_publishes: Vec::new(),
            },
        }
    }

    /// Freezes the app into a cheap-to-clone [`AppHandle`] that serves requests, publishes to
    /// channels, and hands out test clients. Logs the resolved mode once.
    pub fn build(self) -> AppHandle {
        let cfg = self.cfg;
        cfg.logger.info(&format!(
            "mode: {} (from {})",
            cfg.mode.as_str(),
            cfg.mode_source
        ));
        let backend: Arc<dyn crate::channels::ChannelBackend> = cfg
            .stream
            .backend
            .clone()
            .unwrap_or_else(|| Arc::new(crate::MemoryBackend::new()));
        let inner = Arc::new_cyclic(|weak| Inner {
            hub: Arc::new(Hub::new(weak.clone(), backend.clone(), cfg.stream.clone())),
            backend,
            in_flight: Mutex::default(),
            #[cfg(feature = "remote")]
            forwards: Mutex::default(),
            config: cfg,
        });
        AppHandle { inner }
    }

    // ── Options ─────────────────────────────────────────────────────────────

    /// Development fails responses on output bugs; production strips and logs.
    pub fn mode(mut self, mode: Mode) -> Self {
        self.cfg.mode = mode;
        self.cfg.mode_source = "App::mode";
        self
    }

    /// Path prefix the app is mounted at (`/ui`), when the framework doesn't strip it.
    pub fn base_path(mut self, base: impl Into<String>) -> Self {
        self.cfg.base_path = base.into().trim_end_matches('/').to_owned();
        self
    }

    /// Where the SDK logs (default: [`StderrLogger`](crate::StderrLogger)).
    pub fn logger(mut self, logger: impl Logger + 'static) -> Self {
        self.cfg.logger = Arc::new(logger);
        self
    }

    /// Resolves the user for each request; `ctx.user::<U>()` returns it. The
    /// user's identity ([`App::identity`], else [`ViewdatUser::id`]), read with
    /// `ctx.identity()?`, is the stream's per-user limit and `user` variant, and
    /// part of version-function ETags (http.md §3.1). It is resolved only where
    /// something needs it: a user without one works until then. Return
    /// `Error::unauthorized()` (401) or `Error::forbidden()` (403) to reject the request.
    ///
    /// An app with visitors who aren't signed in returns `Option<U>`: `None` is an anonymous request, as without
    /// an auth hook. Giving them all one id instead (`"guest"`) makes them one user, who share what is rendered per user.
    ///
    /// ```no_run
    /// # use viewdat::{App, Ctx};
    /// # fn f(app: App) -> App {
    /// app.auth(|ctx: Ctx| async move {
    ///     let user: Option<String> = ctx.header("x-user").map(str::to_owned);
    ///     Ok(user)
    /// })
    /// # }
    /// ```
    pub fn auth<F, Fut, U>(mut self, auth: F) -> Self
    where
        F: Fn(Ctx) -> Fut + Send + Sync + 'static,
        Fut: Future<Output = Result<U>> + Send + 'static,
        U: IntoUser,
    {
        self.cfg.auth = Some(Box::new(move |ctx| {
            auth(ctx)
                .map(|r| r.map(|u| u.into_user().map(|u| Arc::new(u) as Arc<dyn ErasedUser>)))
                .boxed()
        }));
        self
    }

    /// Which stable key identifies a user, when the user type's
    /// [`ViewdatUser::id`] doesn't say (returns `None`) or isn't the key you
    /// want. `U` is the type the auth hook returns; a user of another type
    /// fails the request with `500 internal` and a logged configuration error.
    ///
    /// ```no_run
    /// # use viewdat::{App, Ctx, Value};
    /// # fn f(app: App) -> App {
    /// app.auth(|ctx: Ctx| async move { Ok(Value::Null) })
    ///     .identity(|claims: &Value| claims["email"].as_str().unwrap_or_default().to_owned())
    /// # }
    /// ```
    pub fn identity<U, F>(mut self, identity: F) -> Self
    where
        U: ViewdatUser,
        F: Fn(&U) -> String + Send + Sync + 'static,
    {
        self.cfg.identity = Some(Box::new(move |u: &dyn ErasedUser| {
            u.as_any().downcast_ref::<U>().map(&identity)
        }));
        self
    }

    /// The keys of sealed args (protocol §7.3.1), as `(kid, secret)` pairs: the first seals
    /// (`server(..).seal()`), every one opens ([`sealed`] handlers), so a key is rotated by
    /// adding the new one second, deploying, then moving it first and deploying again. A `kid` is 1 to 32 characters from `A-Za-z0-9_-`; a secret
    /// is at least 32 bytes (UTF-8) of high-entropy text (the base64 of 32 random bytes, say).
    /// Call it before registering sealed handlers.
    ///
    /// # Panics
    /// At startup, on no keys, a malformed or duplicate `kid`, or a short secret.
    pub fn seal_keys<K: Into<String>, S: Into<String>>(
        mut self,
        keys: impl IntoIterator<Item = (K, S)>,
    ) -> Self {
        let keys = keys
            .into_iter()
            .map(|(k, s)| (k.into(), s.into()))
            .collect();
        match crate::seal::Keys::new(keys) {
            Ok(k) => self.cfg.sealing = Some(Arc::new(k)),
            Err(e) => panic!("viewdat: {e}"),
        }
        self
    }

    /// The CORS helper (http.md §9): off unless set.
    pub fn cors(mut self, cors: crate::cors::Cors) -> Self {
        self.cfg.cors = Some(cors);
        self
    }

    /// Turns on the section manifest and preview endpoints, `GET /_viewdat/sections` and
    /// `POST /_viewdat/sections/{name}/preview` (sections §6.2). They are off by default, and
    /// `authorize` is required: it gets the request's context (after the app's `auth`) and
    /// returns `bool` or `viewdat::Result<bool>`; `false` is `403 forbidden`.
    ///
    /// ```no_run
    /// # use viewdat::{App, Ctx};
    /// # fn f(app: App) -> App {
    /// app.authorize_preview(|ctx: Ctx| async move { ctx.header("authorization") == Some("Bearer editor") })
    /// # }
    /// ```
    pub fn authorize_preview<F, Fut, R>(mut self, authorize: F) -> Self
    where
        F: Fn(Ctx) -> Fut + Send + Sync + 'static,
        Fut: Future<Output = R> + Send + 'static,
        R: IntoAuthorized + 'static,
    {
        self.cfg.authorize_preview = Some(Box::new(move |ctx| {
            authorize(ctx).map(IntoAuthorized::into_authorized).boxed()
        }));
        self
    }

    /// Serves themes (protocol §15) at `GET {base}/_viewdat/themes/{id}` (http.md §10). `resolver` gets
    /// the decoded id and an anonymous context (no user, no `Viewdat-*` headers: the response is
    /// public and cached by id), and returns the theme resource as JSON (`{ "tokens": .., "dark": ..,
    /// "fonts": .. }`), or `None` for an unknown id (`404 unknown_theme`). Ids are immutable, so
    /// give changed content a new id. In development a theme the catalog doesn't declare is `500 invalid_output`.
    ///
    /// ```no_run
    /// # use viewdat::{App, Ctx, json};
    /// # fn f(app: App) -> App {
    /// app.themes(|_ctx: Ctx, id: String| async move {
    ///     (id == "brand@7").then(|| json!({ "tokens": { "tone": { "primary": "#1D4ED8" } } }))
    /// })
    /// # }
    /// ```
    pub fn themes<F, Fut, R>(mut self, resolver: F) -> Self
    where
        F: Fn(Ctx, String) -> Fut + Send + Sync + 'static,
        Fut: Future<Output = R> + Send + 'static,
        R: IntoTheme + 'static,
    {
        self.cfg.themes = Some(Box::new(move |ctx, id| {
            resolver(ctx, id).map(IntoTheme::into_theme).boxed()
        }));
        self
    }

    /// Full output validation (default: development only).
    pub fn validate_output(mut self, v: Validate) -> Self {
        self.cfg.validate_output = v;
        self
    }

    /// Maximum event request body size. Default 1 MiB.
    pub fn max_body_bytes(mut self, n: usize) -> Self {
        self.cfg.max_body = n;
        self
    }

    /// gzip/brotli responses over 1 KiB (http.md §8). Default on; turn off when a proxy compresses.
    pub fn compress(mut self, on: bool) -> Self {
        self.cfg.compress = on;
        self
    }

    /// Remembers event responses by `Viewdat-Idempotency-Key` (http.md §5). Concurrent retries of one event
    /// wait for the first attempt's result.
    pub fn dedupe(mut self, store: impl DedupeStore) -> Self {
        self.cfg.dedupe = Some(Box::new(store));
        self
    }

    /// Mixed into version-function ETags, so a deploy that changes rendering invalidates them.
    pub fn build_id(mut self, id: impl Into<String>) -> Self {
        self.cfg.build_id = id.into();
        self
    }

    /// Default timeout of a [`defer`](crate::defer) render (streaming §1.3). Default 30 s.
    pub fn defer_timeout(mut self, timeout: std::time::Duration) -> Self {
        self.cfg.defer_timeout = timeout;
        self
    }

    /// Live channels: backend, SSE timing, metrics (streaming §2).
    pub fn stream(mut self, options: crate::stream::StreamOptions) -> Self {
        self.cfg.stream = options;
        self
    }

    /// Authorizes subscriptions to the channels matching `pattern`: literal
    /// segments and `:param` segments separated by `/` (`"order/:id"`), and
    /// optionally a last `*` segment matching the rest of the name, slashes
    /// included (`params["*"]`; `"*"` alone matches every channel). The first
    /// matching pattern decides; a channel no pattern matches is forbidden.
    /// `authorize` gets the stream request's context (`ctx.user::<U>()`) and
    /// returns `bool` or `viewdat::Result<bool>`. Registering a channel turns on the
    /// `/_viewdat/stream` endpoint.
    ///
    /// ```no_run
    /// # use viewdat::{App, ChannelParams, Ctx};
    /// # fn f(app: App) -> App {
    /// app.channel("order/:id", |ctx: Ctx, p: ChannelParams| async move {
    ///     Ok(ctx.user::<String>()? == &p["id"])
    /// })
    /// # }
    /// ```
    ///
    /// # Panics
    /// If the pattern is empty or registered twice.
    pub fn channel<F, Fut, R>(mut self, pattern: &str, authorize: F) -> Self
    where
        F: Fn(Ctx, ChannelParams) -> Fut + Send + Sync + 'static,
        Fut: Future<Output = R> + Send + 'static,
        R: IntoAuthorized + 'static,
    {
        assert!(
            !pattern.is_empty(),
            "viewdat: a channel pattern must not be empty"
        );
        assert!(
            !self.cfg.channels.iter().any(|r| r.pattern == pattern),
            "viewdat: channel \"{pattern}\" is registered twice"
        );
        self.cfg.channels.push(ChannelRoute::new(
            pattern,
            Box::new(move |ctx, params| {
                authorize(ctx, params)
                    .map(IntoAuthorized::into_authorized)
                    .boxed()
            }),
        ));
        self
    }

    // ── Registration ────────────────────────────────────────────────────────

    /// Registers a view at a path pattern (`/p/:slug`), with a handler or a [`Route`]
    /// (which carries the events posted to the view).
    ///
    /// # Panics
    /// If the pattern is registered twice, or one of the view's events is sealed before
    /// [`App::seal_keys`].
    pub fn view<M>(mut self, path: &str, def: impl IntoRoute<M>) -> Self {
        let route = RoutePattern::new(path, ());
        assert!(
            !self.cfg.views.iter().any(|r| r.same_shape(&route)),
            "viewdat: view \"{path}\" is registered twice"
        );
        let mut def = def.into_route();
        for (name, entry) in &def.events {
            self.check_sealed(name, entry);
        }
        def.headers = Some(crate::http::view_headers(
            def.varies.as_deref(),
            def.cache.as_deref(),
        ));
        route::insert(&mut self.cfg.views, RoutePattern::new(path, def));
        self
    }

    /// Registers a global event, routed by name on any path (http.md §4): the events a
    /// [section](SectionDef)'s output sends (sections §5), or any event not tied to one view.
    /// A view's own events are registered with [`Route::event`].
    ///
    /// # Panics
    /// If the name isn't namespaced (`recs.dismiss`) or is registered twice.
    pub fn event<M>(mut self, name: &str, handler: impl EventHandler<M>) -> Self {
        let entry = handler.into_event();
        self.check_sealed(name, &entry);
        assert!(
            name.contains('.'),
            "viewdat: global event \"{name}\" must be namespaced (e.g. \"recs.dismiss\")"
        );
        assert!(
            !self.cfg.events.contains_key(name),
            "viewdat: global event \"{name}\" is registered twice"
        );
        self.cfg.events.insert(name.to_owned(), entry);
        self
    }

    /// Registers a section that references can name (spec/sections.md).
    ///
    /// # Panics
    /// If the name isn't camelCase or `namespace.name`, or the section is registered twice.
    pub fn section(mut self, name: &str, def: SectionDef) -> Self {
        assert!(
            valid_section_name(name),
            "viewdat: section name \"{name}\" must be camelCase or namespace.name"
        );
        assert!(
            !self.cfg.sections.contains_key(name),
            "viewdat: section \"{name}\" is registered twice"
        );
        self.cfg.sections.insert(name.to_owned(), def);
        self
    }

    /// Registers another Viewdat server, the platform, whose views this app shows as remote sections
    /// (sections §8). Its ids, state keys, events, and channels go under its namespace (`acme/`); events
    /// named `acme/...` are forwarded to it, and batches it signs are accepted at
    /// `POST {base}/_viewdat/remote/acme/publish` and published on `acme/{channel}` (subscribing to them
    /// needs a [`channel`](App::channel) pattern, like any channel). Show one of its views from a section's
    /// render with [`Remote::view`](crate::Remote::view).
    ///
    /// # Panics
    /// If a remote with the same namespace is already registered.
    #[cfg(feature = "remote")]
    pub fn remote(mut self, remote: crate::remote::Remote) -> Self {
        let ns = remote.ns.to_string();
        assert!(
            !self.cfg.remotes.contains_key(&ns),
            "viewdat: remote \"{ns}\" is registered twice"
        );
        self.cfg.remotes.insert(ns, remote);
        self
    }

    /// On a platform whose views other servers show as remote sections (sections §8.4): every batch
    /// published on a channel the target takes is also posted, signed, to that host, after it is published
    /// here (in a task of its own: `publish` doesn't wait for hosts). Call it once per host.
    #[cfg(feature = "remote")]
    pub fn forward_publishes(mut self, target: crate::remote::ForwardTarget) -> Self {
        self.cfg.forward_publishes.push(target);
        self
    }

    /// A sealed handler needs the app's keys first (protocol §7.3.1: a startup error).
    fn check_sealed(&self, name: &str, entry: &EventEntry) {
        assert!(
            !entry.sealed || self.cfg.sealing.is_some(),
            "viewdat: event \"{name}\" is sealed, but the app has no seal keys: call App::seal_keys before registering it"
        );
    }
}

/// A built app: cheap to clone (it is an `Arc`), `Send + Sync`, and what [`Ctx::app`] returns.
/// Handle requests with [`handle`](AppHandle::handle) (or mount it in axum with
/// `into_service`/`into_router`, or [`serve`](AppHandle::serve) it), publish to channels with
/// [`publish`](AppHandle::publish), and test with [`test`](AppHandle::test).
#[derive(Clone)]
pub struct AppHandle {
    pub(crate) inner: Arc<Inner>,
}

impl std::fmt::Debug for AppHandle {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        self.inner.debug(f, "AppHandle")
    }
}

impl AppHandle {
    /// The app's catalog.
    pub fn catalog(&self) -> &Catalog {
        &self.inner.catalog
    }

    /// The registered sections (for a manifest, sections §6).
    pub fn sections(&self) -> impl Iterator<Item = (&str, &SectionDef)> {
        self.inner.sections.iter().map(|(k, v)| (k.as_str(), v))
    }
}
