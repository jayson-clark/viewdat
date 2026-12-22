//! # Viewdat server SDK for Rust
//!
//! Servers emit canonical JSON documents and op batches; Viewdat clients render
//! them with native components. This crate provides builders for nodes,
//! values, actions, and ops; an encoder that writes canonical JSON and checks
//! output against the client's catalog version; section expansion; a router
//! with typed handlers; a framework-agnostic HTTP core
//! ([`AppHandle::handle`]: `http::Request<Bytes>` → `http::Response<http::Body>`,
//! streaming progressive documents and live channels); an axum adapter
//! (feature `axum`); and test helpers.
//!
//! Features: `compression` (default: gzip/brotli responses and
//! gzip for SSE), `schema` (default: `Args` and
//! `Ctx::state_validated` check event args and state against the JSON
//! Schema `schemars` derives), `sealing` (default: sealed
//! server actions, `App::seal_keys` and `sealed(handler)`, protocol §7.3.1),
//! `axum` (`AppHandle::serve`, `into_service`, `into_router`), `redis`
//! (`RedisBackend`, the multi-instance channel backend), and `remote` (remote
//! sections, sections §8: `App::remote`, `Remote`, `App::forward_publishes_to`).
//!
//! The mode is production unless `VIEWDAT_MODE=development` (or
//! [`App::mode`]); production sends no message with a 5xx and strips what
//! an older client can't render.
//!
//! # Naming: getters and builders
//!
//! A name reads or sets, never both, on any type of a document tree
//! ([`Element`], [`Node`], [`SectionRef`], [`Defer`], [`Document`], [`Error`]), and
//! getters have no `get_` prefix (`error.status()`, `doc.state()`,
//! `element.prop("text")`). The values you build and then inspect (those types,
//! and the `ctx.section(..)` call that builds a [`SectionRef`]) set with `with_*`
//! (`node("Text").with_prop("text", "Hi")`, `Error::new("x").with_status(404)`,
//! `section("recs", ()).with_id("r")`). Types that are only ever built (the generated
//! components, [`App`], [`SectionDef`], ops, actions) keep bare setters and have no
//! getters; a context ([`Ctx`]) only has getters. A name may therefore be a
//! getter on a context and a bare setter on an app (`Ctx::mode()`, `App::mode(..)`):
//! no type has both. The `#[doc(hidden)]` `set_*` and `push_*` methods of
//! [`Element`] are for generated code.
//!
//! Typed component builders are generated from catalog.json with
//! `viewdat gen --lang rust --catalog catalog.json --out src/ui/components.rs`;
//! the generated `catalog()` embeds the catalog, so `App::new(components::catalog())` needs no file.
//!
//! ```
//! use viewdat::{node, ops, server, state, Concurrency};
//!
//! let remove = node("Button")
//!     .with_id("remove-A")
//!     .with_prop("label", "Remove")
//!     .with_prop("busy", state("removing-A"))
//!     .with_on("press", server("cart.remove").arg("sku", "A").pending("removing-A").concurrency(Concurrency::Drop));
//! let batch = viewdat::ops![ops::remove("item-A").if_exists(), ops::replace(remove)];
//! # let _ = batch;
//! ```

#![warn(missing_docs)]
#![forbid(unsafe_code)]
#![cfg_attr(docsrs, feature(doc_cfg))]

mod action;
mod app;
#[cfg(feature = "axum")]
mod axum;
mod catalog;
mod channels;
mod client;
#[cfg(feature = "compression")]
mod compress;
mod cors;
mod ctx;
mod diff;
mod document;
mod encode;
mod error;
mod expand;
pub mod http;
mod ids;
mod json;
mod node;
pub mod ops;
mod parse;
mod progressive;
#[cfg(feature = "redis")]
mod redis_backend;
#[cfg(feature = "remote")]
mod remote;
#[cfg(feature = "render-worker")]
pub mod render_worker;
mod schema;
#[cfg(feature = "sealing")]
mod seal;
mod sections_api;
mod stream;
mod testing;
mod user;
mod util;
mod value;
mod window;

/// The protocol version this SDK speaks: the `viewdat` of every document and the `Viewdat-Protocol` of every response.
pub(crate) const PROTOCOL_VERSION: &str = "1.0";
/// The protocol major version this SDK accepts from clients.
pub(crate) const PROTOCOL_MAJOR: u32 = 1;

pub use action::{
    Action, ActionKind, AppAction, Concurrency, NavigateAction, Presentation, RefreshAction,
    SendKeys, ServerAction, action, apply, back, navigate, open_url, refresh, sequence, server,
    set_state, toggle_state,
};
pub use app::{
    App, AppHandle, ChannelParams, DedupeStore, Dimension, EventHandler, IntoAuthorized, IntoOps,
    IntoRoute, IntoSection, IntoTheme, IntoVersion, IntoView, Route, SectionDef, SectionRender,
    Validate, ViewHandler,
};
#[cfg(feature = "schema")]
pub use app::{Args, SectionParams};
#[cfg(feature = "sealing")]
pub use app::{Sealed, sealed};
#[cfg(feature = "axum")]
pub use axum::ViewdatService;
pub use catalog::{Catalog, CatalogError};
pub use channels::{
    BoxFuture, ChannelBackend, Deliver, MemoryBackend, MemoryStats, PublishedBatch, Unlisten,
};
pub use client::ClientInfo;
pub use cors::Cors;
pub use ctx::{Ctx, SectionCall};
pub use diff::{DiffError, diff};
pub use document::Document;
pub use encode::{Encoder, Mode};
pub use error::{Error, Logger, Result, StderrLogger};
pub use node::{Defer, Element, Node, SectionRef, Str, defer, node, section};
pub use ops::{
    Animate, FormErrors, InsertOp, MoveOp, Op, Position, RemoveOp, ReplaceOp, RootOp, UpdateOp,
};
pub use parse::ParseError;
#[cfg(feature = "redis")]
pub use redis_backend::{RedisBackend, RedisBuilder};
#[cfg(feature = "remote")]
pub use remote::{ForwardTarget, Remote, RemoteTransport, sign_batch, verify_signature};
pub use schema::validate_schema;
#[cfg(feature = "schema")]
pub use schemars::{self, JsonSchema};
pub use serde_json::{Value, json};
pub use stream::{DeliveryInfo, OnDelivered, RendersPerPublish, StreamMetrics, StreamOptions};
pub use testing::{
    TestClient, TestEventRequest, TestProgressive, TestProgressiveRequest, TestStream,
    TestStreamRequest, TestView, TestViewRequest, find_node,
};
pub use user::{IntoUser, ViewdatUser};
pub use value::{
    EnvRef, IntoObject, Literal, Object, Prop, Responsive, StateRef, Token, env, literal, state,
};
pub use window::{Window, feed_window};

/// Args or params that accept anything (`async fn reset(ctx: Ctx, _: viewdat::NoArgs)`).
pub type NoArgs = serde::de::IgnoredAny;

/// Internals the SDK's own tests and benches reach. Not public API: no stability promise.
#[doc(hidden)]
pub mod __private {
    pub use crate::http::headers::{
        BROTLI_MIN_BYTES, COMPRESS_THRESHOLD, etag_of, pick_encoding_for,
    };
    pub use crate::json::{es_number, jcs};
    #[cfg(feature = "remote")]
    pub use crate::remote::{
        Envelope, Rewriter, RewrittenDocument, is_platform_path, split_section_id,
    };
    pub use crate::stream::{parse_channels, parse_last_event_id};
    pub use crate::util::encode_uri_component;

    /// Ops as a published batch encodes them: section references kept.
    pub fn source_ops(ops: &[crate::Op]) -> crate::Result<String> {
        crate::Encoder::new().source().ops(ops)
    }
}
