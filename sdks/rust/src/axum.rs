//! The axum adapter (feature `axum`): views, events, progressive NDJSON
//! documents, and the `/_viewdat/stream` endpoints.
//!
//! ```no_run
//! # async fn run(app: viewdat::AppHandle) -> std::io::Result<()> {
//! app.serve_at("127.0.0.1:8789").await // or mount `app.into_service()` in your own router
//! # }
//! ```

use crate::app::AppHandle;
use crate::http::{check_event_headers, payload_too_large};
use axum::body::Body;
use bytes::Bytes;
use futures::future::BoxFuture;
use http::{Method, Request, Response, header};
use std::convert::Infallible;
use std::task::{Context, Poll};

/// A `tower::Service` serving the app: mount it with
/// `Router::new().nest_service("/ui", app.into_service())` or use it as a
/// fallback service.
#[derive(Clone)]
pub struct ViewdatService {
    app: AppHandle,
}

impl std::fmt::Debug for ViewdatService {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("ViewdatService")
            .field("app", &self.app)
            .finish()
    }
}

impl AppHandle {
    /// A tower service for axum (or any tower-based server).
    pub fn into_service(self) -> ViewdatService {
        ViewdatService { app: self }
    }

    /// Serves the app until ctrl-c or SIGTERM, then shuts down gracefully:
    /// [`drain_streams`](AppHandle::drain_streams) first (so open SSE bodies don't hold the
    /// shutdown), then no new connections, with a 10 second backstop for requests still running.
    ///
    /// Listens on the `HOST` and `PORT` environment variables, else `127.0.0.1:8787`. To
    /// listen on every interface, set `HOST=0.0.0.0`. See [`serve_at`](Self::serve_at) for
    /// an explicit address.
    pub async fn serve(&self) -> std::io::Result<()> {
        self.serve_at("").await
    }

    /// Like [`serve`](Self::serve), on an explicit address: `host:port`, `:port`, `host`, or
    /// a bare port. A missing host or port is filled from the `HOST` / `PORT` environment
    /// variable, else `127.0.0.1` / `8787`; what you write always wins over the environment.
    pub async fn serve_at(&self, addr: &str) -> std::io::Result<()> {
        let addr = resolve_addr(addr, std::env::var("HOST").ok(), std::env::var("PORT").ok());
        let listener = tokio::net::TcpListener::bind(&addr).await?;
        self.inner
            .logger
            .info(&format!("listening on http://{}", listener.local_addr()?));
        let app = self.clone();
        let (stop_tx, stop_rx) = tokio::sync::oneshot::channel::<()>();
        let shutdown = async move {
            wait_for_signal().await;
            app.inner.logger.info("shutting down");
            app.drain_streams();
            let _ = stop_tx.send(());
        };
        let server =
            axum::serve(listener, self.clone().into_router()).with_graceful_shutdown(shutdown);
        tokio::select! {
            r = server => r,
            // Backstop: requests still running 10 s after the signal are dropped.
            _ = async { let _ = stop_rx.await; tokio::time::sleep(std::time::Duration::from_secs(10)).await } => Ok(()),
        }
    }

    /// An axum router that serves the app on every path.
    pub fn into_router(self) -> axum::Router {
        axum::Router::new().fallback_service(self.into_service())
    }
}

impl tower::Service<Request<Body>> for ViewdatService {
    type Response = Response<Body>;
    type Error = Infallible;
    type Future = BoxFuture<'static, Result<Response<Body>, Infallible>>;

    fn poll_ready(&mut self, _cx: &mut Context<'_>) -> Poll<Result<(), Infallible>> {
        Poll::Ready(Ok(()))
    }

    fn call(&mut self, req: Request<Body>) -> Self::Future {
        let app = self.app.clone();
        Box::pin(async move {
            let (parts, body) = req.into_parts();
            let bytes = if parts.method == Method::POST {
                let max = app.inner.max_body;
                match axum::body::to_bytes(body, max).await {
                    Ok(b) => b,
                    Err(_) => {
                        // The body is over the limit (or unreadable); report header problems first.
                        let ae = parts
                            .headers
                            .get(header::ACCEPT_ENCODING)
                            .and_then(|v| v.to_str().ok());
                        let e = check_event_headers(&parts.headers)
                            .err()
                            .unwrap_or_else(|| payload_too_large(max));
                        return Ok(app.error_response(ae, e, false, None).await.map(Body::from));
                    }
                }
            } else {
                Bytes::new()
            };
            // Progressive documents and stream connections are sent as they're produced; when the
            // client disconnects, hyper drops the body, which cancels deferred renders or closes the
            // stream connection.
            Ok(app
                .handle(Request::from_parts(parts, bytes))
                .await
                .map(Body::new))
        })
    }
}

impl crate::App {
    /// [`build`](crate::App::build)s the app and [`serve`](AppHandle::serve)s it.
    pub async fn serve(self) -> std::io::Result<()> {
        self.build().serve().await
    }

    /// [`build`](crate::App::build)s the app and [`serve_at`](AppHandle::serve_at)s it.
    pub async fn serve_at(self, addr: &str) -> std::io::Result<()> {
        self.build().serve_at(addr).await
    }
}

/// `host:port`, `:port`, `host`, or a bare port; each missing part comes from the environment
/// (`HOST`, `PORT`), then the default (`127.0.0.1`, `8787`).
fn resolve_addr(addr: &str, host_env: Option<String>, port_env: Option<String>) -> String {
    let ipv6 = |host: &str| host.parse::<std::net::Ipv6Addr>().is_ok();
    let (host, port) = match addr.rsplit_once(':') {
        _ if addr.ends_with(']') || ipv6(addr) => (addr, ""),
        Some((h, p)) => (h, p),
        None if addr.bytes().all(|b| b.is_ascii_digit()) => ("", addr),
        None => (addr, ""),
    };
    let pick = |given: &str, env: Option<String>, default: &str| {
        if !given.is_empty() {
            given.to_string()
        } else {
            env.filter(|e| !e.is_empty())
                .unwrap_or_else(|| default.into())
        }
    };
    let host = pick(host, host_env, "127.0.0.1");
    let port = pick(port, port_env, "8787");
    if ipv6(&host) {
        format!("[{host}]:{port}")
    } else {
        format!("{host}:{port}")
    }
}

async fn wait_for_signal() {
    let ctrl_c = async {
        let _ = tokio::signal::ctrl_c().await;
    };
    #[cfg(unix)]
    {
        let term = async {
            if let Ok(mut s) =
                tokio::signal::unix::signal(tokio::signal::unix::SignalKind::terminate())
            {
                s.recv().await;
            } else {
                std::future::pending::<()>().await;
            }
        };
        tokio::select! { _ = ctrl_c => {}, _ = term => {} }
    }
    #[cfg(not(unix))]
    ctrl_c.await;
}

#[cfg(test)]
mod tests {
    use super::resolve_addr;

    #[test]
    fn addresses() {
        let r = |a, h: Option<&str>, p: Option<&str>| {
            resolve_addr(a, h.map(Into::into), p.map(Into::into))
        };
        assert_eq!(r("127.0.0.1:8789", None, None), "127.0.0.1:8789");
        assert_eq!(r(":3000", None, None), "127.0.0.1:3000");
        assert_eq!(r("3000", None, None), "127.0.0.1:3000");
        assert_eq!(r("", None, None), "127.0.0.1:8787");
        assert_eq!(r("", Some("0.0.0.0"), Some("9")), "0.0.0.0:9");
        assert_eq!(
            r("0.0.0.0:3000", Some("1.1.1.1"), Some("9")),
            "0.0.0.0:3000"
        );
        assert_eq!(r(":3000", Some("0.0.0.0"), Some("9")), "0.0.0.0:3000");
        assert_eq!(r("10.0.0.1", None, Some("9")), "10.0.0.1:9");
        assert_eq!(r("[::1]", None, None), "[::1]:8787");
        assert_eq!(r("[::1]:3000", None, None), "[::1]:3000");
        assert_eq!(r("::1", None, None), "[::1]:8787");
        assert_eq!(r("", Some("::"), None), "[::]:8787");
    }
}
