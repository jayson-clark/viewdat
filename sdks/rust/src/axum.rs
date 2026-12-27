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
use std::future::Future;
use std::task::{Context, Poll};
use std::time::Duration;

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
    /// shutdown), then no new connections. Requests still running get
    /// [`App::shutdown_timeout`](crate::App::shutdown_timeout), 10 seconds by default.
    ///
    /// Listens on the `HOST` and `PORT` environment variables, else `127.0.0.1:8787`. To
    /// listen on every interface, set `HOST=0.0.0.0`. See [`serve_at`](Self::serve_at) for
    /// an explicit address.
    ///
    /// It doesn't time out slow clients: one that sends its request a byte at a time keeps its
    /// connection. On the internet, put it behind a proxy or load balancer that reads the
    /// whole request first.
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
        self.serve_until(listener, wait_for_signal()).await
    }

    /// Serves on `listener` until `stop`, then shuts down.
    async fn serve_until(
        &self,
        listener: tokio::net::TcpListener,
        stop: impl Future<Output = ()> + Send + 'static,
    ) -> std::io::Result<()> {
        let app = self.clone();
        let (stopped_tx, stopped) = tokio::sync::oneshot::channel::<()>();
        let shutdown = async move {
            stop.await;
            app.inner.logger.info("shutting down");
            app.drain_streams();
            let _ = stopped_tx.send(());
        };
        let server =
            axum::serve(listener, self.clone().into_router()).with_graceful_shutdown(shutdown);
        let timeout = self.inner.shutdown_timeout;
        tokio::select! {
            r = server => r,
            // Requests that still run then are dropped.
            _ = async { let _ = stopped.await; tokio::time::sleep(timeout).await } => Ok(()),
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
    /// How long [`serve`](Self::serve) waits for running requests when it shuts down. Default 10 s.
    pub fn shutdown_timeout(mut self, timeout: Duration) -> Self {
        self.cfg.shutdown_timeout = timeout;
        self
    }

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
    use crate::{App, Catalog, Ctx, Document, Logger};
    use std::time::{Duration, Instant};
    use tokio::io::AsyncWriteExt;

    struct Quiet;
    impl Logger for Quiet {
        fn warn(&self, _: &str) {}
        fn error(&self, _: &str) {}
    }

    #[tokio::test]
    async fn a_request_that_never_ends_holds_the_shutdown_for_its_timeout() {
        let catalog = r#"{"name":"t","version":1,"components":{}}"#;
        let (started, running) = tokio::sync::oneshot::channel::<()>();
        let started = std::sync::Mutex::new(Some(started));
        let app = App::new(Catalog::from_json(catalog).unwrap())
            .logger(Quiet)
            .shutdown_timeout(Duration::from_millis(100))
            .view("/", move |_ctx: Ctx| {
                let _ = started.lock().unwrap().take().unwrap().send(());
                std::future::pending::<Document>()
            })
            .build();
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        let (stop, stopped) = tokio::sync::oneshot::channel::<()>();
        let server = tokio::spawn(async move {
            app.serve_until(listener, async { stopped.await.unwrap() })
                .await
        });
        let mut conn = tokio::net::TcpStream::connect(addr).await.unwrap();
        conn.write_all(b"GET / HTTP/1.1\r\nHost: t\r\n\r\n")
            .await
            .unwrap();
        running.await.unwrap();
        let at = Instant::now();
        stop.send(()).unwrap();
        server.await.unwrap().unwrap();
        let took = at.elapsed();
        assert!(took >= Duration::from_millis(100), "{took:?}");
        assert!(took < Duration::from_secs(5), "{took:?}");
    }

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
