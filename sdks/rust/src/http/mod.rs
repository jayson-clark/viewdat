//! The HTTP transport (spec/http.md), framework-agnostic:
//! [`AppHandle::handle`] turns an `http::Request<Bytes>` into an `http::Response<Body>`.

mod body;
mod event;
pub(crate) mod headers;
pub(crate) mod request;
pub(crate) mod respond;
mod sse;
mod theme;
mod view;

pub use crate::progressive::NDJSON_CONTENT_TYPE;
pub use body::Body;
pub use respond::CONTENT_TYPE_JSON as CONTENT_TYPE;

pub(crate) use event::InFlight;
pub(crate) use headers::{accepts_gzip, view_headers};
#[cfg(feature = "axum")]
pub(crate) use request::payload_too_large;
pub(crate) use request::{
    EventRequest, User, check_body_size, check_event_headers, method_not_allowed,
    parse_event_request, parse_query, raw_query_param,
};

use crate::app::{AppHandle, PathParams, Validate};
use crate::client::ParsedClient;
use crate::ctx::{Ctx, CtxInner};
use crate::encode::{Encoder, Mode};
use crate::error::{Error, Result};
use bytes::Bytes;
use futures::FutureExt;
use http::header::{ACCEPT, ACCEPT_ENCODING, CACHE_CONTROL, CONTENT_TYPE as CT, ETAG, VARY};
use http::{HeaderMap, HeaderValue, Method, Response};
use std::sync::{Arc, OnceLock};

fn rand_unit() -> f64 {
    use std::cell::Cell;
    thread_local!(static SEED: Cell<u64> = Cell::new(
        std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).map(|d| d.as_nanos() as u64).unwrap_or(0x9e3779b97f4a7c15) | 1
    ));
    SEED.with(|s| {
        let mut x = s.get();
        x ^= x << 13;
        x ^= x >> 7;
        x ^= x << 17;
        s.set(x);
        (x >> 11) as f64 / (1u64 << 53) as f64
    })
}

/// HTTP/2 may send one `Cookie` header per cookie: joined as HTTP/1.1 sends them (RFC 9113 §8.2.3),
/// so `header("cookie")` has them all.
fn join_cookies(headers: &mut http::HeaderMap) {
    if headers.get_all(http::header::COOKIE).iter().count() < 2 {
        return;
    }
    let parts: Vec<&[u8]> = (headers.get_all(http::header::COOKIE).iter())
        .map(|v| v.as_bytes())
        .collect();
    if let Ok(all) = http::HeaderValue::from_bytes(&parts.join(&b"; "[..])) {
        headers.insert(http::header::COOKIE, all);
    }
}

impl AppHandle {
    pub(crate) fn should_validate(&self, force: bool) -> bool {
        if force {
            return true;
        }
        match self.inner.validate_output {
            Validate::Default => self.inner.mode == Mode::Development,
            Validate::Always => true,
            Validate::Never => false,
            Validate::Sample(p) => rand_unit() < p,
        }
    }

    /// The encoder of a response to this request's view or event: sealed actions are sealed
    /// (protocol §7.3.1) with the request's routed path.
    pub(crate) fn encoder_for(&self, ctx: &Ctx, force_validate: bool) -> Encoder<'_> {
        self.encoder(ctx.client_info(), force_validate).sealing(
            self.inner.sealing.clone(),
            crate::seal::routed_path(&ctx.inner.rel),
        )
    }

    /// An encoder with no path to bind a seal to: a sealed action fails, unless [`Encoder::sealing`] or
    /// [`Encoder::preview`] says otherwise.
    pub(crate) fn encoder(&self, client: &ParsedClient, force_validate: bool) -> Encoder<'_> {
        Encoder::with_catalog(&self.inner.catalog)
            .version(client.catalog_version)
            .mode(self.inner.mode)
            .validate(self.should_validate(force_validate))
            .logger(&*self.inner.logger)
    }

    /// The request's context, after the app's auth hook (or with `user` in its place).
    pub(crate) async fn context(
        &self,
        parts: http::request::Parts,
        rel: String,
        params: PathParams,
        user: User,
        section_id: Option<String>,
    ) -> Result<Ctx> {
        let client = ParsedClient::from_headers(&parts.headers, &self.inner.catalog)?;
        let ctx = self.ctx_of(parts, rel, params, client, section_id);
        let user = match (user, &self.inner.auth) {
            (Some(u), _) => Some(u),
            (None, Some(auth)) => auth(ctx.clone()).await?,
            (None, None) => None,
        };
        if let Some(u) = user {
            let _ = ctx.inner.user.set(u);
        }
        Ok(ctx)
    }

    /// A context with no user: the auth hook isn't run.
    pub(crate) fn ctx_of(
        &self,
        parts: http::request::Parts,
        rel: String,
        params: PathParams,
        client: ParsedClient,
        section_id: Option<String>,
    ) -> Ctx {
        Ctx {
            inner: Arc::new(CtxInner {
                app: self.inner.clone(),
                parts,
                rel,
                params,
                client,
                user: OnceLock::new(),
                identity: OnceLock::new(),
                path: OnceLock::new(),
                query: OnceLock::new(),
                event: OnceLock::new(),
            }),
            section_id: section_id.map(Arc::from),
            depth: 0,
            env: None,
            reads: None,
            // Only apps with remotes collect what remote sections add (sections §8.1).
            #[cfg(feature = "remote")]
            remote: (!self.inner.remotes.is_empty()).then(crate::remote::SinkRef::default),
            #[cfg(not(feature = "remote"))]
            remote: crate::ctx::NoSink,
        }
    }

    // ── The handler ─────────────────────────────────────────────────────────

    /// Handles one request: `GET`/`HEAD` loads a view, `POST` runs an event
    /// (http.md §3–§6), and with channels registered `GET /_viewdat/stream`
    /// opens a live connection (streaming §2.2). The request body must already
    /// be read; one larger than the limit (default 1 MiB) is answered with 413.
    ///
    /// Progressive documents (NDJSON) and stream connections come back as a
    /// streamed [`Body`]: send it as it is produced (hyper and axum do) and
    /// drop it when the client disconnects, which cancels deferred renders or
    /// closes the connection. Every other response is complete
    /// ([`Body::into_bytes`]). With [`App::cors`](crate::App::cors), it also answers
    /// preflights and adds the CORS headers. Needs a tokio runtime.
    pub async fn handle(&self, req: http::Request<Bytes>) -> Response<Body> {
        let Some(cors) = &self.inner.cors else {
            return self.handle_request(req).await;
        };
        // The CORS helper (http.md §9): a preflight from a listed origin is answered before routing and authentication.
        let origin = cors.allowed(req.headers()).map(str::to_owned);
        if let Some(res) = cors.preflight(req.method(), req.headers(), origin.as_deref()) {
            return res;
        }
        let mut res = self.handle_request(req).await;
        cors.decorate(&mut res, origin.as_deref());
        res
    }

    async fn handle_request(&self, req: http::Request<Bytes>) -> Response<Body> {
        let (mut parts, body) = req.into_parts();
        join_cookies(&mut parts.headers);
        let accept_encoding = parts.headers.get(ACCEPT_ENCODING).cloned();
        let ae = accept_encoding.as_ref().and_then(|v| v.to_str().ok());
        // For the log line of a 5xx.
        let (method, uri) = (parts.method.clone(), parts.uri.clone());
        let head = method == Method::HEAD;
        let event = OnceLock::<String>::new();
        let fut = async {
            let path = parts.uri.path();
            if !self.inner.channels.is_empty()
                && self
                    .rel_path(path)
                    .is_ok_and(|rel| rel == "/_viewdat/stream")
            {
                if parts.method != Method::GET {
                    return Err(method_not_allowed(&parts.method, "GET"));
                }
                return self.open_stream(parts, None).await;
            }
            // A platform's signed channel batch (sections §8.4).
            #[cfg(feature = "remote")]
            if let Some(remote) = self.remote_publish_route(path) {
                if parts.method != Method::POST {
                    return Err(method_not_allowed(&parts.method, "POST"));
                }
                // Read within the body limit before the signature is checked.
                check_body_size(&parts.headers, &body, self.inner.max_body)?;
                let signature = parts
                    .headers
                    .get("viewdat-signature")
                    .and_then(|v| v.to_str().ok());
                let (channel, ops) = remote.receive_batch(signature, &body)?;
                self.publish(channel, ops).await?;
                let mut h = respond::headers();
                h.insert(
                    respond::VIEWDAT_PROTOCOL,
                    HeaderValue::from_static(crate::PROTOCOL_VERSION),
                );
                return Ok(full(respond::build(204, h, Bytes::new())));
            }
            if let Some(id) = self.theme_route(path) {
                return self.handle_theme(parts, id, ae).await;
            }
            if let Some(route) = self.sections_route(path) {
                return self.handle_sections(parts, body, route, ae).await;
            }
            if method == Method::GET || head {
                let progressive = !head
                    && crate::progressive::accepts_ndjson(
                        parts.headers.get(ACCEPT).and_then(|v| v.to_str().ok()),
                    );
                let out = self.run_view(parts, None, false, progressive).await?;
                let mut h = respond::headers();
                h.insert(VARY, out.vary);
                h.insert(CACHE_CONTROL, out.cache_control);
                if let Some(etag) = out.etag {
                    h.insert(ETAG, etag);
                }
                return Ok(match (out.body, out.parts) {
                    // 304 and 204 (an empty view): no body, no content type or encoding.
                    (None, _) => {
                        h.insert(
                            respond::VIEWDAT_PROTOCOL,
                            HeaderValue::from_static(crate::PROTOCOL_VERSION),
                        );
                        full(respond::build(out.status, h, Bytes::new()))
                    }
                    (Some(first), Some(p)) => self.respond_progressive(ae, first, p, h),
                    (Some(body), None) => full(self.respond(ae, 200, body, h, head).await),
                });
            }
            if method == Method::POST {
                check_event_headers(&parts.headers)?;
                check_body_size(&parts.headers, &body, self.inner.max_body)?;
                let req = parse_event_request(&body)?;
                let _ = event.set(req.event.clone());
                let idempotency_key = parts
                    .headers
                    .get("viewdat-idempotency-key")
                    .and_then(|v| v.to_str().ok())
                    .map(str::to_owned);
                // On its own task: a client that disconnects drops this future, which would stop the handler halfway.
                let app = self.clone();
                let run = tokio::spawn(async move {
                    app.run_event(parts, req, None, idempotency_key, false)
                        .await
                });
                let body = match run.await {
                    Ok(r) => r?,
                    Err(e) => match e.try_into_panic() {
                        Ok(p) => std::panic::resume_unwind(p),
                        Err(_) => {
                            return Err(Error::new("shutting_down").with_status(503));
                        }
                    },
                };
                return Ok(full(
                    self.respond(ae, 200, body, respond::no_store(), false)
                        .await,
                ));
            }
            Err(method_not_allowed(&method, "GET, HEAD, POST"))
        };
        // A panicking handler is answered like any unhandled error: 500 `internal`.
        let r = match std::panic::AssertUnwindSafe(fut).catch_unwind().await {
            Ok(r) => r,
            Err(p) => Err(panic_error(p)),
        };
        match r {
            Ok(res) => res,
            Err(e) => {
                let path = uri.path();
                let what = match event.get() {
                    Some(ev) => format!("{method} {path} (event \"{ev}\")"),
                    None => format!("{method} {path}"),
                };
                full(self.error_response(ae, e, head, Some(&what)).await)
            }
        }
    }

    /// A progressive response: the document line, then one line per deferred part as it completes (streaming §1).
    fn respond_progressive(
        &self,
        accept_encoding: Option<&str>,
        first: String,
        parts: crate::progressive::Progressive,
        mut h: HeaderMap,
    ) -> Response<Body> {
        h.insert(
            CT,
            HeaderValue::from_static(crate::progressive::NDJSON_CONTENT_TYPE),
        );
        h.insert(
            respond::VIEWDAT_PROTOCOL,
            HeaderValue::from_static(crate::PROTOCOL_VERSION),
        );
        // The size isn't known up front, and line 1 is rarely under the 1 KiB threshold: compress whenever accepted.
        let encoding = if self.inner.compress {
            headers::pick_encoding(accept_encoding)
        } else {
            None
        };
        if let Some(enc) = encoding {
            h.insert(
                http::header::CONTENT_ENCODING,
                HeaderValue::from_static(enc),
            );
        }
        let mut res = respond::build(200, h, Bytes::new()).map(|_| Body::empty());
        *res.body_mut() = Body::stream(parts.into_stream(first, encoding));
        res
    }
}

/// The `500 internal` of a handler that panicked.
pub(crate) fn panic_error(p: Box<dyn std::any::Any + Send>) -> Error {
    let msg = p
        .downcast_ref::<&str>()
        .map(|s| s.to_string())
        .or_else(|| p.downcast_ref::<String>().cloned())
        .unwrap_or_else(|| "panic".into());
    Error::internal(format!("handler panicked: {msg}"))
}

fn full(res: Response<Bytes>) -> Response<Body> {
    res.map(Body::full)
}
