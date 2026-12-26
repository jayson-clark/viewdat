//! How requests to a platform or a host are sent.

use super::failed;
use crate::error::{Error, Result};
use crate::util::quoted;
use bytes::Bytes;
use futures::FutureExt;
use futures::future::BoxFuture;
use http::{HeaderName, HeaderValue};
use std::future::Future;
use std::sync::Arc;
use std::time::Duration;

/// A request to a platform or host takes at most this long by default.
pub(super) const DEFAULT_TIMEOUT: Duration = Duration::from_secs(10);

/// How a [`Remote`](crate::Remote) or a [`ForwardTarget`](crate::ForwardTarget) sends its requests: an `http::Request<Bytes>` with an absolute URI,
/// answered with the complete response. Any `Fn(http::Request<Bytes>) -> impl Future<Output =
/// Result<http::Response<Bytes>, E>>` with `E: Display` is one, so tests can route requests to another app in
/// the same process. The default is a shared `reqwest` client (rustls) that follows no redirects and reads at
/// most 4 MiB of an answer. Its trust roots are the bundled webpki roots (the public CAs): a platform or host
/// whose certificate is issued by a private CA needs a transport of your own (a `reqwest::Client` with that root
/// added, for example).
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

/// The most a platform's (or host's) answer may hold, as in the other SDKs: a longer one is `502 remote_failed`.
/// Parsing holds up a worker thread, so it is only some times the 768 KiB of output a response may show (sections
/// §8.2): enough for indentation, `\u` escapes, and members that are dropped.
pub(super) const MAX_ANSWER_BYTES: usize = 4 * 1024 * 1024;

/// The default transport: one `reqwest` client for the process. It follows no redirects (a `3xx` is answered
/// as it is, and is `502 remote_failed`: the visitor's token stays with the platform), and reads at most
/// `MAX_ANSWER_BYTES` of an answer.
struct Reqwest(reqwest::Client);

impl RemoteTransport for Reqwest {
    fn send(
        &self,
        request: http::Request<Bytes>,
    ) -> BoxFuture<'static, std::result::Result<http::Response<Bytes>, String>> {
        let client = self.0.clone();
        async move {
            let request = reqwest::Request::try_from(request).map_err(|e| e.to_string())?;
            let mut res = client.execute(request).await.map_err(|e| e.to_string())?;
            let too_long = || format!("the answer is longer than {MAX_ANSWER_BYTES} bytes");
            if res
                .content_length()
                .is_some_and(|n| n > MAX_ANSWER_BYTES as u64)
            {
                return Err(too_long());
            }
            let (status, headers) = (res.status(), std::mem::take(res.headers_mut()));
            let mut body = bytes::BytesMut::new();
            while let Some(chunk) = res.chunk().await.map_err(|e| e.to_string())? {
                if body.len() + chunk.len() > MAX_ANSWER_BYTES {
                    return Err(too_long());
                }
                body.extend_from_slice(&chunk);
            }
            let mut out = http::Response::new(body.freeze());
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
        .get_or_init(|| {
            let client = reqwest::Client::builder()
                .redirect(reqwest::redirect::Policy::none())
                .build()
                .expect("viewdat: the default remote transport's client");
            Arc::new(Reqwest(client))
        })
        .clone()
}

/// Sends `request` with `transport` (or the default) within `timeout`; a failure is `502 remote_failed`.
pub(super) async fn send(
    transport: Option<&Arc<dyn RemoteTransport>>,
    timeout: Duration,
    request: http::Request<Bytes>,
) -> Result<http::Response<Bytes>> {
    let uri = quoted(&request.uri().to_string());
    let what = format!("{} {uri}", request.method());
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

pub(super) fn header_name(name: &str) -> Result<HeaderName> {
    HeaderName::from_bytes(name.as_bytes())
        .map_err(|_| Error::internal(format!("remote: invalid header name {name:?}")))
}

pub(super) fn header_value(value: &str) -> Result<HeaderValue> {
    HeaderValue::from_str(value)
        .map_err(|_| Error::internal("remote: a header value holds a character HTTP doesn't allow"))
}
